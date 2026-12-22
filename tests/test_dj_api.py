"""DJ Mode's lists and cue points (app/api/dj.py)."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from app.api import dj as dj_mod
from app.core.models import Job
from app.core.registry import _jobs

JOB = "abcdefabcdef"
OTHER = "0123456789ab"


@pytest.fixture(autouse=True)
def _isolate_registry():
    _jobs.clear()
    yield
    _jobs.clear()


@pytest.fixture
def client():
    from app.main import app

    return TestClient(app)


def _done(job_id: str, duration: float = 200.0) -> Job:
    job = Job(id=job_id)
    job.status = "done"
    job.duration_sec = duration
    _jobs[job.id] = job
    return job


@pytest.fixture
def songs():
    return _done(JOB), _done(OTHER)


def _store(name: str) -> dict:
    return json.loads((dj_mod._DJ_DIR / name).read_text(encoding="utf-8"))


# --- 1. happy paths -----------------------------------------------------------


def test_lists_start_with_recently_played_only(client):
    r = client.get("/api/dj/crates")
    assert r.status_code == 200
    assert r.json() == {"crates": [{"id": "recent", "name": "", "kind": "recent", "songs": []}]}


def test_create_add_rename_remove_delete(client, songs):
    r = client.post("/api/dj/crates", json={"name": "  Friday warm-up  "})
    assert r.status_code == 201
    crate = r.json()
    assert crate["name"] == "Friday warm-up"
    assert crate["kind"] == "list"
    assert dj_mod.CRATE_ID_RE.match(crate["id"])
    cid = crate["id"]

    assert client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": JOB}).json()["songs"] == [JOB]
    # Adding twice keeps one.
    r = client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": JOB})
    assert r.json()["songs"] == [JOB]
    client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": OTHER})
    assert _store("crates.json")["crates"][0]["songs"] == [JOB, OTHER]

    r = client.patch(f"/api/dj/crates/{cid}", json={"name": "Saturday"})
    assert r.status_code == 200 and r.json()["name"] == "Saturday"

    r = client.delete(f"/api/dj/crates/{cid}/songs/{JOB}")
    assert r.status_code == 200 and r.json()["songs"] == [OTHER]

    r = client.delete(f"/api/dj/crates/{cid}")
    assert r.status_code == 200
    assert [c["id"] for c in client.get("/api/dj/crates").json()["crates"]] == ["recent"]


def test_recently_played_is_newest_first_without_repeats(client, songs):
    client.post("/api/dj/crates/recent/songs", json={"job_id": JOB})
    client.post("/api/dj/crates/recent/songs", json={"job_id": OTHER})
    r = client.post("/api/dj/crates/recent/songs", json={"job_id": JOB})
    assert r.status_code == 200
    assert r.json()["songs"] == [JOB, OTHER]


def test_recently_played_is_capped(client, monkeypatch):
    monkeypatch.setattr(dj_mod, "RECENT_MAX", 3)
    ids = [f"{i:012x}" for i in range(5)]
    for job_id in ids:
        _done(job_id)
        client.post("/api/dj/crates/recent/songs", json={"job_id": job_id})
    assert client.get("/api/dj/crates").json()["crates"][-1]["songs"] == ids[::-1][:3]


def test_a_deleted_song_drops_out_of_every_list(client, songs):
    cid = client.post("/api/dj/crates", json={"name": "A"}).json()["id"]
    client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": JOB})
    client.post("/api/dj/crates/recent/songs", json={"job_id": JOB})
    del _jobs[JOB]
    crates = client.get("/api/dj/crates").json()["crates"]
    assert all(JOB not in c["songs"] for c in crates)


def test_cues_round_trip_sorted_and_rounded(client, songs):
    r = client.put(f"/api/dj/cues/{JOB}", json={"cues": [64.5, 12.12345, 64.5]})
    assert r.status_code == 200
    assert r.json()["cues"] == [12.123, 64.5]
    assert client.get(f"/api/dj/cues/{JOB}").json() == {"job_id": JOB, "cues": [12.123, 64.5]}
    assert client.get(f"/api/dj/cues/{OTHER}").json()["cues"] == []
    # Clearing them removes the song from the file.
    client.put(f"/api/dj/cues/{JOB}", json={"cues": []})
    assert JOB not in _store("cues.json")["cues"]


# --- 2. validation ------------------------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        {"name": ""},
        {"name": "   "},
        {"name": "x" * 61},
        {"name": "two\nlines"},
        {"name": 5},
        {},
        [],
    ],
)
def test_a_bad_list_name_is_refused(client, body):
    r = client.post("/api/dj/crates", json=body)
    assert r.status_code == 422
    assert r.json()["code"] == "bad_body"


def test_a_cue_outside_the_song_is_refused(client, songs):
    for bad in ([-1.0], [500.0]):
        r = client.put(f"/api/dj/cues/{JOB}", json={"cues": bad})
        assert r.status_code == 422
        assert r.json()["code"] == "bad_cue"


def test_non_finite_cues_are_refused_without_echo(client, songs):
    r = client.put(
        f"/api/dj/cues/{JOB}",
        content=b'{"cues": [NaN]}',
        headers={"Content-Type": "application/json"},
    )
    assert r.status_code == 422
    assert "NaN" not in r.text


def test_too_many_cues_are_refused(client, songs):
    r = client.put(f"/api/dj/cues/{JOB}", json={"cues": [float(i) for i in range(65)]})
    assert r.status_code == 422


# --- 3. not found -------------------------------------------------------------


def test_unknown_job_and_list_are_404(client, songs):
    cid = client.post("/api/dj/crates", json={"name": "A"}).json()["id"]
    assert (
        client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": "ffffffffffff"}).status_code
        == 404
    )
    assert client.get("/api/dj/cues/ffffffffffff").status_code == 404
    put_response = client.put("/api/dj/cues/ffffffffffff", json={"cues": [1.0]})
    assert put_response.status_code == 404
    patched = client.patch("/api/dj/crates/c000000000000", json={"name": "B"})
    assert patched.status_code == 404
    deleted = client.delete("/api/dj/crates/c000000000000")
    assert deleted.status_code == 404


def test_a_song_still_separating_cannot_be_listed(client):
    job = Job(id=JOB)
    job.status = "separating"
    _jobs[JOB] = job
    r = client.post("/api/dj/crates/recent/songs", json={"job_id": JOB})
    assert r.status_code == 404


# --- 4. conflicts and capacity ------------------------------------------------


def test_names_are_unique_ignoring_case(client):
    client.post("/api/dj/crates", json={"name": "Friday"})
    r = client.post("/api/dj/crates", json={"name": "FRIDAY"})
    assert r.status_code == 409 and r.json()["code"] == "name_taken"


def test_recently_played_cannot_be_renamed_or_deleted(client):
    patched = client.patch("/api/dj/crates/recent", json={"name": "X"})
    assert patched.json()["code"] == "fixed_list"
    deleted = client.delete("/api/dj/crates/recent")
    assert deleted.status_code == 409


def test_the_number_of_lists_is_capped(client, monkeypatch):
    monkeypatch.setattr(dj_mod, "LISTS_MAX", 2)
    client.post("/api/dj/crates", json={"name": "A"})
    client.post("/api/dj/crates", json={"name": "B"})
    r = client.post("/api/dj/crates", json={"name": "C"})
    assert r.status_code == 409 and r.json()["code"] == "too_many_lists"


def test_a_full_list_refuses_more(client, songs, monkeypatch):
    monkeypatch.setattr(dj_mod, "SONGS_PER_LIST_MAX", 1)
    cid = client.post("/api/dj/crates", json={"name": "A"}).json()["id"]
    client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": JOB})
    r = client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": OTHER})
    assert r.status_code == 409 and r.json()["code"] == "list_full"


# --- 5. path traversal --------------------------------------------------------


@pytest.mark.parametrize(
    "path",
    [
        "/api/dj/cues/..%2F..%2Fetc%2Fpasswd",
        "/api/dj/cues/ABCDEFABCDEF",
        "/api/dj/crates/..%2F..%2Fsettings/songs",
        "/api/dj/crates/c00000000000g",
    ],
)
def test_crafted_ids_are_404_not_500(client, songs, path):
    r = (
        client.get(path)
        if path.startswith("/api/dj/cues")
        else client.patch(path, json={"name": "x"})
    )
    assert r.status_code in (404, 405)
    assert r.status_code != 500


def test_a_crafted_job_id_in_a_body_is_404(client, songs):
    cid = client.post("/api/dj/crates", json={"name": "A"}).json()["id"]
    r = client.post(f"/api/dj/crates/{cid}/songs", json={"job_id": "../../etc/passwd"})
    assert r.status_code == 404
    assert not any(p.name != "crates.json" for p in dj_mod._DJ_DIR.iterdir())


# --- the files ----------------------------------------------------------------


def test_an_unreadable_file_starts_empty(client, songs):
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    (dj_mod._DJ_DIR / "crates.json").write_text("{not json", encoding="utf-8")
    assert client.get("/api/dj/crates").status_code == 200
    r = client.post("/api/dj/crates", json={"name": "A"})
    assert r.status_code == 201
    assert _store("crates.json")["version"] == dj_mod.STORE_VERSION


@pytest.mark.parametrize(
    "name, raw, read",
    [
        ("crates.json", b'{"crates": [{"id": "c0123456789ab", "na', "/api/dj/crates"),
        ("queue.json", b"\xff\xfe not utf-8", "/api/dj/queue"),
        ("cues.json", b"[1, 2, 3]", f"/api/dj/cues/{JOB}"),
    ],
)
def test_an_unreadable_file_is_kept_aside_not_written_over(client, songs, name, raw, read):
    """A torn or foreign file was read as empty and the next save wrote an
    empty store over it: the only copy of the person's lists, Queue or cue
    points, gone. It is moved aside first, as settings.json and the registry
    are."""
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    (dj_mod._DJ_DIR / name).write_bytes(raw)
    assert client.get(read).status_code == 200
    kept = list(dj_mod._DJ_DIR.glob(f"{name}.corrupt-*"))
    assert len(kept) == 1
    assert kept[0].read_bytes() == raw
    # The next save starts a new file beside it.
    client.put("/api/dj/queue", json={"songs": [JOB]})
    client.put(f"/api/dj/cues/{JOB}", json={"cues": [1.0]})
    client.post("/api/dj/crates", json={"name": "New"})
    assert kept[0].read_bytes() == raw


def test_the_store_is_written_under_the_isolated_folder(client, tmp_path):
    client.post("/api/dj/crates", json={"name": "A"})
    assert (tmp_path / "dj-store" / "crates.json").is_file()


def test_every_dj_file_is_on_the_disk_before_it_takes_its_name(client, songs, monkeypatch):
    """A crash right after the rename must not leave an empty or truncated
    Queue, list or cue file under the real name: the data is fsynced before
    os.replace, and the folder after it. It was written and renamed with no
    fsync at all."""
    import os

    from app.core import takes

    events: list[str] = []
    real_fsync, real_replace = os.fsync, os.replace
    monkeypatch.setattr(os, "fsync", lambda fd: (events.append("fsync"), real_fsync(fd))[1])
    monkeypatch.setattr(
        os, "replace", lambda a, b: (events.append("replace"), real_replace(a, b))[1]
    )
    monkeypatch.setattr(takes, "fsync_dir", lambda d: events.append(f"fsync_dir {d.name}"))
    for method, url, body in (
        ("put", "/api/dj/queue", {"songs": [JOB]}),
        ("put", f"/api/dj/cues/{JOB}", {"cues": [1.0]}),
        ("post", "/api/dj/crates", {"name": "Set"}),
    ):
        events.clear()
        assert getattr(client, method)(url, json=body).status_code in (200, 201)
        assert events == ["fsync", "replace", "fsync_dir dj-store"], url


# --- the Queue ----------------------------------------------------------------


def test_the_queue_starts_empty(client):
    r = client.get("/api/dj/queue")
    assert r.status_code == 200
    assert r.json() == {"songs": [], "joins": {}, "rev": 0}


def test_the_queue_round_trips_in_its_order(client, songs):
    r = client.put("/api/dj/queue", json={"songs": [OTHER, JOB]})
    assert r.status_code == 200 and r.json() == {"songs": [OTHER, JOB], "joins": {}, "rev": 1}
    assert client.get("/api/dj/queue").json() == {"songs": [OTHER, JOB], "joins": {}, "rev": 1}
    assert _store("queue.json") == {
        "version": dj_mod.STORE_VERSION,
        "songs": [OTHER, JOB],
        "joins": {},
        "rev": 1,
    }
    # Moved and emptied: the whole list each time.
    client.put("/api/dj/queue", json={"songs": [JOB]})
    assert client.get("/api/dj/queue").json()["songs"] == [JOB]
    client.put("/api/dj/queue", json={"songs": []})
    assert client.get("/api/dj/queue").json()["songs"] == []


def test_two_tabs_saving_the_queue_do_not_undo_each_other(client, songs):
    """Each tab sends the revision it built on. Saved whole with no
    revision, the second tab's save put back a list without the first
    tab's change: last write won, and the change was gone unsaid."""
    third = _done("aaaaaaaaaaaa").id
    base = client.put("/api/dj/queue", json={"songs": [JOB]}).json()
    assert base == {"songs": [JOB], "joins": {}, "rev": 1}
    # Both tabs read rev 1. Tab one adds OTHER.
    one = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "rev": 1})
    assert one.json() == {"songs": [JOB, OTHER], "joins": {}, "rev": 2}
    # Tab two, still on rev 1, adds the third song: refused, with what is
    # there now, and nothing written.
    two = client.put("/api/dj/queue", json={"songs": [JOB, third], "rev": 1})
    assert two.status_code == 409
    assert two.json() == {
        "detail": "The Queue was changed elsewhere.",
        "code": "queue_changed",
        "songs": [JOB, OTHER],
        "joins": {},
        "rev": 2,
    }
    assert client.get("/api/dj/queue").json() == {"songs": [JOB, OTHER], "joins": {}, "rev": 2}
    # It puts its change on top and saves on rev 2.
    again = client.put("/api/dj/queue", json={"songs": [JOB, OTHER, third], "rev": 2})
    assert again.json() == {"songs": [JOB, OTHER, third], "joins": {}, "rev": 3}


