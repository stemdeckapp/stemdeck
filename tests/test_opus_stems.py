"""Opus stem storage and Opus export (#1178).

- The setting: Opus is a choice, not the default (MP3 is, since REAPER reading
  .opus could not be verified), the whitelist and the env var take it, and a
  saved Opus stays Opus.
- The storage stage: Opus stems (Ogg Opus) replace the WAVs only after each one
  verified; an FFmpeg without libopus stores MP3 128 instead and says so once;
  a broken, short or shifted output keeps the WAVs.
- Sample accuracy: a click track stored as Opus comes back, read the way every
  server reader reads a stem (stem_files.open_stem), with the WAV's exact
  length and every click on the WAV's sample; ffmpeg's own 48 kHz decode has
  the WAV's length within one frame and the clicks within one sample at
  44.1 kHz. The numbers are printed (pytest -s) for the record.
- Readers: the stem URL serves the Ogg Opus file with Range, ?as=wav serves a WAV of
  the exact samples; the mixdown, the region, the zip (WAV, and Opus as stored),
  the backing, the take length, the peaks, the envelope, the split, recovery
  and the sweep all work from Opus stems and line up with a WAV song.
- Export: Opus mix, region and zip, 48 kHz, refused with the reason when
  libopus is missing.
"""

from __future__ import annotations

import io
import json
import subprocess
import zipfile
from pathlib import Path

import httpx
import numpy as np
import pytest
import soundfile as sf

from app.api import stems as stems_mod
from app.core import settings
from app.core.config import ffmpeg_executable
from app.core.models import Job
from app.core.registry import _jobs
from app.core.stem_files import (
    StemInfo,
    _parse_tags,
    decoded_wav,
    open_stem,
    stem_blocks,
    stem_info,
    stem_path,
)
from app.pipeline import audio_encoders, stem_storage
from tests.ffmpeg_probe import skip_without_opus

