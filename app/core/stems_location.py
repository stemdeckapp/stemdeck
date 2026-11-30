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
    """Rejected before anything on disk was touched. `code`, when set, is the
    one the page turns into its own translated sentence."""

    def __init__(self, message: str, code: str | None = None) -> None:
        super().__init__(message)
        self.code = code


# The codes of a target refused because it is the current folder, or a folder
# inside or around it, by another name (a UNC path, a mapped or subst drive, a
# junction or a symlink), and of one for which that cannot be told.
SAME_FOLDER_CODE = "move_same_folder"
FOLDER_UNKNOWN_CODE = "move_folder_unknown"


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
    the songs phase of a new move), or was cancelled once the disk showed
    nothing had left the old folder (cancel_move): the library is still where
    this process thinks it is and the app stays usable. Never called once a
    songs phase has moved songs: the library is then split between the two
    folders until a finish to the same folder completes it."""
    global _relocating, _songs_moved, _pending_target, _adopt_target_store
    had_target = _pending_target is not None
    _relocating = False
    _songs_moved = None
    _pending_target = None
    _adopt_target_store = False
    if had_target:
        forget_pending()


# The folder a move has started for, from the songs phase until the finish
# saved the new location: in memory, and on the disk (pending record below),
# so a move cut off by a quit, a crash or a failed finish is still known on
# the next start (#1167 review). While set, the shell's songs request for the
# same folder is let through and runs the songs phase again; another folder
# is refused.
_pending_target: Path | None = None
# Whether the move points at a library already in the target rather than
# bringing one (a folder with no songs, after settings were lost): decided
# when the move began, kept in the record, so a later finish neither adopts
# a stale store by mistake nor overwrites the library it points at.
_adopt_target_store = False


def pending_target() -> Path | None:
    return _pending_target


def set_pending_target(target: Path, adopt: bool) -> None:
    global _pending_target, _adopt_target_store
    _pending_target = target.expanduser().resolve()
    _adopt_target_store = adopt


def adopts_target_store() -> bool:
    return _adopt_target_store


# How far the songs phase has got, for the page while a close waits
# (GET /api/settings/stems-location/progress).
_progress = {"done": 0, "total": 0}


def progress() -> dict[str, int]:
    return dict(_progress)


# What the songs phase of this process did, for the finish to answer with. In
# memory only: never read back from the disk, as the disk may have changed
# since (#1167 review: a target folder deleted, or another drive in its
# place). A finish needs a songs phase run by this process, which checks the
# disk again (move_library confirms every copy it finds).
_songs_moved: MoveResult | None = None


def hold_songs_moved(result: MoveResult) -> None:
    global _songs_moved
    _songs_moved = result


def songs_moved_to(target: Path) -> MoveResult | None:
    """This process's songs phase, when it moved to `target`."""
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


# The cleanup of the originals a saved move left in the old folder, while it
# runs: (old folder, new folder). A new move waits for it (set_stems_location),
# as both would work in the same folders.
_cleanup_running: tuple[Path, Path] | None = None


def cleanup_running() -> tuple[Path, Path] | None:
    return _cleanup_running


@dataclass(frozen=True)
class MoveResult:
    source: str
    target: str
    moved_entries: int
    bytes_moved: int


# ── deleting, only what has a whole copy (#1167 review) ─────────────────────
#
# The one rule every delete in a move follows: nothing in either folder is
# removed unless, at that moment, its counterpart in the other folder holds
# every byte of it (_holds_all_of), or, for a temporary copy, it is a part of
# the original (_is_part_of). Nothing a move recorded earlier, in memory or on
# the disk, is taken as proof: the disk is read again at the moment of the
# delete. What fails the check stays, and the log says why.


class _Unknown(Exception):
    """The identity of a path that is there cannot be told."""


def _identity(path: Path) -> tuple[int, int] | None:
    """(device, file id) of `path`, following links as the disk does; None
    when nothing is there. Raises _Unknown when it is there and cannot be
    read, or the file system gives no file id (0): two names for one folder
    could not be told apart then."""
    try:
        st = os.stat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError as e:
        raise _Unknown(str(path)) from e
    if not st.st_ino:
        raise _Unknown(str(path))
    return (st.st_dev, st.st_ino)


