from __future__ import annotations

import asyncio
import functools
import hmac
import io
import json
import logging
import math
import mimetypes
import os
import re
import shutil
import signal
import socket
import sys
import time
import zipfile
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as package_version
from pathlib import Path

from fastapi import BackgroundTasks, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app.api.router import router
from app.core import config as app_config
from app.core import csrf, memory, models_location, stem_models, tls_listener
from app.core.compression import COMPRESS_LEVEL, MINIMUM_SIZE, TextGZipMiddleware
from app.core.config import (
    ACOUSTID_CHECK_KEY,
    ALLOWED_HOSTS,
    BIND_HOST,
    DEMUCS_MODEL,
    DISCOGS_CHECK_TOKEN,
    FFMPEG_BIN,
    HTTPS_PORT,
    IDLE_UNLOAD_MINUTES_MAX,
    JOBS_DIR,
    LOGS_DIR,
    SSL_CERTFILE,
    SSL_KEYFILE,
    STATIC_DIR,
    available_torch_devices,
    configure_portable_environment,
    ensure_runtime_dirs,
    ffmpeg_executable,
    torch_gpu_backend,
    torch_load_error,
)
from app.core.device_reason import cpu_reason, device_diagnostics, refresh_nvidia_gpu
from app.core.logging_setup import configure_logging
from app.core.models import CopyInProgress, JobBusy
from app.core.online_sources import (
    ONLINE_SOURCES_OFF_CODE,
    ONLINE_SOURCES_OFF_DETAIL,
    OnlineSourcesOff,
)
from app.core.process import process_exists as _process_exists
from app.core.redact import redact
from app.core.registry import all_jobs as registry_all_jobs
from app.core.registry import registry_path, take_pending_resume
from app.core.registry import reset_all as reset_registry
from app.core.registry import restore as restore_registry
from app.core.settings import (
    AUTO_DELETE_DAYS_MAX,
    AUTO_DELETE_DAYS_MIN,
    DEFORMER_LIMIT_KINDS,
    DURATION_MAX_SEC,
    DURATION_MIN_SEC,
    MIDI_SETTING_KEYS,
    UPLOAD_MAX_MB,
    UPLOAD_MIN_MB,
    acoustid_api_key_hint,
    acoustid_key_format_ok,
    check_deformer_limit,
    check_midi_setting,
    check_stem_model_choices,
    deformer_limit_range,
    deformer_policy,
    discogs_token_format_ok,
    discogs_token_hint,
    get_allow_network,
    get_auto_delete_days,
    get_auto_delete_jobs,
    get_auto_lyrics,
    get_auto_sections,
    get_cookies_file,
    get_deformer_cpu,
    get_deformer_dir,
    get_deformer_limit,
    get_deformer_terms,
    get_demucs_device,
    get_demucs_device_choice,
    get_export_sample_rate,
    get_idle_unload_minutes,
    get_jobs_dir,
    get_master_volume_db,
    get_max_duration_sec,
    get_max_upload_mb,
    get_models_dir,
    get_online_sources,
    get_playlist_max_items,
    get_port,
    get_separation_quality,
    get_speed_test_public,
    get_stem_format,
    get_stem_model_choices,
    get_stem_mp3_kbps,
    get_transcribe_lyrics,
    get_video_encoder,
    get_video_max_height,
    midi_settings,
    recommended_stem_models,
    resolve_stem_models,
    set_acoustid_api_key,
    set_allow_network,
    set_auto_delete_days,
    set_auto_delete_jobs,
    set_auto_lyrics,
    set_auto_sections,
    set_cookies_file,
    set_deformer_cpu,
    set_deformer_limit,
    set_demucs_device,
    set_discogs_token,
    set_export_sample_rate,
    set_idle_unload_minutes,
    set_jobs_dir,
    set_master_volume_db,
    set_max_duration_sec,
    set_max_upload_mb,
    set_midi_setting,
    set_online_sources,
    set_playlist_max_items,
    set_port,
    set_separation_quality,
    set_stem_model_choices,
    set_stem_storage,
    set_transcribe_lyrics,
    set_video_encoder,
    set_video_max_height,
    stem_model_vram_mb,
    stem_models_reason,
)
from app.core.stems_location import (
    MoveResult,
    StemsLocationError,
    abandon_relocation,
    begin_relocation,
    cancel_move,
    cleanup_running,
    directory_size,
    hold_songs_moved,
    is_relocating,
    move_library,
    move_store,
    pending_target,
    points_at_library,
    record_pending,
    resume_pending_move,
    run_cleanup,
    set_pending_target,
    songs_move_finished,
    songs_moved_to,
    take_store_back,
    validate_target,
)
from app.core.stems_location import progress as stems_move_progress
from app.pipeline.audio_encoders import (
    MIN_FFMPEG_VERSION,
    export_formats,
    ffmpeg_too_old,
    transpose_export,
)
from app.pipeline.collect import sweep_crash_leftovers, sweep_failed_jobs, sweep_old_jobs
from app.pipeline.sections import sweep_orphaned_workspaces as sweep_orphaned_section_workspaces
from app.pipeline.stem_storage import opus_encoder_available
from app.pipeline.vocal_split_status import capability as vocal_split_capability

# Set the stemdeck logger level (Python's default root level of WARNING would
# silently drop every logger.info(...) call) and attach the rotating file log
# at LOGS_DIR/stemdeck.log. The analyze diagnostics ("chroma:", "key
# candidates:") are DEBUG-level -- set STEMDECK_DEBUG=1 (or
# STEMDECK_LOG_LEVEL=DEBUG) to see them.
configure_logging()
logging.getLogger("stemdeck").info(
    "demucs config: model=%s device=%s gpu=%s",
    DEMUCS_MODEL,
    get_demucs_device(),
    torch_gpu_backend(available_torch_devices()),
)

configure_portable_environment()

# Pre-import librosa so the first job submission doesn't pay the 1-2 s
# cost of numpy/scipy/numba lazy initialization. Adds ~1 s to server
# boot in exchange for snappier first-job UX. Best-effort: if librosa
# isn't installed, analyze() degrades gracefully on its own.
try:
    import librosa  # noqa: F401  -- intentional warm-up import
except ImportError:
    # librosa is optional; analyze() degrades gracefully without it.
    pass

_log = logging.getLogger("stemdeck")


def app_version() -> str:
    # Version is git-tag-derived via hatch-vcs (#169).
    #
    # A packaged desktop install carries its version in the app layer
    # (static/version.json, written by the make-portable scripts), and that is
    # checked FIRST. The in-app updater (#421) replaces backend/ but
    # deliberately never replaces python/, where the installed dist metadata
    # lives -- so after a self-update that metadata is a version behind, and
    # trusting it would make the app keep offering an update it already applied.
    # The file is gitignored, so Docker images and source checkouts do not have
    # it and correctly fall through to the metadata below.
    try:
        # utf-8-sig: some writers emit a BOM, which json.loads rejects.
        raw = (STATIC_DIR / "version.json").read_text(encoding="utf-8-sig")
        packaged = json.loads(raw).get("version")
        if isinstance(packaged, str) and packaged.strip():
            return packaged.strip()
    except (OSError, ValueError, AttributeError):
        # Absent or unreadable (OSError), not valid JSON or not decodable
        # (ValueError), or valid JSON that is not an object so has no .get
        # (AttributeError). All of those simply mean "no app-layer marker
        # here", so fall through to the metadata below. Narrow rather than a
        # bare except so a genuine bug in this function still surfaces instead
        # of silently degrading the reported version (bandit B110).
        pass
    # Installed package metadata (set at install/build from the tag); then the
    # generated app/_version.py for non-installed runs, then a dev placeholder.
    try:
        return package_version("stemdeck")
    except PackageNotFoundError:
        # Not installed as a package: fall through to the generated version file.
        pass
    try:
        from app._version import __version__

        return str(__version__)
    except Exception:
        return "0.0.0-dev"


async def _sweep_loop() -> None:
    # Finished jobs are only deleted when the user has asked for it. The
    # failed-job quarantine (jobs/failed/) expires either way -- failure
    # evidence is diagnostics, not library content, on every deployment.
    while True:
        try:
            # Read every pass rather than once at startup. This is a live
            # setting, so turning deletion on or off has to take effect without
            # a restart, the same as every other setting in the panel. Never
            # while a stems move is on or its cleanup runs (#1167 review): the
            # library is split between two folders then, or being removed.
            if is_relocating() or cleanup_running() is not None:
                await asyncio.sleep(3600)
                continue
            if get_auto_delete_jobs():
                ttl = get_auto_delete_days() * 86400
                await asyncio.to_thread(sweep_old_jobs, JOBS_DIR, ttl)
            await asyncio.to_thread(sweep_failed_jobs, JOBS_DIR)
        except Exception:
            _log.warning("sweep failed", exc_info=True)
        await asyncio.sleep(3600)


