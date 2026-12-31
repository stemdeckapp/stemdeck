"""Quantize to grid (#1423): a copy of a song whose beats sit on an even grid.

The copy is a new song of its own (a new job id, its own folder), never a change
to the original. The original is only read: nothing in its folder or its
registry entry is written, which the tests check byte for byte. The copy links
back through `Job.derived_from`, which is all the library needs to show it
under the original's Versions.

The steps, in the order they run:

1. `start` (the request): refuse what cannot be quantized, build the plan
   (app/core/tempo_map.py), check the disk, register the copy as a queued job
   and put it in the import queue. One copy is made at a time, and none while a
   fill, a split, a re-extract or a MIDI run is writing into the original.
2. `run_quantize` (the queue worker): plan again from the grid as it is now,
   stretch every stem of the original through the tempo map
   (app/core/time_stretch.py), store each in the format the original keeps, and
   write the copy's metadata.json, all into `<id>.partial` beside the jobs.
3. One `os.replace` of `<id>.partial` onto `<id>`, after every file and the
   folder are on the disk. A folder named `.partial` fails JOB_ID_RE, so
   nothing adopts it as a song, and `sweep_partials` removes what a killed
   process left at startup.

A copy still being made is not saved to registry.json (registry._is_persisted):
it has no folder yet, so a restart forgets it and the user asks again.

What the copy does not hold yet: the beat grid, sections, lyrics and MIDI of
the original. Their times move with the tempo map and are rewritten in a later
step (`TempoPlan.warp` is the one function for it). Takes, the video and the
original's source are never copied.
"""

from __future__ import annotations

import asyncio
import copy
import errno
import logging
import math
import os
import re
import shutil
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from app.core.beat_grid import read_grid
from app.core.config import (
    EXTRA_STEM_NAMES,
    JOB_ID_RE,
    QUANTIZE_DISK_MARGIN,
    QUANTIZE_SECONDS_PER_AUDIO_SECOND,
    STEM_NAMES,
)
from app.core.models import FINISHED_STATUSES, Job, JobCancelled, _set, clean_derived_from
from app.core.registry import all_jobs, is_real_entry, mark_stems_complete, parts_on_disk
from app.core.registry import get as registry_get
from app.core.registry import persist as registry_persist
from app.core.registry import register as registry_register
from app.core.settings import fsync_dir
from app.core.stem_files import open_stem, stem_exists, stem_info, stem_path, stem_url
from app.core.stem_parts import NATIVE_PART_NAMES
from app.core.tempo_map import QuantizeRefused, TempoPlan, default_target_bpm, plan_quantize
from app.core.time_stretch import StretchError, render_sections
from app.pipeline import jobqueue
from app.pipeline.collect import remove_job_dir
from app.pipeline.runner import _pipeline_lock, _write_metadata
from app.pipeline.stem_storage import StemStorageError, encode_and_verify, kept_like

logger = logging.getLogger("stemdeck.quantize")

PARTIAL_SUFFIX = ".partial"
_PARTIAL_RE = re.compile(r"^[a-f0-9]{12}\.partial\Z")
# Every stem file a song can hold, in the order a copy lists them: the same
# names stem_storage keeps in the song's format.
STORED_NAMES: tuple[str, ...] = (
    *STEM_NAMES,
    *EXTRA_STEM_NAMES,
    *NATIVE_PART_NAMES,
    "original",
    "mix",
)
# Bytes of one sample of a stem while it is a WAV (PCM_16, what separation writes).
_WAV_BYTES_PER_SAMPLE = 2

# What a refusal's code means as an HTTP status, for app/api/quantize.py. Not a
# refusal of the request's shape (that is the 422 FastAPI answers itself): the
# song, or the machine, cannot take a copy now.
REFUSAL_STATUS: dict[str, int] = {
    "no_grid": 422,
    "bad_grid": 422,
    "too_few_beats": 422,
    "irregular": 422,
    "bad_tempo": 422,
    "bad_duration": 422,
    "ratio": 422,
    "is_copy": 422,
    "no_stems": 422,
    "not_done": 409,
    "trashed": 409,
    "busy": 409,
    "render_busy": 409,
    "disk": 507,
}

# Fields of the original a copy keeps as they are: the same recording, so the
# same tags, identity, key, loudness and separation settings. Copied deeply, so
# the original's own dicts are never shared.
_KEPT_FIELDS = (
    "thumbnail",
    "key",
    "scale",
    "key_confidence",
    "lufs",
    "peak_db",
    "dynamic_range",
    "loudness_version",
    "loudness_remeasured",
    "stem_presence",
    "tags",
    "audio_tags",
    "identity",
    "artist",
    "work",
    "separation_model",
    "separation_quality",
    "stem_models",
    "stem_model_fallbacks",
    "stem_gain",
    "selected_stems",
    "selected_parts",
)

