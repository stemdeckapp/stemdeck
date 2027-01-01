"""Separate only the stems a song does not have yet (#804).

Extract on a song that is already in the library never separates it over
again: the stems it has are kept as they are, byte for byte, and only a stem it
is missing is made, with the same model per stem (the plan recorded as
stem_models) and quality the song was separated with, so the new stem adds up
with the old ones to the original. A stem that
appears on disk while this runs is never replaced either.

The run works on a stand-in Job with the song's id, so the song itself stays
"done" with its diagnostics (device, timings, progress) untouched while it
plays; only its stem list, presence and peaks gain the new stems. Everything
the separation writes goes into a scratch folder inside the song's folder,
removed afterwards whatever happens.

A fill never makes a part (app.core.stem_parts): only the classic stems
missing are placed, whatever else the run wrote. A missing guitar or "other"
whose whole family of DeFormer parts is on disk is not separated again: it is
the sum of those parts, written from them, so the family still adds up to its
parent and no part is dropped. A separated parent would not be the one the
parts were made from, and the parts would have to go with no undo to keep
them. A family missing a part is no family (parts_on_disk does not list it),
so its parent is separated as before, and the part files left are not
touched. The vocals keep what they always did: a missing vocals is separated
again and Lead + Backing stay as they are.

Blocking: the caller runs it with asyncio.to_thread under _pipeline_lock.
"""

from __future__ import annotations

import logging
import os
import shutil
import threading
import uuid
from pathlib import Path

from app.core import stem_models
from app.core.config import DEMUCS_MODEL, STEM_NAMES, TIMEOUT_FFMPEG, ffmpeg_executable
from app.core.models import Job
from app.core.registry import parts_on_disk
from app.core.stem_files import open_stem, stem_exists, stem_info, stem_path, stem_url
from app.core.stem_models import MODELS, model_available
from app.core.stem_parts import NATIVE_PARENTS, PARTS
from app.pipeline import stem_plan
from app.pipeline.cancel import check_cancel, run_registered
from app.pipeline.collect import merge_stem_peaks, presence_for_split
from app.pipeline.download import download
from app.pipeline.separate import separate
from app.pipeline.stem_storage import store_split_stems

logger = logging.getLogger("stemdeck.stem_fill")

# The quality a song separated before it was recorded is filled with: the
# default, which is what every song had before "best" was offered.
FALLBACK_QUALITY = "standard"

# The stand-in of each fill running now, by song id: its stages read the
# stand-in's flag, not the song's, so this is how POST .../cancel reaches them.
_STAND_INS: dict[str, Job] = {}
_STAND_INS_LOCK = threading.Lock()