async def _desktop_parent_watchdog(parent_pid: int) -> None:
    while True:
        if not _process_exists(parent_pid):
            _log.info("desktop parent process exited; stopping backend")
            # Raise SIGTERM in-process so uvicorn's handler runs its shutdown
            # sequence. os.kill(pid, SIGTERM) would be wrong here: on Windows
            # it is TerminateProcess -- a hard kill that bypasses cleanup
            # (#282). raise_signal triggers the Python-level handler on both
            # platforms.
            signal.raise_signal(signal.SIGTERM)
            return
        await asyncio.sleep(1)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    _background_tasks = set()
    t = asyncio.create_task(_sweep_loop())
    _background_tasks.add(t)
    t.add_done_callback(_background_tasks.discard)
    # The originals a cut-off stems move left in the old folder, each removed
    # only while its copy is whole (resume_pending_move, #1167 review).
    if _PENDING_CLEANUP is not None:
        source, target = _PENDING_CLEANUP
        ct = asyncio.create_task(asyncio.to_thread(run_cleanup, source, target))
        _background_tasks.add(ct)
        ct.add_done_callback(_background_tasks.discard)
    # The single queue consumer. Started here rather than at import time because
    # restore_registry() runs at module scope, where there is no running loop.
    from app.pipeline import jobqueue

    qt = jobqueue.start_worker()
    _background_tasks.add(qt)
    qt.add_done_callback(_background_tasks.discard)
    # Unloads the separation worker and the beat model once they have been
    # idle for the Settings' minutes (#975). Cancelled first at shutdown.
    from app.pipeline import idle_unload

    idle_task = asyncio.create_task(idle_unload.run())
    _background_tasks.add(idle_task)
    idle_task.add_done_callback(_background_tasks.discard)
    # Jobs that were queued or in flight when the process last died. restore()
    # already put them back to "queued"; this puts them back in the queue.
    #
    # Deliberately paused: opening the app must not start separating on its own.
    # A restored queue can be dozens of tracks and hours of GPU, and the user
    # may well have opened StemDeck to do something else entirely. They press
    # Start (or simply import something new, which lifts the pause).
    # Nothing is analyzing yet, so any section workspace still on disk belongs
    # to a process that died mid-stage and is safe to remove (#483).
    try:
        await asyncio.to_thread(sweep_orphaned_section_workspaces, JOBS_DIR)
    except Exception:
        _log.exception("could not sweep orphaned section workspaces")
    # A take render the last process was killed in the middle of left its
    # temp file beside the take (take_render.run_video_render): nothing is
    # rendering yet, so any such file is an orphan.
    try:
        from app.pipeline.take_render import sweep_render_temps

        await asyncio.to_thread(sweep_render_temps, JOBS_DIR)
    except Exception:
        _log.exception("could not sweep stale render files")
    # A quantized copy the last process was killed in the middle of making is a
    # <id>.partial folder: it was never a song, and nothing is rendering yet.
    try:
        from app.pipeline.quantize import sweep_partials

        await asyncio.to_thread(sweep_partials, JOBS_DIR)
    except Exception:
        _log.exception("could not sweep stale quantize folders")
    # The same for a stem fill, a vocal split decode, a stem write, an export
    # render and a stems zip.
    try:
        from app.api.stems import _CLICK_CACHE_DIR, _MIXDOWN_CACHE_DIR

        await asyncio.to_thread(
            sweep_crash_leftovers, JOBS_DIR, (_MIXDOWN_CACHE_DIR, _CLICK_CACHE_DIR)
        )
    except Exception:
        _log.exception("could not sweep crash leftovers")
    # A speed test's disk file a killed process left in the jobs folder.
    try:
        from app.core.speed_test import sweep_stale_temp_files

        await asyncio.to_thread(sweep_stale_temp_files, JOBS_DIR)
    except Exception:
        _log.exception("could not sweep stale speed test files")
    # The models a person added (Settings, My models): end what a stop left
    # half done, and the partial files it left. Never raises.
    from app.core.user_models import reconcile as reconcile_user_models

    await asyncio.to_thread(reconcile_user_models)

    # An FFmpeg older than 5.1 cannot run any export (app/pipeline/audio_encoders.py).
    # The server still starts, so imports and playback work and the page can
    # say the same thing (/api/health ffmpeg_too_old).
    too_old = await asyncio.to_thread(ffmpeg_too_old)
    if too_old:
        minimum = ".".join(map(str, MIN_FFMPEG_VERSION))
        _log.error(
            "FFmpeg %s at %s is too old: StemDeck needs FFmpeg %s or newer, and every "
            "export and master will fail with this one. Install FFmpeg %s or newer, or "
            "set STEMDECK_FFMPEG to one, then restart StemDeck.",
            too_old,
            shutil.which(ffmpeg_executable()) or ffmpeg_executable(),
            minimum,
            minimum,
        )

    # The first nvidia-smi answer, asked now so opening Settings does not wait
    # for it (app/core/device_reason.py, #247). Not awaited: the shell is
    # polling /api/health to learn that this server is up.
    gt = asyncio.create_task(asyncio.to_thread(refresh_nvidia_gpu))
    _background_tasks.add(gt)
    gt.add_done_callback(_background_tasks.discard)

    resumed = take_pending_resume()
    if resumed:
        jobqueue.pause()
        for job_id in resumed:
            jobqueue.enqueue(job_id, autostart=False)
        _log.info(
            "restored %d interrupted job(s) from the previous session; queue is paused",
            len(resumed),
        )
    if os.environ.get("STEMDECK_DESKTOP") == "1":
        parent_pid = os.environ.get("STEMDECK_PARENT_PID")
        if parent_pid:
            try:
                parent_pid_int = int(parent_pid)
            except ValueError:
                _log.warning("invalid STEMDECK_PARENT_PID=%r", parent_pid)
            else:
                if parent_pid_int > 0 and parent_pid_int != os.getpid():
                    wt = asyncio.create_task(_desktop_parent_watchdog(parent_pid_int))
                    _background_tasks.add(wt)
                    wt.add_done_callback(_background_tasks.discard)
    # The LAN half of the desktop's two listeners. Only the shell sets these,
    # and only once it has a certificate for this machine; server mode has a
    # single listener whose scheme is not ours to decide. See app/core/tls_listener.
    if HTTPS_PORT and SSL_CERTFILE and SSL_KEYFILE:
        await tls_listener.start(app, port=HTTPS_PORT, certfile=SSL_CERTFILE, keyfile=SSL_KEYFILE)
    yield
    await tls_listener.stop()
    # Stop taking new work. Deliberately not cancelling the in-flight job: it is
    # blocked in asyncio.to_thread, which cannot be cancelled. First, though:
    # the worker kill below ends a separation, and this is what makes the
    # runner keep that job to resume rather than fail it.
    jobqueue.request_stop()
    # No idle unload from here on: the kill below is the last word.
    idle_task.cancel()
    # Running take renders (ffmpeg processes) stop with the server.
    from app.api.takes import cancel_all_renders

    cancel_all_renders()
    # A running speed test's subprocess stops with the server too.
    from app.api.speed_test import cancel_running as cancel_speed_test

    cancel_speed_test()
    # So does a download or check of a model a person added.
    from app.api.my_models import cancel_all as cancel_my_models

    cancel_my_models()
    # And a supported model's download (Settings > Models); what it left goes.
    from app.api.config import cancel_all as cancel_model_download

    cancel_model_download()
    # A MIDI run's worker stops too; the run is recorded as interrupted.
    from app.api.midi import cancel_all as cancel_midi

    cancel_midi()
    # Tear down the persistent demucs worker (#309) so a clean shutdown never
    # leaves it as an orphaned process -- it has no parent-death watchdog of
    # its own, unlike the desktop backend itself. Waits for an idle unload
    # that was already stopping it.
    from app.pipeline.separate import shutdown_worker

    await asyncio.to_thread(shutdown_worker)


# Phones hitting the self-hosted server URL get the mobile UI; everything
# else (desktop browsers, and the Tauri webviews, which all report desktop
# user-agents) gets the DAW. Tablets are intentionally treated as desktop —
# the DAW layout is usable there. "Mobi" is the cross-browser marker for a
# phone form factor (Chrome/Firefox/Safari all include it); the rest cover
# vendors that don't.
_MOBILE_UA_RE = re.compile(
    r"Mobi|Android|iPhone|iPod|IEMobile|BlackBerry|Opera Mini", re.IGNORECASE
)


def _is_mobile_ua(user_agent: str) -> bool:
    return bool(user_agent) and _MOBILE_UA_RE.search(user_agent) is not None


app = FastAPI(
    title="StemDeck",
    description="Paste a YouTube URL or upload an audio file, get audio stems split into a DAW-style player.",
    version=app_version(),
    lifespan=lifespan,
)


@app.get("/", include_in_schema=False)
def index(request: Request) -> FileResponse:
    """Serve the mobile shell to phones, the DAW to everyone else. `?ui=mobile`
    / `?ui=desktop` forces either one (handy for testing from a desktop). This
    route is registered before the StaticFiles mount at "/", so it wins for the
    bare path while the mount still serves every other asset."""
    ui = request.query_params.get("ui")
    if ui == "mobile":
        mobile = True
    elif ui == "desktop":
        mobile = False
    else:
        mobile = _is_mobile_ua(request.headers.get("user-agent", ""))
    page = "mobile/index.html" if mobile else "index.html"
    return FileResponse(STATIC_DIR / page)


@app.get("/health", include_in_schema=False)
def health_root() -> dict[str, object]:
    return health()


@app.get("/api/health", tags=["health"])
def health() -> dict[str, object]:
    return {
        "name": "StemDeck",
        "status": "ok",
        "version": app_version(),
        "ffmpeg_configured": FFMPEG_BIN.is_file(),
        # {"wav", "mp3", "flac", "ogg", "opus": whether this ffmpeg can encode
        # it}, or null when that is unknown. OGG is false on an ffmpeg without
        # libvorbis, Opus on one without libopus, which the export menu then
        # shows as unavailable (#824, #1178).
        # Probed once per ffmpeg binary, so this stays a cheap poll.
        "export_formats": export_formats(),
        # Whether this ffmpeg has the rubberband filter a transposed export
        # needs, or null when there is no ffmpeg to ask. False on the macOS
        # download and Homebrew's plain ffmpeg, and the export menu then says
        # so before a transposed mix is exported, rather than the export
        # failing with a 422 at the end (#858). Probed once per binary.
        "transpose_export": transpose_export(),
        # The version of this ffmpeg when it is older than 5.1, which cannot
        # run any export, else null. The page then says so. Read from the
        # version line cached per binary, like transpose_export.
        "ffmpeg_too_old": ffmpeg_too_old(),
        # {"available": bool, "reason": code or None}: whether Lead + Backing
        # can be made on this install. False only after setup or a real split
        # found a dependency missing on these exact packages, which the
        # Vocals choice then shows as unavailable before anyone picks it
        # (#832). Read from a small file, so this stays a cheap poll.
        "vocal_split": vocal_split_capability(),
        "demucs_model": DEMUCS_MODEL,
        "demucs_device": get_demucs_device(),
        # Who is answering. The desktop shell spawns this backend and then polls
        # this endpoint to know it came up -- but a 200 alone only proves
        # *something* is listening on that port, not that it is the backend the
        # shell just started. When a second StemDeck was launched, the new
        # window adopted the already-running instance's backend, and with it
        # that instance's data directory and library (#424).
        #
        # The token is the answer to that, and the PID is now only diagnostic
        # (it is what the shell names in its port-conflict message). #424 used
        # the PID for identity, which assumed the process that binds the port is
        # the one the shell spawned. On the Windows portable build it is not:
        # python/Scripts/python.exe is a venv launcher and Windows has no exec,
        # so it starts python/base/python.exe as a child and *that* is the
        # process here. The comparison could never succeed and every Windows
        # portable launch timed out (#457). The environment survives any number
        # of re-execs, so identity travels there instead.
        "pid": os.getpid(),
        "instance": os.environ.get("STEMDECK_INSTANCE_TOKEN", ""),
    }


def _is_lan_ipv4(ip: str) -> bool:
    """A reachable IPv4 LAN address to show another device: not IPv6 (link-local
    needs a zone index and won't work in a browser), not loopback, not the
    169.254.x auto-config range."""
    if ":" in ip:  # IPv6
        return False
    if _is_loopback(ip) or ip.startswith("169.254."):
        return False
    parts = ip.split(".")
    return len(parts) == 4 and all(p.isdigit() for p in parts)


def _stem_models_payload(device: str) -> dict[str, object]:
    """Settings, Separation: the saved choice per stem, what the next job on
    ``device`` runs, the recommendation and why, and the catalog the rows are
    drawn from.

    Never fails the payload: on any error the recommendation is htdemucs_6s
    for every stem, which every install that can separate at all has."""
    choices = {stem: "auto" for stem in stem_models.SELECTABLE_STEMS}
    try:
        choices = get_stem_model_choices()
        resolved = resolve_stem_models(device)
        lead_backing = vocal_split_capability()
        catalog = stem_models.catalog(
            lead_backing_available=lead_backing["available"],
            lead_backing_reason=lead_backing["reason"],
            # So the DeFormer entries say whether they fit this computer.
            device=device,
            vram_mb=stem_model_vram_mb(device),
            ram_mb=memory.total_ram_mb(),
            policy=deformer_policy(),
        )
        return {
            "stem_models": choices,
            # Both follow a saved speed test that still describes this
            # machine (app/core/speed_test.py), as the next job does.
            "stem_models_resolved": resolved,
            # Separation quality changes the Demucs passes only: False when
            # no stem of the next job's plan uses Demucs, and Settings then
            # disables the control. The saved value is kept.
            "separation_quality_applies": stem_models.plan_uses_demucs(resolved),
            "stem_models_recommended": recommended_stem_models(device),
            # "over-budget" when a fresh speed test moved the vocals off Kim.
            "stem_models_reason": stem_models_reason(device),
            # The hardware line in Settings; None off an NVIDIA GPU.
            "stem_models_vram_mb": stem_model_vram_mb(device),
            # What the person lets DeFormer use: the switch, the limits in GB
            # (None is automatic) and what each may be set to on this computer.
            "deformer_cpu": get_deformer_cpu(),
            "deformer_vram_limit_gb": get_deformer_limit("vram"),
            "deformer_ram_limit_gb": get_deformer_limit("ram"),
            "deformer_vram_limit_range": deformer_limit_range("vram"),
            "deformer_ram_limit_range": deformer_limit_range("ram"),
            "stem_model_catalog": catalog,
        }
    except Exception:  # noqa: BLE001 -- Settings must still open
        _log.warning("could not work out the separation models; showing htdemucs_6s", exc_info=True)
        base = {stem: "htdemucs_6s" for stem in stem_models.SELECTABLE_STEMS}
        return {
            "stem_models": choices,
            "stem_models_resolved": base,
            "separation_quality_applies": True,
            "stem_models_recommended": dict(base),
            "stem_models_reason": "unavailable",
            "stem_model_catalog": stem_models.catalog(
                lead_backing_available=False,
                available=lambda model_id: model_id == "htdemucs_6s",
                downloaded=lambda _model_id: False,
                # The store of the models a person added may be what failed.
                include_user=False,
            ),
        }


