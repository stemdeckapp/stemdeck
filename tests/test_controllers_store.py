"""The controller mapping store, DATA_DIR/controllers.json (#1150)."""

from __future__ import annotations

import json
import os

import pytest

from app.core import controllers as store


def _binding(**extra):
    b = {
        "id": "b_aaaaaaaa",
        "scope": "studio",
        "layer": "base",
        "target": "studio.lane.vocals.volume",
        "source": {"type": "cc", "channel": 0, "number": 0, "bits": 7, "encoding": "absolute"},
        "button": None,
        "takeover": "pickup",
        "invert": False,
        "range": [0, 1],
        "step": None,
        "feedback": None,
    }
    b.update(extra)
    return b


def _doc(revision=0, bindings=None, **extra):
    d = store.empty_document()
    d["revision"] = revision
    d["devices"] = {
        "d_7f3a9c": {
            "name": "nanoKONTROL2",
            "match": {
                "name": "nanoKONTROL2",
                "manufacturer": "KORG INC.",
                "ordinal": 1,
                "seenIds": {"winmm": ["\\\\?\\usb#vid_0944"], "coremidi": []},
            },
            "enabled": True,
            "output": {"mode": "auto", "name": None},
            "bindings": [_binding()] if bindings is None else bindings,
        }
    }
    d.update(extra)
    return d


def _path():
    return store._CONTROLLERS_PATH


def test_absent_file_is_an_empty_document():
    doc, recovered = store.load()
    assert doc == store.empty_document()
    assert recovered is False
    assert not _path().exists(), "reading never creates the file"


def test_save_then_load_round_trips_and_owns_the_revision():
    rev = store.save(0, _doc(revision=999))
    assert rev == 1
    doc, _ = store.load()
    assert doc["revision"] == 1
    assert doc["devices"]["d_7f3a9c"]["bindings"][0]["target"] == "studio.lane.vocals.volume"
    assert store.save(1, doc) == 2


def test_unknown_fields_are_kept():
    d = _doc(futureTop={"x": 1})
    d["devices"]["d_7f3a9c"]["bindings"][0]["futureField"] = [1, 2]
    d["devices"]["d_7f3a9c"]["bindings"][0]["button"] = {"mode": "layer"}
    store.save(0, d)
    doc, _ = store.load()
    assert doc["futureTop"] == {"x": 1}
    assert doc["devices"]["d_7f3a9c"]["bindings"][0]["futureField"] == [1, 2]
    assert doc["devices"]["d_7f3a9c"]["bindings"][0]["button"] == {"mode": "layer"}


def test_stale_revision_is_a_conflict_with_the_current_document():
    store.save(0, _doc())
    with pytest.raises(store.Conflict) as info:
        store.save(0, _doc(bindings=[]))
    assert info.value.document["revision"] == 1
    assert len(info.value.document["devices"]["d_7f3a9c"]["bindings"]) == 1, "nothing written"


@pytest.mark.parametrize(
    "garbage",
    [b"", b"{", b"\x00\xff\xfe", b"[]", b'{"schema": "other", "version": 1, "revision": 0}'],
)
def test_corrupt_file_is_quarantined_and_reported(garbage):
    _path().parent.mkdir(parents=True, exist_ok=True)
    _path().write_bytes(garbage)
    doc, recovered = store.load()
    assert doc == store.empty_document()
    assert recovered is True
    moved = list(_path().parent.glob("controllers.json.corrupt-*"))
    assert len(moved) == 1 and moved[0].read_bytes() == garbage, "the bytes are kept"
    assert not _path().exists()
    _, still = store.load()
    assert still is True, "reported until the next save"
    store.save(0, _doc())
    assert store.load()[1] is False


def test_a_file_that_cannot_be_set_aside_is_never_written_over(monkeypatch):
    _path().parent.mkdir(parents=True, exist_ok=True)
    _path().write_bytes(b"{not json")
    monkeypatch.setattr(store, "quarantine_corrupt", lambda *a, **k: None)
    with pytest.raises(store.WriteFailed):
        store.save(0, _doc())
    assert _path().read_bytes() == b"{not json"


def test_a_failed_write_leaves_the_old_file(monkeypatch):
    store.save(0, _doc())
    before = _path().read_bytes()

    def boom(*_a, **_k):
        raise OSError("disk full")

    monkeypatch.setattr(os, "replace", boom)
    with pytest.raises(store.WriteFailed):
        store.save(1, _doc(bindings=[]))
    assert _path().read_bytes() == before
    assert not list(_path().parent.glob("*.tmp")), "no temp file left behind"


