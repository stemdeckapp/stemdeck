"""Stem Fission: where its vendored code is, and the worker's pass with it.

The code is Meta's Stem Fission (MIT), vendored in app/_vendor/stem_fission
(its NOTICE says what is there, from which commit, and what was changed). The
weights are StemDeck's own download (Settings, Models): the server checks them
and hands the worker their folder in the request line
(stem_models.stem_fission_worker_spec). Nothing here reads settings, and
nothing here downloads.

Importing this module imports neither torch nor the vendored code: the server
reads ENTRY to know whether the code is installed. Only the separation worker
calls import_pipeline(), which puts the vendored src/ first on sys.path.

The rest is the worker's Stem Fission pass, short of the protocol lines
(demucs_worker._stem_fission_pass says those):

- weights_set() reads the request's description of the files and refuses one
  whose names, sizes or SHA-256 are not the registry's pins, so torch.load only
  ever reads the published bytes. check_files() compares the files on disk
  with it on every job (size and modification time) and hashes each the first
  time.
- load() builds the model on the CPU, in eval mode, through the vendored
  StemSeparator, with only the separators the plan's stems need (v1-Large has
  one network per stem on one shared encoder, so a vocals only job loads and
  runs a third of them). bf16 on a CUDA worker, float32 anywhere else.
- separate() runs the vendored song loop unchanged (8 s chunks, cross-faded,
  the fixed "medium" preset) and says one percentage per chunk. The vendored
  loop keeps its summed result for the whole song in system memory.
- to_device() and release() move the model to the card for the pass and back
  to the processor with the card's cache emptied after it.

Every failure is StemFissionError with one of FAILURE_CODES; the worker says it
as "stem_fission failed: <model id>: <code>" on its last line, and the parent
separates that model's stems with HT Demucs 6 stems instead.
"""

from __future__ import annotations

import json
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any

from app.core import stem_models

VENDOR_DIR = Path(__file__).resolve().parent.parent / "_vendor" / "stem_fission"
SRC_DIR = VENDOR_DIR / "src"
MANIFEST_PATH = VENDOR_DIR / "manifest.json"
# The one file the registry looks for to call the code installed
# (stem_models.STEM_FISSION_CODE says the same path; a test keeps them equal).
ENTRY = SRC_DIR / "stem_fission" / "pipeline.py"

# The released model each registry id runs.
UPSTREAM = {"stem_fission_small": "v1-Small", "stem_fission_large": "v1-Large"}
# The preset, fixed for both: "medium" is upstream's default for v1-Small, and
# for v1-Large 6 times faster than its own default ("highest").
QUALITY = "medium"
# The audio StemDeck hands it: the model's own rate and channels.
SAMPLE_RATE = 44100
CHANNELS = 2
# Where it runs. resolve() never plans it on MPS (stem_models.fits); the worker
# refuses anything else too, so it never runs where it was not meant to.
SUPPORTED_DEVICES = frozenset({"cpu", "cuda"})

# The reasons a pass fails, closed. The worker says one of them; the parent adds
# "crashed" and "stalled" for a worker that ended during the pass without
# saying why (separate.py). Each is a stand-in record's code
# (Job.stem_model_fallbacks).
FAILURE_CODES = frozenset(
    {
        "weights_missing",  # the request names no files, or one is gone
        "weights_bad",  # not the files the request names, or not a checkpoint
        "oom",  # out of memory, on the GPU or the computer
        "unsupported_device",  # not a CPU or an NVIDIA/ROCm GPU (MPS: its STFT is unverified)
        "unsupported_audio",  # not 44.1 kHz stereo
        "non_finite",  # it gave samples that are not numbers
        "run_failed",  # anything else while loading or running it
    }
)


class StemFissionError(Exception):
    """A Stem Fission pass could not load or run. ``code`` is one of
    FAILURE_CODES; the message is for the log only and never holds a path."""

    def __init__(self, code: str, message: str = "") -> None:
        if code not in FAILURE_CODES:
            raise ValueError("not a Stem Fission failure code")
        super().__init__(message or code)
        self.code = code