@pytest.mark.parametrize("rev", [-1, "1", 1.5, True])
def test_a_bad_queue_revision_is_refused(client, songs, rev):
    r = client.put("/api/dj/queue", json={"songs": [JOB], "rev": rev})
    assert r.status_code == 422
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_a_song_is_in_the_queue_once(client, songs):
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER, JOB]})
    assert r.status_code == 422
    assert r.json()["code"] == "repeated_song"
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_the_queue_keeps_finished_songs_only(client):
    _done(JOB)
    job = Job(id=OTHER)
    job.status = "separating"
    _jobs[job.id] = job
    r = client.put("/api/dj/queue", json={"songs": [OTHER, "fedcba987654", JOB]})
    assert r.status_code == 200
    assert r.json()["songs"] == [JOB]
    assert _store("queue.json")["songs"] == [JOB]


def test_a_deleted_song_drops_out_of_the_queue(client, songs):
    client.put("/api/dj/queue", json={"songs": [JOB, OTHER]})
    del _jobs[JOB]
    assert client.get("/api/dj/queue").json()["songs"] == [OTHER]


def test_a_save_naming_a_deleted_song_still_saves_the_rest(client, songs):
    """The page still holds a song deleted from another tab. Every save that
    named it was refused whole (404), so the server kept the old Queue and
    each add, move and remove of the visit was lost."""
    third = _done("aaaaaaaaaaaa").id
    client.put("/api/dj/queue", json={"songs": [JOB, OTHER, third]})
    del _jobs[OTHER]
    # The page takes JOB out; it does not know OTHER is gone.
    r = client.put("/api/dj/queue", json={"songs": [OTHER, third]})
    assert r.status_code == 200
    assert r.json()["songs"] == [third]
    assert client.get("/api/dj/queue").json()["songs"] == [third]