def _same_place(a: Path, b: Path) -> bool:
    """Whether `a` and `b` are one file or folder by two names (a UNC path, a
    mapped or subst drive, a junction, a symlink). True when it cannot be
    told: the callers then keep everything."""
    try:
        ida, idb = _identity(a), _identity(b)
    except _Unknown:
        return True
    return ida is not None and ida == idb


def _delete_verified(doomed: Path, keeper: Path, why: str) -> bool:
    """Remove `doomed` when `keeper` holds every byte of it now and is not
    `doomed` itself by another name: a file holds every byte of itself.
    Returns whether it went; logs either way."""
    try:
        whole = _holds_all_of(keeper, doomed)
    except OSError:
        whole = False
    if not whole:
        logger.warning("stems move: kept %s (%s): %s does not hold all of it", doomed, why, keeper)
        return False
    if _same_place(doomed, keeper):
        logger.warning(
            "stems move: kept %s (%s): %s is the same file or folder, or cannot be told apart",
            doomed,
            why,
            keeper,
        )
        return False
    try:
        _remove(doomed)
    except OSError:
        logger.warning("stems move: could not remove %s (%s)", doomed, why, exc_info=True)
        return False
    return True


def _is_part_of(partial: Path, original: Path) -> bool:
    """Whether every file under `partial` is the start of the same file under
    `original`, byte for byte: what a copy cut short leaves. Its removal then
    loses nothing the original does not hold. Never the original itself by
    another name (_same_place)."""
    if _is_link(partial) or _is_link(original) or _same_place(partial, original):
        return False

    def prefix(part: Path, whole: Path) -> bool:
        if not whole.is_file():
            return False
        size = part.stat().st_size
        if size > whole.stat().st_size:
            return False
        with open(part, "rb") as a, open(whole, "rb") as b:
            while True:
                chunk = a.read(1 << 20)
                if not chunk:
                    return True
                if b.read(len(chunk)) != chunk:
                    return False

    try:
        if partial.is_dir():
            if not original.is_dir():
                return False
            return all(prefix(partial / rel, original / rel) for rel in _files(partial))
        return prefix(partial, original)
    except OSError:
        return False


def _remove_partial(partial: Path, original: Path) -> None:
    """Remove a temporary copy (`.<name>.moving`) that is a part of
    `original` (_is_part_of); keep and log any other."""
    if not os.path.lexists(partial):
        return
    if not _is_part_of(partial, original):
        logger.warning("stems move: kept %s: it is not a part of %s", partial, original)
        return
    with contextlib.suppress(OSError):
        _remove(partial)


def _ours(entry: Path) -> bool:
    """An entry a move brings: a song folder, the registry, failed/, or the
    store and its copies."""
    return (
        _looks_like_job_dir(entry)
        or entry.name in ("registry.json", "failed")
        or _is_store_file(entry.name)
    )


def remove_originals(current: Path, target: Path) -> list[str]:
    """Remove from the old folder every entry a move brings whose copy in the
    new folder holds every byte of it now, records first (so an old folder
    this stops partway holds no registry that could read as another library).
    Read from the disk, not from a list of what was copied. Returns the names
    removed; the rest stays, logged."""
    if not current.is_dir():
        return []
    removed: list[str] = []
    entries = sorted(
        (e for e in current.iterdir() if _ours(e)),
        key=lambda e: e.name not in _LIBRARY_RECORDS,
    )
    for entry in entries:
        # A missing copy is checked and logged like a different one.
        if _delete_verified(entry, target / entry.name, "its copy is in the new folder"):
            removed.append(entry.name)
    return removed


