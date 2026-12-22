"""DeFormer's part files (app.core.stem_parts), made by the separation worker.

A job whose plan is one DeFormer for all five stems, asked to keep its native
slots, writes nine part files beside the classic six: the two guitars beside
guitar, six instruments and "rest" beside other. One shared scale covers all
fifteen, and each family adds up to its parent sample for sample. The twelve
slots of the pass are summed into a file in the job folder, never into
memory, and that file is gone after the job.

No real model in process: the Slots stand-in of test_deformer_worker (slot k
is the input times k + 1). In a real worker process: the tiny checkpoint of
test_deformer_inference. Every file is under tmp_path.
"""

# The worker tests' fixtures (engine, said) are imported and taken as arguments.
# ruff: noqa: F811

from __future__ import annotations

import json
import os
import subprocess
import wave
from collections import namedtuple
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from app.core.stem_models import SELECTABLE_STEMS  # noqa: E402
from app.core.stem_parts import NATIVE_PART_NAMES, PARTS  # noqa: E402
from app.pipeline import collect, deformer, demucs_worker, separate, stem_plan  # noqa: E402
from tests.test_deformer_inference import Copy  # noqa: E402
from tests.test_deformer_worker import (  # noqa: E402, F401
    DM,
    DS,
    ROOT,
    SIX,
    _Base,
    _checkpoint,
    _child,
    _env,
    _fresh,
    _job,
    _processor_allowed,
    engine,
    said,
)

ALL_DM = dict.fromkeys(SELECTABLE_STEMS, DM)
CLASSIC = (*SELECTABLE_STEMS, "other")
ALL_FILES = {*CLASSIC, *NATIVE_PART_NAMES}
FULL = 2**15 - 1
# -84 dBFS, in 16-bit steps: the bound on how far a derived part may stray.
BOUND_84_DBFS = 10 ** (-84 / 20) * FULL


def _accumulators(folder: Path) -> list[str]:
    return [p.name for p in folder.iterdir() if deformer.ACCUMULATOR_RE.match(p.name)]


def _read(path: Path) -> np.ndarray:
    """A 16-bit stereo WAV's samples, channels first, as int64."""
    with wave.open(str(path)) as w:
        assert (w.getsampwidth(), w.getnchannels()) == (2, 2)
        data = np.frombuffer(w.readframes(w.getnframes()), "<i2")
    return data.reshape(-1, 2).T.astype(np.int64)


@pytest.fixture
def song(tmp_path, monkeypatch):
    """A noise song the worker loads (demucs.separate.load_track stubbed),
    and its job folder."""
    import demucs.separate

    rng = np.random.default_rng(11)
    mix = torch.from_numpy((rng.standard_normal((2, 20_000)) * 0.005).astype(np.float32))
    monkeypatch.setattr(demucs.separate, "load_track", lambda path, channels, rate: mix.clone())
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    return mix, job_dir


@pytest.fixture
def written(monkeypatch):
    """The float stems and parts handed to _write_with_parts, copied."""
    seen: dict[str, dict] = {}
    real = demucs_worker._write_with_parts

    def spy(stems, parts, out_dir, samplerate, save_audio):
        seen["stems"] = {k: v.clone() for k, v in stems.items()}
        seen["parts"] = {k: v.clone() for k, v in parts.items()}
        return real(stems, parts, out_dir, samplerate, save_audio)

    monkeypatch.setattr(demucs_worker, "_write_with_parts", spy)
    return seen


def _run(engine, job_dir: Path, monkeypatch, plan=None, keep=True) -> Path:
    _, _, files = engine
    monkeypatch.setattr(demucs_worker, "_deformer_files", lambda raw: files)
    req = {
        "source": str(job_dir.parent / "song.wav"),
        "job_dir": str(job_dir),
        "plan": plan or ALL_DM,
        "keep_native": keep,
        "deformer_limits": {"cpu": True},
    }
    demucs_worker._run_one_job(demucs_worker.Models(SIX, _Base()), "cpu", req)
    return job_dir / demucs_worker.DEMUCS_MODEL / "song"


# ── the files ──


def test_a_job_with_parts_writes_the_nine_beside_the_six(engine, said, song, monkeypatch):
    model, _, _ = engine
    _, job_dir = song
    during: list[list[str]] = []
    real = deformer.separate

    def spy(m, wav, device, names, progress=None, accumulator=None):
        # The slots are summed into the file in the job folder.
        assert accumulator is not None
        during.append(_accumulators(job_dir))
        out = real(m, wav, device, names, progress, accumulator=accumulator)
        base = accumulator.data_ptr()
        end = base + accumulator.numel() * accumulator.element_size()
        assert all(base <= v.data_ptr() < end for v in out.values()), "views of the file"
        return out

    monkeypatch.setattr(deformer, "separate", spy)

    out = _run(engine, job_dir, monkeypatch)

    assert {p.stem for p in out.iterdir()} == ALL_FILES
    assert len(during) == 1 and len(during[0]) == 1
    assert _accumulators(job_dir) == [], "the file is gone after the job"
    assert not any("could not" in ln or "left for" in ln for ln in said)


