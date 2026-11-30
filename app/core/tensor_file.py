"""Weights in the safetensors file format, read and written without pickle.

A model's weights kept as a safetensors file (https://huggingface.co/docs/
safetensors, Apache-2.0) load as tensors and nothing else: no object of the
file is ever constructed, so a file that is not what it claims is refused,
not run. The safetensors package itself is not in uv.lock, and the format is
small enough to read and write here (the desktop-update-gate skill):

    8 bytes   the header's length N, unsigned, little-endian
    N bytes   a JSON object: {name: {"dtype", "shape", "data_offsets":
              [begin, end]}, "__metadata__"?: {str: str}}, padded with
              spaces to a multiple of 8 bytes
    the rest  every tensor's bytes, little-endian, C order, at its offsets
              (counted from the end of the header), with no gap and no
              overlap

write() is deterministic: names in sorted order, the tensors packed in that
order, the header written with sorted keys and no spaces, so the same
tensors always give the same bytes (and so the same SHA-256). read() checks
everything the format promises before it makes a tensor of any of it.
read_mapped() does the same for a file too large to read into memory (the
MuScriptor weights a person brings, up to 5.47 GB): the tensors are views of
a read-only map of the file, file cache rather than this process's memory.
header_of() checks a file's header without its tensors.

Torch is imported only when a function is called: the server imports this
module without it.
"""

from __future__ import annotations

import json
import os
import struct
import sys
from pathlib import Path
from typing import Any

# The dtypes StemDeck writes and reads: (safetensors name, bytes per element).
# Only what the models here hold (MuScriptor's published weights are F32;
# BF16 is the other half-size type an export of them could use); any other
# is refused.
_DTYPES = {"F32": 4, "F16": 2, "BF16": 2, "I64": 8, "I32": 4, "BOOL": 1}
# A header this long is not a weights file (YourMT3+'s is about 60 KB, and
# MuScriptor's, a few hundred tensors, is of the same order).
MAX_HEADER_BYTES = 16 * 2**20


class TensorFileError(ValueError):
    """The file is not a safetensors file this module accepts."""


def _little_endian() -> None:
    # Every machine StemDeck ships for (x86-64, arm64) is little-endian; a
    # big-endian one would need every tensor byte-swapped, so it is refused.
    if sys.byteorder != "little":
        raise TensorFileError("a big-endian machine is not supported")


def _torch_dtypes():
    import torch

    return {
        "F32": torch.float32,
        "F16": torch.float16,
        "BF16": torch.bfloat16,
        "I64": torch.int64,
        "I32": torch.int32,
        "BOOL": torch.bool,
    }


def _name_of(dtype) -> str:
    for name, value in _torch_dtypes().items():
        if value == dtype:
            return name
    raise TensorFileError(f"dtype {dtype} is not supported")


def header_bytes(tensors: dict[str, Any], metadata: dict[str, str] | None = None) -> bytes:
    """The length prefix and padded JSON header for ``tensors`` (name to a
    torch tensor), in write()'s order."""
    header: dict[str, Any] = {}
    offset = 0
    for name in sorted(tensors):
        t = tensors[name]
        size = t.numel() * t.element_size()
        header[name] = {
            "dtype": _name_of(t.dtype),
            "shape": list(t.shape),
            "data_offsets": [offset, offset + size],
        }
        offset += size
    if metadata:
        if not all(isinstance(k, str) and isinstance(v, str) for k, v in metadata.items()):
            raise TensorFileError("metadata keys and values must be strings")
        header["__metadata__"] = dict(sorted(metadata.items()))
    raw = json.dumps(header, sort_keys=True, separators=(",", ":")).encode("utf-8")
    raw += b" " * (-len(raw) % 8)
    return struct.pack("<Q", len(raw)) + raw


def write(path: Path, tensors: dict[str, Any], metadata: dict[str, str] | None = None) -> None:
    """Write ``tensors`` to ``path``, flushed and synced before this returns
    (the caller renames it into place). Raises OSError or TensorFileError."""
    import torch

    _little_endian()
    if not tensors:
        raise TensorFileError("no tensors to write")
    with open(path, "wb") as handle:
        handle.write(header_bytes(tensors, metadata))
        for name in sorted(tensors):
            # The machine's own order is little-endian (_little_endian), so
            # the bytes in memory are the format's, in C order.
            # Its bytes as bytes: numpy has no bfloat16, so no .numpy() of it.
            t = tensors[name].detach().cpu().contiguous().reshape(-1)
            handle.write(t.view(torch.uint8).numpy().tobytes())
        handle.flush()
        os.fsync(handle.fileno())


