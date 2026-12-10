"""Moving the models folder to a different place (#1252).

The models are the biggest thing StemDeck downloads: the separation models,
Whisper's 1.6 GB, the MIDI engines, the models a person adds. They live in the
data folder, on the drive StemDeck is installed on, and that drive can be
short of space. Settings, Models lets the person put them somewhere else.

Changing the location is not just a preference write. The models that are
already there have to come along, or the next separation downloads every one
of them again, into the folder they were meant to leave. So the models move,
and only then is the folder saved.

The order is what keeps a move from losing anything:

1. Every file is copied and checked byte for byte (on the same drive, a
   second name for the same file is made instead: no copy, no extra space).
   The old folder is not touched. A failure here removes the copies made and
   the app goes on reading the old folder.
2. The new folder is saved in settings.json, in one write. A failure here
   removes the copies too: the old folder is still the one a restart reads.
3. Only then is each original removed, and only when its copy is in the new
   folder. One that cannot be removed (a file held open) stays and is
   reported: it is a spare copy, never the only one.

A stop at any moment (a crash, a quit, a power cut) leaves at worst a spare
copy in one folder, never a model in neither.

MODELS_DIR, and TORCH_HOME with it, are bound when the process starts, and
the persistent workers inherit them when they are spawned. So the move takes
effect on the next start, and from the moment it begins until then this
process refuses every write (refuse_writes_until_restart in app/main.py): a
separation, a download or a transcription started meanwhile would read the
old folder, find it empty, and download the models there again.
"""

from __future__ import annotations

import contextlib
import errno
import filecmp
import logging
import os
import shutil
import sys
import uuid
from collections.abc import Iterable
from dataclasses import dataclass, field
from pathlib import Path

from app.core.settings import fsync_dir, set_models_dir

# The same link and identity rules the stems move uses, so the two moves judge
# a junction, a symlink or a folder under two names the same way.
from app.core.stems_location import _identity, _is_link, _Unknown

logger = logging.getLogger("stemdeck.models_location")


class ModelsLocationError(ValueError):
    """A move refused or undone. `code` is the one the page turns into its
    own translated sentence; the message is the English one, for the log and
    for a page that does not know the code. Neither names a path."""

    def __init__(self, message: str, code: str, **extra: object) -> None:
        super().__init__(message)
        self.code = code
        self.extra = extra


# The codes the page translates (static/js/modelsLocationView.js).
BUSY_CODE = "models_busy"
SAME_FOLDER_CODE = "models_same_folder"
BAD_FOLDER_CODE = "models_bad_folder"
NOT_EMPTY_CODE = "models_not_empty"
NOT_WRITABLE_CODE = "models_not_writable"
NO_SPACE_CODE = "models_no_space"
MOVE_FAILED_CODE = "models_move_failed"
NOT_SAVED_CODE = "models_not_saved"
# The codes of the writes refused while a move runs and after it, until the
# restart (refuse_writes_until_restart in app/main.py).
MOVING_CODE = "models_moving"
RESTART_CODE = "models_restart_required"

# Written into a folder the moment StemDeck starts putting models there, and
# left there: it is how a folder that is not empty is known to be one StemDeck
# uses for models (a move that stopped partway, or a folder used before).
MARKER_NAME = ".stemdeck-models"
# A copy is written under this suffix and renamed to its real name only once
# it is complete and checked, so a stop never leaves a short file under a name
# a model loader would take as the model.
_PARTIAL_SUFFIX = ".stemdeck-moving"
# What Finder and Explorer write into any folder they show. None of them makes
# a folder someone else's.
_OS_FILES = frozenset({".ds_store", "desktop.ini", "thumbs.db"})


# ── the door ────────────────────────────────────────────────────────────────
#
# "idle" until a move begins, "moving" while it runs, "moved" once the new
# folder is saved. Never back to "idle" after that: the restart is what clears
# it, and the restart is the point. A move that fails before the save goes
# back to "idle", and the app is as it was.
_state = "idle"