def _settings_payload() -> dict[str, object]:
    devices = available_torch_devices()
    why = cpu_reason()
    # The device the next job runs on, as the device row shows it, so the
    # model rows recommend for the same device.
    device = get_demucs_device()
    return {
        "allow_network": get_allow_network(),
        # Off unless the user asked for it. The days value is published even
        # when it is off, so the field the toggle reveals has something to show
        # rather than appearing empty on first click.
        "auto_delete_jobs": get_auto_delete_jobs(),
        "auto_delete_days": get_auto_delete_days(),
        # Automatic song-structure detection. Costs a CPU inference pass per
        # job and produces suggestions rather than ground truth, so the user
        # decides whether to pay for it.
        "auto_sections": get_auto_sections(),
        # Lyrics on import (LRCLIB and the transcript). Off until the user
        # turns Detect lyrics on; kept until changed.
        "auto_lyrics": get_auto_lyrics(),
        "auto_delete_days_min": AUTO_DELETE_DAYS_MIN,
        "auto_delete_days_max": AUTO_DELETE_DAYS_MAX,
        "max_duration_sec": get_max_duration_sec(),
        # The clamp bounds, so the UI does not need its own copy of them. It
        # had one, it was stale (20 min against a 60 min ceiling), and the
        # symptom was a user typing 60 and silently getting 20 back.
        "max_duration_min_sec": DURATION_MIN_SEC,
        "max_duration_max_sec": DURATION_MAX_SEC,
        # Largest file one upload may carry. The page reads it to refuse a
        # file before sending it, with the bounds for the Settings row.
        "max_upload_mb": get_max_upload_mb(),
        "max_upload_min_mb": UPLOAD_MIN_MB,
        "max_upload_max_mb": UPLOAD_MAX_MB,
        "playlist_max_items": get_playlist_max_items(),
        "video_max_height": get_video_max_height(),
        "export_sample_rate": get_export_sample_rate(),
        "separation_quality": get_separation_quality(),
        # Idle minutes before the separation worker and the beat model unload
        # (#975), 0 for never; the ceiling so the field can say it.
        "idle_unload_minutes": get_idle_unload_minutes(),
        "idle_unload_minutes_max": IDLE_UNLOAD_MINUTES_MAX,
        # The playback level of Practice, Advanced and Performance, in dB
        # (#1392). 0 is the level played before there was a control.
        "master_volume_db": get_master_volume_db(),
        # How new songs' stems are stored (#783, #1178). Read when a job
        # finishes; songs already in the library keep their own format.
        "stem_format": get_stem_format(),
        "stem_mp3_kbps": get_stem_mp3_kbps(),
        # False when this ffmpeg has no libopus: Opus songs are then stored as
        # MP3 at 128 kbps, and Settings says so under the choice.
        "stem_opus_available": opus_encoder_available(),
        # Whisper lyrics for a job no lookup found any for: "auto" (on a GPU
        # only) | "on" | "off".
        "transcribe_lyrics": get_transcribe_lyrics(),
        # MIDI from the stems (app/pipeline/midi.py): transcribe_<stem>
        # "auto" | "off" for each of the six stems, transcribe_detail
        # "balanced" | "detailed" | "clean", and transcribe_<stem>_engine,
        # the engine of each stem (app/core/midi_engines.py). GET
        # /api/transcribe/status says what can run here.
        **midi_settings(),
        # The take render's H.264 encoder: "auto" | "cpu" | an encoder name.
        # GET/POST /api/video-encoders list and test what this machine has.
        "video_encoder": get_video_encoder(),
        # Absent unless the user set one. Only the path is exposed, never the
        # file's contents -- those are the user's YouTube session.
        "cookies_file": get_cookies_file(),
        # Search and link import through yt-dlp (#1089). Off until the user
        # turns it on in Settings, Experimental, and off for a settings file
        # that has no such key.
        "online_sources": get_online_sources(),
        # DeFormer's weights, which the person brings (Settings, Separation):
        # whether they accepted the terms, and whether a folder is set. Never
        # the folder here; GET /api/models/deformer has it and each file's state.
        "deformer_terms": get_deformer_terms(),
        "deformer_dir_set": get_deformer_dir() is not None,
        # Never the key itself: whether one is set, and its last four
        # characters so the field can show which one.
        "acoustid_api_key_set": acoustid_api_key_hint() is not None,
        "acoustid_api_key_tail": acoustid_api_key_hint(),
        # The same for the Discogs token: whether one is set, and its last two
        # characters, never the token.
        "discogs_token_set": discogs_token_hint() is not None,
        "discogs_token_tail": discogs_token_hint(),
        "port": get_port(),
        # The user's choice ("auto" | "cuda" | "mps" | "cpu") drives the UI
        # select; the resolved value shows what jobs will actually run on;
        # available lets the UI gray out devices this machine can't use.
        "demucs_device": get_demucs_device_choice(),
        "demucs_device_resolved": device,
        "demucs_devices_available": devices,
        # What drives "cuda": "cuda" (NVIDIA) | "rocm" (AMD) | None. A ROCm
        # build serves an AMD GPU as "cuda", so the device alone cannot tell
        # the user which kind of GPU separation runs on (#825).
        "gpu_backend": torch_gpu_backend(devices),
        # Set when torch is installed but cannot load, which stops separation
        # on every device (#730). Read after the probe above refreshed it.
        "torch_error": torch_load_error(),
        # Why the NVIDIA GPU is not used, as one code (app/core/device_reason.py),
        # or None when it is in use or the machine has none (#247). The
        # diagnostics line is what Copy GPU details puts on the clipboard.
        "demucs_device_why": why,
        "device_diagnostics": device_diagnostics(why),
        # The model per stem (Settings, Separation; app/core/stem_models.py).
        **_stem_models_payload(device),
        # The last speed test (app/core/speed_test.py), "stale" when this
        # machine's hardware changed since; None when never run.
        "speed_test": _speed_test_payload(),
    }


def _speed_test_payload() -> dict | None:
    try:
        return get_speed_test_public()
    except Exception:  # noqa: BLE001 -- Settings must still open
        _log.warning("could not read the saved speed test", exc_info=True)
        return None


@app.get("/api/settings", tags=["settings"])
def get_settings(request: Request) -> dict[str, object]:
    # LAN addresses other devices can use — loopback excluded (only works on the
    # host). The port is whatever this request came in on.
    port = request.url.port or 8000
    # The address handed to another device is not necessarily the one this
    # request arrived on. The desktop app answers its own webview over plain
    # http on loopback while serving the LAN over TLS on a second port, so the
    # companion listener -- when it is actually up -- is what the QR code has
    # to point at. Reading its live port rather than the configured one means a
    # failed bind shows as no address instead of an address that cannot connect.
    tls_port = tls_listener.active_port()
    if tls_port is not None:
        scheme, port_out = "https", tls_port
    else:
        # Single-listener deployments: https only when we terminate TLS
        # ourselves. Advertising https:// for a plain server, or the reverse,
        # hands the user an address that will not connect -- and the scheme is
        # also what decides whether transpose works once they open it.
        scheme = "https" if SSL_CERTFILE and SSL_KEYFILE else "http"
        port_out = port
    addresses = sorted(f"{scheme}://{ip}:{port_out}" for ip in _local_ips() if _is_lan_ipv4(ip))
    # Show the port the server is actually running on rather than the stored
    # preference (which only takes effect on the next restart) -- so the field
    # reflects reality. Editing it still saves the preference via POST.
    #
    # The same for the network switch on desktop: allow_network is the saved
    # choice, network_listening is whether this process listens beyond
    # loopback, which only changes when the shell restarts it (#859). None
    # when the shell did not start this server.
    listening = None if BIND_HOST is None else not _is_loopback(BIND_HOST)
    return {
        **_settings_payload(),
        "port": port,
        "lan_addresses": addresses,
        "network_listening": listening,
    }


# The detail for a key AcoustID refuses, which the Settings field tells apart
# from a key of the wrong shape to say which key it wants.
ACOUSTID_KEY_REFUSED = "AcoustID does not accept this key"
# The same for a Discogs token Discogs answers 401.
DISCOGS_TOKEN_REFUSED = "Discogs does not accept this token"