def _no_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """A JSON object's keys, refused when one is given twice: json.loads
    would keep the last one and hide the first, so two entries could name
    one tensor and the file still pass every other check."""
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise TensorFileError("a name is given twice")
        out[key] = value
    return out


# The most digits a whole number in a header may have: every shape and
# offset of a real file fits a signed 64-bit integer (19 digits). A longer
# one is refused as it is read, before Python makes a big integer of it.
_MAX_INT_DIGITS = 19


def _small_int(text: str) -> int:
    if len(text.lstrip("-")) > _MAX_INT_DIGITS:
        raise TensorFileError("a number in the header is too long")
    return int(text)


def _parse_header(raw: bytes, body: int) -> tuple[dict[str, Any], dict[str, str]]:
    """(tensor entries, metadata) of the JSON header ``raw``, with ``body``
    bytes of tensor data after it, every promise of the format checked: a
    JSON object (opening with "{", as the format requires), no name twice,
    string metadata, known dtypes, whole non-negative shapes, offsets inside
    the data that match the shape, and the tensors covering the data
    exactly, with no gap and no overlap. Raises TensorFileError."""
    if not raw.startswith(b"{"):
        raise TensorFileError("header is not an object")
    try:
        header = json.loads(
            raw.decode("utf-8"), object_pairs_hook=_no_duplicates, parse_int=_small_int
        )
    except TensorFileError:
        raise
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise TensorFileError("header is not JSON") from exc
    if not isinstance(header, dict):
        raise TensorFileError("header is not an object")
    metadata = header.pop("__metadata__", {}) or {}
    if not isinstance(metadata, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in metadata.items()
    ):
        raise TensorFileError("bad metadata")
    spans = []
    for name, entry in header.items():
        if not name:
            raise TensorFileError("a tensor has no name")
        if not isinstance(entry, dict):
            raise TensorFileError(f"{name}: not an entry")
        dtype, shape, offsets = entry.get("dtype"), entry.get("shape"), entry.get("data_offsets")
        if dtype not in _DTYPES:
            raise TensorFileError(f"{name}: dtype {dtype!r} is not supported")
        if not isinstance(shape, list) or not all(
            isinstance(n, int) and not isinstance(n, bool) and n >= 0 for n in shape
        ):
            raise TensorFileError(f"{name}: bad shape")
        if (
            not isinstance(offsets, list)
            or len(offsets) != 2
            or not all(isinstance(n, int) and not isinstance(n, bool) for n in offsets)
        ):
            raise TensorFileError(f"{name}: bad offsets")
        begin, end = offsets
        if not 0 <= begin <= end <= body:
            raise TensorFileError(f"{name}: offsets do not fit its shape")
        # The byte count of the shape, stopped the moment it passes the
        # data there is: a crafted shape of many large numbers would
        # otherwise make one enormous product, digit by digit.
        size = _DTYPES[dtype]
        for n in shape:
            size *= n
            if size > body:
                raise TensorFileError(f"{name}: offsets do not fit its shape")
        if end - begin != size:
            raise TensorFileError(f"{name}: offsets do not fit its shape")
        spans.append((begin, end))
    spans.sort()
    at = 0
    for begin, end in spans:
        if begin != at:
            raise TensorFileError("tensors overlap or leave a gap")
        at = end
    if at != body:
        raise TensorFileError("bytes after the last tensor")
    return header, metadata


def _header_length(prefix: bytes | memoryview, total: int) -> int:
    """The header length the first 8 bytes give, checked against
    MAX_HEADER_BYTES and the file's ``total`` length."""
    if len(prefix) < 8:
        raise TensorFileError("too short")
    (length,) = struct.unpack("<Q", bytes(prefix[:8]))
    if length < 2 or length > MAX_HEADER_BYTES or 8 + length > total:
        raise TensorFileError("header length out of range")
    return length


def read_header(data: bytes | memoryview) -> tuple[dict[str, Any], dict[str, str], int]:
    """(tensor entries, metadata, where the tensor bytes start) of a file's
    bytes, every promise of the format checked. Raises TensorFileError."""
    length = _header_length(data[:8], len(data))
    start = 8 + length
    header, metadata = _parse_header(bytes(data[8:start]), len(data) - start)
    return header, metadata, start


