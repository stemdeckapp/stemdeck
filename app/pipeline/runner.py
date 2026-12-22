from __future__ import annotations

import asyncio
import json
import logging
import shutil
import subprocess
import time
import traceback
from datetime import UTC, datetime
from pathlib import Path

from app.core.config import (
    DEMUCS_MODEL,
    IDENTIFY_GRACE_SEC,
    LYRICS_IDENTITY_WAIT_SEC,
    LYRICS_LOOKUP_GRACE_SEC,
    TIMEOUT_FFMPEG,
)
from app.core.models import Job, JobCancelled, _set, settle_cancelled
from app.core.online_sources import ONLINE_SOURCES_OFF_CAUSE, OnlineSourcesOff
from app.core.redact import redact
from app.core.registry import (
    is_upload,
    keep_added_time,
    mark_stems_complete,
    parts_on_disk,
    saved_fields,
)
from app.core.registry import persist as persist_registry
from app.core.settings import get_cookies_file
from app.core.stem_parts import NATIVE_PARENTS, parent_of
from app.pipeline import jobqueue, stem_plan
from app.pipeline.analyze import analyze, refine_key_from_stems
from app.pipeline.beatgrid import compute_beat_grid
from app.pipeline.cancel import check_cancel as _check_cancel
from app.pipeline.cancel import run_registered
from app.pipeline.collect import (
    cleanup_source,
    collect,
    compute_stem_peaks,
    make_original_track,
    make_selected_mix,
    remove_job_dir,
)
from app.pipeline.download import download
from app.pipeline.errors import classify_failure
from app.pipeline.identify import IdentifyLookup, release_source
from app.pipeline.lyrics_lookup import LyricsLookup
from app.pipeline.lyrics_retime import retime_after_separation
from app.pipeline.sections import detect_sections
from app.pipeline.separate import separate
from app.pipeline.stem_level import level_records
from app.pipeline.stem_storage import store_stems
from app.pipeline.transcribe import transcribe_lyrics

logger = logging.getLogger("stemdeck.pipeline")


def _rmtree(path: Path) -> None:
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        # Already removed: the goal of the delete is met.
        pass
    except Exception:
        logger.warning("failed to remove %s", path, exc_info=True)


# Only one heavy job runs at a time -- Demucs is GPU/CPU-hungry.
_pipeline_lock = asyncio.Semaphore(1)


def _extract_video_track(job: Job, source: Path, job_dir: Path) -> None:
    """For an .mp4 upload, preserve a silent video-only track at
    video.mp4 so the studio can later mux it with a custom stem mix
    into an MP4 (issue #219). Stream-copies the video (no
    re-encode) -- fast and lossless.

    Best-effort: an .mp4 with no video stream (audio-only container)
    fails harmlessly and leaves has_video false."""
    from app.core.config import ffmpeg_executable

    dest = job_dir / "video.mp4"
    cmd = [
        ffmpeg_executable(),
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        str(source),
        "-an",  # drop audio -- the mix is added at export time
        "-c:v",
        "copy",
        "-movflags",
        "+faststart",
        "-y",
        str(dest),
    ]
    try:
        returncode = run_registered(job, cmd, TIMEOUT_FFMPEG).returncode
    except (OSError, subprocess.SubprocessError) as e:
        # ffmpeg missing or timed out. Distinct from an .mp4 that simply has no
        # video stream, and the only one of the two worth surfacing (#436).
        dest.unlink(missing_ok=True)
        job.video_status = "failed"
        logger.warning("video extract failed for job %s: %s", job.id, e)
        return
    if returncode != 0 or not dest.is_file() or dest.stat().st_size == 0:
        dest.unlink(missing_ok=True)
        job.video_status = "unavailable"
        logger.info("no video track preserved for job %s (source has no video stream?)", job.id)
        return
    job.has_video = True
    job.video_status = "ok"


