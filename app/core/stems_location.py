"""Moving the stems library to a different folder (#354).

Documents is a sensible default -- the library is the user's work, it belongs
somewhere visible that survives a reinstall -- but on macOS and Windows it is
also the folder most people have syncing to iCloud or OneDrive, and a stem
library is tens of gigabytes nobody agreed to spend on cloud storage.

Changing the location is not just a preference write. The registry lives inside
the stems folder, so leaving the existing library behind would make the app come
back empty with the files stranded. The move is the feature; the setting is
bookkeeping.
"""

from __future__ import annotations

import contextlib
import errno
import filecmp
import json
import logging
import os
import re
import shutil
import stat
from dataclasses import dataclass
from pathlib import Path

from app.core.settings import fsync_dir

logger = logging.getLogger("stemdeck.stems_location")


class StemsLocationError(ValueError):
    """Rejected before anything on disk was touched."""


# JOBS_DIR is bound at import time across the app, so a move leaves this process
# still writing to the folder the files just left. An import accepted in that
# window lands in the old folder and disappears from the library on the next
# start -- the stems are on disk, in a directory nothing looks at any more.
#
# Set before the move begins (which also closes the race against an import
# arriving mid-move) and never cleared on success: the restart is what clears
# it, and the restart is the point.
_relocating = False


def is_relocating() -> bool:
    return _relocating


def begin_relocation() -> None:
    global _relocating
    _relocating = True


def abandon_relocation() -> None:
    """The move failed before anything of the library moved (validation, or
    the songs phase), so the library is still where this process thinks it is
    and the app stays usable. Never called once a songs phase has moved the
    songs: the library is then split between the two folders until a finish
    to the same folder completes it (_songs_moved)."""
    global _relocating, _songs_moved, _pending_target
    _relocating = False
    _songs_moved = None
    _pending_target = None
    forget_pending()


# The folder a move has started for, from the songs phase until the finish
# saved the new location: in memory, and on the disk (pending record below),
# so a move cut off by a quit, a crash or a failed finish is still known on
# the next start (#1167 review). While set, the shell's songs request for the
# same folder is let through and resumes it; another folder is refused.
_pending_target: Path | None = None


def pending_target() -> Path | None:
    return _pending_target


def set_pending_target(target: Path) -> None:
    global _pending_target
    _pending_target = target.expanduser().resolve()


# How far the songs phase has got, for the page while a close waits
# (GET /api/settings/stems-location/progress).
_progress = {"done": 0, "total": 0}


def progress() -> dict[str, int]:
    return dict(_progress)


# A move the desktop shell makes in two requests (#1167): the songs first, while
# the shell goes on saving user-data.json in the old folder, then the store
# with the switch of location, while it holds its saves. From the first until a
# finish has saved the new location, this holds what the first one did: a
# finish that failed (the store not moved, the location not saved) leaves it,
# and the move stays on (_relocating), so the same move can be finished.
_songs_moved: MoveResult | None = None


def hold_songs_moved(result: MoveResult) -> None:
    global _songs_moved
    _songs_moved = result


def songs_moved() -> MoveResult | None:
    """The songs phase waiting for its finish, if any."""
    return _songs_moved


def songs_moved_to(target: Path) -> MoveResult | None:
    """The songs phase waiting for its finish, when it moved to `target`."""
    held = _songs_moved
    if held is None or Path(held.target) != target.expanduser().resolve():
        return None
    return held


def songs_move_finished() -> None:
    """The finish saved the new location: nothing is waiting any more. The
    move itself stays on until the restart (_relocating)."""
    global _songs_moved, _pending_target
    _songs_moved = None
    _pending_target = None


@dataclass(frozen=True)
class MoveResult:
    source: str
    target: str
    moved_entries: int
    bytes_moved: int
    # Copied rather than renamed: their originals wait for remove_moved.
    copied: tuple[str, ...] = ()
    # Written into the target by this call (move_store): taken away again
    # when the new location could not be saved (remove_placed).
    placed: tuple[str, ...] = ()


