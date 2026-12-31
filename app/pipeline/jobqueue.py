"""Serial import queue.

Jobs used to be started with a bare `asyncio.create_task(run_pipeline(...))` and
then all blocked on `_pipeline_lock` inside the pipeline. That worked, but the
"queue" was invisible: waiting jobs were coroutines parked on a semaphore, with
no list to show the user, no stable position, and no way to cancel one before it
started. This module makes the queue explicit.

Exactly one job runs at a time, and that is a correctness requirement rather
than a tuning choice: `separate.py` keeps a single module-global demucs worker
process and `registry.set_proc` maps a job id onto it, so two concurrent jobs
would interleave requests on one stdin, misattribute progress parsed from one
stderr, and a cancel on either would terminate the worker out from under the
other. The single consumer here is what guarantees that; `_pipeline_lock` stays
in runner.py as a second line of defence for anything calling the pipeline
directly (the tests do).
"""

from __future__ import annotations

import asyncio
import logging
import shutil
import threading
from collections import deque
from pathlib import Path

from app.core.config import JOBS_DIR
from app.core.models import FINISHED_STATUSES, Job, _set, settle_cancelled
from app.core.registry import deleted_ids as registry_deleted_ids
from app.core.registry import get as registry_get
from app.core.registry import persist as registry_persist
from app.core.registry import remove as registry_remove
from app.pipeline.collect import remove_job_dir
from app.pipeline.identify import release_source

logger = logging.getLogger("stemdeck.queue")

# Waiting job ids, oldest first. Guarded by _lock because sync (threadpool)
# endpoints read and mutate it -- matching registry.py's threading.Lock model.
_queue: deque[str] = deque()
_running_id: str | None = None
_lock = threading.Lock()

_wake: asyncio.Event | None = None
_loop: asyncio.AbstractEventLoop | None = None
_worker_task: asyncio.Task | None = None
_stopping = False
# Set at startup when jobs are restored from a previous session, so opening the
# app never puts the machine to work on its own. Only picking up NEW work is
# paused; a job already running is unaffected.
_paused = False


def _notify() -> None:
    """Wake the worker. Safe to call from a worker thread: sync FastAPI
    endpoints run in Starlette's threadpool, so touching the asyncio.Event
    directly from there would be a cross-thread mutation."""
    if _loop is None or _wake is None:
        return
    try:
        _loop.call_soon_threadsafe(_wake.set)
    except RuntimeError:
        # Loop already closed (shutdown races a late enqueue). Nothing to wake.
        pass


def enqueue(job_id: str, *, autostart: bool = True) -> None:
    """Add a job to the back of the queue.

    autostart=False is for jobs restored from a previous session: they are put
    back in the queue but must not start on their own. Everything else is a
    thing the user just asked for, so it also lifts a pause -- pressing Process
    and having nothing happen would be its own bug.
    """
    global _paused
    with _lock:
        if job_id not in _queue and job_id != _running_id:
            _queue.append(job_id)
            _renumber_locked()
        if autostart:
            _paused = False
    _notify()


def _renumber_locked() -> None:
    """Stamp each waiting job with its place in line, for persistence only.

    Written directly rather than through _set(): the position the UI shows is
    derived from the live deque, so bumping every job's version here would wake
    every SSE stream to report something they already know.

    Caller holds _lock.
    """
    for index, job_id in enumerate(_queue):
        job = registry_get(job_id)
        if job is not None:
            job.queue_position = index


