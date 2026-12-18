"""DeFormer: where its vendored code is, and how the worker imports it.

The code is Meta's DeFormer (CC BY-NC 4.0), vendored in app/_vendor/deformer
(its NOTICE says what is there, from which commit, and what was changed). The
weights are the person's own download, never StemDeck's: settings keep the
folder they chose (app/core/deformer_weights.py checks it), and the separation
worker gets the checked file's path in its request line
(stem_models.deformer_worker_spec). Nothing here reads settings.

Importing this module imports neither torch nor the vendored code: the
server reads VENDOR_DIR to know whether the code is installed. Only the
separation worker calls import_inference(), which puts the vendored src/
first on sys.path, as the MIDI worker does for its engines.

The rest is the worker's DeFormer pass, short of the protocol lines
(demucs_worker._deformer_pass says those):

- weights_file() reads the request's description of the file and refuses
  one whose size or SHA-256 is not the registry's pin, so torch.load only
  ever reads the published bytes.
- check_file() compares the file on disk with that description on every
  job (size and modification time) and hashes it the first time.
- load() builds the model on the CPU, in eval mode, through the vendored
  load_model (weights_only, config checked field by field).
- separate() runs the vendored overlap-add over the whole song, keeping
  only the native slots the plan's stems need (six for all five stems:
  guitar is ac_guitar + e_guitar), or all twelve with keep_native.
- to_classic() makes StemDeck's stems of those slots
  (stem_models.NATIVE_TO_CLASSIC); "other" stays the residual,
  stem_plan.assemble's.

Every failure is DeFormerError with one of FAILURE_CODES; the worker says it
as "deformer failed: <model id>: <code>" on its last line, and the parent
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

VENDOR_DIR = Path(__file__).resolve().parent.parent / "_vendor" / "deformer"
SRC_DIR = VENDOR_DIR / "src"
MANIFEST_PATH = VENDOR_DIR / "manifest.json"
# The one file the registry looks for to call the code installed.
INFERENCE_FILE = SRC_DIR / "deformer" / "inference.py"


def manifest() -> dict:
    """manifest.json, or {} when it cannot be read."""
    try:
        data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def vendor_id() -> str | None:
    """A short id of the exact vendored files (manifest.json's id)."""
    value = manifest().get("id")
    return value if isinstance(value, str) else None


def import_inference() -> ModuleType:
    """The vendored deformer.inference module. Puts SRC_DIR first on
    sys.path, imports it, and checks that every module of the "deformer"
    package came from SRC_DIR: an installed package of the same name would
    otherwise run in its place without a word. Imports torch. Raises
    ImportError when the check fails."""
    src = str(SRC_DIR)
    if src in sys.path:
        sys.path.remove(src)
    sys.path.insert(0, src)
    import importlib

    module = importlib.import_module("deformer.inference")
    root = SRC_DIR.resolve()
    for name, mod in list(sys.modules.items()):
        if mod is None or name.split(".")[0] != "deformer":
            continue
        where = getattr(mod, "__file__", None)
        if where is None or not Path(where).resolve().is_relative_to(root):
            raise ImportError(f"{name} was not imported from the vendored DeFormer")
    return module


# ── the worker's pass ──

# The reasons a DeFormer pass fails, closed. The worker says one of them; the
# parent adds "crashed" and "stalled" for a worker that ended during the pass
# without saying why (separate.py). Each is a stand-in record's code
# (Job.stem_model_fallbacks).
FAILURE_CODES = frozenset(
    {
        "weights_missing",  # the request names no file, or the file is gone
        "weights_bad",  # not the file the request names, or not a DeFormer checkpoint
        "oom",  # out of memory, on the GPU or the computer
        "unsupported_device",  # not a CPU or an NVIDIA/ROCm GPU (MPS: its STFT is unverified)
        "non_finite",  # it gave samples that are not numbers
        "run_failed",  # anything else while loading or running it
    }
)
# Where DeFormer runs. resolve() never plans it on MPS; the worker refuses
# anything else too, so it never runs where it was not meant to.
SUPPORTED_DEVICES = frozenset({"cpu", "cuda"})
# The audio StemDeck hands it: the model's own rate and channels, so the
# vendored separator neither resamples nor mixes down.
SAMPLE_RATE = 44100
CHANNELS = 2
# The overlap between windows, a StemDeck constant (not a setting): the
# upstream separator's default. One window per batch keeps a GPU's memory to
# one window's twelve slots, and gives one progress line per 4 s of audio.
OVERLAP = 0.5
BATCH_SIZE = 1


class DeFormerError(Exception):
    """A DeFormer pass could not load or run. ``code`` is one of
    FAILURE_CODES; the message is for the log only and never holds a path."""

    def __init__(self, code: str, message: str = "") -> None:
        if code not in FAILURE_CODES:
            raise ValueError("not a DeFormer failure code")
        super().__init__(message or code)
        self.code = code


@dataclass(frozen=True)
class WeightsFile:
    """The weights file of one DeFormer, as the worker's request names it
    (stem_models.deformer_worker_spec): what it must still be on disk."""

    model_id: str
    path: Path
    size: int
    sha256: str
    mtime_ns: int


def _plain_int(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def weights_file(model_id: str, raw: object) -> WeightsFile:
    """The request's "deformer_files" entry of ``model_id``. DeFormerError
    "weights_missing" when it does not describe a file, "weights_bad" when
    its size or SHA-256 is not the registry's pin for that model: the parent
    copies the pin, so this only guards against a torn request, and keeps
    torch.load to the published bytes whatever the request says."""
    model = stem_models.MODELS.get(model_id)
    if model is None or model.engine != "deformer" or model.brought is None:
        raise DeFormerError("run_failed", "not a DeFormer model")
    if not isinstance(raw, Mapping):
        raise DeFormerError("weights_missing", "the request does not describe its weights file")
    path, sha = raw.get("path"), raw.get("sha256")
    size, mtime_ns = _plain_int(raw.get("size")), _plain_int(raw.get("mtime_ns"))
    if not isinstance(path, str) or not path or "\x00" in path or size is None or mtime_ns is None:
        raise DeFormerError("weights_missing", "the request does not describe its weights file")
    if sha != model.brought.sha256 or size != model.brought.size:
        raise DeFormerError(
            "weights_bad", "the request names other weights than the published file"
        )
    return WeightsFile(model_id, Path(path), size, sha, mtime_ns)


# The files this process hashed, by everything that named them: hashed once,
# then only their size and modification time are compared again.
_verified: set[tuple[str, str, int, int]] = set()


def check_file(file: WeightsFile) -> None:
    """DeFormerError unless the file is still the one ``file`` names: there
    ("weights_missing"), its size and modification time now, and its SHA-256
    the first time this process reads it ("weights_bad")."""
    from app.core.model_download import file_matches

    try:
        st = os.stat(file.path)
    except OSError:
        raise DeFormerError("weights_missing", "the weights file is gone") from None
    if st.st_size != file.size or st.st_mtime_ns != file.mtime_ns:
        raise DeFormerError("weights_bad", "the weights file is not the size or age checked")
    key = (str(file.path), file.sha256, file.size, file.mtime_ns)
    if key in _verified:
        return
    if not file_matches(file.path, file.sha256, file.size):
        raise DeFormerError("weights_bad", "the weights file's SHA-256 is not the published one")
    _verified.add(key)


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


def load(file: WeightsFile) -> Any:
    """DeFormer from ``file`` (check_file passed), on the CPU, in eval mode.
    DeFormerError: "weights_bad" for a file the vendored loader refuses or
    cannot read as a checkpoint, "oom", "weights_missing" when it cannot be
    opened, "run_failed" when the vendored code cannot be imported."""
    try:
        inference = import_inference()
    except Exception as e:  # noqa: BLE001 -- an install without the code: one code
        raise DeFormerError(
            "run_failed", f"the DeFormer code cannot be imported ({type(e).__name__})"
        ) from e
    try:
        return inference.load_model(file.path, "cpu")
    except inference.CheckpointError as e:
        raise DeFormerError("weights_bad", f"the checkpoint is refused ({e.code})") from e
    except OSError as e:
        # Its words name the path: the type only.
        raise DeFormerError(
            "weights_missing", f"the weights file cannot be read ({type(e).__name__})"
        ) from e
    except Exception as e:  # noqa: BLE001 -- unpickling and the like: not a checkpoint
        if is_oom(e):
            raise DeFormerError("oom", "out of memory while loading the weights") from e
        raise DeFormerError(
            "weights_bad", f"the weights file does not read as a checkpoint ({type(e).__name__})"
        ) from e


def natives_for(stems: Sequence[str], keep_native: bool = False) -> tuple[str, ...]:
    """The native slots the classic ``stems`` are made of, in the model's
    order; all twelve with ``keep_native``."""
    if keep_native:
        return stem_models.DEFORMER_NATIVE
    wanted = set(stems)
    return tuple(
        name
        for name in stem_models.DEFORMER_NATIVE
        if stem_models.NATIVE_TO_CLASSIC.get(name) in wanted
    )


def to_classic(native: Mapping[str, Any], stems: Sequence[str]) -> dict[str, Any]:
    """StemDeck's ``stems`` from DeFormer's native slots: each the slot of its
    name, guitar the plain sum ac_guitar + e_guitar (float32, no gain; a peak
    over full scale is the shared scale's to fix at the write). A slot that
    makes no stem (wind, keys, ...) stays in "other", the residual."""
    out: dict[str, Any] = {}
    for stem in stems:
        parts = [native[n] for n, c in stem_models.NATIVE_TO_CLASSIC.items() if c == stem]
        if not parts:
            raise ValueError(f"no DeFormer slot makes {stem}")
        audio = parts[0]
        for part in parts[1:]:
            audio = audio + part
        out[stem] = audio
    return out


def separate(
    model: Any,
    wav: Any,
    device: str,
    names: Sequence[str],
    progress: Callable[[int], None] | None = None,
) -> dict[str, Any]:
    """The native slots ``names`` of ``wav`` (channels x samples, 44.1 kHz
    stereo, float) from ``model``, already on ``device``: each the shape of
    ``wav``, float32, on the CPU. Only those slots are accumulated. bf16 in
    the model's body on a CUDA GPU only, fp32 everywhere else. ``progress``
    gets 0..100 after every batch of windows, the same number again when a
    batch does not move it, so the parent hears from the worker once per
    window whatever the song's length."""
    inference = import_inference()

    def on_progress(done: int, total: int) -> None:
        if progress is not None:
            progress(min(100, done * 100 // max(1, total)))

    return inference.separate(
        model,
        wav,
        stems=list(names),
        overlap=OVERLAP,
        batch_size=BATCH_SIZE,
        bf16=device == "cuda",
        on_progress=on_progress,
    )
