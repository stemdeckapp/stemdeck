"""Persistent separation worker (#309).

Run as its own process: `python -m app.pipeline.demucs_worker <device>`.
Loads the base Demucs model once, then serves jobs one at a time over
stdin/stderr -- eliminating the torch import + model load + CUDA kernel warmup
cost that dominated repeated per-job subprocess spawns on GPU (measured 35-42%
of the separate stage on an RTX 3080; see #288/#309). The parent
(separate.py) keeps this process alive across consecutive successful jobs on
the same device and only tears it down on cancel or a genuine failure.

A job runs a separation plan (app/core/stem_models.py): the model each
selectable stem is separated with. One pass per distinct model, in
stem_models.passes() order: each RoFormer pass (Kim's vocal model, a model the
person added) and the DeFormer pass on the mix first, then each Demucs model
on the rest (the mix minus the stems those passes kept), or on the mix when
no such pass ran. DeFormer's guitar is its two guitar slots summed
(deformer.to_classic); its other slots (wind, keys, ...) stay in "other".
Each stem is taken from the model the plan assigned it, and only those: a
model the person added that makes more stems than the plan gave it keeps the
rest to itself, and they are neither written nor taken from the rest. "other"
is the mix minus the five kept stems, and everything stays float32 in memory
until one shared scale is applied at the write (stem_plan.py).

Models outside the plan are dropped before it runs. Every model but the base
goes back to the CPU after its pass, with the GPU's cache emptied, so two
models never hold the card's memory at once; the base model stays resident.

Protocol:
  - Once the base model is loaded, before reading any job, the worker writes
      "@@READY@@"
    to stderr. Before it, on first use, torch.hub downloads the model (#125):
    from its 'Downloading: "<url>" to <path>' line to that file's 100% or
    "@@READY@@", any "NN%" line is download progress, not separation, and the
    parent holds that phase to a much shorter stall limit. A download that
    fails after its tries writes "@@ERROR@@<json message>" instead, the
    message starting with "model download failed:" and naming the file's
    address and the folder to put it in by hand, and the worker exits(1).
  - Parent writes one JSON line to stdin per job:
      {"source": "<path>", "job_dir": "<path>", "shifts": 1,
       "plan": {"vocals": "<model id>", "drums": ..., "bass": ...,
                "guitar": ..., "piano": ...}}
    An absent "plan" is every stem from the base model, as before plans
    existed. "shifts" applies to the Demucs passes only. A plan that names a
    model the person added comes with
      "user_models": {"<id>": {"path", "arch", "kwargs", "audio", "outputs",
                               "num_stems", "sha256", "size", "mtime_ns",
                               "stems", "format", "id"}}
    for exactly those ids (user_models.worker_spec): the worker never reads
    the store of those models, nor Settings.
  - Before each pass the worker writes "@@PHASE@@<model id>", then
    "@@SWEEPS@@<n>", the number of 0-100% sweeps the pass's "NN%" lines will
    make: Demucs runs one per model of its bag and per shift (htdemucs_ft is
    a bag of four), the vocal model one. A drop in the percentage starts the
    next sweep. A model the pass needs that is not downloaded yet is
    fetched there, announced with the same 'Downloading:' line and progress
    as above, and a download that fails fails the job with the same worded
    "model download failed:" message.
  - When the stems had to be scaled down to fit, one "@@SCALE@@<s>" line.
  - A model the person added that cannot be loaded or run (its file changed,
    it does not fit its class, it ran out of memory, it gave samples that are
    not numbers) fails the job with one line of the cause, then
      "@@ERROR@@<json "user model failed: <id>: <code>">"
    as the last line, the code one of mel_roformer.USER_FAILURE_CODES, and
    the worker exits(1) like any failure. The parent reads that last line and
    runs the job again with HT Demucs 6 stems in that model's place.
  - A plan that names a DeFormer (weights the person brings) comes with
      "deformer_files": {"<id>": {"path", "size", "sha256", "mtime_ns"}}
    for exactly those ids (stem_models.deformer_worker_spec), and optionally
      "keep_native": false
    With true, and a plan of one DeFormer for all five stems
    (stem_models.single_deformer; any other plan ignores it), the pass keeps
    all twelve native slots, summed into a file in the job folder
    (deformer.DiskAccumulator), and the job writes the nine part files
    (app.core.stem_parts NATIVE_PART_NAMES) beside the classic six, one
    shared scale over all fifteen, each family adding up to its parent
    sample for sample (_write_with_parts). A disk without room for that file
    gets one "deformer: no room ..." line and the classic six only. The
    worker never downloads DeFormer and never reads Settings. Its pass says
    "@@SWEEPS@@1" and one
    "NN%" line per 4 s window. A DeFormer that cannot be loaded or run fails
    the job with one line of the cause, then
      "@@ERROR@@<json "deformer failed: <id>: <code>">"
    as the last line, the code one of deformer.FAILURE_CODES, and the parent
    stands HT Demucs 6 stems in for it the same way.
  - A plan that names a Stem Fission (weights StemDeck downloads) comes with
      "stem_fission_files": {"<id>": {"dir", "files": {"<file name>":
                                      {"size", "sha256", "mtime_ns"}}}}
    for exactly those ids (stem_models.stem_fission_worker_spec). The worker
    never downloads them and never reads Settings. Its pass says
    "@@SWEEPS@@1" and one "NN%" line per 8 s chunk, at the fixed medium
    preset, and loads only the networks the plan's stems need. The model
    stays held, on the processor, after a successful job and goes to the card
    only for its pass; the card's cache is emptied after it. One that cannot
    be loaded or run fails the job with one line of the cause, then
      "@@ERROR@@<json "stem_fission failed: <id>: <code>">"
    as the last line, the code one of stem_fission.FAILURE_CODES, and the
    parent stands HT Demucs 6 stems in for it the same way.
  - On completion the worker writes one more stderr line and, only on
    failure, exits:
      "@@DONE@@"                          -- job ok, worker keeps serving
      "@@ERROR@@<json-encoded message>"   -- job failed, worker exits(1)
    A job failure always exits the worker rather than trying to keep
    serving: after an exception mid-inference (OOM-adjacent or not), GPU
    memory / CUDA context state for future jobs isn't something we can
    vouch for, so the parent respawns fresh rather than risk reusing a
    worker in an unknown state. This matches today's behavior, where any
    failure already meant "process is dead, next attempt spawns fresh" --
    the reuse win only applies to the happy path.
  - EOF on stdin (parent closed the pipe) ends the worker's loop cleanly.
  - STEMDECK_PARENT_PID, if set, arms a watchdog that exits the worker when
    that process disappears. See _watch_parent for why the pipe alone is not
    enough.
"""