def _open_header(handle) -> tuple[dict[str, Any], dict[str, str], int, int]:
    """header_of for a file already open for reading."""
    total = os.fstat(handle.fileno()).st_size
    length = _header_length(handle.read(8), total)
    raw = handle.read(length)
    if len(raw) != length:
        raise TensorFileError("the file changed while it was read")
    start = 8 + length
    header, metadata = _parse_header(raw, total - start)
    return header, metadata, start, total


def header_of(path: Path) -> tuple[dict[str, Any], dict[str, str], int, int]:
    """(tensor entries, metadata, where the tensor bytes start, the file's
    size) of the file at ``path``, every promise of the format checked
    against its size, reading the first 8 bytes and the header only (at most
    MAX_HEADER_BYTES), never the tensors. For a file a person points
    StemDeck at, checked before anything loads it. Raises OSError or
    TensorFileError."""
    with open(path, "rb") as handle:
        return _open_header(handle)


def read(path: Path) -> tuple[dict[str, Any], dict[str, str]]:
    """({name: tensor}, metadata) of the file at ``path``: each tensor a
    copy in its own memory, on the CPU. Raises OSError or TensorFileError."""
    import torch

    _little_endian()
    data = Path(path).read_bytes()
    header, metadata, start = read_header(data)
    dtypes = _torch_dtypes()
    out: dict[str, Any] = {}
    for name, entry in header.items():
        begin, end = entry["data_offsets"]
        dtype = dtypes[entry["dtype"]]
        if end == begin:
            out[name] = torch.empty(entry["shape"], dtype=dtype)
            continue
        chunk = bytearray(data[start + begin : start + end])
        out[name] = torch.frombuffer(chunk, dtype=dtype).reshape(entry["shape"])
    return out, metadata


def read_mapped(path: Path) -> tuple[dict[str, Any], dict[str, str]]:
    """({name: tensor}, metadata) of the file at ``path``, each tensor a
    view of a read-only map of the file (mmap ACCESS_READ), on the CPU.

    Memory: the mapped pages are the operating system's file cache, read
    when a tensor is first touched and dropped again under pressure; they
    are not this process's private memory and are not charged against the
    commit limit (the page file on Windows). Loading into a model copies
    each tensor into the model's own memory, so while it loads the weights
    are in two places, the model and the file cache, and only the model's
    copy is this process's. A copy-on-write map (ACCESS_COPY, FILE_MAP_COPY
    on Windows) would instead charge the whole file to the commit limit at
    once, which on a computer with a capped page file fails the 5.47 GB
    model (WinError 1455) before anything is read.

    The tensors are read-only memory: they are for copying into a model
    (load_state_dict) and nothing else, and a write to one is an access
    violation, never a change to the file.

    The header is checked first (as header_of), against the size of the
    file as it was opened, and the map must be that size. A tensor whose
    bytes are not aligned to its element size (the format pads the header
    to 8 bytes, so a file the safetensors package wrote has none) is copied
    out instead of viewed. The map stays open while any tensor uses it.
    Raises OSError or TensorFileError."""
    import mmap
    import warnings

    import torch

    _little_endian()
    with open(path, "rb") as handle:
        header, metadata, start, total = _open_header(handle)
        if not header:
            raise TensorFileError("no tensors")
        mapped = mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ)
    if len(mapped) != total:
        mapped.close()
        raise TensorFileError("the file changed while it was read")
    dtypes = _torch_dtypes()
    out: dict[str, Any] = {}
    for name, entry in header.items():
        begin, end = entry["data_offsets"]
        dtype = dtypes[entry["dtype"]]
        if end == begin:
            out[name] = torch.empty(entry["shape"], dtype=dtype)
            continue
        size = _DTYPES[entry["dtype"]]
        with warnings.catch_warnings():
            # torch warns that the buffer is read-only, which is the point:
            # these tensors are only read (the docstring).
            warnings.filterwarnings(
                "ignore", message="The given buffer is not writable", category=UserWarning
            )
            tensor = torch.frombuffer(
                mapped, dtype=dtype, count=(end - begin) // size, offset=start + begin
            ).reshape(entry["shape"])
        if (start + begin) % size:
            tensor = tensor.clone()
        out[name] = tensor
    return out, metadata
