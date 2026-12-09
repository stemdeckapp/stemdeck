"""Moving the stem library to a different folder (#354).

The setting is bookkeeping; the move is the feature, and it is the part that can
destroy someone's library. Most of what follows is about refusing to.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.core.models import Job
from app.core.registry import _jobs
from app.core.stems_location import (
    StemsLocationError,
    directory_size,
    move_library,
    validate_target,
)


@pytest.fixture(autouse=True)
def _isolate_registry():
    from app.core import stems_location

    _jobs.clear()
    stems_location.abandon_relocation()
    yield
    _jobs.clear()
    stems_location.abandon_relocation()


def _job_dir(root: Path, job_id: str, *, size: int = 32) -> Path:
    d = root / job_id / "stems"
    d.mkdir(parents=True, exist_ok=True)
    (d / "vocals.wav").write_bytes(b"R" * size)
    return root / job_id


# ── validation ───────────────────────────────────────────────────────────────


def test_accepts_an_empty_folder(tmp_path):
    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "new"
    target.mkdir()
    assert validate_target(target, current) == target.resolve()


def test_creates_the_folder_when_it_does_not_exist(tmp_path):
    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "brand" / "new"
    assert validate_target(target, current) == target.resolve()
    assert target.is_dir()


def test_rejects_the_current_location(tmp_path):
    current = tmp_path / "old"
    current.mkdir()
    with pytest.raises(StemsLocationError, match="already stored"):
        validate_target(current, current)


def test_rejects_a_folder_inside_the_current_one(tmp_path):
    """Moving a directory into itself would recurse forever."""
    current = tmp_path / "old"
    (current / "inner").mkdir(parents=True)
    with pytest.raises(StemsLocationError, match="outside"):
        validate_target(current / "inner", current)


def test_rejects_a_folder_full_of_the_users_own_files(tmp_path):
    """Merging a stem library into someone's Desktop is not recoverable."""
    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "desktop"
    target.mkdir()
    (target / "tax return.pdf").write_bytes(b"%PDF")
    with pytest.raises(StemsLocationError, match="empty folder"):
        validate_target(target, current)


def test_accepts_a_folder_stemdeck_already_uses(tmp_path):
    """Retrying an interrupted move must not be blocked by its own progress."""
    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "new"
    _job_dir(target, "abcdefabcdef")
    (target / "registry.json").write_text("{}", encoding="utf-8")
    assert validate_target(target, current) == target.resolve()


def test_accepts_a_folder_with_the_desktop_shells_user_data_store(tmp_path):
    """user-data.json (#403) now lives inside the jobs folder like
    registry.json -- re-selecting a folder from a previous move must not be
    rejected just because that file is already there."""
    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "new"
    _job_dir(target, "abcdefabcdef")
    (target / "user-data.json").write_text("{}", encoding="utf-8")
    assert validate_target(target, current) == target.resolve()


_STORE_COPIES = [
    "user-data.json.bak",
    "user-data.json.tmp",
    "user-data.json.copying",
    "user-data.json.corrupt-1",
]


@pytest.mark.parametrize("name", _STORE_COPIES)
def test_accepts_a_folder_with_the_copies_the_user_data_save_keeps(tmp_path, name):
    """The shell saves user-data.json through a .tmp and keeps a .bak beside
    it (#1023), so a folder StemDeck used before can hold either."""
    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "new"
    _job_dir(target, "abcdefabcdef")
    (target / "user-data.json").write_text("{}", encoding="utf-8")
    (target / name).write_text("{}", encoding="utf-8")
    assert validate_target(target, current) == target.resolve()


@pytest.mark.parametrize("name", _STORE_COPIES)
def test_refuses_a_folder_holding_only_a_copy_of_the_user_data_store(tmp_path, name):
    """A copy with no library beside it (no user-data.json, registry.json or
    song) is not a folder StemDeck used: a recovery there would restore a
    library from a file nobody can account for (#1023)."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    target = tmp_path / "new"
    target.mkdir()
    (target / name).write_text('{"theirs": 1}', encoding="utf-8")
    with pytest.raises(StemsLocationError, match="empty folder"):
        validate_target(target, current)


@pytest.mark.parametrize("name", _STORE_COPIES)
def test_refuses_a_folder_whose_store_copy_differs_from_ours(tmp_path, name):
    """A different copy in each folder, beside a user-data.json in the
    target, is another library's (#1023)."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text("{}", encoding="utf-8")
    (current / name).write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "new"
    _job_dir(target, "abcdefabcdef")
    (target / "registry.json").write_text("{}", encoding="utf-8")
    (target / "user-data.json").write_text("{}", encoding="utf-8")
    (target / name).write_text('{"theirs": 1}', encoding="utf-8")
    with pytest.raises(StemsLocationError, match="another StemDeck library"):
        validate_target(target, current)