def manifest() -> dict:
    """manifest.json, or {} when it cannot be read."""
    try:
        data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def import_pipeline() -> ModuleType:
    """The vendored stem_fission.pipeline module. Puts SRC_DIR first on
    sys.path, imports it, and checks that every module of the "stem_fission"
    package came from SRC_DIR: an installed package of the same name would
    otherwise run in its place without a word. Imports torch. Raises
    ImportError when the check fails."""
    src = str(SRC_DIR)
    if src in sys.path:
        sys.path.remove(src)
    sys.path.insert(0, src)
    import importlib

    module = importlib.import_module("stem_fission.pipeline")
    root = SRC_DIR.resolve()
    for name, mod in list(sys.modules.items()):
        if mod is None or name.split(".")[0] != "stem_fission":
            continue
        where = getattr(mod, "__file__", None)
        if where is None or not Path(where).resolve().is_relative_to(root):
            raise ImportError(f"{name} was not imported from the vendored Stem Fission")
    return module


def is_oom(e: BaseException) -> bool:
    """Whether ``e`` is running out of memory: torch's CUDA one, a
    MemoryError, or a RuntimeError in the words torch uses for a GPU (CUDA or
    HIP) or the CPU allocator."""
    if isinstance(e, MemoryError) or type(e).__name__ == "OutOfMemoryError":
        return True
    if not isinstance(e, RuntimeError):
        return False
    text = str(e).lower()
    return "out of memory" in text or "not enough memory" in text


# ── the request's description of the weights ──


@dataclass(frozen=True)
class WeightsSet:
    """The weights of one Stem Fission model, as the worker's request names
    them (stem_models.stem_fission_worker_spec): what each must still be on
    disk. ``files`` is (file name, size, sha256, mtime_ns) per file."""

    model_id: str
    folder: Path
    files: tuple[tuple[str, int, str, int], ...]

    @property
    def token(self) -> str:
        """Names the bytes: changes when any file's SHA-256 does."""
        return "|".join(sha for _, _, sha, _ in self.files)


