"""Eager model pre-download for the desktop first-boot setup wizard (#275).

Run as `python -m app.pipeline.warmup`. Downloads/caches the ML
checkpoint families StemDeck uses: Demucs (htdemucs_6s, plus the models
Settings, Separation would add to it here, such as Kim's vocal model on an
NVIDIA GPU), beat-this,
All-In-One song sections, the on-demand lead/backing vocal-split karaoke
model, and Whisper for lyrics transcription when that would run. This keeps a user's first real job from paying for them mid-pipeline. Invoked by the Tauri
`warmup_models` command (desktop/src-tauri/src/main.rs) as one of the setup
steps; Docker has no equivalent step and keeps the pre-existing
lazy-download-on-first-use behavior (see docs/models.md).

Lines on stdout tell the caller where it is (#405): "WARMUP_START <name> <n>
<count>" before each model, then "WARMUP_OK <name>" on success or
"WARMUP_FAILED <name> <error>" on failure, followed by "WARMUP_OFFLINE <name>"
when the download host could not be reached or stopped answering. When the
disk cannot hold the models, the only line is "WARMUP_NO_SPACE <needed bytes>
<free bytes>" and nothing is downloaded.

The steps run inside bounded_downloads (app/core/model_download.py): a
torch.hub download (the separation and beat models) gets the separation
model's read timeout and tries, so a dead connection ends it in about a
minute and a half, and every other socket that sets no timeout of its own
(Whisper's) gets the read timeout. The Hugging Face hub and audio-separator
set their own, audio-separator 300 s per read, which the shell's stall limit
outlasts.

A model failing to download here is never fatal to setup -- exactly like the
lazy path it replaces, a missing model degrades only that one
feature (e.g. no beat grid, or the karaoke split unavailable until it can
download later) rather than blocking the app from starting.

"Until it can download later" depends on the cache being empty rather than
wrong. A checkpoint truncated by a dropped connection is still a file, and
the loader takes a file's existence as proof it is good, so the retry never
fires and the feature stays dead (#502).

The two that reported that failure in the wild, beat_this and the vocal-split
model, therefore load through app/core/model_cache.load_or_heal. Demucs and
the section model do not: they cache through their own libraries rather than
torch.hub, and neither has been seen to poison itself this way. Adding them
would mean naming their cache layouts here and keeping those names correct
from a distance, which is the mistake that made the first version of
vocal_split_artifacts point at a file audio-separator never writes.
"""

from __future__ import annotations

import http.client
import os
import shutil
import socket
import sys

from app.core import stem_models
from app.core.config import (
    BEAT_MODEL_CHECKPOINT,
    DEMUCS_MODEL,
    MODEL_DOWNLOAD_ATTEMPTS,
    MODELS_DIR,
    SECTION_MODEL,
    TIMEOUT_MODEL_DOWNLOAD_READ,
    TRANSCRIBE_MODEL_CPU,
    TRANSCRIBE_MODEL_GPU,
    VOCAL_SPLIT_MODEL,
    align_torch_home,
)
from app.core.model_download import bounded_downloads

# What each model adds to the data folder, in bytes: measured on a finished
# install (models/ and cache/huggingface/, 2026-11-03), except Whisper's
# "small", which is its published size. Only the space check before anything
# downloads uses these, so a model renamed through the environment is just not
# counted.
_DOWNLOAD_BYTES = {
    "demucs": 54_996_327,
    "beat_this": 81_058_141,
    "sections": 11_204_803,
    "vocal_split": 52_834_731,
    "turbo": 1_617_941_637,
    "small": 483_617_219,
    # The separation models a plan can add to the base (app/core/stem_models.py).
    "htdemucs_ft": stem_models.MODELS["htdemucs_ft"].download_bytes,
    "kim_mel_roformer": stem_models.MODELS["kim_mel_roformer"].download_bytes,
}