from __future__ import annotations

import json
import os
import sys
from collections.abc import Callable
from pathlib import Path
from typing import Any

from app.core import stem_models
from app.core.config import DEMUCS_MODEL, MODEL_DOWNLOAD_ATTEMPTS, TIMEOUT_MODEL_DOWNLOAD_READ
from app.core.model_download import ModelDownloadError, bounded_downloads, drop_unverified
from app.core.process import arm_parent_watchdog
from app.core.stem_models import USER_ENGINE
from app.core.stem_parts import NATIVE_PARENTS, NATIVE_PART_NAMES, PARTS
from app.pipeline import stem_plan


def _say(line: str) -> None:
    sys.stderr.write(line + "\n")
    sys.stderr.flush()


# The message the parent reads as "this model the person added could not
# run" (separate.py's _USER_FAILED_RE matches it, anchored, on the last line).
USER_FAILED_PREFIX = "user model failed: "


class UserModelFailed(Exception):
    """A model the person added could not be loaded or run in this job."""

    def __init__(self, model_id: str, code: str) -> None:
        super().__init__(f"{USER_FAILED_PREFIX}{model_id}: {code}")
        self.model_id = model_id
        self.code = code


# The message the parent reads as "this DeFormer could not run" (separate.py's
# _DEFORMER_FAILED_RE, anchored, on the last line).
DEFORMER_FAILED_PREFIX = "deformer failed: "


class DeFormerFailed(Exception):
    """A DeFormer could not be loaded or run in this job."""

    def __init__(self, model_id: str, code: str) -> None:
        super().__init__(f"{DEFORMER_FAILED_PREFIX}{model_id}: {code}")
        self.model_id = model_id
        self.code = code


# The message the parent reads as "this Stem Fission could not run"
# (separate.py's _STEM_FISSION_FAILED_RE, anchored, on the last line).
STEM_FISSION_FAILED_PREFIX = "stem_fission failed: "


class StemFissionFailed(Exception):
    """A Stem Fission could not be loaded or run in this job."""

    def __init__(self, model_id: str, code: str) -> None:
        super().__init__(f"{STEM_FISSION_FAILED_PREFIX}{model_id}: {code}")
        self.model_id = model_id
        self.code = code


def _stop_over_memory(model_id: str) -> Callable[[str], None]:
    """What the memory watch of a DeFormer pass does when the pass has to stop:
    say why, then the failure line the parent reads, and end this process at
    once. The pass runs in the main thread and cannot be interrupted from here,
    and every second more takes memory the computer does not have."""

    def stop(why: str) -> None:
        sys.stderr.write(
            f"deformer: {why}\n{DeFormerFailed(model_id, 'low_memory')}\n",
        )
        sys.stderr.flush()
        os._exit(1)

    return stop