def state() -> str:
    return _state


def begin_move() -> bool:
    """Close the door for a move. False when one is running or done."""
    global _state
    if _state != "idle":
        return False
    _state = "moving"
    return True


def abandon_move() -> None:
    """The move stopped before the new folder was saved: nothing changed."""
    global _state
    if _state == "moving":
        _state = "idle"


def _finish_move() -> None:
    global _state
    _state = "moved"


def reset_state() -> None:
    """For tests."""
    global _state
    _state = "idle"


# ── which folders may hold the models ───────────────────────────────────────


def _system_folders() -> list[Path]:
    """Folders the operating system or installed programs own. Models put
    there would be in the way of an update, need an administrator, or be
    removed by the system. Read when asked, so a test can replace it."""
    found: list[Path] = []
    if os.name == "nt":
        for name in ("SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"):
            value = os.environ.get(name, "").strip()
            if value:
                found.append(Path(value))
    else:
        found += [
            Path(p)
            for p in (
                "/bin",
                "/boot",
                "/dev",
                "/etc",
                "/lib",
                "/lib32",
                "/lib64",
                "/proc",
                "/run",
                "/sbin",
                "/sys",
                "/usr",
                "/var",
            )
        ]
        if sys.platform == "darwin":
            found += [Path(p) for p in ("/System", "/Library", "/Applications", "/private")]
    return found


def _resolved(path: Path) -> Path:
    try:
        return path.expanduser().resolve()
    except (OSError, RuntimeError):
        return path


def _within(path: Path, folder: Path) -> bool:
    return path == folder or folder in path.parents


def _refuse_another_name(target: Path, current: Path) -> None:
    """Refuse a target that is the current folder, or a folder inside or
    around it, by another name (a UNC path, a mapped or subst drive, a
    junction, a symlink): resolve() does not merge those names, and the copy
    would be the original. Compared by file id. When an id cannot be read,
    nothing is moved."""
    try:
        here = _identity(current)
        if here is None:
            return
        for place in (target, *target.parents):
            if _identity(place) == here:
                raise ModelsLocationError(
                    "That is the current models folder, or a folder inside it.",
                    SAME_FOLDER_CODE,
                )
        there = _identity(target)
        if there is not None and any(_identity(p) == there for p in current.parents):
            raise ModelsLocationError(
                "The current models folder is inside that folder.", SAME_FOLDER_CODE
            )
    except _Unknown:
        raise ModelsLocationError(
            "StemDeck cannot tell whether that folder is the current models folder.",
            SAME_FOLDER_CODE,
        ) from None


def validate_target(raw: str, current: Path, own_folders: Iterable[Path]) -> Path:
    """The folder `raw` names, checked before anything is written to it.

    `raw` comes from the person (the desktop's folder picker), so it is
    checked as untrusted: an absolute path, resolved, a folder rather than a
    file, not the top of a drive, not a system folder, not one of StemDeck's
    own folders (`own_folders`: the stems library, the cache, the logs, the
    app itself, which an update replaces), not the current models folder or
    one inside or around it under any name, and empty unless StemDeck already
    keeps models there. Creates nothing; the caller does (prepare_target).
    """
    if not raw.strip() or "\x00" in raw:
        raise ModelsLocationError("Pick a folder for the models.", BAD_FOLDER_CODE)
    # Not expanded: "~" and "~user" are a shell's shorthand, never what a
    # folder picker answers, and "~user" reaches into another user's home.
    named = Path(raw)
    if not named.is_absolute():
        raise ModelsLocationError("The models folder must be an absolute path.", BAD_FOLDER_CODE)
    target = _resolved(named)
    current = _resolved(current)

    if target.parent == target:
        raise ModelsLocationError(
            "Pick or create a folder on that drive, not the drive itself.", BAD_FOLDER_CODE
        )
    home = _resolved(Path.home())
    if target == home or target == home.parent:
        raise ModelsLocationError("Pick or create a folder of its own.", BAD_FOLDER_CODE)
    if _within(target, current) or _within(current, target):
        raise ModelsLocationError(
            "That is the current models folder, or a folder inside or around it.",
            SAME_FOLDER_CODE,
        )
    for folder in _system_folders():
        if _within(target, _resolved(folder)):
            raise ModelsLocationError("That is a system folder.", BAD_FOLDER_CODE)
    for folder in own_folders:
        folder = _resolved(folder)
        if _within(target, folder) or _within(folder, target):
            raise ModelsLocationError("That is one of StemDeck's own folders.", BAD_FOLDER_CODE)
    _refuse_another_name(target, current)

    if os.path.lexists(target):
        if _is_link(target) and not target.is_dir():
            raise ModelsLocationError("That is not a folder.", BAD_FOLDER_CODE)
        if not target.is_dir():
            raise ModelsLocationError("That is a file, not a folder.", BAD_FOLDER_CODE)
        try:
            names = [e.name for e in target.iterdir()]
        except OSError as e:
            raise ModelsLocationError("StemDeck cannot read that folder.", NOT_WRITABLE_CODE) from e
        if MARKER_NAME not in names and any(n.lower() not in _OS_FILES for n in names):
            raise ModelsLocationError(
                "Pick an empty folder, or one StemDeck already keeps models in.", NOT_EMPTY_CODE
            )
    return target


