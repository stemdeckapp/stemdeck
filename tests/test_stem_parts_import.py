"""A new job asked for parts (app.core.stem_parts): a part picked lanes its
parent in selected_stems and is kept in selected_parts, on every way in (a
link, an upload, a re-split, a playlist). A part is never dropped without a
word, and a choice of parts never turns into every stem. A fill asked for a
part fills its parent, and is not refused."""

from __future__ import annotations

import io
from unittest.mock import patch

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core.config import STEM_NAMES
from app.core.models import Job
from app.core.registry import _jobs
from app.core.stem_parts import import_choice, split_choice

URL = "https://youtu.be/dQw4w9WgXcQ"


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    yield
    _jobs.clear()


# ── the rule ──


@pytest.mark.parametrize(
    ("names", "stems", "parts"),
    [
        (None, list(STEM_NAMES), None),
        ([], list(STEM_NAMES), None),
        (["kazoo", 5, None], list(STEM_NAMES), None),
        (["drums", "vocals"], ["vocals", "drums"], None),
        (["keys"], ["other"], ["keys"]),
        (
            ["vocals", "rest", "guitar_electric"],
            ["vocals", "guitar", "other"],
            ["guitar_electric", "rest"],
        ),
        (["wind", "keys", "drums"], ["drums", "other"], ["keys", "wind"]),
        (["lead_vocals"], ["vocals"], ["lead_vocals"]),
    ],
)
def test_a_choice_of_stems_and_parts(names, stems, parts):
    assert import_choice(names, STEM_NAMES) == (stems, parts)


def test_a_parent_named_with_its_own_part_is_refused():
    with pytest.raises(ValueError, match="other cannot be combined with"):
        import_choice(["other", "keys"], STEM_NAMES)
    # A part of another family is no overlap.
    assert import_choice(["guitar", "keys"], STEM_NAMES) == (["guitar", "other"], ["keys"])


def test_split_choice_keeps_only_known_names():
    assert split_choice(["../x", "keys", "bass"], STEM_NAMES) == (["bass", "other"], ["keys"])


# ── the endpoints ──


@pytest.fixture
def client(online_sources_on):
    with patch("app.api.jobs.jobqueue.enqueue", lambda job_id: None):
        from app.main import app

        with TestClient(app) as c:
            yield c


def test_a_link_with_parts_lanes_their_parents(client):
    r = client.post("/api/jobs", json={"url": URL, "stems": ["vocals", "keys", "strings"]})
    assert r.status_code == 200
    job = _jobs[r.json()["job_id"]]
    assert job.selected_stems == ["vocals", "other"]
    assert job.selected_parts == ["strings", "keys"]


def test_a_link_with_parts_only_is_never_every_stem(client):
    r = client.post("/api/jobs", json={"url": URL, "stems": ["guitar_acoustic"]})
    assert r.status_code == 200
    job = _jobs[r.json()["job_id"]]
    assert job.selected_stems == ["guitar"]
    assert job.selected_parts == ["guitar_acoustic"]


def test_a_link_without_parts_keeps_its_record_as_it_was(client):
    r = client.post("/api/jobs", json={"url": URL, "stems": ["vocals", "drums"]})
    job = _jobs[r.json()["job_id"]]
    assert job.selected_parts is None
    assert "selected_parts" not in job.to_record()


def test_a_parent_with_its_own_part_is_a_422_and_no_job(client):
    r = client.post("/api/jobs", json={"url": URL, "stems": ["guitar", "guitar_electric"]})
    assert r.status_code == 422
    assert "guitar cannot be combined" in r.json()["detail"]
    assert _jobs == {}


@pytest.fixture
def upload_client(tmp_path, monkeypatch):
    import app.core.config as cfg

    monkeypatch.setattr(cfg, "JOBS_DIR", tmp_path)
    with (
        patch("app.api.jobs.jobqueue.enqueue", lambda job_id: None),
        patch("app.api.jobs._probe_duration", return_value=60.0),
    ):
        from app.main import app

        with TestClient(app) as c:
            yield c


def _upload(client, stems: str):
    data = io.BytesIO(b"ID3" + b"\x00" * 128)
    return client.post(
        "/api/jobs",
        files={"file": ("song.mp3", data, "audio/mpeg")},
        data={"stems": stems},
    )