def test_each_family_adds_up_to_its_parent_sample_for_sample(
    engine, said, song, written, monkeypatch
):
    mix, job_dir = song
    out = _run(engine, job_dir, monkeypatch)
    pcm = {name: _read(out / f"{name}.wav") for name in ALL_FILES}

    # Exactly, in the integers the files hold.
    for parent in ("guitar", "other"):
        total = sum(pcm[name] for name in PARTS[parent])
        assert np.array_equal(total, pcm[parent]), parent
    six = sum(pcm[name] for name in PARTS["other"][:-1])
    assert np.array_equal(pcm["rest"], pcm["other"] - six), "rest = other minus the six"

    # Each file against its exact value: half a step for one rounded on its
    # own, more for the last of a family, which carries its siblings'.
    stems, parts = written["stems"], written["parts"]
    rest = stems["other"]
    for name in PARTS["other"][:-1]:  # in the worker's order (_family_rest)
        rest = rest - parts[name]
    floats = {**stems, **parts, "rest": rest}
    scale = stem_plan.shared_scale(floats)
    exact = {k: v.double().numpy() / scale * FULL for k, v in floats.items()}
    err = {name: np.abs(pcm[name] - exact[name]) for name in ALL_FILES}
    for name in ALL_FILES - {"guitar_electric", "rest"}:
        assert err[name].max() <= 0.5 + 1e-2, name
    assert err["guitar_electric"].max() <= 1.0 + 1e-2
    assert err["rest"].max() <= 3.5 + 1e-2
    rms = float(np.sqrt(np.mean((pcm["rest"] - exact["rest"]) ** 2)))
    assert rms < BOUND_84_DBFS, f"rest is {rms:.3f} steps RMS off, over -84 dBFS"

    # The classic six still add up to the song, with one scale for all.
    song_pcm = mix.double().numpy() / scale * FULL
    assert np.abs(sum(pcm[name] for name in CLASSIC) - song_pcm).max() <= 3.0 + 1e-2


def test_one_scale_covers_the_classic_stems_and_the_parts(engine, said, song, monkeypatch):
    """The Slots stand-in makes "rest" the loudest file (77 times the input):
    the shared scale must be set by it, so it reaches the ceiling and nothing
    is over it."""
    _, job_dir = song
    out = _run(engine, job_dir, monkeypatch)
    peaks = {name: int(np.abs(_read(out / f"{name}.wav")).max()) for name in ALL_FILES}
    ceiling = stem_plan.CLAMP_CEILING * FULL
    # A family's last part carries its siblings' rounding: a few steps.
    for name, peak in peaks.items():
        assert peak <= ceiling + (4 if name in ("guitar_electric", "rest") else 0.5), name
    assert peaks["rest"] >= 0.999 * ceiling
    assert max(peaks, key=peaks.get) == "rest"
    assert sum(ln.startswith("@@SCALE@@") for ln in said) == 1


def test_without_keep_native_the_classic_write_is_unchanged(engine, said, song, monkeypatch):
    _, job_dir = song
    import demucs.audio

    calls = []
    real = demucs.audio.save_audio

    def spy(wav, path, **kw):
        calls.append((Path(path).stem, wav.dtype, kw["clip"]))
        return real(wav, path, **kw)

    monkeypatch.setattr(demucs.audio, "save_audio", spy)
    opened = []
    monkeypatch.setattr(deformer, "DiskAccumulator", lambda folder: opened.append(folder))

    out = _run(engine, job_dir, monkeypatch, keep=False)

    assert {p.stem for p in out.iterdir()} == set(CLASSIC)
    assert calls == [(name, torch.float32, "clamp") for name in CLASSIC]
    assert opened == [], "no accumulator without keep_native"


def test_a_classic_demucs_job_writes_what_it_always_did(engine, said, song, monkeypatch):
    """A plan without DeFormer, keep_native or not: the six, float, clamp."""
    _, job_dir = song
    out = _run(engine, job_dir, monkeypatch, plan=dict.fromkeys(SELECTABLE_STEMS, SIX))
    assert {p.stem for p in out.iterdir()} == set(CLASSIC)
    assert _accumulators(job_dir) == []
    assert any("keep_native ignored" in ln for ln in said)