def test_a_song_in_the_trash_is_not_in_the_queue(client, songs):
    client.put("/api/dj/queue", json={"songs": [JOB, OTHER]})
    _jobs[JOB].trashed_at = 1.0
    assert client.get("/api/dj/queue").json()["songs"] == [OTHER]
    put_response = client.put("/api/dj/queue", json={"songs": [JOB, OTHER]})
    assert put_response.json()["songs"] == [OTHER]


@pytest.mark.parametrize(
    "body",
    [
        {"songs": ["../../etc/passwd"]},
        {"songs": ["ABCDEFABCDEF"]},
        {"songs": [1, 2]},
        {"songs": "abcdefabcdef"},
        {},
        [],
    ],
)
def test_a_bad_queue_is_refused_without_echo(client, songs, body):
    r = client.put("/api/dj/queue", json=body)
    assert r.status_code in (404, 422)
    assert "passwd" not in r.text and "ABCDEF" not in r.text
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_the_queue_is_capped(client, songs, monkeypatch):
    r = client.put("/api/dj/queue", json={"songs": [JOB] * (dj_mod.QUEUE_MAX + 1)})
    assert r.status_code == 422


def test_an_unreadable_queue_starts_empty(client, songs):
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    (dj_mod._DJ_DIR / "queue.json").write_text("{not json", encoding="utf-8")
    assert client.get("/api/dj/queue").json()["songs"] == []
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps({"songs": [JOB, JOB, "x", 5, OTHER]}), encoding="utf-8"
    )
    assert client.get("/api/dj/queue").json()["songs"] == [JOB, OTHER]


