from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import re
import shutil
import stat
import subprocess
import threading
import time
import unicodedata
import uuid
from collections import deque
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field, StrictBool, field_validator

from app.api.takes import cancel_job_renders, forget_job_locks
from app.core.beat_grid import read_grid as read_beat_grid
from app.core.config import (
    DISCOGS_LOOKUP_BUDGET_SEC,
    JOB_ID_RE,
    JOBS_DIR,
    LIBRARY_RACY_WINDOW_NS,
    LOUDNESS_UPGRADE_QUEUE_MAX,
    LYRICS_LOOKUP_BUDGET_SEC,
    LYRICS_OFFSET_MAX_SEC,
    LYRICS_TIMED_MAX_CHARS,
    MAX_PENDING_UPLOAD_JOBS,
    MAX_PENDING_URL_JOBS,
    RETIME_DELETE_WAIT_SEC,
    STEM_NAMES,
    TIMEOUT_FETCH_TAGS,
    TIMEOUT_IDENTIFY_BACKFILL,
    TIMEOUT_LYRICS_LOOKUP,
    TIMEOUT_WORK_BACKFILL,
    TRACK_TITLE_MAX_CHARS,
    TRANSCRIBE_MODEL_CPU,
    TRANSCRIBE_MODEL_GPU,
    UPLOAD_EXTS,
    WHISPER_FILES,
    ffprobe_executable,
)
from app.core.model_inventory import whisper_file
from app.core.models import (
    FINISHED_STATUSES,
    LOUDNESS_VERSION,
    CopyInProgress,
    Job,
    JobBusy,
    JobCancelled,
    _set,
    settle_cancelled,
)
from app.core.online_sources import OnlineSourcesOff, require_online_sources
from app.core.registry import all_jobs as registry_all_jobs
from app.core.registry import get as registry_get
from app.core.registry import get_proc as registry_get_proc
from app.core.registry import is_upload, keep_added_time, metadata_lock, saved_fields
from app.core.registry import mark_deleted as registry_mark_deleted
from app.core.registry import operation as registry_operation
from app.core.registry import pending_count as registry_pending_count
from app.core.registry import persist as registry_persist
from app.core.registry import register_if_capacity as registry_register_if_capacity
from app.core.registry import remove as registry_remove
from app.core.registry import requeue_if_capacity as registry_requeue_if_capacity
from app.core.registry import set_favorite as registry_set_favorite
from app.core.registry import set_trashed as registry_set_trashed
from app.core.settings import (
    fsync_dir,
    get_acoustid_api_key,
    get_auto_lyrics,
    get_auto_sections,
    get_demucs_device,
    get_discogs_token,
    get_max_duration_sec,
    get_max_upload_mb,
    get_online_sources,
    transcribe_lyrics_enabled,
)
from app.core.stem_files import stem_path, stem_url
from app.core.stem_models import SELECTABLE_STEMS
from app.core.stem_parts import PART_NAMES, import_choice, split_choice
from app.core.stems_location import is_relocating
from app.core.versions import (
    MAX_VERSIONS,
    VERSION_ID_RE,
    VERSION_NAME_MAX_CHARS,
    active_of,
    clean_name,
    clean_stems,
    make_version,
    versions_of,
)
from app.core.vocal_split_outcome import CANCELLED as SPLIT_CANCELLED
from app.core.vocal_split_outcome import WORKER_FAILED as SPLIT_WORKER_FAILED
from app.core.vocal_split_outcome import message_for as split_message_for
from app.pipeline import discogs, jobqueue, stem_reextract, vocal_split_status
from app.pipeline.analyze import dynamic_range_db, measure_loudness
from app.pipeline.artist_lookup import tagged_artist_name
from app.pipeline.audio_tags import probe_tags
from app.pipeline.backing import forget_job as forget_backing
from app.pipeline.collect import merge_stem_peaks, presence_for_split, remove_job_dir
from app.pipeline.download import InvalidYouTubeURL, fetch_audio_tags, validate_youtube_url
from app.pipeline.errors import classify_failure
from app.pipeline.identify import can_identify_title, identify_and_find_band, release_source
from app.pipeline.lyrics_align import detect_offset
from app.pipeline.lyrics_edit import LineChanged, clean_line_text, edit_entry
from app.pipeline.lyrics_lookup import (
    _TEXT_MAX_CHARS,
    LyricsChanged,
    NoLyricsInText,
    NotTheseLyrics,
    build_query,
    candidates_path,
    copy_lyrics,
    edit_line,
    find_lyrics,
    import_lyrics,
    keep_answer,
    lookup_lyrics,
    lyrics_path,
    lyrics_settled,
    read_candidates,
    read_lyrics,
    saved_lyrics_belong,
    set_lyrics_offset,
    set_user_synced,
)
from app.pipeline.lyrics_retime import (
    RetimeFailed,
    RetimeRun,
    cancel_run,
    claim_run,
    current_run,
    forget_run,
    lyric_pairs,
    retime_job,
    wait_run_ended,
)
from app.pipeline.lyrics_retime import saved_view as saved_retime_view
from app.pipeline.quantize import render_in_flight_from
from app.pipeline.runner import _pipeline_lock
from app.pipeline.stem_fill import FillRefused, cancel_fill, fill_stems, missing_stems
from app.pipeline.stem_storage import store_split_stems
from app.pipeline.transcribe import detect_blocker, detect_lyrics, whisper_models_dir, worker_device
from app.pipeline.vocal_split import VocalSplitError, split_vocals
from app.pipeline.work_lookup import find_work, might_have_work

router = APIRouter(tags=["jobs"])
logger = logging.getLogger("stemdeck.api")

_MB = 1024 * 1024
_SETTINGS_HINT = "You can change the limit in Settings."
_WS_RE = re.compile(r"\s+")

# Now that imports queue instead of running immediately, a full queue is a
# capacity statement the user can act on, not a transient "try again".
_URL_QUEUE_FULL_DETAIL = (
    f"Queue is full ({MAX_PENDING_URL_JOBS} links waiting) - cancel a job or wait"
)
_UPLOAD_QUEUE_FULL_DETAIL = (
    f"Upload queue is full ({MAX_PENDING_UPLOAD_JOBS} waiting) - cancel a job or wait"
)


def _sanitize_title(filename: str) -> str:
    """Strip extension, normalize whitespace, cap at 120 chars."""
    stem = Path(filename).stem
    return _WS_RE.sub(" ", stem).strip()[:120]


def _probe_duration(path: Path) -> float:
    """Run ffprobe to get file duration in seconds."""
    result = subprocess.run(
        [
            ffprobe_executable(),
            "-v",
            "quiet",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        capture_output=True,
        # See the note in pipeline/separate.py: text=True alone decodes with the
        # Windows locale encoding and a stray byte in ffprobe's output would
        # fail the upload outright.
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
    )
    if result.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {result.stderr.strip()}")
    try:
        return float(result.stdout.strip())
    except ValueError as e:
        raise RuntimeError(f"ffprobe returned non-numeric duration: {result.stdout!r}") from e


def _check_file_size(file_obj: object) -> int:
    """Seek to end, return size, rewind. Operates on the SpooledTemporaryFile
    backing a starlette UploadFile — synchronous, suitable for to_thread."""
    file_obj.seek(0, 2)  # type: ignore[union-attr]
    size = file_obj.tell()  # type: ignore[union-attr]
    file_obj.seek(0)  # type: ignore[union-attr]
    return size


def _copy_to_dest(src_file: object, dest: Path) -> None:
    """Copy SpooledTemporaryFile contents to dest. Synchronous, run in thread."""
    with dest.open("wb") as out:
        shutil.copyfileobj(src_file, out)  # type: ignore[arg-type]


def _rmtree_job(job_id: str) -> bool:
    """Remove a job's directory. False means files are still on disk.

    The outcome used to be swallowed, so delete_job dropped the registry entry
    whether or not anything was actually deleted -- and restore() then adopted
    the surviving directory on the next start, which is how deleted songs came
    back (#521). The retry lives in remove_job_dir, shared with the runner's
    cancel path (#749)."""
    return remove_job_dir(JOBS_DIR / job_id)


# GET /api/jobs reports every finished song's files as present or missing, on
# every call (#976). Asking the disk afresh each time cost two path resolves, a
# stat and a directory listing per song, which is one network round trip after
# another on an SMB or NAS library. The answer is now kept per song, beside the
# identity and modification time of the stems folder it was read from, and used
# only while one lstat of that folder still returns exactly those values. The
# song folder itself is checked from one listing of the jobs folder per request
# (_LibraryView), not one call per song.
#
# What invalidates it: deleting, renaming or replacing the song folder or its
# stems folder (the folder is gone from the listing, the lstat fails, or the
# identity changes), adding or removing a file directly in the stems folder
# (its modification time changes), either folder turned into a link or junction
# (no longer a plain folder, so the full check runs and refuses a target
# outside the library, as the serving routes do). Nothing expires on a timer,
# because nothing needs to: every change that alters the answer alters the key.
# The jobs folder is not part of the key: JOBS_DIR is fixed for the life of the
# process (a library move restarts it), and any other path to the same folder
# goes through a link, which the plain-folder checks already refuse to trust.
#
# What it cannot see: a stems folder put back with its exact identity and
# modification time, which only a timestamp-preserving copy onto the same file
# ID does. A change made within LIBRARY_RACY_WINDOW_NS of a listing could leave
# the time unchanged on a filesystem that stores it coarsely (FAT keeps two
# seconds), so a folder that recent is never trusted; a file server whose
# clock runs behind this machine's narrows that guard by the difference.
_DirKey = tuple[int, int, int]  # st_dev, st_ino, st_mtime_ns
_stems_answers: dict[str, tuple[_DirKey, bool]] = {}
_no_source_seen: dict[str, _DirKey] = {}


def _dir_key(st: os.stat_result) -> _DirKey:
    return (st.st_dev, st.st_ino, st.st_mtime_ns)


class _LibraryView:
    """One request's look at the jobs folder: JOBS_DIR resolved once, and,
    for a request about many songs, one listing of it that says which song
    folders exist and are plain folders, without a call per song."""

    def __init__(self, *, listed: bool) -> None:
        self.root = JOBS_DIR.resolve()
        self._entries: dict[str, os.DirEntry] | None = None
        if listed:
            try:
                with os.scandir(JOBS_DIR) as it:
                    self._entries = {entry.name: entry for entry in it}
            except OSError:
                self._entries = None

    def song_dir_is_plain(self, job_id: str) -> bool:
        """Whether the song folder is a plain folder, not a file, link or
        junction. Raises FileNotFoundError when it is not there.

        Only the kind is read from the listing, never the time: NTFS updates
        the copy of a folder's times kept in its parent's index lazily, so a
        listing can show a song folder's old modification time after
        something was added to it."""
        if self._entries is None:
            return _is_plain_dir(os.lstat(JOBS_DIR / job_id))
        entry = self._entries.get(job_id)
        if entry is None:
            raise FileNotFoundError(job_id)
        if not entry.is_dir(follow_symlinks=False):
            return False
        if os.name == "nt":
            # Carried by the listing on Windows, so this costs no call. A
            # junction reports itself as a folder and is told apart here.
            return _is_plain_dir(entry.stat(follow_symlinks=False))
        return True


def _is_plain_dir(st: os.stat_result) -> bool:
    """A real folder: not a file, and not a link or junction (lstat follows
    neither, and a junction still reports itself as a folder)."""
    return stat.S_ISDIR(st.st_mode) and not (
        getattr(st, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def _settled(st: os.stat_result) -> bool:
    """Changed long enough ago for its modification time to be trusted."""
    return time.time_ns() - st.st_mtime_ns >= LIBRARY_RACY_WINDOW_NS


def _stems_missing_on_disk(job_id: str, jobs_root: Path) -> bool:
    """The full check: resolves the stems folder, refuses one that leads out
    of the library (the serving routes refuse it too), and lists it."""
    stems_dir = (JOBS_DIR / job_id / "stems").resolve()
    if not stems_dir.is_relative_to(jobs_root):
        return True
    return not stems_dir.is_dir() or not any(stems_dir.iterdir())


def _job_files_missing(job: Job, view: _LibraryView | None = None) -> bool:
    """True when a "done" job's stem files are gone from disk: the folder was
    deleted or moved outside the app, not just an in-flight relocation (#354),
    which is a known, temporary absence and must not flap the library."""
    if is_relocating():
        return False
    view = view or _LibraryView(listed=False)
    try:
        song_dir_plain = view.song_dir_is_plain(job.id)
        stems = os.lstat(JOBS_DIR / job.id / "stems")
    except FileNotFoundError:
        return True
    except OSError:
        return _stems_missing_on_disk(job.id, view.root)
    if not song_dir_plain or not _is_plain_dir(stems) or not _settled(stems):
        return _stems_missing_on_disk(job.id, view.root)
    key = _dir_key(stems)
    kept = _stems_answers.get(job.id)
    if kept is not None and kept[0] == key:
        return kept[1]
    missing = _stems_missing_on_disk(job.id, view.root)
    _stems_answers[job.id] = (key, missing)
    return missing


def _fill_source_format(job: Job) -> None:
    """Uploads made before the format was recorded still have it on disk: the
    kept source is source.<ext>, the extension it was validated against. Kept
    on the job once found, and persisted with it next time. Uploads finished
    before sources were kept have nothing to find and stay None, which the
    client shows as the plain note; for those the empty answer is kept beside
    the song folder's identity and modification time, so the folder is
    searched again only once an entry in it has been added, removed or
    renamed, or the folder itself replaced."""
    try:
        # The folder's own lstat, not the listing's copy (see song_dir_is_plain).
        song_dir = os.lstat(JOBS_DIR / job.id)
    except OSError:
        song_dir = None
    key = None
    if song_dir is not None and _is_plain_dir(song_dir) and _settled(song_dir):
        key = _dir_key(song_dir)
        if _no_source_seen.get(job.id) == key:
            return
    source = _retained_source(job.id)
    if source is not None:
        job.source_format = source.suffix.lower().removeprefix(".")
        _no_source_seen.pop(job.id, None)
    elif key is not None:
        _no_source_seen[job.id] = key


def _job_state(job: Job, view: _LibraryView | None = None) -> dict:
    """job.to_state() with "done" downgraded to "unavailable" when the stem
    files are missing from disk - ground truth for the client, replacing the
    old approach of the frontend guessing from a 404 or a disappearance from
    the job list, neither of which caught a job whose registry entry survived
    but whose stems folder did not."""
    if job.source_format is None and (job.source_url or "").startswith("local:"):
        _fill_source_format(job)
    state = job.to_state()
    if job.status == "done" and _job_files_missing(job, view):
        state["status"] = "unavailable"
    return state


class JobRequest(BaseModel):
    url: str
    # Subset of stems to include in the post-processing "selected mix"
    # audio file. None = all 6 (no extra mix produced; would equal the
    # original). Unknown stem names are dropped silently rather than
    # rejected, so a future model with extra stems doesn't break older
    # clients pinning the old set.
    stems: list[str] | None = None
    # Lead + Backing (#848): split the vocals once the job is done. Ignored
    # when the selection has no vocals.
    vocal_split: bool = False


def _import_choice(names: object) -> tuple[list[str], list[str] | None]:
    """(selected_stems, selected_parts) of a new job (stem_parts.import_choice):
    a part picked lanes its parent, so a choice of parts is never dropped nor
    turned into every stem. 422 for a parent named with one of its parts."""
    try:
        return import_choice(names if isinstance(names, list) else None, STEM_NAMES)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e)) from None


def _note_split_request(job: Job) -> None:
    """Say in the log that Lead + Backing came with the import, so the log
    tells a split that was never asked for from one that ran."""
    if job.vocal_split_wanted:
        logger.info("[%s] vocal split requested with the import", job.id)


@router.post("")
async def create_job(request: Request) -> dict[str, str]:
    """Submit a YouTube URL (JSON body) or upload an audio file (multipart/form-data)
    to start a stem-separation job. Returns the new job ID."""
    ct = request.headers.get("content-type", "")
    if "multipart/form-data" in ct:
        return await _create_local_job(request)
    return await _create_youtube_job(request)


async def _create_youtube_job(request: Request) -> dict[str, str]:
    # A link is fetched with yt-dlp, so it is refused while online sources are
    # off (#1089), before the body is read. An upload never comes here.
    require_online_sources()
    try:
        body = await request.json()
    except Exception as e:
        raise HTTPException(status_code=422, detail=f"Invalid JSON: {e}") from e
    try:
        payload = JobRequest(**body)
    except Exception as e:
        raise HTTPException(status_code=422, detail=str(e)) from e

    try:
        url = validate_youtube_url(payload.url)
    except InvalidYouTubeURL as e:
        raise HTTPException(status_code=422, detail=str(e)) from e

    selected, selected_parts = _import_choice(payload.stems)

    job = Job(
        id=uuid.uuid4().hex[:12],
        selected_stems=selected,
        selected_parts=selected_parts,
        source_url=url,
        # Captured now, not when the sections stage is reached: that is the
        # last thing the pipeline does, and the toggle clears itself as soon
        # as the user opens another song.
        auto_sections=get_auto_sections(),
        auto_lyrics=get_auto_lyrics(),
        vocal_split_wanted=payload.vocal_split and "vocals" in selected,
    )
    if not registry_register_if_capacity(job, MAX_PENDING_URL_JOBS):
        raise HTTPException(status_code=503, detail=_URL_QUEUE_FULL_DETAIL)
    jobqueue.enqueue(job.id)
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    _note_split_request(job)
    return {"job_id": job.id}


def _size_mb(n: int) -> int:
    """Whole MB, rounded up, so a file just over the limit never reads as "400 MB, limit is 400 MB"."""
    return -(-n // _MB)


async def _create_local_job(request: Request) -> dict[str, str]:
    # Fast pre-check: if already at capacity, reject before touching disk.
    # The real atomic check happens in register_if_capacity after the upload.
    # Only other uploads count here: a queue full of links costs no disk and
    # must not block a file import.
    if registry_pending_count(uploads=True) >= MAX_PENDING_UPLOAD_JOBS:
        raise HTTPException(status_code=503, detail=_UPLOAD_QUEUE_FULL_DETAIL)

    # Quick pre-check on Content-Length to fail fast for obviously oversized
    # uploads without buffering the whole body first.
    max_mb = get_max_upload_mb()
    cl_header = request.headers.get("content-length")
    if cl_header:
        try:
            if int(cl_header) > max_mb * _MB + 4096:
                # The header counts the whole body, so the size is "about": the
                # file is a little smaller than the body that carries it.
                raise HTTPException(
                    status_code=422,
                    detail=f"File is about {_size_mb(int(cl_header))} MB, limit is {max_mb} MB. {_SETTINGS_HINT}",
                )
        except ValueError:
            # A malformed Content-Length is ignored; the streamed size check below still enforces the limit.
            pass

    form = await request.form()
    upload = form.get("file")
    stems_raw = form.get("stems", "[]")

    if upload is None or not hasattr(upload, "filename"):
        raise HTTPException(status_code=422, detail="No file provided")

    filename: str = getattr(upload, "filename", "") or ""
    ext = Path(filename).suffix.lower()
    if ext not in UPLOAD_EXTS:
        raise HTTPException(
            status_code=422,
            detail=f"Unsupported file type '{ext}': accepted formats are .mp3, .wav, .flac, .mp4, .m4a, .ogg, and .opus",
        )

    # Validate stems list from form field
    try:
        stems_list = json.loads(stems_raw)
        if not isinstance(stems_list, list):
            raise ValueError
    except (json.JSONDecodeError, ValueError):
        stems_list = []
    selected, selected_parts = _import_choice(stems_list)

    # Check actual file size (SpooledTemporaryFile is already buffered at this
    # point; seek/tell are fast and don't re-read the body).
    file_obj = upload.file  # type: ignore[union-attr]
    file_size = await asyncio.to_thread(_check_file_size, file_obj)
    if file_size == 0:
        raise HTTPException(status_code=422, detail="Uploaded file is empty")
    if file_size > max_mb * _MB:
        raise HTTPException(
            status_code=422,
            detail=f"File is {_size_mb(file_size)} MB, limit is {max_mb} MB. {_SETTINGS_HINT}",
        )

    job_id = uuid.uuid4().hex[:12]
    job_dir = JOBS_DIR / job_id
    source_path = job_dir / f"source{ext}"

    job_dir.mkdir(parents=True, exist_ok=True)
    try:
        await asyncio.to_thread(_copy_to_dest, file_obj, source_path)

        # Duration check before registering the job so a violation leaves no
        # registered job and no leftover directory.
        try:
            duration = await asyncio.to_thread(_probe_duration, source_path)
        except Exception as e:
            # The error names ffprobe's path and the job folder: log it, do not send it.
            logger.warning("[%s] could not read the upload's duration", job_id, exc_info=True)
            raise HTTPException(status_code=422, detail="Could not read file duration") from e

        max_duration = get_max_duration_sec()
        if duration > max_duration:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"File is {int(duration // 60)} min, limit is {max_duration // 60} min. "
                    f"{_SETTINGS_HINT}"
                ),
            )
    except HTTPException:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise

    # Now, while the upload still exists: it is deleted once the pipeline is
    # done with it, and the stems carry no tags. Never fails the upload.
    audio_tags = await asyncio.to_thread(probe_tags, source_path)

    title = _sanitize_title(filename)
    local_source_url = f"local:{title}"
    job = Job(
        id=job_id,
        selected_stems=selected,
        selected_parts=selected_parts,
        title=title,
        duration_sec=duration,
        source_url=local_source_url,
        source_format=ext.removeprefix("."),
        audio_tags=audio_tags,
        auto_sections=get_auto_sections(),
        auto_lyrics=get_auto_lyrics(),
        vocal_split_wanted=form.get("vocal_split") == "true" and "vocals" in selected,
    )
    await asyncio.to_thread(keep_added_time, job, job_dir)
    if not registry_register_if_capacity(job, MAX_PENDING_UPLOAD_JOBS):
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(status_code=503, detail=_UPLOAD_QUEUE_FULL_DETAIL)
    jobqueue.enqueue(job.id)
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    _note_split_request(job)
    return {"job_id": job.id}