def _deformer_policy(raw: object) -> stem_models.DeformerPolicy:
    """The request's "deformer_limits". Anything missing or malformed is the
    narrowest reading: not on the processor, automatic limits."""
    raw = raw if isinstance(raw, dict) else {}

    def limit(key: str) -> int | None:
        value = raw.get(key)
        ok = isinstance(value, int) and not isinstance(value, bool) and value > 0
        return value if ok else None

    return stem_models.DeformerPolicy(
        cpu=raw.get("cpu") is True,
        vram_limit_mb=limit("vram_mb"),
        ram_limit_mb=limit("ram_mb"),
    )


def _percent(pct: int) -> None:
    _say(f"{pct}%")


def load_demucs(name: str) -> Any:
    """Demucs model ``name`` on the CPU in eval mode, downloaded through
    torch.hub when it is not cached, each download bounded (#125) and, for a
    pinned checkpoint, verified by its full SHA-256. A cached copy that is not
    the pinned file is removed first, so torch.hub never loads it."""
    from demucs.pretrained import get_model

    with bounded_downloads(TIMEOUT_MODEL_DOWNLOAD_READ, MODEL_DOWNLOAD_ATTEMPTS):
        drop_unverified(name)
        model = get_model(name)
    model.eval()
    model.cpu()
    return model


def _load_mel_roformer(model_id: str) -> Any:
    from app.pipeline import mel_roformer

    return mel_roformer.load(
        read_timeout=TIMEOUT_MODEL_DOWNLOAD_READ, attempts=MODEL_DOWNLOAD_ATTEMPTS
    )


def run_demucs(model: Any, wav: Any, device: str, shifts: int) -> Any:
    """Demucs over ``wav`` (channels x samples): one source per model.sources."""
    from demucs.apply import apply_model

    # Identical to demucs.separate.main()'s per-track body (same functions,
    # same default split/overlap/segment) -- we're not reimplementing the
    # audio pipeline, just calling it repeatedly on an already-loaded model
    # instead of once per fresh process.
    ref = wav.mean(0)
    spread = float(ref.std())
    if not spread > 0:
        # Silence (or a constant offset): nothing to separate, and dividing
        # by zero would make every sample NaN. Every source is silent; the
        # residual "other" keeps whatever offset there was.
        _say("@@SWEEPS@@1")
        _percent(100)
        return [wav * 0 for _ in model.sources]
    _say(f"@@SWEEPS@@{len(getattr(model, 'models', None) or [model]) * max(1, shifts)}")
    wav = wav - ref.mean()
    wav = wav / ref.std()
    sources = apply_model(
        model,
        wav[None],
        device=device,
        shifts=shifts,
        split=True,
        overlap=0.25,
        progress=True,
        num_workers=0,
        segment=None,
    )[0]
    sources = sources * ref.std()
    return sources + ref.mean()


def _release(model: Any, device: str) -> None:
    """Move a model that is not the base back to the CPU and give its GPU
    memory back, so the next pass's model has the card to itself."""
    model.cpu()
    if device == "cuda":
        import torch

        torch.cuda.empty_cache()
    elif device == "mps":
        import torch

        if torch.backends.mps.is_available():
            torch.mps.empty_cache()


def _load_user_model(model_id: str, spec: Any, file: Any) -> Any:
    from app.pipeline import mel_roformer

    return mel_roformer.load_user(spec, file)


def _load_deformer(file: Any) -> Any:
    from app.pipeline import deformer

    return deformer.load(file)


