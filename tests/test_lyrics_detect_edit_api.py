"""POST/GET/DELETE /api/jobs/{id}/lyrics/detect and POST .../lyrics/line.

The speech worker is a stub script (tests/test_lyrics_retime.py's
stub_worker) or a sleeping one, so no model runs and nothing is downloaded;
the run goes through the real endpoint, background task and pipeline lock."""

from __future__ import annotations

import json
import sys
import time
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import app.api.jobs as jobs_mod
import app.pipeline.transcribe as tr
from app.core.models import Job
from app.core.registry import _jobs
from app.core.settings import set_transcribe_lyrics
from app.pipeline import lyrics_retime as rt
from app.pipeline.lyrics_edit import LineChanged, clean_line_text, edit_entry
from tests.test_lyrics_retime import stub_worker

JOB_ID = "abcdef123456"
DETECT = f"/api/jobs/{JOB_ID}/lyrics/detect"
LINE = f"/api/jobs/{JOB_ID}/lyrics/line"
LYRICS = f"/api/jobs/{JOB_ID}/lyrics"
HEARD = [
    {"text": "w", "start": 1.0, "end": 1.2},
    {"text": "biegu", "start": 1.2, "end": 1.8},
    {"text": "dalej", "start": 2.0, "end": 2.5},
]


@pytest.fixture(autouse=True)
def _isolate(monkeypatch, tmp_path):
    _jobs.clear()
    rt._RUNS.clear()
    # Never a real speech model, and never the machine's own model cache.
    monkeypatch.setenv("TORCH_HOME", str(tmp_path / "torch"))
    monkeypatch.setattr(
        tr, "_spawn_worker_cmd", lambda audio, device: [sys.executable, "-c", "raise SystemExit(3)"]
    )
    yield
    _jobs.clear()
    rt._RUNS.clear()


@pytest.fixture
def client():
    with patch("app.api.jobs.jobqueue.enqueue", lambda job_id: None):
        from app.main import app

        with TestClient(app) as c:
            yield c


def entry(**fields) -> dict:
    out = {
        "v": 1,
        "source": "file",
        "track": "W biegu",
        "artist": "",
        "album": "",
        "duration": 40.0,
        "synced": "[00:10.00]pierwszy wers\n[00:20.00]<00:20.00>drugi <00:21.00>wres<00:22.00>",
        "plain": "pierwszy wers\ndrugi wres",
        "instrumental": False,
        "others": [],
        "lrclib_id": None,
    }
    out.update(fields)
    return out


def done_job(lyrics: dict | None = None, vocals: bool = True, device: str = "cuda") -> Job:
    job = Job(id=JOB_ID, status="done", title="W biegu", duration_sec=40.0)
    job.compute_device = device
    job.auto_lyrics = False
    _jobs[job.id] = job
    job_dir = jobs_mod.JOBS_DIR / job.id
    (job_dir / "stems").mkdir(parents=True)
    if vocals:
        (job_dir / "stems" / "vocals.wav").write_bytes(b"RIFF")
    if lyrics is not None:
        (job_dir / "lyrics.json").write_text(json.dumps(lyrics), encoding="utf-8")
    return job


def lyrics_file():
    return jobs_mod.JOBS_DIR / JOB_ID / "lyrics.json"


def wait_for(client, until=lambda body: body["state"] != "running") -> dict:
    deadline = time.monotonic() + 20
    while True:
        body = client.get(DETECT).json()
        if until(body) or time.monotonic() > deadline:
            return body
        time.sleep(0.05)


def stub(monkeypatch, tmp_path, words=HEARD):
    stub_worker(monkeypatch, tmp_path, words)


def sleeping_worker(monkeypatch):
    monkeypatch.setattr(
        tr,
        "_spawn_worker_cmd",
        lambda audio, device: [sys.executable, "-c", "import time; time.sleep(60)"],
    )


# ── detect ──