@router.get("")
def list_jobs(trashed: Literal["exclude", "include", "only"] = "exclude") -> list[dict]:
    """Completed jobs in the library, oldest first.

    Trashed jobs are left out by default, which is the whole point of the
    parameter: this endpoint is the phone UI's entire library, and before the
    Trash moved server-side it happily listed tracks the user had deleted on
    their desktop hours earlier.
    """
    everything = registry_all_jobs()
    # Answers kept for songs no longer in the registry would only grow.
    for kept in (_stems_answers, _no_source_seen):
        for job_id in [job_id for job_id in list(kept) if job_id not in everything]:
            kept.pop(job_id, None)
    jobs = sorted(everything.values(), key=lambda j: j.created_at)
    view = _LibraryView(listed=True)
    return [
        _job_state(job, view)
        for job in jobs
        if job.status == "done"
        and (trashed == "include" or (job.trashed_at is not None) == (trashed == "only"))
    ]


@router.post("/{job_id}/trash")
def trash_job(job_id: str) -> dict:
    """Put a job in the Trash. Reversible, and nothing on disk is touched:
    only emptying the Trash (DELETE) removes files.

    A job still waiting or running is stopped as well (#748). Trashing used to
    leave it going, hidden: the queue kept working on a song the user had
    thrown away, and a stuck one held the queue up with no way to clear it. It
    settles as "stopped", its files kept, so Restore brings it back and Extract
    can run it again. Done here rather than in each client so the phone and the
    desktop behave alike.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_set_trashed(job_id, True)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    if job.status not in FINISHED_STATUSES:
        job.stop_requested = True
        _cancel_pipeline(job)
    registry_persist(JOBS_DIR)
    _keep_saved_fields(job)
    return {"job_id": job.id, "trashed_at": job.trashed_at}


@router.post("/{job_id}/restore")
def restore_job(job_id: str) -> dict:
    """Take a job back out of the Trash."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_set_trashed(job_id, False)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    registry_persist(JOBS_DIR)
    _keep_saved_fields(job)
    return {"job_id": job.id, "trashed_at": job.trashed_at}