def _prepare_local_source(job: Job, source: Path, job_dir: Path) -> Path:
    """Transcode any local upload to 16-bit 44.1 kHz stereo WAV before
    handing it to Demucs. Normalises MP3 and non-standard WAV formats
    (24-bit, 32-bit float, high sample rate, multi-channel) that Demucs
    would otherwise process silently and output as silence.

    For .mp4 uploads, first preserves a silent video.mp4 for later
    MP4 export. Deletes the original source file after a
    successful transcode."""
    from app.core.config import ffmpeg_executable

    dest = job_dir / "source.wav"
    if source.resolve() == dest.resolve():
        return source

    _set(job, stage="Preparing audio...")
    if source.suffix.lower() == ".mp4":
        _extract_video_track(job, source, job_dir)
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
    result = run_registered(job, cmd, TIMEOUT_FFMPEG)
    if result.returncode != 0:
        raise RuntimeError(
            "ffmpeg transcode failed: " + result.stderr.decode("utf-8", errors="replace").strip()
        )
    source.unlink(missing_ok=True)
    return dest


def _lap(job: Job, name: str, start: float) -> float:
    """Record a stage duration in job.stage_timings; returns a new start mark.
    Timings feed the one-line completion summary, metadata.json, and the
    failure quarantine's error.txt (#293). A new dict each time: a registry
    save reads the old one from another thread, without a lock this takes."""
    now = time.monotonic()
    job.stage_timings = {**(job.stage_timings or {}), name: round(now - start, 1)}
    return now


def _presence_from_rms(rms_values: dict[str, float]) -> dict[str, int]:
    """Normalize per-stem RMS to 0-100 relative to the loudest stem -- exact
    logic the old analyze.compute_stem_presence used, now fed by the single
    streamed pass in compute_stem_peaks (#287) instead of a second full
    decode of every stem."""
    if not rms_values:
        return {}
    max_rms = max(rms_values.values())
    if max_rms < 1e-9:
        return {name: 0 for name in rms_values}
    return {name: max(0, min(100, round(rms / max_rms * 100))) for name, rms in rms_values.items()}


def _part_presence(classic_rms: dict[str, float], part_rms: dict[str, float]) -> dict[str, int]:
    """Each part's presence on the classic stems' 0-100 scale: its RMS as a
    percentage of the loudest classic stem's (_presence_from_rms), capped at
    100. Empty when there is no classic stem to measure against."""
    if not part_rms or not classic_rms:
        return {}
    loudest = max(classic_rms.values())
    if loudest < 1e-9:
        return dict.fromkeys(part_rms, 0)
    return {name: max(0, min(100, round(rms / loudest * 100))) for name, rms in part_rms.items()}


def _settle_selected_parts(job: Job, part_names: list[str]) -> None:
    """Keep only the picked parts of a family the job made. A part picked for
    guitar or other when the job made no parts of that family (a classic
    model, a mixed plan, a stand-in, a full disk) leaves its parent picked,
    whole, as jobs.py recorded it: the parent holds that part's signal. The
    vocal parts are made later, by the split, and are left as they are."""
    picked = job.selected_parts
    if not picked:
        return
    made = set(part_names)
    kept = [name for name in picked if parent_of(name) not in NATIVE_PARENTS or name in made]
    if kept != picked:
        logger.info(
            "[%s] parts picked that this job did not make, played as their parent: %s",
            job.id,
            ", ".join(name for name in picked if name not in kept),
        )
    job.selected_parts = kept or None


