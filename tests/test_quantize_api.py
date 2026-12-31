"""GET .../quantize/plan and POST .../quantize (#1423): five cases each, as the
new-endpoint skill asks, plus what the answers say about a refusal."""

from __future__ import annotations

import httpx
import pytest

from app.core import config
from app.core import registry as reg
from app.pipeline import jobqueue, quantize
from tests.quantize_song import (
    PARENT,
    beat_times,
    beats_with_a_stray_tail_beat,
    folder_digest,
    make_song,
)


def _app():
    from app.main import app

    return app


@pytest.fixture
def jobs_dir():
    return config.JOBS_DIR


@pytest.fixture
async def client():
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=_app()), base_url="http://testserver"
    ) as c:
        yield c


# ── GET /api/jobs/{id}/quantize/plan ──


async def test_plan_reports_what_a_copy_would_do(client, jobs_dir):
    make_song(jobs_dir)
    files = folder_digest(jobs_dir / PARENT)
    r = await client.get(f"/api/jobs/{PARENT}/quantize/plan")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ok"] is True
    assert body["target_bpm"] == pytest.approx(120.0, abs=0.05)
    assert body["default_bpm"] == pytest.approx(body["target_bpm"])
    assert body["beats"] == len(beat_times())
    assert body["sections"] >= 2
    assert 0.9 <= body["min_ratio"] <= body["max_ratio"] <= 1.1
    assert body["max_residual_ms"] <= body["tolerance_ms"] == 1.5
    assert set(body["stems"]) == {"vocals", "drums", "bass"}
    assert body["stem_format"] == "wav" and body["lossy"] is False
    assert body["bytes_needed"] > 0 and body["disk_ok"] is True
    assert body["new_duration"] == pytest.approx(body["duration"], abs=0.1)
    # Read only: nothing written, nothing queued.
    assert folder_digest(jobs_dir / PARENT) == files
    assert set(reg.all_jobs()) == {PARENT}
    assert jobqueue.snapshot() == (None, [])


async def test_plan_takes_the_target_tempo_and_rejects_one_out_of_range(client, jobs_dir):
    make_song(jobs_dir)
    ok = await client.get(f"/api/jobs/{PARENT}/quantize/plan", params={"bpm": 118})
    assert ok.status_code == 200
    assert ok.json()["target_bpm"] == 118.0
    for bad in ("500", "10", "abc", "nan", "inf", "-120"):
        r = await client.get(f"/api/jobs/{PARENT}/quantize/plan", params={"bpm": bad})
        assert r.status_code == 422, bad
        assert r.json()["detail"], bad


async def test_plan_for_an_unknown_song_is_404(client, jobs_dir):
    r = await client.get("/api/jobs/0123456789ab/quantize/plan")
    assert r.status_code == 404


async def test_plan_refuses_a_song_that_needs_too_big_a_stretch_and_says_where(client, jobs_dir):
    beats = beat_times()
    beats = [*beats[:10], *(b + 0.2 for b in beats[10:])]
    make_song(jobs_dir, beats=beats)
    r = await client.get(f"/api/jobs/{PARENT}/quantize/plan")
    assert r.status_code == 422
    detail = r.json()["detail"]
    assert detail["code"] == "ratio"
    assert "bar 3" in detail["message"]
    assert detail["details"]["regions"][0]["bar"] == 3
    assert detail["details"]["min_ratio"] == 0.9 and detail["details"]["max_ratio"] == 1.1
    assert str(jobs_dir) not in r.text


@pytest.mark.parametrize(
    ("change", "status", "code"),
    [
        (lambda j: setattr(j, "trashed_at", 1.0), 409, "trashed"),
        (lambda j: setattr(j, "status", "queued"), 409, "not_done"),
        (lambda j: setattr(j, "midi", {"bass": {"state": "running"}}), 409, "busy"),
    ],
)
async def test_plan_conflicts(client, jobs_dir, change, status, code):
    change(make_song(jobs_dir))
    r = await client.get(f"/api/jobs/{PARENT}/quantize/plan")
    assert r.status_code == status
    assert r.json()["detail"]["code"] == code