# One request at a time decides whether a copy may start.
_start_lock = threading.Lock()


class QuantizeFailed(RuntimeError):
    """A render stopped for a reason the user can be told in one sentence.
    `code` is a stable key for the page; the message names no path."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Prepared:
    """Everything a copy of one song needs, worked out before anything is
    written: the tempo map and what it costs."""

    plan: TempoPlan
    stems_dir: Path
    names: tuple[str, ...]
    sample_rate: int
    # What one stem is as a WAV, the largest file the render holds at a time.
    one_wav_bytes: int
    default_bpm: float | None
    stem_format: str | None
    # The stems as the original keeps them, summed, and the copy's estimate.
    source_bytes: int
    bytes_needed: int
    bytes_free: int
    seconds_estimate: float

    @property
    def disk_ok(self) -> bool:
        return self.bytes_free >= self.bytes_needed


def _title_for(parent: Job, tempo_bpm: float) -> str:
    return f"{parent.title or 'Untitled'} (quantized {round(tempo_bpm, 2):g} BPM)"


def render_in_flight_from(job_id: str) -> bool:
    """Whether a copy of `job_id` is queued or being made, so its files must
    not go. Read from the registry, so no state of its own can fall behind."""
    return any(
        j.derived_from is not None
        and j.derived_from.get("job_id") == job_id
        and j.status not in FINISHED_STATUSES
        for j in all_jobs().values()
    )


def _stems_dir_of(job_id: str, jobs_dir: Path) -> Path:
    """The stems folder of an original, resolved and kept inside the jobs
    folder. The id came from a registry record, which is checked anyway."""
    if not JOB_ID_RE.match(job_id):
        raise QuantizeRefused("no_stems", "The song has no stems to quantize.")
    stems_dir = (jobs_dir / job_id / "stems").resolve()
    if not stems_dir.is_dir() or not stems_dir.is_relative_to(jobs_dir.resolve()):
        raise QuantizeRefused("no_stems", "The song has no stems to quantize.")
    return stems_dir


def check_original(parent: Job) -> None:
    """Raise QuantizeRefused unless `parent` can be copied now.

    A copy is made from a finished song that is in the library, that is not a
    copy itself (one level only: quantize the original), and that nothing is
    writing into."""
    if parent.status != "done":
        raise QuantizeRefused("not_done", "The song has not finished separating.")
    if parent.trashed_at is not None:
        raise QuantizeRefused("trashed", "The song is in the Trash.")
    if parent.derived_from is not None:
        raise QuantizeRefused(
            "is_copy", "This song is already a quantized copy. Quantize the original."
        )
    if parent.post_hoc_running():
        raise QuantizeRefused("busy", "The song is being worked on. Try again when it is done.")


def prepare(parent: Job, jobs_dir: Path, bpm: float | None) -> Prepared:
    """The tempo map for `parent` at `bpm` (the tempo that fits its beats best
    when None), the stems it covers and what the copy costs. Reads the grid the
    way the page and the exports do (the user's own edits win). Writes nothing.

    Raises QuantizeRefused: check_original's codes, "no_stems", and the tempo
    map's (tempo_map.plan_quantize), "ratio" among them."""
    check_original(parent)
    stems_dir = _stems_dir_of(parent.id, jobs_dir)
    names = tuple(n for n in STORED_NAMES if stem_exists(stems_dir, n))
    if not names:
        raise QuantizeRefused("no_stems", "The song has no stems to quantize.")
    try:
        infos = [stem_info(stem_path(stems_dir, n)) for n in names]
    except Exception as exc:
        raise QuantizeRefused("no_stems", "A stem of the song cannot be read.") from exc
    sample_rate = infos[0].samplerate
    duration = max(i.frames / i.samplerate for i in infos)
    grid, edited = read_grid(stems_dir)
    plan = plan_quantize(grid, duration=duration, target_bpm=bpm, edited=edited)
    default_bpm = default_target_bpm(grid["beats"]) if grid is not None else None

    source_bytes = sum(stem_path(stems_dir, n).stat().st_size for n in names)
    stretch = plan.dst_duration / plan.src_duration
    # The stems as the copy keeps them (about the original's size, by the
    # length), with the margin, plus the one WAV a stem is while it is encoded.
    channels = max(i.channels for i in infos)
    one_wav = math.ceil(plan.dst_duration * sample_rate) * channels * _WAV_BYTES_PER_SAMPLE
    needed = math.ceil(QUANTIZE_DISK_MARGIN * source_bytes * stretch) + one_wav
    free = _free_bytes(jobs_dir)
    return Prepared(
        plan=plan,
        stems_dir=stems_dir,
        names=names,
        sample_rate=sample_rate,
        one_wav_bytes=one_wav,
        default_bpm=default_bpm,
        stem_format=parent.stem_format,
        source_bytes=source_bytes,
        bytes_needed=needed,
        bytes_free=free,
        seconds_estimate=round(
            len(names) * plan.dst_duration * QUANTIZE_SECONDS_PER_AUDIO_SECOND, 1
        ),
    )


def _free_bytes(folder: Path) -> int:
    try:
        return shutil.disk_usage(folder).free
    except OSError:
        # The folder has to exist for the answer; the render makes it. Ask the
        # nearest folder that does.
        probe = folder
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        return shutil.disk_usage(probe).free


def require_disk(prepared: Prepared) -> None:
    if not prepared.disk_ok:
        raise QuantizeRefused(
            "disk",
            "There is not enough free disk space for the copy.",
            {"bytes_needed": prepared.bytes_needed, "bytes_free": prepared.bytes_free},
        )


def start(parent: Job, bpm: float | None, jobs_dir: Path) -> tuple[Job, Prepared]:
    """Queue a copy of `parent` at `bpm`. Returns the copy's job, registered and
    in the queue, and the plan it will render.

    Raises QuantizeRefused (see prepare, and "render_busy" while another copy
    is queued or being made, "disk" when the copy would not fit). Nothing is
    written to disk: the copy's folder appears whole at the end of its render."""
    with _start_lock:
        if any(
            j.derived_from is not None and j.status not in FINISHED_STATUSES
            for j in all_jobs().values()
        ):
            raise QuantizeRefused(
                "render_busy", "A quantized copy is already being made. Try again when it is done."
            )
        prepared = prepare(parent, jobs_dir, bpm)
        require_disk(prepared)
        new_id = uuid.uuid4().hex[:12]
        tempo = prepared.plan.target_bpm
        title = _title_for(parent, tempo)
        child = Job(
            id=new_id,
            status="queued",
            title=title,
            duration_sec=prepared.plan.dst_duration,
            bpm=round(tempo),
            tempo_stability=100,
            # Still a local: source with no file kept, so a fill or a re-split
            # of the copy is refused as it is for any upload with none, and
            # unique, so the library never merges it with the original.
            source_url=f"local:{title} ({new_id[:6]})",
            derived_from=clean_derived_from(
                {
                    "job_id": parent.id,
                    "kind": "quantize",
                    "tempo_bpm": tempo,
                    "made_at": time.time(),
                }
            ),
            auto_lyrics=False,
        )
        for name in _KEPT_FIELDS:
            setattr(child, name, copy.deepcopy(getattr(parent, name)))
        registry_register(child)
    jobqueue.enqueue(child.id)
    logger.info(
        "[%s] quantize queued from %s at %.3f BPM: %d sections, %d stems",
        child.id,
        parent.id,
        tempo,
        len(prepared.plan.sections),
        len(prepared.names),
    )
    return child, prepared


# ── The render ──


def _check_cancel(job: Job) -> None:
    if job.cancel_requested:
        raise JobCancelled()


def _fsync_file(path: Path) -> None:
    # Opened for writing: Windows only flushes a handle that can write.
    with open(path, "r+b") as fh:
        os.fsync(fh.fileno())


def _read_stem(path: Path) -> tuple[np.ndarray, int]:
    """A stem as float32 (channels, samples) and its rate, in its own samples
    whatever it is stored as (stem_files.open_stem)."""
    with open_stem(path) as f:
        rate = int(f.samplerate)
        data = f.read(dtype="float32", always_2d=True)
    return np.ascontiguousarray(data.T, dtype=np.float32), rate


def _write_wav(path: Path, audio: np.ndarray, rate: int) -> None:
    """`audio` (channels, samples) as the 16-bit WAV every separation writes,
    on the disk before it returns. Clipped to full scale first: a stretch can
    overshoot by a hair, and libsndfile does not clip a float it converts."""
    import soundfile as sf

    out = np.clip(audio.T, -1.0, 1.0)
    with sf.SoundFile(
        str(path), "w", samplerate=rate, channels=audio.shape[0], subtype="PCM_16", format="WAV"
    ) as f:
        f.write(out)
    _fsync_file(path)


def _require_space(folder: Path, need: int) -> None:
    free = _free_bytes(folder)
    if free < need:
        raise QuantizeFailed("disk", "The disk is full. The original was not changed.")


def _render_stems(job: Job, prepared: Prepared, parent: Job, partial: Path) -> None:
    stems_out = partial / "stems"
    stems_out.mkdir(parents=True)
    total = len(prepared.names)
    plan = prepared.plan
    for i, name in enumerate(prepared.names):
        _check_cancel(job)
        # The WAV and, for a lossy original, its encode beside it.
        _require_space(partial, prepared.one_wav_bytes * 2)
        _set(job, stage=f"Quantizing {name}...", progress=i / total)
        source = stem_path(prepared.stems_dir, name)
        audio, rate = _read_stem(source)
        out, _joins = render_sections(audio, rate, plan.sections, check=lambda: _check_cancel(job))
        del audio
        wav = stems_out / f"{name}.wav"
        _write_wav(wav, out, rate)
        del out
        kept = kept_like(parent, source)
        if kept is not None:
            # The original keeps its stems as MP3 or Opus, so the copy does:
            # encoded, verified against the WAV (length and alignment), then
            # the WAV goes. One more generation of loss for a lossy original.
            encoded = stems_out / f"{name}{kept.ext}"
            encode_and_verify(job, wav, encoded, kept)
            wav.unlink()
        _set(job, progress=(i + 1) / total)
    _check_cancel(job)


def _finish_copy(job: Job, parent: Job, prepared: Prepared, partial: Path) -> None:
    """The copy's job record and metadata.json, from what is now in `partial`."""
    stems_out = partial / "stems"
    names_out = set(prepared.names)
    listed = [
        {"name": n, "url": stem_url(job.id, stems_out, n)}
        for n in ("original", *STEM_NAMES, *EXTRA_STEM_NAMES)
        if n in names_out
    ]
    has_split = all(n in names_out for n in EXTRA_STEM_NAMES)
    selected = [n for n in parent.selected_stems if n in names_out]
    first = stem_path(stems_out, prepared.names[0])
    rate = int(prepared.sample_rate)
    out_frames = stem_info(first).frames
    kept = kept_like(parent, stem_path(prepared.stems_dir, prepared.names[0]))
    _set(
        job,
        stems=listed,
        parts=parts_on_disk(job.id, stems_out),
        selected_stems=selected or [n for n in STEM_NAMES if n in names_out],
        mix_url=stem_url(job.id, stems_out, "mix") if "mix" in names_out else None,
        vocal_split="done" if has_split else "none",
        duration_sec=out_frames / rate,
        stem_format=kept.fmt if kept is not None else "wav",
        stem_mp3_kbps=kept.kbps if kept is not None and kept.fmt == "mp3" else None,
    )
    _write_metadata(job, partial)
    if not (partial / "metadata.json").is_file():
        raise QuantizeFailed("write", "The copy could not be saved.")
    mark_stems_complete(partial)


def _render(job: Job, jobs_dir: Path) -> None:
    """The whole render, blocking. Raises JobCancelled, QuantizeRefused,
    QuantizeFailed, OSError, StretchError or StemStorageError; the caller
    removes the partial folder either way."""
    link = job.derived_from or {}
    parent = registry_get(str(link.get("job_id")))
    if parent is None:
        raise QuantizeRefused("no_stems", "The original song is no longer in the library.")
    _check_cancel(job)
    prepared = prepare(parent, jobs_dir, float(link["tempo_bpm"]))
    require_disk(prepared)
    final = jobs_dir / job.id
    partial = jobs_dir / f"{job.id}{PARTIAL_SUFFIX}"
    if final.exists():
        raise QuantizeFailed("write", "The copy could not be saved.")
    if partial.exists():
        shutil.rmtree(partial)
    started = time.monotonic()
    _set(job, stage="Quantizing...", progress=0.0)
    _render_stems(job, prepared, parent, partial)
    _finish_copy(job, parent, prepared, partial)
    _check_cancel(job)
    # Every file and the folder are on the disk. The rename is the one step that
    # makes the copy a song, and it is whole or it is not there.
    fsync_dir(partial / "stems")
    fsync_dir(partial)
    os.replace(partial, final)
    fsync_dir(jobs_dir)
    logger.info(
        "[%s] quantized from %s at %.3f BPM: %d stems, %d sections, %.1fs",
        job.id,
        parent.id,
        prepared.plan.target_bpm,
        len(prepared.names),
        len(prepared.plan.sections),
        time.monotonic() - started,
    )


# What a person is told. Fixed sentences, never the exception's own words.
_FAILED_MESSAGE = "Quantize failed. The original was not changed."


def _failure(exc: BaseException) -> tuple[str, str, str]:
    """(code, what the job's `error` says, `error_detail`) for a render that
    failed. The code is one the page translates."""
    if isinstance(exc, QuantizeRefused):
        return exc.code, f"{exc} The original was not changed.", exc.code
    if isinstance(exc, QuantizeFailed):
        return exc.code, str(exc), exc.code
    if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
        return "disk", "The disk is full. The original was not changed.", "disk"
    if isinstance(exc, StretchError | StemStorageError):
        return "engine", _FAILED_MESSAGE, "engine"
    return "failed", _FAILED_MESSAGE, "failed"


async def run_quantize(job: Job, jobs_dir: Path) -> None:
    """Make the copy `job` stands for. Called by the queue (jobqueue._dispatch)
    when its turn comes. Settles the job as done, cancelled or error, removes
    the partial folder on anything but done, and never raises."""
    partial = jobs_dir / f"{job.id}{PARTIAL_SUFFIX}"
    try:
        async with _pipeline_lock:
            await asyncio.to_thread(_render, job, jobs_dir)
    except Exception as exc:
        await asyncio.to_thread(_remove_partial, partial)
        if isinstance(exc, JobCancelled) or job.cancel_requested:
            logger.info("[%s] quantize cancelled", job.id)
            # Never "stopped": there are no files to keep (settle_cancelled).
            _set(job, status="cancelled", stage="Cancelled")
        elif jobqueue.is_stopping():
            # The shutdown ended the encoder under it. Not saved, so nothing
            # resumes: the copy is simply not made, as after any restart.
            logger.info("[%s] quantize interrupted by shutdown: %s", job.id, exc)
            return
        else:
            code, message, detail = _failure(exc)
            logger.exception("[%s] quantize failed (%s)", job.id, code)
            _set(job, status="error", stage="Error: Quantize failed", error=message)
            job.error_detail = detail
        await asyncio.to_thread(registry_persist, jobs_dir)
        await jobqueue.finish_deferred_delete(job, jobs_dir)
        return
    # A cancel that arrived after the last check lost the race, and the copy is
    # whole. Left set, it would cancel the next thing run on this song.
    job.cancel_requested = False
    job.stop_requested = False
    _set(job, status="done", progress=1.0, stage="Done")
    await asyncio.to_thread(registry_persist, jobs_dir)
    await jobqueue.finish_deferred_delete(job, jobs_dir)


def _remove_partial(partial: Path) -> None:
    if partial.exists() and not remove_job_dir(partial):
        logger.warning("could not remove %s", partial.name)


def sweep_partials(jobs_dir: Path) -> int:
    """Remove the `<id>.partial` folders a killed process left in the jobs
    folder. Returns how many went. At startup only, before the queue runs
    anything: a render in flight would own the one it is writing. Nothing but
    a real folder with that exact name shape is touched."""
    if not jobs_dir.is_dir():
        return 0
    gone = 0
    for entry in jobs_dir.iterdir():
        if not _PARTIAL_RE.match(entry.name) or not entry.is_dir() or not is_real_entry(entry):
            continue
        if remove_job_dir(entry):
            gone += 1
        else:
            logger.warning("stale quantize folder not removed: %s", entry.name)
    return gone


def result_summary(prepared: Prepared) -> dict[str, Any]:
    """The plan as the page shows it (GET .../quantize/plan, and the answer to
    the request that starts a copy)."""
    plan = prepared.plan
    return {
        "target_bpm": plan.target_bpm,
        "default_bpm": prepared.default_bpm,
        "beats": len(plan.beats_src),
        "tail_ignored": plan.tail_ignored,
        "sections": len(plan.sections),
        "min_ratio": round(plan.min_ratio, 4),
        "max_ratio": round(plan.max_ratio, 4),
        "max_move_ms": round(plan.max_move_ms, 2),
        "max_residual_ms": round(plan.max_residual_ms, 3),
        "tolerance_ms": plan.tolerance_ms,
        "duration": plan.src_duration,
        "new_duration": plan.dst_duration,
        "stems": list(prepared.names),
        "stem_format": prepared.stem_format or "wav",
        "lossy": prepared.stem_format in ("mp3", "opus"),
        "bytes_needed": prepared.bytes_needed,
        "bytes_free": prepared.bytes_free,
        "disk_ok": prepared.disk_ok,
        "seconds_estimate": prepared.seconds_estimate,
    }