# --- the event loop ------------------------------------------------------------


async def test_a_slow_disk_does_not_hold_up_other_requests(songs, monkeypatch):
    """A save's locked read, write and fsync ran on the event loop in the
    async routes, so a slow disk (or the lock held by another save) stalled
    every other request and stream the backend serves until it was done."""
    import asyncio
    import threading

    import httpx

    from app.main import app

    real_write = dj_mod._write
    # Every save's write blocks here until another request has been answered.
    # Causality, not a stopwatch: on a loop the saves held up, the health
    # request cannot be answered while a write is parked, so the wait times
    # out and the save reports it.
    parked = threading.Event()
    answered = threading.Event()
    woken_by_the_answer: list[bool] = []

    def slow_write(name, data):
        parked.set()
        woken_by_the_answer.append(answered.wait(5))
        real_write(name, data)

    monkeypatch.setattr(dj_mod, "_write", slow_write)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as c:

        async def health_meanwhile():
            # Once a save's write is parked on the disk.
            await asyncio.to_thread(parked.wait, 5)
            r = await c.get("/api/health")
            answered.set()
            return r.status_code

        saves = [
            c.put("/api/dj/queue", json={"songs": [JOB]}),
            c.put(f"/api/dj/cues/{JOB}", json={"cues": [1.0]}),
            c.post("/api/dj/crates", json={"name": "Set"}),
        ]
        *answers, status = await asyncio.gather(*saves, health_meanwhile())
    assert [r.status_code for r in answers] == [200, 200, 201]
    assert status == 200
    # Each write was still parked when the other request was answered.
    assert woken_by_the_answer == [True] * 3


