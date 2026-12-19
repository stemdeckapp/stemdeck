"""The part files of a DeFormer job after the worker: collect moves them into
stems/ as whole families, the runner lists them in job.parts with peaks and
presence, and the selected mix sums the parts picked in their parent's place.

Every file is under tmp_path.
"""

from __future__ import annotations

import contextlib
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pytest
import soundfile as sf

from app.core.config import DEMUCS_MODEL, STEM_NAMES
from app.core.models import Job
from app.core.stem_parts import NATIVE_PART_NAMES, PARTS
from app.pipeline.collect import collect, make_selected_mix, mix_inputs
from app.pipeline.runner import _part_presence, _run_common, _settle_selected_parts
from tests.ffmpeg_probe import skip_without_ffmpeg

JOB = "abcdefabc990"


def _wav(path: Path, level: float, n: int = 4410) -> None:
    sf.write(str(path), np.full((n, 2), level, dtype=np.float32), 44100, subtype="PCM_16")


def _worker_output(job_dir: Path, names) -> Path:
    root = job_dir / DEMUCS_MODEL / "source"
    root.mkdir(parents=True)
    for name in names:
        _wav(root / f"{name}.wav", 0.01)
    return root


# ── collect ──


def test_whole_families_are_moved_beside_the_six(tmp_path):
    job_dir = tmp_path / JOB
    root = _worker_output(job_dir, [*STEM_NAMES, *NATIVE_PART_NAMES])

    found = collect(root, job_dir)

    assert found == list(STEM_NAMES)
    stems = job_dir / "stems"
    assert {p.stem for p in stems.iterdir()} == {*STEM_NAMES, *NATIVE_PART_NAMES}
    assert not (job_dir / DEMUCS_MODEL).exists()


@pytest.mark.parametrize(
    ("missing", "kept"),
    [
        ("rest", PARTS["guitar"]),  # other's family is incomplete
        ("guitar_electric", PARTS["other"]),  # guitar's family is incomplete
        ("guitar", PARTS["other"]),  # the parent itself is missing
    ],
)
def test_a_family_with_a_part_missing_is_dropped_whole(tmp_path, caplog, missing, kept):
    job_dir = tmp_path / JOB
    names = [n for n in (*STEM_NAMES, *NATIVE_PART_NAMES) if n != missing]
    root = _worker_output(job_dir, names)

    found = collect(root, job_dir)

    on_disk = {p.stem for p in (job_dir / "stems").iterdir()}
    assert on_disk - set(STEM_NAMES) == set(kept)
    assert missing not in found
    assert not (job_dir / DEMUCS_MODEL).exists(), "the dropped parts go with the rest"
    assert "incomplete" in caplog.text


def test_a_classic_job_collects_exactly_what_it_did(tmp_path):
    job_dir = tmp_path / JOB
    root = _worker_output(job_dir, STEM_NAMES)
    assert collect(root, job_dir) == list(STEM_NAMES)
    assert {p.stem for p in (job_dir / "stems").iterdir()} == set(STEM_NAMES)


# ── the selected mix ──


def _job(selected, parts=None) -> Job:
    return Job(id=JOB, selected_stems=list(selected), selected_parts=parts)


def test_the_mix_sums_the_parts_picked_in_their_parents_place():
    job = _job(["vocals", "guitar", "other"], ["guitar_acoustic", "keys", "wind"])
    assert mix_inputs(job, list(STEM_NAMES), NATIVE_PART_NAMES) == [
        "vocals",
        "guitar_acoustic",
        "keys",
        "wind",
    ]


def test_parts_the_song_does_not_have_leave_their_parent_in_the_mix():
    job = _job(["vocals", "other"], ["keys", "lead_vocals"])
    assert mix_inputs(job, list(STEM_NAMES), ()) == ["vocals", "other"]


def test_no_parts_picked_is_the_classic_mix():
    job = _job(["drums", "bass"])
    assert mix_inputs(job, list(STEM_NAMES), NATIVE_PART_NAMES) == ["drums", "bass"]


def test_one_part_picked_is_the_mix_link_itself(tmp_path):
    job = _job(["other"], ["keys"])
    stems = tmp_path / "stems"
    stems.mkdir()
    assert make_selected_mix(job, stems, list(STEM_NAMES), NATIVE_PART_NAMES) == (
        stems / "keys.wav"
    )