def take_store_back(current: Path, target: Path) -> None:
    """Take the store files a move brought out of the new folder again, the
    location not having been saved (a failed finish, a quit during it, a
    location that could not be saved): each removed when the old folder still
    holds every byte of it, user-data.json first. One that differs (the old
    folder saved on since, a close during the finish) is set aside in the new
    folder under a hidden name, never removed, so no later finish takes it for
    the library."""
    if not target.is_dir() or adopts_target_store():
        return
    names = sorted(
        (e.name for e in target.iterdir() if _is_store_file(e.name)),
        key=lambda n: n != "user-data.json",
    )
    for name in names:
        copy, original = target / name, current / name
        if os.path.lexists(original) and _delete_verified(copy, original, "taken back"):
            continue
        _set_aside_stale(copy)
    with contextlib.suppress(OSError):
        fsync_dir(target)


# An entry in the new folder in the way of ours that is not ours byte for byte
# (a stale store copy, a song an earlier attempt left that is no part of the
# original) goes aside as `.<name>.stale-<n>`: hidden, never removed by a move,
# and accepted by validate_target as this library's leftover.
_STALE_RE = re.compile(r"\.(.+)\.stale-[0-9]+\Z")


def _is_stale_name(name: str) -> bool:
    m = _STALE_RE.match(name)
    if not m:
        return False
    from app.core.config import JOB_ID_RE

    inner = m.group(1)
    return bool(JOB_ID_RE.match(inner)) or _is_store_file(inner) or inner == "registry.json"


def _set_aside_stale(path: Path) -> None:
    for n in range(1, 1000):
        aside = path.with_name(f".{path.name}.stale-{n}")
        if not os.path.lexists(aside):
            try:
                os.replace(path, aside)
                logger.warning("stems move: set %s aside as %s", path, aside.name)
            except OSError:
                logger.warning("stems move: could not set %s aside", path, exc_info=True)
            return


# ── the pending record (#1167 review) ───────────────────────────────────────
#
# Where a move is, beside settings.json in the data folder, written whole or
# not at all at each step, so the next start knows of a move a quit, a crash or
# a failed finish cut off. Only where it is, never what it moved: that is read
# from the disk again.
#
#   "songs"    the songs phase began; some songs may be in the target
#   "store"    the store is being brought, and the location saved
#   "cleanup"  the location is saved; the originals are being removed
#
# `adopt` is whether the move points at a library already in the target. The
# file goes once the cleanup ends. resume_pending_move reads it at start.
PENDING_NAME = "stems-move.json"
_STAGES = ("songs", "store", "cleanup")


def _pending_path() -> Path:
    from app.core import settings

    return settings._SETTINGS_PATH.parent / PENDING_NAME


def record_pending(stage: str, source: Path, target: Path) -> bool:
    """Write the pending record (temporary file, synced, renamed). False,
    logged, when it could not be written: the move goes on, and a cut-off one
    is then what it was before the record existed."""
    from app.core.settings import _atomic_write_json

    data = {
        "stage": stage,
        "source": str(source),
        "target": str(target),
        "adopt": adopts_target_store(),
    }
    written = _atomic_write_json(_pending_path(), data)
    if not written:
        logger.warning("stems move: could not record the move's %s stage", stage)
    return written


def read_pending() -> tuple[str, Path, Path, bool] | None:
    """The record as (stage, old folder, new folder, adopt), or None when
    there is none, or it cannot be read or is malformed (logged, left as it
    is: never a reason for start-up to fail)."""
    path = _pending_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        logger.warning("stems move: the pending record %s cannot be read; ignored", path)
        return None
    try:
        stage, source, target = data["stage"], data["source"], data["target"]
        if stage not in _STAGES or not isinstance(source, str) or not isinstance(target, str):
            raise ValueError(stage)
        return (
            stage,
            Path(source).expanduser().resolve(),
            Path(target).expanduser().resolve(),
            data.get("adopt") is True,
        )
    except (KeyError, TypeError, ValueError, OSError):
        logger.warning("stems move: the pending record %s is malformed; ignored", path)
        return None


def forget_pending() -> None:
    with contextlib.suppress(OSError):
        _pending_path().unlink(missing_ok=True)