def _extra_models() -> tuple[str, ...]:
    """The models the next separation here would use besides the base, from
    Settings, Separation as resolved for this machine's device: Kim's vocal
    model on an NVIDIA GPU with room for it, unless it is set otherwise. Like
    the Whisper step, only what would run is fetched. Best-effort: a plan that
    cannot be read adds nothing, and the first job fetches what it needs."""
    from app.core.settings import get_demucs_device, resolve_stem_models

    try:
        plan = resolve_stem_models(get_demucs_device())
    except Exception as e:
        print(f"WARMUP_NOTE separation plan not read: {e}", flush=True)
        return ()
    return tuple(
        sorted(
            {
                m
                for m in plan.values()
                # Weights the person brings (DeFormer) are never fetched, nor
                # are Stem Fission's: the person downloads them in Settings,
                # Models, so setup stays as small as it was.
                if m != DEMUCS_MODEL
                and m in stem_models.MODELS
                and stem_models.MODELS[m].files
                and stem_models.MODELS[m].engine != "stem_fission"
            }
        )
    )


def _warm_demucs() -> None:
    """The base model, then each model the plan adds. A cached checkpoint that
    is not its pinned file is removed first, so torch.hub fetches it again
    through the verified download (model_download.drop_unverified).

    An extra model that cannot be fetched is said on a WARMUP_NOTE line and
    does not fail the step: the base model is what makes separation work at
    all, and the first job that needs the extra one fetches it, or says why
    it cannot."""
    from demucs.pretrained import get_model

    from app.core.model_download import drop_unverified

    drop_unverified(DEMUCS_MODEL)
    get_model(DEMUCS_MODEL)
    for model_id in _extra_models():
        try:
            if stem_models.MODELS[model_id].engine == "mel_roformer":
                from app.pipeline import mel_roformer

                # The checkpoint, verified, as a job would fetch it. Not
                # loaded: 913 MB into memory proves nothing the size and
                # SHA-256 do not.
                mel_roformer.ensure_checkpoint(
                    read_timeout=TIMEOUT_MODEL_DOWNLOAD_READ, attempts=MODEL_DOWNLOAD_ATTEMPTS
                )
            else:
                drop_unverified(model_id)
                get_model(model_id)
        except Exception as e:
            print(f"WARMUP_NOTE {model_id} not fetched: {e}", flush=True)


def _warm_beat_this() -> None:
    from beat_this.inference import Audio2Beats

    from app.core.model_cache import beat_this_artifacts, load_or_heal

    load_or_heal(
        lambda: Audio2Beats(checkpoint_path=BEAT_MODEL_CHECKPOINT, device="cpu", dbn=False),
        lambda: beat_this_artifacts(BEAT_MODEL_CHECKPOINT),
    )


def _warm_vocal_split() -> None:
    from audio_separator.separator import Separator

    from app.core.model_cache import load_or_heal, vocal_split_artifacts

    def load() -> None:
        separator = Separator(
            log_level=40,  # logging.ERROR -- this is a one-shot download, not a job
            model_file_dir=str(MODELS_DIR / "audio-separator"),
        )
        separator.load_model(model_filename=VOCAL_SPLIT_MODEL)

    load_or_heal(load, lambda: vocal_split_artifacts(MODELS_DIR, VOCAL_SPLIT_MODEL))


def _warm_sections() -> None:
    # Matches app/pipeline/section_worker.py: unelevated Windows cannot create
    # the symlinks the Hugging Face cache wants, and the WinError 1314 that
    # results escapes the hub's own PermissionError fallback. Both entry points
    # that download this model must opt out, or setup fails where a real job
    # would have succeeded (and vice versa).
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS", "1")

    from allin1_infer.models import load_pretrained_model

    load_pretrained_model(model_name=SECTION_MODEL, device="cpu")


def _whisper_model() -> str | None:
    """The Whisper model the lyrics stage would use here, or None when that
    stage would not run: under "auto" only a CUDA install transcribes."""
    from app.core.settings import get_demucs_device, transcribe_lyrics_enabled

    device = get_demucs_device()
    if not transcribe_lyrics_enabled(device):
        return None
    return TRANSCRIBE_MODEL_GPU if device == "cuda" else TRANSCRIBE_MODEL_CPU


def _warm_whisper() -> None:
    """The GPU model is 1.6 GB, so this is last in the list: a slow
    connection costs the other models nothing. A download cut short by the
    setup timeout heals itself: Whisper checks the file's SHA-256 on every
    load and fetches it again when it does not match."""
    name = _whisper_model()
    if name is None:
        return

    import whisper

    from app.pipeline.transcribe import whisper_models_dir

    whisper.load_model(name, device="cpu", download_root=str(whisper_models_dir()))