@pytest.mark.parametrize(
    "plan",
    [
        {**ALL_DM, "drums": SIX},  # mixed with Demucs
        {**ALL_DM, "piano": DS},  # two DeFormers
    ],
)
def test_a_plan_that_is_not_one_deformer_makes_no_parts(engine, said, song, monkeypatch, plan):
    _, job_dir = song
    _, _, files = engine
    files[DS] = files[DM]
    out = _run(engine, job_dir, monkeypatch, plan=plan)
    assert {p.stem for p in out.iterdir()} == set(CLASSIC)
    assert any("keep_native ignored" in ln for ln in said)
    assert _accumulators(job_dir) == []


# ── a disk without room ──


def test_a_disk_without_room_makes_the_classic_six(engine, said, song, monkeypatch):
    model, _, _ = engine
    _, job_dir = song
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(deformer.shutil, "disk_usage", lambda p: usage(10, 10, 0))

    out = _run(engine, job_dir, monkeypatch)

    assert {p.stem for p in out.iterdir()} == set(CLASSIC)
    assert any(ln.startswith("deformer: no room on the disk") for ln in said)
    # Only the six slots the stems need were summed, in memory.
    assert model.asked == [deformer.natives_for(SELECTABLE_STEMS)]
    assert _accumulators(job_dir) == []


def test_a_reservation_the_disk_refuses_leaves_no_file(engine, said, song, monkeypatch):
    _, job_dir = song

    def full(path, size):
        path.write_bytes(b"\0" * 8)
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(deformer, "_reserve", full)

    out = _run(engine, job_dir, monkeypatch)

    assert {p.stem for p in out.iterdir()} == set(CLASSIC)
    assert any(ln.startswith("deformer: no room on the disk") for ln in said)
    assert _accumulators(job_dir) == []


def test_room_counts_the_wavs_the_job_writes(tmp_path, monkeypatch):
    tmp_path = tmp_path / "job"
    tmp_path.mkdir()
    usage = namedtuple("usage", "total used free")
    size = 12 * 2 * 1000 * 4
    beside = deformer.wav_bytes(1000, 2, 15)
    just = size + beside + deformer.ACCUMULATOR_MARGIN_BYTES
    monkeypatch.setattr(deformer.shutil, "disk_usage", lambda p: usage(0, 0, just - 1))
    with pytest.raises(deformer.NoRoom):
        deformer.DiskAccumulator(tmp_path).open((12, 2, 1000), beside)
    monkeypatch.setattr(deformer.shutil, "disk_usage", lambda p: usage(0, 0, just))
    acc = deformer.DiskAccumulator(tmp_path)
    tensor = acc.open((12, 2, 1000), beside)
    assert tensor.shape == (12, 2, 1000) and tensor.dtype == torch.float32
    assert float(tensor.abs().max()) == 0.0
    assert acc.path is not None and acc.path.stat().st_size == size
    del tensor
    closed = acc.close()
    assert closed is True
    assert list(tmp_path.iterdir()) == []


# ── the accumulator file ──


def test_the_file_has_the_name_the_startup_sweep_removes(tmp_path):
    jobs = tmp_path / "jobs"
    job_dir = jobs / "abcdefabcd33"
    job_dir.mkdir(parents=True)
    (job_dir / "metadata.json").write_text("{}", encoding="utf-8")
    acc = deformer.DiskAccumulator(job_dir)
    acc.open((1, 2, 64), 0)
    name = acc.path.name
    assert deformer.ACCUMULATOR_RE.match(name) and collect._JOB_TEMP_FILE_RE.match(name)
    acc._tensor = acc._array = None  # as a worker killed mid-pass leaves it
    import gc

    gc.collect()

    assert collect.sweep_crash_leftovers(jobs, []) == 1
    assert sorted(p.name for p in job_dir.iterdir()) == ["metadata.json"]


def test_the_parent_removes_only_accumulator_files(tmp_path):
    tmp_path = tmp_path / "job"
    tmp_path.mkdir()
    keep = ["metadata.json", "source.wav", ".deformer-acc-short.tmp", "deformer-acc-x.tmp"]
    for name in keep:
        (tmp_path / name).write_bytes(b"x")
    leftover = tmp_path / f".deformer-acc-{'a' * 32}.tmp"
    leftover.write_bytes(b"\0" * 16)
    (tmp_path / f".deformer-acc-{'b' * 32}.tmp").mkdir()

    separate._remove_accumulators(tmp_path)

    assert not leftover.exists()
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted(
        [*keep, f".deformer-acc-{'b' * 32}.tmp"]
    ), "a folder of that name is not the file"


# ── the vendored seam ──


def test_the_vendored_separator_sums_into_the_buffer_it_is_given():
    inference = deformer.import_inference()
    wav = torch.randn(2, 4321)
    model = Copy()
    plain = inference.separate(model, wav)
    shape = inference.accumulator_shape(model, wav.shape[-1], 12)
    assert shape == (12, 2, 4321)
    buffer = torch.zeros(shape)
    given = inference.separate(model, wav, accumulator=buffer)
    for name, audio in plain.items():
        assert torch.equal(given[name], audio), name
        assert given[name].untyped_storage().data_ptr() == buffer.untyped_storage().data_ptr()


