"""The API with a song's parts (app/core/stem_parts.py): the serving
whitelist, a parent named with its own parts refused (mixdown, video, zip),
the stems zip, Original rebuilt with the ANY-part rule, and a removed stem
taking its parts with it.
"""

from __future__ import annotations

import io
import zipfile

import numpy as np
import pytest
import soundfile as sf
from fastapi.testclient import TestClient

from app.api import stems as stems_mod
from app.api import takes as takes_mod
from app.core.config import STEM_NAMES
from app.core.models import Job
from app.core.registry import _jobs
from app.core.stem_parts import NATIVE_PART_NAMES
from tests.ffmpeg_probe import skip_without_ffmpeg

JOB = "b0c1d2e3f401"
GUITAR_PARTS = ("guitar_acoustic", "guitar_electric")


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    yield
    _jobs.clear()


@pytest.fixture
def jobs_dir(tmp_path, monkeypatch):
    from app.core import config

    monkeypatch.setattr(stems_mod, "_MIXDOWN_CACHE_DIR", tmp_path / "cache" / "mixdown")
    monkeypatch.setattr(stems_mod, "_CLICK_CACHE_DIR", tmp_path / "cache" / "click")
    return config.JOBS_DIR


@pytest.fixture
def client(jobs_dir):
    from app.main import app

    return TestClient(app)


def _tone(i: int) -> np.ndarray:
    t = np.arange(4410) / 44100
    x = 0.1 * np.sin(2 * np.pi * (110 + 40 * i) * t)
    return np.stack([x, x], 1)


def _song(jobs_dir, names, selected=("vocals",), audio=False) -> Job:
    job = Job(id=JOB, status="done", title="Song", selected_stems=list(selected))
    _jobs[job.id] = job
    stems = jobs_dir / JOB / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    for i, name in enumerate(names):
        if audio:
            sf.write(stems / f"{name}.wav", _tone(i), 44100, subtype="PCM_16")
        else:
            (stems / f"{name}.wav").write_bytes(f"RIFF{name}".encode())
    return job


# ── Serving ──


@pytest.mark.parametrize("name", NATIVE_PART_NAMES)
def test_every_part_is_served(client, jobs_dir, name):
    _song(jobs_dir, (name,))
    r = client.get(f"/api/jobs/{JOB}/stems/{name}.wav")
    assert r.status_code == 200
    assert r.content == f"RIFF{name}".encode()


@pytest.mark.parametrize("name", ["banjo", "ac_guitar", "pitched_perc", "native12", "..%2Frest"])
def test_a_name_that_is_no_part_is_not_served(client, jobs_dir, name):
    _song(jobs_dir, ("rest",))
    r = client.get(f"/api/jobs/{JOB}/stems/{name}.wav")
    assert r.status_code == 404


def test_a_part_the_song_does_not_have_is_404(client, jobs_dir):
    _song(jobs_dir, ("guitar",))
    assert client.get(f"/api/jobs/{JOB}/stems/guitar_acoustic.wav").status_code == 404


# ── A parent with its own parts: refused ──


@pytest.mark.parametrize(
    ("stems", "detail"),
    [
        ("guitar,guitar_acoustic", "guitar cannot be combined with"),
        ("guitar_electric,guitar", "guitar cannot be combined with"),
        ("other,rest", "other cannot be combined with"),
        ("drums,other,sfx", "other cannot be combined with"),
        ("vocals,lead_vocals", "vocals cannot be combined with lead_vocals/backing_vocals"),
    ],
)
def test_mixdown_refuses_a_parent_with_its_parts(client, stems, detail):
    gains = ",".join("1" for _ in stems.split(","))
    r = client.get(f"/api/jobs/{JOB}/mixdown.wav?stems={stems}&gains={gains}")
    assert r.status_code == 422
    assert r.json()["detail"].startswith(detail)


def test_parse_lane_gains_allows_parts_of_another_family():
    names, gains = stems_mod._parse_lane_gains("guitar,rest,lead_vocals", "1,1,1")
    assert names == ["guitar", "rest", "lead_vocals"] and gains == [1.0, 1.0, 1.0]


def test_mixdown_of_parts_alone(client, jobs_dir):
    skip_without_ffmpeg()
    _song(jobs_dir, (*STEM_NAMES, *GUITAR_PARTS), audio=True)
    r = client.get(f"/api/jobs/{JOB}/mixdown.wav?stems=guitar_acoustic,guitar_electric&gains=1,1")
    assert r.status_code == 200
    assert r.content[:4] == b"RIFF"


@pytest.mark.parametrize("stems", ["guitar,guitar_electric", "other,keys", "vocals,backing_vocals"])
def test_zip_refuses_a_parent_with_its_parts(client, jobs_dir, stems):
    _song(jobs_dir, (*STEM_NAMES, *NATIVE_PART_NAMES))
    r = client.get(f"/api/jobs/{JOB}/stems/all.zip?stems={stems}")
    assert r.status_code == 422
    assert "cannot be combined with" in r.json()["detail"]