# ── the plan ────────────────────────────────────────────────────────────────


@dataclass
class _File:
    rel: str
    size: int


@dataclass
class MovePlan:
    """What a move does, worked out before anything is written."""

    current: Path
    target: Path
    files: list[_File]
    total_bytes: int
    # Whether the target folder had to be made, and its marker written, by
    # this move: an undo then removes them again.
    created_target: bool = False
    created_marker: bool = False
    # Whether the two folders are on one drive, where a second name for each
    # file (a hard link) replaces the copy.
    link: bool = False
    # The files this move put in the target (never one that was there before).
    placed: list[str] = field(default_factory=list)


def plan_move(current: Path, target: Path) -> MovePlan:
    """Every file under `current`, with its size. A link anywhere in it is
    refused: what it points at is not the models folder's to move, and
    copying it would copy whatever it points at."""
    current = _resolved(current)
    files: list[_File] = []
    if current.is_dir():
        for root, dirs, names in os.walk(current):
            base = Path(root)
            for name in [*dirs, *names]:
                if _is_link(base / name):
                    raise ModelsLocationError(
                        "The models folder holds a link, which StemDeck does not move.",
                        MOVE_FAILED_CODE,
                    )
            for name in names:
                path = base / name
                try:
                    size = path.stat().st_size
                except FileNotFoundError:
                    continue
                files.append(_File(path.relative_to(current).as_posix(), size))
    files.sort(key=lambda f: f.rel)
    return MovePlan(current, target, files, sum(f.size for f in files))


def _same_device(a: Path, b: Path) -> bool:
    try:
        return a.stat().st_dev == b.stat().st_dev
    except OSError:
        return False


def prepare_target(plan: MovePlan) -> None:
    """Make the target folder if needed and write the marker into it, which
    is also the proof StemDeck can write there. Then decide between links
    (one drive, where the file system has them) and copies."""
    target = plan.target
    try:
        if not target.exists():
            target.mkdir(parents=True)
            plan.created_target = True
        marker = target / MARKER_NAME
        if not marker.exists():
            with open(marker, "wb") as fh:
                fh.write(b"StemDeck keeps its models in this folder.\n")
                fh.flush()
                os.fsync(fh.fileno())
            plan.created_marker = True
            fsync_dir(target)
    except OSError as e:
        logger.warning("models move: cannot write to the new folder", exc_info=True)
        undo_target(plan)
        raise ModelsLocationError("StemDeck cannot write to that folder.", NOT_WRITABLE_CODE) from e
    plan.link = _same_device(plan.current, target) and _links_work(target)


