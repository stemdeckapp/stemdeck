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
- With keep_native the twelve slots of a whole song are summed into a file
  in the job folder (DiskAccumulator), not into memory: twelve slots of a
  ten-minute song are 2.5 GB. parts_of() names the eight slots kept as part
  files (stem_models.NATIVE_TO_PART), and to_pcm16() makes the 16-bit
  samples the worker writes them with, so each family adds up to its parent
  exactly (demucs_worker._write_with_parts).

Every failure is DeFormerError with one of FAILURE_CODES; the worker says it
as "deformer failed: <model id>: <code>" on its last line, and the parent
separates that model's stems with HT Demucs 6 stems instead.
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import sys
import threading
import uuid
import weakref
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any

from app.core import memory, stem_models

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
        "low_memory",  # not started: this computer's memory is too small or too full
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
# How many slots the decoder holds at once. All of them together need more than
# a 24 GB card has; three need less than the De-Mix before them, so fewer would
# save nothing, and the result is the same either way.
SLOT_GROUP = 3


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


# GPU memory a DeFormer pass leaves to the desktop and other programs.
GPU_HEADROOM_BYTES = 1024 * 1024 * 1024
_MIB = 1024 * 1024


def _require(have: int | None, need: int | None, what: str) -> None:
    if have is None or need is None or have < need:
        got = "an unknown amount" if have is None else f"{have} MiB"
        raise DeFormerError("low_memory", f"it needs {need} MiB of {what}, there is {got}")


# How often a running pass looks at the memory.
WATCH_SECONDS = 0.5


def over_memory(ram_limit_mb: int | None) -> str | None:
    """Why a running pass has to stop for memory, or None: less than the
    reserve is free, or this process holds more than the person's limit."""
    free = memory.available_ram_mb()
    if free is not None and free < stem_models.DEFORMER_RAM_RESERVE_MB:
        return f"only {free} MiB of system memory is free"
    if ram_limit_mb is None:
        return None
    held = memory.process_memory_mb()
    if held is not None and held > ram_limit_mb:
        return f"it holds {held} MiB, over the limit of {ram_limit_mb} MiB"
    return None


@contextmanager
def _watched(ram_limit_mb: int | None, on_over: Callable[[str], None]) -> Iterator[None]:
    """Calls ``on_over`` once, from a thread of its own, when the pass inside
    has to stop (over_memory). One window of the model runs for minutes on a
    CPU, so nothing inside the pass could look often enough."""
    done = threading.Event()

    def watch() -> None:
        while not done.wait(WATCH_SECONDS):
            why = over_memory(ram_limit_mb)
            if why is not None:
                on_over(why)
                return

    thread = threading.Thread(target=watch, name="deformer-memory", daemon=True)
    thread.start()
    try:
        yield
    finally:
        done.set()
        thread.join()