def run_cleanup(current: Path, target: Path) -> None:
    """The cleanup after a move whose location is saved: remove the originals
    with a whole copy in the new folder (remove_originals), then the record,
    only while it still names this move: a new move's record is never touched.
    A new move waits meanwhile (cleanup_running)."""
    global _cleanup_running
    _cleanup_running = (current, target)
    try:
        removed = remove_originals(current, target)
        logger.info(
            "stems move: removed %d originals from %s after the move to %s",
            len(removed),
            current,
            target,
        )
        record = read_pending()
        if record is not None and record[0] == "cleanup" and record[1:3] == (current, target):
            forget_pending()
    finally:
        _cleanup_running = None


def resume_pending_move(jobs_dir: Path) -> tuple[Path, Path] | None:
    """At start: what the pending record says a move left (#1167 review).
    Never raises: a start-up that cannot read it goes on without it.

    - Location saved (JOBS_DIR is the new folder, stage "store" or
      "cleanup"): returns (old folder, new folder) for the caller to run the
      cleanup in the background (run_cleanup), which removes only originals
      whose copy is whole.
    - Location not saved, JOBS_DIR still the old folder: the move is back on.
      Writes stay refused (refuse_writes_until_restart, with its own code);
      the store files a "store" step brought are taken back (take_store_back);
      the shell's request for the same folder runs the songs phase again,
      which reads the disk, then the finish. Or the move is cancelled in
      Settings when the disk shows nothing left the old folder (cancel_move).
    - A "cleanup" record whose new folder cannot be reached now (a drive not
      connected): kept, logged, for a later start.
    - Anything else: dropped, logged.
    """
    global _cleanup_running
    try:
        record = read_pending()
        if record is None:
            return None
        stage, source, target, adopt = record
        here = jobs_dir.expanduser().resolve()
        if here == target and stage in ("store", "cleanup"):
            # Marked running from now, before the lifespan starts it, so the
            # job sweep and a new move wait from the first moment.
            _cleanup_running = (source, target)
            return source, target
        if stage == "cleanup":
            logger.warning(
                "stems move: the cleanup after the move to %s waits: that folder is not "
                "the one in use now",
                target,
            )
            return None
        if here != source:
            logger.warning(
                "stems move: dropped a %s record for a move from %s to %s", stage, source, target
            )
            forget_pending()
            return None
        begin_relocation()
        set_pending_target(target, adopt)
        if stage == "store":
            take_store_back(source, target)
            record_pending("songs", source, target)
        logger.warning("stems move: the move to %s did not finish; it waits", target)
    except Exception:
        logger.exception("stems move: could not resume the pending record; ignored")
    return None


def renamed_out(current: Path, target: Path) -> list[str]:
    """What the disk shows has left the old folder for the new one: entries a
    move brings that are in the new folder and no longer in the old one. Only
    a new folder that is not there shows nothing; one that is there and cannot
    be listed raises OSError, since what left for it cannot be told. Not
    os.path.lexists, which reads a folder it may not look at as missing."""
    try:
        os.lstat(target)
    except FileNotFoundError:
        return []
    there = [e for e in target.iterdir() if _ours(e) and not _is_store_file(e.name)]
    return sorted(e.name for e in there if not os.path.lexists(current / e.name))


def cancel_move(current: Path, target: Path) -> list[str]:
    """Cancel the move to `target` when the disk shows nothing has left the
    old folder (#1167 review): returns what has left it, and does nothing,
    when anything has. Otherwise the copies in the new folder that the old
    folder holds whole are removed (_delete_verified), the store brought back
    out (take_store_back), and the move is over: writes open again.

    A move that points at the library already in the new folder (decided from
    the disk when it began: the old folder held no song) brought nothing, and
    its songs there were never the old folder's: the move is over, and
    nothing is removed.

    Raises OSError, removing nothing and leaving the move on, when the new
    folder is there and cannot be listed: what has left the old folder for it
    cannot be told then (renamed_out)."""
    if adopts_target_store():
        abandon_relocation()
        return []
    moved = renamed_out(current, target)
    if moved:
        return moved
    if target.is_dir():
        take_store_back(current, target)
        for entry in sorted(target.iterdir()):
            if _ours(entry) and not _is_store_file(entry.name):
                original = current / entry.name
                if os.path.lexists(original):
                    _delete_verified(entry, original, "the move was cancelled")
            elif entry.name.endswith(_PARTIAL) and entry.name.startswith("."):
                _remove_partial(entry, current / entry.name[1 : -len(_PARTIAL)])
    abandon_relocation()
    return []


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


