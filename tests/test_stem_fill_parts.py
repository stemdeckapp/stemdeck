"""A fill (app/pipeline/stem_fill.py) on a song with DeFormer parts
(app.core.stem_parts): it never makes a part, never drops one, and a missing
parent whose whole family is on disk is the sum of that family, so the family
still adds up to it."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from app.core.config import STEM_NAMES
from app.core.models import Job
from app.core.registry import _jobs, parts_on_disk
from app.core.stem_parts import PARTS
from app.pipeline import stem_fill as fill_mod

JOB = "fa11fa11fa11"
SR = 44100
FRAMES = SR


def _noise(seed: int, amp: float = 0.05) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return np.rint(rng.standard_normal((FRAMES, 2)) * amp * 32768).astype(np.int64)


def _write(path: Path, data: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), np.clip(data, -32768, 32767).astype(np.int16), SR, subtype="PCM_16")


def _read(path: Path) -> np.ndarray:
    return sf.read(str(path), dtype="int16", always_2d=True)[0].astype(np.int64)


@pytest.fixture
def jobs_dir():
    from app.core import config

    yield config.JOBS_DIR
    _jobs.pop(JOB, None)


@pytest.fixture(autouse=True)
def _no_real_separation(monkeypatch):
    def refuse(*_a, **_kw):
        raise AssertionError("a test reached the real separation")

    monkeypatch.setattr(fill_mod, "separate", refuse)
    monkeypatch.setattr(fill_mod, "download", refuse)


def _song(jobs_dir: Path, *, missing: tuple[str, ...], parts: tuple[str, ...]) -> tuple[Job, dict]:
    """A WAV song with the six stems but `missing`, and the part files
    `parts`. Guitar's parts add up to guitar, other's to other."""
    stems_dir = jobs_dir / JOB / "stems"
    values = {name: _noise(i + 1) for i, name in enumerate(STEM_NAMES)}
    acoustic = values["guitar"] // 2
    part_values = {"guitar_acoustic": acoustic, "guitar_electric": values["guitar"] - acoustic}
    named = [p for p in PARTS["other"] if p != "rest"]
    for i, name in enumerate(named):
        part_values[name] = _noise(100 + i, 0.01)
    part_values["rest"] = values["other"] - sum(part_values[n] for n in named)
    for name, data in values.items():
        if name not in missing:
            _write(stems_dir / f"{name}.wav", data)
    for name in parts:
        _write(stems_dir / f"{name}.wav", part_values[name])
    _write(jobs_dir / JOB / "source.wav", sum(values.values()))
    job = Job(
        id=JOB,
        status="done",
        title="Song",
        source_url="local:Song",
        separation_quality="standard",
        stem_presence={n: 50 for n in STEM_NAMES if n not in missing},
    )
    job.stems = [
        {"name": n, "url": f"/api/jobs/{JOB}/stems/{n}.wav"} for n in STEM_NAMES if n not in missing
    ]
    job.parts = parts_on_disk(JOB, stems_dir)
    _jobs[JOB] = job
    return job, {**values, **part_values}


def _bytes(stems_dir: Path, names) -> dict[str, bytes]:
    return {n: (stems_dir / f"{n}.wav").read_bytes() for n in names}


def test_a_missing_parent_with_its_whole_family_is_their_sum(jobs_dir):
    all_parts = (*PARTS["guitar"], *PARTS["other"])
    job, values = _song(jobs_dir, missing=("guitar", "other"), parts=all_parts)
    stems_dir = jobs_dir / JOB / "stems"
    before = _bytes(stems_dir, all_parts)
    # No separation runs (the autouse fixture fails the test if one does).
    added = fill_mod.fill_stems(job, jobs_dir / JOB, ["guitar", "other"], None)
    assert added == ["guitar", "other"]
    assert np.array_equal(_read(stems_dir / "guitar.wav"), values["guitar"])
    assert np.array_equal(_read(stems_dir / "other.wav"), values["other"])
    # Every part stays, byte for byte, and is still listed.
    assert _bytes(stems_dir, all_parts) == before
    assert [p["name"] for p in job.parts] == list(all_parts)
    assert {"guitar", "other"} <= {s["name"] for s in job.stems}


def test_a_family_missing_a_part_has_its_parent_separated_and_no_part_made(jobs_dir, monkeypatch):
    job, values = _song(jobs_dir, missing=("guitar",), parts=("guitar_acoustic",))
    stems_dir = jobs_dir / JOB / "stems"
    fragment = (stems_dir / "guitar_acoustic.wav").read_bytes()
    calls = []

    def run(stand_in, source, work, quality=None, plan=None):
        calls.append(plan)
        root = work / "run"
        for name in STEM_NAMES:
            _write(root / f"{name}.wav", values[name])
        # A run that writes parts too: the fill never places one.
        _write(root / "guitar_electric.wav", values["guitar_electric"])
        return root

    monkeypatch.setattr(fill_mod, "separate", run)
    added = fill_mod.fill_stems(job, jobs_dir / JOB, ["guitar"], jobs_dir / JOB / "source.wav")
    assert added == ["guitar"] and len(calls) == 1
    assert not (stems_dir / "guitar_electric.wav").exists()
    assert (stems_dir / "guitar_acoustic.wav").read_bytes() == fragment
    assert job.parts is None


def test_a_song_without_parts_fills_as_before(jobs_dir, monkeypatch):
    job, values = _song(jobs_dir, missing=("guitar",), parts=())
    stems_dir = jobs_dir / JOB / "stems"

    def run(stand_in, source, work, quality=None, plan=None):
        root = work / "run"
        for name in STEM_NAMES:
            _write(root / f"{name}.wav", values[name])
        return root

    monkeypatch.setattr(fill_mod, "separate", run)
    added = fill_mod.fill_stems(job, jobs_dir / JOB, ["guitar"], jobs_dir / JOB / "source.wav")
    assert added == ["guitar"]
    assert np.array_equal(_read(stems_dir / "guitar.wav"), values["guitar"])
    assert job.parts is None and "parts" not in job.to_record()