def _whole_minutes(value: object) -> bool:
    """A JSON number with no fraction, 0 or more. Not a bool (a JSON true is
    an int in Python) and not a string, "5" included."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, float) and not (math.isfinite(value) and value.is_integer()):
        return False
    return value >= 0


def _master_db(value: object) -> bool:
    """A finite JSON number from -60 to +6. Not a bool, not a string."""
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
        and -60 <= value <= 6
    )


@app.post("/api/settings", tags=["settings"])
async def update_settings(request: Request) -> dict[str, object]:
    """Update runtime settings. Reachable from the host machine always; from a
    LAN device only while network access is currently on (the gate below), so a
    phone can't change settings once the owner turned access off."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    # Checks that need nothing but the value run before any setting is
    # written, so a request that carries one bad value changes nothing at all.
    if "online_sources" in body and not isinstance(body["online_sources"], bool):
        # Only a JSON true or false: bool("false") is True, and a string must
        # never be what turns online sources on (#1089).
        raise HTTPException(status_code=422, detail="online_sources must be true or false")
    stem_models_patch = None
    if "stem_models" in body:
        try:
            # A partial choice, checked whole: one bad stem or model and
            # nothing is written. Kept only after every other setting below.
            stem_models_patch = check_stem_model_choices(body["stem_models"])
        except ValueError as e:
            # Fixed messages that list the whitelist; they never echo the value.
            raise HTTPException(status_code=422, detail=str(e)) from None
    if "idle_unload_minutes" in body and not _whole_minutes(body["idle_unload_minutes"]):
        # Refused rather than clamped: true would be stored as 1 minute and -1
        # as 0, which turns the unload off, so a typo must not change it.
        raise HTTPException(
            status_code=422,
            detail="idle_unload_minutes must be a whole number of minutes, 0 or more",
        )
    if "master_volume_db" in body and not _master_db(body["master_volume_db"]):
        # Refused rather than clamped, like the minutes above: a typo must not
        # turn the sound to the floor or to full.
        raise HTTPException(
            status_code=422,
            detail="master_volume_db must be a number from -60 to 6",
        )
    if "deformer_cpu" in body and not isinstance(body["deformer_cpu"], bool):
        raise HTTPException(status_code=422, detail="deformer_cpu must be true or false")
    for kind in DEFORMER_LIMIT_KINDS:
        key = f"deformer_{kind}_limit_gb"
        if key in body:
            try:
                check_deformer_limit(kind, body[key])
            except ValueError as e:
                # Fixed messages that name the range; they never echo the value.
                raise HTTPException(status_code=422, detail=str(e)) from None
    for key in MIDI_SETTING_KEYS:
        if key in body:
            try:
                check_midi_setting(key, body[key])
            except ValueError as e:
                # The message lists the whitelist; it never echoes the value.
                raise HTTPException(status_code=422, detail=str(e)) from None
    if "allow_network" in body:
        set_allow_network(bool(body["allow_network"]))
    if "auto_delete_jobs" in body:
        set_auto_delete_jobs(bool(body["auto_delete_jobs"]))
    if "auto_sections" in body:
        set_auto_sections(bool(body["auto_sections"]))
    if "auto_lyrics" in body:
        set_auto_lyrics(bool(body["auto_lyrics"]))
    if "online_sources" in body:
        set_online_sources(body["online_sources"])
    for key, setter in (
        ("auto_delete_days", set_auto_delete_days),
        ("max_duration_sec", set_max_duration_sec),
        ("max_upload_mb", set_max_upload_mb),
        ("playlist_max_items", set_playlist_max_items),
        ("video_max_height", set_video_max_height),
        ("port", set_port),
        ("idle_unload_minutes", set_idle_unload_minutes),
    ):
        if key in body:
            try:
                setter(int(body[key]))
            except (TypeError, ValueError, OverflowError):
                # OverflowError: JSON Infinity or 1e400 parses to a float inf,
                # and int(inf) raises it, which used to answer 500.
                raise HTTPException(status_code=422, detail=f"{key} must be an integer") from None
    if "master_volume_db" in body:
        # Validated above; a decimal, so not in the whole-number loop.
        set_master_volume_db(body["master_volume_db"])
    if "export_sample_rate" in body:
        try:
            set_export_sample_rate(body["export_sample_rate"])
        except ValueError as e:
            # Allowlist violation / non-integer -- the message names the valid rates.
            raise HTTPException(status_code=422, detail=str(e)) from None
    if "cookies_file" in body:
        try:
            set_cookies_file(body["cookies_file"])
        except ValueError as e:
            # One fixed sentence for every refusal, so safe to show.
            raise HTTPException(status_code=422, detail=str(e)) from None
        except (TypeError, OSError):
            raise HTTPException(status_code=422, detail="invalid cookies file") from None
    if "acoustid_api_key" in body:
        value = body["acoustid_api_key"]
        if value is not None and not isinstance(value, str):
            raise HTTPException(status_code=422, detail="invalid AcoustID key") from None
        key = (value or "").strip()
        if key and ACOUSTID_CHECK_KEY and acoustid_key_format_ok(key):
            # Tried once before it is kept: a key AcoustID refuses would
            # otherwise fail every import without a word.
            from app.pipeline.identify import acoustid_key_works

            if await asyncio.to_thread(acoustid_key_works, key) is False:
                raise HTTPException(status_code=422, detail=ACOUSTID_KEY_REFUSED) from None
        try:
            set_acoustid_api_key(value)
        except ValueError:
            # A fixed message: the rejected value is the user's key, and
            # nothing here echoes it back or logs it.
            raise HTTPException(status_code=422, detail="invalid AcoustID key") from None
    if "discogs_token" in body:
        value = body["discogs_token"]
        if value is not None and not isinstance(value, str):
            raise HTTPException(status_code=422, detail="invalid Discogs token") from None
        token = (value or "").strip()
        if token and DISCOGS_CHECK_TOKEN and discogs_token_format_ok(token):
            # Tried once before it is kept, as the AcoustID key is. Bounded:
            # the Save button waits on it.
            from app.pipeline.discogs_auth import discogs_token_works

            if await asyncio.to_thread(discogs_token_works, token) is False:
                raise HTTPException(status_code=422, detail=DISCOGS_TOKEN_REFUSED) from None
        try:
            set_discogs_token(value)
        except ValueError:
            # A fixed message: the rejected value is the user's token.
            raise HTTPException(status_code=422, detail="invalid Discogs token") from None
    if "demucs_device" in body:
        try:
            set_demucs_device(str(body["demucs_device"]))
        except ValueError as e:
            # set_demucs_device's messages are safe, user-actionable strings
            # (invalid choice / device not available on this machine).
            raise HTTPException(status_code=422, detail=str(e)) from None
    if "separation_quality" in body:
        try:
            set_separation_quality(str(body["separation_quality"]))
        except ValueError as e:
            raise HTTPException(status_code=422, detail=str(e)) from None
    if "stem_format" in body or "stem_mp3_kbps" in body:
        try:
            # Both checked before either is kept: one bad value changes nothing.
            set_stem_storage(body.get("stem_format"), body.get("stem_mp3_kbps"))
        except ValueError as e:
            # The messages list the whitelist; they never echo the value.
            raise HTTPException(status_code=422, detail=str(e)) from None
    if "transcribe_lyrics" in body:
        try:
            set_transcribe_lyrics(str(body["transcribe_lyrics"]))
        except ValueError as e:
            raise HTTPException(status_code=422, detail=str(e)) from None
    for key in MIDI_SETTING_KEYS:
        if key in body:
            # Checked with the other value-only checks above, before anything
            # was written.
            set_midi_setting(key, body[key])
    if "video_encoder" in body:
        if not isinstance(body["video_encoder"], str):
            raise HTTPException(status_code=422, detail="video_encoder must be a string")
        try:
            set_video_encoder(body["video_encoder"])
        except ValueError as e:
            # The message lists the whitelist; it never echoes the value.
            raise HTTPException(status_code=422, detail=str(e)) from None
    if "deformer_cpu" in body:
        set_deformer_cpu(body["deformer_cpu"])
    for kind in DEFORMER_LIMIT_KINDS:
        if f"deformer_{kind}_limit_gb" in body:
            set_deformer_limit(kind, body[f"deformer_{kind}_limit_gb"])
    if stem_models_patch:
        try:
            set_stem_model_choices(stem_models_patch)
        except ValueError as e:
            # A model that stopped being available since the check above.
            raise HTTPException(status_code=422, detail=str(e)) from None
    # Off the event loop: the payload can run nvidia-smi (app/core/device_reason.py).
    return await asyncio.to_thread(_settings_payload)


_ACTIVE_JOB_STATUSES = ("queued", "downloading", "analyzing", "separating", "processing")


def _stems_location_editable() -> bool:
    """Relocating the stem library is a desktop-app feature only (#354).

    A server, Docker or Unraid deployment gets its storage from a mounted volume
    or an explicit STEMDECK_JOBS_DIR, decided by whoever runs it. Moving files
    from inside the app there would fight the deployment: the mount would still
    be the mount on the next start, and the library would be somewhere the
    container no longer looks.
    """
    return os.environ.get("STEMDECK_DESKTOP") == "1"


def _require_desktop_shell() -> None:
    if not _stems_location_editable():
        raise HTTPException(
            status_code=403,
            detail=(
                "The stems folder is set by this deployment. "
                "Change the mounted volume or STEMDECK_JOBS_DIR instead."
            ),
        )


# The header the desktop shell sends with its requests to move the stems
# folder, holding the secret it gave this process at spawn
# (STEMDECK_SHELL_SECRET, one per launch, never sent to a page).
SHELL_SECRET_HEADER = "X-StemDeck-Shell"

# Read once and taken out of the environment (#1167 review), so the workers,
# ffmpeg and every other child this process starts do not inherit it.
_SHELL_SECRET = os.environ.pop("STEMDECK_SHELL_SECRET", "")


def _require_shell_request(request: Request) -> None:
    """The stems move is made by the desktop shell only (#1167 review): it
    holds the store's saves while the store moves, and a request from a
    browser tab would move user-data.json with no hold, the save then landing
    in the old folder. STEMDECK_DESKTOP alone cannot tell them apart, as any
    page on this origin reaches this process, so the shell proves itself with
    the per-launch secret it passed in the environment. Without that secret
    the move is refused, which is also the server build's answer as before."""
    _require_desktop_shell()
    given = request.headers.get(SHELL_SECRET_HEADER, "")
    if not _SHELL_SECRET or not hmac.compare_digest(_SHELL_SECRET.encode(), given.encode()):
        raise HTTPException(
            status_code=403,
            detail="Only the StemDeck desktop app can move the stems folder.",
        )


@app.get("/api/settings/stems-location", tags=["settings"])
def get_stems_location() -> dict[str, object]:
    """Where stems are stored now, and how much is there.

    The size is what makes the setting actionable -- "2.5 GB in your Documents
    folder" is the thing the user is trying to fix (#354).

    Answers everywhere, including deployments that cannot change it: `editable`
    is how the UI knows whether to offer the control at all. Probing a 403
    instead would log a failed request every time Settings is opened.

    After a move the stored choice and this process disagree until the restart:
    the files are at the new path, JOBS_DIR still points at the old one. Report
    where the stems actually are, or reopening Settings would show the folder
    the user just moved away from."""
    configured = get_jobs_dir()
    pending = bool(configured and configured != str(JOBS_DIR))
    path = Path(configured) if configured else JOBS_DIR
    unfinished = pending_target()
    return {
        "path": str(path),
        "bytes": directory_size(path) if path.exists() else 0,
        "editable": _stems_location_editable(),
        "is_default": configured is None,
        "restart_required": pending,
        "busy": bool([j for j in registry_all_jobs().values() if j.status in _ACTIVE_JOB_STATUSES]),
        # A move that has started and not saved its new location (#1167
        # review): the page asks for it to be finished.
        "unfinished": str(unfinished) if unfinished is not None else None,
    }


@app.get("/api/settings/stems-location/progress", tags=["settings"])
def get_stems_move_progress() -> dict[str, object]:
    """How far the songs part of a move has got, for the page while a close
    waits for it (#1167 review). Reads nothing from the library."""
    target = pending_target()
    return {
        "moving": target is not None,
        "target": str(target) if target is not None else None,
        **stems_move_progress(),
    }