class Models:
    """The models this worker holds, by id. The base model is loaded at
    start and never dropped; the others load on the first job that needs them
    and stay until a job runs without them. A model the person added, and a
    DeFormer, is held with the SHA-256 it was loaded from, and loaded again if
    a request names other bytes for it. A Stem Fission is held with its
    files' SHA-256 and the stems it was loaded for, and loaded again when
    either differs."""

    def __init__(self, base_id: str, base: Any) -> None:
        # What the person lets DeFormer use, set from each job's request.
        self.deformer_policy = stem_models.DeformerPolicy()
        self.base_id = base_id
        self._loaded: dict[str, Any] = {base_id: base}
        self._sha: dict[str, str] = {}

    @property
    def base(self) -> Any:
        return self._loaded[self.base_id]

    def loaded(self) -> set[str]:
        return set(self._loaded)

    def keep_only(self, model_ids: set[str]) -> None:
        for model_id in list(self._loaded):
            if model_id != self.base_id and model_id not in model_ids:
                del self._loaded[model_id]
                self._sha.pop(model_id, None)

    def get(self, model_id: str, weights: Any = None) -> Any:
        """``model_id``, loaded on first use. A DeFormer needs ``weights``,
        its deformer.WeightsFile from the request: the file is checked against
        it on every job (deformer.check_file), even when the model is held
        already, so a file changed since the server checked it is refused."""
        engine = _engine(model_id)
        if engine == USER_ENGINE:
            raise ValueError("a model the person added is loaded with get_user")
        if engine == "deformer":
            from app.pipeline import deformer

            if weights is None:
                raise ValueError("a DeFormer is loaded with its weights file")
            deformer.check_file(weights)
            if self._sha.get(model_id) != weights.sha256:
                self._loaded.pop(model_id, None)
                self._sha.pop(model_id, None)
            if model_id not in self._loaded:
                self._loaded[model_id] = _load_deformer(weights)
                self._sha[model_id] = weights.sha256
            return self._loaded[model_id]
        if model_id not in self._loaded:
            if engine == "mel_roformer":
                self._loaded[model_id] = _load_mel_roformer(model_id)
            else:
                self._loaded[model_id] = load_demucs(model_id)
        return self._loaded[model_id]

    def get_stem_fission(
        self, model_id: str, weights: Any, stems: tuple[str, ...], device: str
    ) -> Any:
        """Stem Fission ``model_id``, loaded on the CPU for ``stems`` on first
        use. ``weights`` is its stem_fission.WeightsSet from the request: the
        files are checked against it on every job, even when the model is held
        already, so a file changed since the server checked it is refused."""
        from app.pipeline import stem_fission

        stem_fission.check_files(weights)
        token = f"{weights.token}:{','.join(stems)}"
        if self._sha.get(model_id) != token:
            self._loaded.pop(model_id, None)
            self._sha.pop(model_id, None)
        if model_id not in self._loaded:
            self._loaded[model_id] = stem_fission.load(weights, stems, device)
            self._sha[model_id] = token
        return self._loaded[model_id]

    def get_user(self, model_id: str, spec: Any, file: Any) -> Any:
        if model_id not in self._loaded or self._sha.get(model_id) != file.sha256:
            self._loaded.pop(model_id, None)
            self._loaded[model_id] = _load_user_model(model_id, spec, file)
            self._sha[model_id] = file.sha256
        return self._loaded[model_id]


# What runs a model id: stem_models' rule, so a model the person added is never
# run as Demucs.
_engine = stem_models.engine_of


def _mel_roformer_pass(model: Any, wav: Any, device: str, samplerate: int) -> Any:
    from app.pipeline import mel_roformer

    if samplerate != mel_roformer.SAMPLE_RATE or wav.shape[0] != mel_roformer.CHANNELS:
        raise ValueError("the vocal model needs 44.1 kHz stereo audio")
    _say("@@SWEEPS@@1")
    model.to(device)
    try:
        return mel_roformer.separate_vocals(model, wav, device, _percent)
    finally:
        _release(model, device)


def _cause(e: BaseException) -> str:
    """The first line of an exception, for the log line before a user model's
    failure line."""
    text = str(e).splitlines()[0] if str(e) else ""
    return f"{type(e).__name__}: {text}" if text else type(e).__name__


def _user_pass(
    models: Models,
    model_id: str,
    user: dict[str, tuple[Any, Any]],
    wav: Any,
    device: str,
    samplerate: int,
    stems: tuple[str, ...],
) -> dict[str, Any]:
    """The stems ``stems`` of ``wav`` from a model the person added, and only
    those. Any failure, from loading its file to a sample that is not a
    number, is UserModelFailed with one code; the cause is said on the line
    before."""
    from app.pipeline import mel_roformer

    model = None
    try:
        if model_id not in user:
            raise mel_roformer.UserModelError("unavailable", "the request does not describe it")
        spec, file = user[model_id]
        if samplerate != mel_roformer.SAMPLE_RATE or wav.shape[0] != mel_roformer.CHANNELS:
            raise mel_roformer.UserModelError("unsupported_audio", "it needs 44.1 kHz stereo audio")
        model = models.get_user(model_id, spec, file)
        _say("@@SWEEPS@@1")
        model.to(device)
        try:
            separated = mel_roformer.separate(model, wav, device, spec, _percent, stems)
        except Exception as e:  # noqa: BLE001 -- out of memory and the like: one code
            raise mel_roformer.UserModelError("forward_failed", _cause(e)) from e
        for audio in separated.values():
            if not bool(audio.isfinite().all()):
                raise mel_roformer.UserModelError(
                    "non_finite", "it gave samples that are not numbers"
                )
        return separated
    except mel_roformer.UserModelError as e:
        _say(f"user model {model_id} could not run ({e.code}): {_cause(e)}")
        raise UserModelFailed(model_id, e.code) from e
    except Exception as e:  # noqa: BLE001 -- anything else while loading it
        _say(f"user model {model_id} could not run (load_failed): {_cause(e)}")
        raise UserModelFailed(model_id, "load_failed") from e
    finally:
        if model is not None:
            _release(model, device)