def test_an_upload_with_parts_lanes_their_parents(upload_client):
    r = _upload(upload_client, '["drums", "sitar", "rest"]')
    assert r.status_code == 200
    job = _jobs[r.json()["job_id"]]
    assert job.selected_stems == ["drums", "other"]
    assert job.selected_parts == ["sitar", "rest"]


def test_an_upload_with_a_parent_and_its_part_leaves_no_folder(upload_client, tmp_path):
    before = set(tmp_path.iterdir())
    r = _upload(upload_client, '["other", "wind"]')
    assert r.status_code == 422
    assert set(tmp_path.iterdir()) == before
    assert _jobs == {}


@pytest.fixture
def resplit_client(tmp_path, monkeypatch):
    import app.api.jobs as jobs_mod

    monkeypatch.setattr(jobs_mod, "JOBS_DIR", tmp_path)
    with patch("app.api.jobs.jobqueue.enqueue", lambda job_id: None):
        from app.main import app

        with TestClient(app) as c:
            yield c


def test_a_resplit_with_parts_lanes_their_parents(resplit_client, tmp_path):
    job = Job(id="aaaaaaaaaaab", status="done", title="Demo", duration_sec=60.0)
    job.source_url = "local:Demo"
    _jobs[job.id] = job
    (tmp_path / job.id / "stems").mkdir(parents=True)
    (tmp_path / job.id / "source.mp3").write_bytes(b"ID3")
    every = [*STEM_NAMES[:5], "guitar_acoustic", "keys", "wind", "sfx", "sitar", "strings"]
    every.remove("guitar")

    r = resplit_client.post(f"/api/jobs/{job.id}/resplit", json={"stems": every})

    assert r.status_code == 200
    new = _jobs[r.json()["job_id"]]
    assert "guitar" in new.selected_stems and "other" in new.selected_stems
    assert new.selected_parts == ["guitar_acoustic", "strings", "sitar", "keys", "wind", "sfx"]


# ── a fill asked for a part ──


async def test_a_fill_asked_for_a_part_fills_its_parent_and_is_not_refused():
    from app.core import config
    from app.main import app

    job_id = "a1b2c3d4e5f7"
    job = Job(id=job_id, status="done", title="Song", selected_stems=["vocals", "other"])
    stems = config.JOBS_DIR / job_id / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    for name in STEM_NAMES:
        (stems / f"{name}.wav").write_bytes(b"RIFF")
        job.stems.append({"name": name, "url": f"/api/jobs/{job_id}/stems/{name}.wav"})
    _jobs[job.id] = job
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as c:
        ok = await c.post(f"/api/jobs/{job_id}/fill-stems", json={"stems": ["keys"]})
        # Every stem and every part at once is within the bound, not a 422.
        every = [*STEM_NAMES, "guitar_acoustic", "guitar_electric", "keys", "wind", "rest"]
        many = await c.post(f"/api/jobs/{job_id}/fill-stems", json={"stems": every})
        unknown = await c.post(f"/api/jobs/{job_id}/fill-stems", json={"stems": ["kazoo"]})
    assert ok.status_code == 200
    assert ok.json()["filled"] == [], "other is there: nothing to separate"
    assert many.status_code == 200
    assert unknown.status_code == 422


# ── a playlist ──


@pytest.fixture
def playlist_client(online_sources_on):
    from tests.test_playlist_api import _entries, _FakeYDL

    _FakeYDL.info = {"title": "My Playlist", "entries": _entries(2)}
    with (
        patch("app.pipeline.download.YoutubeDL", _FakeYDL),
        patch("app.pipeline.jobqueue.enqueue", lambda job_id: None),
    ):
        from app.main import app

        with TestClient(app) as c:
            yield c


def test_a_playlist_with_parts_lanes_their_parents(playlist_client):
    r = playlist_client.post(
        "/api/playlist",
        json={"url": "https://www.youtube.com/playlist?list=PLabc", "stems": ["keys", "bass"]},
    )
    assert r.status_code == 200
    assert len(_jobs) == 2
    for job in _jobs.values():
        assert job.selected_stems == ["bass", "other"]
        assert job.selected_parts == ["keys"]


def test_a_playlist_with_a_parent_and_its_part_is_a_422(playlist_client):
    r = playlist_client.post(
        "/api/playlist",
        json={"url": "https://www.youtube.com/playlist?list=PLabc", "stems": ["other", "rest"]},
    )
    assert r.status_code == 422
    assert _jobs == {}