# --- the Queue's transitions ---------------------------------------------------


def test_a_transition_round_trips_with_its_song(client, songs):
    joins = {OTHER: {"bars": 8, "style": "bassSwap"}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 200
    assert r.json() == {"songs": [JOB, OTHER], "joins": joins, "rev": 1}
    assert client.get("/api/dj/queue").json()["joins"] == joins
    assert _store("queue.json")["joins"] == joins
    # Moved: the transition stays with the song it brings in.
    r = client.put("/api/dj/queue", json={"songs": [OTHER, JOB], "joins": joins, "rev": 1})
    assert r.json()["joins"] == joins


@pytest.mark.parametrize("bars", [4, 8, 16, 32])
@pytest.mark.parametrize("style", ["blend", "bassSwap", "vocalsOut", "drumsOut", "cut"])
def test_every_length_and_style_auto_mix_plays_is_kept(client, songs, bars, style):
    joins = {OTHER: {"bars": bars, "style": style}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 200 and r.json()["joins"] == joins


def test_a_queue_saved_before_transitions_still_loads(client, songs):
    """queue.json from before transitions: songs and rev, no joins."""
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps({"version": 1, "songs": [OTHER, JOB], "rev": 7}), encoding="utf-8"
    )
    assert client.get("/api/dj/queue").json() == {"songs": [OTHER, JOB], "joins": {}, "rev": 7}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "rev": 7})
    assert r.status_code == 200 and r.json() == {"songs": [JOB, OTHER], "joins": {}, "rev": 8}