def test_the_mix_of_parts_is_their_sum(tmp_path):
    skip_without_ffmpeg()
    stems = tmp_path / "stems"
    stems.mkdir()
    for name, level in (("vocals", 0.1), ("other", 0.5), ("keys", 0.2), ("wind", 0.05)):
        _wav(stems / f"{name}.wav", level)
    job = _job(["vocals", "other"], ["keys", "wind"])

    out = make_selected_mix(job, stems, list(STEM_NAMES), NATIVE_PART_NAMES)

    assert out == stems / "mix.wav"
    data, _ = sf.read(str(out), dtype="float32")
    # vocals + keys + wind, never other: 0.35, not 0.85.
    assert float(np.median(data)) == pytest.approx(0.35, abs=2e-3)


# ── the runner ──


def test_part_presence_is_on_the_classic_scale():
    classic = {"vocals": 0.4, "other": 0.2}
    assert _part_presence(classic, {"keys": 0.1, "rest": 0.8}) == {"keys": 25, "rest": 100}
    assert _part_presence({}, {"keys": 0.1}) == {}
    assert _part_presence({"vocals": 0.0}, {"keys": 0.1}) == {"keys": 0}


def test_parts_of_a_family_not_made_are_not_kept_as_picked():
    job = _job(["vocals", "guitar", "other"], ["lead_vocals", "guitar_acoustic", "keys"])
    _settle_selected_parts(job, list(PARTS["other"]))
    assert job.selected_parts == ["lead_vocals", "keys"]
    _settle_selected_parts(job, [])
    assert job.selected_parts == ["lead_vocals"]
    job = _job(["other"], ["keys"])
    _settle_selected_parts(job, [])
    assert job.selected_parts is None
    assert job.selected_stems == ["other"], "the parent stays picked, whole"


def _common(job_dir: Path, found, mix_spy):
    return (
        patch("app.pipeline.runner.analyze"),
        patch("app.pipeline.runner.separate", return_value=job_dir / "model"),
        patch("app.pipeline.runner.collect", return_value=list(found)),
        patch("app.pipeline.runner.cleanup_source"),
        patch("app.pipeline.runner.make_original_track", return_value=None),
        patch("app.pipeline.runner.make_selected_mix", side_effect=mix_spy),
        patch("app.pipeline.runner.compute_beat_grid"),
        patch("app.pipeline.runner.detect_sections", return_value=[]),
        patch("app.pipeline.runner.refine_key_from_stems"),
    )


@pytest.mark.parametrize("with_parts", [True, False])
def test_the_runner_lists_the_parts_with_peaks_and_presence(tmp_path, with_parts):
    job = Job(
        id=JOB,
        duration_sec=1.0,
        selected_stems=["vocals", "other"],
        selected_parts=["keys"],
        auto_lyrics=False,
    )
    job_dir = tmp_path / JOB
    stems = job_dir / "stems"
    stems.mkdir(parents=True)
    for name in STEM_NAMES:
        _wav(stems / f"{name}.wav", 0.4 if name == "vocals" else 0.1)
    if with_parts:
        for name in NATIVE_PART_NAMES:
            _wav(stems / f"{name}.wav", 0.2 if name == "keys" else 0.01)
    mixed = []

    def mix_spy(job, stems_dir, found, parts=()):
        mixed.append(list(parts))

    with contextlib.ExitStack() as stack:
        for p in _common(job_dir, STEM_NAMES, mix_spy):
            stack.enter_context(p)
        _run_common(job, job_dir / "source.wav", job_dir)

    names = [s["name"] for s in job.stems]
    assert not set(names) & set(NATIVE_PART_NAMES), "never in stems"
    if not with_parts:
        assert job.parts is None
        assert job.selected_parts is None, "keys was not made: other plays whole"
        assert mixed == [[]]
        assert set(job.stem_presence) == set(STEM_NAMES)
        return
    assert [p["name"] for p in job.parts] == list(NATIVE_PART_NAMES)
    assert all(p["url"].startswith(f"/api/jobs/{JOB}/stems/") for p in job.parts)
    assert job.selected_parts == ["keys"]
    assert mixed == [list(NATIVE_PART_NAMES)]
    # Presence against the loudest classic stem (vocals 0.4).
    assert job.stem_presence["vocals"] == 100
    assert job.stem_presence["other"] == 25
    assert job.stem_presence["keys"] == 50
    peaks = (stems / "peaks.json").read_text(encoding="utf-8")
    assert all(f'"{name}"' in peaks for name in NATIVE_PART_NAMES)
    assert set(job.stem_rms) >= set(NATIVE_PART_NAMES)
