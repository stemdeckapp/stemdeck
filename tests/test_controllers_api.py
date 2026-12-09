"""/api/controllers (#1150): the five new-endpoint cases and the mapping rules."""

from __future__ import annotations

import json

import httpx
import pytest

from app.core import controllers as store
from app.main import app

EVIL = "https://evil.example"


def _client():
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1")


def _doc(**extra):
    d = store.empty_document()
    d["devices"] = {
        "d_7f3a9c": {
            "name": "nano KONTROL/2",
            "match": {"name": "nano KONTROL/2", "manufacturer": None, "ordinal": 1, "seenIds": {}},
            "enabled": True,
            "output": {"mode": "auto", "name": None},
            "bindings": [
                {
                    "id": "b_aaaaaaaa",
                    "scope": "studio",
                    "layer": "base",
                    "target": "studio.lane.vocals.volume",
                    "source": {
                        "type": "cc",
                        "channel": 0,
                        "number": 7,
                        "bits": 7,
                        "encoding": "absolute",
                    },
                    "button": None,
                    "takeover": "pickup",
                    "invert": False,
                    "range": None,
                    "step": None,
                    "feedback": None,
                }
            ],
        }
    }
    d.update(extra)
    return d


async def test_happy_path_get_put_get():
    async with _client() as c:
        first = await c.get("/api/controllers")
        assert first.status_code == 200
        assert first.json() == {
            "document": store.empty_document(),
            "recovered": False,
            "readOnly": False,
        }
        r = await c.put("/api/controllers", json={"baseRevision": 0, "document": _doc()})
        assert r.status_code == 200 and r.json() == {"revision": 1}
        again = (await c.get("/api/controllers")).json()
        assert again["document"]["revision"] == 1
        assert again["document"]["devices"]["d_7f3a9c"]["bindings"][0]["source"]["number"] == 7


@pytest.mark.parametrize(
    "path,value",
    [
        (("source", "channel"), 16),
        (("target",), "x" * 121),
        (("step",), "__INF__"),
    ],
)
async def test_invalid_document_is_422(path, value):
    d = _doc()
    b = d["devices"]["d_7f3a9c"]["bindings"][0]
    node = b
    for key in path[:-1]:
        node = node[key]
    node[path[-1]] = value
    # 1e309 parses as infinity: a non-finite step written as a number.
    text = json.dumps({"baseRevision": 0, "document": d}).replace('"__INF__"', "1e309")
    async with _client() as c:
        r = await c.put(
            "/api/controllers", content=text, headers={"Content-Type": "application/json"}
        )
    assert r.status_code == 422
    assert not store._CONTROLLERS_PATH.exists()


async def test_too_long_name_is_422():
    d = _doc()
    d["devices"]["d_7f3a9c"]["name"] = "n" * 201
    async with _client() as c:
        r = await c.put("/api/controllers", json={"baseRevision": 0, "document": d})
    assert r.status_code == 422


@pytest.mark.parametrize(
    "body",
    [
        b"not json",
        b'{"baseRevision": 0, "document": {"step": NaN}}',
        b'{"baseRevision": "0", "document": {}}',
        b'{"baseRevision": 0}',
        b'{"baseRevision": 0, "document": {}, "extra": 1}',
        b"[" * 100_000 + b"]" * 100_000,
    ],
    ids=["not-json", "nan", "string-revision", "no-document", "extra-key", "deep-nesting"],
)
async def test_malformed_bodies_are_422_not_500(body):
    async with _client() as c:
        r = await c.put(
            "/api/controllers", content=body, headers={"Content-Type": "application/json"}
        )
    assert r.status_code == 422


async def test_stale_revision_is_409_with_the_current_document():
    async with _client() as c:
        await c.put("/api/controllers", json={"baseRevision": 0, "document": _doc()})
        r = await c.put(
            "/api/controllers", json={"baseRevision": 0, "document": store.empty_document()}
        )
    assert r.status_code == 409
    assert r.json()["document"]["revision"] == 1
    assert store.load()[0]["devices"], "nothing was written over"