def test_a_save_without_joins_keeps_the_stored_transitions(client, songs):
    """A page from before transitions sends songs only: it must not wipe
    the transitions a newer page set."""
    third = _done("aaaaaaaaaaaa").id
    joins = {OTHER: {"bars": 4, "style": "cut"}, third: {"bars": 32, "style": "vocalsOut"}}
    client.put("/api/dj/queue", json={"songs": [JOB, OTHER, third], "joins": joins})
    r = client.put("/api/dj/queue", json={"songs": [OTHER, JOB]})
    # The song that left took its transition with it.
    assert r.json()["joins"] == {OTHER: {"bars": 4, "style": "cut"}}
    assert _store("queue.json")["joins"] == {OTHER: {"bars": 4, "style": "cut"}}


def test_sent_joins_replace_the_stored_ones(client, songs):
    client.put(
        "/api/dj/queue",
        json={"songs": [JOB, OTHER], "joins": {OTHER: {"bars": 4, "style": "cut"}}},
    )
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": {}})
    assert r.json()["joins"] == {}


def test_a_song_left_out_of_the_queue_takes_its_transition_with_it(client, songs):
    joins = {OTHER: {"bars": 8, "style": "drumsOut"}}
    client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    _jobs[OTHER].trashed_at = 1.0
    assert client.get("/api/dj/queue").json() == {"songs": [JOB], "joins": {}, "rev": 1}


def test_a_conflict_answers_with_the_stored_transitions(client, songs):
    joins = {OTHER: {"bars": 32, "style": "bassSwap"}}
    client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    r = client.put("/api/dj/queue", json={"songs": [JOB], "rev": 0})
    assert r.status_code == 409
    assert r.json()["joins"] == joins


@pytest.mark.parametrize(
    "joins",
    [
        {OTHER: {"bars": 12, "style": "blend"}},
        {OTHER: {"bars": "16", "style": "blend"}},
        {OTHER: {"bars": 16.0, "style": "blend"}},
        {OTHER: {"bars": True, "style": "blend"}},
        {OTHER: {"bars": 16, "style": "echoOut"}},
        {OTHER: {"bars": 16, "style": "<script>"}},
        {OTHER: {"bars": 16}},
        {OTHER: {"bars": 16, "style": "blend", "extra": 1}},
        {OTHER: "blend"},
        {OTHER: None},
        ["blend"],
        "blend",
    ],
)
def test_a_bad_transition_is_refused_without_echo(client, songs, joins):
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 422
    assert r.json()["code"] == "bad_body"
    assert "script" not in r.text and "echoOut" not in r.text
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


@pytest.mark.parametrize("key", ["fedcba987654", "../../etc/passwd", "ABCDEFABCDEF"])
def test_a_transition_for_a_song_not_in_the_queue_is_refused(client, songs, key):
    r = client.put(
        "/api/dj/queue",
        json={"songs": [JOB, OTHER], "joins": {key: {"bars": 8, "style": "blend"}}},
    )
    assert r.status_code == 422
    assert r.json()["code"] == "bad_join"
    assert "passwd" not in r.text and "ABCDEF" not in r.text
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_stored_transitions_that_cannot_be_played_are_left_out(client, songs):
    """A hand-edited or newer file: a transition the decks do not know, or
    for a song not in the Queue, is dropped on read, the rest kept."""
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps(
            {
                "songs": [JOB, OTHER],
                "joins": {
                    JOB: {"bars": 7, "style": "blend"},
                    OTHER: {"bars": 8, "style": "cut"},
                    "fedcba987654": {"bars": 8, "style": "cut"},
                    "x": "nonsense",
                },
                "rev": 2,
            }
        ),
        encoding="utf-8",
    )
    assert client.get("/api/dj/queue").json() == {
        "songs": [JOB, OTHER],
        "joins": {OTHER: {"bars": 8, "style": "cut"}},
        "rev": 2,
    }
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps({"songs": [JOB], "joins": ["not", "a", "map"], "rev": 1}), encoding="utf-8"
    )
    assert client.get("/api/dj/queue").json()["joins"] == {}