def _links_work(target: Path) -> bool:
    """Whether the target's file system takes a second name for a file
    (FAT and exFAT drives do not)."""
    marker = target / MARKER_NAME
    probe = target / f".{uuid.uuid4().hex}.link-probe"
    try:
        os.link(marker, probe)
    except OSError:
        return False
    with contextlib.suppress(OSError):
        probe.unlink()
    return True


def bytes_needed(plan: MovePlan) -> int:
    """The space the copies take in the target: none when they are links,
    and none for a file already there whole (a move that stopped partway)."""
    if plan.link:
        return 0
    return sum(f.size for f in plan.files if not _already_there(plan, f))


def check_space(plan: MovePlan, margin: int) -> None:
    """Refuse before copying anything when the target's drive cannot hold the
    copies with `margin` to spare. A copy that ran out of space partway would
    fail anyway, but only after minutes, and with the drive full meanwhile."""
    needed = bytes_needed(plan)
    if needed == 0:
        return
    try:
        free = shutil.disk_usage(plan.target).free
    except OSError:
        logger.warning("models move: free space not read; the copy finds out", exc_info=True)
        return
    if needed + margin > free:
        raise ModelsLocationError(
            "There is not enough free space in that folder's drive.",
            NO_SPACE_CODE,
            needed_bytes=needed,
            free_bytes=free,
        )


# ── the move ────────────────────────────────────────────────────────────────


def _already_there(plan: MovePlan, f: _File) -> bool:
    """Whether the target already holds this file, byte for byte."""
    src, dst = plan.current / f.rel, plan.target / f.rel
    try:
        if not dst.is_file() or _is_link(dst) or dst.stat().st_size != f.size:
            return False
        return os.path.samefile(src, dst) or filecmp.cmp(src, dst, shallow=False)
    except OSError:
        return False


def _copy_checked(src: Path, dst: Path) -> None:
    """Copy `src` to `dst` so that a stop at any moment leaves either nothing
    under that name or the whole file, on the disk and checked byte for byte
    against the original."""
    partial = dst.with_name(dst.name + _PARTIAL_SUFFIX)
    try:
        shutil.copyfile(src, partial)
        with open(partial, "rb+") as fh:
            os.fsync(fh.fileno())
        if not filecmp.cmp(src, partial, shallow=False):
            raise OSError(errno.EIO, "the copy does not match the original")
        os.replace(partial, dst)
    except OSError:
        with contextlib.suppress(OSError):
            partial.unlink()
        raise
    fsync_dir(dst.parent)


def _link(src: Path, dst: Path) -> None:
    """A second name for `src` at `dst`, the file itself shared: no copy, no
    extra space, and nothing to check. A file already at `dst` (a different
    one: _already_there said so) is replaced through a temporary name."""
    partial = dst.with_name(dst.name + _PARTIAL_SUFFIX)
    with contextlib.suppress(FileNotFoundError):
        partial.unlink()
    os.link(src, partial)
    try:
        os.replace(partial, dst)
    except OSError:
        with contextlib.suppress(OSError):
            partial.unlink()
        raise
    fsync_dir(dst.parent)


def copy_models(plan: MovePlan) -> None:
    """Put every file of the plan in the target, checked. The originals are
    not touched. On a failure, what this move put there is removed again
    (undo_copies) and the error raised: the old folder is still whole and
    still the one in use."""
    try:
        for f in plan.files:
            if _already_there(plan, f):
                continue
            src, dst = plan.current / f.rel, plan.target / f.rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            if plan.link:
                try:
                    _link(src, dst)
                except OSError:
                    # A file system that took the probe and refuses this one
                    # (a file another program locks): copied instead.
                    _copy_checked(src, dst)
            else:
                _copy_checked(src, dst)
            plan.placed.append(f.rel)
    except OSError as e:
        logger.warning("models move: copying failed; undoing it", exc_info=True)
        undo_copies(plan)
        if e.errno == errno.ENOSPC:
            raise ModelsLocationError(
                "The drive of that folder ran out of space.", NO_SPACE_CODE
            ) from e
        raise ModelsLocationError(
            "Could not copy the models. They are still in the old folder.", MOVE_FAILED_CODE
        ) from e