def test_backups_rotate_at_five(monkeypatch):
    clock = iter(range(1_700_000_000, 1_700_000_100))
    monkeypatch.setattr(store.time, "time", lambda: next(clock))
    rev = store.save(0, _doc())
    for _ in range(7):
        rev = store.save(rev, _doc(), backup=True)
    backups = sorted(_path().parent.glob("controllers.json.bak-*"))
    assert len(backups) == store.BACKUPS_KEPT
    newest = max(backups, key=store._backup_order)
    assert json.loads(newest.read_text(encoding="utf-8"))["revision"] == rev - 1


def test_backups_in_the_same_second_do_not_collide(monkeypatch):
    monkeypatch.setattr(store.time, "time", lambda: 1_700_000_000)
    rev = store.save(0, _doc())
    rev = store.save(rev, _doc(), backup=True)
    store.save(rev, _doc(), backup=True)
    assert len(list(_path().parent.glob("controllers.json.bak-*"))) == 2


def test_no_backup_without_a_previous_file():
    store.save(0, _doc(), backup=True)
    assert not list(_path().parent.glob("controllers.json.bak-*"))


def test_a_newer_version_is_served_and_never_written_over():
    newer = {"schema": store.SCHEMA, "version": 2, "revision": 5, "devices": {"x": {"new": 1}}}
    _path().parent.mkdir(parents=True, exist_ok=True)
    _path().write_text(json.dumps(newer), encoding="utf-8")
    doc, recovered = store.load()
    assert doc == newer and recovered is False
    with pytest.raises(store.Conflict):
        store.save(5, _doc())
    assert json.loads(_path().read_text(encoding="utf-8")) == newer


def test_a_newer_version_is_refused_on_save():
    with pytest.raises(store.Conflict):
        store.save(0, {**_doc(), "version": 2})
    assert not _path().exists()


@pytest.mark.parametrize(
    "mutate",
    [
        lambda b: b["source"].update(channel=16),
        lambda b: b["source"].update(number=128),
        lambda b: b.update(step=float("inf")),
        lambda b: b.update(step=3601),
        lambda b: b.update(range=[0, 2]),
        lambda b: b.update(target="../../etc"),
        lambda b: b.update(id="bad"),
        lambda b: b["source"].update(channel=True),
        lambda b: b["source"].update(channel="1"),
    ],
)
def test_invalid_bindings_are_refused(mutate):
    d = _doc()
    mutate(d["devices"]["d_7f3a9c"]["bindings"][0])
    with pytest.raises(store.Invalid):
        store.save(0, d)


def test_caps():
    d = _doc()
    d["devices"]["d_7f3a9c"]["name"] = "x" * 201
    with pytest.raises(store.Invalid):
        store.validate(d)
    many = _doc(bindings=[_binding(id=f"b_{i:08d}") for i in range(1025)])
    with pytest.raises(store.Invalid):
        store.validate(many)
    dup = _doc(bindings=[_binding(), _binding()])
    with pytest.raises(store.Invalid):
        store.validate(dup)
    big = _doc(prefs={"blob": "x" * store.MAX_BYTES})
    with pytest.raises(store.TooLarge):
        store.validate(big)


def test_the_size_cap_counts_utf8_as_the_page_does():
    name = "音" * 100  # three bytes each in UTF-8, six when escaped
    d = _doc()
    d["devices"]["d_7f3a9c"]["name"] = name
    assert store.document_bytes(d) == len(
        json.dumps(d, ensure_ascii=False, separators=(",", ":")).encode()
    )


def test_export_drops_what_belongs_to_one_machine():
    out = store.export(_doc(), "all", "StemDeck 0.22.0")
    text = json.dumps(out)
    for word in ("d_7f3a9c", "seenIds", "ordinal", "enabled", "b_aaaaaaaa", "revision"):
        assert word not in text
    assert out["schema"] == store.EXPORT_SCHEMA
    assert out["devices"][0]["match"]["manufacturer"] == "KORG INC."
    assert store.export(_doc(), "d_nothere", "x") is None


def test_safe_filename_part():
    assert store.safe_filename_part("nanoKONTROL2") == "nanoKONTROL2"
    assert store.safe_filename_part('../../a"b\r\nc') == "a-b-c"
    assert store.safe_filename_part("音") == "device"