# --- a transition's preparation: outAt (with outFor) and inFrom -----------------


def test_a_prepared_transition_round_trips(client, songs):
    joins = {OTHER: {"bars": 8, "style": "blend", "outAt": 182.5, "outFor": JOB, "inFrom": 0.48}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 200
    assert r.json()["joins"] == joins
    assert client.get("/api/dj/queue").json()["joins"] == joins
    assert _store("queue.json")["joins"] == joins


def test_a_prepared_point_is_kept_to_the_millisecond(client, songs):
    joins = {OTHER: {"bars": 8, "style": "blend", "outAt": 10.123456, "outFor": JOB, "inFrom": 3}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 200
    assert r.json()["joins"][OTHER] == {
        "bars": 8,
        "style": "blend",
        "outAt": 10.123,
        "outFor": JOB,
        "inFrom": 3.0,
    }


def test_only_one_of_the_points_may_be_set(client, songs):
    only_in = {OTHER: {"bars": 16, "style": "cut", "inFrom": 12.0}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": only_in})
    assert r.status_code == 200 and r.json()["joins"] == only_in


def test_a_join_saved_before_its_preparation_still_loads(client, songs):
    """queue.json from phase 1: joins of bars and style only."""
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps(
            {"songs": [JOB, OTHER], "joins": {OTHER: {"bars": 4, "style": "cut"}}, "rev": 3}
        ),
        encoding="utf-8",
    )
    assert client.get("/api/dj/queue").json() == {
        "songs": [JOB, OTHER],
        "joins": {OTHER: {"bars": 4, "style": "cut"}},
        "rev": 3,
    }


@pytest.mark.parametrize(
    "extra",
    [
        {"outAt": 12.0},
        {"outFor": JOB},
        {"outAt": -1, "outFor": JOB},
        {"outAt": 86400.5, "outFor": JOB},
        {"outAt": "12", "outFor": JOB},
        {"outAt": True, "outFor": JOB},
        {"outAt": 12.0, "outFor": "../../etc/passwd"},
        {"outAt": 12.0, "outFor": 5},
        {"inFrom": -0.5},
        {"inFrom": "<script>"},
        {"inFrom": False},
        {"inFrom": [1]},
    ],
)
def test_a_bad_preparation_is_refused_without_echo(client, songs, extra):
    joins = {OTHER: {"bars": 8, "style": "blend", **extra}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 422
    assert r.json()["code"] == "bad_body"
    assert "script" not in r.text and "passwd" not in r.text
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_a_non_finite_preparation_is_refused(client, songs):
    join = '{"bars": 8, "style": "blend", "inFrom": NaN}'
    raw = f'{{"songs": ["{JOB}", "{OTHER}"], "joins": {{"{OTHER}": {join}}}}}'
    r = client.put(
        "/api/dj/queue", content=raw.encode(), headers={"Content-Type": "application/json"}
    )
    assert r.status_code == 422
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_stored_preparation_that_cannot_be_used_is_left_out(client, songs):
    """A hand-edited file: the transition plays, from the default places."""
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps(
            {
                "songs": [JOB, OTHER],
                "joins": {
                    OTHER: {
                        "bars": 8,
                        "style": "cut",
                        "outAt": -4,
                        "outFor": JOB,
                        "inFrom": "soon",
                    }
                },
                "rev": 2,
            }
        ),
        encoding="utf-8",
    )
    assert client.get("/api/dj/queue").json()["joins"] == {OTHER: {"bars": 8, "style": "cut"}}
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps(
            {
                "songs": [JOB, OTHER],
                "joins": {OTHER: {"bars": 8, "style": "cut", "outAt": 30, "outFor": "x"}},
                "rev": 2,
            }
        ),
        encoding="utf-8",
    )
    assert client.get("/api/dj/queue").json()["joins"] == {OTHER: {"bars": 8, "style": "cut"}}


# --- a transition's Free length (beats, or ms for a cut) and its fades -----------


def test_a_free_length_and_fades_round_trip(client, songs):
    joins = {
        OTHER: {
            "bars": 16,
            "style": "blend",
            "beats": 22,
            "fadeOut": 0.25,
            "fadeIn": 0.6,
            "curve": "smooth",
        }
    }
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 200
    assert r.json()["joins"] == joins
    assert client.get("/api/dj/queue").json()["joins"] == joins
    assert _store("queue.json")["joins"] == joins


def test_a_free_cut_round_trips_in_ms(client, songs):
    joins = {OTHER: {"bars": 4, "style": "cut", "ms": 1250}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 200 and r.json()["joins"] == joins


def test_a_fade_is_kept_to_the_thousandth(client, songs):
    joins = {OTHER: {"bars": 8, "style": "drumsOut", "fadeOut": 0.123456, "fadeIn": 0.95}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 200
    assert r.json()["joins"][OTHER] == {
        "bars": 8,
        "style": "drumsOut",
        "fadeOut": 0.123,
        "fadeIn": 0.95,
    }


@pytest.mark.parametrize(
    "extra",
    [
        {"beats": 0},
        {"beats": 257},
        {"beats": 4.5},
        {"beats": "8"},
        {"beats": True},
        {"ms": -1},
        {"ms": 300001},
        {"ms": 12.5},
        {"ms": False},
        {"fadeOut": -0.1},
        {"fadeOut": 0.96},
        {"fadeOut": "half"},
        {"fadeOut": True},
        {"fadeIn": 0.04},
        {"fadeIn": 1.5},
        {"fadeIn": [1]},
        {"curve": "<script>"},
        {"curve": "cubic"},
        {"curve": 1},
    ],
)
def test_a_bad_free_length_or_fade_is_refused_without_echo(client, songs, extra):
    joins = {OTHER: {"bars": 8, "style": "blend", **extra}}
    r = client.put("/api/dj/queue", json={"songs": [JOB, OTHER], "joins": joins})
    assert r.status_code == 422
    assert r.json()["code"] == "bad_body"
    assert "script" not in r.text
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_a_non_finite_fade_is_refused(client, songs):
    join = '{"bars": 8, "style": "blend", "fadeIn": Infinity}'
    raw = f'{{"songs": ["{JOB}", "{OTHER}"], "joins": {{"{OTHER}": {join}}}}}'
    r = client.put(
        "/api/dj/queue", content=raw.encode(), headers={"Content-Type": "application/json"}
    )
    assert r.status_code == 422
    assert not (dj_mod._DJ_DIR / "queue.json").exists()


def test_a_join_saved_before_free_lengths_and_fades_still_loads(client, songs):
    """queue.json from before this change: no beats, ms or fades."""
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    stored = {OTHER: {"bars": 8, "style": "blend", "outAt": 30.0, "outFor": JOB}}
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps({"songs": [JOB, OTHER], "joins": stored, "rev": 4}), encoding="utf-8"
    )
    assert client.get("/api/dj/queue").json()["joins"] == stored


def test_stored_free_length_and_fades_that_cannot_be_used_are_left_out(client, songs):
    """A hand-edited file: the transition plays with its bars and even fades."""
    dj_mod._DJ_DIR.mkdir(parents=True, exist_ok=True)
    bad = {
        "bars": 8,
        "style": "blend",
        "beats": 0,
        "ms": "soon",
        "fadeOut": 2,
        "fadeIn": True,
        "curve": "wobbly",
    }
    (dj_mod._DJ_DIR / "queue.json").write_text(
        json.dumps({"songs": [JOB, OTHER], "joins": {OTHER: bad}, "rev": 2}), encoding="utf-8"
    )
    assert client.get("/api/dj/queue").json()["joins"] == {OTHER: {"bars": 8, "style": "blend"}}