def _run_common(job: Job, source: Path, job_dir: Path) -> None:
    """Analyze → separate → collect → mix. Shared by both YouTube and local
    upload pipelines after their respective source acquisition steps."""
    _check_cancel(job)
    mark = time.monotonic()
    analyze(job, source)
    mark = _lap(job, "analyze", mark)
    _check_cancel(job)
    stems_root = separate(job, source, job_dir)
    mark = _lap(job, "separate", mark)
    found = collect(stems_root, job_dir)
    stems_dir = job_dir / "stems"
    # Deleting the source is the bulk of disk reclaim per job, and it happens
    # before the ffmpeg amix steps below in case scratch space is tight. But
    # only a job that can fetch its source again is allowed to give it up.
    #
    # An upload is the one copy StemDeck will ever have. Throwing it away means
    # the track can never be separated again -- not with a different model, not
    # at all -- and the person who imported it may no longer have the file
    # either. A link costs a re-download; an upload costs the recording.
    if not is_upload(job):
        # A fingerprint still reading the source would make the delete fail
        # on Windows. It finished long ago, so this is nearly always a no-op.
        release_source(job.id)
        cleanup_source(job_dir)
    job.stems = [{"name": name, "url": f"/api/jobs/{job.id}/stems/{name}.wav"} for name in found]
    # The part files a DeFormer job keeps beside guitar and other, whole
    # families only; their own field, never in `stems` (app.core.stem_parts).
    job.parts = parts_on_disk(job.id, stems_dir)
    part_names = [entry["name"] for entry in job.parts or ()]
    _settle_selected_parts(job, part_names)
    _check_cancel(job)
    # The key was first estimated from the mix, before separation. The stems
    # are better evidence, the bass line above all (#726). Keeps the first
    # estimate on any failure. Counted in "post", not as a stage of its own:
    # the timings' order is a contract (tests/test_identify_regressions.py).
    refine_key_from_stems(job, stems_dir)
    _check_cancel(job)
    _set(job, stage="Mixing tracks...")
    original_path = make_original_track(job, job_dir, stems_dir)
    if original_path is not None:
        job.stems.insert(
            0,
            {
                "name": "original",
                "url": f"/api/jobs/{job.id}/stems/original.wav",
            },
        )
    _check_cancel(job)
    mix_path = make_selected_mix(job, stems_dir, found, part_names)
    if mix_path is not None:
        job.mix_url = f"/api/jobs/{job.id}/stems/{mix_path.name}"
    _check_cancel(job)

    all_stem_names = [s["name"] for s in job.stems] + part_names
    if mix_path is not None and mix_path.stem not in all_stem_names:
        all_stem_names.append(mix_path.stem)
    # "original"/"mix" get peaks (all_stem_names) but are excluded from
    # presence (found -- the demucs-produced stems only), matching the old
    # two-pass behavior.
    rms_values = compute_stem_peaks(stems_dir, all_stem_names)
    classic_rms = {name: rms for name, rms in rms_values.items() if name in found}
    # The parts on the same scale: their RMS against the loudest classic
    # stem, so a classic song's presence is what it always was.
    job.stem_presence = {
        **_presence_from_rms(classic_rms),
        **_part_presence(
            classic_rms, {name: rms for name, rms in rms_values.items() if name in part_names}
        ),
    }
    # And each stem's RMS itself, with the file it is of: the level a lane's
    # MIDI is played at, on either audio engine (stem_level.py).
    job.stem_rms = level_records(stems_dir, rms_values) or None
    mark = _lap(job, "post", mark)

    # Beat grid for the click track. Runs last and swallows its own failures:
    # by this point the job is fully usable, and a missing grid only costs the
    # metronome. compute_beat_grid never raises, but the guard stays so a
    # future change there can't take the whole pipeline down with it.
    try:
        compute_beat_grid(stems_dir)
    except Exception:
        logger.exception("beat grid stage failed for job %s", job.id)
    mark = _lap(job, "beatgrid", mark)

    # Automatic sections are suggestions and never make an otherwise usable
    # separation fail. Cancellation remains authoritative so a user can still
    # stop a long CPU inference pass immediately.
    #
    # The flag comes from the job, captured when it was created, not from the
    # setting as it stands now. This stage is the last thing the pipeline does,
    # so "now" can be many minutes after the user asked -- and the toggle clears
    # itself on the next song they open. Reading it here let an import silently
    # lose a pass its owner had already waited for.
    _check_cancel(job)
    if job.auto_sections and job.sections is None and job.duration_sec and job.duration_sec > 0:
        _set(job, stage="Analyzing song structure...")
        try:
            sections = detect_sections(job, stems_dir, job.duration_sec)
            if sections:
                _set(job, sections=sections, sections_source="automatic")
        except JobCancelled:
            raise
        except Exception:
            logger.exception("section analysis stage failed for job %s", job.id)
    _lap(job, "sections", mark)