# ── the pending record (#1167 review) ───────────────────────────────────────
#
# What a move has done, beside settings.json in the data folder, written whole
# or not at all at each step, so the next start knows of a move a quit, a crash
# or a failed finish cut off:
#
#   "songs"     the songs phase began; some songs may be in the target
#   "moved"     the songs phase ended (`songs`); the store has not moved
#   "finishing" the store is in the target (`store`); the location is being saved
#   "cleanup"   the location is saved; the originals copied are being removed
#
# The file goes once the cleanup ends. resume_pending_move reads it at start.
PENDING_NAME = "stems-move.json"


def _pending_path() -> Path:
    from app.core import settings

    return settings._SETTINGS_PATH.parent / PENDING_NAME


def _result_dict(result: MoveResult) -> dict[str, object]:
    return {
        "moved_entries": result.moved_entries,
        "bytes_moved": result.bytes_moved,
        "copied": list(result.copied),
        "placed": list(result.placed),
    }


def _result_from(source: str, target: str, data: object) -> MoveResult:
    d = data if isinstance(data, dict) else {}
    names = lambda key: tuple(str(n) for n in d.get(key) or [] if isinstance(n, str))  # noqa: E731
    return MoveResult(
        source,
        target,
        int(d.get("moved_entries") or 0),
        int(d.get("bytes_moved") or 0),
        names("copied"),
        names("placed"),
    )


def record_pending(
    stage: str,
    source: Path,
    target: Path,
    songs: MoveResult | None = None,
    store: MoveResult | None = None,
) -> bool:
    """Write the pending record (temporary file, synced, renamed). False,
    logged, when it could not be written: the move goes on, and a cut-off one
    is then what it was before the record existed."""
    from app.core.settings import _atomic_write_json

    data: dict[str, object] = {"stage": stage, "source": str(source), "target": str(target)}
    if songs is not None:
        data["songs"] = _result_dict(songs)
    if store is not None:
        data["store"] = _result_dict(store)
    written = _atomic_write_json(_pending_path(), data)
    if not written:
        logger.warning("stems move: could not record the move's %s stage", stage)
    return written