@contextmanager
def memory_limit(
    model_id: str,
    device: str,
    policy: stem_models.DeformerPolicy,
    on_over: Callable[[str], None],
) -> Iterator[None]:
    """Holds one DeFormer pass to this computer's memory and to ``policy``,
    the person's own choice, which only narrows it. Entered before the model is
    loaded: DeFormerError "low_memory" when the total is under the registry's
    minimum (unknown counts as under), so a plan the server did not make (a
    fill, a re-extract) cannot pass it either, or when what is free is clearly
    too little; "unsupported_device" on the CPU unless the person turned that
    on. On a cuda GPU it also caps what this process may allocate to what is
    free now less GPU_HEADROOM_BYTES, or to the person's limit when lower, so
    a pass that needs more raises out of memory instead of spilling into system
    memory and freezing the computer. The cap is lifted on the way out. While
    the pass runs, ``on_over`` is called when it has to stop (over_memory)."""
    model = stem_models.MODELS[model_id]
    if device != "cuda":
        if not policy.cpu:
            raise DeFormerError("unsupported_device", "running it on the processor is turned off")
        _require(memory.total_ram_mb(), model.min_ram_mb, "system memory")
        # Unknown free memory (macOS) is refused: no reserve could be kept.
        _require(memory.available_ram_mb(), model.min_free_ram_mb, "free system memory")
        if policy.ram_limit_mb is not None:
            _require(policy.ram_limit_mb, model.min_free_ram_mb, "allowed system memory")
        with _watched(policy.ram_limit_mb, on_over):
            yield
        return
    import torch

    try:
        torch.cuda.empty_cache()
        free_bytes, total_bytes = torch.cuda.mem_get_info()
    except Exception as e:  # noqa: BLE001 -- unknown memory is not enough
        raise DeFormerError(
            "low_memory", f"the GPU does not say how much memory it has ({type(e).__name__})"
        ) from e
    _require(total_bytes // _MIB, model.min_vram_mb, "GPU memory")
    _require(free_bytes // _MIB, model.min_free_vram_mb, "free GPU memory")
    allowed = free_bytes + torch.cuda.memory_reserved() - GPU_HEADROOM_BYTES
    if policy.vram_limit_mb is not None:
        _require(policy.vram_limit_mb, model.min_free_vram_mb, "allowed GPU memory")
        allowed = min(allowed, policy.vram_limit_mb * _MIB)
    free_ram = memory.available_ram_mb()
    if free_ram is not None:
        _require(free_ram, stem_models.DEFORMER_RAM_RESERVE_MB, "free system memory")
    read = getattr(torch.cuda, "get_per_process_memory_fraction", None)
    previous = read() if read is not None else 1.0
    torch.cuda.set_per_process_memory_fraction(max(0.0, min(1.0, allowed / total_bytes)))
    try:
        with _watched(policy.ram_limit_mb, on_over):
            yield
    finally:
        torch.cuda.set_per_process_memory_fraction(previous)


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
    accumulator: Any = None,
) -> dict[str, Any]:
    """The native slots ``names`` of ``wav`` (channels x samples, 44.1 kHz
    stereo, float) from ``model``, already on ``device``: each the shape of
    ``wav``, float32, on the CPU. Only those slots are accumulated, into
    ``accumulator`` when given (DiskAccumulator.open's tensor: the slots are
    then views of that file), else into memory. bf16 in the model's body on a
    CUDA GPU only, fp32 everywhere else. ``progress`` gets 0..100 after every
    batch of windows, the same number again when a batch does not move it, so
    the parent hears from the worker once per window whatever the song's
    length."""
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
        accumulator=accumulator,
        slot_group=SLOT_GROUP,
    )


# ── the parts (app.core.stem_parts), with keep_native ──

# The file a pass that keeps its native slots sums them into, in the job
# folder: a dot name, a random hex and ".tmp". Removed by the worker once the
# stems are written, by the parent after a worker that failed or was stopped
# (separate.py), and at startup if the process died first
# (collect.sweep_crash_leftovers). Nothing a song keeps has such a name.
ACCUMULATOR_PREFIX = ".deformer-acc-"
ACCUMULATOR_RE = re.compile(r"\.deformer-acc-[0-9a-f]{32}\.tmp\Z")
# Left free on the disk beside the accumulator and every WAV the job writes,
# so keeping the parts never fills the disk the song's own stems need.
ACCUMULATOR_MARGIN_BYTES = 256 * 1024 * 1024
# Bytes per sample of the accumulator (float32) and of a stem file (16-bit).
_FLOAT_BYTES = 4
_PCM16_BYTES = 2
# Zeros written per call where the file system offers no way to reserve
# space (macOS): a file only extended would be sparse, and a full disk would
# then stop the worker mid-pass with a bus error instead of an OSError here.
_ZERO_CHUNK_BYTES = 16 * 1024 * 1024
# 16-bit full scale, as demucs.audio.i16_pcm writes it.
PCM16_FULL = 2**15 - 1


class NoRoom(Exception):
    """The disk cannot hold the accumulator beside what the job writes: the
    job makes the classic stems only."""


def wav_bytes(samples: int, channels: int, files: int) -> int:
    """What ``files`` 16-bit WAVs of ``samples`` x ``channels`` take."""
    return samples * channels * _PCM16_BYTES * files