def test_detect_writes_a_transcription(client, monkeypatch, tmp_path):
    job = done_job()
    stub(monkeypatch, tmp_path)
    assert client.get(DETECT).json() == {"state": "idle", "reason": None}
    r = client.post(DETECT)
    assert r.status_code == 202
    assert wait_for(client)["state"] == "done"
    body = client.get(LYRICS).json()
    assert body["source"] == "whisper"
    assert "biegu" in body["synced"]
    assert job.has_lyrics is True
    # The line-by-line timing's own state knows nothing of a detection.
    assert client.get(f"{LYRICS}/retime").json() == {"state": "idle"}


def test_detect_without_a_vocals_stem_is_refused(client):
    done_job(vocals=False)
    assert client.get(DETECT).json()["reason"] == "no_vocals"
    r = client.post(DETECT)
    assert (r.status_code, r.json()["detail"]) == (409, "no_vocals")


def test_detect_on_quiet_vocals_is_refused(client):
    done_job().stem_presence = {"vocals": 1}
    r = client.post(DETECT)
    assert (r.status_code, r.json()["detail"]) == (409, "quiet")


def test_detect_respects_transcribe_off(client):
    done_job()
    set_transcribe_lyrics("off")
    assert client.get(DETECT).json()["reason"] == "disabled"
    r = client.post(DETECT)
    assert (r.status_code, r.json()["detail"]) == (403, "disabled")


def test_detect_on_cpu_asks_before_fetching_the_model(client, monkeypatch, tmp_path):
    done_job(device="cpu")
    stub(monkeypatch, tmp_path)
    r = client.post(DETECT)
    assert r.status_code == 409
    assert r.json()["detail"] == "needs_download"
    assert r.json()["bytes"] > 400_000_000
    assert rt.current_run(JOB_ID) is None
    assert client.post(DETECT, json={"download": True}).status_code == 202
    assert wait_for(client)["state"] == "done"


def test_detect_on_cpu_with_the_model_there_does_not_ask(client, monkeypatch, tmp_path):
    done_job(device="cpu")
    stub(monkeypatch, tmp_path)
    model = tr.whisper_models_dir() / "small.pt"
    model.parent.mkdir(parents=True)
    model.write_bytes(b"x")
    assert client.post(DETECT).status_code == 202
    wait_for(client)


def test_detect_set_to_on_fetches_as_an_import_would(client, monkeypatch, tmp_path):
    done_job(device="cpu")
    stub(monkeypatch, tmp_path)
    set_transcribe_lyrics("on")
    assert client.post(DETECT).status_code == 202
    wait_for(client)


def test_detect_over_edited_lyrics_needs_a_yes(client, monkeypatch, tmp_path):
    done_job(entry(edited=True))
    stub(monkeypatch, tmp_path)
    before = lyrics_file().read_bytes()
    r = client.post(DETECT)
    assert r.status_code == 409
    assert r.json() == {"detail": "has_lyrics", "lost": ["edited"]}
    assert lyrics_file().read_bytes() == before
    assert client.post(DETECT, json={"replace": True}).status_code == 202
    assert wait_for(client)["state"] == "done"
    assert "edited" not in client.get(LYRICS).json()


def test_a_failed_detection_keeps_the_lyrics_and_can_be_retried(client, monkeypatch, tmp_path):
    done_job(entry())
    before = lyrics_file().read_bytes()
    client.post(DETECT, json={"replace": True})
    assert wait_for(client)["state"] == "failed"
    assert lyrics_file().read_bytes() == before
    stub(monkeypatch, tmp_path)
    assert client.post(DETECT, json={"replace": True}).status_code == 202
    assert wait_for(client)["state"] == "done"


def test_a_detection_that_hears_nothing_writes_nothing(client, monkeypatch, tmp_path):
    done_job()
    stub(monkeypatch, tmp_path, HEARD[:1])
    client.post(DETECT)
    assert wait_for(client)["state"] == "empty"
    assert not lyrics_file().exists()