def reorder(job_id: str, after_id: str | None) -> bool:
    """Move a waiting job to sit directly after `after_id`, or to the front when
    that is None.

    Expressed as "after this job" rather than "at index N" on purpose: the queue
    moves under the user as jobs finish, so an index captured when the drag
    started can easily mean somewhere else by the time it lands.

    Returns False if the job is not waiting -- it finished or started while the
    user was dragging it.
    """
    with _lock:
        if job_id not in _queue:
            return False
        _queue.remove(job_id)
        if after_id is None:
            _queue.appendleft(job_id)
        else:
            try:
                _queue.insert(_queue.index(after_id) + 1, job_id)
            except ValueError:
                # The anchor left the queue mid-drag. Falling back to the end is
                # the honest answer; the response carries the resulting order so
                # the client re-syncs rather than guessing.
                _queue.append(job_id)
        _renumber_locked()
    return True


def discard(job_id: str) -> bool:
    """Remove a job that has not started yet. Returns True if it was still
    waiting, which tells the caller it can finalise the job itself -- the
    worker will never touch it."""
    with _lock:
        if job_id in _queue:
            _queue.remove(job_id)
            return True
    return False


def snapshot() -> tuple[str | None, list[str]]:
    """(running_id, waiting_ids). One lock acquisition so the pair is coherent."""
    with _lock:
        return _running_id, list(_queue)


def running_id() -> str | None:
    with _lock:
        return _running_id


def depth() -> int:
    with _lock:
        return len(_queue)


def clear() -> None:
    """Drop every waiting job. Used by /api/reset, which has already refused to
    run if anything is in flight."""
    with _lock:
        _queue.clear()


def _pop_next() -> str | None:
    with _lock:
        return _queue.popleft() if _queue else None


def _set_running(job_id: str | None) -> None:
    global _running_id
    with _lock:
        _running_id = job_id


def _find_local_source(job_dir: Path) -> Path | None:
    """The uploaded file for a `local:` job. The extension varies, and a resumed
    job only knows its directory."""
    for candidate in sorted(job_dir.glob("source.*")):
        if candidate.is_file():
            return candidate
    return None


async def _dispatch(job: Job) -> None:
    """Run one job. The mode is derived from source_url rather than passed in,
    so a fresh submit and a post-restart resume go through the same path."""
    from app.pipeline.runner import run_local_pipeline, run_pipeline

    if job.derived_from is not None:
        # A copy of another song (Quantize to grid): nothing to download or
        # separate, its audio comes from the original's stems.
        from app.pipeline.quantize import run_quantize

        await run_quantize(job, JOBS_DIR)
        return
    source_url = job.source_url or ""
    if source_url.startswith("local:"):
        source = _find_local_source(JOBS_DIR / job.id)
        if source is None:
            logger.warning("[%s] local source missing; cannot run", job.id)
            _set(
                job,
                status="error",
                stage="Error: Source file missing",
                error="The uploaded file is no longer available. Re-import it to finish.",
            )
            await asyncio.to_thread(registry_persist, JOBS_DIR)
            return
        await run_local_pipeline(job, source, JOBS_DIR)
        return
    await run_pipeline(job, source_url, JOBS_DIR)


async def _finalise_dropped_job(job: Job) -> None:
    """Complete a cancellation the API could not finish itself.

    cancel_job can only finalise a job it still finds in the queue. Between
    _pop_next() and _set_running() a job is in neither the queue nor the
    running slot, so a cancel arriving there sets cancel_requested and returns.
    The worker owns the job by then and is the only thing that can close it
    out (#520)."""
    if not job.cancel_requested or job.status in FINISHED_STATUSES:
        return
    if settle_cancelled(job):
        await asyncio.to_thread(cleanup_job_dir, job.id)
    await asyncio.to_thread(registry_persist, JOBS_DIR)
    await finish_deferred_delete(job, JOBS_DIR)


async def finish_deferred_delete(job: Job, jobs_dir: Path) -> None:
    """Remove a job emptied from the Trash while its stop was settling, the
    delete DELETE answered 202 for (#748).

    Called after every final status write. DELETE marks the id deleted and
    then reads the status, so whichever of the two comes second sees the
    other: a job DELETE found still running is removed here, one it found
    settled it removes itself, and both doing it is harmless."""
    if job.id not in registry_deleted_ids():
        return
    # A fingerprint may still have the source open (Windows).
    release_source(job.id)
    if not await asyncio.to_thread(remove_job_dir, jobs_dir / job.id):
        logger.warning("[%s] deleted job's folder could not be removed", job.id)
    registry_remove(job.id)
    await asyncio.to_thread(registry_persist, jobs_dir)