def read_pending() -> dict[str, object] | None:
    try:
        data = json.loads(_pending_path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        logger.warning("stems move: the pending record cannot be read", exc_info=True)
        return None
    return data if isinstance(data, dict) else None


def forget_pending() -> None:
    with contextlib.suppress(OSError):
        _pending_path().unlink(missing_ok=True)


def remove_copied_originals(current: Path, target: Path, names: tuple[str, ...]) -> list[str]:
    """Remove the originals of the entries a move copied, each only while its
    copy in `target` still holds every byte of it (_holds_all_of), records
    first (remove_moved). Returns what was removed; the rest is logged and
    left. Used for a cleanup the last process did not finish."""
    removed: list[str] = []
    for name in sorted(names, key=lambda n: n not in _LIBRARY_RECORDS):
        original = current / name
        if not os.path.lexists(original):
            continue
        try:
            whole = _holds_all_of(target / name, original)
        except OSError:
            whole = False
        if not whole:
            logger.warning("stems move: kept the original of %s, its copy is not whole", name)
            continue
        try:
            _remove(original)
        except OSError:
            logger.warning("stems move: could not remove the original of %s", name, exc_info=True)
            continue
        removed.append(name)
    return removed


def finish_cleanup(
    current: Path, target: Path, names: tuple[str, ...], *, verify: bool = True
) -> None:
    """The cleanup after a move whose location is saved: remove the copied
    originals, then the pending record, logging what went. `verify` checks
    each copy byte for byte first (remove_copied_originals), as a start that
    resumes a cleanup does; the move's own cleanup, right after copies it has
    just checked, does not read them all again (remove_moved)."""
    if verify:
        removed = len(remove_copied_originals(current, target, names))
    else:
        remove_moved(current, names)
        removed = sum(1 for name in names if not os.path.lexists(current / name))
    logger.info(
        "stems move: removed %d of %d originals from %s after the move to %s",
        removed,
        len(names),
        current,
        target,
    )
    forget_pending()


def resume_pending_move(jobs_dir: Path) -> tuple[Path, Path, tuple[str, ...]] | None:
    """At start: what the pending record says a move left (#1167 review).

    - Location saved ("cleanup", or "finishing" with JOBS_DIR now the target):
      returns (old folder, new folder, names) for the caller to remove the
      originals in the background (finish_cleanup). Before, a quit right after
      a cross-drive move left gigabytes of originals with nothing to say so.
    - Location not saved, JOBS_DIR still the old folder: the move is back on.
      Writes stay refused (refuse_writes_until_restart, with its own code), the
      songs phase is waiting when it had ended, and the shell's request for
      the same folder resumes it. A store a "finishing" step left in the
      target is taken back first. Before, the next start read an old folder
      the registry had left, the library opened empty, and an import made
      then had the retry refused as another library.
    - Anything else (the record names neither folder in use): dropped, logged.
    """
    data = read_pending()
    if data is None:
        return None
    try:
        source = Path(str(data["source"])).expanduser().resolve()
        target = Path(str(data["target"])).expanduser().resolve()
    except (KeyError, OSError, ValueError):
        logger.warning("stems move: dropped a pending record that names no folders")
        forget_pending()
        return None
    stage = data.get("stage")
    here = jobs_dir.expanduser().resolve()
    songs = _result_from(str(source), str(target), data.get("songs"))
    store = _result_from(str(source), str(target), data.get("store"))
    if here == target and stage in ("cleanup", "finishing"):
        return source, target, songs.copied + store.copied
    if here != source or stage not in ("songs", "moved", "finishing"):
        logger.warning(
            "stems move: dropped a %s record for a move from %s to %s", stage, source, target
        )
        forget_pending()
        return None
    if stage == "finishing":
        remove_placed(target, store.placed)
        record_pending("moved", source, target, songs=songs)
        stage = "moved"
    begin_relocation()
    set_pending_target(target)
    if stage == "moved":
        hold_songs_moved(songs)
    logger.warning("stems move: the move to %s did not finish; it waits to be finished", target)
    return None


def directory_size(path: Path) -> int:
    """Best-effort total size. Used to tell the user what they are about to move,
    so a failure to stat one file must not sink the whole answer."""
    total = 0
    for root, _dirs, files in os.walk(path, onerror=lambda _e: None):
        for name in files:
            try:
                total += (Path(root) / name).stat().st_size
            except OSError:
                continue
    return total


def validate_target(target: Path, current: Path) -> Path:
    """Check a candidate location before anything is moved into it.

    Deliberately strict. This path becomes the root of a directory the app
    creates and deletes inside, and a careless answer here -- the user's home
    directory, or a folder already full of their own files -- turns a settings
    change into data loss.
    """
    if not str(target).strip():
        raise StemsLocationError("Pick a folder to store stems in.")

    target = Path(target).expanduser()
    if not target.is_absolute():
        raise StemsLocationError("The stems folder must be an absolute path.")
    target = target.resolve()
    current = current.expanduser().resolve()

    if target == current:
        raise StemsLocationError("Stems are already stored there.")
    if current in target.parents:
        # Moving a directory inside itself would recurse forever.
        raise StemsLocationError("Pick a folder outside the current stems folder.")

    if target.exists():
        if not target.is_dir():
            raise StemsLocationError("That path is a file, not a folder.")
        # An existing folder is fine only if it is empty or already ours: merging
        # a stem library into someone's Desktop is not a recoverable mistake.
        entries = list(target.iterdir())
        # user-data.json (#403): the library metadata store now lives inside
        # the jobs folder too (see desktop/src-tauri/src/main.rs's
        # documents_store_path), so re-selecting a folder StemDeck already
        # used must recognize it as "ours", same as registry.json.
        ours = {"registry.json", "failed", "user-data.json"}
        # The copies the shell's save keeps (#1023) are ours only beside a
        # library: a folder holding nothing else is not one StemDeck used.
        records_beside = any(e.name in _LIBRARY_RECORDS or _looks_like_job_dir(e) for e in entries)
        if entries and not all(
            e.name in ours
            or (_is_store_copy(e.name) and records_beside)
            or _looks_like_job_dir(e)
            or _left_by_os_or_stemdeck(e.name)
            or _partial_copy(e.name, current)
            for e in entries
        ):
            raise StemsLocationError("Pick an empty folder, or one StemDeck already uses.")
        if _holds_another_library(target, current) and _holds_songs(current):
            raise StemsLocationError(
                "That folder already holds another StemDeck library. Pick an empty folder instead."
            )
    else:
        try:
            target.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise StemsLocationError(f"Cannot create that folder: {e.strerror or e}") from e

    if not os.access(target, os.W_OK):
        raise StemsLocationError("That folder is not writable.")
    return target


# The files that hold a library's records. move_library never writes over a file
# already at the target, so if both folders have one of these, ours would stay
# behind and its favourites, Trash and tags would be lost (#798).
_LIBRARY_RECORDS = ("registry.json", "user-data.json")

# The copies the desktop shell's save keeps beside user-data.json (#1023): the
# previous file (.bak), a save that stopped partway (.tmp), damaged files it
# set aside (.corrupt-<n>, numbered up), and a first-run copy from the older
# location that stopped before its rename (.copying, #1169).
_STORE_COPY_RE = re.compile(r"user-data\.json\.(bak|tmp|copying|corrupt-[0-9]+)\Z")


def _is_store_copy(name: str) -> bool:
    return bool(_STORE_COPY_RE.match(name))


def _store_copies(folder: Path) -> list[str]:
    try:
        return sorted(e.name for e in folder.iterdir() if _is_store_copy(e.name))
    except OSError:
        return []


def _holds_another_library(target: Path, current: Path) -> bool:
    """Whether the target has library records of its own that the move would
    leave ours behind for.

    A half-finished move of this same library is not another library: a renamed
    entry no longer exists in the source, so a records file present in only one
    place is our own progress. Both exist when a move across drives copied it
    and has not removed the original yet, and then the two files are identical.
    The copies the shell's save keeps (#1023) count the same way beside a
    user-data.json in the target: a different one in each folder is another
    library's. With no user-data.json there they are this library's own
    leftovers (#1167 review): a move_store stopped during its renames, or one
    whose rollback could not remove them, leaves copies of the old folder's
    files, which the old folder's later saves make differ. The retry replaces
    them; refusing it would leave the move unfinishable.
    """
    copies = _store_copies(target) if os.path.lexists(target / "user-data.json") else []
    for name in (*_LIBRARY_RECORDS, *copies):
        theirs = target / name
        mine = current / name
        if not os.path.lexists(theirs) or not mine.is_file():
            continue
        # A link in the target could point anywhere; never treat it as ours.
        if theirs.is_symlink() or not theirs.is_file():
            return True
        try:
            if not filecmp.cmp(mine, theirs, shallow=False):
                return True
        except OSError:
            return True
    return False


# What Finder (.DS_Store) and Explorer (desktop.ini, Thumbs.db) write into any
# folder they show, and the registry copies StemDeck sets aside itself. None of
# them makes a folder someone else's.
_OS_FILES = frozenset({".ds_store", "desktop.ini", "thumbs.db"})
_SET_ASIDE = ("registry.json.corrupt-", "registry.json.bad-")


def _left_by_os_or_stemdeck(name: str) -> bool:
    return name.lower() in _OS_FILES or name.startswith(_SET_ASIDE)


def _looks_like_job_dir(entry: Path) -> bool:
    from app.core.config import JOB_ID_RE

    return entry.is_dir() and bool(JOB_ID_RE.match(entry.name))


def _holds_songs(folder: Path) -> bool:
    return folder.is_dir() and any(_looks_like_job_dir(e) for e in folder.iterdir())


def _is_store_file(name: str) -> bool:
    """The desktop shell's store, user-data.json, or one of its copies."""
    return name == "user-data.json" or _is_store_copy(name)


def move_library(current: Path, target: Path) -> MoveResult:
    """Move every stem directory and top-level file (registry.json, failed/)
    from `current` into `target`: all but the desktop shell's store, which
    `move_store` brings as one unit after them (#1167).

    Entry by entry rather than moving the folder itself: the folder may be one
    the user picked in a native dialog and expects to keep.

    On the same drive an entry is renamed, which is atomic. Across drives it is
    copied under a temporary name, checked against the original, put on the
    disk and only then renamed to its real name, so a crash never leaves a song
    cut short under a name a later attempt would take as finished. The
    originals of copied entries stay (`MoveResult.copied`) until the caller has
    saved the new location and calls remove_moved: until then the old folder is
    whole and is still the one a restart reads.

    On a failure partway, whatever has already moved stays moved and the error
    names the entry that stopped it. A retry picks up where this stopped. The
    store is never touched here, so until `move_store` the old folder's
    user-data.json stays whole, the desktop shell goes on saving to it, and a
    restart reads it.
    """
    current = current.expanduser().resolve()
    target = target.expanduser().resolve()
    target.mkdir(parents=True, exist_ok=True)

    moved = 0
    moved_bytes = 0
    copied: list[str] = []

    # No song here and another library there: settings were lost while that
    # library's drive was away, and StemDeck started in its default folder.
    # Point at the library and bring nothing, or this folder's stray registry
    # would be taken for the real one.
    if not _holds_songs(current) and _holds_another_library(target, current):
        return MoveResult(str(current), str(target), 0, 0)
    if not current.exists():
        return MoveResult(str(current), str(target), 0, 0)

    for leftover in target.iterdir():
        if _partial_copy(leftover.name, current):
            _remove(leftover)

    entries = [e for e in sorted(current.iterdir()) if not _is_store_file(e.name)]
    _progress.update(done=0, total=len(entries))
    for entry in entries:
        _progress["done"] += 1
        destination = target / entry.name
        try:
            size = directory_size(entry) if entry.is_dir() else entry.stat().st_size
        except FileNotFoundError:
            # Gone since the listing: nothing left to bring.
            continue
        try:
            if os.path.lexists(destination):
                if _holds_all_of(destination, entry):
                    # An earlier attempt finished this one.
                    copied.append(entry.name)
                    continue
                if _is_link(entry) or not _looks_like_job_dir(entry):
                    # Such as the target's own .DS_Store: never written over.
                    logger.info("stems move: a different %s is at the target", entry.name)
                    continue
                # A song an earlier attempt cut short is copied again.
            elif _renamed(entry, destination):
                moved += 1
                moved_bytes += size
                continue
            _copy_verified(entry, destination)
        except FileNotFoundError:
            if os.path.lexists(entry):
                raise StemsLocationError(
                    f"Could not move {entry.name}: a file in it is missing. "
                    f"Anything already moved is in the new folder."
                ) from None
            # Gone between the size check and the move: nothing left to bring.
            continue
        except OSError as e:
            # strerror only: str(e) of some OSErrors (shutil.SpecialFileError)
            # carries the full path.
            raise StemsLocationError(
                f"Could not move {entry.name}: {e.strerror or 'it could not be copied'}. "
                f"Anything already moved is in the new folder."
            ) from e
        copied.append(entry.name)
        moved += 1
        moved_bytes += size

    return MoveResult(str(current), str(target), moved, moved_bytes, tuple(copied))


def move_store(current: Path, target: Path) -> MoveResult:
    """Bring the desktop shell's store (user-data.json and the copies its save
    keeps, #1023) from `current` into `target` as one unit, after the songs
    (#1167).

    Copied, on the same drive too, never renamed: until the caller has saved
    the new location and calls remove_moved with `copied`, the old folder
    keeps its whole store, the one a restart reads. Each file is copied under
    a temporary name, checked byte for byte, put on the disk and renamed into
    place (`_copy_verified`). When one cannot be, every file this call put at
    the target is taken away again before the error is raised, so the target
    never holds part of the store: the old folder stays the library, and a
    retry is not refused as "another library".

    The target's own copies are replaced only when our user-data.json goes
    there with them, as they belong with the file they were made from. A
    target whose user-data.json differs from ours is another library's (a
    folder with no songs pointing at a library, which validate_target lets
    through), and nothing is brought. Neither is a copy over a different one
    when we have no user-data.json of our own to put beside it.
    """
    current = current.expanduser().resolve()
    target = target.expanduser().resolve()
    nothing = MoveResult(str(current), str(target), 0, 0)
    if not current.is_dir():
        return nothing
    names = sorted(e.name for e in current.iterdir() if _is_store_file(e.name))
    if not names:
        return nothing
    target.mkdir(parents=True, exist_ok=True)
    ours = current / "user-data.json"
    theirs = target / "user-data.json"
    has_ours = ours.is_file() and not _is_link(ours)
    if os.path.lexists(theirs) and not (has_ours and _holds_all_of(theirs, ours)):
        logger.info("stems move: the target has a user-data.json of its own; ours stays")
        return nothing

    # Every file is copied under its temporary name first, and only then are
    # they renamed into place, user-data.json last. A stop during the copies
    # leaves only temporary names, which validate_target accepts and the next
    # move clears; one during the renames (a few milliseconds) leaves copies
    # with no user-data.json of ours among them, which a later save in the
    # old folder can make differ from it.
    staged: list[tuple[Path, Path]] = []
    placed: list[Path] = []
    copied: list[str] = []
    moved_bytes = 0
    name = ""
    try:
        for name in sorted(names, key=lambda n: n == "user-data.json"):
            entry, destination = current / name, target / name
            try:
                size = entry.stat().st_size
            except FileNotFoundError:
                continue
            if os.path.lexists(destination):
                if _holds_all_of(destination, entry):
                    copied.append(name)
                    continue
                if not has_ours or _is_link(destination) or not destination.is_file():
                    logger.info("stems move: a different %s is at the target", name)
                    continue
            staged.append((_copy_staged(entry, destination), destination))
            copied.append(name)
            moved_bytes += size
        for partial, destination in staged:
            name = destination.name
            os.replace(partial, destination)
            placed.append(destination)
        fsync_dir(target)
    except OSError as e:
        for partial, _ in staged:
            with contextlib.suppress(OSError):
                partial.unlink()
        left = remove_placed(target, tuple(d.name for d in placed))
        reason = e.strerror or "it could not be copied"
        if left:
            # Only copies of the old folder's files, user-data.json taken away
            # first; a retry replaces them (_holds_another_library).
            raise StemsLocationError(
                f"Could not move {name}: {reason}. The library list is still in the old "
                f"folder, and some of its copies could not be taken back from the new one: "
                f"{', '.join(left)}."
            ) from e
        raise StemsLocationError(
            f"Could not move {name}: {reason}. The library list is still in the old folder."
        ) from e
    return MoveResult(
        str(current),
        str(target),
        len(placed),
        moved_bytes,
        tuple(copied),
        tuple(d.name for d in placed),
    )


def remove_placed(target: Path, names: tuple[str, ...]) -> list[str]:
    """Take the store files move_store wrote into `target` away again:
    user-data.json first, so what may be left is copies without it, which a
    retry treats as this library's own. Returns the names that could not be
    removed (logged)."""
    left: list[str] = []
    for name in sorted(names, key=lambda n: n != "user-data.json"):
        try:
            (target / name).unlink(missing_ok=True)
        except OSError:
            logger.warning("stems move: could not take %s back from the target", name)
            left.append(name)
    with contextlib.suppress(OSError):
        fsync_dir(target)
    return left


def remove_moved(current: Path, names: tuple[str, ...]) -> None:
    """Delete the originals of the entries move_library copied, once the new
    location is saved. The records go first, so an old folder this stops
    partway through holds no registry that could later read as another
    library. One that cannot be deleted is only a leftover copy: logged."""
    for name in sorted(names, key=lambda n: n not in _LIBRARY_RECORDS):
        try:
            _remove(current / name)
        except OSError:
            logger.warning("stems move: could not remove the original of %s", name, exc_info=True)


def _is_link(path: Path) -> bool:
    """A symlink or a Windows junction. Neither is ever followed: what it points
    at is not the library's. The reparse tag, as shutil.rmtree checks it,
    rather than os.path.isjunction, which Python 3.11 does not have. Only
    Windows has junctions, and only its stat module names their tag."""
    try:
        st = path.lstat()
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return True
    junction = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0xA0000003)
    return os.name == "nt" and getattr(st, "st_reparse_tag", 0) == junction