def test_lyrics_imported_during_a_run_are_kept(client, monkeypatch, tmp_path):
    job = done_job()
    stub(monkeypatch, tmp_path)
    real = tr._run_worker

    def import_meanwhile(*args, **kwargs):
        answer = real(*args, **kwargs)
        jobs_mod.import_lyrics(job, jobs_mod.JOBS_DIR / job.id, "[00:01.00]mine")
        return answer

    monkeypatch.setattr(tr, "_run_worker", import_meanwhile)
    client.post(DETECT)
    assert wait_for(client)["state"] == "changed"
    assert "mine" in client.get(LYRICS).json()["synced"]


def test_detection_can_be_cancelled_and_one_runs_at_a_time(client, monkeypatch):
    done_job()
    sleeping_worker(monkeypatch)
    assert client.post(DETECT).status_code == 202
    again = client.post(DETECT)
    assert (again.status_code, again.json()["detail"]) == (409, "busy")
    time.sleep(0.5)
    cancelled = client.delete(DETECT)
    assert cancelled.status_code == 200
    assert wait_for(client)["state"] == "idle"
    finished = rt.current_run(JOB_ID).ended.wait(10)
    assert finished
    assert not lyrics_file().exists()
    cancelled_again = client.delete(DETECT)
    assert cancelled_again.status_code == 200


def test_the_jobs_cancel_stops_a_detection_too(client, monkeypatch):
    done_job()
    sleeping_worker(monkeypatch)
    client.post(DETECT)
    client.post(f"/api/jobs/{JOB_ID}/cancel")
    assert wait_for(client)["state"] == "idle"


def test_deleting_the_job_stops_the_detection(client, monkeypatch):
    done_job()
    sleeping_worker(monkeypatch)
    client.post(DETECT)
    time.sleep(0.3)
    deleted = client.delete(f"/api/jobs/{JOB_ID}")
    assert deleted.status_code == 200
    assert not (jobs_mod.JOBS_DIR / JOB_ID).exists()


def test_after_a_restart_there_is_no_run(client, monkeypatch, tmp_path):
    done_job()
    stub(monkeypatch, tmp_path)
    client.post(DETECT)
    wait_for(client)
    rt._RUNS.clear()
    assert client.get(DETECT).json()["state"] == "idle"


def test_a_job_not_done_is_409(client):
    done_job(entry()).status = "running"
    assert client.get(DETECT).json()["reason"] == "not_ready"
    assert client.post(DETECT).status_code == 409
    body = {"line": 0, "old": "pierwszy wers", "text": "x"}
    assert client.post(LINE, json=body).status_code == 409


@pytest.mark.parametrize("route", [DETECT, LINE])
@pytest.mark.parametrize("job_id", ["nope", "ABCDEF123456", "..%2F..%2Fetc", "000000000000"])
def test_unknown_or_malformed_jobs_are_404(client, route, job_id):
    url = route.replace(JOB_ID, job_id)
    assert client.get(url).status_code in (404, 405)
    assert client.post(url, json={"line": 0, "old": "a", "text": "b"}).status_code in (404, 405)
    deleted = client.delete(url)
    assert deleted.status_code in (404, 405)


def test_a_body_that_is_not_a_yes_is_422(client):
    done_job()
    assert client.post(DETECT, content=b"[1]").status_code == 422
    assert client.post(DETECT, json={"download": "perhaps"}).status_code == 422


# ── editing a line ──


def test_an_edit_keeps_timing_and_persists(client):
    done_job(entry())
    r = client.post(LINE, json={"line": 1, "old": "drugi wres", "text": "drugi  wers"})
    assert r.status_code == 200, r.text
    body = client.get(LYRICS).json()
    assert body["edited"] is True
    assert body["synced"].splitlines() == [
        "[00:10.00]pierwszy wers",
        "[00:20.00]<00:20.00>drugi <00:21.00>wers<00:22.00>",
    ]
    assert body["plain"] == "pierwszy wers\ndrugi wers"