@app.post("/api/settings/stems-location", tags=["settings"])
async def set_stems_location(request: Request) -> dict[str, object]:
    """Move the stem library somewhere else and remember the choice.

    The move is the point: the registry lives inside this folder, so changing
    the setting alone would strand the library and show an empty app. The
    preference is written only after the move succeeds, so a failure leaves the
    app still reading the folder the files are actually in.

    Takes effect fully on the next start -- JOBS_DIR is bound at import time
    across the app -- which is why the response says so.

    The desktop shell's store (user-data.json and its copies) goes last, as
    one unit, and is copied, so it is whole in one folder or the other at
    every moment and a failure leaves none of it in the target (move_store,
    #1167). The shell asks in two requests, and only the shell can
    (_require_shell_request): this one, with `"phase": "songs"`, moves the
    rest and saves nothing, while the shell goes on saving to the old folder;
    then POST /api/settings/stems-location/finish brings the store and saves
    the new location, while the shell holds its saves. There is no request
    that does both: one from a browser tab would skip the hold.

    Asked again for the folder a move began to (a failed finish, or one a
    quit or a crash cut off), it runs the songs phase again, reading the disk
    (refuse_writes_until_restart lets it through then).
    """
    _require_shell_request(request)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    raw = body.get("path")
    if not isinstance(raw, str):
        raise HTTPException(status_code=422, detail="path is required")
    if "\x00" in raw:
        raise HTTPException(status_code=422, detail="That is not a folder path.")
    if body.get("phase") != "songs":
        raise HTTPException(status_code=422, detail='phase must be "songs"')
    running = cleanup_running()
    if running is not None:
        # Both would work in the same folders (#1167 review).
        return JSONResponse(
            {
                "detail": "StemDeck is still removing the copies the last move left in "
                f"{running[0]}. Try again in a moment.",
                "code": CLEANUP_RUNNING_CODE,
            },
            status_code=409,
        )
    started = pending_target()
    if started is not None and Path(raw).expanduser().resolve() != started:
        raise HTTPException(
            status_code=409,
            detail=f"Finish moving the stems folder to {started} first",
        )
    if started is not None and started in _MOVE_BUSY:
        # A cancel from the page working on the same folders right now.
        raise HTTPException(status_code=409, detail="The stems folder is moving right now")
    # A move begun before (a failed finish, or one a quit or a crash cut off):
    # the songs phase runs again, reading the disk, never what was recorded.
    resuming = started is not None

    # Close the door first. Validation touches the disk (it creates the target
    # and lists it), and an import accepted during that would have its directory
    # moved out from under it moments later. Every early exit below reopens it.
    begin_relocation()
    try:
        active = [j for j in registry_all_jobs().values() if j.status in _ACTIVE_JOB_STATUSES]
        if active:
            # Moving files out from under a running separation would corrupt it.
            raise HTTPException(
                status_code=409,
                detail="Finish or cancel the imports in the queue before moving the stems folder",
            )
        if any(j.post_hoc_running() for j in registry_all_jobs().values()):
            raise JobBusy()
        from app.api.speed_test import is_running as speed_test_running

        if speed_test_running():
            # Its disk test holds a file open in this folder, which the move
            # would carry (or, on Windows, fail to rename) part way.
            raise HTTPException(
                status_code=409,
                detail="Wait for the benchmark to finish before moving the stems folder",
            )
        target = validate_target(Path(raw), JOBS_DIR, resuming=resuming)
    except StemsLocationError as e:
        if not resuming:
            abandon_relocation()
        if e.code:
            # A target that is the current folder by another name, or one
            # that cannot be told apart from it: the page's own sentence.
            return JSONResponse({"detail": str(e), "code": e.code}, status_code=422)
        raise HTTPException(status_code=422, detail=str(e)) from None
    except Exception:
        if not resuming:
            abandon_relocation()
        raise

    if not resuming:
        set_pending_target(target, points_at_library(JOBS_DIR, target))
    record_pending("songs", JOBS_DIR, target)
    _MOVE_BUSY.add(target)
    try:
        songs = await asyncio.to_thread(move_library, JOBS_DIR, target, resuming=resuming)
    except Exception as e:
        if isinstance(e, StemsLocationError):
            detail = str(e)
        else:
            _log.exception("moving the stems library failed")
            detail = "Could not move the stems folder"
        # Nothing left the old folder, as the disk shows: the move is over
        # and writes open again. Anything did: the library is split, and
        # writes stay refused until the same folder finishes it (#1167
        # review), or the person cancels it once nothing has left.
        try:
            moved = await asyncio.to_thread(cancel_move, JOBS_DIR, target)
        except OSError:
            # The new folder cannot be listed: what left for it cannot be
            # told, so the move stays on.
            _log.warning(
                "stems move: %s cannot be listed; the move stays on", target, exc_info=True
            )
            moved = [target.name]
        if moved:
            return JSONResponse({"detail": detail, "code": MOVE_UNFINISHED_CODE}, status_code=500)
        raise HTTPException(status_code=500, detail=detail) from None
    finally:
        _MOVE_BUSY.discard(target)

    # Still relocating: imports stay refused until the finish, or the restart.
    hold_songs_moved(songs)
    return _songs_answer(songs)


def _songs_answer(songs: MoveResult) -> dict[str, object]:
    return {
        "path": songs.target,
        "moved_entries": songs.moved_entries,
        "bytes_moved": songs.bytes_moved,
        "phase": "songs",
    }


# The code the page turns into its own sentence when the finish could not move
# the store: the songs are in the new folder, and the same move can be
# finished (#1167 review).
STORE_NOT_MOVED_CODE = "store_not_moved"
# The code for a write refused, or a songs phase that failed, while a move
# that has moved songs waits to be finished (resume_pending_move).
MOVE_UNFINISHED_CODE = "move_unfinished"
# A move asked for while the last one's cleanup still runs (run_cleanup).
CLEANUP_RUNNING_CODE = "move_cleanup_running"
# A cancel refused because the disk shows songs have left the old folder.
MOVE_SPLIT_CODE = "move_split"
# A cancel refused because the new folder is there and cannot be listed, so
# what has left the old folder for it cannot be told.
MOVE_TARGET_UNREADABLE_CODE = "move_target_unreadable"
# The new folders a songs phase, a finish or a cancel is working on right now,
# so none of them races another on the same folders.
_MOVE_BUSY: set[Path] = set()


@app.post("/api/settings/stems-location/finish", tags=["settings"])
async def finish_stems_location(request: Request, background: BackgroundTasks) -> object:
    """The second request of the desktop shell's move (#1167): bring the store
    after the songs that `"phase": "songs"` moved to the same folder in this
    process, and save the new location. 409 when no such songs phase is
    waiting: after a restart the shell runs the songs phase again first, as
    the disk may have changed. Let through while relocating
    (refuse_writes_until_restart): it is the end of that move.

    A store that could not be moved leaves the move as it is: the songs, and
    on the same drive registry.json with them, are in the new folder while
    JOBS_DIR names the old one, so reopening writes there would send imports
    and registry changes to a folder that is no longer the library. The move
    stays on, and the same folder, asked again, completes it. 500, with
    STORE_NOT_MOVED_CODE.

    Answered as soon as the new location is saved: the originals in the old
    folder are removed after the answer (run_cleanup, a background task, each
    only while its copy is whole), so the shell's hold on the store's saves
    ends without waiting for a cross-drive deletion of every song."""
    _require_shell_request(request)
    try:
        body = await request.json()
    except Exception:
        body = {}
    raw = body.get("path") if isinstance(body, dict) else None
    if not isinstance(raw, str) or not raw.strip():
        raise HTTPException(status_code=422, detail="path is required")
    if "\x00" in raw:
        raise HTTPException(status_code=422, detail="That is not a folder path.")
    target = Path(raw).expanduser().resolve()
    songs = songs_moved_to(target) if is_relocating() else None
    if songs is None:
        raise HTTPException(status_code=409, detail="There is no stems move to finish")
    if target in _MOVE_BUSY:
        raise HTTPException(status_code=409, detail="The stems folder is moving right now")
    # Before the store moves (#1167 review): a quit or a crash from here on is
    # known at the next start, which takes back what reached the target.
    record_pending("store", JOBS_DIR, target)
    _MOVE_BUSY.add(target)
    try:
        store = await asyncio.to_thread(move_store, JOBS_DIR, target)
    except Exception as e:
        record_pending("songs", JOBS_DIR, target)
        if isinstance(e, StemsLocationError):
            detail = str(e)
        else:
            _log.exception("moving the library list failed")
            detail = "Could not move the library list"
        return JSONResponse({"detail": detail, "code": STORE_NOT_MOVED_CODE}, status_code=500)
    finally:
        _MOVE_BUSY.discard(target)

    moved_entries = songs.moved_entries + store.moved_entries
    bytes_moved = songs.bytes_moved + store.bytes_moved
    _, persisted = set_jobs_dir(str(target))
    if persisted:
        songs_move_finished()
        record_pending("cleanup", JOBS_DIR, target)
        # Not before: until the new location is saved, a restart reads the old
        # folder, so it has to stay whole. After the answer: see above. Cut
        # off by a quit or a restart, the next start goes on with it from the
        # pending record (resume_pending_move).
        background.add_task(run_cleanup, JOBS_DIR, target)
    else:
        # The old folder is still what a restart reads, and it saves on: a
        # store left in the new folder would go stale there, and a retry
        # would take it for the library (#1167 review). Taken back; the same
        # folder, asked again, finishes the move once the location saves.
        await asyncio.to_thread(take_store_back, JOBS_DIR, target)
        record_pending("songs", JOBS_DIR, target)
    _log.info(
        "stems library moved to %s (%d entries, %d bytes, persisted=%s)",
        target,
        moved_entries,
        bytes_moved,
        persisted,
    )
    if not persisted:
        # The move itself genuinely succeeded (result is real) -- but
        # settings.json didn't take the new path, so a restart would read
        # JOBS_DIR back from the old default while the library sits at
        # `target`. Loud, not a silent false-success (#403): the response
        # still reports what physically happened, plus why it isn't safe yet.
        _log.warning(
            "stems library moved to %s but the jobs_dir setting did not persist "
            "-- a restart right now would lose track of it",
            target,
        )
    return {
        "path": str(target),
        "moved_entries": moved_entries,
        "bytes_moved": bytes_moved,
        "restart_required": True,
        "persisted": persisted,
    }


@app.post("/api/settings/stems-location/cancel", tags=["settings"])
async def cancel_stems_location() -> object:
    """Cancel a move that has not finished (Settings, StemData location,
    #1167 review), when the disk shows nothing has left the old folder: the
    copies in the new folder that the old one holds whole are removed, and
    writes open again. When songs have left it, 409 with MOVE_SPLIT_CODE and
    both folders: only finishing the move puts the library back together.
    Safe to ask from the page: it removes nothing that has no whole copy, and
    never while a move request runs."""
    _require_desktop_shell()
    target = pending_target()
    if target is None:
        raise HTTPException(status_code=409, detail="There is no stems move to cancel")
    if target in _MOVE_BUSY:
        raise HTTPException(status_code=409, detail="The stems folder is moving right now")
    _MOVE_BUSY.add(target)
    try:
        moved = await asyncio.to_thread(cancel_move, JOBS_DIR, target)
    except OSError:
        _log.warning("stems move: %s cannot be listed; not cancelled", target, exc_info=True)
        return JSONResponse(
            {
                "detail": f"{target} cannot be read, so what has left {JOBS_DIR} for it "
                "cannot be told. The move stays as it is.",
                "code": MOVE_TARGET_UNREADABLE_CODE,
                "source": str(JOBS_DIR),
                "target": str(target),
            },
            status_code=409,
        )
    finally:
        _MOVE_BUSY.discard(target)
    if moved:
        return JSONResponse(
            {
                "detail": f"{len(moved)} entries are already in {target}; finish the move there.",
                "code": MOVE_SPLIT_CODE,
                "source": str(JOBS_DIR),
                "target": str(target),
            },
            status_code=409,
        )
    _log.info("stems move to %s cancelled; the library stays in %s", target, JOBS_DIR)
    return {"cancelled": True, "path": str(JOBS_DIR)}


# ── models location (#1252) ──────────────────────────────────────────────────


def _models_location_editable() -> bool:
    """Whether Settings, Models may move the models folder here.

    The desktop app only, as for the stems folder: a server, Docker or Unraid
    deployment gets its storage from a mount or the environment, decided by
    whoever runs it. Never when STEMDECK_MODELS_DIR pins the folder. And only
    while TORCH_HOME is the models folder's own torch/ (the desktop shell
    passes exactly that): torch.hub's Demucs and beat checkpoints and Whisper
    live there, and a TORCH_HOME somewhere else would not move with the
    folder, so after the restart they would be looked for where they never
    were and downloaded again."""
    if not _is_desktop_shell() or app_config.MODELS_DIR_PINNED is not None:
        return False
    torch_home = os.environ.get("TORCH_HOME", "").strip()
    if not torch_home:
        return False
    try:
        return (
            Path(torch_home).expanduser().resolve()
            == (app_config.MODELS_DIR / "torch").expanduser().resolve()
        )
    except (OSError, RuntimeError):
        return False


def _models_work_running() -> bool:
    """Anything that reads or writes the models folder: a song queued or
    separating, a stem fill, a vocal split, a re-extract or a MIDI run, the
    pipeline lock, the speed test, a Download button's download, or a model
    being added in My models. A move under any of them would hand it a folder
    that is emptying, and the next one would download the models again."""
    from app.api import my_models
    from app.api.speed_test import is_running as speed_test_running
    from app.core import model_get
    from app.pipeline import jobqueue
    from app.pipeline.runner import _pipeline_lock

    jobs = list(registry_all_jobs().values())
    running, waiting = jobqueue.snapshot()
    return (
        any(j.status in _ACTIVE_JOB_STATUSES for j in jobs)
        or any(j.post_hoc_running() for j in jobs)
        or running is not None
        or bool(waiting)
        or _pipeline_lock.locked()
        or speed_test_running()
        or model_get.is_running()
        or my_models.busy()
    )