def _remove(path: Path) -> None:
    if path.is_dir() and not _is_link(path):
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def _renamed(entry: Path, destination: Path) -> bool:
    try:
        os.rename(entry, destination)
    except OSError as e:
        # Another drive, or a rename the OS refused (a file held open on
        # Windows): copied instead.
        logger.debug("stems move: renaming %s refused (errno %s)", entry.name, e.errno)
        return False
    return True


# A copy across drives is written as `.<name>.moving` and renamed to <name> only
# once it is complete.
_PARTIAL = ".moving"

_LINK_REFUSED = "a link to a place outside the library cannot be moved to another drive"


def _partial_copy(name: str, current: Path) -> bool:
    """Whether `name` is an unfinished copy of one of the entries in `current`."""
    if not (name.startswith(".") and name.endswith(_PARTIAL)) or not current.is_dir():
        return False
    return name[1 : -len(_PARTIAL)] in os.listdir(current)


def _files(root: Path) -> dict[str, int]:
    """Every file under `root` by relative path, with its size. Links are not
    looked through."""
    found: dict[str, int] = {}
    pending = [root]
    while pending:
        for child in pending.pop().iterdir():
            if _is_link(child):
                continue
            if child.is_dir():
                pending.append(child)
            else:
                found[child.relative_to(root).as_posix()] = child.stat().st_size
    return found