_STEPS = (
    ("demucs", _warm_demucs),
    ("beat_this", _warm_beat_this),
    ("sections", _warm_sections),
    ("vocal_split", _warm_vocal_split),
    ("whisper", _warm_whisper),
)


def _remember_vocal_split(error: Exception | None) -> None:
    """Keep the vocal split's result where the backend reads it (#832).

    setup.log alone told nobody: the Vocals choice offered Lead + Backing as
    usual and the first sign was one Vocals stem. Best-effort like the rest."""
    try:
        from app.pipeline import vocal_split_status

        if error is None:
            vocal_split_status.record(True, source="warmup")
        else:
            code = vocal_split_status.failure_code("load", error)
            vocal_split_status.record(False, code, source="warmup")
    except Exception as e:
        print(f"WARMUP_NOTE vocal_split status not recorded: {e}", flush=True)


def _free_bytes() -> int:
    """Free space on the disk MODELS_DIR is on, which may not exist yet."""
    folder = MODELS_DIR
    while not folder.exists() and folder != folder.parent:
        folder = folder.parent
    return shutil.disk_usage(folder).free


def _bytes_needed() -> int:
    """About what the downloads still need: every model's size, less what
    MODELS_DIR already holds, so an install that has them all needs nothing.

    It errs towards trying. Whatever else sits in MODELS_DIR counts as
    present, and the sections model's few MB in the Hugging Face cache are
    always counted as needed rather than walking a cache the user may share
    with other tools. A check that passes wrongly costs a download that fails
    on the full disk with its own error, which the wizard reports; one that
    fails wrongly would skip every model for nothing. A torch.hub ".partial"
    is a download cut short, not a model."""
    total = 0
    for name, _ in _STEPS:
        key = _whisper_model() if name == "whisper" else name
        total += _DOWNLOAD_BYTES.get(key or "", 0)
        if name == "demucs":
            total += sum(_DOWNLOAD_BYTES.get(m, 0) for m in _extra_models())
    present = sum(
        path.stat().st_size
        for path in (MODELS_DIR.rglob("*") if MODELS_DIR.is_dir() else ())
        if path.is_file() and not path.is_symlink() and path.suffix != ".partial"
    )
    return max(0, total - present)


def _enough_space() -> bool:
    try:
        needed, free = _bytes_needed(), _free_bytes()
    except Exception as e:
        # Only a courtesy: a full disk still fails each download with its own
        # error. Not a reason to download nothing.
        print(f"WARMUP_NOTE space not checked: {e}", flush=True)
        return True
    if needed > free:
        print(f"WARMUP_NO_SPACE {needed} {free}", flush=True)
        return False
    return True


def _unreachable(error: BaseException) -> bool:
    """Whether a download failed because its host could not be reached or
    stopped answering: no network, no DNS, a refused or dropped connection, a
    read that timed out. The whole chain is read, since every library wraps
    these in errors of its own (requests, httpx, the hub, ModelDownloadError)."""
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        if isinstance(
            current, (socket.gaierror, TimeoutError, ConnectionError, http.client.IncompleteRead)
        ):
            return True
        seen.add(id(current))
        current = current.__cause__ or current.__context__
    return False


def main() -> int:
    # The shell starts this with TORCH_HOME in the default models folder; a
    # folder the user chose in Settings, Models wins (#1252), or this would
    # download the separation models where the backend no longer looks.
    align_torch_home()
    if not _enough_space():
        return 0
    with bounded_downloads(TIMEOUT_MODEL_DOWNLOAD_READ, MODEL_DOWNLOAD_ATTEMPTS):
        for number, (name, fn) in enumerate(_STEPS, start=1):
            print(f"WARMUP_START {name} {number} {len(_STEPS)}", flush=True)
            try:
                fn()
                print(f"WARMUP_OK {name}", flush=True)
                if name == "vocal_split":
                    _remember_vocal_split(None)
            except Exception as e:
                print(f"WARMUP_FAILED {name} {e}", flush=True)
                if _unreachable(e):
                    print(f"WARMUP_OFFLINE {name}", flush=True)
                if name == "vocal_split":
                    _remember_vocal_split(e)
    return 0  # best-effort throughout -- see module docstring


if __name__ == "__main__":
    sys.exit(main())
