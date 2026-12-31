"""Where a song's first sound is, for "Skip silence at the start" (#1422)."""

from __future__ import annotations

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from app.core.config import LEADING_SILENCE_MARGIN_SEC
from app.core.models import Job
from app.core.registry import _jobs
from app.pipeline.leading_silence import first_sound_sec, song_start_sec

RATE = 44100


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    yield
    _jobs.clear()


@pytest.fixture
def client(tmp_path, monkeypatch):
    from app.api import stems as stems_mod

    monkeypatch.setattr(stems_mod, "JOBS_DIR", tmp_path)
    from app.main import app

    return TestClient(app)


def _write(path, lead_sec, lead_level=0.0, tone_sec=2.0, tone_level=0.5, subtype="PCM_16"):
    """A stereo file: `lead_sec` of noise at `lead_level` (0 = digital silence),
    then a tone at `tone_level`."""
    n_lead = int(RATE * lead_sec)
    rng = np.random.default_rng(1)
    lead = lead_level * rng.uniform(-1, 1, n_lead)
    t = np.arange(int(RATE * tone_sec)) / RATE
    tone = tone_level * np.sin(2 * np.pi * 220 * t)
    mono = np.concatenate([lead, tone]).astype(np.float32)
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), np.stack([mono, mono], axis=1), RATE, subtype=subtype)


def _done_job(job_id: str) -> Job:
    job = Job(id=job_id)
    job.status = "done"
    _jobs[job.id] = job
    return job


def test_silence_before_the_song_is_reported_less_the_margin(tmp_path):
    _write(tmp_path / "original.wav", lead_sec=2.0)
    start = song_start_sec(tmp_path)
    assert start == pytest.approx(2.0 - LEADING_SILENCE_MARGIN_SEC, abs=0.002)


def test_first_sound_is_found_to_the_sample(tmp_path):
    _write(tmp_path / "original.wav", lead_sec=1.5)
    # The tone's first sample is 0 (sin 0), so the first one above the
    # threshold is within a few samples of the boundary.
    assert first_sound_sec(tmp_path / "original.wav") == pytest.approx(1.5, abs=0.001)


def test_a_song_with_no_silence_starts_at_zero(tmp_path):
    _write(tmp_path / "original.wav", lead_sec=0.0)
    assert song_start_sec(tmp_path) == 0.0


def test_a_silence_too_short_to_matter_is_left(tmp_path):
    _write(tmp_path / "original.wav", lead_sec=0.2)
    assert song_start_sec(tmp_path) == 0.0