def _holds_all_of(copy: Path, original: Path) -> bool:
    """Whether `copy` already has every file of `original`, byte for byte. The
    original is deleted on that answer, and a copy an older version left
    without fsync can have the full size and lost data.

    Every file, not equality: a crash while an earlier move deleted its
    originals leaves `original` short of files that `copy` still has."""
    if _is_link(copy) or _is_link(original):
        return False
    if original.is_dir():
        if not copy.is_dir():
            return False
        have = _files(copy)
        return all(
            have.get(rel) == size and filecmp.cmp(original / rel, copy / rel, shallow=False)
            for rel, size in _files(original).items()
        )
    return copy.is_file() and filecmp.cmp(original, copy, shallow=False)


def _copy_file(src: Path, dst: Path) -> None:
    shutil.copyfile(src, dst)
    with open(dst, "rb+") as fh:
        os.fsync(fh.fileno())
    shutil.copystat(src, dst)


def _copy_tree(src: Path, dst: Path) -> None:
    dst.mkdir()
    for child in src.iterdir():
        if _is_link(child):
            raise OSError(errno.ELOOP, _LINK_REFUSED)
        if child.is_dir():
            _copy_tree(child, dst / child.name)
        else:
            _copy_file(child, dst / child.name)
    shutil.copystat(src, dst)
    fsync_dir(dst)