def _plain_int(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def weights_set(model_id: str, raw: object) -> WeightsSet:
    """The request's "stem_fission_files" entry of ``model_id``.
    StemFissionError "weights_missing" when it does not describe the files,
    "weights_bad" when a name, size or SHA-256 is not the registry's pin: the
    parent copies the pins, so this only guards against a torn request, and
    keeps torch.load to the published bytes whatever the request says."""
    model = stem_models.MODELS.get(model_id)
    if model is None or model.engine != "stem_fission" or model_id not in UPSTREAM:
        raise StemFissionError("run_failed", "not a Stem Fission model")
    if not isinstance(raw, Mapping):
        raise StemFissionError("weights_missing", "the request does not describe its weights")
    folder, entries = raw.get("dir"), raw.get("files")
    if (
        not isinstance(folder, str)
        or not folder
        or "\x00" in folder
        or not isinstance(entries, Mapping)
    ):
        raise StemFissionError("weights_missing", "the request does not describe its weights")
    pins = {f.relpath.rsplit("/", 1)[-1]: f for f in model.files}
    if set(entries) != set(pins):
        raise StemFissionError("weights_bad", "the request names other files than the published")
    out = []
    for name in sorted(pins):
        entry = entries[name]
        if not isinstance(entry, Mapping):
            raise StemFissionError("weights_missing", "the request does not describe its weights")
        size, mtime_ns = _plain_int(entry.get("size")), _plain_int(entry.get("mtime_ns"))
        if size is None or mtime_ns is None:
            raise StemFissionError("weights_missing", "the request does not describe its weights")
        if entry.get("sha256") != pins[name].sha256 or size != pins[name].size:
            raise StemFissionError("weights_bad", "the request names other weights than published")
        out.append((name, size, pins[name].sha256, mtime_ns))
    return WeightsSet(model_id, Path(folder), tuple(out))


# The files this process hashed, by everything that named them: hashed once,
# then only their size and modification time are compared again.
_verified: set[tuple[str, str, int, int]] = set()


def check_files(weights: WeightsSet) -> None:
    """StemFissionError unless every file is still the one ``weights`` names:
    there ("weights_missing"), its size and modification time now, and its
    SHA-256 the first time this process reads it ("weights_bad")."""
    from app.core.model_download import file_matches

    for name, size, sha256, mtime_ns in weights.files:
        path = weights.folder / name
        try:
            st = os.stat(path)
        except OSError:
            raise StemFissionError("weights_missing", "a weights file is gone") from None
        if st.st_size != size or st.st_mtime_ns != mtime_ns:
            raise StemFissionError("weights_bad", "a weights file is not the size or age checked")
        key = (str(path), sha256, size, mtime_ns)
        if key in _verified:
            continue
        if not file_matches(path, sha256, size):
            raise StemFissionError("weights_bad", "a weights file's SHA-256 is not the published")
        _verified.add(key)


# ── load, move, run ──


def load(weights: WeightsSet, stems: Sequence[str], device: str) -> Any:
    """The vendored StemSeparator for ``weights`` (check_files passed) on the
    CPU, in eval mode, with the separators ``stems`` need. Weights are bf16 for
    a CUDA worker and float32 otherwise, as upstream. StemFissionError:
    "weights_bad" for a file torch refuses, "oom", "weights_missing" when it
    cannot be opened, "run_failed" when the vendored code cannot be imported."""
    try:
        pipeline = import_pipeline()
        import torch
    except Exception as e:  # noqa: BLE001 -- an install without the code: one code
        raise StemFissionError(
            "run_failed", f"the Stem Fission code cannot be imported ({type(e).__name__})"
        ) from e
    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    try:
        return pipeline.StemSeparator.from_pretrained(
            UPSTREAM[weights.model_id],
            stems=tuple(stems),
            quality=QUALITY,
            device="cpu",
            dtype=dtype,
            weights_dir=weights.folder,
        )
    except OSError as e:
        # Its words name the path: the type only.
        raise StemFissionError(
            "weights_missing", f"a weights file cannot be read ({type(e).__name__})"
        ) from e
    except Exception as e:  # noqa: BLE001 -- unpickling and the like: not a checkpoint
        if is_oom(e):
            raise StemFissionError("oom", "out of memory while loading the weights") from e
        raise StemFissionError(
            "weights_bad", f"a weights file does not read as a checkpoint ({type(e).__name__})"
        ) from e


def _modules(separator: Any) -> list[Any]:
    return [separator.encoder, *separator.separators.values()]


def to_device(separator: Any, device: str) -> None:
    """Move every network of ``separator`` to ``device``."""
    for module in _modules(separator):
        module.to(device)


def release(separator: Any, device: str) -> None:
    """Move ``separator`` back to the CPU and give the card's cache back, so
    the next pass's model has the card to itself."""
    for module in _modules(separator):
        module.to("cpu")
    if device == "cuda":
        import torch

        torch.cuda.empty_cache()


def chunk_count(separator: Any, samples: int, chunk_length: int) -> int:
    """How many chunks the vendored song loop runs for ``samples`` samples:
    the same arithmetic as StemSeparator._separate_song's list of starts."""
    hop = chunk_length // separator.overlap
    margin = chunk_length - hop
    if separator.extend_edges:
        padding = margin if samples > 2 * margin else 0
        return len(range(0, padding + samples, hop))
    last = max(0, samples - chunk_length)
    return len([*range(0, last, hop), last])


def separate(
    separator: Any,
    wav: Any,
    device: str,
    progress: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """The stems ``separator`` was loaded for, from ``wav`` (channels x
    samples, 44.1 kHz stereo, float, on the CPU), the networks already on
    ``device``: each the shape of ``wav``, float32, on the CPU. ``progress``
    gets 0..100 after every chunk (8 s of audio, cross-faded), so the parent
    hears from the worker once per chunk whatever the song's length.

    The vendored song loop runs unchanged; each chunk is counted by wrapping
    its per chunk call, and the card is waited for before the count is said,
    so a percentage is a chunk that is done."""
    pipeline = import_pipeline()
    import torch

    total = max(1, chunk_count(separator, wav.shape[-1], pipeline.CHUNK_LENGTH))
    done = 0
    real_chunk = separator._separate_chunk

    def counted(chunk: Any) -> Any:
        nonlocal done
        out = real_chunk(chunk)
        if device == "cuda":
            torch.cuda.synchronize()
        done += 1
        if progress is not None:
            progress(min(100, done * 100 // total))
        return out

    separator._separate_chunk = counted
    try:
        return separator.separate(wav, SAMPLE_RATE)
    finally:
        # Back to the class's own method, so a held model is never left
        # counting for a pass that ended.
        del separator._separate_chunk