def test_zip_of_parts(client, jobs_dir):
    _song(jobs_dir, (*STEM_NAMES, *NATIVE_PART_NAMES))
    r = client.get(f"/api/jobs/{JOB}/stems/all.zip?stems=drums,guitar_acoustic,rest")
    assert r.status_code == 200
    names = sorted(zipfile.ZipFile(io.BytesIO(r.content)).namelist())
    assert names == ["Song_drums.wav", "Song_guitar_acoustic.wav", "Song_rest.wav"]


def test_zip_of_everything_holds_the_parts_beside_the_six(client, jobs_dir):
    _song(jobs_dir, (*STEM_NAMES, *GUITAR_PARTS))
    r = client.get(f"/api/jobs/{JOB}/stems/all.zip")
    assert r.status_code == 200
    names = sorted(zipfile.ZipFile(io.BytesIO(r.content)).namelist())
    assert names == sorted(f"Song_{n}.wav" for n in (*STEM_NAMES, *GUITAR_PARTS))


def test_zip_refuses_an_unknown_name(client, jobs_dir):
    _song(jobs_dir, STEM_NAMES)
    r = client.get(f"/api/jobs/{JOB}/stems/all.zip?stems=ac_guitar")
    assert r.status_code == 422


# ── Original with the ANY-part rule ──


def _pairs(lanes):
    return {(lane.name, lane.path.name) for lane in lanes}


def test_one_part_keeps_its_parent_out_of_a_transposed_original(jobs_dir):
    """The unpicked guitar is a muted lane, not back inside Original."""
    _song(jobs_dir, (*STEM_NAMES, *GUITAR_PARTS, "original"))
    names = ["original", "vocals", "guitar_acoustic"]
    lanes, _ = stems_mod._expand_render_lanes(JOB, names, [1.0] * 3, [2] * 3)
    original = {p for n, p in _pairs(lanes) if n == "original"}
    assert original == {f"{n}.wav" for n in ("drums", "bass", "piano", "other")}
    assert ("guitar_acoustic", "guitar_acoustic.wav") in _pairs(lanes)


def test_one_split_half_keeps_vocals_out_of_a_transposed_original(jobs_dir):
    """The same rule for the vocal split: before it, a lone lead put vocals
    back inside a transposed Original."""
    _song(jobs_dir, (*STEM_NAMES, "lead_vocals", "backing_vocals", "original"))
    names = ["original", "lead_vocals"]
    lanes, _ = stems_mod._expand_render_lanes(JOB, names, [1.0] * 2, [2] * 2)
    original = {p for n, p in _pairs(lanes) if n == "original"}
    assert original == {f"{n}.wav" for n in ("drums", "bass", "guitar", "piano", "other")}


def test_one_part_keeps_its_parent_out_of_a_mode_original(jobs_dir):
    _song(jobs_dir, (*STEM_NAMES, *NATIVE_PART_NAMES))
    names = ["original", "vocals", "sfx"]
    lanes, _ = stems_mod._expand_render_lanes(
        JOB, names, [1.0] * 3, [0] * 3, lanes=frozenset({"vocals"})
    )
    original = {p for n, p in _pairs(lanes) if n == "original"}
    assert original == {f"{n}.wav" for n in ("drums", "bass", "guitar", "piano")}


# ── A removed stem takes its parts ──


def test_removed_stems_takes_the_parts():
    assert takes_mod.removed_stems(None) == frozenset()
    assert takes_mod.removed_stems("drums") == {"drums"}
    assert takes_mod.removed_stems("vocals") == {"vocals", "lead_vocals", "backing_vocals"}
    assert takes_mod.removed_stems("guitar") == {"guitar", *GUITAR_PARTS}
    assert takes_mod.removed_stems("other") == {
        "other",
        "strings",
        "sitar",
        "pitched_percussion",
        "keys",
        "wind",
        "sfx",
        "rest",
    }


def test_removing_guitar_drops_its_part_lanes(jobs_dir):
    _song(jobs_dir, (*STEM_NAMES, *GUITAR_PARTS))
    names = ["original", "vocals", "guitar_acoustic", "guitar_electric"]
    lanes, _ = stems_mod._expand_render_lanes(
        JOB,
        names,
        [1.0] * 4,
        [0] * 4,
        takes_mod.removed_stems("guitar"),
        lanes=frozenset({"vocals"}),
    )
    got = {p for _, p in _pairs(lanes)}
    assert not got & {"guitar.wav", "guitar_acoustic.wav", "guitar_electric.wav"}
    assert {f"{n}.wav" for n in ("drums", "bass", "piano", "other")} <= got


def test_a_take_is_cut_to_a_part_when_it_is_the_only_stem(jobs_dir):
    _song(jobs_dir, ("rest",))
    ref = takes_mod._reference_stem(JOB)
    assert ref is not None and ref.name == "rest.wav"