def _models_own_folders() -> list[Path]:
    """StemDeck's own folders, which never hold the models: the stems
    library, the cache, downloads and logs (swept), FFmpeg, and the app and
    its Python, which an update or a reinstall replaces."""
    folders = [
        JOBS_DIR,
        app_config.CACHE_DIR,
        app_config.DOWNLOADS_DIR,
        app_config.LOGS_DIR,
        app_config.FFMPEG_DIR,
        app_config.STATIC_DIR,
        app_config.ROOT / "app",
        Path(sys.prefix),
        Path(sys.base_prefix),
    ]
    # A desktop package's backend/ is what its updater replaces. A source
    # checkout's root is not, and holds the git-ignored data/ a developer
    # tests with.
    if app_config.ROOT.name == "backend":
        folders.append(app_config.ROOT)
    return folders


_MODELS_REFUSAL_STATUS = {
    models_location.BUSY_CODE: 409,
    models_location.MOVE_FAILED_CODE: 500,
    models_location.NOT_SAVED_CODE: 500,
}


@app.get("/api/settings/models-location", tags=["settings"])
def get_models_location() -> dict[str, object]:
    """Where the models are kept now, how much is there, and whether Settings
    may move them (`editable`, which is how the page knows to offer the row).

    After a move, before the restart, the folder saved and the one this
    process reads differ: the new one is reported, as that is where the
    models are. A saved folder that is not there (a drive not plugged in) is
    `missing`: the models are read from the default folder until it is back,
    and the page says so."""
    editable = _models_location_editable()
    current = app_config.MODELS_DIR
    configured = None if app_config.MODELS_DIR_PINNED is not None else get_models_dir()
    chosen = Path(configured) if configured else None
    # config.py ignores a relative folder; so does this, or it would ask for
    # a restart that never changes anything.
    if chosen is not None and not chosen.is_absolute():
        chosen = None
    missing = chosen is not None and not chosen.is_dir()
    moved = models_location.state() == "moved"
    differs = (
        chosen is not None
        and not missing
        and chosen.expanduser().resolve() != current.expanduser().resolve()
    )
    restart_required = moved or differs
    path = chosen if chosen is not None and restart_required else current
    return {
        "path": str(path),
        "bytes": directory_size(path) if path.is_dir() else 0,
        "editable": editable,
        "is_default": configured is None,
        "restart_required": restart_required,
        "missing": str(chosen) if missing else None,
        "moving": models_location.state() == "moving",
        "busy": _models_work_running(),
    }


@app.post("/api/settings/models-location", tags=["settings"])
async def set_models_location(request: Request) -> object:
    """Move the models to the folder `path` names, then save it (#1252).

    Copied (or, on one drive, given a second name), checked, saved, and only
    then removed from the old folder: see app/core/models_location.py for why
    that order cannot lose a model. Takes effect on the next start; from the
    moment it begins this process refuses every write
    (refuse_writes_until_restart).

    The path comes from the desktop's folder picker, and is checked as
    untrusted (validate_target). Only the desktop app, from the computer it
    runs on: another device on the network could otherwise send the models,
    and every download after them, to any folder it names."""
    if not _models_location_editable():
        raise HTTPException(
            status_code=403,
            detail="The models folder is set by this deployment.",
        )
    if not _is_host_request(request.client.host if request.client else None):
        raise HTTPException(
            status_code=403,
            detail="Only the computer StemDeck runs on can move the models folder.",
        )
    try:
        body = await request.json()
    except Exception:
        body = {}
    raw = body.get("path") if isinstance(body, dict) else None
    if not isinstance(raw, str) or not raw.strip():
        raise HTTPException(status_code=422, detail="path is required")
    if "\x00" in raw:
        raise HTTPException(status_code=422, detail="That is not a folder path.")
    if is_relocating() or cleanup_running() is not None:
        # The stems move works in the stems folder and may be reading the
        # cache; one move at a time.
        return JSONResponse(
            {
                "detail": "Wait until the stems folder has finished moving.",
                "code": models_location.BUSY_CODE,
            },
            status_code=409,
        )
    # Close the door before anything else: a separation or a download
    # accepted while this checks and copies would read the folder that is
    # about to empty. Every refusal below opens it again.
    if not models_location.begin_move():
        moving = models_location.state() == "moving"
        return JSONResponse(
            {
                "detail": "The models folder is moving right now."
                if moving
                else "Restart StemDeck before moving the models folder again.",
                "code": models_location.MOVING_CODE if moving else models_location.RESTART_CODE,
            },
            status_code=409,
        )
    plan = None
    try:
        if _models_work_running():
            raise models_location.ModelsLocationError(
                "Wait until the songs, separations and downloads that are running have finished.",
                models_location.BUSY_CODE,
            )
        current = app_config.MODELS_DIR
        target = models_location.validate_target(raw, current, _models_own_folders())
        plan = await asyncio.to_thread(models_location.plan_move, current, target)
        await asyncio.to_thread(models_location.prepare_target, plan)
        await asyncio.to_thread(
            models_location.check_space, plan, app_config.MODELS_MOVE_SPACE_MARGIN
        )
        # The workers that hold models open let go of them first: a loaded
        # worker would keep the old folder's files open and serve until the
        # restart from models that are no longer there.
        from app.pipeline import idle_unload

        await asyncio.to_thread(idle_unload.unload_all)
        result = await asyncio.to_thread(models_location.run_move, plan)
    except models_location.ModelsLocationError as e:
        if plan is not None and models_location.state() == "moving":
            await asyncio.to_thread(models_location.undo_copies, plan)
        models_location.abandon_move()
        return JSONResponse(
            {"detail": str(e), "code": e.code, **e.extra},
            status_code=_MODELS_REFUSAL_STATUS.get(e.code, 422),
        )
    except Exception:
        _log.exception("moving the models folder failed")
        if plan is not None and models_location.state() == "moving":
            await asyncio.to_thread(models_location.undo_copies, plan)
        models_location.abandon_move()
        return JSONResponse(
            {
                "detail": "Could not move the models. They are still in the old folder.",
                "code": models_location.MOVE_FAILED_CODE,
            },
            status_code=500,
        )
    return {
        "path": result.path,
        "files": result.files,
        "bytes_moved": result.bytes_moved,
        "kept": result.kept,
        "old_path": str(app_config.MODELS_DIR),
        "restart_required": True,
    }


@app.post("/api/reset", tags=["settings"])
def reset_app_data() -> dict[str, object]:
    """Factory reset (Settings -> General -> "Reset app data"): delete every
    job directory and the registry (only StemDeck's own entries: see
    registry.reset_all), so no old work session can resurface
    across package reinstalls -- on desktop, the runtime state that actually
    persists (~/Documents/StemDeck, not the extracted package's own bundled
    data/ folder) survives a fresh install otherwise. The browser-side
    library index is a separate store the frontend clears itself (the Tauri
    reset_user_data command on desktop, localStorage directly in server/
    mobile mode) after this call succeeds.

    Available in server mode too, same trust boundary as every other
    settings-mutating endpoint: the network_gate middleware already allows
    the host machine always and a LAN device only while network access is
    on. On a shared deployment this deletes every user's library, not just
    the caller's -- same blast radius as changing the compute device or any
    other setting from a device with network access, not a new class of
    risk this endpoint introduces on its own."""
    active = [j for j in registry_all_jobs().values() if j.status in _ACTIVE_JOB_STATUSES]
    if active:
        raise HTTPException(status_code=409, detail="cannot reset while a job is in progress")
    if any(j.post_hoc_running() for j in registry_all_jobs().values()):
        raise JobBusy()
    # Clear the queue alongside the registry, or the worker would keep popping
    # ids that no longer resolve and the queue view would report ghosts.
    from app.api.takes import forget_job_locks
    from app.pipeline import jobqueue
    from app.pipeline.backing import forget_job as forget_backing

    jobqueue.clear()
    job_ids = list(registry_all_jobs())
    # Anything that could not be removed is reported rather than swallowed: the
    # frontend used to take an unconditional {"ok": true} as licence to wipe its
    # own deletion tombstone, and any surviving directory was then re-adopted on
    # the next start with nothing left to suppress it (#521). reset_all also
    # records the survivors server-side, so they stay deleted regardless.
    undeleted, skipped = reset_registry(JOBS_DIR)
    for job_id in job_ids:
        forget_backing(job_id)
        forget_job_locks(job_id)
    if undeleted:
        _log.warning("reset left %d entries on disk: %s", len(undeleted), undeleted)
    if skipped:
        # Not StemDeck's: the jobs folder is shared with something else.
        _log.info("reset left %d entries that are not StemDeck's", len(skipped))
    return {"ok": True, "undeleted": len(undeleted), "skipped": len(skipped)}


@app.get("/api/registry", tags=["settings"])
def get_registry_raw() -> PlainTextResponse:
    """Read-only view of the persisted job registry (Settings -> Registry)."""
    path = registry_path(JOBS_DIR)
    if not path.is_file():
        return PlainTextResponse(
            '{\n  "version": 1,\n  "jobs": []\n}\n', media_type="application/json"
        )
    return PlainTextResponse(path.read_text(encoding="utf-8"), media_type="application/json")


# Every log this deployment can produce, with what writes each one. The desktop
# entries only exist under the Tauri shell -- the Docker/server deployments have
# just the Python log -- so the endpoint reports which are actually present
# rather than promising files that will never appear.
_LOG_FILES: tuple[tuple[str, str], ...] = (
    (
        "stemdeck.log",
        "Application log: the pipeline, API and job activity. Rotates at 5 MB, 3 kept.",
    ),
    ("stemdeck.log.1", "Older application log."),
    ("stemdeck.log.2", "Older application log."),
    ("stemdeck.log.3", "Oldest kept application log."),
    ("backend.log", "Desktop only: raw output of the bundled Python backend process."),
    ("backend.log.1", "Desktop only: older backend output."),
    ("backend.log.2", "Desktop only: oldest kept backend output."),
    ("setup.log", "Desktop only: first-run setup and GPU runtime installation."),
)


@app.get("/api/logs", tags=["settings"])
def get_logs_info() -> dict[str, object]:
    """Where the log files live and which currently exist (Settings -> Logs).

    Read-only and metadata only: it reports paths and sizes, never contents.
    Serving log text over HTTP would expose whatever a traceback happened to
    capture, and the files are on the machine the user is already sitting at.
    """
    logs_dir = LOGS_DIR.resolve()
    files: list[dict[str, object]] = []
    for name, description in _LOG_FILES:
        path = logs_dir / name
        try:
            stat = path.stat()
            exists, size, modified = True, stat.st_size, stat.st_mtime
        except OSError:
            exists, size, modified = False, 0, None
        files.append(
            {
                "name": name,
                "description": description,
                "path": str(path),
                "exists": exists,
                "size": size,
                "modified": modified,
            }
        )
    return {
        "dir": str(logs_dir),
        "dir_exists": logs_dir.is_dir(),
        "files": files,
    }


# Views the Logs tab offers, each mapping to the newest file of a family plus
# the backup immediately before it -- a rotation inside the window would
# otherwise make a busy log look empty.
_LOG_VIEWS: dict[str, tuple[str, ...]] = {
    "application": ("stemdeck.log", "stemdeck.log.1"),
    # The backend's raw stdout/stderr. Worth a view of its own because it holds
    # what the application log cannot: anything the process printed before
    # logging was configured, and anything that killed it before a handler ran.
    # A backend that dies at startup leaves stemdeck.log empty and the answer
    # here.
    "backend": ("backend.log", "backend.log.1", "backend.log.2"),
    "setup": ("setup.log",),
}
# Bounds on what a single view returns. The application log rotates at 5 MB, so
# an unbounded "last hour" on a busy server could still be enormous.
_LOG_TAIL_BYTES = 1_500_000
_LOG_TAIL_LINES = 4000