def _failed_dir(job_id: str) -> Path:
    """jobs/failed/<id>, the quarantine _quarantine_failed_job moves a failed
    job to. JOB_ID_RE rejects "failed", so the quarantine dir can never be
    addressed as a job id; join it explicitly and re-verify the result stays
    inside."""
    failed_dir = (JOBS_DIR / "failed" / job_id).resolve()
    if not failed_dir.is_relative_to((JOBS_DIR / "failed").resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    return failed_dir


@router.post("/{job_id}/extract")
def extract_stopped_job(job_id: str) -> dict:
    """Run a stopped job, or a failed upload, again from the start, from the
    source it kept (#748).

    The only way a job stopped by the Trash goes back in the queue. Restore
    does not do it: taking a song out of the Trash is not a request to spend
    minutes of GPU on it. It has to be out of the Trash first, so a song the
    user threw away is never extracted by a stray request.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    # A failed upload too: its file is the one copy, kept by the quarantine
    # (#868). A failed link is tried again as a new import of the link.
    failed_upload = job.status == "error" and is_upload(job)
    if job.status != "stopped" and not failed_upload:
        raise HTTPException(
            status_code=409, detail="only a stopped job or a failed upload can be extracted again"
        )
    if job.trashed_at is not None:
        raise HTTPException(status_code=409, detail="restore it from the Trash first")
    # A stopped link starts again from its link, so it is fetched again: not
    # while online sources are off (#1089). An upload runs from its own file.
    if not is_upload(job):
        require_online_sources()
    job_dir = JOBS_DIR / job_id
    failed_dir = _failed_dir(job_id)
    # Not when the quarantine failed and left the folder where it was.
    moved = failed_upload and not any(job_dir.glob("source.*"))
    if moved:
        if not any(failed_dir.glob("source.*")):
            raise HTTPException(status_code=409, detail="the file is no longer kept")
        try:
            failed_dir.rename(job_dir)
        except OSError as exc:
            logger.warning("could not move %s back for extract", failed_dir, exc_info=True)
            raise HTTPException(
                status_code=409, detail="the kept file could not be moved back"
            ) from exc
    limit = MAX_PENDING_UPLOAD_JOBS if is_upload(job) else MAX_PENDING_URL_JOBS
    if not registry_requeue_if_capacity(job, job_dir, limit):
        if moved:
            try:
                job_dir.rename(failed_dir)
            except OSError:
                # Not lost: the next press runs it from jobs/<id>.
                logger.warning("could not put %s back after a full queue", job_dir, exc_info=True)
        raise HTTPException(
            status_code=503,
            detail=_UPLOAD_QUEUE_FULL_DETAIL if is_upload(job) else _URL_QUEUE_FULL_DETAIL,
        )
    try:
        (job_dir / "error.txt").unlink(missing_ok=True)
    except OSError:
        # The job is queued already; a stale error.txt only costs a few KB.
        logger.warning("could not delete the old error.txt of %s", job_id, exc_info=True)
    registry_persist(JOBS_DIR)
    jobqueue.enqueue(job_id)
    return job.to_state()


class FavoriteBody(BaseModel):
    """Strict, so a string such as "false" is refused rather than read as true."""

    favorite: StrictBool


@router.put("/{job_id}/favorite")
def set_favorite(job_id: str, body: FavoriteBody) -> dict:
    """Mark a job as a favourite or take it back out (#734). Kept on the server
    so the desktop and the phone share one answer."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_set_favorite(job_id, body.favorite)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    registry_persist(JOBS_DIR)
    _keep_saved_fields(job)
    return {"job_id": job.id, "favorite": job.favorite}


# The joiners (ZWNJ, ZWJ). Format characters, but real text needs them: an
# emoji sequence (a family, a rainbow flag, a skin-toned person) is emoji
# joined by ZWJ, Persian writes ZWNJ inside words, and Indic scripts pick a
# consonant's half form with them. Between two ASCII characters, beside a
# space, or at either end they only hide, so there they are removed.
_JOINERS = "\u200c\u200d"
_JOINER_ALONE_RE = re.compile(
    "(?<![^\\x00-\\x7f\\s\u200c\u200d])[\u200c\u200d]|[\u200c\u200d](?![^\\x00-\\x7f\\s\u200c\u200d])"
)
# A subdivision flag (England, Scotland, Wales): the black flag, tag letters,
# and the cancel tag. Tag characters are format characters, kept only here.
_EMOJI_TAG_SEQUENCE_RE = re.compile("(\U0001f3f4[\U000e0020-\U000e007e]+\U000e007f)")
# Format characters that are visible signs (Unicode Prepended_Concatenation_Mark:
# the Arabic number sign, the end of ayah, and the like), kept as text.
_VISIBLE_FORMAT = frozenset(
    "\u0600\u0601\u0602\u0603\u0604\u0605\u06dd\u070f\u0890\u0891\u08e2\U000110bd\U000110cd"
)


def _keeps_char(ch: str) -> bool:
    category = unicodedata.category(ch)
    if category == "Cs":
        return False
    return category != "Cf" or ch in _JOINERS or ch in _VISIBLE_FORMAT


def clean_track_title(value: str) -> str:
    """A track name as kept. In this order: invisible format characters (bidi
    controls, zero-width spaces, the byte order mark) and lone surrogates
    removed, except the joiners, subdivision flags and visible format signs;
    control characters (tabs, line breaks) turned into spaces; NFC; a joiner
    not between two non-ASCII, non-space characters removed; NFC again, for
    letters and accents the removed joiner kept apart; whitespace collapsed
    and trimmed. Empty when nothing is left. Cleaning a cleaned name changes
    nothing. static/js/trackName.js applies the same rules in the same order,
    so the dialog shows what will be saved."""
    parts = _EMOJI_TAG_SEQUENCE_RE.split(value)
    # split() with a group: the odd parts are the flags, kept whole.
    text = "".join(
        part if i % 2 else "".join(ch for ch in part if _keeps_char(ch))
        for i, part in enumerate(parts)
    )
    text = "".join(" " if unicodedata.category(ch) == "Cc" else ch for ch in text)
    # NFC before the joiners are judged: it can turn a character beside one
    # into ASCII (U+037E, the Greek question mark, is ";").
    text = unicodedata.normalize("NFC", text)
    text = _JOINER_ALONE_RE.sub("", text)
    text = unicodedata.normalize("NFC", text)
    return " ".join(text.split())


class TitleBody(BaseModel):
    """The track's new name, or null to put back the name the import gave it.
    Bounded before cleaning, so a hostile body is refused while it is parsed
    (#481); the real limit is checked on the cleaned text, and only for a
    name the track has not had."""

    title: str | None = Field(max_length=TRACK_TITLE_MAX_CHARS * 4)


def _title_payload(job: Job) -> dict:
    return {"job_id": job.id, "title": job.title, "original_title": job.original_title}


@router.patch("/{job_id}/title")
def rename_track(job_id: str, body: TitleBody) -> dict:
    """Rename a finished track in the library, or put its import name back.

    Only the name shown changes: no file on disk carries it, the exports name
    their files from it per request, and source_url (the library's dedup key)
    is left as it is. The import's name is kept in original_title while the
    track is renamed; a null title, or the original name sent again, clears it.

    The length limit is for a new name only. The name the track has now, or
    its original name, is accepted at any length: an upload's name can be 120
    characters and a link's longer, and saving the dialog unchanged, or
    putting the original back, must never be refused.

    metadata.json is written first and a failure there fails the request with
    nothing changed, so a rename the page showed as saved always survives a
    restart and a registry rebuilt from the folders."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    wanted: str | None = None
    if body.title is not None:
        wanted = clean_track_title(body.title)
        if not wanted:
            raise HTTPException(status_code=422, detail="a track needs a name")
    if job.status != "done":
        raise HTTPException(status_code=409, detail="the song is not ready")

    job_dir = (JOBS_DIR / job_id).resolve()
    if not job_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    meta_path = job_dir / "metadata.json"

    # The same lock as every other read-modify-write of metadata.json, held
    # until the registry is saved, so of two quick renames the later one is
    # what both files keep.
    with metadata_lock:
        original = job.original_title or job.title
        if wanted is None or (original and wanted == clean_track_title(original)):
            # Back to the import's name.
            title, original_title = original, None
        elif job.title and wanted == clean_track_title(job.title):
            # The name it has now: nothing to change, whatever its length.
            return _title_payload(job)
        elif len(wanted) > TRACK_TITLE_MAX_CHARS:
            raise HTTPException(
                status_code=422,
                detail=f"a track name is at most {TRACK_TITLE_MAX_CHARS} characters",
            )
        else:
            title, original_title = wanted, original
        if title == job.title and original_title == job.original_title:
            return _title_payload(job)
        meta: object = {}
        try:
            if meta_path.is_file():
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if not isinstance(meta, dict):
                logger.error("failed to rename %s: metadata.json is not an object", job_id)
                raise HTTPException(status_code=500, detail="failed to save the name")
            meta["title"] = title
            meta["original_title"] = original_title
            _write_json_atomic(meta_path, meta)
        except (OSError, ValueError) as exc:
            # ValueError: not JSON, or not UTF-8. The file is left as it is.
            logger.exception("failed to rename %s: %s", job_id, exc)
            raise HTTPException(status_code=500, detail="failed to save the name") from exc

        _set(job, title=title, original_title=original_title)
        registry_persist(JOBS_DIR)

    return _title_payload(job)


# Songs whose loudness was measured again this run, queued for it, or tried and
# failed: one attempt each, so a song with nothing to measure does not cost an
# ffmpeg run on every request. A restart tries the failures once more.
_LOUDNESS_TRIED: set[str] = set()
# The songs waiting for the one background thread that measures them, oldest
# first. _LOUDNESS_LOCK covers the set, this queue and _LOUDNESS_WORKER.
_LOUDNESS_PENDING: deque[str] = deque()
_LOUDNESS_LOCK = threading.Lock()
_LOUDNESS_WORKER: threading.Thread | None = None


def _loudness_sources(job_id: str) -> tuple[str, list[Path]]:
    """What to measure for a finished song, and which of LOUDNESS_BASES that
    is: its kept upload if it has one ("source"), else the sum of its stems
    ("stems", the mix; the link's source is deleted once separated)."""
    source = _retained_source(job_id)
    if source is not None:
        return "source", [source]
    stems_dir = (JOBS_DIR / job_id / "stems").resolve()
    if not stems_dir.is_relative_to(JOBS_DIR.resolve()):
        return "stems", []
    return "stems", [p for p in (stem_path(stems_dir, n) for n in STEM_NAMES) if p.is_file()]


def _queue_loudness_upgrade(job: Job) -> None:
    """Queue a finished song whose stored loudness comes from an older
    measurement (see LOUDNESS_VERSION) to be measured again in the background
    (F11): the request answers with the stored numbers, and the next one has
    the new. A full queue, or a separation running, leaves the song for a
    later open."""
    global _LOUDNESS_WORKER
    if job.status != "done" or job.loudness_version == LOUDNESS_VERSION:
        return
    if jobqueue.running_id() is not None:
        return
    with _LOUDNESS_LOCK:
        if job.id in _LOUDNESS_TRIED or len(_LOUDNESS_PENDING) >= LOUDNESS_UPGRADE_QUEUE_MAX:
            return
        _LOUDNESS_TRIED.add(job.id)
        _LOUDNESS_PENDING.append(job.id)
        if _LOUDNESS_WORKER is None:
            worker = threading.Thread(
                target=_upgrade_queued_loudness, name="loudness-upgrade", daemon=True
            )
            worker.start()
            _LOUDNESS_WORKER = worker


def _upgrade_queued_loudness() -> None:
    """The background thread: one song at a time, then one registry save for
    all of them. metadata.json gets each song's numbers as they come."""
    global _LOUDNESS_WORKER
    measured = False
    while True:
        with _LOUDNESS_LOCK:
            if not _LOUDNESS_PENDING:
                _LOUDNESS_WORKER = None
                break
            job_id = _LOUDNESS_PENDING.popleft()
        try:
            measured = _upgrade_loudness(job_id) or measured
        except Exception:
            logger.exception("[%s] loudness measurement failed", job_id)
    if measured:
        registry_persist(JOBS_DIR)


def _upgrade_loudness(job_id: str) -> bool:
    """Measure one queued song, about 2 s, up to TIMEOUT_ANALYZE. Best effort:
    on failure the old numbers stay and the song is not retried until a
    restart. True when the song has new numbers."""
    job = registry_get(job_id)
    if job is None or job.status != "done":
        return False
    if jobqueue.running_id() is not None:
        # Never beside a separation (checked when queued, and again here for
        # one that started since): this song is measured on a later open.
        with _LOUDNESS_LOCK:
            _LOUDNESS_TRIED.discard(job_id)
        return False
    basis, sources = _loudness_sources(job_id)
    if not sources or is_relocating():
        return False
    lufs, peak_db = measure_loudness(sources)
    if lufs is None or peak_db is None:
        return False
    dr = dynamic_range_db(lufs, peak_db)
    # _set writes in this order, and a GET can read the job between two
    # writes. The basis goes first and the version last, so no reader sees
    # the current version without the basis that says the numbers moved
    # (#923): the page would take the song as never measured again.
    fields = {
        "loudness_remeasured": basis,
        "lufs": lufs,
        "peak_db": peak_db,
        "dynamic_range": dr,
        "loudness_version": LOUDNESS_VERSION,
    }
    _set(job, **fields)
    _write_metadata_fields(job_id, fields)
    return True


@router.get("/{job_id}")
def get_job(job_id: str) -> dict:
    """Get the current state of a job by ID."""
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    _queue_loudness_upgrade(job)
    return _job_state(job)


@router.post("/{job_id}/cancel")
def cancel_job(job_id: str) -> dict:
    """Request cancellation of a running job. Idempotent for terminal jobs."""
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    if job.status in FINISHED_STATUSES:
        # Extract missing stems first: a split or a lyrics timing waiting
        # behind it would otherwise take the cancel and terminate the fill's
        # worker under this id. Its stages read a stand-in's flag, which
        # cancel_fill sets once the fill holds the pipeline lock; before that,
        # the song's flag stops it from starting, and the process under this
        # id is someone else's, so it is left alone.
        # A re-extract of one stem (or its undo) reads its stand-in's flag
        # only; the song's own stays as it is.
        if job.stem_reextract_running():
            if stem_reextract.cancel(job_id):
                proc = registry_get_proc(job_id, "reextract")
                if proc is not None and proc.poll() is None:
                    proc.terminate()
        elif job.stem_fill == "running":
            job.cancel_requested = True
            if cancel_fill(job_id):
                proc = registry_get_proc(job_id, "fill")
                if proc is not None and proc.poll() is None:
                    proc.terminate()
        # A vocal split only ever runs on a done job, so this early return made
        # it uncancellable by construction: the flag was never even set, while
        # the split held _pipeline_lock and stalled the whole import queue for
        # its full duration (#519). Terminating the worker is enough -- the
        # split's own error path marks it failed and releases the lock.
        elif job.vocal_split == "running":
            job.cancel_requested = True
            proc = registry_get_proc(job_id, "split")
            if proc is not None and proc.poll() is None:
                proc.terminate()
        # A line-by-line timing of its lyrics (POST .../lyrics/retime) stops
        # the same way: the run sees its own flag, never the job's, and
        # leaves the lyrics as they were.
        elif cancel_run(job_id):
            proc = registry_get_proc(job_id, "retime")
            if proc is not None and proc.poll() is None:
                proc.terminate()
        return job.to_state()
    _cancel_pipeline(job)
    return job.to_state()


@router.post("/{job_id}/stop")
def stop_job(job_id: str) -> dict:
    """Take a job out of the Queue: stop its extraction and keep the song (#772).

    What the Queue's remove button sends. It used to send cancel, which deletes
    the job's folder, so the song left the Library as well and never reached
    the Trash. A stop settles as "stopped" with its files kept, the state a
    trashed import ends in (#748) but out of the Trash, so the Library shows it
    with Extract. A link that had not downloaded yet keeps its link, and
    Extract fetches it again. A job already finished is left as it is.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    if job.status not in FINISHED_STATUSES:
        job.stop_requested = True
        _cancel_pipeline(job)
        registry_persist(JOBS_DIR)
    return job.to_state()


def _cancel_pipeline(job: Job) -> None:
    """Stop a job that is waiting or running. Shared by cancel and trash (#748).

    The caller has checked the job is not finished. A running job is only
    asked to stop here: the pipeline sees the flag, or its process dies, and
    the runner then settles it: cancelled with its directory removed, or stopped
    with its files kept when the stop came from the Trash.
    """
    job_id = job.id
    # Through _set so the version moves: the Queue stream sends a frame when a
    # fingerprint changes, and this flag now takes the job off the Queue.
    _set(job, cancel_requested=True)

    # Still waiting: the worker will never pick it up, so finalise it here.
    # Previously a queued job only honoured cancel once its turn arrived, kept
    # occupying a capacity slot until then, and a queued upload held its source
    # file (up to 400 MB) for the whole wait.
    if jobqueue.discard(job_id):
        if settle_cancelled(job):
            jobqueue.cleanup_job_dir(job_id)
        registry_persist(JOBS_DIR)
        return

    # Only the running job owns the shared demucs worker. Terminating on any
    # other id would kill someone else's separation if a stale set_proc entry
    # ever survived -- cheap insurance now that many job ids are live at once.
    if job_id == jobqueue.running_id():
        proc = registry_get_proc(job_id)
        if proc is not None and proc.poll() is None:
            proc.terminate()


def _write_vocal_split_error(stems_dir: Path, cause: str, tail: list[str]) -> None:
    """Best-effort error record for the on-demand vocal split (#275). The job
    itself stays "done" -- this is diagnostic-only, not the quarantine path
    (which would delete the job's base stems)."""
    try:
        lines = [f"cause: {cause}", "", "--- stderr tail ---", *tail]
        (stems_dir / "vocal_split_error.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    except OSError:
        logger.warning("could not write vocal_split_error.txt in %s", stems_dir, exc_info=True)


class ResplitBody(BaseModel):
    """Which stems the new run should mix down to. Same shape the importer
    takes, and bounded the same way: unknown names are dropped rather than
    trusted, and an empty result falls back to every stem."""

    # The stems and the parts (app.core.stem_parts) of the choice.
    stems: list[str] = Field(default_factory=list, max_length=len(STEM_NAMES) + len(PART_NAMES))
    vocal_split: bool = False


def _retained_source(job_id: str) -> Path | None:
    """The upload kept beside a finished job, if there is one.

    Only uploads have this. A link's source is deleted once its stems exist,
    because it can be fetched again; an upload's cannot, so the runner keeps
    it (see cleanup_source). Jobs finished before that change kept nothing,
    which is why absence is an ordinary answer here rather than an error.
    """
    job_dir = (JOBS_DIR / job_id).resolve()
    if not job_dir.is_dir() or not job_dir.is_relative_to(JOBS_DIR.resolve()):
        return None
    for candidate in sorted(job_dir.glob("source.*")):
        resolved = candidate.resolve()
        if (
            resolved.is_file()
            and resolved.suffix.lower() in UPLOAD_EXTS
            and resolved.is_relative_to(JOBS_DIR.resolve())
        ):
            return resolved
    return None


def _refuse_while_copied(job_id: str) -> None:
    """409 "quantize_busy" while a quantized copy of the song is queued or being
    made: it reads the song's stems to the end, so a fill, a split, a
    re-extract, a MIDI run or a delete must wait."""
    if render_in_flight_from(job_id):
        raise CopyInProgress()


def _resplit_source_url(source_url: str | None, new_id: str) -> str:
    """A source that names the same file without colliding with it.

    The library replaces any existing track that shares a sourceUrl -- that is
    how re-importing a link supersedes its old entry -- so a re-split reusing
    the original's source deleted the very track it came from. Worse than
    losing the row: the job directory stayed on disk with nothing referencing
    it, and syncWithServer re-adopted it on the next launch as a duplicate.

    Reusing the row is not an option either. Two jobs that share a source are
    collapsed again on every launch, so the pair has to differ on disk, not
    just in this session.

    The marker goes on the end. It once went before the last dot, to keep an
    extension that the client read the format from, but an upload's title has
    no extension (#690): the dot it found was in the title, so "Mr. Brightside"
    became "Mr (abc123). Brightside". The format is source_format now.
    """
    return f"{source_url or 'local:track'} ({new_id[:6]})"


def _link_or_copy(src: Path, dest: Path) -> None:
    """Hard-link the source into the new job, copying only if that fails.

    A re-split of a 300 MB upload should not cost another 300 MB. Both paths
    are inside JOBS_DIR so a link is normally available; os.link raises
    EXDEV across filesystems and EPERM on some mounts, and a copy is correct
    in every case, just larger.
    """
    try:
        os.link(src, dest)
    except OSError:
        shutil.copy2(src, dest)


@router.post("/{job_id}/resplit")
async def resplit_job(job_id: str, body: ResplitBody) -> dict:
    """Separate a finished upload again, from the source kept beside it.

    A link-sourced track has never needed this: re-importing its URL does the
    same thing. An upload had no equivalent -- the file was handed over once,
    and the composer has nothing to submit for it -- so changing which stems
    you wanted meant finding the original file and uploading it a second time
    (#635).

    Produces a new job rather than mutating this one, which is exactly what
    re-importing a link already does. The old track keeps its stems, its
    sections and its beat grid until the person who asked for this decides
    otherwise.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not found")

    source = _retained_source(job_id)
    if source is None:
        # Not a failure of this request: the track simply has nothing to
        # re-separate from. The UI offers re-import for anything with a URL.
        raise HTTPException(status_code=409, detail="no source kept for this track")

    selected, selected_parts = _import_choice(body.stems)

    new_id = uuid.uuid4().hex[:12]
    new_dir = JOBS_DIR / new_id
    new_dir.mkdir(parents=True, exist_ok=True)
    try:
        await asyncio.to_thread(_link_or_copy, source, new_dir / f"source{source.suffix}")
    except OSError:
        shutil.rmtree(new_dir, ignore_errors=True)
        logger.exception("[%s] resplit could not stage the source", job_id)
        raise HTTPException(status_code=500, detail="could not start re-split") from None

    # The same recording, so the same lyrics, and LRCLIB's "nothing" too.
    has_lyrics = await asyncio.to_thread(copy_lyrics, _job_dir(job_id), new_dir)
    new_job = Job(
        id=new_id,
        selected_stems=selected,
        selected_parts=selected_parts,
        title=job.title,
        # A renamed track keeps its name and the import's name it can go back to.
        original_title=job.original_title,
        duration_sec=job.duration_sec,
        # Still a local: source, so this job keeps its own copy and can be
        # re-split in turn -- but distinct, so the library shows it beside the
        # track it came from instead of replacing it.
        source_url=_resplit_source_url(job.source_url, new_id),
        source_format=source.suffix.lower().removeprefix("."),
        # The same recording, so the same tags, identity and band.
        audio_tags=job.audio_tags,
        identity=job.identity,
        artist=job.artist,
        work=job.work,
        has_lyrics=has_lyrics,
        auto_sections=get_auto_sections(),
        # The song's lyrics came along with it: keep looking for them only if
        # Detect lyrics is on.
        auto_lyrics=get_auto_lyrics(),
        vocal_split_wanted=body.vocal_split and "vocals" in selected,
    )
    await asyncio.to_thread(keep_added_time, new_job, new_dir)
    if not registry_register_if_capacity(new_job, MAX_PENDING_UPLOAD_JOBS):
        shutil.rmtree(new_dir, ignore_errors=True)
        raise HTTPException(status_code=503, detail=_UPLOAD_QUEUE_FULL_DETAIL)
    jobqueue.enqueue(new_job.id)
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    _note_split_request(new_job)
    # source_url comes back because the client cannot derive it: it is
    # deliberately not the one it asked with, and the library keys its
    # dedup on exactly this string.
    return {"job_id": new_job.id, "source_url": new_job.source_url}


@router.post("/{job_id}/vocal-split")
async def start_vocal_split(job_id: str) -> Response:
    """Trigger the on-demand lead/backing vocal split (#275) for a completed
    job: a second model pass over the existing vocals.wav, producing
    lead_vocals.wav + backing_vocals.wav. Idempotent once done -- calling
    again returns 202 with the existing result rather than re-running the
    (expensive) model."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not found")
    if job.vocal_split == "running":
        raise HTTPException(status_code=409, detail="vocal split already running")
    if job.vocal_split == "done":
        return JSONResponse(_job_state(job), status_code=202)
    # Refused, not queued behind it: starting it here cleared the cancel sent
    # to the fill. No await from here to "running", and the fill re-checks
    # after its own, so the two never both start.
    if job.stem_fill == "running" or job.stem_reextract_running():
        raise JobBusy()
    _refuse_while_copied(job_id)

    stems_dir = (JOBS_DIR / job_id / "stems").resolve()
    if not stems_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")

    # A cancel is for the run it was sent to. One left over from an earlier
    # run would otherwise read as this one being cancelled.
    job.cancel_requested = False
    job.vocal_split = "running"
    job.vocal_split_reason = None
    _set(job, stage="Splitting lead/backing vocals...")
    # Saved before it starts: a restart during the split then reads it as
    # interrupted, so a page that finds the job asking for Lead + Backing
    # (vocal_split_wanted) never starts it a second time.
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    try:
        async with _pipeline_lock:
            # Cancelled while it waited behind an import: never start.
            if job.cancel_requested:
                raise VocalSplitError(
                    "vocal split cancelled before it started", code=SPLIT_CANCELLED
                )
            logger.info("[%s] vocal split started", job_id)
            started = time.monotonic()
            with registry_operation("split"):
                new_names = await asyncio.to_thread(split_vocals, job, stems_dir)
                # The peaks are read from the new WAVs first; then the two are
                # kept the way the song keeps its stems (#783). Neither raises.
                rms_values = await asyncio.to_thread(
                    merge_stem_peaks, stems_dir, ["vocals", *new_names]
                )
                await asyncio.to_thread(store_split_stems, job, stems_dir, new_names)
    except Exception as e:
        cause = classify_failure("\n".join([*(getattr(e, "tail", None) or []), str(e)]))
        logger.warning("[%s] vocal split failed: %s", job_id, e, exc_info=True)
        _write_vocal_split_error(stems_dir, cause, getattr(e, "tail", None) or [str(e)])
        # The song stays done with its Vocals stem, and now says why the pair
        # is missing (#832). Only the code leaves the server: the exception's
        # words stay in the log and vocal_split_error.txt.
        code = getattr(e, "code", None) or (
            SPLIT_CANCELLED if job.cancel_requested else SPLIT_WORKER_FAILED
        )
        vocal_split_status.record(False, code, source="split")
        job.cancel_requested = False
        job.vocal_split = "error"
        job.vocal_split_reason = code
        _set(job, stage="Done")
        await asyncio.to_thread(registry_persist, JOBS_DIR)
        return JSONResponse(
            {
                "detail": "vocal split failed",
                "vocal_split_reason": code,
                "vocal_split_message": split_message_for(code),
            },
            status_code=500,
        )

    vocal_split_status.record(True, source="split")
    logger.info(
        "[%s] vocal split done in %.1fs: %s",
        job_id,
        time.monotonic() - started,
        ", ".join(new_names),
    )
    existing = {s["name"] for s in job.stems}
    for name in new_names:
        if name not in existing:
            job.stems.append({"name": name, "url": stem_url(job_id, stems_dir, name)})
    # "vocals" rode along in merge_stem_peaks above so presence_for_split can
    # recover the scale the base stems were normalised against; without it the
    # two new cards would have no percentage to show.
    extra_presence = presence_for_split(rms_values, job.stem_presence)
    if extra_presence:
        job.stem_presence = {**(job.stem_presence or {}), **extra_presence}
    # A cancel that arrived after the worker finished lost the race. Left set,
    # it would stop the next run on this song that reads the flag.
    job.cancel_requested = False
    job.vocal_split = "done"
    _set(job, stage="Done")
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    return JSONResponse(_job_state(job))


# -- Versions (#804)
#
# A version is a named choice of stems over the song's one set of stem files
# (app/core/versions.py). These endpoints only ever change the song's record:
# none of them reads, writes or deletes a stem file. Each runs on the event
# loop with no await between reading the versions and writing them back, so
# two requests cannot interleave a read-modify-write.


class VersionCreateBody(BaseModel):
    name: str | None = Field(default=None, max_length=VERSION_NAME_MAX_CHARS * 4)
    stems: list[str] = Field(min_length=1, max_length=len(STEM_NAMES))
    # Make it the version that opens with the song.
    select: StrictBool = False


class VersionRenameBody(BaseModel):
    name: str = Field(max_length=VERSION_NAME_MAX_CHARS * 4)


def _versions_payload(job: Job) -> dict:
    versions = versions_of(job)
    return {"job_id": job.id, "versions": versions, "active_version": active_of(job, versions)}


def _version_job(job_id: str, *, ready: bool = True) -> Job:
    """The job whose versions a request changes, after the id checks.
    404 for anything that is not a known job; 409 while it is not done."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    if ready and job.status != "done":
        raise HTTPException(status_code=409, detail="the song is not ready")
    return job


def _check_version_id(version_id: str) -> None:
    if not VERSION_ID_RE.match(version_id):
        raise HTTPException(status_code=404, detail="version not found")


@router.get("/{job_id}/versions")
async def list_versions(job_id: str) -> dict:
    """The versions of a song and the one that opens with it."""
    return _versions_payload(_version_job(job_id, ready=False))


@router.post("/{job_id}/versions", status_code=201)
async def create_version(job_id: str, body: VersionCreateBody) -> dict:
    """A new version of the song showing `stems`. Nothing is separated or
    copied on disk: it is settings only."""
    job = _version_job(job_id)
    stems = clean_stems(body.stems)
    if not stems:
        raise HTTPException(status_code=422, detail="choose at least one known stem")
    versions = versions_of(job)
    if len(versions) >= MAX_VERSIONS:
        raise HTTPException(status_code=409, detail="this song has too many versions")
    version = make_version(versions, body.name, stems)
    versions.append(version)
    active = version["id"] if body.select else active_of(job, versions)
    _set(job, versions=versions, active_version=active)
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    await asyncio.to_thread(_keep_saved_fields, job)
    return {"version": version, **_versions_payload(job)}


@router.patch("/{job_id}/versions/{version_id}")
async def rename_version(job_id: str, version_id: str, body: VersionRenameBody) -> dict:
    job = _version_job(job_id)
    _check_version_id(version_id)
    name = clean_name(body.name)
    if name is None:
        raise HTTPException(status_code=422, detail="a version needs a name")
    versions = versions_of(job)
    target = next((v for v in versions if v["id"] == version_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="version not found")
    target["name"] = name
    _set(job, versions=versions, active_version=active_of(job, versions))
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    await asyncio.to_thread(_keep_saved_fields, job)
    return _versions_payload(job)


@router.delete("/{job_id}/versions/{version_id}")
async def delete_version(job_id: str, version_id: str) -> dict:
    """Forget a version. Its stems stay: every version shares the song's one
    set of stem files, and no stem file is ever deleted here. The last
    version cannot be deleted: a song always has one."""
    job = _version_job(job_id)
    _check_version_id(version_id)
    versions = versions_of(job)
    if not any(v["id"] == version_id for v in versions):
        raise HTTPException(status_code=404, detail="version not found")
    if len(versions) == 1:
        raise HTTPException(status_code=409, detail="a song keeps at least one version")
    remaining = [v for v in versions if v["id"] != version_id]
    # The deleted one was opening with the song: the first left does now.
    _set(job, versions=remaining, active_version=active_of(job, remaining))
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    await asyncio.to_thread(_keep_saved_fields, job)
    return _versions_payload(job)


@router.post("/{job_id}/versions/{version_id}/select")
async def select_version(job_id: str, version_id: str) -> dict:
    """Make a version the one that opens with the song."""
    job = _version_job(job_id)
    _check_version_id(version_id)
    versions = versions_of(job)
    if not any(v["id"] == version_id for v in versions):
        raise HTTPException(status_code=404, detail="version not found")
    _set(job, versions=versions, active_version=version_id)
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    await asyncio.to_thread(_keep_saved_fields, job)
    return _versions_payload(job)


class FillStemsBody(BaseModel):
    # Stems and parts: a part asks for its parent (stem_parts.parent_of).
    stems: list[str] = Field(min_length=1, max_length=len(STEM_NAMES) + len(PART_NAMES))


_FILL_REFUSALS = {
    "no_source": "no source kept for this track",
    "model": "this song was separated with another model",
    "model_unavailable": "the model this song was separated with is not available on this install",
    "model_removed": "a model this song was separated with was removed",
}


@router.post("/{job_id}/fill-stems")
async def fill_missing_stems(job_id: str, body: FillStemsBody) -> JSONResponse:
    """Extract on a song already in the library (#804): separate only the
    stems of `stems` it has no file for, with the model and quality it was
    separated with. The stems it has are never replaced. Answers at once,
    with nothing separated, when none is missing; otherwise when the run is
    over, with the song's state."""
    job = _version_job(job_id)
    # A part is filled as its parent: a fill never makes a part (a part made
    # by another run would not add up with the parent the song keeps), and a
    # song with the parent already has, or never gets, its parts.
    wanted = split_choice(body.stems, STEM_NAMES)[0]
    if not wanted:
        raise HTTPException(status_code=422, detail="choose at least one known stem")
    job_dir = (JOBS_DIR / job_id).resolve()
    stems_dir = (job_dir / "stems").resolve()
    if not stems_dir.is_dir() or not stems_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    if job.post_hoc_running():
        raise HTTPException(status_code=409, detail="the song is busy")
    _refuse_while_copied(job_id)
    missing = await asyncio.to_thread(missing_stems, stems_dir, wanted)
    if not missing:
        return JSONResponse({"filled": [], "state": _job_state(job)})
    source = _retained_source(job_id) if (job.source_url or "").startswith("local:") else None
    if source is None and (job.source_url or "local:").startswith("local:"):
        raise HTTPException(status_code=409, detail=_FILL_REFUSALS["no_source"])
    # No kept file: the fill fetches the song's link again (#1089).
    if source is None:
        require_online_sources()
    # Checked again here, after the await above: the first of two requests
    # to get this far is the one that runs, and a split started meanwhile
    # keeps the song.
    if job.post_hoc_running():
        raise HTTPException(status_code=409, detail="the song is busy")
    _refuse_while_copied(job_id)
    # A cancel is for the run it was sent to, as for the vocal split.
    job.cancel_requested = False
    fill_before = job.stem_fill
    job.stem_fill = "running"
    _set(job, stage="Extracting missing stems...")
    try:
        async with _pipeline_lock:
            with registry_operation("fill"):
                filled = await asyncio.to_thread(fill_stems, job, job_dir, wanted, source)
    except FillRefused as e:
        job.stem_fill = "error"
        _set(job, stage="Done")
        await asyncio.to_thread(registry_persist, JOBS_DIR)
        raise HTTPException(status_code=409, detail=_FILL_REFUSALS[e.code]) from None
    except OnlineSourcesOff:
        # Turned off while the fill waited for the pipeline (#1089): nothing
        # was fetched or separated, so the song is as it was, and the answer
        # is the same 403 as at the door, not a 500.
        job.stem_fill = fill_before
        _set(job, stage="Done")
        await asyncio.to_thread(registry_persist, JOBS_DIR)
        raise
    except Exception:
        if not job.cancel_requested:
            logger.exception("[%s] filling missing stems failed", job_id)
        job.stem_fill = "error"
        _set(job, stage="Done")
        await asyncio.to_thread(registry_persist, JOBS_DIR)
        # Stopped by POST .../cancel: every stem the song had is still there.
        if job.cancel_requested:
            return JSONResponse({"detail": "the extraction was cancelled"}, status_code=409)
        return JSONResponse({"detail": "could not extract the missing stems"}, status_code=500)
    job.stem_fill = "done"
    _set(job, stage="Done")
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    return JSONResponse({"filled": filled, "state": _job_state(job)})


# -- Re-extract one stem with another model (app/pipeline/stem_reextract.py)
#
# Every refusal is {"detail": <fixed sentence>, "code": <code>}. A run starts
# only while nothing holds the pipeline, and holds it until it is over.

_REEXTRACT_REFUSALS: dict[str, tuple[int, str]] = {
    "not_ready": (409, "the song is not ready"),
    "stem_not_selectable": (422, "this stem cannot be separated with another model"),
    "stems_missing": (409, "the song is missing stems; extract them first"),
    "model_not_allowed": (409, "this model cannot separate this stem"),
    "model_removed": (409, "this model was removed"),
    "model_unavailable": (409, "this model is not available on this install"),
    "no_source": (409, "no source kept for this track"),
    "no_undo": (409, "this stem has nothing to undo"),
    "busy": (409, "StemDeck is separating something else. Try again when it has finished."),
    "failed": (500, "could not change the stem"),
}


def _reextract_refusal(code: str) -> JSONResponse:
    status, detail = _REEXTRACT_REFUSALS[code]
    return JSONResponse({"detail": detail, "code": code}, status_code=status)


class ReextractBody(BaseModel):
    stem: str = Field(min_length=1, max_length=32)
    model: str = Field(min_length=1, max_length=64)


class ReextractStemBody(BaseModel):
    stem: str = Field(min_length=1, max_length=32)


def _reextract_job(job_id: str) -> tuple[Job | None, JSONResponse | None, Path]:
    """The job a re-extract request names, after the id checks: 404 for
    anything that is not a known job, "not_ready" while it is not done."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    job_dir = (JOBS_DIR / job_id).resolve()
    stems_dir = (job_dir / "stems").resolve()
    if not job_dir.is_relative_to(JOBS_DIR.resolve()) or not stems_dir.is_relative_to(job_dir):
        raise HTTPException(status_code=404, detail="job not found")
    if job.status != "done" or not stems_dir.is_dir():
        return None, _reextract_refusal("not_ready"), job_dir
    _refuse_while_copied(job_id)
    return job, None, job_dir


def _pipeline_busy() -> bool:
    """Anything that separates or holds the pipeline: an import running, a
    fill, a split, a lyrics timing, the benchmark, a re-extract, a library
    move, the server stopping."""
    return (
        _pipeline_lock.locked()
        or jobqueue.running_id() is not None
        or jobqueue.is_stopping()
        or is_relocating()
        or any(j.post_hoc_running() for j in registry_all_jobs().values())
    )


async def _after_reextract(job: Job) -> None:
    """Keep what the run changed: the registry, and in metadata.json the
    fields a rebuilt registry reads back."""
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    await asyncio.to_thread(_keep_saved_fields, job)
    await asyncio.to_thread(_write_metadata_fields, job.id, {"stem_presence": job.stem_presence})


async def _reextract_task(
    job: Job, job_dir: Path, stem: str, model: str, source: Path | None
) -> None:
    """The run, behind the pipeline lock the route took for it.

    The run's outcome is shown only after the lock is released, with no
    await in between: otherwise the page could read the run as ended while
    a new one would still be refused as busy. A task cancelled at shutdown
    shows nothing, so the saved record reads as interrupted on restart."""
    final = None
    try:
        with registry_operation("reextract"):
            final = await asyncio.to_thread(
                stem_reextract.reextract_stem, job, job_dir, stem, model, source, publish=False
            )
    finally:
        _pipeline_lock.release()
        if final is not None:
            stem_reextract.publish_final(job, final)
        _set(job, stage="Done")
        await _after_reextract(job)


def _reextract_done(task: asyncio.Task) -> None:
    if not task.cancelled() and task.exception() is not None:
        logger.error("re-extract task raised", exc_info=task.exception())


# Held so a running task is never garbage-collected before it ends.
_reextract_tasks: set[asyncio.Task] = set()


@router.post("/{job_id}/reextract", status_code=202)
async def reextract_stem_route(job_id: str, body: ReextractBody) -> JSONResponse:
    """Separate one stem of a finished song again, from its original audio,
    with the model chosen for it, and put it in place of the one it has
    (docs/api.md). Answers at once; the run's progress and outcome are in
    the song's state, stem_reextract."""
    job, refused, job_dir = _reextract_job(job_id)
    if refused is not None:
        return refused
    assert job is not None
    stem = body.stem
    if stem not in SELECTABLE_STEMS:
        return _reextract_refusal("stem_not_selectable")
    try:
        stem_reextract.check_stems(job_dir / "stems", stem)
        stem_reextract.check_model(stem, body.model)
    except stem_reextract.ReextractRefused as e:
        return _reextract_refusal(e.code)
    source = _retained_source(job_id) if (job.source_url or "").startswith("local:") else None
    if source is None and (job.source_url or "local:").startswith("local:"):
        return _reextract_refusal("no_source")
    if source is None:
        require_online_sources()
    # No await from this check to the lock: on the event loop nothing else
    # can take it in between, and a free semaphore is taken without waiting.
    if _pipeline_busy():
        return _reextract_refusal("busy")
    await _pipeline_lock.acquire()
    _set(
        job,
        stem_reextract=stem_reextract.start_state(stem, body.model, "reextract"),
        stage=f"Re-extracting {stem}...",
    )
    task = asyncio.create_task(_reextract_task(job, job_dir, stem, body.model, source))
    _reextract_tasks.add(task)
    task.add_done_callback(_reextract_tasks.discard)
    task.add_done_callback(_reextract_done)
    return JSONResponse({"state": _job_state(job)}, status_code=202)


@router.post("/{job_id}/reextract/undo")
async def undo_reextract_route(job_id: str, body: ReextractStemBody) -> JSONResponse:
    """Put back the stem a re-extract replaced, with "other" rebuilt around
    it. Answers when it is done: no separation runs."""
    job, refused, job_dir = _reextract_job(job_id)
    if refused is not None:
        return refused
    assert job is not None
    stem = body.stem
    if stem not in SELECTABLE_STEMS:
        return _reextract_refusal("stem_not_selectable")
    if stem_reextract.undo_entry(job, job_dir, stem) is None:
        return _reextract_refusal("no_undo")
    if _pipeline_busy():
        return _reextract_refusal("busy")
    await _pipeline_lock.acquire()
    model = ((job.stem_undo or {}).get(stem) or {}).get("model")
    _set(job, stem_reextract=stem_reextract.start_state(stem, model, "undo"))
    try:
        with registry_operation("reextract"):
            await asyncio.to_thread(stem_reextract.undo_stem, job, job_dir, stem)
    except stem_reextract.ReextractRefused as e:
        return _reextract_refusal(e.code)
    except Exception:
        # Logged by undo_stem; the song is as it was.
        return _reextract_refusal("failed")
    finally:
        _pipeline_lock.release()
        await _after_reextract(job)
    return JSONResponse({"state": _job_state(job)})


@router.post("/{job_id}/reextract/keep")
async def keep_reextract_route(job_id: str, body: ReextractStemBody) -> JSONResponse:
    """Keep the re-extracted stem: its undo copy is deleted."""
    job, refused, job_dir = _reextract_job(job_id)
    if refused is not None:
        return refused
    assert job is not None
    stem = body.stem
    if stem not in SELECTABLE_STEMS:
        return _reextract_refusal("stem_not_selectable")
    if job.stem_reextract_running():
        return _reextract_refusal("busy")
    try:
        # No await between the check above and this: a run cannot start in
        # between, and the files it removes are the undo copy's only.
        stem_reextract.keep_stem(job, job_dir, stem)
    except stem_reextract.ReextractRefused as e:
        return _reextract_refusal(e.code)
    await _after_reextract(job)
    return JSONResponse({"state": _job_state(job)})


_SECTION_ID_RE = re.compile(r"^[a-zA-Z0-9_\-]{1,64}$")
_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{3,8}$")


def _write_json_atomic(path: Path, data: dict) -> None:
    """Durably replace a JSON file without exposing a partial write: the bytes
    are flushed and fsynced before the rename, and the rename itself is made
    durable, so a power cut leaves the old file or the new one, never a torn
    one that looks valid. The temp name is unique per call, so two writers
    cannot interleave on it."""
    temp = path.parent / f".{path.name}.{uuid.uuid4().hex}.tmp"
    try:
        with temp.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(data, indent=2) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)
    fsync_dir(path.parent)


class SectionItem(BaseModel):
    id: str
    name: str
    start: float
    end: float
    color: str
    kind: (
        Literal["intro", "outro", "break", "bridge", "inst", "solo", "verse", "chorus", "part"]
        | None
    ) = None
    # Pins a section against drag and resize in the timeline editor (#573).
    # It must be declared here to exist at all: this model takes Pydantic's
    # default extra="ignore", so an undeclared field sent by the editor is
    # dropped on save and answered 200, and the flag comes back false on the
    # next load with nothing anywhere saying why.
    locked: bool = False

    @field_validator("id")
    @classmethod
    def _check_id(cls, v: str) -> str:
        if not _SECTION_ID_RE.match(v):
            raise ValueError("invalid section id")
        return v

    @field_validator("name")
    @classmethod
    def _check_name(cls, v: str) -> str:
        return v.strip()[:64] or "Section"

    @field_validator("color")
    @classmethod
    def _check_color(cls, v: str) -> str:
        if not _COLOR_RE.match(v):
            raise ValueError("invalid color")
        return v

    @field_validator("start", "end")
    @classmethod
    def _check_time(cls, v: float) -> float:
        if not (0 <= v < 86400):
            raise ValueError("time out of range")
        return round(v, 3)


# Upper bound on a section list. normalize_sections and the timeline editor
# both refuse a section shorter than 0.5 s, so the longest track StemDeck
# accepts (3600 s) cannot legitimately carry more than 7200 of them; 10000
# leaves headroom while refusing a payload sent to stall the event loop.
# Without a bound here a 33 MB body held every other request for ~4 seconds,
# and needed no valid job to do it: the body is parsed before the handler runs
# and answers 404 (#481).
_MAX_SECTIONS = 10000


class SectionsBody(BaseModel):
    sections: list[SectionItem] = Field(max_length=_MAX_SECTIONS)


@router.patch("/{job_id}/sections")
def update_sections(job_id: str, body: SectionsBody) -> dict:
    """Save named timeline sections (intro, verse, chorus, etc.) for a done job."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")

    validated = [s.model_dump(exclude_none=True) for s in body.sections]

    job_dir = (JOBS_DIR / job_id).resolve()
    if not job_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    meta_path = job_dir / "metadata.json"

    with metadata_lock:
        meta: dict = {}
        try:
            if meta_path.is_file():
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            meta["sections"] = validated
            meta["sections_source"] = "manual"
            _write_json_atomic(meta_path, meta)
        except (OSError, json.JSONDecodeError) as exc:
            logger.exception("failed to write sections for %s: %s", job_id, exc)
            raise HTTPException(status_code=500, detail="failed to save sections") from exc

        _set(job, sections=validated, sections_source="manual")
        registry_persist(JOBS_DIR)

    return {"job_id": job_id, "sections": validated, "sections_source": "manual"}


class TimelineTagItem(BaseModel):
    """One Tag (#1075): a named point on the timeline that a click seeks to."""

    id: str
    name: str
    time: float

    @field_validator("id")
    @classmethod
    def _check_id(cls, v: str) -> str:
        if not _SECTION_ID_RE.match(v):
            raise ValueError("invalid tag id")
        return v

    @field_validator("name")
    @classmethod
    def _check_name(cls, v: str) -> str:
        return v.strip()[:64] or "Tag"

    @field_validator("time")
    @classmethod
    def _check_time(cls, v: float) -> float:
        # NaN and infinity fail this comparison too, so neither is stored.
        if not (0 <= v < 86400):
            raise ValueError("time out of range")
        return round(v, 3)


# A Tag is placed by hand, one press each, so a song with a thousand is far
# past any real use; the bound keeps a hostile body small (#481 is why every
# editor list has one).
_MAX_TIMELINE_TAGS = 1000


class TimelineTagsBody(BaseModel):
    timeline_tags: list[TimelineTagItem] = Field(max_length=_MAX_TIMELINE_TAGS)

    @field_validator("timeline_tags")
    @classmethod
    def _check_unique_ids(cls, v: list[TimelineTagItem]) -> list[TimelineTagItem]:
        # The page renames and deletes a tag by its id. Two with one id would
        # make either action land on both.
        if len({tag.id for tag in v}) != len(v):
            raise ValueError("duplicate tag id")
        return v


@router.patch("/{job_id}/timeline-tags")
def update_timeline_tags(job_id: str, body: TimelineTagsBody) -> dict:
    """Save the song's Tags (#1075), the whole list, the way sections are saved.

    A separate endpoint, not a field on the sections one: saving a tag must not
    mark automatic sections as edited by hand, and must not have to resend them.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")

    validated = [tag.model_dump() for tag in sorted(body.timeline_tags, key=lambda t: t.time)]

    job_dir = (JOBS_DIR / job_id).resolve()
    if not job_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    meta_path = job_dir / "metadata.json"

    # The same lock and the same durable write as the sections editor: both
    # read metadata.json, change one key and write it back whole.
    with metadata_lock:
        meta: dict = {}
        try:
            if meta_path.is_file():
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
            # Valid JSON that is not an object (a list, a number) has no key to
            # set: refused with the same answer as an unreadable file rather
            # than a bare TypeError, and the file is left as it is.
            if not isinstance(meta, dict):
                logger.error("failed to write tags for %s: metadata.json is not an object", job_id)
                raise HTTPException(status_code=500, detail="failed to save tags")
            meta["timeline_tags"] = validated
            _write_json_atomic(meta_path, meta)
        except (OSError, json.JSONDecodeError) as exc:
            logger.exception("failed to write tags for %s: %s", job_id, exc)
            raise HTTPException(status_code=500, detail="failed to save tags") from exc

        _set(job, timeline_tags=validated)
        registry_persist(JOBS_DIR)

    return {"job_id": job_id, "timeline_tags": validated}


# Jobs whose tags are being looked up right now. Only touched on the event
# loop, with no await between the check and the add, so a plain set is enough.
_TAG_LOOKUPS: set[str] = set()


def _lookup_audio_tags(job: Job) -> dict[str, str] | None:
    """Blocking: the tags a finished job's own source can still give, or None.

    An upload is asked through the source kept beside it, if one was. A link
    is asked through its metadata, and only once the stored URL has passed the
    same validator as an import: it came from the registry, not from this
    request, but nothing that fails that check is ever handed to yt-dlp.
    Raises when the fetch fails.
    """
    source_url = job.source_url or ""
    if source_url.startswith("local:"):
        source = _retained_source(job.id)
        return probe_tags(source) if source is not None else None
    # Asking the link means yt-dlp, which waits for online sources to be on
    # (#1089). Off, it is "nothing found", like any lookup that fails, and the
    # rest of the lookup (MusicBrainz, the band, the lyrics) still runs.
    if not get_online_sources():
        return None
    try:
        url = validate_youtube_url(source_url)
    except InvalidYouTubeURL:
        return None
    return fetch_audio_tags(url)


def _write_metadata_fields(job_id: str, fields: dict[str, object]) -> None:
    """Put ``fields`` (the tags, the band) into metadata.json, if the job has
    one, and change nothing else in it: restore() rebuilds a lost registry
    entry from this file."""
    meta_path = (JOBS_DIR / job_id / "metadata.json").resolve()
    if not meta_path.is_relative_to(JOBS_DIR.resolve()):
        return
    # The same lock as the sections editor, the other read-modify-write here.
    with metadata_lock:
        try:
            if not meta_path.is_file():
                return
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            if not isinstance(meta, dict):
                return
            meta.update(fields)
            _write_json_atomic(meta_path, meta)
        except (OSError, ValueError):
            logger.warning("could not update metadata.json for %s", job_id, exc_info=True)


def _keep_saved_fields(job: Job) -> None:
    """Copy what the user set on a song (favourite, Trash, versions) into its
    metadata.json, so a registry rebuilt from the folders keeps it. Read under
    the lock, so of two quick changes the later one is what stays."""
    with metadata_lock:
        _write_metadata_fields(job.id, saved_fields(job))


@router.post("/{job_id}/audio-tags")
async def refresh_audio_tags(job_id: str) -> dict:
    """Fill in a finished track's tags, and the band they name (#699), for
    tracks imported before the pipeline found them.

    Answers {"audio_tags": {...} | null, "artist": {...} | null,
    "has_lyrics": bool}. A lookup that fails or times out is "nothing found",
    not an error: the page asks once per track and does not retry, and the
    reason is in the server log. The band is looked up when the tags name an
    artist and the job has no band yet, whether the tags were found just now
    or were there already, and the lyrics (lyrics.json, GET .../lyrics) when
    the job has none and anything is known to look them up by.

    Also "identity" (app/pipeline/identify.py), found here for a job that has
    none, the same way the pipeline finds it: an AcoustID fingerprint of the
    kept upload or of the stems summed, when the user set a key, else a
    MusicBrainz search by the tags, else by the title (and LRCLIB), else the
    tags. The band is then found
    through it. An added key, so older clients read the answer as before.

    And "work" (app/pipeline/work_lookup.py): the musical, film or series a
    soundtrack or cast recording is from, found here for a job that has none
    when its identity, album tag or title says it is one. Also an added key.

    Deliberately outside _pipeline_lock. This is one metadata request, and
    waiting behind a twenty-minute separation for it would leave the artist
    box empty for no reason.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    if job.status != "done":
        raise HTTPException(status_code=409, detail="job is not finished")
    job_dir = _job_dir(job_id)
    if (
        job.audio_tags
        and (job.artist or not tagged_artist_name(job.audio_tags.get("artist")))
        and (lyrics_settled(job_dir) or job.auto_lyrics is False)
        and not _wants_identity(job, job.audio_tags)
        and not _wants_work(job, job.identity, job.audio_tags)
    ):
        return {
            "audio_tags": job.audio_tags,
            "artist": job.artist,
            "has_lyrics": True,
            "identity": job.identity,
            "work": job.work,
        }
    if job_id in _TAG_LOOKUPS:
        raise HTTPException(status_code=409, detail="already looking up this track")

    _TAG_LOOKUPS.add(job_id)
    try:
        tags = job.audio_tags
        if not tags:
            try:
                # A timeout abandons the wait, not the thread: yt-dlp's own
                # socket timeout ends that, and its answer is then dropped.
                tags = await asyncio.wait_for(
                    asyncio.to_thread(_lookup_audio_tags, job), timeout=TIMEOUT_FETCH_TAGS
                )
            except TimeoutError:
                logger.warning(
                    "[%s] audio tag lookup timed out after %ds", job_id, TIMEOUT_FETCH_TAGS
                )
                tags = None
            except Exception:
                logger.warning("[%s] audio tag lookup failed", job_id, exc_info=True)
                tags = None
        artist = None
        identity = job.identity
        # The identity when the job has none and there is something to find
        # it by (a key to fingerprint with, or an artist tag), and the band
        # through it, only for a job with none and a name to find it by: a
        # job here for its lyrics alone may have tags naming no artist.
        want_identity = _wants_identity(job, tags)
        want_band = not job.artist and bool(
            tagged_artist_name((tags or {}).get("artist"))
            or (identity or {}).get("artist")
            or want_identity
        )
        if want_identity or want_band:
            audio = await asyncio.to_thread(_fingerprint_audio, job) if want_identity else []
            # identify_and_find_band never raises; the wait is bounded all the
            # same, since a socket timeout is per read, not per request.
            try:
                identity, artist = await asyncio.wait_for(
                    asyncio.to_thread(
                        identify_and_find_band,
                        job,
                        audio,
                        tags=tags,
                        want_band=want_band,
                        cancelled=lambda: registry_get(job_id) is not job,
                    ),
                    timeout=TIMEOUT_IDENTIFY_BACKFILL,
                )
            except TimeoutError:
                logger.info("[%s] identification timed out", job_id)
        work = None
        # The work behind a soundtrack, once the identity says which recording
        # this is. find_work never raises; the wait is bounded as above.
        if _wants_work(job, identity, tags):
            try:
                work = await asyncio.wait_for(
                    asyncio.to_thread(
                        find_work,
                        identity,
                        tags,
                        title=job.title,
                        cancelled=lambda: registry_get(job_id) is not job,
                    ),
                    timeout=TIMEOUT_WORK_BACKFILL,
                )
            except TimeoutError:
                logger.info("[%s] work lookup timed out", job_id)
        lyrics = None
        query = build_query(job, audio_tags=tags, band=artist, identity=identity)
        # Not asked again while LRCLIB's last "nothing" is recent, and never
        # for a track imported with Detect lyrics off: its Lyrics tab offers
        # the lookup instead (POST .../lyrics/lookup), so opening the track
        # does not fetch what the user turned off.
        if job.auto_lyrics is not False and query is not None and not lyrics_settled(job_dir):
            # find_lyrics never raises, and starts no request past its budget.
            try:
                lyrics = await asyncio.wait_for(
                    asyncio.to_thread(
                        find_lyrics,
                        query,
                        cancelled=lambda: registry_get(job_id) is not job,
                        fallback_title=job.title or "",
                    ),
                    timeout=LYRICS_LOOKUP_BUDGET_SEC + TIMEOUT_LYRICS_LOOKUP + 1,
                )
            except TimeoutError:
                logger.info("[%s] lyrics lookup timed out", job_id)
    finally:
        _TAG_LOOKUPS.discard(job_id)

    # The track was deleted while the lookup ran.
    if registry_get(job_id) is not job:
        return {
            "audio_tags": None,
            "artist": None,
            "has_lyrics": False,
            "identity": None,
            "work": None,
        }
    # Not over lyrics kept meanwhile (a file imported in the Lyrics tab):
    # checked by keep_answer under the lock the import writes under.
    if lyrics and await asyncio.to_thread(keep_answer, job, job_dir, lyrics, unless_kept=True):
        await asyncio.to_thread(registry_persist, JOBS_DIR)
    found: dict[str, object] = {}
    if tags and not job.audio_tags:
        found["audio_tags"] = tags
    if artist and not job.artist:
        found["artist"] = artist
    if identity and not job.identity:
        found["identity"] = identity
    if work and not job.work:
        found["work"] = work
    if found:
        _set(job, **found)
        await asyncio.to_thread(registry_persist, JOBS_DIR)
        await asyncio.to_thread(_write_metadata_fields, job_id, found)
    return {
        "audio_tags": job.audio_tags,
        "artist": job.artist,
        "has_lyrics": lyrics_path(job_dir).is_file(),
        "identity": job.identity,
        "work": job.work,
    }


def _wants_identity(job: Job, tags: dict[str, str] | None) -> bool:
    """Whether the backfill should identify ``job``: it has no identity yet,
    and there is a key to fingerprint with, an artist tag to search by, or a
    title naming more than a song (a YouTube upload with no music metadata)."""
    if job.identity is not None:
        return False
    return (
        bool(get_acoustid_api_key())
        or bool(tagged_artist_name((tags or {}).get("artist")))
        or can_identify_title(tags, job.title)
    )


def _wants_work(job: Job, identity: dict[str, object] | None, tags: dict[str, str] | None) -> bool:
    """Whether the backfill should look for the work ``job``'s song is from:
    it has none yet, and its identity, album tag or title says it is from one."""
    return job.work is None and might_have_work(identity, tags, job.title)


def _fingerprint_audio(job: Job) -> list[Path]:
    """Blocking: what to fingerprint a finished job from. The upload kept
    beside it; else its stems, which add back up to the mix (a link's
    download is deleted once they exist). Only whitelisted stem names, each
    resolved inside the job's directory."""
    source = _retained_source(job.id)
    if source is not None:
        return [source]
    stems_root = (JOBS_DIR / job.id / "stems").resolve()
    stems = []
    for name in STEM_NAMES:
        path = stem_path(stems_root, name).resolve()
        if path.is_file() and path.is_relative_to(JOBS_DIR.resolve()):
            stems.append(path)
    return stems


def _job_dir(job_id: str) -> Path:
    """A job's directory, for an id that has passed JOB_ID_RE. Refused (404)
    if it would resolve outside JOBS_DIR all the same."""
    job_dir = (JOBS_DIR / job_id).resolve()
    if not job_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    return job_dir


# One Discogs lookup per job at a time: a second request for the same job
# (the box opened twice, two tabs) waits for the first one's answer.
_DISCOGS_LOOKUPS: dict[str, asyncio.Task] = {}


@router.get("/{job_id}/artist-extra")
async def get_artist_extra(job_id: str) -> dict:
    """The Discogs profile of the band a track is by (app/pipeline/discogs.py),
    for the artist box, when Wikipedia has no article on it or leaves gaps.

    Answers {"id", "name", "real_name", "profile": [...], "members":
    {"current", "former"}, "groups", "links": [{"kind", "url"}], "releases":
    [{"year", "title"}], "url"}, or 404 when no Discogs token is set or no
    artist is confidently the track's. The token never leaves the server: the
    page asks here, and this asks Discogs.

    Outside _pipeline_lock, as the tag backfill is: a few metadata requests
    must not wait behind a separation. Bounded by DISCOGS_LOOKUP_BUDGET_SEC.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    token = get_discogs_token()
    if not token:
        raise HTTPException(status_code=404, detail="no artist details")

    task = _DISCOGS_LOOKUPS.get(job_id)
    if task is None:
        deadline = time.monotonic() + DISCOGS_LOOKUP_BUDGET_SEC

        def cancelled() -> bool:
            return registry_get(job_id) is not job or time.monotonic() > deadline

        task = asyncio.create_task(
            asyncio.to_thread(
                discogs.artist_for_track,
                job.identity,
                job.audio_tags,
                job.artist,
                token,
                cancelled=cancelled,
            )
        )
        _DISCOGS_LOOKUPS[job_id] = task
        task.add_done_callback(lambda _t: _DISCOGS_LOOKUPS.pop(job_id, None))
    try:
        # Shielded, so one caller giving up does not cancel another's answer.
        answer = await asyncio.wait_for(asyncio.shield(task), DISCOGS_LOOKUP_BUDGET_SEC + 1)
    except TimeoutError:
        logger.info("[%s] Discogs lookup timed out", job_id)
        answer = None
    except Exception:
        logger.exception("[%s] Discogs lookup failed", job_id)
        answer = None
    if answer is None or registry_get(job_id) is not job:
        raise HTTPException(status_code=404, detail="no artist details")
    return answer


@router.get("/{job_id}/lyrics")
def get_lyrics(job_id: str) -> Response:
    """The track's lyrics, as found while it was separated (lyrics.json, see
    app/pipeline/lyrics_lookup.py), or 404 when it has none.

    A 404 may carry {"others": [...]}: the versions LRCLIB had when none was
    the length of the track (lyrics_candidates.json), for the tab to offer.
    A transcription with no others of its own is served with those.

    Served apart from the job's state, which carries only has_lyrics: the
    text runs to kilobytes, with every other version kept beside it, and the
    state is sent on every change to a running job.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    if registry_get(job_id) is None:
        raise HTTPException(status_code=404, detail="job not found")
    job_dir = _job_dir(job_id)
    jobs_root = JOBS_DIR.resolve()
    path = lyrics_path(job_dir).resolve()
    found_path = candidates_path(job_dir).resolve()
    if not path.is_relative_to(jobs_root) or not found_path.is_relative_to(jobs_root):
        raise HTTPException(status_code=404, detail="no lyrics")
    entry = read_lyrics(job_dir) if path.is_file() else None
    if entry is None and path.is_file():
        logger.warning("unreadable lyrics for %s", job_id)
    found = read_candidates(job_dir) if found_path.is_file() else None
    others = found["others"] if found else []
    # Lyrics kept before a lookup held them to the track's own song and artist
    # can be another song's: checked by that rule each time they are asked for,
    # and dropped for good when they fail it.
    job = registry_get(job_id)
    query = build_query(job) if job is not None else None
    others = [o for o in others if saved_lyrics_belong(o, query)]
    # Never lyrics timed by the user, moved by them, or found line by line
    # in the vocals: each says they are the track's, whatever the names say.
    worked_on = entry is not None and any(
        k in entry for k in ("user_synced", "aligned", "offset_sec", "edited")
    )
    if entry is not None and not worked_on and not saved_lyrics_belong(entry, query):
        logger.info("[%s] dropping kept lyrics of another song", job_id)
        path.unlink(missing_ok=True)
        if job is not None:
            _set(job, has_lyrics=False)
            registry_persist(JOBS_DIR)
        entry = None
    if entry is not None:
        entry["others"] = [o for o in entry["others"] if saved_lyrics_belong(o, query)]
    headers = {"Cache-Control": "no-cache"}
    if entry is not None:
        if not entry["others"]:
            entry["others"] = others
        return JSONResponse(entry, headers=headers)
    if others:
        return JSONResponse(
            {"detail": "no lyrics", "others": others}, status_code=404, headers=headers
        )
    raise HTTPException(status_code=404, detail="no lyrics")


class LookupBand(BaseModel):
    """The band saved on the track from the artist box, which lives in the
    studio's own store and may not be on the job yet."""

    id: str = Field(pattern=r"^Q\d{1,12}$")
    name: str = Field(default="", max_length=300)
    englishName: str = Field(default="", max_length=300)  # noqa: N815 (the store's own key)


class LyricsLookupBody(BaseModel):
    band: LookupBand | None = None


# Jobs whose lyrics the tab is looking up now, so a second request for the
# same track waits for the first rather than asking LRCLIB twice.
_LYRICS_LOOKUPS: set[str] = set()


@router.post("/{job_id}/lyrics/lookup")
async def lookup_lyrics_route(job_id: str, body: LyricsLookupBody | None = None) -> Response:
    """Look the track's lyrics up on LRCLIB now, for the Lyrics tab (#719).

    The tab used to search LRCLIB itself, with its own copy of the rules that
    decide which version is this song by this artist and which length fits.
    The two copies had to be kept equal by hand, and when they drifted the
    same track could get lyrics at import and none in the tab. This runs the
    import's own lookup instead, keeps what it finds the way the import does,
    and answers exactly as GET .../lyrics would afterwards.

    Only ever asked when the tab is opened on a track with no lyrics, or the
    user presses Look up again: LRCLIB is never reached on its own. 502 when
    LRCLIB cannot be reached, so the tab can offer to try again; 404 with
    {"nothing_known": true} when the track says too little to look up.
    """
    job, job_dir = _lyrics_job(job_id)
    if await asyncio.to_thread(lyrics_path(job_dir).is_file):
        return await asyncio.to_thread(get_lyrics, job_id)
    if job_id in _LYRICS_LOOKUPS:
        raise HTTPException(status_code=409, detail="already looking")
    band = body.band.model_dump() if body and body.band else None
    query = build_query(job, band=band)
    if query is None:
        return JSONResponse(
            {"detail": "nothing to look up", "others": [], "nothing_known": True}, status_code=404
        )
    _LYRICS_LOOKUPS.add(job_id)
    try:
        answer = await asyncio.wait_for(
            asyncio.to_thread(
                lookup_lyrics,
                query,
                cancelled=lambda: registry_get(job_id) is not job,
                fallback_title=job.title or "",
            ),
            timeout=LYRICS_LOOKUP_BUDGET_SEC + TIMEOUT_LYRICS_LOOKUP + 1,
        )
    except TimeoutError:
        logger.info("[%s] lyrics lookup timed out", job_id)
        raise HTTPException(status_code=502, detail="lyrics service unreachable") from None
    except Exception:
        logger.info("[%s] lyrics lookup failed", job_id, exc_info=True)
        raise HTTPException(status_code=502, detail="lyrics service unreachable") from None
    finally:
        _LYRICS_LOOKUPS.discard(job_id)
    if registry_get(job_id) is not job:
        raise HTTPException(status_code=404, detail="job not found")
    # Not over lyrics kept meanwhile (a file imported while LRCLIB was
    # asked): checked by keep_answer under the lock the import writes under.
    if answer is not None and await asyncio.to_thread(
        keep_answer, job, job_dir, answer, unless_kept=True
    ):
        await asyncio.to_thread(registry_persist, JOBS_DIR)
    try:
        return await asyncio.to_thread(get_lyrics, job_id)
    except HTTPException:
        return JSONResponse({"detail": "no lyrics", "others": []}, status_code=404)


class LyricsOffsetBody(BaseModel):
    """How many seconds later than their own timing the lyrics are shown:
    negative for earlier, 0 for their own timing again."""

    offset_sec: float = Field(
        ge=-LYRICS_OFFSET_MAX_SEC, le=LYRICS_OFFSET_MAX_SEC, allow_inf_nan=False
    )


class LyricsAlignBody(BaseModel):
    """Synced lyrics kept only in the browser (found by the tab's own
    LRCLIB lookup), to estimate against the track's vocals without saving
    anything. Omitted for the lyrics the server keeps (lyrics.json)."""

    synced: str | None = Field(default=None, max_length=_TEXT_MAX_CHARS)


def _lyrics_job(job_id: str) -> tuple[Job, Path]:
    """The job and its directory, for a lyrics edit: 404 for a malformed or
    unknown id, or one whose lyrics.json would resolve outside JOBS_DIR."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    job_dir = _job_dir(job_id)
    if not lyrics_path(job_dir).resolve().is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="no lyrics")
    return job, job_dir


def _synced_lyrics(job_dir: Path) -> dict:
    """Blocking: the job's lyrics.json when it has synced lyrics. 404 when it
    has none, 409 when they are text only and have no timing to move."""
    entry = read_lyrics(job_dir) if lyrics_path(job_dir).is_file() else None
    if entry is None:
        raise HTTPException(status_code=404, detail="no lyrics")
    if not entry["synced"]:
        raise HTTPException(status_code=409, detail="lyrics are not synced")
    return entry


# A lyrics edit's body: an offset, or at most _TEXT_MAX_CHARS of LRC, which
# as UTF-8 runs to four bytes a character.
_LYRICS_BODY_MAX_BYTES = 4 * _TEXT_MAX_CHARS + 1024


# A manual timing's body: LYRICS_TIMED_MAX_CHARS of LRC, as UTF-8.
_TIMED_BODY_MAX_BYTES = 4 * LYRICS_TIMED_MAX_CHARS + 1024


async def _lyrics_body(
    request: Request,
    model: type[BaseModel],
    empty_ok: bool = False,
    max_bytes: int = _LYRICS_BODY_MAX_BYTES,
):
    """A lyrics edit's JSON body as ``model``: None for no body at all when
    ``empty_ok``. 413 past _LYRICS_BODY_MAX_BYTES, else 422 for anything that
    is not the model, with NaN and Infinity refused while parsing (see
    _reject_non_finite) and nothing sent back of what was submitted."""
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > max_bytes:
        raise HTTPException(status_code=413, detail="body too large")
    raw = await request.body()
    if len(raw) > max_bytes:
        raise HTTPException(status_code=413, detail="body too large")
    if not raw.strip() and empty_ok:
        return None
    try:
        data = json.loads(raw, parse_constant=_reject_non_finite)
    except (ValueError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=422, detail="invalid JSON body") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=422, detail="expected a JSON object")
    try:
        return model(**data)
    except Exception as exc:
        raise HTTPException(status_code=422, detail="invalid lyrics edit") from exc


class LyricsImportBody(BaseModel):
    """A .lrc or .txt the user picked, whole: LRC with its stamps, or text to
    show as it is. Sized like lyrics.json's own text (a .lrc is a few KB):
    _TEXT_MAX_CHARS, which the page checks before it posts
    (LYRICS_TEXT_MAX_CHARS in static/js/lyricsFile.js)."""

    text: str = Field(min_length=1, max_length=_TEXT_MAX_CHARS)


@router.post("/{job_id}/lyrics/import")
async def import_lyrics_route(job_id: str, request: Request) -> Response:
    """Keep the lyrics from a .lrc or .txt the user picked in the Lyrics tab.

    The page can read the file it is handed, never the folder around it, so a
    .lrc sitting beside the MP3 is not found by itself. It is read there and
    posted as text (the page decodes a Windows file's GB18030 first), and kept
    as lyrics.json, source "file": the same shape an upload's own lyrics tag
    makes (app/pipeline/lyrics_lookup.py). Replaces whatever the track had,
    including the user's own timing and Align offset of the old lyrics, which
    belong to those lines. Answers the entry as GET .../lyrics then serves it,
    plus "dropped_lines" when lines with words but no stamp were left out of
    a timed file.

    409 while the track is not finished (its own lookup may still write), 413
    past the body cap, 422 for text that is not the model (empty, longer than
    _TEXT_MAX_CHARS) or that carries no words at all. Never reaches the
    network, so it works with online sources off.
    """
    job, job_dir = _lyrics_job(job_id)
    if job.status != "done":
        raise HTTPException(status_code=409, detail="job is not finished")
    body = await _lyrics_body(request, LyricsImportBody)
    had_lyrics = job.has_lyrics
    try:
        kept = await asyncio.to_thread(import_lyrics, job, job_dir, body.text)
    except NoLyricsInText:
        raise HTTPException(status_code=422, detail="no lyrics in the text") from None
    if kept is None:
        raise HTTPException(status_code=500, detail="could not save lyrics")
    entry, dropped = kept
    # has_lyrics is kept in the registry, as the lookup's is.
    if not had_lyrics:
        await asyncio.to_thread(registry_persist, JOBS_DIR)
    # Untimed lines a partly timed file lost, for the tab to say so: an added
    # key, only when there were any, which older clients ignore.
    answer = {**entry, "dropped_lines": dropped} if dropped else entry
    return JSONResponse(answer, headers={"Cache-Control": "no-cache"})


@router.post("/{job_id}/lyrics/offset")
async def set_lyrics_offset_route(job_id: str, request: Request) -> dict:
    """Keep the user's alignment of the track's synced lyrics (the Lyrics
    tab's Align panel): {"offset_sec": seconds later, negative for earlier,
    0 for their own timing}. Kept beside the synced text in lyrics.json, which
    is never rewritten, and applied by the page. Answers the offset kept."""
    job, job_dir = _lyrics_job(job_id)
    body = await _lyrics_body(request, LyricsOffsetBody)
    synced = (await asyncio.to_thread(_synced_lyrics, job_dir))["synced"]
    entry = await _keep_offset(job, job_dir, body.offset_sec, synced)
    return {"offset_sec": entry["offset_sec"]}


async def _keep_offset(job: Job, job_dir: Path, offset: float, synced: str) -> dict:
    """set_lyrics_offset for the lyrics whose synced text is ``synced``,
    read before: 409 when other lyrics are kept by the time it writes (a file
    imported meanwhile, plain or timed), 404 when none are, 500 when they
    could not be written."""
    try:
        entry = await asyncio.to_thread(set_lyrics_offset, job, job_dir, offset, synced)
    except LyricsChanged:
        raise HTTPException(status_code=409, detail="the lyrics changed meanwhile") from None
    if entry is None:
        if not await asyncio.to_thread(lyrics_path(job_dir).is_file):
            raise HTTPException(status_code=404, detail="no lyrics")
        raise HTTPException(status_code=500, detail="could not save lyrics")
    return entry


@router.post("/{job_id}/lyrics/align")
async def align_lyrics_route(job_id: str, request: Request) -> dict:
    """Estimate from the vocals stem how much later the lyrics are sung on
    this track than their stamps say, whatever timing they were saved with
    (the Align panel's Auto-detect): {"confident": bool, "offset_sec":
    seconds or null}.

    Without a body, for the lyrics the server keeps: a confident estimate is
    kept as their offset, as POST .../lyrics/offset would, and one that is
    not leaves them as they are. With {"synced": ...}, lyrics the browser
    keeps: only the estimate is answered, and nothing is saved.

    Outside _pipeline_lock, like GET .../vocal-envelope: at most one streamed
    read of one stem, and none when its envelope is already kept."""
    job, job_dir = _lyrics_job(job_id)
    body = await _lyrics_body(request, LyricsAlignBody, empty_ok=True)
    if job.status != "done":
        raise HTTPException(status_code=409, detail="job not ready")
    stems_dir = (job_dir / "stems").resolve()
    if not stems_dir.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    kept_here = body is None or body.synced is None
    if kept_here:
        synced = (await asyncio.to_thread(_synced_lyrics, job_dir))["synced"]
    else:
        synced = body.synced
    try:
        shift = await asyncio.to_thread(detect_offset, synced, stems_dir)
    except Exception:
        logger.exception("lyrics alignment failed for %s", job_id)
        raise HTTPException(status_code=500, detail="could not align lyrics") from None
    if shift is None or abs(shift) > LYRICS_OFFSET_MAX_SEC:
        return {"confident": False, "offset_sec": None}
    if kept_here:
        # Measured on `synced`, outside any lock (it reads a stem): kept only
        # if those are still the lyrics, never on a file imported meanwhile.
        shift = (await _keep_offset(job, job_dir, shift, synced))["offset_sec"]
    return {"confident": True, "offset_sec": shift}


# Line-by-line timing runs in flight, held so the loop does not drop them.
_retime_tasks: set[asyncio.Task] = set()


def _retime_ready(job_dir: Path, lyrics: dict | None) -> None:
    """Blocking: 404 without lyrics (kept, or given), 409 when they have no
    lines to time (an instrumental) or there is no vocals stem to time them
    to."""
    if lyrics is None:
        lyrics = read_lyrics(job_dir) if lyrics_path(job_dir).is_file() else None
        if lyrics is None:
            raise HTTPException(status_code=404, detail="no lyrics")
    if not lyric_pairs(lyrics):
        raise HTTPException(status_code=409, detail="lyrics have no lines")
    vocals = stem_path(job_dir / "stems", "vocals").resolve()
    if not vocals.is_relative_to(JOBS_DIR.resolve()) or not vocals.is_file():
        raise HTTPException(status_code=409, detail="no vocals stem")


async def _retime_task(job: Job, job_dir: Path, run: RetimeRun, lyrics: dict | None) -> None:
    """One on-demand run: behind _pipeline_lock, so it never shares the GPU
    with a separation, and stopped by a cancel or the job's deletion."""

    def cancelled() -> bool:
        return run.cancel.is_set() or registry_get(job.id) is not job

    def report(share: float) -> None:
        run.progress = share

    try:
        async with _pipeline_lock:
            run.started = True
            if cancelled():
                raise JobCancelled()
            with registry_operation("retime"):
                outcome = await asyncio.to_thread(
                    retime_job, job, job_dir, cancelled=cancelled, report=report, lyrics=lyrics
                )
        run.outcome = outcome
        run.state = outcome.state
    except JobCancelled:
        run.state = "idle"
    except RetimeFailed as exc:
        logger.info("[%s] lyrics not timed: %s", job.id, exc)
        run.state = "failed"
    except Exception:
        logger.exception("[%s] lyrics timing failed", job.id)
        run.state = "failed"
    finally:
        run.ended.set()


class LyricsRetimeBody(BaseModel):
    """Lyrics the browser keeps (found by the tab's own LRCLIB lookup), to
    time without saving anything. Omitted for the lyrics the server keeps."""

    synced: str | None = Field(default=None, max_length=_TEXT_MAX_CHARS)
    plain: str | None = Field(default=None, max_length=_TEXT_MAX_CHARS)


@router.post("/{job_id}/lyrics/retime")
async def start_lyrics_retime(job_id: str, request: Request) -> JSONResponse:
    """Time the track's lyrics line by line to its vocals
    (app/pipeline/lyrics_retime.py), in the background: 202 with the run's
    state, which GET .../lyrics/retime then follows.

    Without a body, the lyrics the server keeps: the result is kept in
    lyrics.json as "aligned" when it is good enough, and nothing changes
    when it is not ("unsure"). With {"synced", "plain"}, lyrics the browser
    keeps: the result comes back as "aligned" in GET's "done" answer and
    nothing is saved but the transcript.

    Runs behind the pipeline lock, after any import in progress, and takes a
    transcription of the vocals the first time (about 30 s on a GPU, a few
    minutes on a CPU; asked for here, it runs on either). One run at a time
    per track: 409 while one is running. POST .../cancel stops it."""
    job, job_dir = _lyrics_job(job_id)
    body = await _lyrics_body(request, LyricsRetimeBody, empty_ok=True)
    if job.status != "done":
        raise HTTPException(status_code=409, detail="job not ready")
    lyrics = None
    if body is not None and (body.synced or body.plain):
        lyrics = {"synced": body.synced or "", "plain": body.plain or ""}
    await asyncio.to_thread(_retime_ready, job_dir, lyrics)
    run = claim_run(job_id)
    if run is None:
        raise HTTPException(status_code=409, detail="lyrics timing already running")
    task = asyncio.create_task(_retime_task(job, job_dir, run, lyrics))
    _retime_tasks.add(task)
    task.add_done_callback(_retime_tasks.discard)
    return JSONResponse(run.view(), status_code=202)


@router.get("/{job_id}/lyrics/retime")
def get_lyrics_retime(job_id: str) -> dict:
    """Where the line-by-line timing of the track's lyrics stands:
    {"state": "idle" | "running" | "done" | "failed" | "unsure"}, with
    "progress" (0 to 1) while running and "matched" (the share of the
    lyrics heard), "lines_matched" and "lines" once there is a result; for
    lyrics the browser sent, "done" carries the timing itself, "aligned"."""
    job, job_dir = _lyrics_job(job_id)
    run = current_run(job_id)
    if run is not None and run.kind != "retime":
        run = None
    if run is not None and (
        run.state not in ("done", "idle")
        or (run.outcome is not None and run.outcome.aligned is not None)
    ):
        return run.view()
    entry = read_lyrics(job_dir) if lyrics_path(job_dir).is_file() else None
    saved = saved_retime_view(entry)
    if run is not None and run.state == "idle" and saved["state"] != "done":
        return run.view()
    return saved


# ── detect lyrics ──


class LyricsDetectBody(BaseModel):
    """What the user agreed to: fetching the speech model, and replacing the
    lyrics the song already has."""

    download: bool = False
    replace: bool = False


def _detect_device(job: Job) -> str:
    return job.compute_device or get_demucs_device()


def _detect_download_bytes(device: str) -> int | None:
    """The size of the speech model a detection on ``device`` would have to
    fetch without an import doing the same, else None.

    Where the transcribe_lyrics setting has an import transcribe, the model is
    fetched by itself and this does the same. Where it does not ("auto" off an
    NVIDIA GPU), nothing has been downloaded and nothing is without a yes."""
    if transcribe_lyrics_enabled(device):
        return None
    name = TRANSCRIBE_MODEL_GPU if worker_device(device) == "cuda" else TRANSCRIBE_MODEL_CPU
    if (whisper_models_dir() / whisper_file(name)).is_file():
        return None
    return WHISPER_FILES[name][2] if name in WHISPER_FILES else 0


def _detect_view(job: Job, job_dir: Path) -> dict:
    """Where detecting this song's lyrics stands, and why it cannot be
    started ("reason"), for GET .../lyrics/detect."""
    run = current_run(job.id)
    if run is None or run.kind != "detect":
        view: dict = {"state": "idle"}
    else:
        view = {"state": run.state}
        if run.state == "running":
            view["progress"] = round(run.progress, 3)
            view["phase"] = run.phase if run.started else "waiting"
    view["reason"] = "not_ready" if job.status != "done" else detect_blocker(job, job_dir)
    return view


async def _detect_task(
    job: Job, job_dir: Path, run: RetimeRun, device: str, before: dict | None
) -> None:
    """One detection: behind _pipeline_lock like a line-by-line timing, and
    stopped the same way (cancel, the job's deletion, the server closing).
    Nothing is persisted about the run itself, so after a restart there is
    none and nothing half-written."""

    def cancelled() -> bool:
        return run.cancel.is_set() or registry_get(job.id) is not job

    def report(phase: str, pct: int | None) -> None:
        run.phase = phase
        run.progress = (pct or 0) / 100

    try:
        async with _pipeline_lock:
            run.started = True
            if cancelled():
                raise JobCancelled()
            if is_relocating():
                run.state = "failed"
                return
            had_lyrics = job.has_lyrics
            with registry_operation("retime"):
                state = await asyncio.to_thread(
                    detect_lyrics,
                    job,
                    job_dir,
                    device=device,
                    before=before,
                    cancelled=cancelled,
                    report=report,
                )
            if state == "done" and not had_lyrics:
                await asyncio.to_thread(registry_persist, JOBS_DIR)
        run.state = state
    except JobCancelled:
        run.state = "idle"
    except Exception:
        logger.exception("[%s] lyrics detection failed", job.id)
        run.state = "failed"
    finally:
        run.ended.set()


@router.get("/{job_id}/lyrics/detect")
def get_lyrics_detect(job_id: str) -> dict:
    """{"state": "idle" | "running" | "done" | "empty" | "changed" | "failed",
    "reason": null | "not_ready" | "disabled" | "no_vocals" | "quiet"}, with
    "phase" and "progress" (0 to 1, of that phase) while running."""
    return _detect_view(*_lyrics_job(job_id))


@router.post("/{job_id}/lyrics/detect")
async def start_lyrics_detect(job_id: str, request: Request) -> JSONResponse:
    """Transcribe a finished song's vocals into its lyrics, in the background,
    for a song imported without Detect lyrics (or one whose lookup found
    nothing): 202 with the run's state, which GET then follows.

    403 when Transcribe lyrics is off in Settings. 409 with "detail":
    "not_ready", "no_vocals", "quiet", "busy" (a lyrics run already), or,
    both answered by asking again with a yes: "needs_download" (with "bytes",
    {"download": true}) and "has_lyrics" (with "lost", what of the user's own
    goes, {"replace": true})."""
    job, job_dir = _lyrics_job(job_id)
    body = await _lyrics_body(request, LyricsDetectBody, empty_ok=True) or LyricsDetectBody()
    if job.status != "done":
        raise HTTPException(status_code=409, detail="not_ready")
    vocals = stem_path(job_dir / "stems", "vocals").resolve()
    if not vocals.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    blocker = await asyncio.to_thread(detect_blocker, job, job_dir)
    if blocker is not None:
        raise HTTPException(status_code=403 if blocker == "disabled" else 409, detail=blocker)
    before = await asyncio.to_thread(read_lyrics, job_dir)
    if before is not None and not body.replace:
        lost = [
            key
            for key, field in (
                ("edited", "edited"),
                ("user_synced", "user_synced"),
                ("aligned", "aligned"),
                ("offset", "offset_sec"),
            )
            if before.get(field)
        ]
        return JSONResponse({"detail": "has_lyrics", "lost": lost}, status_code=409)
    device = await asyncio.to_thread(_detect_device, job)
    size = await asyncio.to_thread(_detect_download_bytes, device)
    if size is not None and not body.download:
        return JSONResponse({"detail": "needs_download", "bytes": size}, status_code=409)
    run = claim_run(job_id, "detect")
    if run is None:
        raise HTTPException(status_code=409, detail="busy")
    task = asyncio.create_task(_detect_task(job, job_dir, run, device, before))
    _retime_tasks.add(task)
    task.add_done_callback(_retime_tasks.discard)
    return JSONResponse(_detect_view(job, job_dir), status_code=202)


@router.delete("/{job_id}/lyrics/detect")
def cancel_lyrics_detect(job_id: str) -> dict:
    """Stop detecting this song's lyrics. Idempotent. Only the detection: the
    job's own cancel may be answering to a split or a fill."""
    job, job_dir = _lyrics_job(job_id)
    run = current_run(job_id)
    if run is not None and run.kind == "detect" and cancel_run(job_id):
        # The process under "retime" is this run's only once it holds the lock.
        proc = registry_get_proc(job_id, "retime") if run.started else None
        if proc is not None and proc.poll() is None:
            proc.terminate()
    return _detect_view(job, job_dir)


# ── editing a line's words ──


class LyricsLineBody(BaseModel):
    """New words for one line: ``line`` is its place among the lines with
    words, ``old`` what it said when the edit began. With ``synced`` or
    ``plain``, lyrics the browser keeps: edited and answered, not saved."""

    line: int = Field(ge=0, le=100_000)
    old: str = Field(min_length=1, max_length=_TEXT_MAX_CHARS)
    text: str = Field(min_length=1, max_length=_TEXT_MAX_CHARS)
    synced: str | None = Field(default=None, max_length=_TEXT_MAX_CHARS)
    plain: str | None = Field(default=None, max_length=_TEXT_MAX_CHARS)
    user_synced: str | None = Field(default=None, max_length=LYRICS_TIMED_MAX_CHARS)
    aligned: str | None = Field(default=None, max_length=LYRICS_TIMED_MAX_CHARS)


@router.post("/{job_id}/lyrics/line")
async def edit_lyrics_line(job_id: str, request: Request) -> Response:
    """Change the words of one line of the song's lyrics, keeping every timing
    (app/pipeline/lyrics_edit.py). Answers the lyrics as edited.

    404 without lyrics, 409 when the job is not finished or the line does not
    say "old" any more, 422 for words that are empty, over 500 characters or
    read as a time stamp."""
    job, job_dir = _lyrics_job(job_id)
    # Four timings of the lyrics can come along.
    body = await _lyrics_body(
        request,
        LyricsLineBody,
        max_bytes=2 * (_LYRICS_BODY_MAX_BYTES + _TIMED_BODY_MAX_BYTES),
    )
    if job.status != "done":
        raise HTTPException(status_code=409, detail="job not ready")
    text = clean_line_text(body.text)
    if text is None:
        raise HTTPException(status_code=422, detail="invalid lyrics line")
    try:
        if body.synced or body.plain:
            kept = {
                "synced": body.synced or "",
                "plain": body.plain or "",
                "user_synced": body.user_synced or "",
                "aligned": {"synced": body.aligned} if body.aligned else None,
            }
            edited = await asyncio.to_thread(edit_entry, kept, body.line, body.old, text)
            return JSONResponse(edited, headers={"Cache-Control": "no-cache"})
        entry = await asyncio.to_thread(edit_line, job, job_dir, body.line, body.old, text)
    except LineChanged:
        raise HTTPException(status_code=409, detail="the lyrics changed meanwhile") from None
    if entry is None:
        if not await asyncio.to_thread(lyrics_path(job_dir).is_file):
            raise HTTPException(status_code=404, detail="no lyrics")
        raise HTTPException(status_code=500, detail="could not save lyrics")
    return JSONResponse(entry, headers={"Cache-Control": "no-cache"})


class UserSyncedBody(BaseModel):
    """The user's own timing of the lyrics, from the sync editor: LRC whose
    lines are the lyrics' own, one to one."""

    synced: str = Field(min_length=1, max_length=LYRICS_TIMED_MAX_CHARS)


@router.put("/{job_id}/lyrics/user-synced")
async def put_user_synced(job_id: str, request: Request) -> dict:
    """Keep the user's own timing of the track's lyrics, shown before any
    other (see app/pipeline/lyrics_retime.py). 422 when it is not LRC, its
    stamps go back in time, or its lines are not exactly the lyrics' own:
    it can time them, never change them."""
    job, job_dir = _lyrics_job(job_id)
    body = await _lyrics_body(request, UserSyncedBody, max_bytes=_TIMED_BODY_MAX_BYTES)
    try:
        entry = await asyncio.to_thread(set_user_synced, job, job_dir, body.synced)
    except NotTheseLyrics as exc:
        raise HTTPException(status_code=422, detail="not a timing of these lyrics") from exc
    if entry is None:
        if not lyrics_path(job_dir).is_file():
            raise HTTPException(status_code=404, detail="no lyrics")
        raise HTTPException(status_code=500, detail="could not save lyrics")
    return {"user_synced": entry["user_synced"]}


@router.delete("/{job_id}/lyrics/user-synced")
async def delete_user_synced(job_id: str) -> dict:
    """Drop the user's own timing of the track's lyrics. Idempotent."""
    job, job_dir = _lyrics_job(job_id)
    if not lyrics_path(job_dir).is_file():
        raise HTTPException(status_code=404, detail="no lyrics")
    entry = await asyncio.to_thread(set_user_synced, job, job_dir, None)
    if entry is None:
        raise HTTPException(status_code=500, detail="could not save lyrics")
    return {"user_synced": None}


# Upper bound on an edited grid. A 20-minute track at 300 BPM is ~6000 beats;
# 20000 leaves generous headroom while refusing a payload crafted to exhaust
# memory or disk.
_MAX_EDITED_BEATS = 20000
_MAX_BARS = 2000


class BarMark(BaseModel):
    """A downbeat and the bar length that runs from it until the next mark."""

    beat: int = Field(ge=0, lt=_MAX_EDITED_BEATS)
    beats_per_bar: int = Field(ge=1, le=32)


class BeatsBody(BaseModel):
    beats: list[float] = Field(max_length=_MAX_EDITED_BEATS)
    bars: list[BarMark] = Field(default_factory=list, max_length=_MAX_BARS)

    @field_validator("beats")
    @classmethod
    def _check_beats(cls, v: list[float]) -> list[float]:
        # The client scheduler binary-searches this array and assumes it is
        # sorted and strictly increasing; enforce that at the boundary rather
        # than trusting the editor to have maintained it.
        out: list[float] = []
        for t in v:
            if not math.isfinite(t) or not (0 <= t < 86400):
                raise ValueError("beat time out of range")
            r = round(float(t), 6)
            if out and r <= out[-1]:
                raise ValueError("beat times must be strictly increasing")
            out.append(r)
        return out


def _beats_paths(job_id: str) -> tuple[Path, Path]:
    """(computed, user-edited) grid paths, both verified inside JOBS_DIR."""
    stems = (JOBS_DIR / job_id / "stems").resolve()
    if not stems.is_relative_to(JOBS_DIR.resolve()):
        raise HTTPException(status_code=404, detail="job not found")
    return stems / "beats.json", stems / "beats.user.json"


# Keys of error.txt that may be handed to the client. `title` and `source` are
# deliberately absent: this feeds a "report it on GitHub" flow whose issues are
# public, and the user adds what they were working on if they want to. The
# server is the right place to enforce that -- not the client that builds the
# report body.
_FAILURE_PUBLIC_KEYS = frozenset(
    ("time", "stage", "device", "model", "cause", "timings", "exception")
)


@router.get("/{job_id}/failure")
def get_failure(job_id: str) -> dict:
    """Return the quarantined failure evidence for a job that errored.

    _quarantine_failed_job writes jobs/failed/<id>/error.txt on every pipeline
    failure (#277) and until now nothing ever read it back: the UI had only the
    one-line `error_detail`, so a bug report could not carry the stderr tail or
    the full traceback that say *why* demucs died. Read-only, and never serves
    the whole file -- only the technical keys above, plus the tail and
    traceback (both already home-directory-redacted by the writer).
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")

    path = _failed_dir(job_id) / "error.txt"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="no failure evidence for this job")

    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        logger.exception("unreadable failure evidence for %s", job_id)
        raise HTTPException(status_code=404, detail="no failure evidence for this job") from exc

    fields: dict[str, str] = {}
    tail: list[str] = []
    tb: list[str] = []
    section = "fields"
    for line in text.splitlines():
        stripped = line.strip()
        if stripped == "--- stderr tail ---":
            section = "tail"
            continue
        if stripped == "--- traceback ---":
            # The writer separates sections with a blank line for readability
            # in the raw file; drop it here rather than let it show up as a
            # trailing empty entry in `tail`.
            if tail and tail[-1] == "":
                tail.pop()
            section = "traceback"
            continue
        if section == "tail":
            tail.append(line)
            continue
        if section == "traceback":
            tb.append(line)
            continue
        key, sep, value = line.partition(":")
        if sep and key in _FAILURE_PUBLIC_KEYS:
            fields[key] = value.strip()

    return {"job_id": job_id, **fields, "tail": tail, "traceback": tb}


@router.get("/{job_id}/beats")
def get_beats(job_id: str) -> Response:
    """Return the song's beat grid: the user's when there is one, the detected
    one otherwise (app/core/beat_grid.read_grid), with `edited` saying which.

    The user's grid keeps the detected onsets, which the editor snaps to and
    which editing never changes. On a song where detection found no grid, a
    grid the user made is served on its own, with no onsets: that is how such
    a song gets a click (#1095). 404 when the song has neither.

    Deliberately separate from the immutable `stems/beats.json`: that file is
    a computed artifact and is cached forever, while this response changes
    whenever the user edits and must never be cached.
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not ready")

    computed_path, _user_path = _beats_paths(job_id)
    grid, edited = read_beat_grid(computed_path.parent)
    if grid is None:
        raise HTTPException(status_code=404, detail="beat grid not found")
    grid["edited"] = edited
    grid.setdefault("bars", [])
    grid.setdefault("onsets", [])
    return JSONResponse(grid, headers={"Cache-Control": "no-store"})


def _reject_non_finite(_token: str) -> float:
    """`json.loads` parse_constant hook.

    Python's JSON parser accepts the non-standard `NaN`, `Infinity` and
    `-Infinity` literals. Letting them reach Pydantic produces a validation
    error whose `input` field holds the non-finite float, and FastAPI then
    cannot serialise its own 422 -- the request fails with a 500 and a
    traceback instead of a clean rejection. Refusing them at parse time keeps
    the error a plain string.
    """
    raise ValueError("non-finite numbers are not accepted")


async def _parse_beats_body(request: Request) -> BeatsBody:
    """Parse and validate a beats payload, rejecting non-finite floats first."""
    try:
        raw = await request.body()
        data = json.loads(raw, parse_constant=_reject_non_finite)
    except (ValueError, UnicodeDecodeError) as exc:
        raise HTTPException(status_code=422, detail="invalid JSON body") from exc
    if not isinstance(data, dict):
        raise HTTPException(status_code=422, detail="expected a JSON object")
    try:
        return BeatsBody(**data)
    except Exception as exc:
        # Message only -- never echo the submitted values back.
        raise HTTPException(status_code=422, detail="invalid beat grid") from exc


@router.patch("/{job_id}/beats")
async def update_beats(job_id: str, request: Request) -> dict:
    """Persist the user's beat grid.

    Written to a separate file from the detected grid so re-running analysis
    can never silently discard a user's corrections. A song where detection
    found no grid takes one too: the user made it from nothing, at a tempo
    they typed in the grid editor (#1095).
    """
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    body = await _parse_beats_body(request)
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not ready")

    _computed_path, user_path = _beats_paths(job_id)
    if not user_path.parent.is_dir():
        raise HTTPException(status_code=404, detail="job not found")

    payload = {
        "version": 1,
        "beats": body.beats,
        "bars": [b.model_dump() for b in body.bars],
    }
    try:
        await asyncio.to_thread(_write_json_atomic, user_path, payload)
    except OSError as exc:
        logger.exception("failed to write beat edits for %s", job_id)
        raise HTTPException(status_code=500, detail="failed to save beat grid") from exc

    return {"job_id": job_id, "beats": len(payload["beats"]), "edited": True}


@router.delete("/{job_id}/beats")
def reset_beats(job_id: str) -> dict:
    """Discard the user's grid: the detected one is used again, or none on a
    song where detection found none. Idempotent."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None or job.status != "done":
        raise HTTPException(status_code=404, detail="job not ready")

    _, user_path = _beats_paths(job_id)
    try:
        user_path.unlink(missing_ok=True)
    except OSError as exc:
        logger.exception("failed to reset beat edits for %s", job_id)
        raise HTTPException(status_code=500, detail="failed to reset beat grid") from exc
    return {"job_id": job_id, "edited": False}


@router.delete("/{job_id}")
def delete_job(job_id: str, response: Response) -> dict[str, str]:
    """Delete a completed or failed job and remove its stem files from disk.

    A job emptied from the Trash while the stop its trash sent is still
    settling answers 202: the page has already let it go, so a refusal left
    its folder and record on disk with nothing showing them (#748). The id is
    marked deleted first, and the runner removes the job once it settles
    (jobqueue.finish_deferred_delete)."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    if job.status not in FINISHED_STATUSES:
        if job.trashed_at is None:
            raise HTTPException(status_code=409, detail="job is still running")
        registry_mark_deleted(job_id)
        registry_persist(JOBS_DIR)
        # Read after the mark: settled meanwhile, it is deleted below instead.
        if job.status not in FINISHED_STATUSES:
            response.status_code = 202
            return {"job_id": job_id, "status": "deleting"}
    if job.post_hoc_running():
        raise JobBusy()
    # A quantized copy being made reads this song's stems to the end.
    _refuse_while_copied(job_id)
    # A timing of its lyrics in flight stops rather than write into a
    # directory being removed (it also checks the job is still registered).
    if cancel_run(job_id):
        proc = registry_get_proc(job_id, "retime")
        if proc is not None and proc.poll() is None:
            proc.terminate()
        # The worker may still have the vocals open while it stops.
        if not wait_run_ended(job_id, RETIME_DELETE_WAIT_SEC):
            logger.warning("[%s] lyrics timing still stopping; removing files anyway", job_id)
    forget_run(job_id)
    # A video render of one of its takes writes into the folder about to go.
    cancel_job_renders(job_id)
    # A fingerprint of its audio may still have a file open (Windows).
    release_source(job_id)
    removed = _rmtree_job(job_id)
    # Recorded whether or not the files went away. The user asked for this job
    # to be gone; without the record, a directory that outlived the delete is
    # re-adopted by restore() on the next start and the track reappears.
    registry_mark_deleted(job_id)
    registry_remove(job_id)
    # Its cached backing and rest sums, and the locks it and its takes made:
    # after the registry, so no new request for it gets that far.
    forget_backing(job_id)
    forget_job_locks(job_id)
    registry_persist(JOBS_DIR)
    if not removed:
        raise HTTPException(
            status_code=500,
            detail="Removed from the library, but its files could not be deleted.",
        )
    return {"job_id": job_id, "status": "deleted"}