def undo_copies(plan: MovePlan) -> None:
    """Remove what this move put in the target: each file only while the
    original is still whole in the old folder (the same file, or the same
    bytes), and the partial copies. Folders it emptied go, and the target
    itself when the move made it. What fails the check stays, logged."""
    for rel in reversed(plan.placed):
        src, dst = plan.current / rel, plan.target / rel
        try:
            whole = src.is_file() and (
                os.path.samefile(src, dst) or filecmp.cmp(src, dst, shallow=False)
            )
        except OSError:
            whole = False
        if not whole:
            logger.warning("models move: kept %s in the new folder: no whole original", rel)
            continue
        with contextlib.suppress(OSError):
            dst.unlink()
    plan.placed.clear()
    if plan.target.is_dir():
        for partial in plan.target.rglob("*" + _PARTIAL_SUFFIX):
            with contextlib.suppress(OSError):
                if partial.is_file() and not _is_link(partial):
                    partial.unlink()
    _remove_empty_dirs(plan.target)
    undo_target(plan)


def undo_target(plan: MovePlan) -> None:
    """Remove the marker and the target folder when this move made them and
    nothing else is in it."""
    target = plan.target
    if plan.created_marker:
        with contextlib.suppress(OSError):
            if [e.name for e in target.iterdir()] == [MARKER_NAME]:
                (target / MARKER_NAME).unlink()
    if plan.created_target:
        with contextlib.suppress(OSError):
            target.rmdir()


def _remove_empty_dirs(root: Path) -> None:
    """Remove every empty folder under `root`, deepest first; never `root`."""
    if not root.is_dir():
        return
    for dirpath, _dirs, _files in sorted(os.walk(root), key=lambda w: -len(w[0])):
        folder = Path(dirpath)
        if folder == root or _is_link(folder):
            continue
        with contextlib.suppress(OSError):
            folder.rmdir()


def remove_originals(plan: MovePlan) -> list[str]:
    """Remove each original whose copy is in the new folder now: the same
    file (a link), or a file of the same size that the copy step checked byte
    for byte. Returns the ones kept (missing copy, or the system would not let
    go of the original); each stays a spare, and is logged."""
    kept: list[str] = []
    for f in plan.files:
        src, dst = plan.current / f.rel, plan.target / f.rel
        try:
            if not src.exists():
                continue
            if not dst.is_file() or dst.stat().st_size != src.stat().st_size:
                kept.append(f.rel)
                logger.warning("models move: kept %s in the old folder: no copy", f.rel)
                continue
            src.unlink()
        except OSError:
            kept.append(f.rel)
            logger.warning("models move: could not remove %s", f.rel, exc_info=True)
    _remove_empty_dirs(plan.current)
    with contextlib.suppress(OSError):
        fsync_dir(plan.current)
    return kept


@dataclass(frozen=True)
class MoveResult:
    path: str
    files: int
    bytes_moved: int
    kept: int


def run_move(plan: MovePlan) -> MoveResult:
    """Copy, save, then remove the originals (see the module docstring).
    Blocking: the caller runs it off the event loop. Raises
    ModelsLocationError, with nothing changed, when the copy or the save
    fails."""
    copy_models(plan)
    if not set_models_dir(plan.target, moved_from=plan.current):
        logger.warning("models move: the new folder could not be saved; undoing the copy")
        undo_copies(plan)
        raise ModelsLocationError(
            "StemDeck could not save the new folder, so it keeps the old one.",
            NOT_SAVED_CODE,
        )
    # Saved: a restart from here on reads the new folder, which holds every
    # model. The door stays shut until that restart.
    _finish_move()
    kept = remove_originals(plan)
    logger.info(
        "models moved: %d files, %d bytes, %d originals kept",
        len(plan.files),
        plan.total_bytes,
        len(kept),
    )
    return MoveResult(str(plan.target), len(plan.files), plan.total_bytes, len(kept))