def _run_with_band_lookup(job: Job, source: Path, job_dir: Path) -> None:
    """_run_common, with the band the artist tag names looked up beside it (#699).

    Started as soon as the tags are known, which is now for both pipelines:
    a link's come with its download, an upload's were read when it arrived.
    The lookup is two small web requests and separation takes minutes, so by
    the time the job is done the answer has long been waiting, and the wait
    below is for nothing. When it has not arrived, the job waits at most
    IDENTIFY_GRACE_SEC and finishes without it; the page then looks for
    the band itself when the track is opened.

    The band is found through the recording the job is identified as
    (identify.py: an AcoustID fingerprint of the source, or a MusicBrainz
    search by the tags), which runs in the same thread first.

    Only a pipeline that got to the end keeps the answer: a cancel or a
    failure raises out of _run_common, past finish(), and nothing is written.
    """
    lookup = IdentifyLookup.start(job, [source])
    # Lyrics only when Detect lyrics was on for this job (False skips all
    # three stages below; None, a job from before the setting, looks as it
    # always did).
    want_lyrics = job.auto_lyrics is not False
    # The lyrics, on the same terms: LRCLIB beside separation, lyrics.json
    # written only by a pipeline that got to the end. Looked up by the
    # identity once the identification has it, else by the tags.
    lyrics = (
        LyricsLookup.start(
            job,
            job_dir,
            identity=(lambda: lookup.wait_identity(LYRICS_IDENTITY_WAIT_SEC)) if lookup else None,
        )
        if want_lyrics
        else None
    )
    _run_common(job, source, job_dir)
    if lookup is not None:
        mark = time.monotonic()
        lookup.finish(job, IDENTIFY_GRACE_SEC)
        # What the lookup cost the import, which should be nothing (#293).
        _lap(job, "identify_wait", mark)
    if lyrics is not None:
        mark = time.monotonic()
        lyrics.finish(job, job_dir, LYRICS_LOOKUP_GRACE_SEC)
        _lap(job, "lyrics_wait", mark)
    if not want_lyrics:
        return
    # Lyrics from the vocals stem, only when the lookup found none: last,
    # because it needs both the stem and the lookup's answer. Never raises
    # but for a cancel.
    mark = time.monotonic()
    transcribe_lyrics(job, job_dir)
    _lap(job, "transcribe", mark)
    # LRCLIB lyrics whose timing nothing confirmed, timed line by line to the
    # vocals (lyrics_retime.py): after the above, whose transcript it reuses.
    # Never raises but for a cancel.
    mark = time.monotonic()
    retime_after_separation(job, job_dir)
    _lap(job, "retime", mark)


def _store_stems(job: Job, job_dir: Path) -> None:
    """WAV or MP3 storage of the stems (#783). Last, once no stage reads the
    stems any more: separation and every analysis ran on the WAVs. Never
    fails the song; store_stems keeps the WAVs on any failure, and the guard
    is for a future change there, as for the beat grid."""
    _check_cancel(job)
    mark = time.monotonic()
    try:
        store_stems(job, job_dir)
    except JobCancelled:
        raise
    except Exception:
        logger.exception("stem storage stage failed for job %s; stems kept as WAV", job.id)
        _set(job, stem_format="wav", stem_mp3_kbps=None)
    _lap(job, "store", mark)


def _mark_stems_complete(job: Job, job_dir: Path) -> None:
    """Last: nothing writes into stems/ after it. A failure costs the marker,
    not the song, whose stems are whole: failing the job would delete them.
    A song without the marker is rebuilt by the metadata.json it gets once
    done, as a song made before the marker is."""
    try:
        mark_stems_complete(job_dir)
    except OSError:
        logger.exception("[%s] could not mark the stems complete", job.id)


def _run_blocking(job: Job, url: str, job_dir: Path) -> None:
    _check_cancel(job)
    mark = time.monotonic()
    source = download(job, url, job_dir)
    _lap(job, "download", mark)
    _run_with_band_lookup(job, source, job_dir)
    _store_stems(job, job_dir)
    _mark_stems_complete(job, job_dir)


def _run_local_blocking(job: Job, source_path: Path, job_dir: Path) -> None:
    _check_cancel(job)
    mark = time.monotonic()
    source = _prepare_local_source(job, source_path, job_dir)
    _lap(job, "prepare", mark)
    _run_with_band_lookup(job, source, job_dir)
    _store_stems(job, job_dir)
    _mark_stems_complete(job, job_dir)


