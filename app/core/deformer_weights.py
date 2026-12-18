"""The DeFormer weights a person brings: whether a folder holds them.

DeFormer's weights (Meta, CC BY-NC 4.0) are never downloaded, bundled or
copied by StemDeck. The person accepts the terms, downloads deformer_m.pt
and/or deformer_s.pt from huggingface.co/facebook/DeFormer and points
StemDeck at the folder that holds them. settings.deformer_dir keeps the path,
and settings.deformer_files what was checked; nothing is moved.

check() is the one gate for such a path, a user-supplied path on the server
(the security skill). The same rules as the MuScriptor folder
(app/core/muscriptor_weights.py), whose by-name checks it reuses:

- By name, before anything touches the disk: a string of at most 1024
  characters with no NUL, absolute, and not a network path (\\\\host\\share):
  resolving one opens it, and Windows then sends the user's NTLM hash to that
  host.
- ``root``: when not None, the folder must be inside it by name and again
  once resolved, and so must each file once its links are followed. The API
  passes the models folder for a request from another device; a request from
  the computer StemDeck runs on may name any folder.
- Not a network location once resolved either: a mapped network drive
  resolves to \\\\server\\share, and is refused before it is kept.
- The files: deformer_m.pt and/or deformer_s.pt, each a regular file (a link
  is followed and its target checked by the same rules). A file is accepted
  only when its size AND its SHA-256 equal the published file's pin
  (stem_models.BroughtFile). Any file of those names that is not exactly the
  pinned one refuses the whole folder, so the person learns at once which
  file is wrong rather than finding a size quietly missing.

The SHA-256 is computed once, when the folder is chosen, and remembered by
the file's resolved path, size and modification time (_hashed), so choosing
the same folder again does not hash 610 MB again. After that only the size
and modification time are compared (settings.get_deformer_file), which the
registry does on every look at the model; the worker hashes the file once
more the first time it reads it. The cost of pinning: when Meta replaces a
file, the pins must be updated before anyone can use the new one.

Pure Python and file reads: the server imports this without torch.
"""

from __future__ import annotations

import hashlib
import os
import threading
from dataclasses import dataclass
from pathlib import Path

from app.core import stem_models
from app.core.muscriptor_weights import MAX_PATH_CHARS, _inside, _is_network
from app.core.muscriptor_weights import WeightsError as _MuscriptorError
from app.core.muscriptor_weights import _named as _muscriptor_named

# Why a folder is refused, each a sentence of its own in the UI.
CODES = (
    "not_a_folder",  # no such folder, or not a path StemDeck can use as one
    "network",  # a network path (\\host\share)
    "outside",  # outside the models folder, asked from another device
    "missing_files",  # neither deformer_m.pt nor deformer_s.pt in it
    "unknown_weights",  # a file of those names is not the published file (size or SHA-256)
)
__all__ = ["CODES", "MAX_PATH_CHARS", "Checked", "Weights", "WeightsError", "check"]

_CHUNK = 1 << 20


class WeightsError(ValueError):
    """The folder cannot be used. ``code`` is one of CODES; the message is a
    fixed sentence that never names the path."""

    def __init__(self, code: str) -> None:
        super().__init__(f"DeFormer weights folder refused: {code}")
        self.code = code


@dataclass(frozen=True)
class Checked:
    """One weights file found to be the published one."""

    model_id: str
    path: Path  # the file in the folder, by its name there (links not followed)
    size: int
    mtime_ns: int


@dataclass(frozen=True)
class Weights:
    """A folder holding one or both DeFormer weights files, each checked."""

    folder: Path
    files: dict[str, Checked]  # model id -> its file


def pinned() -> dict[str, stem_models.BroughtFile]:
    """Model id -> the file it needs, for every DeFormer in the registry."""
    return {
        m.id: m.brought
        for m in stem_models.MODELS.values()
        if m.engine == "deformer" and m.brought is not None
    }


# (resolved path, size, mtime_ns) -> whether that file's SHA-256 is its pin's.
_hashed: dict[tuple[str, int, int], bool] = {}
_hashed_lock = threading.Lock()


def _sha256(path: Path) -> str | None:
    digest = hashlib.sha256()
    try:
        with open(path, "rb") as handle:
            while chunk := handle.read(_CHUNK):
                digest.update(chunk)
    except OSError:
        return None
    return digest.hexdigest()


def _is_pinned_file(real: Path, size: int, mtime_ns: int, pin: stem_models.BroughtFile) -> bool:
    """Whether ``real`` (a resolved regular file of ``size`` bytes) is the
    pinned file. Hashes only what the cache has not seen at this size and age."""
    if size != pin.size:
        return False
    key = (str(real), size, mtime_ns)
    with _hashed_lock:
        known = _hashed.get(key)
    if known is not None:
        return known
    ok = _sha256(real) == pin.sha256
    with _hashed_lock:
        _hashed[key] = ok
    return ok


def forget_hashes() -> None:
    """Empty the SHA-256 cache, for tests."""
    with _hashed_lock:
        _hashed.clear()


def _named(value: object) -> Path:
    try:
        return _muscriptor_named(value)
    except _MuscriptorError as exc:
        raise WeightsError(exc.code) from None


def check(value: object, *, root: Path | None) -> Weights:
    """The DeFormer weights in the folder ``value`` names, every rule of the
    module docstring checked. ``root`` None: any local folder. Raises
    WeightsError. Blocking: hashes each file it has not hashed before."""
    named = _named(value)
    if root is not None:
        root = Path(os.path.normpath(root))
    if not _inside(named, root):
        raise WeightsError("outside")
    try:
        folder = named.resolve()
        real_root = root.resolve() if root is not None else None
    except (OSError, RuntimeError, ValueError):
        raise WeightsError("not_a_folder") from None
    # A mapped network drive (Z:\...) resolves to \\server\share: refused
    # here, before it is kept, not on every later check.
    if _is_network(folder):
        raise WeightsError("network")
    if not _inside(folder, real_root):
        raise WeightsError("outside")
    found: dict[str, tuple[Path, Path, os.stat_result]] = {}
    try:
        if not folder.is_dir():
            raise WeightsError("not_a_folder")
        for model_id, pin in pinned().items():
            path = folder / pin.name
            if not path.exists():
                continue
            if not path.is_file():
                # A folder or a device under the weights' name.
                raise WeightsError("unknown_weights")
            # A link is allowed (a Hugging Face cache folder holds links into
            # its blobs), with the same rules for where it leads.
            real = path.resolve()
            found[model_id] = (path, real, os.stat(real))
    except (OSError, RuntimeError):
        # Not ValueError: WeightsError is one, and those above must stay.
        raise WeightsError("not_a_folder") from None
    if not found:
        raise WeightsError("missing_files")
    files: dict[str, Checked] = {}
    pins = pinned()
    for model_id, (path, real, st) in found.items():
        if _is_network(real):
            raise WeightsError("network")
        if not _inside(real, real_root):
            raise WeightsError("outside")
        if not _is_pinned_file(real, st.st_size, st.st_mtime_ns, pins[model_id]):
            raise WeightsError("unknown_weights")
        files[model_id] = Checked(model_id, path, st.st_size, st.st_mtime_ns)
    return Weights(folder=folder, files=files)