class FillRefused(Exception):
    """The song cannot be filled as asked. `code` is a fixed word the API
    turns into a safe message: "no_source", "model", "model_unavailable",
    "model_removed"."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def recorded_plan(job: Job) -> dict[str, str]:
    """The plan the song was separated with, to separate its missing stems
    the same way, so they add up with the ones it has.

    A song separated before plans were recorded (stem_models None) was made
    with its base model alone. FillRefused("model") when the plan names a
    model this version does not know, or one that cannot make that stem;
    FillRefused("model_removed") when it names a model the person added and
    has removed since; FillRefused("model_unavailable") when it names one
    this install cannot run (its package is missing here, or a model the
    person added that is not usable now: refused, or its file changed). Never
    the current Settings: they may have changed since the song was separated.

    A fill never stands another model in for one that cannot run: a stem
    made with another model would not add up with the ones on disk."""
    base = job.separation_model or DEMUCS_MODEL
    if job.stem_models is None:
        return stem_plan.base_plan(base)
    # A stem this version cannot choose (a newer version's plan, read back
    # after a downgrade) is refused too: "other" here would hold what that
    # stem held there, and the stems would not add up. A model the person
    # added passes by its shape here and is classified below.
    try:
        plan = stem_plan.check_plan(job.stem_models, base=base, allow_gone=True)
    except ValueError:
        raise FillRefused("model") from None
    added = sorted({m for m in plan.values() if stem_models.is_user_model(m)})
    entries = {m: stem_models.user_model_entry(m) for m in added}
    if any(entry is None for entry in entries.values()):
        raise FillRefused("model_removed")
    for stem, model_id in plan.items():
        if model_id not in entries:
            continue
        declared = entries[model_id].get("stems")
        if not (isinstance(declared, (list, tuple)) and stem in declared):
            raise FillRefused("model")
    for model_id in sorted(set(plan.values())):
        if model_id in entries and not stem_models.user_model_usable(model_id):
            raise FillRefused("model_unavailable")
        if model_id in MODELS and (
            not model_available(model_id) or stem_models.weights_missing(model_id)
        ):
            raise FillRefused("model_unavailable")
    return plan


def cancel_fill(job_id: str) -> bool:
    """Ask the running fill of `job_id` to stop. True when one was running."""
    with _STAND_INS_LOCK:
        stand_in = _STAND_INS.get(job_id)
        if stand_in is None:
            return False
        stand_in.cancel_requested = True
        return True


def missing_stems(stems_dir: Path, wanted: list[str]) -> list[str]:
    """The base stems in `wanted` with no file in `stems_dir`, in order."""
    return [n for n in STEM_NAMES if n in wanted and not stem_exists(stems_dir, n)]


def _as_wav(stand_in: Job, source: Path, work: Path) -> Path:
    """`source` itself when it is a WAV, else a 44.1 kHz 16-bit WAV of it in
    `work`. The song's own source is only read, never moved or deleted."""
    if source.suffix.lower() == ".wav":
        return source
    dest = work / "source.wav"
    cmd = [
        ffmpeg_executable(),
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        str(source),
        "-ar",
        "44100",
        "-ac",
        "2",
        "-sample_fmt",
        "s16",
        "-y",
        str(dest),
    ]
    result = run_registered(stand_in, cmd, TIMEOUT_FFMPEG)
    if result.returncode != 0 or not dest.is_file():
        raise RuntimeError("could not prepare the source for separation")
    return dest


def _place(src: Path, dest: Path) -> bool:
    """Move a new stem into place unless a file is already there. The move is
    a rename inside the song's folder, so the stem appears whole or not at
    all. Returns whether it was placed."""
    if not src.is_file() or dest.exists():
        return False
    tmp = dest.with_name(f".{dest.stem}.{uuid.uuid4().hex}.fill.wav")
    try:
        shutil.move(str(src), tmp)
        if dest.exists():
            return False
        os.replace(tmp, dest)
        return True
    finally:
        tmp.unlink(missing_ok=True)


def from_parts(stems_dir: Path, missing: list[str]) -> list[str]:
    """The stems of `missing` made again as the sum of their parts: guitar
    and "other" when every part of their family is on disk."""
    return [
        name
        for name in missing
        if name in NATIVE_PARENTS and all(stem_exists(stems_dir, p) for p in PARTS[name])
    ]


# Frames summed at a time: about 1.5 s of audio.
_SUM_BLOCK = 1 << 16


def _sum_parts(stems_dir: Path, parent: str, dest: Path) -> None:
    """Write the sum of `parent`'s parts to `dest`, a 16-bit WAV at their
    rate, in one pass a block at a time. A sum past full scale is clipped
    there, as the parent itself was written under it."""
    import numpy as np
    import soundfile as sf

    paths = [stem_path(stems_dir, p) for p in PARTS[parent]]
    infos = [stem_info(p) for p in paths]
    rate, channels = infos[0].samplerate, max(i.channels for i in infos)
    if any(i.samplerate != rate for i in infos):
        raise RuntimeError("the parts are at different sample rates")
    frames = max(i.frames for i in infos)
    handles = []
    try:
        for p in paths:
            handles.append(open_stem(p))
        with sf.SoundFile(
            str(dest), "w", samplerate=rate, channels=channels, subtype="PCM_16", format="WAV"
        ) as out:
            done = 0
            while done < frames:
                n = min(_SUM_BLOCK, frames - done)
                acc = np.zeros((n, channels), dtype=np.float64)
                for h in handles:
                    data = h.read(n, dtype="float64", always_2d=True)
                    if data.shape[1] == 1 and channels > 1:
                        data = np.repeat(data, channels, axis=1)
                    acc[: data.shape[0]] += data
                out.write(np.clip(np.rint(acc * 32768.0), -32768, 32767).astype(np.int16))
                done += n
    finally:
        for h in handles:
            h.close()


