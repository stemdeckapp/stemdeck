"""Renaming a track in the library: PATCH /api/jobs/{id}/title.

A display rename. The new name is written to metadata.json first, then the
live job, then registry.json, so a rename the page showed as saved survives a
restart and a registry rebuilt from the folders. The import's name is kept in
original_title while the track is renamed, so it can be put back.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.api.jobs import clean_track_title
from app.core import registry as _registry
from app.core.config import TRACK_TITLE_MAX_CHARS
from app.core.models import Job
from app.core.registry import registry_path
from app.main import app
from app.pipeline.runner import _write_metadata

SONG = "d1d2c3d4e5f6"
IMPORTED = "Hollow Veins (Official Video) [dQw4w9WgXcQ]"


@pytest.fixture
def jobs_dir() -> Path:
    """The jobs folder the API writes to (the conftest points it at a temp dir)."""
    from app.core import config

    return config.JOBS_DIR


@pytest.fixture(autouse=True)
def _empty_registry():
    _registry._jobs.clear()
    _registry._deleted.clear()
    yield
    _registry._jobs.clear()
    _registry._deleted.clear()


@pytest.fixture
def client():
    with TestClient(app) as c:
        yield c


def _finished(jobs_dir: Path, **fields) -> Job:
    """A finished song as the pipeline leaves it: stems, metadata.json, and a
    registry entry."""
    stems = jobs_dir / SONG / "stems"
    stems.mkdir(parents=True)
    for name in ("vocals", "drums"):
        (stems / f"{name}.wav").write_bytes(b"RIFF")
    fields.setdefault("title", IMPORTED)
    fields.setdefault("source_url", f"local:{IMPORTED}")
    job = Job(id=SONG, status="done", progress=1.0, **fields)
    _write_metadata(job, jobs_dir / SONG)
    _registry.register(job)
    _registry.persist(jobs_dir)
    return job


def _restart(jobs_dir: Path) -> Job:
    _registry._jobs.clear()
    _registry.restore(jobs_dir)
    job = _registry.get(SONG)
    assert job is not None and job.status == "done"
    return job


def _meta(jobs_dir: Path) -> dict:
    return json.loads((jobs_dir / SONG / "metadata.json").read_text(encoding="utf-8"))


def _record(jobs_dir: Path) -> dict:
    data = json.loads(registry_path(jobs_dir).read_text(encoding="utf-8"))
    return next(r for r in data["jobs"] if r["id"] == SONG)


def _rename(client, title):
    # Encoded here with ASCII escapes, so a lone surrogate can be sent as a
    # browser could send it (the client's own encoder refuses one).
    return client.patch(
        f"/api/jobs/{SONG}/title",
        content=json.dumps({"title": title}).encode("ascii"),
        headers={"content-type": "application/json"},
    )


# ── the endpoint ─────────────────────────────────────────────────────────────


def test_a_rename_is_saved_to_the_job_its_folder_and_the_registry(client, jobs_dir):
    _finished(jobs_dir)

    r = _rename(client, "  Hollow   Veins ")

    assert r.status_code == 200
    assert r.json() == {"job_id": SONG, "title": "Hollow Veins", "original_title": IMPORTED}
    job = _registry.get(SONG)
    assert (job.title, job.original_title) == ("Hollow Veins", IMPORTED)
    assert _meta(jobs_dir)["title"] == "Hollow Veins"
    assert _meta(jobs_dir)["original_title"] == IMPORTED
    assert _record(jobs_dir)["title"] == "Hollow Veins"
    assert _record(jobs_dir)["original_title"] == IMPORTED
    state = client.get(f"/api/jobs/{SONG}").json()
    assert (state["title"], state["original_title"]) == ("Hollow Veins", IMPORTED)
    # The library list, which the phone builds itself from.
    [listed] = client.get("/api/jobs").json()
    assert listed["title"] == "Hollow Veins"


def test_a_rename_leaves_the_source_url_alone(client, jobs_dir):
    """source_url is the library's dedup key, and an upload's is built from
    its file name: renaming must not make a re-import look like a new song."""
    _finished(jobs_dir)

    _rename(client, "Hollow Veins")

    assert _registry.get(SONG).source_url == f"local:{IMPORTED}"
    assert _meta(jobs_dir)["source_url"] == f"local:{IMPORTED}"


def test_a_second_rename_keeps_the_first_original(client, jobs_dir):
    _finished(jobs_dir)

    _rename(client, "First")
    r = _rename(client, "Second")

    assert r.json() == {"job_id": SONG, "title": "Second", "original_title": IMPORTED}


def test_null_puts_the_original_back(client, jobs_dir):
    _finished(jobs_dir)
    _rename(client, "Hollow Veins")

    r = _rename(client, None)

    assert r.status_code == 200
    assert r.json() == {"job_id": SONG, "title": IMPORTED, "original_title": None}
    assert _meta(jobs_dir)["title"] == IMPORTED
    assert _meta(jobs_dir)["original_title"] is None
    assert _record(jobs_dir)["original_title"] is None


def test_sending_the_original_name_again_is_a_revert(client, jobs_dir):
    _finished(jobs_dir)
    _rename(client, "Hollow Veins")

    r = _rename(client, f"  {IMPORTED}\u200b ")

    assert r.json() == {"job_id": SONG, "title": IMPORTED, "original_title": None}


def test_a_rename_to_the_same_name_writes_nothing(client, jobs_dir, monkeypatch):
    import app.api.jobs as jobs_mod

    _finished(jobs_dir)

    def fail_write(*_args, **_kwargs):
        raise AssertionError("a no-op must not write")

    monkeypatch.setattr(jobs_mod, "_write_json_atomic", fail_write)

    assert _rename(client, IMPORTED).json()["original_title"] is None
    assert _rename(client, None).json() == {
        "job_id": SONG,
        "title": IMPORTED,
        "original_title": None,
    }


def test_the_same_new_name_twice_writes_once(client, jobs_dir, monkeypatch):
    import app.api.jobs as jobs_mod

    _finished(jobs_dir)
    _rename(client, "Hollow Veins")
    calls = []
    monkeypatch.setattr(jobs_mod, "_write_json_atomic", lambda *a, **k: calls.append(a))

    r = _rename(client, "Hollow  Veins")

    assert r.status_code == 200
    assert r.json()["title"] == "Hollow Veins"
    assert calls == []


@pytest.mark.parametrize(
    ("sent", "kept"),
    [
        # Bidi overrides and isolates, which could make the name read backwards.
        ("\u202eevil\u202c Song", "evil Song"),
        ("\u2067Song\u2069", "Song"),
        # Zero-width marks and the byte order mark are removed, not spaced.
        ("Hol\u200blow\u200d Ve\ufeffins\u200c", "Hollow Veins"),
        # Tabs and line breaks are spaces, then collapsed.
        ("Hollow\tVeins\r\nLive", "Hollow Veins Live"),
        ("Hollow\x00Veins", "Hollow Veins"),
        # Unicode spaces collapse like ASCII ones.
        ("Hollow\u00a0\u3000Veins\u2028", "Hollow Veins"),
        # Decomposed letters (a macOS file name) are composed.
        ("Cafe\u0301", "Caf\u00e9"),
    ],
    ids=["rlo", "isolate", "zero-width", "line breaks", "nul", "unicode space", "nfd"],
)
def test_the_name_is_cleaned(client, jobs_dir, sent, kept):
    _finished(jobs_dir)

    r = _rename(client, sent)

    assert r.status_code == 200
    assert r.json()["title"] == kept
    assert clean_track_title(sent) == kept


def test_a_lone_surrogate_is_removed_by_the_cleaner():
    """The request body never carries one to the cleaner (the body parser
    refuses it), but the rule matches static/js/trackName.js, where a pasted
    string can hold one."""
    assert clean_track_title("\ud800Song\udfff") == "Song"


def test_a_name_of_exactly_the_limit_is_kept(client, jobs_dir):
    _finished(jobs_dir)
    name = "x" * TRACK_TITLE_MAX_CHARS

    assert _rename(client, name).json()["title"] == name


@pytest.mark.parametrize(
    "body",
    [
        {"title": ""},
        {"title": "   "},
        {"title": "\u200b\u200d\u202e"},
        {"title": "\t\n"},
        {"title": "x" * (TRACK_TITLE_MAX_CHARS + 1)},
        {"title": "x" * (TRACK_TITLE_MAX_CHARS * 4 + 1)},
        {"title": 5},
        {"title": ["Song"]},
        {},
    ],
    ids=[
        "empty",
        "spaces",
        "only format",
        "only control",
        "one over",
        "huge",
        "int",
        "list",
        "none",
    ],
)
def test_an_invalid_name_is_refused_and_nothing_changes(client, jobs_dir, body):
    _finished(jobs_dir)

    r = client.patch(f"/api/jobs/{SONG}/title", json=body)

    assert r.status_code == 422
    job = _registry.get(SONG)
    assert (job.title, job.original_title) == (IMPORTED, None)
    assert _meta(jobs_dir)["title"] == IMPORTED


def test_the_limit_counts_characters_after_cleaning(client, jobs_dir):
    """Zero-width marks do not count against the limit: they are removed."""
    _finished(jobs_dir)
    name = "\u200b".join("x" * TRACK_TITLE_MAX_CHARS)

    assert _rename(client, name).json()["title"] == "x" * TRACK_TITLE_MAX_CHARS


@pytest.mark.parametrize("status", ["queued", "separating", "error", "stopped"])
def test_a_song_that_is_not_finished_is_409(client, jobs_dir, status):
    _finished(jobs_dir)
    _registry.get(SONG).status = status

    r = _rename(client, "Hollow Veins")

    assert r.status_code == 409
    assert _registry.get(SONG).title == IMPORTED
    assert _meta(jobs_dir)["title"] == IMPORTED


def test_an_unknown_job_is_404(client):
    r = client.patch("/api/jobs/000000000000/title", json={"title": "x"})
    assert r.status_code == 404


@pytest.mark.parametrize("job_id", ["BADID", "%2e%2e", "abcdefabcdef0"])
def test_a_malformed_job_id_is_404(client, job_id):
    r = client.patch(f"/api/jobs/{job_id}/title", json={"title": "x"})
    assert r.status_code == 404


@pytest.mark.parametrize("job_id", ["../../etc/passwd", "..%2F..%2Fetc", "aaaa/../aaaa"])
def test_a_traversing_id_never_writes(client, jobs_dir, job_id):
    """Some of these are collapsed before routing and nothing answers PATCH
    there (405); the rest arrive as a job id and are refused (404). Neither
    may be a 500, and nothing may be written."""
    r = client.patch(f"/api/jobs/{job_id}/title", json={"title": "x"})
    assert r.status_code in (404, 405)
    assert not list(jobs_dir.parent.rglob("metadata.json"))


def test_a_failed_write_leaves_the_live_job_and_the_registry_as_they_were(
    client, jobs_dir, monkeypatch
):
    import app.api.jobs as jobs_mod

    _finished(jobs_dir)
    before = registry_path(jobs_dir).read_bytes()

    def fail_write(*_args, **_kwargs):
        raise OSError("disk full at C:/secret/path")

    monkeypatch.setattr(jobs_mod, "_write_json_atomic", fail_write)
    r = _rename(client, "Hollow Veins")

    assert r.status_code == 500
    assert r.json()["detail"] == "failed to save the name"
    job = _registry.get(SONG)
    assert (job.title, job.original_title) == (IMPORTED, None)
    assert registry_path(jobs_dir).read_bytes() == before


@pytest.mark.parametrize("content", ["[1, 2]", "5", "null", "{not json", b"\xff\xfe\x00"])
def test_an_unusable_metadata_file_is_refused_and_left_alone(client, jobs_dir, content):
    _finished(jobs_dir)
    meta_path = jobs_dir / SONG / "metadata.json"
    raw = content if isinstance(content, bytes) else content.encode("utf-8")
    meta_path.write_bytes(raw)

    r = _rename(client, "Hollow Veins")

    assert r.status_code == 500
    assert r.json()["detail"] == "failed to save the name"
    assert meta_path.read_bytes() == raw
    assert _registry.get(SONG).title == IMPORTED


# ── surviving restarts and rebuilds ──────────────────────────────────────────


def test_a_rename_survives_a_restart(client, jobs_dir):
    _finished(jobs_dir)
    _rename(client, "Hollow Veins")

    job = _restart(jobs_dir)

    assert (job.title, job.original_title) == ("Hollow Veins", IMPORTED)


def test_a_rename_survives_a_registry_rebuilt_from_the_folder(client, jobs_dir):
    _finished(jobs_dir)
    _rename(client, "Hollow Veins")
    registry_path(jobs_dir).unlink()

    job = _restart(jobs_dir)

    assert (job.title, job.original_title) == ("Hollow Veins", IMPORTED)
    # And it can still be put back after the rebuild.
    assert _rename(client, None).json()["title"] == IMPORTED


def test_a_revert_survives_a_registry_rebuilt_from_the_folder(client, jobs_dir):
    _finished(jobs_dir)
    _rename(client, "Hollow Veins")
    _rename(client, None)
    registry_path(jobs_dir).unlink()

    job = _restart(jobs_dir)

    assert (job.title, job.original_title) == (IMPORTED, None)


def test_a_later_saved_field_write_keeps_the_rename(client, jobs_dir):
    """A favourite or a Trash writes the saved fields into metadata.json. It
    must carry original_title along, never drop or reset it."""
    _finished(jobs_dir)
    _rename(client, "Hollow Veins")
    assert client.put(f"/api/jobs/{SONG}/favorite", json={"favorite": True}).status_code == 200
    registry_path(jobs_dir).unlink()

    job = _restart(jobs_dir)

    assert (job.title, job.original_title, job.favorite) == ("Hollow Veins", IMPORTED, True)


@pytest.mark.parametrize("value", [5, ["x"], {"title": "x"}])
def test_a_hand_edited_original_title_of_the_wrong_type_is_dropped(jobs_dir, value):
    _finished(jobs_dir)
    meta = _meta(jobs_dir)
    meta["original_title"] = value
    (jobs_dir / SONG / "metadata.json").write_text(json.dumps(meta), encoding="utf-8")
    registry_path(jobs_dir).unlink()

    assert _restart(jobs_dir).original_title is None


def test_the_finishing_metadata_write_carries_the_original(jobs_dir):
    """The runner writes metadata.json whole when a run finishes (a resplit of
    a renamed track), so the original name must be in it."""
    job = Job(id=SONG, status="done", title="Hollow Veins", original_title=IMPORTED)
    (jobs_dir / SONG).mkdir(parents=True)

    _write_metadata(job, jobs_dir / SONG)

    assert _meta(jobs_dir)["title"] == "Hollow Veins"
    assert _meta(jobs_dir)["original_title"] == IMPORTED
