"""A song trashed while it imports stops at once and leaves the Queue at once.

Seen in the 0.23.0-rc.2 desktop build: a YouTube import moved to the Trash was
still listed in the Queue, and yt-dlp kept resolving the link for several
seconds. The progress hook only runs while bytes arrive, so the stretch before
the first chunk (page, player response, the challenge solver) ignored the stop,
and the Queue listed the job until the run settled.
"""

from __future__ import annotations

import threading

import pytest
from fastapi.testclient import TestClient

import app.pipeline.download as dl
from app.core.models import Job, JobCancelled
from app.core.registry import _jobs, register
from app.main import app
from app.pipeline import jobqueue

pytestmark = pytest.mark.usefixtures("online_sources_on")

JOB_ID = "abcdef123456"
URL = "https://www.youtube.com/watch?v=Zi_XLOBDo_Y"


@pytest.fixture(autouse=True)
def _isolate():
    _jobs.clear()
    yield
    jobqueue._set_running(None)
    _jobs.clear()


class _ResolvingYoutubeDL:
    """A YoutubeDL whose video fetch spends its time resolving the link.

    Each step asks yt-dlp's own seams (urlopen, report_warning) the way the
    real one does, and the test holds it between steps. Records every step it
    takes and every instance built, and writes video.mp4 when it finishes.
    """

    instances: list[_ResolvingYoutubeDL] = []
    steps_taken: list[str] = []
    in_video = threading.Event()
    release = threading.Event()
    job_dir = None

    def __init__(self, opts):
        self.opts = opts
        _ResolvingYoutubeDL.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def urlopen(self, req):
        return b""

    def report_warning(self, msg):
        return None

    def extract_info(self, url, download=False):
        cls = _ResolvingYoutubeDL
        if not download:
            return {"duration": 200, "title": "x"}
        if str(self.opts["format"]).startswith("bestaudio"):
            (cls.job_dir / "source.webm").write_bytes(b"audio")
            return {"title": "x", "duration": 200}
        for step in range(3):
            self.urlopen(f"request-{step}")
            cls.steps_taken.append(f"step-{step}")
            self.report_warning("Signature solving failed")
            cls.in_video.set()
            cls.release.wait(5)
        (cls.job_dir / "video.mp4").write_bytes(b"video")
        return {}


def test_trash_during_video_resolution_stops_the_import_and_clears_the_queue(tmp_path, monkeypatch):
    cls = _ResolvingYoutubeDL
    cls.instances, cls.steps_taken = [], []
    cls.in_video.clear()
    cls.release.clear()
    cls.job_dir = tmp_path
    monkeypatch.setattr(dl, "YoutubeDL", cls)

    job = Job(id=JOB_ID, status="processing", title="x", source_url=URL)
    register(job)
    jobqueue._set_running(JOB_ID)
    outcome: dict = {}

    def run() -> None:
        try:
            dl.download(job, URL, tmp_path)
        except BaseException as exc:
            outcome["error"] = exc

    runner = threading.Thread(target=run, daemon=True)
    runner.start()
    assert cls.in_video.wait(5), "the video fetch never started"
    built_before = len(cls.instances)
    steps_before = list(cls.steps_taken)

    client = TestClient(app)
    assert client.post(f"/api/jobs/{JOB_ID}/trash").status_code == 200

    # (b) Gone from the Queue as soon as the trash call returns, though the
    # run has not settled: it still holds the worker.
    queue = client.get("/api/queue").json()
    assert queue["running"] is None
    assert queue["queued"] == []

    # Let the held step end. (a) The next step must not run.
    cls.release.set()
    runner.join(5)
    assert not runner.is_alive()
    assert isinstance(outcome.get("error"), JobCancelled)
    assert cls.steps_taken == steps_before
    assert len(cls.instances) == built_before, "no new attempt after the trash"

    # (c) Nothing written into the job folder after the stop.
    assert not (tmp_path / "video.mp4").exists()


def test_a_job_that_is_not_stopped_stays_in_the_queue(tmp_path):
    job = Job(id=JOB_ID, status="processing", title="x", source_url=URL)
    register(job)
    jobqueue._set_running(JOB_ID)
    queue = TestClient(app).get("/api/queue").json()
    assert queue["running"]["job_id"] == JOB_ID
