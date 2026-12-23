"""The largest file one upload may carry (max_upload_mb), and what a refusal says."""

from __future__ import annotations

import io
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.core import settings as _settings
from app.core.registry import _jobs
from app.core.settings import UPLOAD_MAX_MB, UPLOAD_MIN_MB

MB = 1024 * 1024


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    yield
    _jobs.clear()


@pytest.fixture
def small_floor(monkeypatch):
    """Let the setting go down to 1 MB so a refusal needs a 2 MB body, not 51."""
    monkeypatch.setattr(_settings, "_UPLOAD_MIN_MB", 1)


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


def _body(mb: float) -> io.BytesIO:
    return io.BytesIO(b"ID3" + b"\x00" * (int(mb * MB) - 3))


def test_the_default_is_400_mb():
    assert _settings.get_max_upload_mb() == 400


def test_the_bounds_are_published_for_the_ui(upload_client):
    body = upload_client.get("/api/settings").json()
    assert body["max_upload_mb"] == 400
    assert body["max_upload_min_mb"] == UPLOAD_MIN_MB == 50
    assert body["max_upload_max_mb"] == UPLOAD_MAX_MB == 2048


def test_the_setter_clamps_to_both_bounds():
    assert _settings.set_max_upload_mb(1) == UPLOAD_MIN_MB
    assert _settings.set_max_upload_mb(10**6) == UPLOAD_MAX_MB
    assert _settings.set_max_upload_mb(1024) == 1024
    assert _settings.get_max_upload_mb() == 1024


def test_a_stored_value_outside_the_bounds_is_clamped_on_read():
    _settings._ensure()["max_upload_mb"] = 99999
    assert _settings.get_max_upload_mb() == UPLOAD_MAX_MB
    _settings._ensure()["max_upload_mb"] = "junk"
    assert _settings.get_max_upload_mb() == 400


def test_the_settings_post_saves_it_and_answers_with_the_kept_value(upload_client):
    r = upload_client.post("/api/settings", json={"max_upload_mb": 1000})
    assert r.status_code == 200
    assert r.json()["max_upload_mb"] == 1000
    assert upload_client.get("/api/settings").json()["max_upload_mb"] == 1000
    assert (
        upload_client.post("/api/settings", json={"max_upload_mb": 5}).json()["max_upload_mb"] == 50
    )


def test_a_file_over_the_limit_is_refused_naming_both_numbers_and_settings(
    upload_client, small_floor
):
    _settings.set_max_upload_mb(1)
    r = upload_client.post("/api/jobs", files={"file": ("big.mp3", _body(2))})
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert "about" in detail and "limit is 1 MB" in detail
    assert "change the limit in Settings" in detail
    assert not _jobs


def test_a_file_just_over_the_limit_never_reads_as_equal(upload_client, small_floor):
    _settings.set_max_upload_mb(1)
    # Over the limit by a few bytes: under the Content-Length margin, so the
    # check on the real size is the one that answers.
    r = upload_client.post(
        "/api/jobs", files={"file": ("big.mp3", io.BytesIO(b"ID3" + b"\x00" * MB))}
    )
    assert r.status_code == 422
    assert (
        r.json()["detail"] == "File is 2 MB, limit is 1 MB. You can change the limit in Settings."
    )


def test_a_raised_limit_accepts_the_same_file(upload_client, small_floor):
    _settings.set_max_upload_mb(1)
    assert upload_client.post("/api/jobs", files={"file": ("big.mp3", _body(2))}).status_code == 422
    _settings.set_max_upload_mb(3)
    r = upload_client.post("/api/jobs", files={"file": ("big.mp3", _body(2))})
    assert r.status_code == 200, r.text
    assert "job_id" in r.json()


def test_the_content_length_precheck_follows_the_setting(upload_client, small_floor):
    _settings.set_max_upload_mb(1)
    r = upload_client.post(
        "/api/jobs",
        files={"file": ("big.mp3", _body(1.0))},
        headers={"content-length": str(5 * MB)},
    )
    assert r.status_code == 422
    assert (
        r.json()["detail"]
        == "File is about 5 MB, limit is 1 MB. You can change the limit in Settings."
    )


def test_a_file_too_long_says_both_numbers_and_where_to_change_it(upload_client):
    with patch("app.api.jobs._probe_duration", return_value=30 * 60.0):
        r = upload_client.post("/api/jobs", files={"file": ("long.mp3", _body(0.01))})
    assert r.status_code == 422
    assert (
        r.json()["detail"]
        == "File is 30 min, limit is 20 min. You can change the limit in Settings."
    )


@pytest.mark.usefixtures("online_sources_on")
def test_a_link_too_long_says_where_to_change_it(tmp_path):
    from app.core.models import Job
    from app.pipeline import download

    with (
        patch.object(
            download, "_with_cookie_fallback", return_value=({"duration": 45 * 60}, False)
        ),
        patch.object(download, "get_max_duration_sec", return_value=20 * 60),
        pytest.raises(RuntimeError) as exc,
    ):
        download.download(Job(id="abc123abc123"), "https://youtu.be/dQw4w9WgXcQ", tmp_path)
    assert (
        str(exc.value) == "Video is 45 min, limit is 20 min. You can change the limit in Settings."
    )