def _copy_verified(entry: Path, destination: Path) -> None:
    """Copy `entry` to `destination` so that a crash at any moment leaves
    either no copy under that name or a complete one on the disk. Sizes are
    checked for a folder, every byte for a file (registry.json,
    user-data.json)."""
    partial = _copy_staged(entry, destination)
    try:
        # A folder in the way (a song cut short) has to go first.
        if destination.is_dir() and not _is_link(destination):
            shutil.rmtree(destination)
        os.replace(partial, destination)
    except OSError:
        with contextlib.suppress(OSError):
            _remove(partial)
        raise
    fsync_dir(destination.parent)


def _copy_staged(entry: Path, destination: Path) -> Path:
    """Copy `entry` beside `destination` under its temporary name
    (`.<name>.moving`), checked against the original and on the disk, and
    return that name. Nothing is at `destination` yet. On a failure the
    temporary copy is removed (a next attempt clears one left by a crash
    too) and the error raised."""
    if _is_link(entry):
        raise OSError(errno.ELOOP, _LINK_REFUSED)
    partial = destination.with_name(f".{destination.name}{_PARTIAL}")
    try:
        if entry.is_dir():
            _copy_tree(entry, partial)
            matches = _files(partial) == _files(entry)
        else:
            _copy_file(entry, partial)
            matches = filecmp.cmp(entry, partial, shallow=False)
        if not matches:
            raise OSError(errno.EIO, "the copy does not match the original")
    except OSError:
        # The error that stopped the copy is the one to report.
        with contextlib.suppress(OSError):
            _remove(partial)
        raise
    return partial
