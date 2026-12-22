"""The parts a stem can be heard as (app/core/stem_parts.py) and where a song
keeps them: the names and family rules, the native-slot map, the Job fields,
the registry (rebuild from a folder, type repair, URLs) and the storage stage.

The API's whitelists and overlap refusals are in tests/test_stem_parts_api.py.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

from app.core import registry as _registry
from app.core import settings
from app.core.config import EXTRA_STEM_NAMES, STEM_NAMES
from app.core.models import Job
from app.core.registry import _jobs
from app.core.stem_models import DEFORMER_NATIVE, NATIVE_TO_CLASSIC, NATIVE_TO_PART
from app.core.stem_parts import (
    NATIVE_PART_NAMES,
    PART_NAMES,
    PARTS,
    complete_families,
    overlap_detail,
    overlaps,
    parent_of,
    parents_of,
)
from app.pipeline import stem_storage
from tests.ffmpeg_probe import skip_without_ffmpeg

GUITAR_PARTS = ("guitar_acoustic", "guitar_electric")
OTHER_PARTS = ("strings", "sitar", "pitched_percussion", "keys", "wind", "sfx", "rest")


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    _registry._pending_resume.clear()
    yield
    _jobs.clear()
    _registry._pending_resume.clear()


# ── Names and family rules ──


def test_the_families_and_their_ids():
    assert PARTS == {
        "vocals": ("lead_vocals", "backing_vocals"),
        "guitar": GUITAR_PARTS,
        "other": OTHER_PARTS,
    }
    assert ("lead_vocals", "backing_vocals", *GUITAR_PARTS, *OTHER_PARTS) == PART_NAMES
    assert (*GUITAR_PARTS, *OTHER_PARTS) == NATIVE_PART_NAMES


def test_the_existing_names_are_unchanged():
    """Parts sit beside the classic six: no existing constant moved."""
    assert STEM_NAMES == ("vocals", "drums", "bass", "guitar", "piano", "other")
    assert EXTRA_STEM_NAMES == ("lead_vocals", "backing_vocals")
    assert set(PARTS["vocals"]) == set(EXTRA_STEM_NAMES)


def test_no_part_is_a_stem_or_a_reserved_name():
    assert not set(PART_NAMES) & {*STEM_NAMES, "original", "mix", "click"}
    assert len(set(PART_NAMES)) == len(PART_NAMES)


def test_parent_of():
    assert parent_of("guitar_acoustic") == "guitar"
    assert parent_of("rest") == "other"
    assert parent_of("lead_vocals") == "vocals"
    assert parent_of("guitar") is None
    assert parent_of("banjo") is None


def test_complete_families_drops_incomplete_ones():
    assert complete_families([]) == ()
    assert complete_families(GUITAR_PARTS) == ("guitar",)
    assert complete_families(["guitar_acoustic"]) == ()
    assert complete_families([*GUITAR_PARTS, *OTHER_PARTS[:-1]]) == ("guitar",)
    every = complete_families([*PART_NAMES, "drums"])
    assert every == ("vocals", "guitar", "other")


def test_overlaps_is_a_parent_with_any_of_its_parts():
    assert overlaps(["guitar", "guitar_electric"]) == ("guitar",)
    assert overlaps(["other", "rest", "drums"]) == ("other",)
    assert overlaps(["vocals", "backing_vocals"]) == ("vocals",)
    # A part with another family's parent is no overlap.
    assert overlaps(["guitar", "rest", "lead_vocals"]) == ()
    assert overlaps(["guitar_acoustic", "guitar_electric"]) == ()
    assert overlaps(["vocals", "drums", "bass", "guitar", "piano", "other"]) == ()


def test_parents_of_is_any_part():
    assert parents_of([]) == frozenset()
    assert parents_of(["drums", "original"]) == frozenset()
    assert parents_of(["guitar_acoustic"]) == {"guitar"}
    assert parents_of(["lead_vocals", "sfx"]) == {"vocals", "other"}


def test_the_vocals_overlap_message_is_the_one_clients_know():
    assert overlap_detail("vocals") == (
        "vocals cannot be combined with lead_vocals/backing_vocals (same signal)"
    )
    assert overlap_detail("guitar") == (
        "guitar cannot be combined with guitar_acoustic/guitar_electric (same signal)"
    )


# ── The native slots ──


def test_native_to_part_maps_each_extra_slot_to_its_part():
    assert set(NATIVE_TO_PART) <= set(DEFORMER_NATIVE)
    assert set(NATIVE_TO_PART.values()) == set(NATIVE_PART_NAMES) - {"rest"}
    assert len(set(NATIVE_TO_PART.values())) == len(NATIVE_TO_PART)
    # Each part's slot makes its parent stem, or stays in the residual.
    for slot, part in NATIVE_TO_PART.items():
        assert NATIVE_TO_CLASSIC.get(slot, "other") == parent_of(part)


# ── The Job fields ──


def test_a_job_without_parts_has_the_record_it_had_before():
    job = Job(id="a0b1c2d3e4f5", status="done", title="Classic")
    record = job.to_record()
    assert "parts" not in record and "selected_parts" not in record
    again = Job.from_record(json.loads(json.dumps(record)))
    assert again.parts is None and again.selected_parts is None
    assert again.to_record() == record
    state = job.to_state()
    assert state["parts"] is None and state["selected_parts"] is None


def test_a_job_with_parts_keeps_them_in_its_record():
    parts = [{"name": n, "url": f"/api/jobs/a0b1c2d3e4f5/stems/{n}.mp3"} for n in GUITAR_PARTS]
    job = Job(id="a0b1c2d3e4f5", status="done", parts=parts, selected_parts=["guitar_acoustic"])
    again = Job.from_record(json.loads(json.dumps(job.to_record())))
    assert again.parts == parts
    assert again.selected_parts == ["guitar_acoustic"]
    # The choice is kept in metadata.json; the parts are the files, as the
    # stems are.
    assert "selected_parts" in _registry.SAVED_FIELDS
    assert "parts" not in _registry.SAVED_FIELDS and "stems" not in _registry.SAVED_FIELDS


@pytest.mark.parametrize(
    ("field", "bad"),
    [
        ("parts", "guitar_acoustic"),
        ("parts", [{"name": "banjo", "url": "/x"}]),
        ("parts", [{"name": "guitar", "url": "/x"}]),
        ("parts", [{"name": "lead_vocals", "url": "/x"}]),
        ("parts", [{"name": "rest", "url": 3}]),
        ("parts", [{"name": "rest", "url": "/x", "extra": 1}]),
        ("parts", [{"name": "rest", "url": "/x"}, {"name": "rest", "url": "/x"}]),
        ("selected_parts", "rest"),
        ("selected_parts", ["banjo"]),
        ("selected_parts", ["rest", "rest"]),
        ("selected_parts", [1]),
    ],
)
def test_a_damaged_value_is_reset_to_none(field, bad):
    job = Job.from_record({"id": "a0b1c2d3e4f5", field: bad})
    assert field in _registry._repair_field_types(job)
    assert getattr(job, field) is None


def test_good_values_are_kept():
    job = Job.from_record(
        {
            "id": "a0b1c2d3e4f5",
            "parts": [{"name": "rest", "url": "/api/jobs/a0b1c2d3e4f5/stems/rest.wav"}],
            "selected_parts": ["lead_vocals", "rest"],
        }
    )
    assert _registry._repair_field_types(job) == []


# ── The registry ──


def _song(jobs_dir: Path, job_id: str, names, meta: dict | None = None) -> Path:
    job_dir = jobs_dir / job_id
    stems = job_dir / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    for name in names:
        (stems / f"{name}.wav").write_bytes(f"RIFF{name}".encode())
    (job_dir / "metadata.json").write_text(
        json.dumps({"title": "Song", **(meta or {})}, indent=2) + "\n", encoding="utf-8"
    )
    _registry.mark_stems_complete(job_dir)
    return job_dir


def test_rebuild_takes_whole_families_from_the_disk(tmp_path):
    # Guitar whole, other missing "rest": only the guitars are parts.
    names = (*STEM_NAMES, *GUITAR_PARTS, *OTHER_PARTS[:-1])
    job_dir = _song(tmp_path, "a0b1c2d3e401", names)
    job, _ = _registry._rebuild_from_folder(job_dir)
    assert [p["name"] for p in job.parts] == list(GUITAR_PARTS)
    assert job.parts[0]["url"] == "/api/jobs/a0b1c2d3e401/stems/guitar_acoustic.wav"
    # Never in stems: an older reader of stems would play guitar twice.
    assert {s["name"] for s in job.stems} == {*STEM_NAMES}
    assert job.selected_stems == list(STEM_NAMES)


def test_rebuild_with_every_part_and_the_saved_choice(tmp_path):
    names = (*STEM_NAMES, *NATIVE_PART_NAMES)
    meta = {
        "selected_parts": ["guitar_electric", "rest"],
        # metadata.json may be older than the files: the disk wins.
        "parts": [{"name": "sitar", "url": "/old"}],
    }
    job_dir = _song(tmp_path, "a0b1c2d3e402", names, meta)
    job, had_saved = _registry._rebuild_from_folder(job_dir)
    assert [p["name"] for p in job.parts] == list(NATIVE_PART_NAMES)
    assert job.selected_parts == ["guitar_electric", "rest"]
    assert had_saved


def test_rebuild_of_a_classic_song_has_no_parts(tmp_path):
    job_dir = _song(tmp_path, "a0b1c2d3e403", (*STEM_NAMES, *EXTRA_STEM_NAMES))
    job, _ = _registry._rebuild_from_folder(job_dir)
    assert job.parts is None and job.selected_parts is None
    assert job.vocal_split == "done"


def test_an_interrupted_job_whose_parts_landed_gets_them(tmp_path):
    job = Job(id="a0b1c2d3e404", status="separating", title="Nearly", selected_parts=["rest"])
    _jobs[job.id] = job
    _registry.persist(tmp_path)
    _song(tmp_path, job.id, (*STEM_NAMES, *NATIVE_PART_NAMES))
    _jobs.clear()
    _registry.restore(tmp_path)
    restored = _jobs[job.id]
    assert restored.status == "done"
    assert [p["name"] for p in restored.parts] == list(NATIVE_PART_NAMES)
    assert restored.selected_parts == ["rest"]


def test_refresh_stem_urls_covers_parts(tmp_path):
    stems = _song(tmp_path, "a0b1c2d3e405", ("guitar", *GUITAR_PARTS)) / "stems"
    job = Job(
        id="a0b1c2d3e405",
        status="done",
        stems=[{"name": "guitar", "url": "/api/jobs/a0b1c2d3e405/stems/guitar.wav"}],
        parts=[{"name": n, "url": f"/api/jobs/a0b1c2d3e405/stems/{n}.wav"} for n in GUITAR_PARTS],
        stem_revisions={"guitar_electric": 2},
    )
    _registry.refresh_stem_urls(job, stems)
    assert job.parts[0]["url"] == "/api/jobs/a0b1c2d3e405/stems/guitar_acoustic.wav"
    assert job.parts[1]["url"] == "/api/jobs/a0b1c2d3e405/stems/guitar_electric.wav?v=2"


def _digest(folder: Path) -> dict[str, str]:
    return {
        str(p.relative_to(folder)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(folder.rglob("*"))
        if p.is_file()
    }


def test_a_classic_song_is_byte_for_byte_what_it_was(tmp_path):
    """The new fields change nothing for a song without parts: its record in
    registry.json, its metadata.json and its stem files are the same bytes
    after a restart and a save."""
    job_dir = _song(tmp_path, "a0b1c2d3e406", (*STEM_NAMES, *EXTRA_STEM_NAMES))
    job = Job(
        id="a0b1c2d3e406",
        status="done",
        title="Song",
        stems=[{"name": n, "url": f"/api/jobs/a0b1c2d3e406/stems/{n}.wav"} for n in STEM_NAMES],
        selected_stems=list(STEM_NAMES),
        vocal_split="done",
    )
    _jobs[job.id] = job
    _registry.persist(tmp_path)
    registry_bytes = (tmp_path / "registry.json").read_bytes()
    record = next(r for r in json.loads(registry_bytes)["jobs"] if r["id"] == job.id)
    assert "parts" not in record and "selected_parts" not in record
    files = _digest(job_dir)

    _jobs.clear()
    _registry.restore(tmp_path)
    _registry.persist(tmp_path)
    assert (tmp_path / "registry.json").read_bytes() == registry_bytes
    assert _digest(job_dir) == files
    assert _jobs[job.id].parts is None


# ── The storage stage ──


def test_storage_encodes_the_parts_and_points_them_at_the_files(tmp_path):
    skip_without_ffmpeg()
    from app.core import config

    jobs_dir = config.JOBS_DIR
    job_id = "a0b1c2d3e407"
    stems = jobs_dir / job_id / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    t = np.arange(44100) / 44100
    names = ("guitar", *GUITAR_PARTS, "rest")
    job = Job(id=job_id, status="done", title="Parts", duration_sec=1.0, parts=[])
    for i, name in enumerate(names):
        tone = 0.2 * np.sin(2 * np.pi * (110 + 55 * i) * t)
        sf.write(stems / f"{name}.wav", np.stack([tone, tone], 1), 44100, subtype="PCM_16")
        entry = {"name": name, "url": f"/api/jobs/{job_id}/stems/{name}.wav"}
        (job.stems if name == "guitar" else job.parts).append(entry)
    _jobs[job.id] = job
    settings.set_stem_storage("mp3", 128)
    stem_storage.store_stems(job, jobs_dir / job_id)
    assert sorted(p.name for p in stems.iterdir() if not p.name.startswith(".")) == sorted(
        f"{n}.mp3" for n in names
    )
    assert job.stem_format == "mp3"
    assert all(p["url"].endswith(".mp3") for p in job.parts)
    assert job.stems[0]["url"].endswith("guitar.mp3")


def test_storage_leaves_parts_none_when_a_song_has_none(tmp_path):
    from app.core import config

    jobs_dir = config.JOBS_DIR
    job = Job(id="a0b1c2d3e408", status="done", title="Classic")
    (jobs_dir / job.id / "stems").mkdir(parents=True, exist_ok=True)
    stem_storage._refresh_urls(job, jobs_dir / job.id / "stems")
    assert job.parts is None
    assert set(NATIVE_PART_NAMES) <= set(stem_storage.STORED_NAMES)