async def test_plan_reports_a_full_disk_without_refusing(client, jobs_dir, monkeypatch):
    make_song(jobs_dir)
    monkeypatch.setattr(quantize, "_free_bytes", lambda folder: 5)
    r = await client.get(f"/api/jobs/{PARENT}/quantize/plan")
    assert r.status_code == 200
    assert r.json()["disk_ok"] is False and r.json()["bytes_free"] == 5


@pytest.mark.parametrize(
    "path",
    [
        "/api/jobs/../../etc/passwd/quantize/plan",
        "/api/jobs/..%2F..%2Fetc%2Fpasswd/quantize/plan",
        f"/api/jobs/{PARENT}%2F..%2F{PARENT}/quantize/plan",
        "/api/jobs/ABCDEFABCDEF/quantize/plan",
        "/api/jobs/abcdefabcdef0/quantize/plan",
        "/api/jobs/%2e%2e/quantize/plan",
        "/api/jobs/abc%00def/quantize/plan",
    ],
)
async def test_plan_rejects_a_crafted_job_id(client, jobs_dir, path):
    make_song(jobs_dir)
    r = await client.get(path)
    assert r.status_code == 404


# ── POST /api/jobs/{id}/quantize ──


async def test_post_queues_a_copy_and_answers_with_its_id(client, jobs_dir):
    make_song(jobs_dir)
    files = folder_digest(jobs_dir / PARENT)
    r = await client.post(f"/api/jobs/{PARENT}/quantize", json={"bpm": 120})
    assert r.status_code == 202, r.text
    body = r.json()
    assert body["status"] == "queued"
    assert body["title"] == "Song Title (quantized 120 BPM)"
    assert body["derived_from"]["job_id"] == PARENT
    assert body["derived_from"]["tempo_bpm"] == 120.0
    assert body["plan"]["target_bpm"] == 120.0
    child = reg.get(body["job_id"])
    assert child is not None and child.derived_from == body["derived_from"]
    assert jobqueue.snapshot() == (None, [child.id])
    # Nothing on disk yet, and the original is untouched.
    assert not (jobs_dir / child.id).exists()
    assert folder_digest(jobs_dir / PARENT) == files
    # The copy appears in the library list as its own job, with its link.
    state = (await client.get(f"/api/jobs/{child.id}")).json()
    assert state["derived_from"]["job_id"] == PARENT
    assert state["status"] == "queued"


async def test_post_then_the_queue_runs_it_and_the_state_shows_the_link(client, jobs_dir):
    make_song(jobs_dir)
    child_id = (await client.post(f"/api/jobs/{PARENT}/quantize", json={})).json()["job_id"]
    await jobqueue._dispatch(reg.get(child_id))
    state = (await client.get(f"/api/jobs/{child_id}")).json()
    original = (await client.get(f"/api/jobs/{PARENT}")).json()
    assert state["status"] == "done"
    assert state["derived_from"]["job_id"] == PARENT
    assert state["stems"] and state["bpm"] == 120
    assert original["derived_from"] is None


@pytest.mark.parametrize(
    "body",
    [
        {"bpm": 500},
        {"bpm": 29.9},
        {"bpm": "fast"},
        {"bpm": None, "extra": 1},
        {"unknown": True},
        [],
    ],
)
async def test_post_rejects_a_bad_body_before_reading_anything(client, jobs_dir, body):
    make_song(jobs_dir)
    r = await client.post(f"/api/jobs/{PARENT}/quantize", json=body)
    assert r.status_code == 422
    assert r.json()["detail"]
    assert set(reg.all_jobs()) == {PARENT}


async def test_post_for_an_unknown_song_is_404(client, jobs_dir):
    r = await client.post("/api/jobs/0123456789ab/quantize", json={})
    assert r.status_code == 404
    assert set(reg.all_jobs()) == set()


async def test_post_while_another_copy_is_queued_is_409(client, jobs_dir):
    make_song(jobs_dir)
    first = await client.post(f"/api/jobs/{PARENT}/quantize", json={})
    second = await client.post(f"/api/jobs/{PARENT}/quantize", json={"bpm": 118})
    assert first.status_code == 202
    assert second.status_code == 409
    assert second.json()["detail"]["code"] == "render_busy"
    assert set(reg.all_jobs()) == {PARENT, first.json()["job_id"]}