def _deformer_pass(
    models: Models,
    model_id: str,
    files: dict[str, Any],
    wav: Any,
    device: str,
    samplerate: int,
    stems: tuple[str, ...],
    keep_native: bool = False,
    accumulator: Any = None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    """(the classic ``stems`` of ``wav`` from DeFormer ``model_id``, its
    native slots or None). The natives are all twelve, and returned, only
    with ``keep_native``; without it only the slots ``stems`` are made of are
    ever accumulated. With ``accumulator`` (deformer.DiskAccumulator) the
    twelve are summed into its file, not into memory; a disk without room
    for it makes this pass the classic one, natives None. Any failure, from a
    missing file to a sample that is not a number, is DeFormerFailed with one
    code; the cause is said on the line before. The model is on ``device``
    only for the pass."""
    from app.pipeline import deformer

    model = None
    try:
        if device not in deformer.SUPPORTED_DEVICES:
            raise deformer.DeFormerError("unsupported_device", f"it does not run on {device}")
        if model_id not in files:
            raise deformer.DeFormerError(
                "weights_missing", "the request does not name its weights file"
            )
        if samplerate != deformer.SAMPLE_RATE or wav.shape[0] != deformer.CHANNELS:
            raise deformer.DeFormerError("run_failed", "it needs 44.1 kHz stereo audio")
        # Refused before anything is loaded when the memory is not there.
        with deformer.memory_limit(
            model_id, device, models.deformer_policy, _stop_over_memory(model_id)
        ):
            model = models.get(model_id, files[model_id])
            _say("@@SWEEPS@@1")
            names = deformer.natives_for(stems, keep_native)
            buffer = None
            if keep_native and accumulator is not None:
                channels, samples = wav.shape[0], wav.shape[-1]
                # Every WAV the job writes: the classic five, "other", the parts.
                files_written = len(stems) + 1 + len(NATIVE_PART_NAMES)
                try:
                    buffer = accumulator.open(
                        deformer.import_inference().accumulator_shape(model, samples, len(names)),
                        deformer.wav_bytes(samples, channels, files_written),
                    )
                except deformer.NoRoom as e:
                    _say(f"deformer: no room on the disk for the parts ({e}); classic stems only")
                    keep_native = False
                    names = deformer.natives_for(stems)
            try:
                model.to(device)
                native = deformer.separate(model, wav, device, names, _percent, accumulator=buffer)
                del buffer
            except Exception as e:  # noqa: BLE001 -- out of memory and the like: one code
                code = "oom" if deformer.is_oom(e) else "run_failed"
                raise deformer.DeFormerError(code, _cause(e)) from e
        for audio in native.values():
            if not bool(audio.isfinite().all()):
                raise deformer.DeFormerError("non_finite", "it gave samples that are not numbers")
        return deformer.to_classic(native, stems), (native if keep_native else None)
    except deformer.DeFormerError as e:
        _say(f"deformer {model_id} could not run ({e.code}): {_safe(_cause(e))}")
        raise DeFormerFailed(model_id, e.code) from e
    except Exception as e:  # noqa: BLE001 -- anything else while loading it
        code = "oom" if deformer.is_oom(e) else "run_failed"
        _say(f"deformer {model_id} could not run ({code}): {_safe(_cause(e))}")
        raise DeFormerFailed(model_id, code) from e
    finally:
        if model is not None:
            _release(model, device)


def _stem_fission_pass(
    models: Models,
    model_id: str,
    files: dict[str, Any],
    wav: Any,
    device: str,
    samplerate: int,
    stems: tuple[str, ...],
) -> dict[str, Any]:
    """The stems ``stems`` of ``wav`` from Stem Fission ``model_id``, and only
    those. Any failure, from a missing file to a sample that is not a number,
    is StemFissionFailed with one code; the cause is said on the line before.
    The model is on ``device`` only for the pass, and the card's cache is
    emptied after it, whatever happened."""
    from app.pipeline import stem_fission

    model = None
    try:
        if device not in stem_fission.SUPPORTED_DEVICES:
            raise stem_fission.StemFissionError(
                "unsupported_device", f"it does not run on {device}"
            )
        if model_id not in files:
            raise stem_fission.StemFissionError(
                "weights_missing", "the request does not name its weights"
            )
        if samplerate != stem_fission.SAMPLE_RATE or wav.shape[0] != stem_fission.CHANNELS:
            raise stem_fission.StemFissionError(
                "unsupported_audio", "it needs 44.1 kHz stereo audio"
            )
        model = models.get_stem_fission(model_id, files[model_id], stems, device)
        _say("@@SWEEPS@@1")
        try:
            stem_fission.to_device(model, device)
            separated = stem_fission.separate(model, wav, device, _percent)
        except Exception as e:  # noqa: BLE001 -- out of memory and the like: one code
            code = "oom" if stem_fission.is_oom(e) else "run_failed"
            raise stem_fission.StemFissionError(code, _cause(e)) from e
        for audio in separated.values():
            if not bool(audio.isfinite().all()):
                raise stem_fission.StemFissionError(
                    "non_finite", "it gave samples that are not numbers"
                )
        return {name: separated[name] for name in stems}
    except stem_fission.StemFissionError as e:
        _say(f"stem_fission {model_id} could not run ({e.code}): {_safe(_cause(e))}")
        raise StemFissionFailed(model_id, e.code) from e
    except Exception as e:  # noqa: BLE001 -- anything else while loading it
        code = "oom" if stem_fission.is_oom(e) else "run_failed"
        _say(f"stem_fission {model_id} could not run ({code}): {_safe(_cause(e))}")
        raise StemFissionFailed(model_id, code) from e
    finally:
        if model is not None:
            try:
                stem_fission.release(model, device)
            except Exception as e:  # noqa: BLE001 -- the pass's own outcome is what the job reports
                _say(f"stem_fission {model_id}: giving its memory back failed: {_safe(_cause(e))}")


def _safe(text: str) -> str:
    """``text`` for a stderr line the parent reads: no "%", which it would
    take for progress."""
    return text.replace("%", " percent")


def separate_plan(
    models: Models,
    device: str,
    wav: Any,
    plan: dict[str, str],
    shifts: int,
    user: dict[str, tuple[Any, Any]] | None = None,
    deformer_files: dict[str, Any] | None = None,
    keep_native: bool = False,
    native_out: dict[str, dict[str, Any]] | None = None,
    accumulator: Any = None,
    fission_files: dict[str, Any] | None = None,
) -> dict:
    """The stems ``plan`` makes of ``wav``, before the write: every kept stem,
    then "other" as the residual. ``user`` holds, per model the person added
    that the plan names, its (mel_roformer.RoformerSpec, UserFile);
    ``deformer_files``, per DeFormer it names, its deformer.WeightsFile. With
    ``keep_native`` each DeFormer pass's twelve native slots go into
    ``native_out`` by model id, summed into ``accumulator``'s file when given
    (a plan with one DeFormer pass only: the file holds one pass).
    ``fission_files`` holds, per Stem Fission the plan names, its
    stem_fission.WeightsSet."""
    steps = stem_models.passes(plan)
    models.keep_only({model_id for model_id, _, _ in steps})
    samplerate = models.base.samplerate
    outputs: dict[str, dict[str, Any]] = {}
    rest = None
    # The rest is built only when a Demucs pass will hear it: for a plan that
    # is all DeFormer it would be one more copy of a long song, unused.
    wants_rest = any(source == "rest" for _, source, _ in steps)
    for model_id, source, stems in steps:
        _say(f"@@PHASE@@{model_id}")
        engine = _engine(model_id)
        if engine in (USER_ENGINE, "deformer", "stem_fission"):
            if engine == USER_ENGINE:
                kept = _user_pass(models, model_id, user or {}, wav, device, samplerate, stems)
            elif engine == "stem_fission":
                kept = _stem_fission_pass(
                    models, model_id, fission_files or {}, wav, device, samplerate, stems
                )
            else:
                kept, native = _deformer_pass(
                    models,
                    model_id,
                    deformer_files or {},
                    wav,
                    device,
                    samplerate,
                    stems,
                    keep_native,
                    accumulator,
                )
                if native is not None and native_out is not None:
                    native_out[model_id] = native
            outputs[model_id] = kept
            # Only the stems the plan gave this model leave the rest: one it
            # made for a stem another model was given (a DeFormer's wind or
            # keys) stays in what that model hears. Stem Fission makes only
            # the stems it was given.
            for audio in kept.values() if wants_rest else ():
                rest = wav - audio if rest is None else rest - audio
            continue
        model = models.get(model_id)
        if engine == "mel_roformer":
            vocals = _mel_roformer_pass(model, wav, device, samplerate)
            outputs[model_id] = {"vocals": vocals}
            if wants_rest:
                rest = wav - vocals if rest is None else rest - vocals
            continue
        audio = rest if source == "rest" and rest is not None else wav
        try:
            separated = run_demucs(model, audio, device, shifts)
        finally:
            if model_id != models.base_id:
                _release(model, device)
        # Only the stems this pass is for, each its own copy, so the rest of
        # the pass's output (ft's vocals and other, 6s's vocals when the
        # vocal model ran) is freed now rather than at the end of the job.
        outputs[model_id] = {
            name: _own(audio)
            for name, audio in zip(model.sources, separated, strict=True)
            if name in stems
        }
        del separated
    return stem_plan.assemble(wav, plan, outputs)


def _own(audio: Any) -> Any:
    """``audio`` as an array of its own, not a view that keeps the whole
    pass's output alive."""
    return audio.clone() if hasattr(audio, "clone") else audio.copy()


def _run_one_job(models: Models, device: str, req: dict) -> None:
    source = Path(req["source"])
    job_dir = Path(req["job_dir"])
    shifts = int(req.get("shifts", 1))
    user = _user_models(req.get("user_models"))
    deformer_files = _deformer_files(req.get("deformer_files"))
    fission_files = _stem_fission_files(req.get("stem_fission_files"))
    models.deformer_policy = _deformer_policy(req.get("deformer_limits"))
    keep_native = req.get("keep_native", False)
    if not isinstance(keep_native, bool):
        raise ValueError("keep_native must be true or false")
    plan = stem_plan.check_plan(
        req.get("plan"),
        base=models.base_id,
        user_models={model_id: stems for model_id, (_, _, stems) in user.items()},
    )
    if keep_native and stem_models.single_deformer(plan) is None:
        # Parts only add up to their parent when one model made both.
        _say("deformer: keep_native ignored, the plan is not one DeFormer for all five stems")
        keep_native = False

    accumulator = None
    if keep_native:
        from app.pipeline import deformer

        accumulator = deformer.DiskAccumulator(job_dir)
    try:
        # Every view of the accumulator's file lives in this call only, so
        # none is left when it returns and the file can be removed (Windows
        # refuses to remove a file still mapped).
        _separate_and_write(
            models,
            device,
            source,
            job_dir,
            plan,
            shifts,
            {m: (spec, f) for m, (spec, f, _) in user.items()},
            deformer_files,
            accumulator,
            fission_files,
        )
    finally:
        # After a failure a view may still be held by the exception; the
        # worker exits then, and the parent removes the file (separate.py).
        if accumulator is not None and not accumulator.close():
            _say("deformer: the parts accumulator file is left for the server to remove")


def _separate_and_write(
    models: Models,
    device: str,
    source: Path,
    job_dir: Path,
    plan: dict[str, str],
    shifts: int,
    user: dict[str, tuple[Any, Any]],
    deformer_files: dict[str, Any],
    accumulator: Any,
    fission_files: dict[str, Any] | None = None,
) -> None:
    from demucs.audio import save_audio
    from demucs.separate import load_track

    base = models.base
    wav = load_track(source, base.audio_channels, base.samplerate)
    keep_native = accumulator is not None
    native: dict[str, dict[str, Any]] | None = {} if keep_native else None
    stems = separate_plan(
        models,
        device,
        wav,
        plan,
        shifts,
        user,
        deformer_files,
        keep_native,
        native,
        accumulator,
        fission_files,
    )
    del wav
    # One pass made them (single_deformer), so at most one entry.
    slots = next(iter(native.values()), None) if native else None
    del native

    out_dir = job_dir / DEMUCS_MODEL / source.stem
    out_dir.mkdir(parents=True, exist_ok=True)
    if slots is not None:
        from app.pipeline import deformer

        parts = deformer.parts_of(slots)
        del slots
        _write_with_parts(stems, parts, out_dir, base.samplerate, save_audio)
        return

    # One scale for every stem, so none clips and they still add up to the
    # song once written; it keeps every sample under the clamp's ceiling, so
    # "clamp" changes nothing.
    scale = stem_plan.shared_scale(stems)
    if scale > 1.0:
        _say(f"@@SCALE@@{scale:.4f}")
    for name, audio in stems.items():
        save_audio(
            audio / scale,
            str(out_dir / f"{name}.wav"),
            samplerate=base.samplerate,
            clip="clamp",
            bits_per_sample=16,
            as_float=False,
        )


def _family_rest(stems: dict[str, Any], parts: dict[str, Any]) -> Any:
    """ "rest", the last part of "other": "other" minus its six named parts."""
    rest = stems["other"]
    for name in PARTS["other"][:-1]:
        rest = rest - parts[name]
    return rest


def _write_with_parts(
    stems: dict[str, Any],
    parts: dict[str, Any],
    out_dir: Path,
    samplerate: int,
    save_audio: Any,
) -> None:
    """Write the classic stems and the part files beside them, with one shared
    scale over all of them, as 16-bit samples rounded here (deformer.to_pcm16)
    rather than by the audio library.

    The last part of each family (PARTS order: guitar_electric, rest) is
    written as its parent's samples minus the other parts' samples, in
    integers, so each family's files add up to their parent's file sample for
    sample. That part then carries the rounding of its parent and siblings:
    within half a step of its exact value per file (rest: 3.5 of 32767
    steps, -79 dBFS; guitar_electric: 1 step), far under hearing, and the
    parts a family is heard as never disagree with the stem they replace.
    The classic stems are rounded to the nearest step here, where the
    classic-only write leaves it to the audio library: at most one step
    apart."""
    import torch

    from app.pipeline import deformer

    # The scale must cover "rest" too: it is a file of its own.
    rest = _family_rest(stems, parts)
    scale = stem_plan.shared_scale({**stems, **parts, PARTS["other"][-1]: rest})
    del rest
    if scale > 1.0:
        _say(f"@@SCALE@@{scale:.4f}")

    def put(name: str, pcm: Any) -> None:
        # Already integers: "none" passes them to the file as they are.
        save_audio(
            pcm,
            str(out_dir / f"{name}.wav"),
            samplerate=samplerate,
            clip="none",
            bits_per_sample=16,
            as_float=False,
        )

    ceiling = stem_plan.CLAMP_CEILING
    parents: dict[str, Any] = {}
    for name, audio in stems.items():
        pcm = deformer.to_pcm16(audio, scale, ceiling)
        put(name, pcm)
        if name in NATIVE_PARENTS:
            parents[name] = pcm
        del pcm
    for parent in NATIVE_PARENTS:
        names = PARTS[parent]
        left = parents.pop(parent).to(torch.int32)
        for name in names[:-1]:
            pcm = deformer.to_pcm16(parts[name], scale, ceiling)
            put(name, pcm)
            left -= pcm
            del pcm
        # Never past 16 bits: every part is under the ceiling after the
        # scale, and the rounding adds at most a few steps.
        put(names[-1], left.clamp_(-(2**15), 2**15 - 1).to(torch.int16))
        del left


def _user_models(raw: object) -> dict[str, tuple[Any, Any, tuple[str, ...]]]:
    """The request's "user_models", each as (spec, file, declared stems). An
    entry that does not describe a model fails the job as that model's
    failure, so the parent stands HT Demucs 6 stems in."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("user_models must be an object of model id to description")
    from app.pipeline import mel_roformer

    out: dict[str, tuple[Any, Any, tuple[str, ...]]] = {}
    for model_id, entry in raw.items():
        if not stem_models.is_user_model(model_id):
            raise ValueError("user_models names a model that is not one a person added")
        try:
            out[model_id] = mel_roformer.user_spec(model_id, entry)
        except mel_roformer.UserModelError as e:
            _say(f"user model {model_id} could not run ({e.code}): {_cause(e)}")
            raise UserModelFailed(model_id, e.code) from e
    return out


def _deformer_files(raw: object) -> dict[str, Any]:
    """The request's "deformer_files", each a deformer.WeightsFile. An entry
    that does not describe its file, or names other bytes than the pin, fails
    the job as that DeFormer's failure, so the parent stands HT Demucs 6
    stems in."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("deformer_files must be an object of model id to file")
    from app.pipeline import deformer

    out: dict[str, Any] = {}
    for model_id, entry in raw.items():
        if not isinstance(model_id, str) or _engine(model_id) != "deformer":
            raise ValueError("deformer_files names a model that is not a DeFormer")
        try:
            out[model_id] = deformer.weights_file(model_id, entry)
        except deformer.DeFormerError as e:
            _say(f"deformer {model_id} could not run ({e.code}): {_safe(_cause(e))}")
            raise DeFormerFailed(model_id, e.code) from e
    return out


def _stem_fission_files(raw: object) -> dict[str, Any]:
    """The request's "stem_fission_files", each a stem_fission.WeightsSet. An
    entry that does not describe its files, or names other bytes than the pins,
    fails the job as that Stem Fission's failure, so the parent stands HT
    Demucs 6 stems in."""
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ValueError("stem_fission_files must be an object of model id to files")
    from app.pipeline import stem_fission

    out: dict[str, Any] = {}
    for model_id, entry in raw.items():
        if not isinstance(model_id, str) or _engine(model_id) != "stem_fission":
            raise ValueError("stem_fission_files names a model that is not a Stem Fission")
        try:
            out[model_id] = stem_fission.weights_set(model_id, entry)
        except stem_fission.StemFissionError as e:
            _say(f"stem_fission {model_id} could not run ({e.code}): {_safe(_cause(e))}")
            raise StemFissionFailed(model_id, e.code) from e
    return out


def main() -> None:
    device = sys.argv[1] if len(sys.argv) > 1 else "cpu"
    arm_parent_watchdog()

    try:
        base = load_demucs(DEMUCS_MODEL)
    except ModelDownloadError as e:
        sys.stderr.write(f"@@ERROR@@{json.dumps(str(e))}\n")
        sys.stderr.flush()
        sys.exit(1)
    models = Models(DEMUCS_MODEL, base)
    sys.stderr.write("@@READY@@\n")
    sys.stderr.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            _run_one_job(models, device, req)
        except Exception as e:
            sys.stderr.write(f"@@ERROR@@{json.dumps(str(e))}\n")
            sys.stderr.flush()
            sys.exit(1)
        sys.stderr.write("@@DONE@@\n")
        sys.stderr.flush()


if __name__ == "__main__":
    main()