async def _worker_loop() -> None:
    assert _wake is not None
    while not _stopping:
        if _paused:
            # Idle without draining. A job already in flight is not touched --
            # pausing only stops the queue picking up the next one.
            _wake.clear()
            await _wake.wait()
            continue

        job_id = _pop_next()
        if job_id is None:
            _wake.clear()
            await _wake.wait()
            continue

        job = registry_get(job_id)
        if job is None:
            continue
        if job.cancel_requested or job.status in FINISHED_STATUSES:
            # Cancelled or finished while it waited.
            #
            # Finalising here is not optional. Between _pop_next() above and
            # _set_running() below the job is in neither the queue nor the
            # running slot, so a cancel arriving in that window finds
            # discard() False and running_id() None and returns having only
            # set cancel_requested. This worker is the sole consumer and owns
            # the job by now, so if it just dropped it the job would sit at
            # "queued" forever: absent from the queue view, still counted by
            # pending_count against the capacity limit, its uploaded source
            # never freed, and -- because "queued" is persisted -- re-queued
            # on every restart (#520).
            await _finalise_dropped_job(job)
            continue

        # Claim it. No await between the pop and this status write, so a job is
        # never counted as both waiting and running -- which is what lets
        # register_if_capacity keep counting only "queued" as the queue depth.
        _set_running(job_id)
        _set(job, status="processing", stage="Starting...", progress=0.0)
        # The count registry.restore caps, on disk before the run: a job that
        # takes the process down never reaches a save of its own. Saved here,
        # not in a thread, so no await opens between the claim and the run.
        job.resume_attempts += 1
        try:
            registry_persist(JOBS_DIR)
            await _dispatch(job)
        except Exception:
            # A crash in one job must not take the queue down with it.
            logger.exception("[%s] queue worker: job raised", job_id)
        finally:
            _set_running(None)


def start_worker() -> asyncio.Task:
    """Start the single consumer. Called from the app lifespan, where there is a
    running loop -- registry.restore() runs at import time and must not touch
    asyncio."""
    global _wake, _loop, _worker_task, _stopping, _paused
    _stopping = False
    _paused = False
    _loop = asyncio.get_running_loop()
    _wake = asyncio.Event()
    _wake.set()  # do one pass immediately, in case resume already enqueued work
    _worker_task = asyncio.create_task(_worker_loop())
    return _worker_task


def pause() -> None:
    """Stop picking up new work until someone asks for it."""
    global _paused
    _paused = True


def resume() -> None:
    global _paused
    _paused = False
    _notify()


def is_paused() -> bool:
    return _paused


def request_stop() -> None:
    """Stop picking up new work, at shutdown. Deliberately does not cancel the
    in-flight job: it is blocked in asyncio.to_thread, which cannot be
    cancelled. The shutdown then kills the demucs worker under it, and the
    runner reads that as an interruption, not a failure (is_stopping).

    A clean stop is not the crash registry.restore's one resume is kept for,
    so the running job gets its resume back, on disk before the kill."""
    global _stopping
    _stopping = True
    running = running_id()
    job = registry_get(running) if running else None
    if job is not None:
        job.resume_attempts = 0
        registry_persist(JOBS_DIR)
    _notify()


def is_stopping() -> bool:
    return _stopping


def cleanup_job_dir(job_id: str) -> None:
    """Remove a cancelled-before-start job's directory. A queued local upload
    holds its source file (up to 400 MB) for the whole wait."""
    shutil.rmtree(JOBS_DIR / job_id, ignore_errors=True)