def test_a_short_input_is_summed_into_one_full_window():
    inference = deformer.import_inference()
    model = Copy(segment=1000)
    assert inference.accumulator_shape(model, 10, 3) == (3, 2, 1000)
    out = inference.separate(
        model, torch.ones(2, 10), stems=["drums"], accumulator=torch.zeros(1, 2, 1000)
    )
    assert out["drums"].shape == (2, 10)


@pytest.mark.parametrize(
    "buffer",
    [
        torch.zeros(12, 2, 999),
        torch.zeros(12, 2, 1000, dtype=torch.float64),
        torch.zeros(11, 2, 1000),
    ],
)
def test_a_buffer_of_another_shape_or_type_is_refused(buffer):
    inference = deformer.import_inference()
    with pytest.raises(ValueError):
        inference.separate(Copy(), torch.zeros(2, 1000), accumulator=buffer)


# ── the real worker process ──


def _parts_job(tmp_path: Path, seconds: float) -> tuple[list[str], str, Path]:
    path, spec = _checkpoint(tmp_path)
    req, job_dir, _ = _job(tmp_path, seconds, spec)
    body = json.loads(req)
    body["keep_native"] = True
    return _child({DS: (spec["sha256"], spec["size"])}), json.dumps(body), job_dir


def test_the_worker_writes_the_parts_with_a_real_model(tmp_path):
    cmd, req, job_dir = _parts_job(tmp_path, 1.5)

    r = subprocess.run(
        cmd,
        input=req + "\n",
        capture_output=True,
        text=True,
        cwd=ROOT,
        env=_env(tmp_path),
        timeout=300,
    )

    assert r.returncode == 0, r.stderr
    assert "@@DONE@@" in r.stderr
    out = job_dir / SIX / "song"
    # The stand-in demucs writes each tensor with np.save under the .wav name.
    pcm = {p.stem: np.load(p).astype(np.int64) for p in out.iterdir()}
    assert set(pcm) == ALL_FILES
    for parent in ("guitar", "other"):
        assert np.array_equal(sum(pcm[name] for name in PARTS[parent]), pcm[parent]), parent
    assert sorted(p.name for p in job_dir.iterdir()) == [SIX], "no accumulator left"


def test_a_worker_stopped_mid_pass_leaves_a_file_the_parent_removes(tmp_path):
    """The parent stops a worker by killing it: the worker cleans nothing up,
    so the parent removes the accumulator once the process has exited."""
    cmd, req, job_dir = _parts_job(tmp_path, 20.0)
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stderr=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        text=True,
        cwd=ROOT,
        env=_env(tmp_path),
    )
    try:
        assert proc.stdin is not None and proc.stderr is not None
        proc.stdin.write(req + "\n")
        proc.stdin.flush()
        for line in proc.stderr:
            if line.strip().endswith("%"):
                break
        assert len(_accumulators(job_dir)) == 1, "summing into the file"
        proc.terminate()
        proc.wait(timeout=30)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=30)
        for pipe in (proc.stdin, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except OSError:
                    # Best-effort pipe close in teardown; the process is already terminated.
                    pass

    separate._remove_accumulators(job_dir)

    assert list(job_dir.iterdir()) == [], "no stems, no parts, no accumulator"


def test_the_failure_path_closes_the_file_when_it_can(engine, said, song, monkeypatch):
    """A pass that fails after the file was opened: the worker tries to
    remove it (it can wherever no view is left, and on Linux and macOS while
    one is), and says so when it cannot; the parent removes it after the
    worker exits."""
    _, job_dir = song

    def fails(m, wav, device, names, progress=None, accumulator=None):
        raise RuntimeError("boom")

    monkeypatch.setattr(deformer, "separate", fails)
    with pytest.raises(demucs_worker.DeFormerFailed) as exc_info:
        _run(engine, job_dir, monkeypatch)
    assert exc_info.value.code == "run_failed"
    left = _accumulators(job_dir)
    assert left == [] or any("left for the server" in ln for ln in said)
    del exc_info
    import gc

    gc.collect()
    separate._remove_accumulators(job_dir)
    assert _accumulators(job_dir) == []
    assert not (job_dir / demucs_worker.DEMUCS_MODEL).exists()


def test_nothing_is_written_with_a_path_or_a_percent(engine, said, song, monkeypatch):
    """The parent reads "NN%" anywhere as progress and shows the tail: the
    lines this adds say neither a percent nor a path."""
    _, job_dir = song
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(deformer.shutil, "disk_usage", lambda p: usage(10, 10, 0))
    _run(engine, job_dir, monkeypatch)
    added = [ln for ln in said if ln.startswith("deformer:")]
    assert added and not any("%" in ln or os.sep in ln for ln in added)