async def test_post_refuses_a_copy_of_a_copy(client, jobs_dir):
    make_song(jobs_dir)
    child_id = (await client.post(f"/api/jobs/{PARENT}/quantize", json={})).json()["job_id"]
    await jobqueue._dispatch(reg.get(child_id))
    r = await client.post(f"/api/jobs/{child_id}/quantize", json={})
    assert r.status_code == 422
    assert r.json()["detail"]["code"] == "is_copy"


async def test_post_refuses_a_song_the_plan_cannot_use_and_queues_nothing(client, jobs_dir):
    beats = beat_times()
    beats = [*beats[:10], *(b + 0.2 for b in beats[10:])]
    make_song(jobs_dir, beats=beats)
    files = folder_digest(jobs_dir / PARENT)
    r = await client.post(f"/api/jobs/{PARENT}/quantize", json={})
    assert r.status_code == 422
    assert r.json()["detail"]["code"] == "ratio"
    assert set(reg.all_jobs()) == {PARENT}
    assert jobqueue.snapshot() == (None, [])
    assert folder_digest(jobs_dir / PARENT) == files


async def test_post_with_no_room_on_the_disk_is_507(client, jobs_dir, monkeypatch):
    make_song(jobs_dir)
    monkeypatch.setattr(quantize, "_free_bytes", lambda folder: 5)
    r = await client.post(f"/api/jobs/{PARENT}/quantize", json={})
    assert r.status_code == 507
    detail = r.json()["detail"]
    assert detail["code"] == "disk" and detail["details"]["bytes_free"] == 5
    assert set(reg.all_jobs()) == {PARENT}


@pytest.mark.parametrize(
    "path",
    [
        "/api/jobs/../../etc/passwd/quantize",
        "/api/jobs/..%2F..%2Fetc%2Fpasswd/quantize",
        f"/api/jobs/{PARENT}%2F..%2F{PARENT}/quantize",
        "/api/jobs/ABCDEFABCDEF/quantize",
        "/api/jobs/%2e%2e/quantize",
    ],
)
async def test_post_rejects_a_crafted_job_id(client, jobs_dir, path):
    make_song(jobs_dir)
    r = await client.post(path, json={})
    # A path that normalises away from /api/jobs/ meets the page's catch-all,
    # which only answers GET (405). Never a 500, and nothing is queued.
    assert r.status_code in (404, 405)
    assert set(reg.all_jobs()) == {PARENT}


# ── Cancel and delete, through the endpoints that already exist ──


async def test_cancelling_a_queued_copy_leaves_nothing(client, jobs_dir):
    make_song(jobs_dir)
    files = folder_digest(jobs_dir / PARENT)
    child_id = (await client.post(f"/api/jobs/{PARENT}/quantize", json={})).json()["job_id"]
    r = await client.post(f"/api/jobs/{child_id}/cancel")
    assert r.status_code == 200
    assert r.json()["status"] == "cancelled"
    assert jobqueue.snapshot() == (None, [])
    assert [p.name for p in jobs_dir.iterdir() if p.is_dir()] == [PARENT]
    assert folder_digest(jobs_dir / PARENT) == files
    # Finished, so another may be asked for.
    assert (await client.post(f"/api/jobs/{PARENT}/quantize", json={})).status_code == 202


async def test_stopping_a_queued_copy_from_the_queue_cancels_it_rather_than_keeping_a_ghost(
    client, jobs_dir
):
    make_song(jobs_dir)
    child_id = (await client.post(f"/api/jobs/{PARENT}/quantize", json={})).json()["job_id"]
    r = await client.post(f"/api/jobs/{child_id}/stop")
    assert r.json()["status"] == "cancelled"
    reg.persist(jobs_dir)
    import json

    saved = json.loads((jobs_dir / "registry.json").read_text(encoding="utf-8"))["jobs"]
    assert [j["id"] for j in saved] == [PARENT]


async def test_the_original_cannot_be_deleted_while_its_copy_is_being_made(client, jobs_dir):
    make_song(jobs_dir)
    child_id = (await client.post(f"/api/jobs/{PARENT}/quantize", json={})).json()["job_id"]
    r = await client.delete(f"/api/jobs/{PARENT}")
    assert r.status_code == 409
    assert (jobs_dir / PARENT / "stems" / "vocals.wav").is_file()
    assert reg.get(child_id) is not None