def _refuse_another_name(target: Path, current: Path) -> None:
    """Refuse a target that is the current folder, or a folder inside or
    around it, by another name. resolve() does not merge those names
    (\\\\localhost\\D$\\..., a NAS share also used through a mapped drive, a
    junction, a subst drive), and every copy there would read as finished, so
    the cleanup would delete the library through its other name. Compared by
    file id, against each existing folder on the way to each. When an id
    cannot be read, nothing is moved."""
    try:
        here = _identity(current)
        if here is None:
            return
        for place in (target, *target.parents):
            if _identity(place) == here:
                raise StemsLocationError(
                    "That is the current stems folder, or a folder inside it, under another "
                    "name. Pick a different folder.",
                    SAME_FOLDER_CODE,
                )
        there = _identity(target)
        if there is not None and any(_identity(p) == there for p in current.parents):
            raise StemsLocationError(
                "The current stems folder is inside that folder, under another name. "
                "Pick a different folder.",
                SAME_FOLDER_CODE,
            )
    except _Unknown:
        raise StemsLocationError(
            "StemDeck cannot tell whether that folder is the current stems folder under "
            "another name, so it moves nothing there. Pick a different folder.",
            FOLDER_UNKNOWN_CODE,
        ) from None


def validate_target(target: Path, current: Path, *, resuming: bool = False) -> Path:
    """Check a candidate location before anything is moved into it.

    Deliberately strict. This path becomes the root of a directory the app
    creates and deletes inside, and a careless answer here -- the user's home
    directory, or a folder already full of their own files -- turns a settings
    change into data loss.

    `resuming` is a move this library already began to that folder (the
    pending record): its records there are this move's own, whatever the old
    folder's registry has become since, so the check for another library is
    not made again (it was made when the move began).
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
    _refuse_another_name(target, current)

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
            or (_is_stale_name(e.name) and records_beside)
            for e in entries
        ):
            raise StemsLocationError("Pick an empty folder, or one StemDeck already uses.")
        if not resuming and _holds_another_library(target, current) and _holds_songs(current):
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


def points_at_library(current: Path, target: Path) -> bool:
    """Whether a move from `current` points at a library already in `target`
    rather than bringing one: no song here, and another library there
    (settings lost while that library's drive was away). Decided when a move
    begins (set_pending_target)."""
    return not _holds_songs(current) and _holds_another_library(target, current)


def _is_store_file(name: str) -> bool:
    """The desktop shell's store, user-data.json, or one of its copies."""
    return name == "user-data.json" or _is_store_copy(name)


def move_library(current: Path, target: Path, *, resuming: bool = False) -> MoveResult:
    """Move every stem directory and top-level file (registry.json, failed/)
    from `current` into `target`: all but the desktop shell's store, which
    `move_store` brings as one unit after them (#1167).

    Entry by entry rather than moving the folder itself: the folder may be one
    the user picked in a native dialog and expects to keep.

    On the same drive an entry is renamed, which is atomic. Across drives it is
    copied under a temporary name, checked against the original, put on the
    disk and only then renamed to its real name, so a crash never leaves a song
    cut short under a name a later attempt would take as finished. The
    originals of copied entries stay until the caller has saved the new
    location and runs the cleanup (remove_originals), which reads the disk
    again: until then the old folder is whole and is still the one a restart
    reads.

    On a failure partway, whatever has already moved stays moved and the error
    names the entry that stopped it. A retry picks up where this stopped,
    confirming each copy it finds byte for byte. The store is never touched
    here, so until `move_store` the old folder's user-data.json stays whole,
    the desktop shell goes on saving to it, and a restart reads it.

    `resuming` is a move this library began before (validate_target): what
    the new folder holds is then this move's own, never another library to
    point at.
    """
    current = current.expanduser().resolve()
    target = target.expanduser().resolve()
    target.mkdir(parents=True, exist_ok=True)

    moved = 0
    moved_bytes = 0

    # No song here and another library there: settings were lost while that
    # library's drive was away, and StemDeck started in its default folder.
    # Point at the library and bring nothing, or this folder's stray registry
    # would be taken for the real one.
    if not resuming and not _holds_songs(current) and _holds_another_library(target, current):
        return MoveResult(str(current), str(target), 0, 0)
    if not current.exists():
        return MoveResult(str(current), str(target), 0, 0)

    for leftover in target.iterdir():
        if _partial_copy(leftover.name, current):
            _remove_partial(leftover, current / leftover.name[1 : -len(_PARTIAL)])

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
        moved += 1
        moved_bytes += size

    return MoveResult(str(current), str(target), moved, moved_bytes)


def move_store(current: Path, target: Path) -> MoveResult:
    """Bring the desktop shell's store (user-data.json and the copies its save
    keeps, #1023) from `current` into `target` as one unit, after the songs
    (#1167).

    Copied, on the same drive too, never renamed: until the caller has saved
    the new location and runs the cleanup, the old folder keeps its whole
    store, the one a restart reads. Each file is copied under a temporary
    name, checked byte for byte, put on the disk and renamed into place,
    user-data.json last. When one cannot be, the store files are taken back
    out of the target (take_store_back) before the error is raised, so the
    target never holds part of the store: the old folder stays the library,
    and a retry is not refused as "another library".

    A move that points at the library already in the target
    (adopts_target_store, decided when the move began) brings nothing. Any
    other move brings ours: a store file in the target that differs from ours
    is a stale copy of it (a finish cut off, or taken back when the old folder
    had saved on since), and is set aside under a hidden name, never written
    over or removed.
    """
    current = current.expanduser().resolve()
    target = target.expanduser().resolve()
    nothing = MoveResult(str(current), str(target), 0, 0)
    if adopts_target_store() or not current.is_dir():
        return nothing
    names = sorted(e.name for e in current.iterdir() if _is_store_file(e.name))
    if not names:
        return nothing
    target.mkdir(parents=True, exist_ok=True)

    # Every file is copied under its temporary name first, and only then are
    # they renamed into place, user-data.json last. A stop during the copies
    # leaves only temporary names, which validate_target accepts and the next
    # move clears; one during the renames (a few milliseconds) leaves copies
    # with no user-data.json of ours among them, which a retry sets aside.
    staged: list[tuple[Path, Path]] = []
    placed = 0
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
                    continue
                _set_aside_stale(destination)
            staged.append((_copy_staged(entry, destination), destination))
            moved_bytes += size
        for partial, destination in staged:
            name = destination.name
            os.replace(partial, destination)
            placed += 1
        fsync_dir(target)
    except OSError as e:
        for partial, destination in staged:
            _remove_partial(partial, current / destination.name)
        take_store_back(current, target)
        raise StemsLocationError(
            f"Could not move {name}: {e.strerror or 'it could not be copied'}. "
            f"The library list is still in the old folder."
        ) from e
    return MoveResult(str(current), str(target), placed, moved_bytes)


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
        # A folder in the way (a song an earlier attempt cut short) goes first:
        # removed when it is a part of the original byte for byte, set aside
        # otherwise (a copy whose data was lost, or anything else), never
        # removed then (#1167 review).
        if destination.is_dir() and not _is_link(destination):
            if _is_part_of(destination, entry):
                _remove(destination)
            else:
                _set_aside_stale(destination)
        os.replace(partial, destination)
    except OSError:
        _remove_partial(partial, entry)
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
        _remove_partial(partial, entry)
        raise
    return partial