def fill_stems(job: Job, job_dir: Path, wanted: list[str], source: Path | None) -> list[str]:
    """Separate the stems of `wanted` the song has no file for and add them.

    `source`: the upload kept beside the song, or None for a link, which is
    downloaded again. Returns the names added (empty when none was missing).
    Raises FillRefused when the song cannot be filled the way it was
    separated, and any separation error as it is. A missing parent whose
    parts are all on disk is their sum, with no separation (module
    docstring)."""
    stems_dir = job_dir / "stems"
    missing = missing_stems(stems_dir, wanted)
    if not missing:
        return []
    summed = from_parts(stems_dir, missing)
    separated = [n for n in missing if n not in summed]
    plan: dict[str, str] | None = None
    url = None if source is not None else (job.source_url or "")
    if separated:
        model = job.separation_model or DEMUCS_MODEL
        if model != DEMUCS_MODEL:
            # A different model's stems would not add up with these.
            raise FillRefused("model")
        plan = recorded_plan(job)
        if source is None and (not url or url.startswith("local:")):
            raise FillRefused("no_source")

    with _STAND_INS_LOCK:
        # A cancel sent while the fill waited for the pipeline is on the song.
        stand_in = Job(
            id=job.id,
            source_url=job.source_url,
            title=job.title,
            cancel_requested=job.cancel_requested,
        )
        _STAND_INS[job.id] = stand_in
    work = job_dir / f".fill-{uuid.uuid4().hex[:8]}"
    added: list[str] = []
    try:
        check_cancel(stand_in)
        work.mkdir()
        for name in summed:
            dest = work / "parts" / f"{name}.wav"
            dest.parent.mkdir(exist_ok=True)
            _sum_parts(stems_dir, name, dest)
            check_cancel(stand_in)
            if _place(dest, stems_dir / f"{name}.wav"):
                added.append(name)
        if separated:
            src = download(stand_in, url, work) if source is None else source
            src = _as_wav(stand_in, src, work)
            # The separation only looks at the flag once it is over.
            check_cancel(stand_in)
            quality = job.separation_quality or FALLBACK_QUALITY
            stems_root = separate(stand_in, src, work, quality=quality, plan=plan)
            # Only the classic stems missing: never a part the run also wrote.
            for name in separated:
                if _place(stems_root / f"{name}.wav", stems_dir / f"{name}.wav"):
                    added.append(name)
    finally:
        with _STAND_INS_LOCK:
            _STAND_INS.pop(job.id, None)
        shutil.rmtree(work, ignore_errors=True)
    if not added:
        return []

    # The peaks are read from the new WAVs first, with one stem whose presence
    # is known so the new ones land on the same scale; then they are kept the
    # way the song keeps its stems (#783). Neither raises.
    reference = next((n for n in (job.stem_presence or {}) if stem_exists(stems_dir, n)), None)
    scan = [*([reference] if reference and reference not in added else []), *added]
    rms_values = merge_stem_peaks(stems_dir, scan)
    store_split_stems(job, stems_dir, added)
    if reference:
        extra = presence_for_split(rms_values, job.stem_presence, reference=reference)
        if extra:
            job.stem_presence = {**(job.stem_presence or {}), **extra}
    known = {s.get("name") for s in job.stems}
    for name in added:
        if name not in known:
            job.stems.append({"name": name, "url": stem_url(job.id, stems_dir, name)})
    # Unchanged by a fill, but the record says what is on disk. Left alone
    # when it already does, so a song without parts keeps parts None.
    parts = parts_on_disk(job.id, stems_dir)
    if [p["name"] for p in parts or []] != [p.get("name") for p in job.parts or []]:
        job.parts = parts
    logger.info("[%s] filled missing stems: %s", job.id, ", ".join(added))
    return added