@pytest.mark.parametrize("raw", ['{"bpm": NaN}', '{"bpm": Infinity}', '{"bpm": -Infinity}', "{"])
async def test_post_rejects_a_tempo_that_is_not_a_number(client, jobs_dir, raw):
    make_song(jobs_dir)
    r = await client.post(
        f"/api/jobs/{PARENT}/quantize",
        content=raw,
        headers={"content-type": "application/json"},
    )
    assert r.status_code == 422
    assert set(reg.all_jobs()) == {PARENT}


# ── Nothing writes into the original while its copy is made ──


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("post", "fill-stems", {"stems": ["guitar"]}),
        ("post", "vocal-split", None),
        ("post", "reextract", {"stem": "vocals", "model": "htdemucs_6s"}),
        ("post", "reextract/undo", {"stem": "vocals"}),
        ("post", "midi", {"stem": "bass"}),
        ("delete", "", None),
    ],
)
async def test_the_original_refuses_work_while_its_copy_is_made(
    client, jobs_dir, monkeypatch, method, path, body
):
    from app.pipeline import midi as midi_run

    monkeypatch.setattr(midi_run, "engine_availability", lambda engine: (True, None))
    monkeypatch.setattr("app.api.midi.midi_stem_enabled", lambda stem: True)
    make_song(jobs_dir)
    files = folder_digest(jobs_dir / PARENT)
    queued = await client.post(f"/api/jobs/{PARENT}/quantize", json={})
    assert queued.status_code == 202

    url = f"/api/jobs/{PARENT}/{path}".rstrip("/")
    r = await client.request(method.upper(), url, json=body)

    assert r.status_code == 409, r.text
    assert r.json()["code"] == "quantize_busy"
    assert folder_digest(jobs_dir / PARENT) == files
    job = reg.get(PARENT)
    assert job.stem_fill == "none" and job.vocal_split == "none" and not job.midi


async def test_the_original_takes_work_again_once_the_copy_is_done(client, jobs_dir, monkeypatch):
    make_song(jobs_dir)
    child_id = (await client.post(f"/api/jobs/{PARENT}/quantize", json={})).json()["job_id"]
    await jobqueue._dispatch(reg.get(child_id))
    r = await client.post(f"/api/jobs/{PARENT}/fill-stems", json={"stems": ["guitar"]})
    # Past the copy's refusal: whatever the fill answers, it is not "quantize_busy".
    assert r.json().get("code") != "quantize_busy"


async def test_a_stray_tail_beat_is_reported_the_same_by_the_plan_and_the_request(client, jobs_dir):
    make_song(jobs_dir, beats=beats_with_a_stray_tail_beat())
    plan = await client.get(f"/api/jobs/{PARENT}/quantize/plan", params={"bpm": 120})
    assert plan.status_code == 200, plan.text
    cut = plan.json()["tail_ignored"]
    assert cut is not None
    assert cut["beats"] == 1 and cut["from_beat"] == 23 and cut["from_seconds"] > 11.4
    assert plan.json()["beats"] == 23
    post = await client.post(f"/api/jobs/{PARENT}/quantize", json={"bpm": 120})
    assert post.status_code == 202, post.text
    assert post.json()["plan"]["tail_ignored"] == cut
    for key in ("beats", "sections", "target_bpm", "new_duration", "max_residual_ms"):
        assert post.json()["plan"][key] == plan.json()[key]


async def test_a_song_with_no_stray_tail_beat_reports_none(client, jobs_dir):
    make_song(jobs_dir)
    body = (await client.get(f"/api/jobs/{PARENT}/quantize/plan")).json()
    assert body["tail_ignored"] is None


async def test_a_stray_gap_in_the_middle_still_refuses_even_with_a_stray_tail_beat(
    client, jobs_dir
):
    beats = beats_with_a_stray_tail_beat()
    beats = [*beats[:10], *(b + 0.2 for b in beats[10:-1]), beats[-1] + 0.2]
    make_song(jobs_dir, beats=beats)
    for r in (
        await client.get(f"/api/jobs/{PARENT}/quantize/plan", params={"bpm": 120}),
        await client.post(f"/api/jobs/{PARENT}/quantize", json={"bpm": 120}),
    ):
        assert r.status_code == 422
        assert r.json()["detail"]["code"] == "ratio"
    assert set(reg.all_jobs()) == {PARENT}