# "2026-07-18 12:43:42 I stemdeck ..." -- the file handler's datefmt.
_PY_LOG_TS = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) ")
# "[1786205373] [stemdeck] ..." -- setup.log, epoch seconds (see the Rust
# writer; the crate has no date library).
_SETUP_LOG_TS = re.compile(r"^\[(\d{9,})\] ")


def _line_time(line: str) -> float | None:
    """Epoch seconds for a log line, or None when it carries no timestamp."""
    m = _PY_LOG_TS.match(line)
    if m:
        try:
            return time.mktime(time.strptime(m.group(1), "%Y-%m-%d %H:%M:%S"))
        except ValueError:
            return None
    m = _SETUP_LOG_TS.match(line)
    if m:
        return float(m.group(1))
    return None


def _tail_bytes(path: Path, limit: int) -> tuple[bytes, bool]:
    """The last `limit` bytes of a file from a line start, without reading all
    of it, and whether anything before them was left out."""
    size = path.stat().st_size
    with path.open("rb") as f:
        if size <= limit:
            return f.read(limit), False
        f.seek(size - limit)
        f.readline()  # discard the partial first line
        return f.read(limit), True


def _tail_lines(path: Path) -> list[str]:
    """Last _LOG_TAIL_BYTES of a file as lines."""
    try:
        raw, _cut = _tail_bytes(path, _LOG_TAIL_BYTES)
    except OSError:
        return []
    return raw.decode("utf-8", errors="replace").splitlines()


@app.get("/api/logs/{view}", tags=["settings"])
def get_log_tail(view: str, minutes: int = 60) -> PlainTextResponse:
    """Recent lines from a log, for the Settings -> Logs viewer.

    Lines older than `minutes` are dropped. Lines with no timestamp of their own
    (tracebacks, subprocess output) belong to the line above them, so they
    inherit its time rather than being shredded out of a multi-line error.
    """
    files = _LOG_VIEWS.get(view)
    if files is None:
        raise HTTPException(status_code=404, detail="unknown log")
    window = max(1, min(minutes, 24 * 60))
    cutoff = time.time() - window * 60

    logs_dir = LOGS_DIR.resolve()
    lines: list[str] = []
    # Oldest backup first so the result reads forwards in time.
    for name in reversed(files):
        path = logs_dir / name
        if path.is_file():
            lines.extend(_tail_lines(path))

    kept: list[str] = []
    including = False
    for line in lines:
        ts = _line_time(line)
        if ts is None:
            # Continuation of whatever came before it.
            if including:
                kept.append(line)
            continue
        including = ts >= cutoff
        if including:
            kept.append(line)

    if not kept:
        body = (
            f"No entries in the last {window} minutes.\n"
            if lines
            else f"No log file yet ({files[0]}).\n"
        )
        return PlainTextResponse(body, media_type="text/plain; charset=utf-8")

    truncated = ""
    if len(kept) > _LOG_TAIL_LINES:
        truncated = f"[... {len(kept) - _LOG_TAIL_LINES} earlier lines not shown ...]\n"
        kept = kept[-_LOG_TAIL_LINES:]
    # Redacted unconditionally, not just for the report flow's callers: a log
    # line is a log line regardless of who asks for it, and the notification
    # centre's "include recent logs" button hands this straight to a public
    # GitHub issue or Discord message without a second filtering step. Strips
    # the reporter's home directory, any YouTube/SoundCloud source URL (every
    # job's download start is logged at info level -- not just the failing
    # one), and any IPv4 address (the mobile UI talks to this backend over
    # the LAN, so uvicorn's access log can carry another device's address).
    body = redact(truncated + "\n".join(kept) + "\n")
    return PlainTextResponse(body, media_type="text/plain; charset=utf-8")


# Per file in the zip. Above the application log's 5 MB rotation, so only
# backend.log or setup.log, which rotate at launch and not by size, are cut.
_LOG_ZIP_FILE_BYTES = 8_000_000


@app.get("/api/logs.zip", tags=["settings"])
def download_logs_zip() -> StreamingResponse:
    """Bundle the log files into a zip for support and bug reports.

    Only the known log names are read, never whatever else happens to be in the
    directory: the set is fixed above, so a stray file dropped in LOGS_DIR can
    never be swept into a download. Built in memory, bounded by
    _LOG_ZIP_FILE_BYTES per file.

    Redacted like the Logs viewer, because the Settings text offers this zip
    for attaching to a public bug report. Decoded with surrogateescape so a
    byte that is not UTF-8 goes back into the file unchanged.
    """
    logs_dir = LOGS_DIR.resolve()
    buf = io.BytesIO()
    written = 0
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, _description in _LOG_FILES:
            path = logs_dir / name
            try:
                if not path.is_file():
                    continue
                raw, cut = _tail_bytes(path, _LOG_ZIP_FILE_BYTES)
            except OSError:
                _log.warning("could not add %s to the log bundle", name, exc_info=True)
                continue
            text = redact(raw.decode("utf-8", errors="surrogateescape"))
            if cut:
                text = "[... earlier part of this log not included ...]\n" + text
            zf.writestr(name, text.encode("utf-8", errors="surrogateescape"))
            written += 1
        if written == 0:
            # An empty zip is a confusing download; say so inside it instead.
            # No folder named: on desktop it is inside the user's home.
            zf.writestr(
                "README.txt",
                "No log files were found in the StemDeck logs folder.\n"
                "Logging starts on the first message after the app launches.\n",
            )

    buf.seek(0)
    stamp = time.strftime("%Y%m%d-%H%M%S")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="stemdeck-logs-{stamp}.zip"'},
    )


# Content-Security-Policy. Defense-in-depth so an injected string in the webview
# can't run script (and, in the desktop app, reach the exposed Tauri IPC) — #171.
# script-src has no 'unsafe-inline'/'eval': all JS is same-origin modules and the
# inline scripts/onclick were moved out. 'wasm-unsafe-eval' lets WebAssembly
# compile, which the Signalsmith tempo stage in the audio worklet needs (#729);
# it does not re-enable JS eval, new Function or string timers. 'unsafe-inline' is allowed for *styles*
# only (the UI sets many style attributes). Allowances:
#   connect-src  -> same-origin API/SSE, the GitHub update check, Tauri IPC,
#                   and Wikidata/Wikipedia for the artist box the now-playing
#                   card opens. Read-only public APIs, asked only about the
#                   open track, and sent only an artist and a song name. Not
#                   LRCLIB: the Lyrics tab asks the server to look lyrics up
#                   (#719), so the page never reaches it.
#   img-src https: -> remote YouTube/SoundCloud thumbnails
#   style/font   -> the Google Fonts <link>
_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'wasm-unsafe-eval'; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
    "font-src 'self' https://fonts.gstatic.com data:; "
    "img-src 'self' data: blob: https:; "
    "media-src 'self' blob: data:; "
    # data:/blob: are required by multitrack.js (it fetches a data: URI during
    # track init); without them Multitrack.create throws and no audio loads
    # (#186). They are inline/same-origin schemes, not network endpoints, so
    # they add no exfiltration channel — script-src below stays locked.
    "connect-src 'self' https://api.github.com ipc: http://ipc.localhost data: blob: "
    "https://www.wikidata.org https://query.wikidata.org https://*.wikipedia.org; "
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
)


# Force browsers to revalidate static assets on every request. Without
# this the JS/CSS modules can stick in disk cache across server
# restarts -- updated HTML loads against stale modules and the form
# silently breaks. `must-revalidate` keeps 304s working (cheap) while
# guaranteeing the latest mtime is honored.
# The timeline editors post JSON that is bounded by its model, but a model
# bounds only what is *stored*. FastAPI reads and parses a request body before
# the handler runs, so an oversized payload holds the event loop no matter what
# the model says: 32 MB of sections stalled every other request, including a
# running job's progress stream, for five seconds, and needed no valid job to
# do it (#481). Content-Length is checked here because middleware is the last
# point that runs before the body is touched. Same shape as the upload
# pre-check in app/api/jobs.py.
#
# The ceiling is far above either editor's reach: 10000 sections with the
# longest name each is about 1.6 MB, and 20000 beats about 0.4 MB. Uploads are
# unaffected -- they are a different path with their own 400 MB limit.
_JSON_BODY_LIMIT = 4 * 1024 * 1024
# Multipart uploads stream to disk and enforce their own, much larger, limit.


def _is_upload(request: Request) -> bool:
    ctype = request.headers.get("content-type", "")
    return ctype.startswith("multipart/form-data")


def _is_chunked(request: Request) -> bool:
    return "chunked" in request.headers.get("transfer-encoding", "").lower()


@app.middleware("http")
async def limit_json_body_size(request: Request, call_next):
    """Cap JSON request bodies.

    Scoped by path suffix before, which left every other JSON endpoint
    uncapped: /api/search, /api/playlist, /api/settings and the JSON branch of
    /api/jobs all await request.json(), and Starlette accumulates the whole
    body before json.loads runs it on the event loop. A 200 MB body to
    /api/search stalled every other request, including a running job's progress
    stream, with no valid job or prior state needed (#481, reopened as #512).

    Uploads are exempt: they are multipart, not JSON, and carry their own
    400 MB limit on a path that streams to disk rather than buffering.
    """
    if request.method in ("PATCH", "POST", "PUT") and not _is_upload(request):
        declared = request.headers.get("content-length")
        if declared is None:
            # No Content-Length means chunked, which used to skip the check
            # entirely and fall through to an unbounded request.body().
            if _is_chunked(request):
                return JSONResponse(
                    {"detail": "request body must declare its length"},
                    status_code=411,
                )
        elif declared.isdigit() and int(declared) > _JSON_BODY_LIMIT:
            return JSONResponse({"detail": "request body too large"}, status_code=413)
    return await call_next(request)


# After a stems folder move, JOBS_DIR in this process still names the folder the
# library left until the restart (app/core/stems_location.py). A favourite, a
# Trash, an edit or an import accepted now lands there and is gone on the next
# start, when the moved registry wins. So every write is refused with a code the
# UI translates, except the settings, which live outside the library, and the
# lookups that POST only to carry a body. A second move is refused too: it would
# move nothing out of the emptied folder, and a failed one would reopen the door.
# The second request of the desktop shell's two-request move (#1167) ends the
# move, so it is let through as well; it is refused there unless a first one
# is waiting.
_WRITES_ALLOWED_DURING_MOVE = frozenset(
    {
        "/api/settings",
        "/api/search",
        "/api/playlist/preview",
        "/api/settings/stems-location/finish",
        "/api/settings/stems-location/cancel",
    }
)