@pytest.mark.parametrize("name", _STORE_COPIES)
def test_store_copies_with_no_user_data_json_beside_them_are_our_leftovers(tmp_path, name):
    """#1167 review: a store move stopped during its renames, or one whose
    rollback could not remove them, leaves copies with no user-data.json in
    the new folder; the old folder's later saves make them differ. They are
    this library's own leftovers: the retry is accepted and replaces them."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text('{"mine": 2}', encoding="utf-8")
    (current / name).write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "new"
    _job_dir(target, "abcdefabcdef")
    (target / "registry.json").write_text("{}", encoding="utf-8")
    (target / name).write_text('{"mine": 0}', encoding="utf-8")
    assert validate_target(target, current) == target.resolve()
    _move_all(current, target)
    assert (target / name).read_text(encoding="utf-8") == '{"mine": 1}'
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 2}'


def _move_all(current: Path, target: Path) -> None:
    """The whole move as the endpoint makes it: the songs, then the store,
    then the originals that were copied, once the new place is saved."""
    from app.core.stems_location import move_store, remove_originals

    move_library(current, target)
    move_store(current, target)
    remove_originals(current, target)


def test_a_move_takes_the_store_copies_along(tmp_path):
    """user-data.json and every copy the shell's save keeps (#1023) end up
    together in the new folder, none left in the old one."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    names = ["user-data.json", *_STORE_COPIES]
    for name in names:
        (current / name).write_text(f'{{"{name}": 1}}', encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()

    validate_target(target, current)
    _move_all(current, target)

    for name in names:
        assert (target / name).read_text(encoding="utf-8") == f'{{"{name}": 1}}'
        assert not (current / name).exists(), name


def test_the_songs_move_without_the_store_and_the_store_comes_last(tmp_path):
    """#1167: move_library leaves the store where it is, so the desktop shell
    can go on saving to the old folder while the songs move; move_store then
    copies it, and the old folder keeps it whole until the cleanup."""
    from app.core.stems_location import move_store

    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    (current / "user-data.json.bak").write_text('{"mine": 0}', encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()

    move_library(current, target)
    assert (target / "aaaaaaaaaaaa").is_dir()
    assert not (target / "user-data.json").exists()
    assert (current / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'

    store = move_store(current, target)
    assert store.moved_entries == 2
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'
    assert (current / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'


@pytest.mark.parametrize("failing", ["user-data.json", "user-data.json.bak"])
def test_a_store_move_that_fails_leaves_none_of_it_in_the_target(tmp_path, monkeypatch, failing):
    """#1167 review: a move that failed after user-data.json was in the new
    folder left it there while settings.json still named the old one; the
    shell then wrote a new one in the old folder, and a retry was refused as
    "another StemDeck library". Now the store is copied as one unit and what
    reached the target is taken away again: the old folder is whole, the
    target holds no part of it, and the retry goes through."""
    from app.core.stems_location import move_store

    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    (current / "user-data.json.bak").write_text('{"mine": 0}', encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()
    move_library(current, target)

    disk = _fail_on(monkeypatch, failing)
    with pytest.raises(StemsLocationError, match="still in the old folder"):
        move_store(current, target)
    assert not any(e.name.startswith(("user-data", ".user-data")) for e in target.iterdir())
    assert (current / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'
    assert (current / "user-data.json.bak").read_text(encoding="utf-8") == '{"mine": 0}'

    disk["fail"] = False
    # The shell saved to the old folder meanwhile: still not another library.
    (current / "user-data.json").write_text('{"mine": 2}', encoding="utf-8")
    assert validate_target(target, current) == target.resolve()
    _move_all(current, target)
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 2}'
    assert not (current / "user-data.json").exists()


def _store_with_copies(tmp_path: Path) -> tuple[Path, Path]:
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text('{"mine": 2}', encoding="utf-8")
    (current / "user-data.json.bak").write_text('{"mine": 1}', encoding="utf-8")
    (current / "user-data.json.corrupt-1").write_text("{", encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()
    return current, target


def test_a_rename_that_fails_after_copies_are_in_place_takes_them_back(tmp_path, monkeypatch):
    """#1167 review: the renames into place can fail too. When user-data.json
    cannot be put in place after its copies were, those are taken back, and
    the target holds no part of the store."""
    import os

    from app.core import stems_location

    current, target = _store_with_copies(tmp_path)
    real = os.replace

    def replace(src, dst):
        if Path(dst).name == "user-data.json":
            raise OSError(13, "Access is denied")
        return real(src, dst)

    monkeypatch.setattr(stems_location.os, "replace", replace)
    with pytest.raises(StemsLocationError, match="still in the old folder"):
        stems_location.move_store(current, target)
    monkeypatch.setattr(stems_location.os, "replace", real)
    assert not any(e.name.startswith(("user-data", ".user-data")) for e in target.iterdir()), [
        e.name for e in target.iterdir()
    ]
    assert (current / "user-data.json").read_text(encoding="utf-8") == '{"mine": 2}'


def test_user_data_json_is_put_in_place_last(tmp_path, monkeypatch):
    """#1167 review: a stop during the renames must never leave our
    user-data.json in the target without its copies, which would read as the
    library there. So it is renamed last."""
    import os

    from app.core import stems_location

    current, target = _store_with_copies(tmp_path)
    real = os.replace
    order: list[str] = []

    def replace(src, dst):
        order.append(Path(dst).name)
        return real(src, dst)

    monkeypatch.setattr(stems_location.os, "replace", replace)
    stems_location.move_store(current, target)
    assert order[-1] == "user-data.json", order
    assert sorted(order) == ["user-data.json", "user-data.json.bak", "user-data.json.corrupt-1"]


def test_a_finish_that_could_not_move_the_store_keeps_the_move_on_until_it_is_finished(
    client, tmp_path, monkeypatch
):
    """#1167 review: a finish whose store could not be moved reopened writes
    while the songs, and on the same drive registry.json, were already in the
    new folder and JOBS_DIR named the old one: imports and registry changes
    went to a folder that was no longer the library, and a retry was refused
    as another library. Now the move stays on, the songs phase stays waiting,
    other writes stay refused, and the same move, asked again, finishes."""
    import app.core.settings as settings_mod
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    (client.jobs_dir / "registry.json").write_text('{"jobs": []}', encoding="utf-8")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    (client.jobs_dir / "user-data.json.bak").write_text('{"mine": 0}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    disk = _fail_on(monkeypatch, "user-data.json.bak")

    r = _move(client, str(target))
    assert r.status_code == 500
    assert r.json()["code"] == "store_not_moved"
    assert "still in the old folder" in r.json()["detail"]
    assert settings_mod.get_jobs_dir() is None
    assert stems_location.is_relocating() is True, "not reopened: the songs moved"
    assert stems_location.songs_moved_to(target) is not None
    assert (target / "registry.json").is_file(), "the songs phase moved it"
    assert not (target / "user-data.json").exists()
    assert (client.jobs_dir / "user-data.json").is_file()
    # Other writes stay refused, imports included.
    reset = client.post("/api/reset")
    assert reset.status_code == 409 and reset.json()["code"] == "move_unfinished"
    # Another folder cannot be picked meanwhile.
    other = client.post(
        "/api/settings/stems-location", json={"path": str(tmp_path / "x"), "phase": "songs"}
    )
    assert other.status_code == 409

    disk["fail"] = False
    r = _move(client, str(target))
    assert r.status_code == 200, r.text
    assert r.json()["persisted"] is True
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'
    assert settings_mod.get_jobs_dir() == str(target.resolve())
    assert stems_location.pending_target() is None


def test_a_location_that_could_not_be_saved_takes_the_store_back_from_the_target(
    client, tmp_path, monkeypatch
):
    """#1167 review: a store left in the new folder after the location could
    not be saved went stale there while the old folder saved on, and a retry
    took the stale one for the library. It is taken back, and the same move
    can be finished once the location saves."""
    import app.core.settings as settings_mod
    import app.main as main_mod

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    real = main_mod.set_jobs_dir
    monkeypatch.setattr(main_mod, "set_jobs_dir", lambda path: (path, False))

    r = _move(client, str(target))
    assert r.status_code == 200 and r.json()["persisted"] is False
    assert not (target / "user-data.json").exists(), "taken back"
    assert (client.jobs_dir / "user-data.json").is_file()

    # The old folder saved on meanwhile.
    (client.jobs_dir / "user-data.json").write_text('{"mine": 2}', encoding="utf-8")
    monkeypatch.setattr(main_mod, "set_jobs_dir", real)
    r = _move(client, str(target))
    assert r.status_code == 200, r.text
    assert r.json()["persisted"] is True
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 2}'
    assert settings_mod.get_jobs_dir() == str(target.resolve())


def test_the_shell_moves_in_two_requests(client, tmp_path):
    """#1167: "songs" moves the rest and saves nothing; /finish brings the
    store and saves the new location. A finish with no "songs" before it, or
    for another folder, is refused, and the waiting move can still finish."""
    import app.core.settings as settings_mod
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"

    bad = client.post("/api/settings/stems-location", json={"path": str(target), "phase": "x"})
    assert bad.status_code == 422
    early = client.post("/api/settings/stems-location/finish", json={"path": str(target)})
    assert early.status_code == 409

    r = client.post("/api/settings/stems-location", json={"path": str(target), "phase": "songs"})
    assert r.status_code == 200, r.text
    assert r.json()["phase"] == "songs"
    assert r.json()["moved_entries"] == 1
    assert settings_mod.get_jobs_dir() is None
    assert stems_location.is_relocating() is True, "imports stay refused in between"
    assert not (target / "user-data.json").exists()
    assert (client.jobs_dir / "user-data.json").is_file()

    other = client.post("/api/settings/stems-location/finish", json={"path": str(tmp_path / "x")})
    assert other.status_code == 409

    r = client.post("/api/settings/stems-location/finish", json={"path": str(target)})
    assert r.status_code == 200, r.text
    assert r.json()["persisted"] is True
    assert r.json()["moved_entries"] == 2, "the song from the first request, and the store"
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'
    assert not (client.jobs_dir / "user-data.json").exists()
    assert settings_mod.get_jobs_dir() == str(target.resolve())
    again = client.post("/api/settings/stems-location/finish", json={"path": str(target)})
    assert again.status_code == 409, "finished once"


def test_a_move_replaces_a_stale_store_copy_at_the_target(tmp_path):
    """The rule (#1023): once our user-data.json is at the target, our copies
    replace different ones there. They belong with the file they were made
    from; the target's would restore the wrong library on a recovery, and
    ours would be stranded in the old folder."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text('{"mine": 2}', encoding="utf-8")
    (current / "user-data.json.bak").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()
    (target / "user-data.json.bak").write_text('{"stale": 1}', encoding="utf-8")

    _move_all(current, target)

    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 2}'
    assert (target / "user-data.json.bak").read_text(encoding="utf-8") == '{"mine": 1}'
    assert not (current / "user-data.json.bak").exists()
    # #1167 review: the stale one is set aside, never written over.
    stale = target / ".user-data.json.bak.stale-1"
    assert stale.read_text(encoding="utf-8") == '{"stale": 1}'


def test_a_move_that_points_at_the_library_there_brings_nothing_of_the_store(tmp_path):
    """A move that began pointing at the library already in the target
    (points_at_library: no songs here, another library there) leaves that
    library's store as it is, and ours stays in the old folder."""
    from app.core import stems_location

    current = tmp_path / "old"
    current.mkdir()
    (current / "user-data.json").write_text('{"stray": 1}', encoding="utf-8")
    target = tmp_path / "new"
    _job_dir(target, "aaaaaaaaaaaa")
    (target / "user-data.json").write_text('{"theirs": 2}', encoding="utf-8")
    (target / "user-data.json.bak").write_text('{"theirs": 1}', encoding="utf-8")
    assert stems_location.points_at_library(current, target)
    stems_location.set_pending_target(target, True)

    stems_location.move_store(current, target)

    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"theirs": 2}'
    assert (target / "user-data.json.bak").read_text(encoding="utf-8") == '{"theirs": 1}'
    assert (current / "user-data.json").read_text(encoding="utf-8") == '{"stray": 1}'


def test_a_store_file_in_the_way_is_set_aside_never_written_over(tmp_path):
    """Any other move brings ours: a store file in the target that differs is
    a stale copy (the move began with no other library there), and is set
    aside under a hidden name, never written over or removed (#1167 review)."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text('{"mine": 2}', encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()
    (target / "user-data.json").write_text('{"stale": 1}', encoding="utf-8")

    _move_all(current, target)

    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 2}'
    stale = target / ".user-data.json.stale-1"
    assert stale.read_text(encoding="utf-8") == '{"stale": 1}'


def test_the_songs_move_never_touches_the_store(tmp_path):
    """#1167: the desktop shell saves user-data.json while the songs move, so
    move_library leaves every store file, its .tmp included, where it is."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    for name in ["user-data.json", *_STORE_COPIES]:
        (current / name).write_text("{}", encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()

    result = move_library(current, target)

    assert (target / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()
    assert result.moved_entries == 1
    for name in ["user-data.json", *_STORE_COPIES]:
        assert (current / name).is_file(), name
        assert not (target / name).exists(), name


def test_a_store_move_skips_a_file_that_vanished_since_the_listing(tmp_path, monkeypatch):
    """A save that stopped before the move began can leave a .tmp that goes
    between the listing and its turn: skipped, not a failed move."""
    from app.core.stems_location import move_store

    current = tmp_path / "old"
    current.mkdir()
    (current / "user-data.json").write_text("{}", encoding="utf-8")
    (current / "user-data.json.tmp").write_text("{}", encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()

    real_stat = Path.stat

    def vanishing_stat(self, *args, **kwargs):
        if self.name == "user-data.json.tmp" and self.parent == current.resolve():
            self.unlink(missing_ok=True)
            raise FileNotFoundError(2, "gone", str(self))
        return real_stat(self, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", vanishing_stat)
    result = move_store(current, target)
    monkeypatch.setattr(Path, "stat", real_stat)

    assert result.moved_entries == 1
    assert (target / "user-data.json").is_file()
    assert not (target / "user-data.json.tmp").exists()


@pytest.mark.parametrize(
    "name",
    [
        ".DS_Store",
        "desktop.ini",
        "Thumbs.db",
        "registry.json.corrupt-1762000000",
        "registry.json.bad-1762000000-a1b2c3",
    ],
)
def test_accepts_a_folder_holding_only_what_the_os_or_stemdeck_left_there(tmp_path, name):
    """A folder Finder just made holds a .DS_Store, one Windows Explorer showed
    holds desktop.ini or Thumbs.db, and one StemDeck used before can hold the
    registry copies it set aside itself. None of them is someone else's file,
    and none is moved over or deleted."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    target = tmp_path / "new"
    target.mkdir()
    (target / name).write_bytes(b"theirs")
    (current / name).write_bytes(b"mine")

    assert validate_target(target, current) == target.resolve()
    move_library(current, target)

    assert (target / name).read_bytes() == b"theirs"
    assert (current / name).read_bytes() == b"mine"
    assert (target / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()


def test_rejects_a_file(tmp_path):
    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "notafolder.txt"
    target.write_text("x", encoding="utf-8")
    with pytest.raises(StemsLocationError, match="not a folder"):
        validate_target(target, current)


def test_rejects_a_relative_path(tmp_path):
    current = tmp_path / "old"
    current.mkdir()
    with pytest.raises(StemsLocationError, match="absolute"):
        validate_target(Path("stems"), current)


def test_rejects_an_empty_path(tmp_path):
    current = tmp_path / "old"
    current.mkdir()
    with pytest.raises(StemsLocationError):
        validate_target(Path(""), current)


# ── the move ─────────────────────────────────────────────────────────────────


def test_moves_every_job_and_the_registry(tmp_path):
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    _job_dir(current, "bbbbbbbbbbbb")
    (current / "registry.json").write_text('{"jobs": []}', encoding="utf-8")
    target = tmp_path / "new"

    result = move_library(current, target)

    assert result.moved_entries == 3
    assert (target / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()
    assert (target / "bbbbbbbbbbbb" / "stems" / "vocals.wav").is_file()
    assert (target / "registry.json").is_file()
    assert list(current.iterdir()) == [], "nothing should be left behind"


def test_the_registry_moves_with_the_stems(tmp_path):
    """It lives inside the stems folder, so leaving it behind would bring the
    app back empty with the files stranded."""
    current = tmp_path / "old"
    current.mkdir()
    (current / "registry.json").write_text('{"jobs": [{"id": "x"}]}', encoding="utf-8")
    target = tmp_path / "new"

    move_library(current, target)

    assert not (current / "registry.json").exists()
    assert '"id": "x"' in (target / "registry.json").read_text(encoding="utf-8")


def test_an_interrupted_move_can_be_resumed(tmp_path):
    """Entries already at the target are skipped rather than colliding."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    _job_dir(current, "bbbbbbbbbbbb")
    target = tmp_path / "new"
    _job_dir(target, "aaaaaaaaaaaa")  # a previous attempt got this far

    result = move_library(current, target)

    assert result.moved_entries == 1
    assert (target / "bbbbbbbbbbbb").is_dir()


def test_moving_an_empty_library_is_not_an_error(tmp_path):
    current = tmp_path / "old"
    current.mkdir()
    result = move_library(current, tmp_path / "new")
    assert result.moved_entries == 0


def test_moving_from_a_folder_that_never_existed(tmp_path):
    result = move_library(tmp_path / "never", tmp_path / "new")
    assert result.moved_entries == 0


def test_directory_size_adds_up(tmp_path):
    _job_dir(tmp_path, "aaaaaaaaaaaa", size=100)
    _job_dir(tmp_path, "bbbbbbbbbbbb", size=50)
    assert directory_size(tmp_path) == 150


# ── the endpoint ─────────────────────────────────────────────────────────────


SHELL_SECRET = "test-shell-secret"


def _move(client, path: str):
    """The move as the desktop shell makes it (#1167): the songs, then the
    finish when they moved. Returns the finish's answer, or the songs phase's
    when it refused."""
    r = client.post("/api/settings/stems-location", json={"path": path, "phase": "songs"})
    if r.status_code != 200:
        return r
    return client.post("/api/settings/stems-location/finish", json={"path": path})


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("STEMDECK_DESKTOP", "1")
    # The secret the shell gives the backend it spawns, and sends back with
    # every move request (_require_shell_request).
    import app.main as _main

    monkeypatch.setattr(_main, "_SHELL_SECRET", SHELL_SECRET)
    jobs = tmp_path / "current"
    jobs.mkdir()
    import app.core.settings as settings_mod
    import app.main as main_mod
    from app.pipeline import jobqueue

    # Accepting a submit is the whole assertion here; letting the worker pick it
    # up would send the suite to YouTube.
    monkeypatch.setattr(jobqueue, "enqueue", lambda job_id, **kw: None)

    monkeypatch.setattr(main_mod, "JOBS_DIR", jobs)
    monkeypatch.setattr(settings_mod, "_SETTINGS_PATH", tmp_path / "settings.json")
    settings_mod._state = None

    with TestClient(main_mod.app, headers={"X-StemDeck-Shell": SHELL_SECRET}) as c:
        c.jobs_dir = jobs
        yield c
    settings_mod._state = None


@pytest.mark.parametrize("header", ["wrong", "", SHELL_SECRET[:-1]])
def test_only_the_shell_with_its_secret_can_move(client, tmp_path, header):
    """#1167 review: a browser tab on a desktop backend could post the move
    itself and skip the shell's hold. Without the shell's per-launch secret,
    neither phase is accepted, and nothing moves."""
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    as_tab = {"X-StemDeck-Shell": header}
    target = str(tmp_path / "elsewhere")
    r = client.post(
        "/api/settings/stems-location", json={"path": target, "phase": "songs"}, headers=as_tab
    )
    assert r.status_code == 403
    f = client.post("/api/settings/stems-location/finish", json={"path": target}, headers=as_tab)
    assert f.status_code == 403
    assert (client.jobs_dir / "aaaaaaaaaaaa").is_dir(), "nothing moved"


def test_a_backend_given_no_secret_refuses_every_move(client, tmp_path, monkeypatch):
    monkeypatch.setattr("app.main._SHELL_SECRET", "")
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    r = _move(client, str(tmp_path / "elsewhere"))
    assert r.status_code == 403


def test_a_move_without_the_songs_phase_is_refused(client, tmp_path):
    """There is no one-request move: it would move the store with no hold."""
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    r = client.post("/api/settings/stems-location", json={"path": str(tmp_path / "x")})
    assert r.status_code == 422
    assert (client.jobs_dir / "aaaaaaaaaaaa").is_dir()


def test_a_null_byte_in_the_path_is_a_422(client):
    for route, body in [
        ("/api/settings/stems-location", {"path": "D:\\a\x00b", "phase": "songs"}),
        ("/api/settings/stems-location/finish", {"path": "D:\\a\x00b"}),
    ]:
        assert client.post(route, json=body).status_code == 422, route


def test_reports_the_current_location_and_size(client, tmp_path):
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa", size=200)
    body = client.get("/api/settings/stems-location").json()
    assert body["path"] == str(client.jobs_dir)
    assert body["bytes"] == 200
    assert body["is_default"] is True
    assert body["busy"] is False
    assert body["editable"] is True


def test_moving_writes_the_setting_and_asks_for_a_restart(client, tmp_path):
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    target = tmp_path / "elsewhere"

    body = _move(client, str(target)).json()

    assert body["path"] == str(target.resolve())
    assert body["moved_entries"] == 1
    assert body["restart_required"] is True
    assert body["persisted"] is True
    assert (target / "aaaaaaaaaaaa").is_dir()

    import app.core.settings as settings_mod

    assert settings_mod.get_jobs_dir() == str(target.resolve())


def test_persist_failure_is_reported_not_swallowed(client, tmp_path, monkeypatch):
    """#403: a settings.json write failure used to be silently swallowed, so
    the endpoint reported success even though a restart would revert to the
    old (now-empty) folder. The physical move still succeeds either way --
    only the persisted flag (and the message the UI shows) should change."""
    import app.core.settings as settings_mod

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    target = tmp_path / "elsewhere"
    monkeypatch.setattr(settings_mod, "_save", lambda: False)

    body = _move(client, str(target)).json()

    assert body["moved_entries"] == 1
    assert (target / "aaaaaaaaaaaa").is_dir(), "the move itself must still happen"
    assert body["persisted"] is False

    # A restart re-reads settings.json from disk; the mocked failure means
    # the write never actually landed, so the stored choice is gone too.
    settings_mod._state = None
    assert settings_mod.get_jobs_dir() is None


def test_refuses_while_a_job_is_running(client, tmp_path):
    """Moving files out from under a separation would corrupt it."""
    job = Job(id="aaaaaaaaaaaa")
    job.status = "separating"
    _jobs[job.id] = job
    _job_dir(client.jobs_dir, "bbbbbbbbbbbb")

    r = _move(client, str(tmp_path / "elsewhere"))

    assert r.status_code == 409
    assert (client.jobs_dir / "bbbbbbbbbbbb").is_dir(), "nothing may move while busy"


def test_refuses_while_a_job_is_merely_queued(client, tmp_path):
    job = Job(id="aaaaaaaaaaaa")
    job.status = "queued"
    _jobs[job.id] = job
    r = _move(client, str(tmp_path / "elsewhere"))
    assert r.status_code == 409


def test_a_rejected_target_leaves_the_setting_alone(client, tmp_path):
    """The preference is only written after the move succeeds, so a failure
    leaves the app reading the folder the files are actually in."""
    import app.core.settings as settings_mod

    occupied = tmp_path / "someone-elses"
    occupied.mkdir()
    (occupied / "holiday.jpg").write_bytes(b"\xff\xd8")

    r = _move(client, str(occupied))

    assert r.status_code == 422
    assert settings_mod.get_jobs_dir() is None


def test_missing_path_is_a_422(client):
    assert client.post("/api/settings/stems-location", json={}).status_code == 422


# ── desktop only ─────────────────────────────────────────────────────────────


@pytest.fixture
def server_client(tmp_path, monkeypatch):
    """The same app without the desktop shell: a self-hosted server, Docker or
    Unraid deployment."""
    monkeypatch.delenv("STEMDECK_DESKTOP", raising=False)
    jobs = tmp_path / "current"
    jobs.mkdir()
    import app.main as main_mod

    monkeypatch.setattr(main_mod, "JOBS_DIR", jobs)

    with TestClient(main_mod.app) as c:
        c.jobs_dir = jobs
        yield c


def test_not_offered_outside_the_desktop_app(server_client):
    """Docker and Unraid mount their storage; the location is the operator's
    decision, and it is still the mount on the next start.

    The read still answers -- that flag is how the UI knows to hide the control.
    Refusing it would log a failed request every time Settings is opened."""
    body = server_client.get("/api/settings/stems-location").json()
    assert body["editable"] is False


def test_cannot_be_moved_outside_the_desktop_app(server_client, tmp_path):
    _job_dir(server_client.jobs_dir, "aaaaaaaaaaaa")
    r = server_client.post(
        "/api/settings/stems-location", json={"path": str(tmp_path / "new"), "phase": "songs"}
    )
    assert r.status_code == 403
    assert (server_client.jobs_dir / "aaaaaaaaaaaa").is_dir(), "nothing may move"


# ── where JOBS_DIR comes from ────────────────────────────────────────────────
#
# Resolved at import time across the app, so these run in a subprocess. Worth
# the awkwardness: get this wrong and every existing desktop user opens the app
# to an empty library after an update, with their stems still on disk.


def _resolve_jobs_dir(tmp_path: Path, env_extra: dict, settings: dict | None) -> str:
    import json
    import os
    import subprocess
    import sys

    data = tmp_path / "data"
    data.mkdir(exist_ok=True)
    settings_file = data / "settings.json"
    if settings is None:
        settings_file.unlink(missing_ok=True)
    else:
        settings_file.write_text(json.dumps(settings), encoding="utf-8")

    env = {**os.environ, "STEMDECK_DATA_DIR": str(data)}
    env.pop("STEMDECK_JOBS_DIR", None)
    env.pop("STEMDECK_DEFAULT_JOBS_DIR", None)
    env.update(env_extra)
    out = subprocess.run(
        [sys.executable, "-c", "from app.core.config import JOBS_DIR; print(JOBS_DIR)"],
        env=env,
        capture_output=True,
        text=True,
        cwd=str(Path(__file__).resolve().parent.parent),
        check=True,
    )
    return out.stdout.strip()


def test_the_desktop_default_is_used_until_the_user_chooses(tmp_path):
    """The upgrade path. The launcher passes its Documents folder as a DEFAULT,
    and with no stored choice that is exactly where the library must stay."""
    default = tmp_path / "documents-jobs"
    got = _resolve_jobs_dir(tmp_path, {"STEMDECK_DEFAULT_JOBS_DIR": str(default)}, None)
    assert got == str(default)


def test_a_stored_choice_beats_the_desktop_default(tmp_path):
    chosen = tmp_path / "chosen"
    chosen.mkdir()  # it exists in reality: the move creates it before the setting is written
    got = _resolve_jobs_dir(
        tmp_path,
        {"STEMDECK_DEFAULT_JOBS_DIR": str(tmp_path / "documents-jobs")},
        {"jobs_dir": str(chosen)},
    )
    assert got == str(chosen)


def test_an_explicit_pin_beats_everything(tmp_path):
    """Docker and Unraid mount their storage. A stray setting in the image must
    not send the library somewhere the container no longer looks."""
    mount = tmp_path / "mount"
    got = _resolve_jobs_dir(
        tmp_path,
        {
            "STEMDECK_JOBS_DIR": str(mount),
            "STEMDECK_DEFAULT_JOBS_DIR": str(tmp_path / "documents-jobs"),
        },
        {"jobs_dir": str(tmp_path / "chosen")},
    )
    assert got == str(mount)


def test_a_corrupt_setting_falls_back_rather_than_moving_the_library(tmp_path):
    """A library that quietly relocates because a JSON file got mangled is far
    worse than one that ignores the preference."""
    default = tmp_path / "documents-jobs"
    (tmp_path / "data").mkdir(exist_ok=True)
    (tmp_path / "data" / "settings.json").write_text("{not json", encoding="utf-8")

    import os
    import subprocess
    import sys

    env = {**os.environ, "STEMDECK_DATA_DIR": str(tmp_path / "data")}
    env.pop("STEMDECK_JOBS_DIR", None)
    env["STEMDECK_DEFAULT_JOBS_DIR"] = str(default)
    out = subprocess.run(
        [sys.executable, "-c", "from app.core.config import JOBS_DIR; print(JOBS_DIR)"],
        env=env,
        capture_output=True,
        text=True,
        cwd=str(Path(__file__).resolve().parent.parent),
        check=True,
    )
    assert out.stdout.strip() == str(default)


def test_a_configured_folder_that_is_gone_falls_back(tmp_path):
    """An external disk that is not mounted. Creating the folder instead would
    put a phantom directory at the mount point on the boot disk, and the user's
    library would look empty with no hint why."""
    default = tmp_path / "documents-jobs"
    got = _resolve_jobs_dir(
        tmp_path,
        {"STEMDECK_DEFAULT_JOBS_DIR": str(default)},
        {"jobs_dir": str(tmp_path / "unplugged-drive" / "StemDeck")},
    )
    assert got == str(default)
    assert not (tmp_path / "unplugged-drive").exists(), "must not create the missing path"


# ── the window between the move and the restart ──────────────────────────────


def test_importing_is_refused_until_the_restart(client, tmp_path):
    """JOBS_DIR is bound at import time, so this process still writes to the old
    folder after a move. A track accepted here would be orphaned by the restart:
    on disk, in a directory nothing looks at any more."""
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    _move(client, str(tmp_path / "elsewhere"))

    r = client.post("/api/jobs", json={"url": "https://youtu.be/dQw4w9WgXcQ"})

    assert r.status_code == 409
    assert "Restart" in r.json()["detail"]
    assert not list(client.jobs_dir.glob("*/")), "nothing new may appear in the old folder"


def test_a_playlist_import_is_refused_too(client, tmp_path):
    _move(client, str(tmp_path / "elsewhere"))
    r = client.post("/api/playlist", json={"url": "https://www.youtube.com/playlist?list=PLabc"})
    assert r.status_code == 409


@pytest.fixture
def moved(client, tmp_path, monkeypatch):
    """A finished song, moved to a new folder, before the restart. The jobs API
    writes through its own JOBS_DIR binding, pointed here at the old folder the
    way this process still sees it."""
    import app.api.jobs as jobs_api

    monkeypatch.setattr(jobs_api, "JOBS_DIR", client.jobs_dir)
    from app.core.registry import persist

    _jobs["aaaaaaaaaaaa"] = Job(id="aaaaaaaaaaaa", status="done")
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    persist(client.jobs_dir)
    target = tmp_path / "elsewhere"
    r = _move(client, str(target))
    assert r.status_code == 200, r.text
    return target


def test_a_favourite_after_a_move_is_refused_and_nothing_lands_in_the_old_folder(client, moved):
    """Before the restart this process still writes to the folder the library
    left. A favourite saved there is gone on the next start, when the moved
    registry wins."""
    new_registry = (moved / "registry.json").read_bytes()

    r = client.put("/api/jobs/aaaaaaaaaaaa/favorite", json={"favorite": True})

    assert r.status_code == 409
    assert r.json() == {
        "detail": "Restart StemDeck to finish moving your stems folder. "
        "Until then, changes are not saved.",
        "code": "restart_required",
    }
    assert list(client.jobs_dir.iterdir()) == [], "nothing may be written to the old folder"
    assert (moved / "registry.json").read_bytes() == new_registry


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("POST", "/api/jobs/aaaaaaaaaaaa/trash", None),
        ("POST", "/api/jobs/aaaaaaaaaaaa/restore", None),
        ("PATCH", "/api/jobs/aaaaaaaaaaaa/sections", {"sections": []}),
        ("DELETE", "/api/jobs/aaaaaaaaaaaa/beats", None),
        ("DELETE", "/api/jobs/aaaaaaaaaaaa", None),
        ("POST", "/api/jobs/aaaaaaaaaaaa/resplit", {}),
        ("POST", "/api/queue/start", None),
        ("POST", "/api/queue/reorder", {"job_id": "aaaaaaaaaaaa"}),
        ("POST", "/api/reset", None),
        ("POST", "/api/jobs", {"url": "https://youtu.be/dQw4w9WgXcQ"}),
        ("POST", "/api/playlist", {"url": "https://www.youtube.com/playlist?list=PLabc"}),
    ],
)
def test_every_write_to_the_library_is_refused_until_the_restart(client, moved, method, path, body):
    r = client.request(method, path, json=body)

    assert r.status_code == 409, r.text
    assert r.json()["code"] == "restart_required"
    assert list(client.jobs_dir.iterdir()) == []
    assert _jobs["aaaaaaaaaaaa"].trashed_at is None


def test_no_write_route_is_left_out_of_the_refusal(client, moved):
    """Walks the app, so a write endpoint added later is refused too unless it
    is deliberately allowed."""
    import re

    import app.main as main_mod

    for route in main_mod.app.routes:
        path = getattr(route, "path", "")
        unsafe = (getattr(route, "methods", None) or set()) & {"POST", "PUT", "PATCH", "DELETE"}
        if not path.startswith("/api/") or path in main_mod._WRITES_ALLOWED_DURING_MOVE:
            continue
        concrete = re.sub(r"\{[^}]+\}", "aaaaaaaaaaaa", path)
        for method in unsafe:
            r = client.request(method, concrete, json={})
            assert r.status_code == 409, f"{method} {path}: {r.status_code}"


@pytest.mark.parametrize(
    ("method", "path", "body", "status"),
    [
        ("GET", "/api/jobs", None, 200),
        ("GET", "/api/jobs/aaaaaaaaaaaa", None, 200),
        ("GET", "/api/health", None, 200),
        ("GET", "/api/settings/stems-location", None, 200),
        ("POST", "/api/settings", {}, 200),
        # Bodies the endpoints refuse before any lookup leaves the machine:
        # reaching the endpoint at all is what is under test.
        ("POST", "/api/search", {}, 422),
        ("POST", "/api/playlist/preview", {}, 422),
    ],
)
def test_reads_and_settings_keep_working_until_the_restart(
    client, moved, online_sources_on, method, path, body, status
):
    r = client.request(method, path, json=body)
    assert r.status_code == status, r.text


def test_a_second_move_before_the_restart_is_refused_and_keeps_the_door_shut(
    client, moved, tmp_path
):
    """A second move would move nothing out of the emptied folder and point the
    setting somewhere empty, and a refused one used to reopen the door, so the
    next favourite landed in the old folder again."""
    import app.core.settings as settings_mod
    from app.core import stems_location

    for path in (client.jobs_dir, tmp_path / "another"):
        r = _move(client, str(path))
        assert r.status_code == 409
        assert r.json()["code"] == "restart_required"

    assert stems_location.is_relocating() is True
    assert settings_mod.get_jobs_dir() == str(moved.resolve())
    assert client.put("/api/jobs/aaaaaaaaaaaa/favorite", json={"favorite": True}).status_code == 409
    assert list(client.jobs_dir.iterdir()) == []


def test_nothing_is_refused_when_no_move_is_pending(client, monkeypatch):
    import app.api.jobs as jobs_api

    monkeypatch.setattr(jobs_api, "JOBS_DIR", client.jobs_dir)
    _jobs["aaaaaaaaaaaa"] = Job(id="aaaaaaaaaaaa", status="done")

    r = client.put("/api/jobs/aaaaaaaaaaaa/favorite", json={"favorite": True})

    assert r.status_code == 200
    assert _jobs["aaaaaaaaaaaa"].favorite is True


def test_writes_work_again_after_the_restart(client, moved, monkeypatch):
    """The flag lives in this process only: the restarted backend starts with
    it down and JOBS_DIR bound to the new folder."""
    import app.api.jobs as jobs_api
    from app.core import stems_location

    monkeypatch.setattr(stems_location, "_relocating", False)
    monkeypatch.setattr(jobs_api, "JOBS_DIR", moved)

    r = client.put("/api/jobs/aaaaaaaaaaaa/favorite", json={"favorite": True})

    assert r.status_code == 200
    saved = json.loads((moved / "registry.json").read_text(encoding="utf-8"))
    assert saved["jobs"][0]["favorite"] is True


def test_a_failed_move_leaves_the_app_usable(client, online_sources_on, tmp_path):
    """Nothing moved, so this process is still right about where the library is
    and there is no reason to make the user restart."""
    from app.core import stems_location

    occupied = tmp_path / "someone-elses"
    occupied.mkdir()
    (occupied / "holiday.jpg").write_bytes(b"\xff\xd8")

    _move(client, str(occupied))

    assert stems_location.is_relocating() is False
    assert client.post("/api/jobs", json={"url": "https://youtu.be/dQw4w9WgXcQ"}).status_code == 200


def test_the_panel_shows_the_new_folder_before_the_restart(client, tmp_path):
    """After a move the stored choice and this process disagree until the
    restart. Reporting JOBS_DIR would show the folder the user just moved away
    from, which reads as the move having failed."""
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa", size=500)
    target = tmp_path / "elsewhere"
    _move(client, str(target))

    body = client.get("/api/settings/stems-location").json()

    assert body["path"] == str(target.resolve())
    assert body["restart_required"] is True
    assert body["bytes"] == 500, "size should come from where the files now are"
    assert body["is_default"] is False


def test_no_restart_is_advertised_when_nothing_moved(client):
    body = client.get("/api/settings/stems-location").json()
    assert body["restart_required"] is False


def test_a_refused_move_reopens_the_door(client, tmp_path):
    """A busy queue stops the move, and the app has to stay usable afterwards --
    the guard is closed before the busy check, so it must be reopened."""
    from app.core import stems_location

    job = Job(id="aaaaaaaaaaaa")
    job.status = "separating"
    _jobs[job.id] = job

    r = _move(client, str(tmp_path / "elsewhere"))

    assert r.status_code == 409
    assert stems_location.is_relocating() is False, "imports would be blocked forever"


# ── a move that fails partway, and the targets that must be refused ──────────


def _fail_on(monkeypatch, entry_name: str) -> dict[str, bool]:
    """One entry cannot be moved, the way a full disk or a file held open by
    another program stops it, while the returned switch's "fail" is on: its
    rename is refused, and so is every file the copy that follows reads."""
    import os
    import shutil

    real_rename, real_copy = os.rename, shutil.copyfile
    switch = {"fail": True}

    def stopped(src) -> bool:
        return switch["fail"] and entry_name in Path(src).parts

    def rename(src, dst):
        if stopped(src):
            raise OSError(18, "Invalid cross-device link")
        return real_rename(src, dst)

    def copyfile(src, dst, **kw):
        if stopped(src):
            raise OSError(28, "No space left on device")
        return real_copy(src, dst, **kw)

    monkeypatch.setattr(os, "rename", rename)
    monkeypatch.setattr(shutil, "copyfile", copyfile)
    return switch


@pytest.fixture
def other_drive(monkeypatch):
    """Every rename refused the way one across drives is, so the move copies."""
    import os

    def rename(src, dst):
        raise OSError(18, "Invalid cross-device link")

    monkeypatch.setattr(os, "rename", rename)


def _snapshot(root: Path) -> dict[str, bytes]:
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def _library(root: Path) -> dict[str, bytes]:
    """Two songs and the registry, as the move finds them."""
    _job_dir(root, "aaaaaaaaaaaa", size=64)
    _job_dir(root, "bbbbbbbbbbbb", size=64)
    (root / "bbbbbbbbbbbb" / "stems" / "drums.wav").write_bytes(b"D" * 64)
    _write_registry(root, Job(id="aaaaaaaaaaaa", status="done", favorite=True))
    return _snapshot(root)


def _copy_failing_at(monkeypatch, n: int, failure: BaseException) -> dict[str, bool]:
    """The n-th file copied stops half written, with `failure`, while the
    returned switch's "fail" is on."""
    import shutil

    real = shutil.copyfile
    count = {"n": 0}
    switch = {"fail": True}

    def copyfile(src, dst, **kw):
        count["n"] += 1
        if switch["fail"] and count["n"] == n:
            Path(dst).write_bytes(Path(src).read_bytes()[:3])
            raise failure
        return real(src, dst, **kw)

    monkeypatch.setattr(shutil, "copyfile", copyfile)
    return switch


class _Killed(BaseException):
    """The process dying: no except clause sees it, so nothing tidies up."""


@pytest.mark.parametrize("left", [b"RR", b"\0" * 32], ids=["cut short", "full size, lost data"])
def test_a_partial_copy_from_an_earlier_attempt_is_replaced(tmp_path, left):
    """A move across drives that died mid-copy left a song cut short under its
    final name. The retry used to take it as finished and report the move
    done, with the truncated song as the only one the app would read. A copy
    an older version wrote without fsync can also have its full size and
    zeros after a power cut."""
    from app.core import stems_location

    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa", size=32)
    target = tmp_path / "new"
    partial = target / "aaaaaaaaaaaa" / "stems"
    partial.mkdir(parents=True)
    (partial / "vocals.wav").write_bytes(left)

    move_library(current, target)
    stems_location.remove_originals(current, target)

    assert (target / "aaaaaaaaaaaa" / "stems" / "vocals.wav").read_bytes() == b"R" * 32


def test_a_move_killed_mid_copy_leaves_the_old_library_whole_and_can_be_finished(
    tmp_path, monkeypatch, other_drive
):
    from app.core import stems_location

    current = tmp_path / "old"
    before = _library(current)
    target = tmp_path / "new"
    power = _copy_failing_at(monkeypatch, 3, _Killed())

    with pytest.raises(_Killed):
        move_library(current, target)

    assert _snapshot(current) == before, "nothing is taken from the old library mid-move"
    assert not (target / "bbbbbbbbbbbb").exists(), "no song cut short under its real name"
    power["fail"] = False

    move_library(current, target)

    assert _snapshot(target) == before
    assert _snapshot(current) == before, "the originals wait until the setting is saved"
    stems_location.remove_originals(current, target)
    assert list(current.iterdir()) == []


def test_a_copy_that_does_not_match_its_original_is_not_used(tmp_path, monkeypatch, other_drive):
    """A network share that reports success for a short write."""
    import shutil

    current = tmp_path / "old"
    before = _library(current)
    target = tmp_path / "new"
    real = shutil.copyfile

    def short(src, dst, **kw):
        real(src, dst, **kw)
        if Path(src).name == "drums.wav":
            Path(dst).write_bytes(b"D" * 10)

    monkeypatch.setattr(shutil, "copyfile", short)

    with pytest.raises(StemsLocationError, match="Could not move bbbbbbbbbbbb"):
        move_library(current, target)

    assert _snapshot(current) == before
    assert not (target / "bbbbbbbbbbbb").exists()


def test_a_registry_copy_with_the_right_size_and_wrong_bytes_is_not_used(
    tmp_path, monkeypatch, other_drive
):
    import shutil

    current = tmp_path / "old"
    before = _library(current)
    target = tmp_path / "new"
    real = shutil.copyfile

    def flipped(src, dst, **kw):
        real(src, dst, **kw)
        if Path(src).name == "registry.json":
            data = Path(dst).read_bytes()
            Path(dst).write_bytes(data[:-2] + b"!!")

    monkeypatch.setattr(shutil, "copyfile", flipped)

    with pytest.raises(StemsLocationError, match="Could not move registry.json"):
        move_library(current, target)

    assert _snapshot(current) == before
    assert not (target / "registry.json").exists()


@pytest.mark.parametrize(
    ("failure", "reason"),
    [
        (OSError(28, "No space left on device"), "No space left on device"),
        (PermissionError(13, "Permission denied"), "Permission denied"),
        # Its text carries the full path; strerror is None.
        (shutil.SpecialFileError("`/Users/me/jobs/x` is a named pipe"), "it could not be copied"),
    ],
)
def test_a_copy_that_fails_keeps_the_old_library_and_the_setting(
    client, tmp_path, monkeypatch, other_drive, failure, reason
):
    import app.core.settings as settings_mod
    from app.core import stems_location

    before = _library(client.jobs_dir)
    target = tmp_path / "elsewhere"
    _copy_failing_at(monkeypatch, 3, failure)

    r = _move(client, str(target))

    assert r.status_code == 500
    detail = r.json()["detail"]
    assert detail.startswith(f"Could not move bbbbbbbbbbbb: {reason}.")
    assert str(tmp_path) not in detail, "no paths in errors"
    assert _snapshot(client.jobs_dir) == before
    # Nothing left the old folder (a move across drives copies): the move is
    # over, and the copies the old folder holds whole are taken back (#1167).
    assert sorted(p.name for p in target.iterdir()) == [], "no copy left behind"
    assert settings_mod.get_jobs_dir() is None
    assert stems_location.is_relocating() is False


def test_the_originals_are_removed_only_once_the_new_location_is_saved(
    client, tmp_path, monkeypatch, other_drive
):
    import app.core.settings as settings_mod

    before = _library(client.jobs_dir)
    target = tmp_path / "elsewhere"
    monkeypatch.setattr(settings_mod, "_save", lambda: False)

    body = _move(client, str(target)).json()

    assert body["persisted"] is False
    assert _snapshot(client.jobs_dir) == before, "a restart reads this folder, so it stays whole"
    assert _snapshot(target) == before


def test_a_move_across_drives_drains_the_old_folder(client, tmp_path, other_drive):
    before = _library(client.jobs_dir)
    target = tmp_path / "elsewhere"

    r = _move(client, str(target))

    assert r.status_code == 200, r.text
    assert r.json()["moved_entries"] == 3
    assert _snapshot(target) == before
    assert list(client.jobs_dir.iterdir()) == []


@pytest.mark.parametrize("kind", ["junction", "symlink"])
def test_a_link_inside_the_library_is_never_followed_out_of_it(
    tmp_path, monkeypatch, other_drive, kind
):
    import os
    import subprocess

    from app.core import stems_location

    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("not the library's", encoding="utf-8")
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    link = current / "aaaaaaaaaaaa" / "elsewhere"
    if kind == "junction":
        if os.name != "nt":
            pytest.skip("junctions are a Windows thing")
        subprocess.run(
            ["cmd", "/c", "mklink", "/J", str(link), str(outside)], check=True, capture_output=True
        )
    else:
        try:
            link.symlink_to(outside, target_is_directory=True)
        except OSError:
            pytest.skip("symlinks are not available here")
    target = tmp_path / "new"

    with pytest.raises(StemsLocationError, match="Could not move aaaaaaaaaaaa: a link"):
        move_library(current, target)

    assert list(target.iterdir()) == [], "nothing from outside is copied in"
    assert (outside / "secret.txt").read_text(encoding="utf-8") == "not the library's"
    assert stems_location._is_link(link), "the link itself stays where it was"
    assert (current / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()


@pytest.fixture
def stat_without_the_junction_tag(monkeypatch):
    """The stat module as Linux and macOS have it: no IO_REPARSE_TAG_* names."""
    import stat

    monkeypatch.delattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", raising=False)


def test_a_move_across_drives_works_where_stat_names_no_junction_tag(
    tmp_path, other_drive, stat_without_the_junction_tag
):
    from app.core import stems_location

    current = tmp_path / "old"
    before = _library(current)
    target = tmp_path / "new"

    move_library(current, target)
    stems_location.remove_originals(current, target)

    assert _snapshot(target) == before
    assert list(current.iterdir()) == []


def test_a_symlink_is_refused_where_stat_names_no_junction_tag(
    tmp_path, other_drive, stat_without_the_junction_tag
):
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    outside = tmp_path / "outside"
    outside.mkdir()
    try:
        (current / "aaaaaaaaaaaa" / "elsewhere").symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks are not available here")

    with pytest.raises(StemsLocationError, match="Could not move aaaaaaaaaaaa: a link"):
        move_library(current, tmp_path / "new")


def test_an_unfinished_copy_of_any_entry_is_cleared_by_the_retry(tmp_path):
    """A crash mid-copy leaves `.<entry>.moving` in the target. It must not make
    the retry refuse the folder as someone else's, whatever the entry is."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "registry.json.0f1e2d.tmp").write_text("{}", encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()
    (target / ".registry.json.0f1e2d.tmp.moving").write_text("{", encoding="utf-8")

    assert validate_target(target, current) == target.resolve()
    move_library(current, target)

    assert not (target / ".registry.json.0f1e2d.tmp.moving").exists()
    assert (target / "registry.json.0f1e2d.tmp").read_text(encoding="utf-8") == "{}"


def test_a_dot_moving_file_that_is_no_copy_of_ours_is_still_someone_elses(tmp_path):
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    target = tmp_path / "new"
    target.mkdir()
    (target / ".my-notes.moving").write_text("mine", encoding="utf-8")

    with pytest.raises(StemsLocationError, match="empty folder"):
        validate_target(target, current)


def test_a_half_failed_move_names_the_entry_and_keeps_the_setting(client, tmp_path, monkeypatch):
    """The second of two songs cannot be moved. The first is already in the new
    folder and stays there (no rollback of a multi-gigabyte copy); the setting
    is not written. As the library is now split between the two folders, the
    move stays on with writes refused (#1167 review): nothing lands in a folder
    that is no longer all of the library, and the same folder finishes it."""
    import app.core.settings as settings_mod
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    _job_dir(client.jobs_dir, "bbbbbbbbbbbb")
    target = tmp_path / "elsewhere"
    _fail_on(monkeypatch, "bbbbbbbbbbbb")

    r = _move(client, str(target))

    assert r.status_code == 500
    assert r.json()["code"] == "move_unfinished"
    detail = r.json()["detail"]
    assert "bbbbbbbbbbbb" in detail and "already moved is in the new folder" in detail
    assert str(tmp_path) not in detail, "no paths in errors"
    assert (target / "aaaaaaaaaaaa").is_dir()
    assert (client.jobs_dir / "bbbbbbbbbbbb").is_dir(), "the failed entry is not lost"
    assert settings_mod.get_jobs_dir() is None
    assert stems_location.is_relocating() is True
    assert stems_location.pending_target() == target.resolve()


def test_a_half_failed_move_can_be_finished_by_trying_again(client, tmp_path, monkeypatch):
    """The target now holds one of our songs, which validation accepts as a
    folder StemDeck already uses; the retry moves the rest and writes the
    setting."""
    import app.core.settings as settings_mod

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    _job_dir(client.jobs_dir, "bbbbbbbbbbbb")
    target = tmp_path / "elsewhere"
    disk = _fail_on(monkeypatch, "bbbbbbbbbbbb")
    assert _move(client, str(target)).status_code == 500
    disk["fail"] = False  # the disk has room again

    r = _move(client, str(target))

    assert r.status_code == 200, r.text
    assert r.json()["moved_entries"] == 1
    assert (target / "aaaaaaaaaaaa").is_dir() and (target / "bbbbbbbbbbbb").is_dir()
    assert settings_mod.get_jobs_dir() == str(target.resolve())


def test_an_unexpected_error_while_moving_is_a_500_that_reopens_the_door(
    client, tmp_path, monkeypatch
):
    import app.core.settings as settings_mod
    import app.main as main_mod
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")

    def boom(_current, _target):
        raise RuntimeError("C:\\secret\\path exploded")

    monkeypatch.setattr(main_mod, "move_library", boom)

    r = _move(client, str(tmp_path / "elsewhere"))

    assert r.status_code == 500
    assert r.json()["detail"] == "Could not move the stems folder"
    assert stems_location.is_relocating() is False
    assert settings_mod.get_jobs_dir() is None


def _write_registry(folder: Path, job: Job) -> str:
    import json

    text = json.dumps({"version": 1, "jobs": [job.to_record()]})
    (folder / "registry.json").write_text(text, encoding="utf-8")
    return text


def test_moving_into_another_stemdeck_library_keeps_both_registries_records(tmp_path):
    """move_library skips an entry already at the target, so moving into a
    folder with its own registry.json would leave ours behind and drop our
    favourites, Trash and tags (#798). The move is refused before anything
    moves, and both libraries stay exactly as they were."""
    from app.core import registry as _registry
    from app.core.registry import _jobs as jobs

    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    mine = _write_registry(
        current, Job(id="aaaaaaaaaaaa", status="done", title="Mine", favorite=True)
    )
    target = tmp_path / "other-library"
    _job_dir(target, "cccccccccccc")
    theirs = _write_registry(target, Job(id="cccccccccccc", status="done", title="Theirs"))

    with pytest.raises(StemsLocationError, match="already holds another StemDeck library"):
        validate_target(target, current)

    assert (current / "registry.json").read_text(encoding="utf-8") == mine
    assert (target / "registry.json").read_text(encoding="utf-8") == theirs
    assert (current / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()
    assert (target / "cccccccccccc" / "stems" / "vocals.wav").is_file()
    assert not (target / "aaaaaaaaaaaa").exists()
    jobs.clear()
    _registry.restore(current)
    restored = _registry.get("aaaaaaaaaaaa")
    assert restored is not None
    assert restored.favorite is True, "our favourite must still be where it was"


def test_another_librarys_user_data_store_is_refused_too(tmp_path):
    """user-data.json (#403) holds the desktop shell's records, and the move
    would skip ours the same way."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "other-library"
    _job_dir(target, "cccccccccccc")
    (target / "user-data.json").write_text('{"theirs": 1}', encoding="utf-8")

    with pytest.raises(StemsLocationError, match="already holds another StemDeck library"):
        validate_target(target, current)


def test_a_linked_registry_in_the_target_is_refused(tmp_path):
    """A link could point at our own registry and look identical; it is never
    taken as our own progress."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    (current / "registry.json").write_text('{"jobs": []}', encoding="utf-8")
    target = tmp_path / "new"
    target.mkdir()
    try:
        (target / "registry.json").symlink_to(current / "registry.json")
    except OSError:
        pytest.skip("symlinks are not available here")

    with pytest.raises(StemsLocationError, match="already holds another StemDeck library"):
        validate_target(target, current)


def test_a_library_can_be_pointed_at_from_a_folder_with_no_songs(client, tmp_path):
    """Settings were lost while the library's drive was unplugged, so StemDeck
    started in its default folder and wrote a registry there. Picking the
    library again must point at it, not refuse it as another library, and must
    not carry the stray registry over the real one."""
    import app.core.settings as settings_mod

    stray = _write_registry(client.jobs_dir, Job(id="dddddddddddd", status="done"))
    (client.jobs_dir / "user-data.json").write_text('{"stray": 1}', encoding="utf-8")
    library = tmp_path / "external-drive" / "StemDeck"
    _job_dir(library, "aaaaaaaaaaaa")
    real = _write_registry(library, Job(id="aaaaaaaaaaaa", status="done", favorite=True))
    (library / "user-data.json").write_text('{"real": 1}', encoding="utf-8")

    r = _move(client, str(library))

    assert r.status_code == 200, r.text
    assert r.json()["moved_entries"] == 0
    assert (library / "registry.json").read_text(encoding="utf-8") == real
    assert (library / "user-data.json").read_text(encoding="utf-8") == '{"real": 1}'
    assert (client.jobs_dir / "registry.json").read_text(encoding="utf-8") == stray
    assert settings_mod.get_jobs_dir() == str(library.resolve())


def test_a_folder_with_songs_still_refuses_another_library(tmp_path):
    """Pointing away from a folder that holds songs would leave them behind."""
    current = tmp_path / "default"
    _job_dir(current, "dddddddddddd")
    _write_registry(current, Job(id="dddddddddddd", status="done"))
    library = tmp_path / "library"
    _job_dir(library, "aaaaaaaaaaaa")
    _write_registry(library, Job(id="aaaaaaaaaaaa", status="done"))

    with pytest.raises(StemsLocationError, match="already holds another StemDeck library"):
        validate_target(library, current)


def test_a_registry_copied_but_not_yet_removed_is_our_own_progress(tmp_path):
    """A cross-device move copies, then deletes the source. Interrupted between
    the two, both folders hold the same registry, and the retry must go on."""
    current = tmp_path / "old"
    _job_dir(current, "aaaaaaaaaaaa")
    text = _write_registry(current, Job(id="aaaaaaaaaaaa", status="done"))
    target = tmp_path / "new"
    _job_dir(target, "aaaaaaaaaaaa")
    (target / "registry.json").write_text(text, encoding="utf-8")

    assert validate_target(target, current) == target.resolve()


def test_a_folder_holding_another_library_is_refused_by_the_endpoint(client, tmp_path):
    import app.core.settings as settings_mod
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    mine = _write_registry(client.jobs_dir, Job(id="aaaaaaaaaaaa", status="done"))
    other = tmp_path / "other-library"
    _job_dir(other, "cccccccccccc")
    theirs = _write_registry(other, Job(id="cccccccccccc", status="done"))

    r = _move(client, str(other))

    assert r.status_code == 422
    assert r.json() == {
        "detail": "That folder already holds another StemDeck library. "
        "Pick an empty folder instead."
    }
    assert (client.jobs_dir / "registry.json").read_text(encoding="utf-8") == mine
    assert (other / "registry.json").read_text(encoding="utf-8") == theirs
    assert (client.jobs_dir / "aaaaaaaaaaaa").is_dir()
    assert not (other / "aaaaaaaaaaaa").exists()
    assert settings_mod.get_jobs_dir() is None
    assert stems_location.is_relocating() is False


def test_a_move_that_failed_after_the_registry_can_still_be_finished(client, tmp_path, monkeypatch):
    """The registry moves before user-data.json, so a move that stops on the
    last entry leaves our registry.json in the target. That is this library's
    own progress, not another library, and the retry must finish the move."""
    import app.core.settings as settings_mod

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    mine = _write_registry(client.jobs_dir, Job(id="aaaaaaaaaaaa", status="done"))
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    disk = _fail_on(monkeypatch, "user-data.json")
    assert _move(client, str(target)).status_code == 500
    assert (target / "registry.json").is_file()
    assert not (client.jobs_dir / "registry.json").exists()
    disk["fail"] = False

    r = _move(client, str(target))

    assert r.status_code == 200, r.text
    # The songs phase runs again and finds the song and registry.json there.
    assert r.json()["moved_entries"] == 1, "the store"
    assert (target / "registry.json").read_text(encoding="utf-8") == mine
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'
    assert list(client.jobs_dir.iterdir()) == []
    assert settings_mod.get_jobs_dir() == str(target.resolve())


def test_a_destination_inside_the_library_is_refused_and_nothing_moves(client):
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    inside = client.jobs_dir / "aaaaaaaaaaaa" / "deeper"

    r = _move(client, str(inside))

    assert r.status_code == 422
    assert "outside the current stems folder" in r.json()["detail"]
    assert (client.jobs_dir / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()
    assert not inside.exists()


def test_a_folder_with_our_registry_and_someone_elses_file_is_refused(client, tmp_path):
    """One stranger among our own entries is enough: the folder is not ours."""
    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    mixed = tmp_path / "mixed"
    _job_dir(mixed, "cccccccccccc")
    (mixed / "registry.json").write_text('{"jobs": []}', encoding="utf-8")
    (mixed / "tax-return.pdf").write_bytes(b"%PDF")

    r = _move(client, str(mixed))

    assert r.status_code == 422
    assert (client.jobs_dir / "aaaaaaaaaaaa").is_dir()
    assert not (mixed / "aaaaaaaaaaaa").exists()


@pytest.mark.parametrize("body", [b"not json", b"[]", b'{"path": 5}'])
def test_a_body_without_a_path_string_is_a_422(client, body):
    r = client.post(
        "/api/settings/stems-location",
        content=body,
        headers={"content-type": "application/json"},
    )
    assert r.status_code == 422


def test_a_blank_path_is_refused_with_its_own_message(client):
    r = _move(client, "   ")
    assert r.status_code == 422
    assert r.json()["detail"] == "Pick a folder to store stems in."


def test_a_folder_that_cannot_be_created_is_refused(tmp_path, monkeypatch):
    current = tmp_path / "old"
    current.mkdir()

    def denied(self, *a, **k):
        raise PermissionError(13, "Access is denied")

    monkeypatch.setattr(Path, "mkdir", denied)
    with pytest.raises(StemsLocationError, match="Cannot create that folder: Access is denied"):
        validate_target(tmp_path / "locked" / "stems", current)


def test_a_folder_that_is_not_writable_is_refused(tmp_path, monkeypatch):
    from app.core import stems_location

    current = tmp_path / "old"
    current.mkdir()
    target = tmp_path / "read-only"
    target.mkdir()
    monkeypatch.setattr(stems_location.os, "access", lambda _p, _mode: False)
    with pytest.raises(StemsLocationError, match="not writable"):
        validate_target(target, current)


def test_directory_size_skips_a_file_it_cannot_stat(tmp_path, monkeypatch):
    _job_dir(tmp_path, "aaaaaaaaaaaa", size=100)
    _job_dir(tmp_path, "bbbbbbbbbbbb", size=50)
    real_stat = Path.stat

    def stat(self, *a, **k):
        if self.parent.parent.name == "bbbbbbbbbbbb" and self.name == "vocals.wav":
            raise PermissionError(13, "locked")
        return real_stat(self, *a, **k)

    monkeypatch.setattr(Path, "stat", stat)
    assert directory_size(tmp_path) == 100


# ── a move cut off, and the next start (#1167 review) ───────────────────────


def _simulate_restart() -> None:
    """What a new process knows: nothing in memory, only the disk."""
    from app.core import stems_location

    stems_location._relocating = False
    stems_location._songs_moved = None
    stems_location._pending_target = None
    stems_location._adopt_target_store = False
    stems_location._cleanup_running = None


def _stage() -> str | None:
    from app.core import stems_location

    record = stems_location.read_pending()
    return record[0] if record else None


def test_a_cleanup_cut_off_is_resumed_at_the_next_start(client, tmp_path, monkeypatch, other_drive):
    """#1167 review: the originals of a cross-drive move are removed after
    the answer, and a close, a restart or an update right then left
    gigabytes of them with nothing to say so. The pending record says the
    cleanup is due; the next start removes each original whose copy is whole
    at that moment, read from the disk."""
    import app.main as main_mod
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    _job_dir(client.jobs_dir, "bbbbbbbbbbbb")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    # The process stops before its cleanup runs.
    monkeypatch.setattr(main_mod, "run_cleanup", lambda *a, **k: None)

    r = _move(client, str(target))
    assert r.status_code == 200 and r.json()["persisted"] is True
    assert (client.jobs_dir / "aaaaaaaaaaaa").is_dir(), "the originals are still there"
    assert _stage() == "cleanup"
    # A copy that is no longer whole keeps its original.
    (target / "bbbbbbbbbbbb" / "stems" / "vocals.wav").write_bytes(b"changed")

    _simulate_restart()
    cleanup = stems_location.resume_pending_move(target)
    assert cleanup == (client.jobs_dir.resolve(), target.resolve())
    assert stems_location.cleanup_running() == cleanup, "a new move waits from now"
    stems_location.run_cleanup(*cleanup)

    assert not (client.jobs_dir / "aaaaaaaaaaaa").exists()
    assert not (client.jobs_dir / "user-data.json").exists()
    assert (client.jobs_dir / "bbbbbbbbbbbb").is_dir(), "its copy is not whole"
    assert _stage() is None
    assert stems_location.cleanup_running() is None


def test_a_move_waits_while_a_cleanup_runs_and_a_cleanup_keeps_a_new_moves_record(client, tmp_path):
    """#1167 review: a start-up cleanup in the background and a new move in
    the same folders could lose a song from both; and the cleanup deleted the
    record, a new move's too. The move is refused with its own code while the
    cleanup runs, and the cleanup removes only its own record."""
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    old, new = tmp_path / "a", tmp_path / "b"
    old.mkdir()
    new.mkdir()
    stems_location._cleanup_running = (old.resolve(), new.resolve())
    r = client.post(
        "/api/settings/stems-location", json={"path": str(tmp_path / "x"), "phase": "songs"}
    )
    assert r.status_code == 409
    assert r.json()["code"] == "move_cleanup_running"
    stems_location._cleanup_running = None

    stems_location.record_pending("songs", client.jobs_dir.resolve(), (tmp_path / "x").resolve())
    stems_location.run_cleanup(old.resolve(), new.resolve())
    assert _stage() == "songs", "another move's record is kept"


def test_a_songs_phase_is_never_taken_from_a_record_after_a_restart(
    client, tmp_path, monkeypatch, other_drive
):
    """#1167 review, the scenario: a cross-drive move whose finish failed, then
    the new folder deleted (or another drive in its place) before the next
    start. Trusting the recorded songs phase, the retry made the folder, saved
    it as the location and deleted every original, with no copy anywhere. Now
    the retry runs the songs phase again, which copies what is missing, and
    nothing is removed without a whole copy."""
    import shutil

    import app.core.settings as settings_mod

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    _job_dir(client.jobs_dir, "bbbbbbbbbbbb")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "usb"
    disk = _fail_on(monkeypatch, "user-data.json")
    assert _move(client, str(target)).json()["code"] == "store_not_moved"
    disk["fail"] = False

    _simulate_restart()
    from app.core import stems_location

    stems_location.resume_pending_move(client.jobs_dir)
    shutil.rmtree(target)

    r = _move(client, str(target))
    assert r.status_code == 200, r.text
    assert settings_mod.get_jobs_dir() == str(target.resolve())
    for song in ("aaaaaaaaaaaa", "bbbbbbbbbbbb"):
        assert (target / song / "stems" / "vocals.wav").is_file(), song
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"mine": 1}'


def test_a_failed_finish_is_still_waiting_after_a_restart(client, tmp_path, monkeypatch):
    """#1167 review: a failed finish was known only in memory. After a
    restart the move is back on: writes refused with their own code,
    Settings told, and the same folder finishes it."""
    import app.core.settings as settings_mod
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    (client.jobs_dir / "registry.json").write_text('{"jobs": []}', encoding="utf-8")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    disk = _fail_on(monkeypatch, "user-data.json")
    assert _move(client, str(target)).json()["code"] == "store_not_moved"
    assert _stage() == "songs"

    _simulate_restart()
    assert stems_location.resume_pending_move(client.jobs_dir) is None
    assert stems_location.is_relocating() is True
    assert stems_location.pending_target() == target.resolve()
    refused = client.post("/api/reset")
    assert refused.status_code == 409
    assert refused.json()["code"] == "move_unfinished"
    assert client.get("/api/settings/stems-location").json()["unfinished"] == str(target.resolve())

    disk["fail"] = False
    r = _move(client, str(target))
    assert r.status_code == 200, r.text
    assert r.json()["persisted"] is True
    assert settings_mod.get_jobs_dir() == str(target.resolve())
    assert _stage() is None, "cleaned up and gone"


def test_a_move_with_nothing_out_of_the_old_folder_can_be_cancelled(
    client, tmp_path, monkeypatch, other_drive
):
    """#1167 review: a cut-off move could leave writes refused with no way out
    in the app. When the disk shows nothing has left the old folder (a move
    across drives copies), it can be cancelled: the copies the old folder
    holds whole are removed, a different one is kept, and writes open."""
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    _job_dir(client.jobs_dir, "bbbbbbbbbbbb")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    _fail_on(monkeypatch, "user-data.json")
    assert _move(client, str(target)).json()["code"] == "store_not_moved"
    (target / "bbbbbbbbbbbb" / "stems" / "extra.wav").write_bytes(b"x")

    r = client.post("/api/settings/stems-location/cancel")
    assert r.status_code == 200, r.text
    assert not (target / "aaaaaaaaaaaa").exists(), "a whole copy is removed"
    assert (target / "bbbbbbbbbbbb" / "stems" / "extra.wav").is_file(), "a different one is kept"
    assert (client.jobs_dir / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()
    assert stems_location.is_relocating() is False
    assert _stage() is None


def test_a_move_whose_songs_left_the_old_folder_is_not_cancelled(client, tmp_path, monkeypatch):
    """On the same drive the songs are renamed: the library is split, and
    the cancel says which folder holds what instead."""
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    _fail_on(monkeypatch, "user-data.json")
    assert _move(client, str(target)).json()["code"] == "store_not_moved"

    r = client.post("/api/settings/stems-location/cancel")
    assert r.status_code == 409
    body = r.json()
    assert body["code"] == "move_split"
    assert body["target"] == str(target.resolve())
    assert body["source"] == str(client.jobs_dir)
    assert stems_location.is_relocating() is True
    assert (target / "aaaaaaaaaaaa").is_dir()


def test_the_sweep_waits_while_a_move_is_pending_or_its_cleanup_runs(client, monkeypatch):
    """#1167 review: with auto-delete on, the start-up sweep ran while a
    pending move had the library split between two folders. It waits until
    the move is over and its cleanup has ended."""
    import asyncio
    import contextlib

    import app.main as main_mod
    from app.core import stems_location

    class Stop(BaseException):
        pass

    async def one_pass(_seconds):
        raise Stop

    swept: list[str] = []
    monkeypatch.setattr(main_mod, "get_auto_delete_jobs", lambda: True)
    monkeypatch.setattr(main_mod, "sweep_old_jobs", lambda *a: swept.append("old"))
    monkeypatch.setattr(main_mod, "sweep_failed_jobs", lambda *a: swept.append("failed"))
    monkeypatch.setattr(main_mod.asyncio, "sleep", one_pass)

    def run_once() -> None:
        with contextlib.suppress(Stop):
            asyncio.run(main_mod._sweep_loop())

    stems_location.begin_relocation()
    run_once()
    stems_location.abandon_relocation()
    stems_location._cleanup_running = (Path("a"), Path("b"))
    run_once()
    stems_location._cleanup_running = None
    assert swept == [], "nothing swept while a move or its cleanup is on"
    run_once()
    assert swept == ["old", "failed"]


def test_cancelling_a_move_that_points_at_the_library_there_removes_nothing(client, tmp_path):
    """A move to a folder that already holds this library (the old folder had
    no song when it began) brought nothing: its songs there were never the
    old folder's, so the cancel removes none of them and is not refused as a
    split library."""
    from app.core import stems_location

    target = tmp_path / "usb"
    _job_dir(target, "aaaaaaaaaaaa")
    (target / "user-data.json").write_text('{"theirs": 1}', encoding="utf-8")
    stems_location.begin_relocation()
    stems_location.set_pending_target(target.resolve(), True)
    stems_location.record_pending("songs", client.jobs_dir.resolve(), target.resolve())

    r = client.post("/api/settings/stems-location/cancel")
    assert r.status_code == 200, r.text
    assert (target / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()
    assert (target / "user-data.json").read_text(encoding="utf-8") == '{"theirs": 1}'
    assert stems_location.is_relocating() is False
    assert _stage() is None


def test_a_cancel_and_a_move_never_work_on_the_same_folders_at_once(
    client, tmp_path, monkeypatch, other_drive
):
    """The cancel comes from the page, the move from the shell: while one
    works on a pair of folders, the other is refused, never run beside it."""
    import app.main as main_mod

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    disk = _fail_on(monkeypatch, "user-data.json")
    assert _move(client, str(target)).json()["code"] == "store_not_moved"
    disk["fail"] = False

    main_mod._MOVE_BUSY.add(target.resolve())
    try:
        again = client.post(
            "/api/settings/stems-location", json={"path": str(target), "phase": "songs"}
        )
        assert again.status_code == 409, again.text
        assert client.post("/api/settings/stems-location/cancel").status_code == 409
    finally:
        main_mod._MOVE_BUSY.discard(target.resolve())
    assert (target / "aaaaaaaaaaaa").is_dir(), "nothing done while it was busy"


def test_a_store_step_cut_off_is_taken_back_and_a_stale_copy_set_aside(client, tmp_path):
    """#1167 review: a close between the store reaching the target and the
    record saying so left a stale store a retry adopted. The record is now
    written before the store moves; the next start removes the copies the old
    folder holds whole, and sets aside one that differs (the old folder saved
    on since), never removing it, so no later finish takes it for the
    library."""
    from app.core import stems_location

    target = tmp_path / "elsewhere"
    _job_dir(target, "aaaaaaaaaaaa")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 2}', encoding="utf-8")
    (client.jobs_dir / "user-data.json.bak").write_text('{"mine": 1}', encoding="utf-8")
    (target / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    (target / "user-data.json.bak").write_text('{"mine": 1}', encoding="utf-8")
    stems_location.record_pending("store", client.jobs_dir.resolve(), target.resolve())

    _simulate_restart()
    stems_location.resume_pending_move(client.jobs_dir)
    assert not (target / "user-data.json.bak").exists(), "the same as the old folder's"
    assert not (target / "user-data.json").exists()
    stale = [e.name for e in target.iterdir() if e.name.startswith(".user-data.json")]
    assert stale == [".user-data.json.stale-1"], stale
    assert (target / stale[0]).read_text(encoding="utf-8") == '{"mine": 1}', "kept, not removed"
    assert _stage() == "songs"
    assert validate_target(target, client.jobs_dir, resuming=True) == target.resolve()


def test_a_malformed_or_waiting_record_never_stops_the_start(client, tmp_path):
    """#1167 review: a malformed record raised at import and the backend did
    not start. It is ignored, logged, and left. A cleanup record whose new
    folder is not the one in use (a drive not connected) waits, kept."""
    from app.core import stems_location

    path = stems_location._pending_path()
    path.write_text('{"stage": "songs", "source": 5, "target": []}', encoding="utf-8")
    _simulate_restart()
    assert stems_location.resume_pending_move(client.jobs_dir) is None
    assert stems_location.is_relocating() is False
    assert path.is_file(), "left as it is"

    stems_location.record_pending(
        "cleanup", client.jobs_dir.resolve(), (tmp_path / "gone").resolve()
    )
    _simulate_restart()
    assert stems_location.resume_pending_move(client.jobs_dir) is None
    assert _stage() == "cleanup", "kept for a start that finds the folder"


def test_a_record_for_folders_no_longer_in_use_is_dropped(client, tmp_path):
    from app.core import stems_location

    stems_location.record_pending("songs", tmp_path / "a", tmp_path / "b")
    _simulate_restart()
    assert stems_location.resume_pending_move(client.jobs_dir) is None
    assert stems_location.is_relocating() is False
    assert stems_location.read_pending() is None


# ── the delete rule: nothing goes without a whole copy (#1167 review) ───────


def test_remove_originals_keeps_an_original_whose_copy_is_missing_or_differs(tmp_path, caplog):
    from app.core.stems_location import remove_originals

    current, target = tmp_path / "old", tmp_path / "new"
    _job_dir(current, "aaaaaaaaaaaa")
    _job_dir(current, "bbbbbbbbbbbb")
    _job_dir(current, "cccccccccccc")
    shutil.copytree(current / "aaaaaaaaaaaa", target / "aaaaaaaaaaaa")
    shutil.copytree(current / "bbbbbbbbbbbb", target / "bbbbbbbbbbbb")
    (target / "bbbbbbbbbbbb" / "stems" / "vocals.wav").write_bytes(b"other")

    with caplog.at_level("WARNING"):
        removed = remove_originals(current, target)
    assert removed == ["aaaaaaaaaaaa"]
    assert (current / "bbbbbbbbbbbb").is_dir(), "its copy differs"
    assert (current / "cccccccccccc").is_dir(), "it has no copy"
    assert "does not hold all of it" in caplog.text


def test_a_song_in_the_way_is_removed_only_when_it_is_part_of_the_original(tmp_path, other_drive):
    """A song folder in the target that is no part of the original (a file
    the original does not have) is set aside, never removed; one cut short
    (each file a start of the original's) is replaced."""
    current, target = tmp_path / "old", tmp_path / "new"
    _job_dir(current, "aaaaaaaaaaaa", size=32)
    _job_dir(current, "bbbbbbbbbbbb", size=32)
    (target / "aaaaaaaaaaaa" / "stems").mkdir(parents=True)
    (target / "aaaaaaaaaaaa" / "stems" / "mine.txt").write_text("not the original's")
    (target / "bbbbbbbbbbbb" / "stems").mkdir(parents=True)
    (target / "bbbbbbbbbbbb" / "stems" / "vocals.wav").write_bytes(b"R" * 10)

    move_library(current, target)
    aside = target / ".aaaaaaaaaaaa.stale-1"
    assert (aside / "stems" / "mine.txt").is_file(), "set aside, never removed"
    assert (target / "aaaaaaaaaaaa" / "stems" / "vocals.wav").read_bytes() == b"R" * 32
    assert (target / "bbbbbbbbbbbb" / "stems" / "vocals.wav").read_bytes() == b"R" * 32
    assert not (target / ".bbbbbbbbbbbb.stale-1").exists(), "a part of the original goes"
    assert validate_target(target, current) == target.resolve(), "the stale one is ours"


def test_a_temporary_copy_that_is_not_part_of_its_original_is_kept(tmp_path):
    from app.core.stems_location import _remove_partial

    original = tmp_path / "registry.json"
    original.write_text('{"jobs": [1, 2, 3]}', encoding="utf-8")
    part = tmp_path / ".registry.json.moving"
    part.write_text('{"jobs": [1', encoding="utf-8")
    _remove_partial(part, original)
    assert not part.exists(), "a start of the original goes"
    part.write_text('{"other": true}', encoding="utf-8")
    _remove_partial(part, original)
    assert part.is_file(), "anything else stays"


def test_the_shell_secret_is_taken_out_of_the_environment(tmp_path):
    """#1167 review: read once at import, so the workers and ffmpeg this
    process starts do not inherit it."""
    import os
    import subprocess
    import sys

    env = {
        **os.environ,
        "STEMDECK_SHELL_SECRET": "s3cret",
        "STEMDECK_DATA_DIR": str(tmp_path / "data"),
        "STEMDECK_JOBS_DIR": str(tmp_path / "jobs"),
        "STEMDECK_CACHE_DIR": str(tmp_path / "cache"),
    }
    code = "import os, app.main as m; print(m._SHELL_SECRET, 'STEMDECK_SHELL_SECRET' in os.environ)"
    out = subprocess.run(
        [sys.executable, "-c", code],
        cwd=Path(__file__).resolve().parents[1],
        env=env,
        capture_output=True,
        text=True,
        timeout=300,
    )
    assert out.returncode == 0, out.stderr[-2000:]
    assert out.stdout.strip().splitlines()[-1] == "s3cret False"


# ── one folder by two names (#1167 final review) ────────────────────────────
#
# resolve() merges a symlink and a junction, but not \\localhost\D$\..., a NAS
# share also used through a mapped drive, or a subst drive. Every copy at such
# a target reads as finished (a file holds every byte of itself), so the
# cleanup deleted the library through its other name.


def _alias(link: Path, to: Path) -> None:
    """A second name for the folder `to`: a junction on Windows, a symlink
    elsewhere."""
    import os

    if os.name == "nt":
        import _winapi

        _winapi.CreateJunction(str(to), str(link))
    else:
        link.symlink_to(to, target_is_directory=True)


@pytest.fixture
def unmerged_names(monkeypatch):
    """resolve() as it behaves for the names it cannot merge (a UNC path, a
    mapped or subst drive): the name given, made absolute, links not
    followed."""
    import os

    monkeypatch.setattr(Path, "resolve", lambda self, strict=False: Path(os.path.abspath(self)))


def _small_library(root: Path) -> Path:
    _job_dir(root, "aaaaaaaaaaaa")
    (root / "registry.json").write_text('{"jobs": []}', encoding="utf-8")
    (root / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    return root


def test_the_current_folder_by_another_name_is_refused(tmp_path, unmerged_names):
    from app.core.stems_location import SAME_FOLDER_CODE

    current = _small_library(tmp_path / "lib")
    alias = tmp_path / "other-name"
    _alias(alias, current)
    try:
        with pytest.raises(StemsLocationError) as refused:
            validate_target(alias, current)
        assert refused.value.code == SAME_FOLDER_CODE
        with pytest.raises(StemsLocationError) as inside:
            validate_target(alias / "inner", current)
        assert inside.value.code == SAME_FOLDER_CODE
        assert not (current / "inner").exists(), "nothing made inside the library"
    finally:
        _remove_alias(alias)


def test_a_folder_around_the_current_one_by_another_name_is_refused(tmp_path, unmerged_names):
    from app.core.stems_location import SAME_FOLDER_CODE

    parent = tmp_path / "parent"
    current = _small_library(parent / "lib")
    alias = tmp_path / "parent-by-another-name"
    _alias(alias, parent)
    try:
        with pytest.raises(StemsLocationError) as refused:
            validate_target(alias, current)
        assert refused.value.code == SAME_FOLDER_CODE
    finally:
        _remove_alias(alias)


def _remove_alias(path: Path) -> None:
    """Remove a junction or a symlink to a folder, never what it points at."""
    import os

    if os.name == "nt":
        os.rmdir(path)
    else:
        path.unlink()


def test_a_move_to_the_library_by_another_name_deletes_nothing(client, tmp_path, unmerged_names):
    """The reviewer's sequence, through the endpoints: refused at the songs
    phase with its own code, and the library is whole."""
    _small_library(client.jobs_dir)
    before = _snapshot(client.jobs_dir)
    alias = tmp_path / "other-name"
    _alias(alias, client.jobs_dir)
    try:
        r = _move(client, str(alias))
        assert r.status_code == 422, r.text
        assert r.json()["code"] == "move_same_folder"
    finally:
        _remove_alias(alias)
    assert _snapshot(client.jobs_dir) == before


def test_a_folder_whose_identity_cannot_be_read_is_refused(tmp_path, monkeypatch):
    """A file system that gives no file id (0) cannot tell two names for one
    folder apart: nothing is moved there."""
    import os

    from app.core import stems_location
    from app.core.stems_location import FOLDER_UNKNOWN_CODE

    current = _small_library(tmp_path / "lib")
    target = tmp_path / "nas"
    target.mkdir()
    real_stat = os.stat

    class NoId:
        def __init__(self, st):
            self._st = st

        def __getattr__(self, name):
            return 0 if name == "st_ino" else getattr(self._st, name)

    def stat(path, *a, **k):
        st = real_stat(path, *a, **k)
        return NoId(st) if Path(path) == target else st

    monkeypatch.setattr(stems_location.os, "stat", stat)
    with pytest.raises(StemsLocationError) as refused:
        validate_target(target, current)
    assert refused.value.code == FOLDER_UNKNOWN_CODE


def test_a_file_is_never_deleted_on_its_own_word(tmp_path, caplog):
    """_delete_verified keeps what its keeper is by another name, or by the
    same name: a file holds every byte of itself. Covers the cleanup, the
    cancel and taking the store back."""
    from app.core.stems_location import _delete_verified, _is_part_of

    current = _small_library(tmp_path / "lib")
    alias = tmp_path / "other-name"
    _alias(alias, current)
    try:
        with caplog.at_level("WARNING", logger="stemdeck"):
            assert (
                _delete_verified(current / "aaaaaaaaaaaa", alias / "aaaaaaaaaaaa", "test") is False
            )
            assert (
                _delete_verified(current / "user-data.json", alias / "user-data.json", "test")
                is False
            )
            assert (
                _delete_verified(current / "registry.json", current / "registry.json", "test")
                is False
            )
            # Nor is a song taken for a temporary copy of itself.
            assert _is_part_of(alias / "aaaaaaaaaaaa", current / "aaaaaaaaaaaa") is False
    finally:
        _remove_alias(alias)
    assert (current / "aaaaaaaaaaaa" / "stems" / "vocals.wav").is_file()
    assert (current / "user-data.json").is_file()
    assert (current / "registry.json").is_file()
    assert "is the same file or folder" in caplog.text


def test_a_new_folder_that_cannot_be_read_never_shows_nothing_left(tmp_path, monkeypatch):
    """renamed_out, which the cancel decides on: only a new folder that is
    not there shows that nothing left the old one. One that is there and
    cannot be listed, or not even looked at, raises."""
    import os

    from app.core.stems_location import renamed_out

    current = _small_library(tmp_path / "lib")
    assert renamed_out(current, tmp_path / "missing") == []
    target = tmp_path / "denied"
    _job_dir(target, "bbbbbbbbbbbb")
    real_iterdir, real_lstat = Path.iterdir, os.lstat

    def iterdir(self):
        if self == target:
            raise PermissionError(13, "Access is denied")
        return real_iterdir(self)

    monkeypatch.setattr(Path, "iterdir", iterdir)
    with pytest.raises(OSError):
        renamed_out(current, target)

    def lstat(path, *a, **k):
        if os.fspath(path) == os.fspath(target):
            raise PermissionError(13, "Access is denied")
        return real_lstat(path, *a, **k)

    monkeypatch.setattr(os, "lstat", lstat)
    with pytest.raises(OSError):
        renamed_out(current, target)


def test_a_cancel_is_refused_when_the_new_folder_cannot_be_listed(
    client, tmp_path, monkeypatch, other_drive
):
    """A new folder that is there and cannot be listed does not show that
    nothing left the old folder: the cancel is refused with its own code,
    nothing is removed, and writes stay refused. Only a missing new folder
    counts as nothing left."""
    from app.core import stems_location

    _job_dir(client.jobs_dir, "aaaaaaaaaaaa")
    (client.jobs_dir / "user-data.json").write_text('{"mine": 1}', encoding="utf-8")
    target = tmp_path / "elsewhere"
    _fail_on(monkeypatch, "user-data.json")
    assert _move(client, str(target)).json()["code"] == "store_not_moved"

    # A folder StemDeck may not look at: reading it, or even what it is,
    # is refused (os.path.lexists and Path.is_dir read that as missing).
    import os

    real_iterdir, real_stat, real_lstat = Path.iterdir, os.stat, os.lstat
    denied = str(target.resolve())

    def refuse(path):
        if os.fspath(path) == denied:
            raise PermissionError(13, "Access is denied")

    def iterdir(self):
        refuse(self)
        return real_iterdir(self)

    def stat(path, *a, **k):
        refuse(path)
        return real_stat(path, *a, **k)

    def lstat(path, *a, **k):
        refuse(path)
        return real_lstat(path, *a, **k)

    monkeypatch.setattr(Path, "iterdir", iterdir)
    monkeypatch.setattr(os, "stat", stat)
    monkeypatch.setattr(os, "lstat", lstat)
    r = client.post("/api/settings/stems-location/cancel")
    assert r.status_code == 409, r.text
    assert r.json()["code"] == "move_target_unreadable"
    assert r.json()["target"] == str(target.resolve())
    assert stems_location.is_relocating() is True
    monkeypatch.setattr(Path, "iterdir", real_iterdir)
    monkeypatch.setattr(os, "stat", real_stat)
    monkeypatch.setattr(os, "lstat", real_lstat)
    assert (target / "aaaaaaaaaaaa").is_dir()

    shutil.rmtree(target)
    assert client.post("/api/settings/stems-location/cancel").status_code == 200
    assert stems_location.is_relocating() is False


def _admin_share_name(path: Path) -> Path | None:
    """`path` through the \\\\localhost\\<drive>$ share, which resolve() does
    not merge with the drive letter; None when that share cannot be reached
    here."""
    import os

    drive = path.drive
    if os.name != "nt" or len(drive) != 2 or drive[1] != ":":
        return None
    other = Path(f"\\\\localhost\\{drive[0]}$") / path.relative_to(path.anchor)
    try:
        return other if os.path.samefile(other, path) else None
    except OSError:
        return None


def test_a_move_to_the_library_through_a_unc_share_deletes_nothing(client):
    """The real second name, no stand-in: the library through the machine's
    own administrative share."""
    _small_library(client.jobs_dir)
    alias = _admin_share_name(client.jobs_dir)
    if alias is None:
        pytest.skip("no \\\\localhost\\<drive>$ share here")
    assert alias.resolve() != client.jobs_dir.resolve(), "resolve() does not merge the names"
    before = _snapshot(client.jobs_dir)
    r = _move(client, str(alias))
    assert r.status_code == 422, r.text
    assert r.json()["code"] == "move_same_folder"
    inside = _move(client, str(alias / "inner"))
    assert inside.status_code == 422, inside.text
    assert _snapshot(client.jobs_dir) == before