def _write_metadata(job: Job, job_dir: Path) -> None:
    meta = {
        "title": job.title,
        "thumbnail": job.thumbnail,
        "audio_tags": job.audio_tags,
        "identity": job.identity,
        "artist": job.artist,
        "work": job.work,
        "duration_sec": job.duration_sec,
        "bpm": job.bpm,
        "key": job.key,
        "scale": job.scale,
        "key_confidence": job.key_confidence,
        "lufs": job.lufs,
        "peak_db": job.peak_db,
        "dynamic_range": job.dynamic_range,
        "loudness_version": job.loudness_version,
        "loudness_remeasured": job.loudness_remeasured,
        "tempo_stability": job.tempo_stability,
        "stem_presence": job.stem_presence,
        "stem_rms": job.stem_rms,
        "sections": job.sections,
        "sections_source": job.sections_source,
        # This write replaces the whole file, so anything the user saved on
        # the song before a run finishes again has to be carried in it (#1075).
        "timeline_tags": job.timeline_tags,
        "tags": job.tags,
        "has_video": job.has_video,
        "video_status": job.video_status,
        "compute_device": job.compute_device,
        "gpu_fallback": job.gpu_fallback,
        "stage_timings": job.stage_timings,
        "stem_format": job.stem_format,
        "stem_mp3_kbps": job.stem_mp3_kbps,
        **saved_fields(job),
    }
    try:
        (job_dir / "metadata.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    except OSError:
        logger.warning("could not write metadata.json for job %s", job.id, exc_info=True)


# Files worth keeping in a quarantined failure dir. Everything else (a link's
# source download, stem WAVs, video) is deleted first -- evidence must stay
# KB-scale, not GB-scale. An upload's source.* is kept as well (see
# _quarantine_failed_job).
_QUARANTINE_KEEP = frozenset(("error.txt", "metadata.json"))


def _quarantine_failed_job(job: Job, job_dir: Path, jobs_dir: Path, exc: Exception) -> None:
    """Preserve failure evidence instead of destroying it (#277).

    Writes error.txt (stage, device, model, timings, classified cause, stderr
    tail, full traceback), strips the heavy audio payloads, and moves the dir
    to jobs/failed/<id> where sweep_failed_jobs expires it after FAILED_TTL.
    Best-effort throughout: any step failing falls back to plain removal so a
    pathological error can never leak disk.

    Except for an upload's source.*. It goes to the quarantine with the
    evidence, and if the quarantine itself fails its folder is left where it
    is. Same reason the runner never deletes it on success: a link can be
    fetched again, an upload is the one copy StemDeck has, and a failure (out
    of memory, disk full, a killed worker) says nothing about the file."""
    tail: list[str] = getattr(exc, "tail", None) or []
    cause = classify_failure(
        "\n".join([*tail, repr(exc)]),
        source_url=job.source_url,
        cookies_set=get_cookies_file() is not None,
    )
    detail = cause
    # error_detail reaches the client directly (job state, notification card,
    # and the report URL's "what" field) -- redact before the [:200] truncation,
    # not after, so a redaction placeholder never gets cut in half.
    #
    # Prefer the stderr tail, which only SeparationError carries. Without the
    # fallback, every yt-dlp failure arrived as the bare word "unknown" with no
    # message at all, and the only way to find out what happened was to read
    # data/logs/ (#434).
    message = redact(tail[-1]) if tail else redact(str(exc))
    if message.strip():
        detail += f" — {message[:200]}"
    job.error_detail = detail

    try:
        # Strip heavy payloads: the quarantine keeps diagnostics, not audio.
        # First, so an upload's folder left behind by a failure below (disk
        # full writing error.txt) holds no stems for restore() to adopt.
        keep_source = is_upload(job)
        for p in list(job_dir.iterdir()):
            if p.name in _QUARANTINE_KEEP or (keep_source and p.name.startswith("source.")):
                continue
            if p.is_dir():
                shutil.rmtree(p, ignore_errors=True)
            else:
                p.unlink(missing_ok=True)

        # title/source stay unredacted: they never leave this file (the
        # /failure API's allowlist excludes both, see app/api/jobs.py), so
        # this is purely local diagnostic value for the person looking at
        # their own disk. Everything below IS served to the client and is
        # redacted accordingly -- exc!r can embed a source URL (yt-dlp errors
        # often do), and the stderr tail/traceback can carry either a source
        # URL or the reporter's home directory.
        redacted_tail = [redact(line) for line in tail]
        lines = [
            f"time: {datetime.now(UTC).isoformat(timespec='seconds')}",
            f"job: {job.id}",
            f"title: {job.title or '(unknown)'}",
            f"source: {job.source_url or '(unknown)'}",
            f"stage: {job.stage_message}",
            f"device: {job.compute_device or getattr(exc, 'device', None) or '(not reached)'}",
            f"model: {DEMUCS_MODEL}",
            f"stem models: {stem_plan.describe(job.stem_models)}",
            f"stem model fallbacks: {stem_plan.describe_fallbacks(job.stem_model_fallbacks)}",
            f"cause: {cause}",
            f"timings: {json.dumps(job.stage_timings) if job.stage_timings else '(none)'}",
            f"exception: {redact(repr(exc))}",
        ]
        if redacted_tail:
            lines += ["", "--- stderr tail ---", *redacted_tail]
        tb = redact("".join(traceback.format_exception(type(exc), exc, exc.__traceback__))).rstrip()
        if tb:
            lines += ["", "--- traceback ---", tb]
        (job_dir / "error.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")

        failed_root = jobs_dir / "failed"
        failed_root.mkdir(parents=True, exist_ok=True)
        dest = failed_root / job.id
        if dest.exists():
            shutil.rmtree(dest, ignore_errors=True)
        shutil.move(str(job_dir), str(dest))
        logger.info("[%s] failure evidence kept at %s", job.id, dest)
    except Exception:
        if is_upload(job):
            logger.warning(
                "[%s] quarantine failed; upload left at %s", job.id, job_dir, exc_info=True
            )
            return
        logger.warning("[%s] quarantine failed; removing job dir", job.id, exc_info=True)
        _rmtree(job_dir)


async def _wait_for_online_sources(job: Job, jobs_dir: Path) -> None:
    """Settle a link whose turn came while online sources are off (#1089).

    Not a failure: nothing is wrong with the link, the user has not turned
    online sources on, or turned them off while it waited. So no traceback,
    no quarantine and no deleted folder: the job is "stopped", the state a
    link taken out of the Queue ends in, and Extract runs it again once
    online sources are on (Extract is gated on them too). error_detail
    carries the cause code alone, so the page can say why it stopped."""
    logger.info("[%s] online sources are off; the link waits as stopped", job.id)
    release_source(job.id)
    _set(
        job,
        status="stopped",
        stage="Stopped",
        progress=0.0,
        error=None,
        error_detail=ONLINE_SOURCES_OFF_CAUSE,
    )
    await asyncio.to_thread(persist_registry, jobs_dir)
    await jobqueue.finish_deferred_delete(job, jobs_dir)


async def _run_async(
    job: Job,
    job_dir: Path,
    jobs_dir: Path,
    blocking_fn,
    *fn_args: object,
    error_msg: str = "Audio processing failed. Please try again.",
) -> None:
    """Common async wrapper: acquires the pipeline lock, runs blocking_fn in a
    thread, then handles success / cancel / error outcomes uniformly."""
    # Before the run writes into the folder and moves its time: a link's
    # folder is made just now, and a song added before the add time was kept
    # gets it here.
    await asyncio.to_thread(keep_added_time, job, job_dir)
    try:
        async with _pipeline_lock:
            await asyncio.to_thread(blocking_fn, job, *fn_args, job_dir)
    except Exception as e:
        if isinstance(e, OnlineSourcesOff) and not job.cancel_requested:
            await _wait_for_online_sources(job, jobs_dir)
            return
        if not isinstance(e, JobCancelled) and not job.cancel_requested:
            if jobqueue.is_stopping():
                # The shutdown killed the demucs worker under this job, which
                # reads exactly like a crash. Failing it deleted an upload. Its
                # status stays resumable and the next start queues it again.
                logger.info("[%s] interrupted by shutdown: %s", job.id, e)
                return
            logger.exception("pipeline failed for job %s: %s", job.id, e)
            # A fingerprint may still have the source open (Windows).
            release_source(job.id)
            # Off the loop: stripping and moving a multi-GB folder on a NAS
            # stalled every stream and request. The status changes after it,
            # so the first "error" a page sees already carries error_detail
            # and nothing can delete the folder mid-move.
            await asyncio.to_thread(_quarantine_failed_job, job, job_dir, jobs_dir, e)
            _set(job, status="error", stage="Error: Processing failed", error=error_msg)
            # Emptied from the Trash while its folder moved. Before the
            # persist, which forgets a deletion whose folder is gone.
            await jobqueue.finish_deferred_delete(job, jobs_dir)
            await asyncio.to_thread(persist_registry, jobs_dir)
            return
        logger.info(
            "pipeline cancelled%s for job %s",
            " (wrapped)" if not isinstance(e, JobCancelled) else "",
            job.id,
        )
        if job.stop_requested:
            # A stopped job keeps its source, in the Library (#772) or the
            # Trash (#748). Its half-written separation is of no use and can
            # be large; Extract clears the same folder (reset_for_rerun).
            # Cleared before the status changes, so nothing that sees
            # "stopped" can still find it.
            await asyncio.to_thread(shutil.rmtree, job_dir / DEMUCS_MODEL, ignore_errors=True)
        remove_files = settle_cancelled(job)
        await asyncio.to_thread(persist_registry, jobs_dir)
        release_source(job.id)
        # A job stopped from the Trash keeps its files until the Trash is
        # emptied (#748). A plain cancel's folder is retried like delete_job's
        # removal: right after the cancel terminated ffmpeg or the demucs
        # worker, Windows can still hold one of its files, and a single attempt
        # left the folder behind for good.
        if remove_files and not await asyncio.to_thread(remove_job_dir, job_dir):
            logger.warning("[%s] cancelled job's folder could not be removed", job.id)
        await jobqueue.finish_deferred_delete(job, jobs_dir)
        return
    # A cancel or a trash that arrived after the last stage checked for it lost
    # the race, and the job finished anyway. Left set, the flags would make
    # every later vocal split, section run or lyric timing on this done job
    # cancel itself at once, until the next restart (#748).
    job.cancel_requested = False
    job.stop_requested = False
    _set(job, status="done", progress=1.0, stage="Done")
    _write_metadata(job, job_dir)
    await asyncio.to_thread(persist_registry, jobs_dir)
    # Emptied from the Trash while it finished anyway.
    await jobqueue.finish_deferred_delete(job, jobs_dir)
    # One-line per-job summary: the timing telemetry that makes performance
    # regressions (and the CPU-vs-GPU question) answerable from logs (#293).
    t = job.stage_timings or {}
    logger.info(
        "[%s] done device=%s model=%s plan: %s fallbacks: %s %s total=%.1fs",
        job.id,
        job.compute_device or "n/a",
        DEMUCS_MODEL,
        stem_plan.describe(job.stem_models),
        stem_plan.describe_fallbacks(job.stem_model_fallbacks),
        " ".join(f"{k}={v}s" for k, v in t.items()),
        sum(t.values()),
    )


async def run_pipeline(job: Job, url: str, jobs_dir: Path) -> None:
    job_dir = jobs_dir / job.id
    try:
        job_dir.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        logger.exception("pipeline failed for job %s: %s", job.id, e)
        _set(
            job,
            status="error",
            stage="Error: Processing failed",
            error="Audio processing failed. Please try another video.",
        )
        await asyncio.to_thread(persist_registry, jobs_dir)
        return
    await _run_async(
        job,
        job_dir,
        jobs_dir,
        _run_blocking,
        url,
        error_msg="Audio processing failed. Please try another video.",
    )


async def run_local_pipeline(job: Job, source_path: Path, jobs_dir: Path) -> None:
    """Run the stem-separation pipeline for a locally uploaded file.
    The job directory and source file are already present on disk (created
    by the API handler before this task is scheduled)."""
    job_dir = jobs_dir / job.id
    await _run_async(job, job_dir, jobs_dir, _run_local_blocking, source_path)