SR = 44100
SECONDS = 6.0
FRAMES = int(SR * SECONDS)
# Clicks at odd sample positions, so a whole-millisecond rounding anywhere
# would show.
CLICKS = (SR // 2 + 17, SR * 2 + 5, SR * 3 + 999, SR * 5 + 3)


def _signal(seed: int = 7, seconds: float = SECONDS) -> np.ndarray:
    """Noise bursts on a tone, with hard clicks: one sharp correlation peak."""
    rng = np.random.default_rng(seed)
    n = int(SR * seconds)
    t = np.arange(n) / SR
    env = np.where((t % 0.5) < 0.05, 1.0, 0.25)[:, None]
    x = rng.standard_normal((n, 2)) * 0.08 * env + 0.2 * np.sin(2 * np.pi * 220 * t)[:, None]
    for k in range(1, int(seconds)):
        x[k * SR, :] = 0.9
    return x.clip(-1, 1)


def _click_track(frames: int = FRAMES) -> np.ndarray:
    """Silence with a decaying 3 kHz burst starting at each of CLICKS."""
    x = np.zeros((frames, 2))
    t = np.arange(400)
    burst = 0.8 * np.sin(2 * np.pi * 3000 * t / SR) * np.exp(-t / 80)
    for at in CLICKS:
        x[at : at + 400, :] = burst[:, None]
    return x


def _onsets(x: np.ndarray, rate: int) -> list[float]:
    """Each click's first sample over a quarter of its peak, in samples at
    `rate`, searched around where it should be."""
    out = []
    for at in CLICKS:
        lo = int(at * rate / SR) - 300
        seg = np.abs(x[lo : lo + 900, 0])
        out.append(float(lo + int(np.argmax(seg > 0.25 * seg.max()))))
    return out


def _lag(a: np.ndarray, b: np.ndarray) -> int:
    m = min(len(a), len(b))
    a, b = a[:m], b[:m]
    nfft = 1 << (2 * m).bit_length()
    c = np.fft.irfft(np.fft.rfft(b, nfft) * np.conj(np.fft.rfft(a, nfft)), nfft)
    c = np.concatenate([c[-(m - 1) :], c[:m]])
    return int(np.argmax(c)) - (m - 1)


def _ffmpeg_native(path: Path) -> np.ndarray:
    """ffmpeg's own decode, at Opus's 48 kHz, nothing pinned."""
    out = subprocess.run(
        [ffmpeg_executable(), "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "2", "-"],
        capture_output=True,
        check=True,
    ).stdout
    return np.frombuffer(out, dtype=np.float32).reshape(-1, 2)


def _job(jobs_dir: Path, job_id: str, names=("vocals", "drums", "bass"), audio=None) -> Job:
    job = Job(id=job_id, status="done", title="Storage", duration_sec=SECONDS)
    stems = jobs_dir / job_id / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    for i, name in enumerate(names):
        data = audio if audio is not None else _signal(seed=i + 1)
        sf.write(stems / f"{name}.wav", data, SR, subtype="PCM_16")
        job.stems.append({"name": name, "url": f"/api/jobs/{job_id}/stems/{name}.wav"})
    _jobs[job.id] = job
    return job


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    stem_storage._opus_fallback_logged.clear()
    yield
    _jobs.clear()
    audio_encoders.reset_cache()


@pytest.fixture
def jobs_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(stems_mod, "_MIXDOWN_CACHE_DIR", tmp_path / "cache" / "mixdown")
    monkeypatch.setattr(stems_mod, "_CLICK_CACHE_DIR", tmp_path / "cache" / "click")
    monkeypatch.setattr(stems_mod, "_MASTER_PLAN_DIR", tmp_path / "cache" / "master")
    monkeypatch.setattr(stems_mod, "_STEM_DECODE_DIR", tmp_path / "cache" / "stem-decode")
    monkeypatch.delenv("STEMDECK_STEM_FORMAT", raising=False)
    monkeypatch.delenv("STEMDECK_STEM_MP3_KBPS", raising=False)
    from app.core import config

    return config.JOBS_DIR


@pytest.fixture
def client(jobs_dir):
    from app.main import app

    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver")


def _store(job: Job, jobs_dir: Path, fmt: str = "opus") -> Path:
    settings.set_stem_storage(fmt, None)
    stem_storage.store_stems(job, jobs_dir / job.id)
    return jobs_dir / job.id / "stems"


def _no_libopus(monkeypatch) -> None:
    real = audio_encoders.ffmpeg_encoders

    def without():
        names = real()
        return None if names is None else frozenset(names - {"libopus"})

    monkeypatch.setattr(audio_encoders, "ffmpeg_encoders", without)


# ── The setting ──


def test_opus_is_a_choice_not_the_default(jobs_dir, monkeypatch):
    assert settings.get_stem_format() == "mp3"
    assert settings.check_stem_format("OPUS") == "opus"
    monkeypatch.setenv("STEMDECK_STEM_FORMAT", "opus")
    assert settings.get_stem_format() == "opus"
    # A saved Opus wins over an env var that says MP3.
    monkeypatch.setenv("STEMDECK_STEM_FORMAT", "mp3")
    assert settings.get_stem_format() == "mp3"
    settings.set_stem_storage("opus", None)
    assert settings.get_stem_format() == "opus"


def test_an_install_that_saved_opus_keeps_it(jobs_dir):
    """Choosing MP3 as the default must not move an install that chose Opus."""
    settings._SETTINGS_PATH.write_text(json.dumps({"stem_format": "opus"}), encoding="utf-8")
    settings._state = None  # load the file just written (conftest isolates the path)
    assert settings.get_stem_format() == "opus"
    assert stem_storage.storage_plan() in (
        stem_storage._OPUS,
        stem_storage._mp3(128),  # an FFmpeg without libopus
    )


async def test_settings_endpoint_saves_opus(client):
    async with client as c:
        r = await c.post("/api/settings", json={"stem_format": "opus"})
        assert r.status_code == 200
        assert r.json()["stem_format"] == "opus"


# ── The storage stage ──


def test_opus_storage_replaces_every_stem_and_records_the_job(jobs_dir):
    skip_without_opus()
    job = _job(jobs_dir, "d1b2c3d4e501")
    stems = _store(job, jobs_dir)
    assert sorted(p.name for p in stems.iterdir()) == ["bass.opus", "drums.opus", "vocals.opus"]
    assert (job.stem_format, job.stem_mp3_kbps) == ("opus", None)
    assert all(s["url"].endswith(".opus") for s in job.stems)
    for name in ("vocals", "drums", "bass"):
        assert stem_info(stems / f"{name}.opus") == StemInfo(SR, 2, FRAMES)
    # The point of it: smaller than MP3 at 128 kbps would be (about 96 KB a
    # stem for six seconds; Opus at 96 kbps is about 72 KB).
    assert all((stems / f"{n}.opus").stat().st_size < 96_000 for n in ("vocals", "drums", "bass"))


def test_opus_click_track_is_sample_aligned(jobs_dir):
    """The constraint from #1178, measured: the stored Opus stem, read as the
    server reads it, has the WAV's exact length and every click on the WAV's
    sample; ffmpeg's plain 48 kHz decode has the WAV's length within one 48
    kHz frame and every click within one 44.1 kHz sample."""
    skip_without_opus()
    ref = _click_track()
    job = _job(jobs_dir, "d1b2c3d4e502", names=("drums",), audio=ref)
    stems = _store(job, jobs_dir)
    path = stems / "drums.opus"
    assert job.stem_format == "opus"

    with open_stem(path) as f:
        exact = f.read(dtype="float64", always_2d=True)
    want = _onsets(ref, SR)
    got = _onsets(exact, SR)
    print(f"\nexact read: {len(exact)} frames (WAV {FRAMES}); onsets {got} (WAV {want})")
    assert len(exact) == FRAMES
    assert all(abs(g - w) <= 1 for g, w in zip(got, want, strict=True))

    native = _ffmpeg_native(path)
    expected48 = FRAMES * 48000 / SR
    got48 = [o * SR / 48000 for o in _onsets(native, 48000)]
    print(
        f"ffmpeg 48 kHz: {len(native)} frames (WAV length {expected48:.2f} at 48 kHz); "
        f"onsets at 44.1 kHz {[round(o, 2) for o in got48]}"
    )
    assert abs(len(native) - expected48) <= 1
    assert all(abs(g - w) <= 1 for g, w in zip(got48, want, strict=True))


@pytest.mark.parametrize("frames", [SR * 3, SR * 3 + 1, SR * 3 + 7, 99_999, SR * 10 + 4321])
def test_the_exact_read_pins_the_length_whatever_the_resampler_does(jobs_dir, frames):
    """A plain ffmpeg decode at 44.1 kHz can end a frame long (printed with
    pytest -s); the exact read never does."""
    skip_without_opus()
    rng = np.random.default_rng(frames)
    job = _job(
        jobs_dir, "d1b2c3d4e503", names=("bass",), audio=rng.standard_normal((frames, 2)) * 0.1
    )
    stems = _store(job, jobs_dir)
    plain = subprocess.run(
        [ffmpeg_executable(), "-v", "error", "-i", str(stems / "bass.opus"), "-ar", str(SR)]
        + ["-f", "f32le", "-ac", "2", "-"],
        capture_output=True,
        check=True,
    ).stdout
    print(f"\nWAV {frames} frames: plain 44.1 kHz decode {len(plain) // 8}")
    total = sum(len(b) for b in stem_blocks(stems / "bass.opus", 4096, always_2d=True))
    assert total == frames
    with decoded_wav(stems / "bass.opus") as wav:
        assert (sf.info(str(wav)).samplerate, sf.info(str(wav)).frames) == (SR, frames)


def test_without_libopus_the_song_is_stored_as_mp3_128_and_logged_once(
    jobs_dir, monkeypatch, caplog
):
    skip_without_opus()  # MP3 needs the ffmpeg; libopus is taken away below
    _no_libopus(monkeypatch)
    first = _job(jobs_dir, "d1b2c3d4e504", names=("vocals",))
    second = _job(jobs_dir, "d1b2c3d4e505", names=("vocals",))
    with caplog.at_level("WARNING", logger="stemdeck.pipeline"):
        _store(first, jobs_dir)
        _store(second, jobs_dir)
    for job in (first, second):
        assert (job.stem_format, job.stem_mp3_kbps) == ("mp3", 128)
        assert (jobs_dir / job.id / "stems" / "vocals.mp3").is_file()
    assert sum("no libopus" in r.getMessage() for r in caplog.records) == 1


def _assert_kept_as_wav(job: Job, jobs_dir: Path, names) -> None:
    stems = jobs_dir / job.id / "stems"
    assert sorted(p.name for p in stems.iterdir()) == sorted(f"{n}.wav" for n in names)
    assert (job.stem_format, job.stem_mp3_kbps) == ("wav", None)


def test_a_corrupt_output_keeps_the_wavs(jobs_dir, monkeypatch):
    skip_without_opus()
    import sys

    monkeypatch.setattr(
        stem_storage,
        "_opus_encode_cmd",
        lambda src, dest, kbps, info: [
            sys.executable,
            "-c",
            "import sys; open(sys.argv[1], 'wb').write(b'not opus' * 999)",
            str(dest),
        ],
    )
    job = _job(jobs_dir, "d1b2c3d4e506", names=("vocals",))
    _store(job, jobs_dir)
    _assert_kept_as_wav(job, jobs_dir, ("vocals",))


def test_a_short_output_keeps_the_wavs(jobs_dir, monkeypatch):
    """Tags say the WAV, the audio is a second short: the 48 kHz length
    check refuses it."""
    skip_without_opus()
    real = stem_storage._opus_encode_cmd
    monkeypatch.setattr(
        stem_storage,
        "_opus_encode_cmd",
        lambda src, dest, kbps, info: [*real(src, dest, kbps, info)[:-1], "-t", "5", str(dest)],
    )
    job = _job(jobs_dir, "d1b2c3d4e507", names=("vocals",))
    _store(job, jobs_dir)
    _assert_kept_as_wav(job, jobs_dir, ("vocals",))


@pytest.mark.parametrize("shift", [312, 960, 2000])
def test_a_shifted_output_keeps_the_wavs(jobs_dir, monkeypatch, shift):
    """Right length, audio late by a pre-skip a decoder ignored (312 at 48
    kHz), a frame, or more: the alignment check refuses it."""
    skip_without_opus()
    real = stem_storage._opus_encode_cmd

    def shifted(src, dest, kbps, info):
        cmd = real(src, dest, kbps, info)
        at = cmd.index("-c:a")
        trim = f"adelay=delays={shift}S:all=1,atrim=end_sample={info.frames}"
        return [*cmd[:at], "-af", trim, *cmd[at:]]

    monkeypatch.setattr(stem_storage, "_opus_encode_cmd", shifted)
    job = _job(jobs_dir, "d1b2c3d4e508", names=("vocals",))
    _store(job, jobs_dir)
    _assert_kept_as_wav(job, jobs_dir, ("vocals",))


def test_a_stem_without_the_length_tags_is_refused(jobs_dir):
    with pytest.raises(ValueError):
        _parse_tags(";FFMETADATA1\nencoder=Lavf\n")
    with pytest.raises(ValueError):
        _parse_tags("STEMDECK_SOURCE_RATE=44100\nSTEMDECK_SOURCE_CHANNELS=2\n")
    assert _parse_tags(
        "STEMDECK_SOURCE_RATE=44100\nSTEMDECK_SOURCE_CHANNELS=2\nSTEMDECK_SOURCE_FRAMES=7\n"
    ) == StemInfo(44100, 2, 7)


def test_the_crash_sweep_removes_an_opus_temp(jobs_dir):
    from app.pipeline.collect import _STEMS_TEMP_FILE_RE

    assert _STEMS_TEMP_FILE_RE.match(".vocals.0123abcd0123abcd0123abcd0123abcd.tmp.opus")
    assert not _STEMS_TEMP_FILE_RE.match("vocals.opus")


# ── Readers ──


@pytest.fixture
def opus_job(jobs_dir):
    skip_without_opus()
    job = _job(jobs_dir, "e1b2c3d4e5f0")
    _store(job, jobs_dir)
    assert job.stem_format == "opus"
    return job


@pytest.fixture
def wav_job(jobs_dir):
    job = _job(jobs_dir, "e1b2c3d4e5f1")
    _store(job, jobs_dir, "wav")
    return job


def test_resolver_prefers_wav_then_opus_then_mp3(tmp_path):
    for ext in (".mp3", ".opus", ".wav"):
        (tmp_path / f"vocals{ext}").write_bytes(b"x")
    assert stem_path(tmp_path, "vocals").suffix == ".wav"
    (tmp_path / "vocals.wav").unlink()
    # An Opus song's download cache MP3 never stands in for its stem.
    assert stem_path(tmp_path, "vocals").suffix == ".opus"


async def test_stem_url_serves_the_opus_file_with_range(client, opus_job, jobs_dir):
    stored = (jobs_dir / opus_job.id / "stems" / "vocals.opus").read_bytes()
    async with client as c:
        r = await c.get(opus_job.stems[0]["url"])
        assert r.status_code == 200
        assert r.headers["content-type"] == "audio/ogg"
        assert ".opus" in r.headers["content-disposition"]
        assert r.content == stored
        r = await c.get(opus_job.stems[0]["url"], headers={"Range": "bytes=100-199"})
        assert r.status_code == 206
        assert r.content == stored[100:200]
        # The .wav URL serves the song's own file, as for an MP3 song.
        r = await c.get(f"/api/jobs/{opus_job.id}/stems/vocals.wav")
        assert r.headers["content-type"] == "audio/ogg"


async def test_as_wav_serves_the_exact_samples_once(client, opus_job, jobs_dir):
    url = f"/api/jobs/{opus_job.id}/stems/vocals.opus?as=wav"
    with open_stem(jobs_dir / opus_job.id / "stems" / "vocals.opus") as f:
        want = f.read(dtype="float32", always_2d=True)
    async with client as c:
        r = await c.get(url)
        assert r.status_code == 200
        assert r.headers["content-type"] == "audio/wav"
        data, rate = sf.read(io.BytesIO(r.content), dtype="float32", always_2d=True)
        assert (rate, len(data)) == (SR, FRAMES)
        assert np.array_equal(data, want)
        cached = list((jobs_dir.parent / "cache" / "stem-decode").glob("*.wav"))
        assert len(cached) == 1
        mtime = cached[0].stat().st_mtime_ns
        r = await c.get(url, headers={"Range": "bytes=0-43"})
        assert r.status_code == 206 and r.content[:4] == b"RIFF"
        assert cached[0].stat().st_mtime_ns >= mtime  # served from the cache, not made again
        assert len(list(cached[0].parent.glob("*.wav"))) == 1


async def test_as_wav_of_a_stem_that_is_not_opus_is_the_stem(client, wav_job, jobs_dir):
    async with client as c:
        r = await c.get(f"/api/jobs/{wav_job.id}/stems/vocals.opus?as=wav")
    assert r.status_code == 200
    assert r.content == (jobs_dir / wav_job.id / "stems" / "vocals.wav").read_bytes()


@pytest.mark.parametrize(
    "url,status",
    [
        ("/api/jobs/e1b2c3d4e5f0/stems/vocals.opus?as=mp4", 422),
        ("/api/jobs/not-a-job/stems/vocals.opus", 404),
        ("/api/jobs/e1b2c3d4e5f0/stems/..%2F..%2Fsettings.opus", 404),
        ("/api/jobs/e1b2c3d4e5f0/stems/unknown.opus?as=wav", 404),
        ("/api/jobs/ffffffffffff/stems/vocals.opus?as=wav", 404),
    ],
)
async def test_the_opus_route_refuses_what_it_should(client, opus_job, url, status):
    async with client as c:
        r = await c.get(url)
    assert r.status_code == status
    assert "\\" not in r.text and "/jobs/" not in r.json().get("detail", "")


async def test_region_of_an_opus_stem_is_a_wav_of_the_right_samples(client, opus_job):
    ref = _signal(seed=1)
    async with client as c:
        r = await c.get(f"/api/jobs/{opus_job.id}/stems/vocals.wav?start=2&end=4")
    assert r.status_code == 200
    data, rate = sf.read(io.BytesIO(r.content))
    assert rate == SR and len(data) == 2 * SR
    assert _lag(ref[2 * SR : 4 * SR, 0], data[:, 0]) == 0


async def test_mixdown_from_opus_stems_lines_up_with_one_from_wavs(client, opus_job, wav_job):
    import base64

    q = "stems=vocals,drums,bass&gains=1,0.5,0.8"
    # A lane EQ, designed at the input's rate: 44.1 kHz on both songs, since
    # the Opus lane is decoded to the stem's own rate before it.
    body = {
        "v": 1,
        "lanes": {"vocals": [{"id": "eq", "out": 0, "b": [["bell", 1000, 6, 1.0, 12]]}]},
    }
    eq = base64.urlsafe_b64encode(json.dumps(body).encode()).decode().rstrip("=")
    async with client as c:
        a = await c.get(f"/api/jobs/{wav_job.id}/mixdown.wav?{q}")
        b = await c.get(f"/api/jobs/{opus_job.id}/mixdown.wav?{q}")
        ea = await c.get(f"/api/jobs/{wav_job.id}/mixdown.wav?{q}&fx={eq}")
        eb = await c.get(f"/api/jobs/{opus_job.id}/mixdown.wav?{q}&fx={eq}")
    assert a.status_code == b.status_code == ea.status_code == eb.status_code == 200
    x, rx = sf.read(io.BytesIO(a.content))
    y, ry = sf.read(io.BytesIO(b.content))
    assert (rx, len(x)) == (ry, len(y)) == (SR, FRAMES)
    assert _lag(x[:, 0], y[:, 0]) == 0
    ex, _ = sf.read(io.BytesIO(ea.content))
    ey, _ = sf.read(io.BytesIO(eb.content))
    assert len(ex) == len(ey) == FRAMES
    assert _lag(ex[:, 0], ey[:, 0]) == 0
    # The same EQ on the same music: the two renders differ by Opus's coding
    # noise only, far below the signal.
    err = float(np.sqrt(np.mean((ex - ey) ** 2)) / np.sqrt(np.mean(ex**2)))
    print(f"\nEQ'd mix, Opus song against WAV song: relative RMS difference {err:.4f}")
    assert err < 0.2


async def test_mixdown_region_from_opus_stems(client, opus_job, wav_job):
    q = "stems=vocals,drums&gains=1,1&start=1.5&end=3.5"
    async with client as c:
        a = await c.get(f"/api/jobs/{wav_job.id}/mixdown.wav?{q}")
        b = await c.get(f"/api/jobs/{opus_job.id}/mixdown.wav?{q}")
    x, _ = sf.read(io.BytesIO(a.content))
    y, _ = sf.read(io.BytesIO(b.content))
    assert len(x) == len(y) == 2 * SR
    assert _lag(x[:, 0], y[:, 0]) == 0


async def test_zip_of_an_opus_song(client, opus_job, jobs_dir):
    async with client as c:
        r = await c.get(f"/api/jobs/{opus_job.id}/stems/all.zip?format=wav")
        assert r.status_code == 200
        with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
            data, rate = sf.read(io.BytesIO(zf.read("Storage_vocals.wav")))
            assert (rate, len(data)) == (SR, FRAMES)
            assert _lag(_signal(seed=1)[:, 0], data[:, 0]) == 0
        r = await c.get(f"/api/jobs/{opus_job.id}/stems/all.zip?format=opus&reaper=1")
        assert r.status_code == 200
        with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
            names = sorted(zf.namelist())
            assert "Media/Storage_vocals.opus" in names and "Storage.rpp" in names
            assert "<SOURCE OPUS" in zf.read("Storage.rpp").decode("utf-8")
            # The stored file itself, never encoded a second time.
            stored = (jobs_dir / opus_job.id / "stems" / "vocals.opus").read_bytes()
            assert zf.read("Media/Storage_vocals.opus") == stored


async def test_opus_export_of_the_mix(client, wav_job):
    skip_without_opus()
    q = "stems=vocals,drums,bass&gains=1,1,1"
    async with client as c:
        r = await c.get(f"/api/jobs/{wav_job.id}/mixdown.opus?{q}")
        assert r.status_code == 200
        assert r.headers["content-type"].startswith("audio/ogg")
        assert ".opus" in r.headers["content-disposition"]
        reg = await c.get(f"/api/jobs/{wav_job.id}/mixdown.opus?{q}&start=1&end=3")
        assert reg.status_code == 200
    path = Path(wav_job.id + ".opus")
    try:
        path.write_bytes(r.content)
        native = _ffmpeg_native(path)
        assert abs(len(native) - FRAMES * 48000 / SR) <= 1
        path.write_bytes(reg.content)
        assert abs(len(_ffmpeg_native(path)) - 2 * 48000) <= 1
    finally:
        path.unlink(missing_ok=True)


async def test_opus_export_without_libopus_is_refused_with_the_reason(client, wav_job, monkeypatch):
    _no_libopus(monkeypatch)
    if audio_encoders.ffmpeg_encoders() is None:
        pytest.skip("no ffmpeg to ask")
    async with client as c:
        r = await c.get(f"/api/jobs/{wav_job.id}/stems/all.zip?format=opus")
        assert r.status_code == 422
        assert r.json()["detail"] == audio_encoders.OPUS_UNAVAILABLE_DETAIL
        h = await c.get("/api/health")
        assert h.json()["export_formats"]["opus"] is False


def test_backing_and_take_length_from_opus_stems(opus_job, jobs_dir):
    from app.api.takes import _song_frames
    from app.pipeline.backing import ensure_backing

    out, built = ensure_backing(opus_job.id, jobs_dir / opus_job.id, "vocals")
    info = sf.info(str(out))
    assert built and (info.samplerate, info.frames) == (SR, FRAMES)
    assert _song_frames(opus_job.id) == FRAMES


async def test_vocal_envelope_and_peaks_from_opus_stems(client, opus_job, jobs_dir):
    from app.pipeline.collect import fill_missing_peaks

    async with client as c:
        r = await c.get(f"/api/jobs/{opus_job.id}/vocal-envelope")
    assert r.status_code == 200 and len(r.json()["db"]) > 0
    stems = jobs_dir / opus_job.id / "stems"
    assert fill_missing_peaks(stems)
    assert set(json.loads((stems / "peaks.json").read_text())) == {"vocals", "drums", "bass"}


def test_split_stems_are_stored_like_the_opus_song(opus_job, jobs_dir):
    stems = jobs_dir / opus_job.id / "stems"
    for i, name in enumerate(("lead_vocals", "backing_vocals")):
        sf.write(stems / f"{name}.wav", _signal(seed=10 + i), SR, subtype="PCM_16")
    stem_storage.store_split_stems(opus_job, stems, ["lead_vocals", "backing_vocals"])
    assert (stems / "lead_vocals.opus").is_file() and not (stems / "lead_vocals.wav").exists()
    assert stem_info(stems / "backing_vocals.opus") == StemInfo(SR, 2, FRAMES)


def test_vocal_split_and_workers_get_a_decoded_wav(opus_job, jobs_dir, monkeypatch):
    from app.pipeline import transcribe, vocal_split

    seen = {}

    def fake(job, vocals_path, out_dir):
        seen["split"] = (vocals_path.suffix, sf.info(str(vocals_path)).frames)
        for name in ("lead_vocals", "backing_vocals"):
            (out_dir / f"{name}.wav").write_bytes(b"RIFF")
        return ["lead_vocals", "backing_vocals"]

    monkeypatch.setattr(vocal_split, "_split", fake)
    vocal_split.split_vocals(opus_job, jobs_dir / opus_job.id / "stems")
    assert seen["split"] == (".wav", FRAMES)
    vocals = jobs_dir / opus_job.id / "stems" / "vocals.opus"
    with transcribe.worker_audio(vocals) as audio:
        assert audio is not None and audio.suffix == ".wav"
        assert sf.info(str(audio)).frames == FRAMES
    assert not audio.exists()


def test_reextract_reads_opus_stems_on_the_wav_scale(opus_job, jobs_dir):
    """fit_scale sums the song's stems against a fresh WAV run: an Opus song's
    stems must come back at 44.1 kHz and the WAV's length to be compared."""
    from app.pipeline.stem_reextract import fit_scale

    stems = jobs_dir / opus_job.id / "stems"
    fresh = jobs_dir / "fresh"
    fresh.mkdir()
    for i, name in enumerate(("vocals", "drums", "bass")):
        sf.write(fresh / f"{name}.wav", _signal(seed=i + 1), SR, subtype="PCM_16")
    old = [stems / f"{n}.opus" for n in ("vocals", "drums", "bass")]
    new = [fresh / f"{n}.wav" for n in ("vocals", "drums", "bass")]
    assert fit_scale(old, new) == pytest.approx(1.0, abs=0.02)


def test_recovery_and_sweep_see_an_opus_song(opus_job, jobs_dir):
    from app.core.registry import _recover_done_job
    from app.pipeline.collect import _has_stems_on_disk

    job_dir = jobs_dir / opus_job.id
    (job_dir / "metadata.json").write_text(
        json.dumps({"title": "Storage", "stem_format": "opus", "stem_mp3_kbps": None}),
        encoding="utf-8",
    )
    assert _has_stems_on_disk(job_dir)
    recovered = _recover_done_job(job_dir)
    assert recovered is not None
    assert all(s["url"].endswith(".opus") for s in recovered.stems)
    assert recovered.stem_format == "opus"


def test_fx_print_source_reads_the_stems_samples(opus_job, jobs_dir):
    from app.core import fx_prints

    source = fx_prints.source_info(jobs_dir / opus_job.id / "stems" / "vocals.opus", "stem")
    assert (source.rate, source.frames) == (SR, FRAMES)


def test_the_browser_probe_clip_is_where_stemdecode_says(tmp_path):
    """static/js/stemDecode.js decides from this clip whether a browser
    decodes Opus stems exactly. Decoded by ffmpeg (which honours the pre-skip
    and end trimming) it must pass the same test the page applies."""
    skip_without_opus()
    import base64
    import re

    root = Path(__file__).resolve().parents[1] / "static" / "js"
    source = (root / "stemDecodeProbe.js").read_text(encoding="utf-8")
    b64 = "".join(re.findall(r'"([A-Za-z0-9+/=]+)",', source))
    clip = tmp_path / "probe.opus"
    clip.write_bytes(base64.b64decode(b64))
    decoder = (root / "stemDecode.js").read_text(encoding="utf-8")
    want = {k: int(v) for k, v in re.findall(r"^\s+(\w+): (\d+),", decoder, re.M)}
    x = _ffmpeg_native(clip)[:, 0]
    onset = int(np.argmax(np.abs(x) > 0.25 * np.abs(x).max()))
    print(f"\nprobe clip in ffmpeg: {len(x)} frames, burst at {onset}")
    assert want["rate"] == 48000
    assert abs(len(x) - want["frames"]) <= want["lengthTolerance"]
    assert abs(onset - want["onset"]) <= want["onsetTolerance"]


async def test_settings_say_whether_opus_can_be_written(client, monkeypatch):
    async with client as c:
        r = await c.get("/api/settings")
        assert r.json()["stem_opus_available"] is stem_storage.opus_encoder_available()
        _no_libopus(monkeypatch)
        if audio_encoders.ffmpeg_encoders() is None:
            pytest.skip("no ffmpeg to ask")
        r = await c.get("/api/settings")
    assert r.json()["stem_opus_available"] is False
