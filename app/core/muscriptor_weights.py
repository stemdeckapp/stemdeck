"""The MuScriptor weights a person brings: whether a folder holds them.

MuScriptor's weights (CC BY-NC 4.0, gated on Hugging Face) are never
downloaded, bundled or copied by StemDeck. The person accepts the terms on
Hugging Face, downloads one of the three published folders
(huggingface.co/MuScriptor/muscriptor-small, -medium or -large: a
``model.safetensors`` and a ``config.json``) and points StemDeck at the
folder. settings.muscriptor_dir keeps the path; nothing is moved.

check() is the one gate for such a path, a user-supplied path on the server
(the security skill):

- By name, before anything touches the disk: a string of at most 1024
  characters with no NUL, absolute, and not a network path (\\\\host\\share):
  resolving one opens it, and Windows then sends the user's NTLM hash to that
  host, as settings.set_cookies_file says.
- ``root``: when not None, the folder must be inside it by name and again
  once resolved, and so must both files once their links are followed. The
  API passes the models folder for a request from another device; a request
  from the computer StemDeck runs on may name any folder (app/api/midi.py).
- The files: both regular files; config.json at most
  MUSCRIPTOR_CONFIG_MAX_BYTES, a JSON object whose dim, num_heads,
  num_layers and card are exactly one of the three published sizes (anything
  else is refused, so a crafted file cannot make the worker build a model of
  any size); model.safetensors's header checked against the format
  (tensor_file.header_of, the header only, never the tensors) and against
  that size: its token embedding's shape and its number of layers.
- Not a network location once resolved either: a mapped network drive
  resolves to \\\\server\\share, and is refused before it is kept.

Pure Python and file reads: the server imports this without torch.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

from app.core import tensor_file
from app.core.config import (
    MUSCRIPTOR_CONFIG_FILE,
    MUSCRIPTOR_CONFIG_MAX_BYTES,
    MUSCRIPTOR_SIZES,
    MUSCRIPTOR_WEIGHTS_FILE,
)

# Why a folder is refused, each a sentence of its own in the UI.
CODES = (
    "not_a_folder",  # no such folder, or not a path StemDeck can use as one
    "network",  # a network path (\\host\share)
    "outside",  # outside the models folder, asked from another device
    "missing_files",  # no model.safetensors or no config.json in it
    "bad_config",  # config.json is not one of the three published sizes
    "bad_weights",  # model.safetensors is not a safetensors file
    # config.json is a published size, but model.safetensors is another size
    # or not a MuScriptor model at all
    "weights_mismatch",
)
MAX_PATH_CHARS = 1024


class WeightsError(ValueError):
    """The folder cannot be used. ``code`` is one of CODES; the message is a
    fixed sentence that never names the path."""

    def __init__(self, code: str) -> None:
        super().__init__(f"MuScriptor weights folder refused: {code}")
        self.code = code


@dataclass(frozen=True)
class Weights:
    """A folder that holds one of the three published MuScriptor models."""

    folder: Path
    size: str
    model_bytes: int
    config_bytes: int


def _named(value: object) -> Path:
    """The path ``value`` names, checked by name only (nothing on disk)."""
    if not isinstance(value, str):
        raise WeightsError("not_a_folder")
    text = value.strip()
    if not text or len(text) > MAX_PATH_CHARS or "\0" in text:
        raise WeightsError("not_a_folder")
    if _is_network(text):
        raise WeightsError("network")
    try:
        path = Path(text).expanduser()
    except RuntimeError:
        # expanduser with no home directory to expand to.
        raise WeightsError("not_a_folder") from None
    if not path.is_absolute():
        raise WeightsError("not_a_folder")
    if _is_network(path):
        raise WeightsError("network")
    return Path(os.path.normpath(path))


def _is_network(path: str | Path) -> bool:
    """Whether ``path`` is a network location: \\\\host\\share or
    //host/share, or the long form \\\\?\\UNC\\host\\share, by name or by its
    drive. A local long path (\\\\?\\C:\\...) is not."""
    text = str(path)
    for name in (text, os.path.splitdrive(text)[0]):
        if name.upper().startswith(("\\\\?\\UNC\\", "//?/UNC/")):
            return True
        if name.startswith(("\\\\?\\", "//?/")):
            continue
        if name.startswith(("\\\\", "//")):
            return True
    return False


def _inside(path: Path, root: Path | None) -> bool:
    return root is None or path.is_relative_to(root)


def _matches(header: dict, size: str) -> bool:
    """Whether the weights' header is the architecture of ``size``: the token
    embedding (card + 1 rows of dim, as LMModel builds it; "emb.0.weight" in
    the older layout the package still reads) and exactly num_layers
    transformer layers. A config.json of one size beside the weights of
    another would otherwise read as ready and fail every run, after loading
    the whole file."""
    arch = MUSCRIPTOR_SIZES[size]
    emb = header.get("emb.weight") or header.get("emb.0.weight")
    if not isinstance(emb, dict) or emb.get("shape") != [arch["card"] + 1, arch["dim"]]:
        return False
    layers = set()
    for name in header:
        parts = name.split(".")
        if len(parts) > 3 and parts[0] == "transformer" and parts[1] == "layers":
            if not parts[2].isdigit():
                return False
            layers.add(int(parts[2]))
    return layers == set(range(arch["num_layers"]))


def size_of_config(path: Path) -> str:
    """Which published model a config.json describes: "small", "medium" or
    "large". Raises WeightsError("bad_config")."""
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MUSCRIPTOR_CONFIG_MAX_BYTES + 1)
    except OSError:
        raise WeightsError("bad_config") from None
    if len(raw) > MUSCRIPTOR_CONFIG_MAX_BYTES:
        raise WeightsError("bad_config")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise WeightsError("bad_config") from None
    if not isinstance(data, dict):
        raise WeightsError("bad_config")
    fields = {}
    for key in ("dim", "num_heads", "num_layers", "card"):
        value = data.get(key)
        if isinstance(value, bool) or not isinstance(value, int):
            raise WeightsError("bad_config")
        fields[key] = value
    for size, architecture in MUSCRIPTOR_SIZES.items():
        if fields == architecture:
            return size
    raise WeightsError("bad_config")


def check(value: object, *, root: Path | None) -> Weights:
    """The weights in the folder ``value`` names, every rule of the module
    docstring checked. ``root`` None: any local folder. Raises WeightsError."""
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
    try:
        if not folder.is_dir():
            raise WeightsError("not_a_folder")
        model = folder / MUSCRIPTOR_WEIGHTS_FILE
        config = folder / MUSCRIPTOR_CONFIG_FILE
        if not model.is_file() or not config.is_file():
            raise WeightsError("missing_files")
        # A Hugging Face cache folder holds links into its blobs: allowed,
        # with the same root rule for where they lead.
        real_model, real_config = model.resolve(), config.resolve()
    except (OSError, RuntimeError):
        # Not ValueError: WeightsError is one, and the two above must stay.
        raise WeightsError("not_a_folder") from None
    if _is_network(real_model) or _is_network(real_config):
        raise WeightsError("network")
    if not _inside(real_model, real_root) or not _inside(real_config, real_root):
        raise WeightsError("outside")
    size = size_of_config(real_config)
    try:
        header, _metadata, _start, total = tensor_file.header_of(real_model)
    except (OSError, tensor_file.TensorFileError):
        raise WeightsError("bad_weights") from None
    if not header:
        raise WeightsError("bad_weights")
    if not _matches(header, size):
        # config.json names one size, the weights are another (or none).
        # Not bad_config: config.json is a published model, and saying it is
        # not would send the person to the wrong file.
        raise WeightsError("weights_mismatch")
    try:
        config_bytes = real_config.stat().st_size
    except OSError:
        raise WeightsError("bad_config") from None
    return Weights(folder=folder, size=size, model_bytes=total, config_bytes=config_bytes)