async def test_newer_version_is_409_and_read_only():
    async with _client() as c:
        r = await c.put("/api/controllers", json={"baseRevision": 0, "document": _doc(version=2)})
        assert r.status_code == 409
        newer = {"schema": store.SCHEMA, "version": 3, "revision": 4, "devices": {}}
        store._CONTROLLERS_PATH.parent.mkdir(parents=True, exist_ok=True)
        store._CONTROLLERS_PATH.write_text(json.dumps(newer), encoding="utf-8")
        got = (await c.get("/api/controllers")).json()
        assert got["readOnly"] is True and got["document"] == newer
        r = await c.put("/api/controllers", json={"baseRevision": 4, "document": _doc()})
        assert r.status_code == 409
    assert json.loads(store._CONTROLLERS_PATH.read_text(encoding="utf-8")) == newer


async def test_above_512_kib_is_413():
    big = _doc(prefs={"blob": "x" * (store.MAX_BYTES + 10)})
    async with _client() as c:
        r = await c.put("/api/controllers", json={"baseRevision": 0, "document": big})
        assert r.status_code == 413
        near = _doc(prefs={"blob": ""})
        near["prefs"]["blob"] = "x" * (store.MAX_BYTES - store.document_bytes(near) + 1)
        assert store.document_bytes(near) == store.MAX_BYTES + 1
        r = await c.put("/api/controllers", json={"baseRevision": 0, "document": near})
        assert r.status_code == 413, "the document cap, under the body cap"


async def test_declared_length_above_the_cap_is_refused_before_reading():
    async with _client() as c:
        r = await c.put(
            "/api/controllers",
            content=b"{}",
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(store.MAX_BYTES * 4),
            },
        )
    assert r.status_code == 413


async def test_unreadable_file_reports_recovered():
    store._CONTROLLERS_PATH.parent.mkdir(parents=True, exist_ok=True)
    store._CONTROLLERS_PATH.write_text("{torn", encoding="utf-8")
    async with _client() as c:
        got = (await c.get("/api/controllers")).json()
    assert got["recovered"] is True
    assert got["document"] == store.empty_document()


async def test_export_one_and_all():
    async with _client() as c:
        await c.put("/api/controllers", json={"baseRevision": 0, "document": _doc()})
        one = await c.get("/api/controllers/export", params={"device": "d_7f3a9c"})
        assert one.status_code == 200
        assert one.headers["content-disposition"] == (
            'attachment; filename="stemdeck-controller-nano-KONTROL-2.json"'
        )
        body = one.json()
        assert body["schema"] == store.EXPORT_SCHEMA and len(body["devices"]) == 1
        assert body["exportedBy"].startswith("StemDeck ")
        assert "seenIds" not in json.dumps(body)
        every = await c.get("/api/controllers/export")
        assert every.status_code == 200
        assert 'filename="stemdeck-controller-all.json"' in every.headers["content-disposition"]


@pytest.mark.parametrize(
    "device",
    ["d_000000", "../../etc/passwd", "d_7F3A9C", "d_7f3a9c\r\nX: y", "x" * 30, ""],
)
async def test_export_unknown_or_malformed_device_is_404(device):
    async with _client() as c:
        await c.put("/api/controllers", json={"baseRevision": 0, "document": _doc()})
        r = await c.get("/api/controllers/export", params={"device": device})
    assert r.status_code in (404, 422)
    assert r.status_code != 500


async def test_export_traversal_in_the_path_is_404():
    async with _client() as c:
        r = await c.get("/api/controllers/../../etc/passwd")
    assert r.status_code == 404


async def test_cross_site_put_is_refused_by_the_csrf_guard():
    async with _client() as c:
        r = await c.put(
            "/api/controllers",
            json={"baseRevision": 0, "document": _doc()},
            headers={"Origin": EVIL, "Sec-Fetch-Site": "cross-site"},
        )
    assert r.status_code == 403
    assert not store._CONTROLLERS_PATH.exists()


async def test_factory_reset_keeps_controller_mappings():
    async with _client() as c:
        await c.put("/api/controllers", json={"baseRevision": 0, "document": _doc()})
        r = await c.post("/api/reset")
        assert r.status_code == 200
        got = (await c.get("/api/controllers")).json()
    assert got["document"]["revision"] == 1 and got["document"]["devices"], "decision D8"


async def test_backup_flag_writes_a_backup():
    async with _client() as c:
        await c.put("/api/controllers", json={"baseRevision": 0, "document": _doc()})
        r = await c.put(
            "/api/controllers",
            json={"baseRevision": 1, "document": store.empty_document(), "backup": True},
        )
    assert r.status_code == 200
    backups = list(store._CONTROLLERS_PATH.parent.glob("controllers.json.bak-*"))
    assert len(backups) == 1
    assert json.loads(backups[0].read_text(encoding="utf-8"))["devices"]