def _reserve(path: Path, size: int) -> None:
    """Create ``path`` holding ``size`` bytes of zeros, its space taken on the
    disk now, so running out of it is an OSError here and never a fault in the
    middle of a pass. Linux reserves it (posix_fallocate); NTFS takes the
    clusters when a file is extended; elsewhere the zeros are written."""
    with open(path, "xb") as f:
        if hasattr(os, "posix_fallocate"):
            os.posix_fallocate(f.fileno(), 0, size)
        elif sys.platform == "win32":
            f.truncate(size)
        else:
            chunk = bytes(min(_ZERO_CHUNK_BYTES, size))
            left = size
            while left > 0:
                f.write(chunk[: min(left, len(chunk))])
                left -= len(chunk)
            f.flush()
            os.fsync(f.fileno())


class DiskAccumulator:
    """A float32 file of zeros in ``folder`` for one pass's native slots, as
    a tensor (np.memmap under torch.from_numpy). The slots the pass returns
    are views of it, so nothing of it is in memory but the pages in use.

    open() once; close() after every view is gone. On Windows a file still
    mapped cannot be removed: close() then says False, and the parent removes
    it once the worker has exited."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.path: Path | None = None
        self._array: Any = None
        self._tensor: Any = None
        self._mapped: weakref.ref | None = None

    def open(self, shape: tuple[int, ...], beside_bytes: int) -> Any:
        """The zeroed tensor of ``shape``. NoRoom when the disk does not have
        its size plus ``beside_bytes`` (the WAVs the job writes) plus
        ACCUMULATOR_MARGIN_BYTES free, or cannot reserve it."""
        if self.path is not None:
            raise RuntimeError("the accumulator is open already")
        import numpy as np
        import torch

        size = math.prod(shape) * _FLOAT_BYTES
        try:
            free = shutil.disk_usage(self.folder).free
        except OSError as e:
            raise NoRoom(f"the free space cannot be read ({type(e).__name__})") from e
        if free < size + beside_bytes + ACCUMULATOR_MARGIN_BYTES:
            raise NoRoom("not enough free space")
        path = self.folder / f"{ACCUMULATOR_PREFIX}{uuid.uuid4().hex}.tmp"
        try:
            _reserve(path, size)
            array = np.memmap(path, dtype=np.float32, mode="r+", shape=shape)
        except OSError as e:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                self.path = path  # close() tries again; the parent after it
            raise NoRoom(f"the space cannot be reserved ({type(e).__name__})") from e
        self.path = path
        self._array = array
        self._mapped = weakref.ref(array)
        self._tensor = torch.from_numpy(array)
        return self._tensor

    def close(self) -> bool:
        """Drop this object's hold on the file and remove it. True when it is
        gone. False when it is still there: a view of it is still alive
        somewhere (Windows refuses to remove a mapped file), or the removal
        failed."""
        self._tensor = None
        self._array = None
        if self.path is None:
            return True
        if self._mapped is not None and self._mapped() is not None:
            import gc

            gc.collect()
        try:
            self.path.unlink(missing_ok=True)
        except OSError:
            return False
        return True


def parts_of(native: Mapping[str, Any]) -> dict[str, Any]:
    """The part files the native slots are kept as (stem_models.
    NATIVE_TO_PART), by part name in app.core.stem_parts order. "rest" is
    no slot: the worker makes it as "other" minus the six of its family."""
    from app.core.stem_parts import NATIVE_PART_NAMES

    by_part = {part: native[slot] for slot, part in stem_models.NATIVE_TO_PART.items()}
    return {name: by_part[name] for name in NATIVE_PART_NAMES if name in by_part}


def to_pcm16(audio: Any, scale: float, ceiling: float) -> Any:
    """``audio`` divided by ``scale``, within +-``ceiling``, as 16-bit samples
    (int16 tensor), rounded to the nearest: the samples a stem file holds,
    computed here so the worker can make each family's last part as its
    parent minus the others, exactly."""
    import torch

    x = audio / scale
    x.clamp_(-ceiling, ceiling).mul_(PCM16_FULL).round_()
    return x.to(torch.int16)