def test_a_quiet_intro_is_never_trimmed(tmp_path):
    # A soft intro at -50 dBFS (peak) from the first sample is sound, not
    # silence: there is nothing to skip.
    t = np.arange(int(RATE * 3.0)) / RATE
    soft = ((10 ** (-50 / 20)) * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    sf.write(str(tmp_path / "original.wav"), np.stack([soft, soft], axis=1), RATE, subtype="FLOAT")
    assert song_start_sec(tmp_path) == 0.0


def test_a_fade_in_is_not_cut_where_it_is_audible(tmp_path):
    # Silence, then a fade from nothing to 0.5 over three seconds. The start
    # may fall inside the fade only where it is still below -66 dBFS.
    fade = np.linspace(0, 0.5, int(RATE * 3.0))
    t = np.arange(len(fade)) / RATE
    wave = (fade * np.sin(2 * np.pi * 220 * t)).astype(np.float32)
    mono = np.concatenate([np.zeros(int(RATE * 1.0), dtype=np.float32), wave])
    sf.write(str(tmp_path / "original.wav"), np.stack([mono, mono], axis=1), RATE, subtype="FLOAT")
    start = song_start_sec(tmp_path)
    assert 0.9 <= start <= 1.0
    onset_index = int(start * RATE)
    # Nothing before the reported start is above the threshold.
    assert np.abs(mono[:onset_index]).max() <= 10 ** (-66 / 20)


def test_noise_below_the_threshold_counts_as_silence(tmp_path):
    # Noise at -80 dBFS (peak) then the tone.
    _write(tmp_path / "original.wav", lead_sec=1.5, lead_level=10 ** (-80 / 20), subtype="FLOAT")
    assert song_start_sec(tmp_path) == pytest.approx(1.5 - LEADING_SILENCE_MARGIN_SEC, abs=0.01)


def test_noise_above_the_threshold_counts_as_sound(tmp_path):
    # Noise at -50 dBFS from the first sample: the song has no silence.
    _write(tmp_path / "original.wav", lead_sec=1.5, lead_level=10 ** (-50 / 20), subtype="FLOAT")
    assert song_start_sec(tmp_path) == 0.0


def test_a_silent_song_is_left_alone(tmp_path):
    _write(tmp_path / "original.wav", lead_sec=3.0, tone_sec=0.0)
    assert song_start_sec(tmp_path) == 0.0


def test_a_silence_longer_than_the_lookahead_is_left_alone(tmp_path, monkeypatch):
    import app.pipeline.leading_silence as mod

    monkeypatch.setattr(mod, "LEADING_SILENCE_MAX_SEC", 1.0)
    _write(tmp_path / "original.wav", lead_sec=2.0)
    assert song_start_sec(tmp_path) == 0.0


def test_the_mix_is_read_when_there_is_no_original(tmp_path):
    _write(tmp_path / "mix.wav", lead_sec=1.0)
    assert song_start_sec(tmp_path) == pytest.approx(1.0 - LEADING_SILENCE_MARGIN_SEC, abs=0.002)


def test_the_earliest_stem_decides_without_a_whole_song_stem(tmp_path):
    _write(tmp_path / "drums.wav", lead_sec=3.0)
    _write(tmp_path / "bass.wav", lead_sec=1.0)
    _write(tmp_path / "vocals.wav", lead_sec=0.0, tone_sec=0.0)  # silent stem: no vote
    assert song_start_sec(tmp_path) == pytest.approx(1.0 - LEADING_SILENCE_MARGIN_SEC, abs=0.002)


def test_no_stems_is_zero(tmp_path):
    assert song_start_sec(tmp_path) == 0.0


def test_an_unreadable_stem_is_zero_not_an_error(tmp_path):
    (tmp_path / "original.wav").write_bytes(b"not audio")
    assert song_start_sec(tmp_path) == 0.0


def test_the_audio_is_not_touched(tmp_path):
    tmp_path = tmp_path / "stems"
    path = tmp_path / "original.wav"
    _write(path, lead_sec=2.0)
    before = (path.read_bytes(), path.stat().st_mtime_ns)
    song_start_sec(tmp_path)
    assert (path.read_bytes(), path.stat().st_mtime_ns) == before
    assert [p.name for p in tmp_path.iterdir()] == ["original.wav"]


def test_endpoint_reports_the_start(client, tmp_path):
    job = _done_job("abcdefabcd01")
    _write(tmp_path / job.id / "stems" / "original.wav", lead_sec=2.0)
    r = client.get(f"/api/jobs/{job.id}/start-offset")
    assert r.status_code == 200
    assert r.headers["cache-control"] == "no-cache"
    assert r.json()["start_sec"] == pytest.approx(2.0 - LEADING_SILENCE_MARGIN_SEC, abs=0.002)


def test_endpoint_says_zero_when_there_is_nothing_to_skip(client, tmp_path):
    job = _done_job("abcdefabcd02")
    _write(tmp_path / job.id / "stems" / "original.wav", lead_sec=0.0)
    assert client.get(f"/api/jobs/{job.id}/start-offset").json() == {"start_sec": 0.0}


def test_endpoint_unknown_job_is_404(client):
    assert client.get("/api/jobs/abcdefabcd99/start-offset").status_code == 404


def test_endpoint_unfinished_job_is_404(client, tmp_path):
    job = Job(id="abcdefabcd03")
    _jobs[job.id] = job
    assert client.get(f"/api/jobs/{job.id}/start-offset").status_code == 404


def test_endpoint_job_without_stems_is_404(client, tmp_path):
    job = _done_job("abcdefabcd04")
    assert client.get(f"/api/jobs/{job.id}/start-offset").status_code == 404


@pytest.mark.parametrize("bad", ["..", "../x", "%2e%2e%2fetc", "abcdefabcd0", "ABCDEFABCD01"])
def test_endpoint_rejects_a_crafted_id(client, bad):
    assert client.get(f"/api/jobs/{bad}/start-offset").status_code == 404