@app.middleware("http")
async def refuse_writes_until_restart(request: Request, call_next):
    path = request.url.path
    if (
        is_relocating()
        and request.method in csrf.UNSAFE_METHODS
        and path.startswith("/api/")
        and path not in _WRITES_ALLOWED_DURING_MOVE
        # A move started and not finished (a failed finish, or one the last
        # process left): the shell asks for it again to finish it
        # (set_stems_location answers what moved, or goes on with the songs).
        and not (path == "/api/settings/stems-location" and pending_target() is not None)
    ):
        unfinished = pending_target()
        if unfinished is not None:
            return JSONResponse(
                {
                    "detail": f"Finish moving the stems folder to {unfinished} first: "
                    "in Settings, StemData location, pick that folder again.",
                    "code": MOVE_UNFINISHED_CODE,
                },
                status_code=409,
            )
        return JSONResponse(
            {
                "detail": "Restart StemDeck to finish moving your stems folder. "
                "Until then, changes are not saved.",
                "code": "restart_required",
            },
            status_code=409,
        )
    # From the moment a models move begins until the restart (#1252): this
    # process reads MODELS_DIR and TORCH_HOME as they were at its start, and
    # so do the workers it spawned. A separation, a download, a transcription
    # or a My models add accepted now would find the old folder emptying or
    # empty and download the models there again, on the drive the move was
    # meant to free. Which writes reach a model is not a list to keep by hand,
    # so every write is refused, as after a stems move; the settings and the
    # lookups that POST only to carry a body are let through.
    models_state = models_location.state()
    if (
        models_state != "idle"
        and request.method in csrf.UNSAFE_METHODS
        and path.startswith("/api/")
        and path not in _WRITES_ALLOWED_DURING_MODELS_MOVE
    ):
        if models_state == "moving":
            return JSONResponse(
                {
                    "detail": "The models folder is moving. Try again when it has finished.",
                    "code": models_location.MOVING_CODE,
                },
                status_code=409,
            )
        return JSONResponse(
            {
                "detail": "Restart StemDeck to use the models in their new folder. "
                "Until then, changes are not saved.",
                "code": models_location.RESTART_CODE,
            },
            status_code=409,
        )
    return await call_next(request)


_WRITES_ALLOWED_DURING_MODELS_MOVE = frozenset(
    {"/api/settings", "/api/search", "/api/playlist/preview"}
)


# A delete, a library move or a reset refused while a stem fill or a vocal split
# runs. Its own code, which the UI translates, so it never reads as the restart
# refusal above.
@app.exception_handler(JobBusy)
async def refuse_while_busy(_request: Request, _exc: JobBusy) -> JSONResponse:
    return JSONResponse(
        {
            "detail": "A song is still being separated (missing stems or Lead + Backing). "
            "Try again when it has finished.",
            "code": "job_busy",
        },
        status_code=409,
    )


# A fill, a split, a re-extract, a MIDI run or a delete on a song whose
# quantized copy is being made. Its own code, which the UI translates.
@app.exception_handler(CopyInProgress)
async def refuse_while_copied(_request: Request, _exc: CopyInProgress) -> JSONResponse:
    return JSONResponse(
        {
            "detail": "A quantized copy of this song is being made. "
            "Try again when it has finished.",
            "code": "quantize_busy",
        },
        status_code=409,
    )


# Search, a preview, a link import, a playlist or any other request that would
# start yt-dlp while online sources are off (#1089). Its own code, which the UI
# translates and answers with a pointer to Settings, Experimental.
@app.exception_handler(OnlineSourcesOff)
async def refuse_online_sources_off(_request: Request, _exc: OnlineSourcesOff) -> JSONResponse:
    return JSONResponse(
        {"detail": ONLINE_SOURCES_OFF_DETAIL, "code": ONLINE_SOURCES_OFF_CODE},
        status_code=403,
    )


# Cross-site guard (app/core/csrf.py has the reasoning and every rule). Inside
# the network and secure-origin gates, so a device those gates refuse gets
# their explanation rather than this one; outside the headers middleware, so a
# refusal still carries the CSP. Network access is read per request because
# the Settings toggle changes it live.
_HOST_REFUSED_MESSAGE = """StemDeck does not answer to this address.

Open it at http://localhost or the machine's own IP address instead. Behind a
reverse proxy or under another name, add that name to STEMDECK_ALLOWED_HOSTS
(a comma-separated list) and restart."""


@app.middleware("http")
async def cross_site_guard(request: Request, call_next):
    refusal = csrf.check_request(
        request.method,
        request.url.path,
        request.headers,
        allow_network=get_allow_network(),
        desktop=_is_desktop_shell(),
        extra_hosts=ALLOWED_HOSTS,
        local_ips=_local_ips(),
    )
    if refusal is not None:
        _log.info("refused %s %s: %s", request.method, request.url.path, refusal.reason)
        if refusal.detail == csrf.REFUSED_HOST:
            return PlainTextResponse(_HOST_REFUSED_MESSAGE, status_code=refusal.status)
        return JSONResponse({"detail": refusal.detail}, status_code=refusal.status)
    return await call_next(request)


@app.middleware("http")
async def security_and_cache_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["Content-Security-Policy"] = _CSP
    if not request.url.path.startswith("/api"):
        response.headers["Cache-Control"] = "no-cache, must-revalidate"
    return response


def _is_loopback(host: str | None) -> bool:
    if not host:
        return False
    if host.startswith("::ffff:"):  # IPv4-mapped IPv6
        host = host[7:]
    return host in {"127.0.0.1", "::1", "localhost"} or host.startswith("127.")


@functools.lru_cache(maxsize=1)
def _local_ips() -> frozenset[str]:
    """The machine's own interface IPs. Used so the host always reaches the app
    even via its LAN address (e.g. 192.168.x.x), not just 127.0.0.1 — turning
    network access off must never cut the host off from its own server."""
    ips: set[str] = set()
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None):
            ips.add(info[4][0])
    except Exception:
        # Best-effort: name resolution can fail on odd hostnames/configs; we
        # still try the outbound-socket probe below and fall back to loopback.
        _log.debug("hostname IP enumeration failed", exc_info=True)
    try:  # primary outbound IP, robust when the hostname doesn't resolve them all
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except Exception:
        # Best-effort: no default route / offline — just return what we have.
        _log.debug("outbound IP probe failed", exc_info=True)
    return frozenset(ips)


def _is_host_request(host: str | None) -> bool:
    """True when the request originates from the machine StemDeck runs on —
    whether via loopback or one of its own interface addresses."""
    if _is_loopback(host):
        return True
    if not host:
        return False
    h = host[7:] if host.startswith("::ffff:") else host
    return h in _local_ips()


def _is_desktop_shell() -> bool:
    """True when the Tauri app spawned this backend (it sets STEMDECK_DESKTOP)."""
    return os.environ.get("STEMDECK_DESKTOP") == "1"


def _client_scheme(request: Request) -> str:
    """The scheme the BROWSER used, which is not always the one we were called on.

    Behind a reverse proxy -- SWAG, Nginx Proxy Manager, Traefik, Caddy, which
    is how most self-hosted StemDeck installs are reached -- the proxy
    terminates TLS and forwards plain HTTP upstream. The browser has a perfectly
    good secure context; only this hop is plaintext. Judging by our own socket
    would reject exactly the deployments that already did the right thing.
    """
    forwarded = request.headers.get("x-forwarded-proto")
    if forwarded:
        # A chain of proxies appends, and the client-facing one is first.
        return forwarded.split(",")[0].strip().lower()
    # RFC 7239, which Caddy and some others prefer to the X- header.
    rfc7239 = request.headers.get("forwarded")
    if rfc7239:
        for part in rfc7239.split(",")[0].split(";"):
            key, _, value = part.strip().partition("=")
            if key.lower() == "proto":
                return value.strip().strip('"').lower()
    return request.url.scheme


# Shown in the browser, so it has to read as an explanation rather than an
# error code. Someone hitting this did nothing wrong.
_INSECURE_ORIGIN_MESSAGE = """StemDeck needs an https:// address when reached from another device.

Browsers only grant a secure context to https:// and localhost. Without one
the audio engine cannot build its pitch stage, so transpose silently stops
working. Rather than serve a half-working app over the network, server mode
asks for TLS.

Any of these fixes it:
  - Put a reverse proxy in front (SWAG, Nginx Proxy Manager, Traefik,
    Caddy) and make sure it sends X-Forwarded-Proto.
  - Run `tailscale serve` on the host for a real certificate, with no
    browser warning and nothing to install on the phone.
  - Point STEMDECK_SSL_CERT and STEMDECK_SSL_KEY at a certificate and
    restart.

The host machine itself is always served, over http, on localhost."""


# Secure-origin gate. Server mode only: the desktop app spawns this backend on
# loopback for its own webview, and its "available on your network" toggle is a
# different feature with its own explanation in the UI.
#
# This is NOT about eavesdropping -- there is no auth here by design. It is
# about not handing someone a browser tab that looks like StemDeck and quietly
# is not, because half the audio engine needs a secure context and never says
# so at the point of failure.
#
# X-Forwarded-Proto is taken on trust. Any device on the LAN could send it and
# get through, which matters little in an app that has no authentication at all
# (see .claude/rules/security.md) and would otherwise mean rejecting every
# properly proxied install.
def _secure_origin_required() -> bool:
    """Whether this deployment enforces a secure origin for other devices.

    Server mode does; the desktop app does not, because its "available on your
    network" toggle is a different feature with its own explanation in the UI,
    and hard-failing it would take playback away from a phone in order to fix
    transpose on it.
    """
    return not _is_desktop_shell()


@app.middleware("http")
async def secure_origin_gate(request: Request, call_next):
    if _secure_origin_required():
        client_host = request.client.host if request.client else None
        if not _is_host_request(client_host) and _client_scheme(request) != "https":
            return PlainTextResponse(_INSECURE_ORIGIN_MESSAGE, status_code=403)
    return await call_next(request)


# Network availability gate (Settings → "Make StemDeck available on your
# network"). Added after the headers middleware so it is the OUTERMOST layer and
# short-circuits before anything else. It NEVER stops the server — it only
# refuses requests from OTHER devices when availability is off. The host machine
# (loopback or its own LAN IP) is always served, so the app keeps working
# locally regardless of this setting.
#
# In server mode this is the whole control. On desktop the shell also binds
# loopback only while the setting is off (#859), so this is the second line:
# it covers the moment between saving the choice and the restart that applies
# it, and anything that starts the desktop backend on every interface.
@app.middleware("http")
async def network_gate(request: Request, call_next):
    if not get_allow_network():
        client_host = request.client.host if request.client else None
        if not _is_host_request(client_host):
            return PlainTextResponse(
                "StemDeck is not available on the network. Enable it in Settings on the host machine.",
                status_code=403,
            )
    return await call_next(request)


# Compress text on the way out. Registered last, so it is the outermost layer
# and sees the finished response -- including the headers the middleware above
# add. Only text is touched: see app/core/compression.py for why a range window
# of audio must not be.
app.add_middleware(
    TextGZipMiddleware,
    minimum_size=MINIMUM_SIZE,
    compresslevel=COMPRESS_LEVEL,
)


def _pin_static_mime_types() -> None:
    """Serve the frontend with correct content types regardless of the host.

    StaticFiles asks `mimetypes` for a type, and on Windows `mimetypes` reads
    HKEY_CLASSES_ROOT. Any program that ever registered `.js` as `text/plain`
    leaves it that way for everyone, so StemDeck would serve its own modules as
    plain text on that machine and nowhere else.

    Browsers enforce strict MIME checking on ES modules and refuse to execute
    one served as `text/plain`. Every module is then blocked, no listener is
    ever attached, and the app renders fully but responds to nothing: hover and
    typing still work because the engine does those itself (#617).

    Nothing in the response is wrong on a healthy machine, which is why this
    survives CI and every developer box. Pinning the handful of types the app
    actually serves costs nothing and removes the dependency on a registry
    StemDeck does not control.
    """
    for ext, ctype in (
        (".js", "text/javascript"),
        (".mjs", "text/javascript"),
        (".css", "text/css"),
        (".json", "application/json"),
        (".svg", "image/svg+xml"),
        (".wasm", "application/wasm"),
    ):
        mimetypes.add_type(ctype, ext)


_pin_static_mime_types()

app.include_router(router, prefix="/api")
app.mount("/", StaticFiles(directory=STATIC_DIR, html=True), name="static")

ensure_runtime_dirs()
restore_registry(JOBS_DIR)
# A stems move the last process did not finish (#1167 review): back on, with
# writes refused, or only its cleanup left, which the lifespan runs.
_PENDING_CLEANUP = resume_pending_move(JOBS_DIR)