def test_an_edit_reaches_the_users_timing(client):
    user = "[00:11.00]pierwszy wers\n[00:23.00]drugi wres"
    done_job(entry(user_synced=user, offset_sec=1.5))
    client.post(LINE, json={"line": 0, "old": "pierwszy wers", "text": "pierwsza linia"})
    body = client.get(LYRICS).json()
    assert body["user_synced"] == "[00:11.00]pierwsza linia\n[00:23.00]drugi wres"
    assert body["offset_sec"] == 1.5


def test_an_edit_of_plain_lyrics(client):
    done_job(entry(synced="", plain="one\n\ntwo\none"))
    client.post(LINE, json={"line": 2, "old": "one", "text": "three"})
    assert client.get(LYRICS).json()["plain"] == "one\n\ntwo\nthree"


def test_a_stale_edit_is_409_and_changes_nothing(client):
    done_job(entry())
    before = lyrics_file().read_bytes()
    r = client.post(LINE, json={"line": 0, "old": "something else", "text": "x"})
    assert r.status_code == 409
    assert client.post(LINE, json={"line": 9, "old": "a", "text": "x"}).status_code == 409
    assert lyrics_file().read_bytes() == before


@pytest.mark.parametrize(
    "text", ["   ", "[00:01.00]x", "a <00:01.00>b", "[offset:5] a", "x" * 501, "a\x00b"]
)
def test_words_that_are_not_words_are_422(client, text):
    done_job(entry())
    body = {"line": 0, "old": "pierwszy wers", "text": text}
    assert client.post(LINE, json=body).status_code == 422


def test_an_edit_without_lyrics_is_404(client):
    done_job()
    assert client.post(LINE, json={"line": 0, "old": "a", "text": "b"}).status_code == 404


def test_lyrics_the_browser_keeps_are_edited_not_saved(client):
    done_job()
    r = client.post(
        LINE,
        json={"line": 0, "old": "one", "text": "uno", "synced": "[00:01.00]one", "plain": "one"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["synced"] == "[00:01.00]uno"
    assert r.json()["plain"] == "uno"
    assert not lyrics_file().exists()


def test_edited_lyrics_of_another_name_are_not_dropped(client):
    done_job(entry(source="lrclib", lrclib_id=5, track="Other Song", edited=True))
    assert client.get(LYRICS).status_code == 200
    assert lyrics_file().exists()


def test_edited_lyrics_are_not_mended(tmp_path):
    job = done_job(entry(source="lrclib", lrclib_id=5, edited=True))
    assert tr.mend_lyrics(job, jobs_mod.JOBS_DIR / job.id) is False


# ── the line edit itself ──


def test_a_line_written_once_for_two_times_splits():
    lyrics = {"synced": "[00:10.00][00:30.00]chorus\n[00:20.00]verse", "plain": ""}
    out = edit_entry(lyrics, 2, "chorus", "last chorus")
    assert out["synced"].splitlines() == [
        "[00:10.00]chorus",
        "[00:30.00]last chorus",
        "[00:20.00]verse",
    ]


def test_word_stamps_of_unchanged_words_stay():
    lyrics = {"synced": "[00:01.00]<00:01.00>I <00:01.50>gonna <00:03.00>go<00:04.00>"}
    out = edit_entry(lyrics, 0, "I gonna go", "I going to go")
    synced = out["synced"]
    assert synced.startswith("[00:01.00]<00:01.00>I <00:01.50>going <")
    assert synced.endswith("to <00:03.00>go<00:04.00>")


def test_stamps_that_fall_inside_words_are_dropped():
    lyrics = {"synced": "[00:01.00]<00:01.00>君<00:02.00>の<00:03.00>"}
    assert edit_entry(lyrics, 0, "君の", "君は")["synced"] == "[00:01.00]君は"


def test_a_line_that_changed_raises():
    with pytest.raises(LineChanged):
        edit_entry({"synced": "[00:01.00]a"}, 0, "b", "c")


def test_clean_line_text():
    assert clean_line_text("  a\t b \n") == "a b"
    assert clean_line_text("[Chorus]") == "[Chorus]"
    assert clean_line_text("") is None
