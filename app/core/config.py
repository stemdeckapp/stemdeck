import json
import logging
import os
import re
import shutil
import sys
from pathlib import Path

logger = logging.getLogger("stemdeck.config")


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    try:
        return int(raw) if raw else default
    except ValueError:
        return default


def _env_path(name: str, default: Path) -> Path:
    raw = os.environ.get(name, "").strip()
    return Path(raw).expanduser().resolve() if raw else default


def _env_path_opt(name: str) -> Path | None:
    """A path setting with no default: absent means the feature is off."""
    raw = os.environ.get(name, "").strip()
    return Path(raw).expanduser().resolve() if raw else None


# Why torch could not be loaded at the last probe, or None if it loaded (#730).
# Refreshed on every probe rather than decided once, so a repaired install
# clears it without a restart.
_torch_load_error: str | None = None


def torch_load_error() -> str | None:
    """The last probe's reason torch is installed but unusable, if any."""
    return _torch_load_error


def available_torch_devices() -> list[str]:
    """Compute devices this machine can actually use, best-first. CPU is always
    present; cuda/mps depend on the hardware + installed torch build. The
    Settings UI uses this to disable options that aren't available/detected so
    a user can't pick an impossible device."""
    global _torch_load_error
    devices: list[str] = []
    try:
        import torch

        if torch.cuda.is_available():
            devices.append("cuda")
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            devices.append("mps")
        _torch_load_error = None
    except ImportError:
        pass
    except Exception as exc:  # noqa: BLE001 -- any failure here must not stop the server
        # Installed but unloadable: on Windows a CUDA DLL left behind by a
        # half-reverted install raises OSError (WinError 127) from torch's own
        # DLL loader (#723). Catching only ImportError let that kill startup
        # and every /api/settings call. The server has to come up so it can
        # say what is wrong. Logged loudly once per distinct cause, because
        # separation cannot run on any device until torch is repaired, CPU
        # included, and a quiet fallback would hide exactly that.
        reason = f"{type(exc).__name__}: {exc}"
        if reason != _torch_load_error:
            logger.error("torch is installed but could not be loaded: %s", reason, exc_info=True)
        _torch_load_error = reason
    devices.append("cpu")
    return devices


def torch_gpu_backend(devices: list[str]) -> str | None:
    """What drives the "cuda" device in `devices` (an available_torch_devices()
    result): "cuda" for NVIDIA, "rocm" for AMD, None without one (#825).

    A ROCm build of torch serves an AMD GPU through the same torch.cuda API, so
    the device is "cuda" either way and every device setting, job record and
    worker stays as it is; only what the user is shown has to tell them apart.
    Read off the build (torch.version.hip is set on ROCm only), never by asking
    the card: GPU work belongs to the worker processes. Takes the probe's
    result rather than probing again."""
    if "cuda" not in devices:
        return None
    import torch

    return "rocm" if getattr(torch.version, "hip", None) else "cuda"


def detect_torch_device() -> str:
    """Best available Torch device for Demucs by hardware probe: cuda > mps >
    cpu. Apple Silicon needs the explicit MPS check -- demucs's CLI default is
    "cuda if available else cpu" and macOS has no CUDA, leaving the integrated
    GPU idle and processing 3-5x slower than necessary.

    User-facing device selection lives in app.core.settings (demucs_device,
    default "auto" -> this probe); the STEMDECK_DEMUCS_DEVICE env var seeds
    that setting's default so env-based deployments keep working."""
    return available_torch_devices()[0]


ROOT = Path(__file__).resolve().parent.parent.parent
STATIC_DIR = ROOT / "static"
# The click-sound presets (#805), defined once for the browser and the export
# renderer: app/pipeline/click_sounds.py parses the JSON block in this file.
CLICK_SOUNDS_TABLE = STATIC_DIR / "js" / "clickSounds.js"
# The isolated click track's name in the stems zip (#805). Never a stem name:
# asserted in app/api/stems.py, so the click cannot overwrite a stem's entry.
CLICK_STEM_NAME = "click"
STEM_NAMES: tuple[str, ...] = ("vocals", "drums", "bass", "guitar", "piano", "other")
# Produced only when a job opts into the lead/backing vocal split (best-effort,
# additive -- see app/pipeline/vocal_split.py). Kept out of STEM_NAMES itself:
# selected_stems defaults, the "Original" complement-track math, and the
# GET /api/config contract all assume "the 6 Demucs stems" and must not change
# just because a job happened to request this extra pass.
EXTRA_STEM_NAMES: tuple[str, ...] = ("lead_vocals", "backing_vocals")
JOB_ID_RE = re.compile(r"^[a-f0-9]{12}\Z")
# The file types an upload may be. A job keeps its upload as source<ext>.
UPLOAD_EXTS = frozenset((".mp3", ".wav", ".flac", ".mp4", ".m4a", ".ogg", ".opus"))


def _packaged_data_dir() -> Path | None:
    """The data folder of a desktop package, found without being told.

    The desktop shell always passes STEMDECK_DATA_DIR, so this only matters
    when the backend is started some other way: by hand, from a terminal, out
    of the package the shell would normally launch. That used to resolve
    DATA_DIR to `backend/` itself, so the backend read a settings.json that did
    not exist and ignored every choice the user had made in the app. Silent,
    and it made a directly-run backend a different application with the same
    files (#459).

    Keyed on the layout every package shares -- `<package>/backend/app` here,
    `<package>/data` beside it -- rather than on a marker file, because only
    the Windows package writes one. A source checkout has ROOT named for the
    repo and Docker has WORKDIR /app, so neither matches and neither changes.
    """
    if ROOT.name != "backend":
        return None
    candidate = ROOT.parent / "data"
    return candidate if candidate.is_dir() else None


# Runtime knobs -- env-backed so Docker / desktop packaging / local dev can
# tune without a code edit. STEMDECK_DATA_DIR is the portable app root for
# mutable runtime data; when unset, a package finds its own (above) and a plain
# dev checkout stays on the repo-local jobs/ folder.
_PACKAGED_DATA_DIR = _packaged_data_dir()
PORTABLE_DATA_DIR_ENABLED = bool(
    os.environ.get("STEMDECK_DATA_DIR", "").strip() or _PACKAGED_DATA_DIR
)
DATA_DIR = _env_path("STEMDECK_DATA_DIR", _PACKAGED_DATA_DIR or ROOT)


def _stored_dir(key: str) -> Path | None:
    """A folder the user picked in Settings (`jobs_dir`, `models_dir`), if any.

    Read straight out of settings.json rather than through app.core.settings,
    which imports this module -- and it has to happen here because JOBS_DIR and
    MODELS_DIR are bound at import time across the app. Any problem reading it
    falls through to the default: a library that quietly moves is far worse
    than one that ignores a corrupt preference.
    """
    try:
        raw = json.loads((DATA_DIR / "settings.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    value = raw.get(key) if isinstance(raw, dict) else None
    if not isinstance(value, str) or not value.strip():
        return None
    path = Path(value).expanduser()
    # Only honour a folder that is actually there. It existed when the user
    # picked it, so a missing one means the disk holding it is not mounted --
    # and ensure_runtime_dirs would otherwise happily mkdir it, which on macOS
    # creates a real directory at the mount point on the boot disk and can stop
    # the drive mounting under its own name later. Falling back to the default
    # leaves the folder findable again as soon as the disk is plugged in.
    return path if path.is_dir() else None


def _stored_jobs_dir() -> Path | None:
    """The stems location the user picked in Settings, if any."""
    return _stored_dir("jobs_dir")


# Where extracted stems live. Precedence, most explicit first:
#   1. STEMDECK_JOBS_DIR         -- a deployment that pinned it (Docker, Unraid,
#                                   CI, tests). Wins over everything: a mounted
#                                   volume is not the user's to relocate.
#   2. settings.json             -- what the user chose in Settings (#354).
#                                   Desktop only; the endpoint that writes it
#                                   refuses to run anywhere else.
#   3. STEMDECK_DEFAULT_JOBS_DIR -- the desktop shell's default
#                                   (~/Documents/StemDeck/jobs). Passed as a
#                                   default rather than a pin, so 2 can win.
#   4. DATA_DIR/jobs             -- portable default
#   5. <repo>/jobs               -- plain dev checkout
JOBS_DIR = _env_path(
    "STEMDECK_JOBS_DIR",
    _stored_jobs_dir()
    or _env_path(
        "STEMDECK_DEFAULT_JOBS_DIR",
        (DATA_DIR / "jobs") if PORTABLE_DATA_DIR_ENABLED else (ROOT / "jobs"),
    ),
)
CACHE_DIR = _env_path("STEMDECK_CACHE_DIR", DATA_DIR / "cache")
DOWNLOADS_DIR = _env_path("STEMDECK_DOWNLOADS_DIR", DATA_DIR / "downloads")
# Where model weights live (#1252). Precedence, most explicit first:
#   1. STEMDECK_MODELS_DIR -- a deployment that pinned it. Wins over everything,
#                             and Settings then offers no way to move it.
#   2. settings.json       -- what the user chose in Settings, Models
#                             (models_dir). Desktop only, like jobs_dir: the
#                             endpoint that writes it refuses to run anywhere
#                             else. A folder that is not there (a drive not
#                             plugged in) falls back to 3, never created.
#   3. DATA_DIR/models     -- the default.
# Bound at import time across the app, like JOBS_DIR, so a change takes effect
# on the next start: app/core/models_location.py refuses every write until then.
MODELS_DIR_PINNED = _env_path_opt("STEMDECK_MODELS_DIR")
_stored_models = None if MODELS_DIR_PINNED else _stored_dir("models_dir")
if _stored_models is not None and not _stored_models.is_absolute():
    # The setting is always written resolved, so a relative one was not
    # written by StemDeck, and relative to what would be a guess.
    _stored_models = None
# Whether MODELS_DIR is the user's own choice, which TORCH_HOME then follows
# (align_torch_home).
MODELS_DIR_CHOSEN = _stored_models is not None
MODELS_DIR = MODELS_DIR_PINNED or (
    _stored_models.resolve() if _stored_models is not None else DATA_DIR / "models"
)
# Free space a models move leaves on the new folder's drive beyond the copies
# (app/core/models_location.py). A drive filled to its last byte fails the next
# write of every program on it, StemDeck's own log and settings among them;
# this is more than those need, and small next to the models themselves.
MODELS_MOVE_SPACE_MARGIN = 200 * 1024 * 1024
LOGS_DIR = _env_path("STEMDECK_LOGS_DIR", DATA_DIR / "logs")
FFMPEG_DIR = _env_path("STEMDECK_FFMPEG_DIR", DATA_DIR / "ffmpeg")

# ── TLS, for server deployments ───────────────────────────────────────────────
#
# AudioWorklet -- and so transpose -- is a [SecureContext] API, which browsers
# grant to https:// and localhost and to nothing else. A phone on
# http://<lan-ip> therefore cannot have it, and there is no workaround worth
# shipping: driving the same DSP from a ScriptProcessorNode was measured
# dropping ~5% of the audio, audibly, because that node type is lossy on its
# own regardless of buffer size.
#
# Terminating TLS here costs nothing. uvicorn uses the stdlib `ssl` module, so
# no package is added, uv.lock does not change, and the desktop in-app updater
# is unaffected (see .claude/rules/desktop-update-gate.md). Generating a
# certificate would need a dependency and would hand every client a full-page
# browser warning, so StemDeck never does that: bring your own, from a reverse
# proxy, Tailscale Serve, or mkcert.
SSL_CERTFILE = _env_path_opt("STEMDECK_SSL_CERT")
SSL_KEYFILE = _env_path_opt("STEMDECK_SSL_KEY")
# The desktop app runs two listeners, not one: plain http on loopback for its
# own webview, and https on the LAN for phones. It needs both because the two
# have incompatible requirements -- the webview cannot be shown a certificate
# warning it has no way to click through, and a phone cannot have transpose
# without a secure origin. When this is set, app.main starts the second
# listener alongside the first; when it is not, there is only ever one server
# and TLS (if configured at all) belongs to whoever launched uvicorn.
HTTPS_PORT = _env_int("STEMDECK_HTTPS_PORT", 0) or None
# The address the desktop shell told uvicorn to bind: 127.0.0.1 while network
# access is off, 0.0.0.0 while it is on (#859). None when anything else
# started the server, which decides its own bind.
BIND_HOST = os.environ.get("STEMDECK_BIND_HOST", "").strip() or None


def _env_csv(name: str) -> tuple[str, ...]:
    """A comma-separated list setting, lowercased, blanks dropped."""
    raw = os.environ.get(name, "")
    return tuple(part.strip().lower() for part in raw.split(",") if part.strip())


# Extra names this server answers to, for the cross-site guard in
# app/core/csrf.py: the public name of a reverse proxy, a Docker service name, a
# Tailscale name. Host names only, a port is ignored; "*" accepts any Host.
# When set, the Host check is strict even with network access on (see csrf.py).
ALLOWED_HOSTS = _env_csv("STEMDECK_ALLOWED_HOSTS")
FFMPEG_BIN = _env_path(
    "STEMDECK_FFMPEG",
    FFMPEG_DIR / ("ffmpeg.exe" if sys.platform.startswith("win") else "ffmpeg"),
)
FFPROBE_BIN = _env_path(
    "STEMDECK_FFPROBE",
    FFMPEG_DIR / ("ffprobe.exe" if sys.platform.startswith("win") else "ffprobe"),
)
# Chromaprint's fpcalc, for fingerprinting when the FFmpeg in use has no
# chromaprint muxer (app/pipeline/fpcalc.py). The desktop shell downloads it
# beside FFmpeg on macOS and Linux; elsewhere it is looked for beside the FFmpeg
# in use, then on PATH.
FPCALC_BIN = _env_path(
    "STEMDECK_FPCALC",
    FFMPEG_DIR / ("fpcalc.exe" if sys.platform.startswith("win") else "fpcalc"),
)
# JavaScript runtime for yt-dlp's YouTube challenge solver (#432). Portable
# builds drop a binary here because nothing is on PATH in a portable install;
# Docker ships deno on PATH and source checkouts have whatever the developer
# installed, so both leave this directory absent and yt-dlp resolves its own.
JS_RUNTIME_DIR = _env_path("STEMDECK_JS_RUNTIME_DIR", DATA_DIR / "jsruntime")

# Ordered by yt-dlp's own JS challenge provider preference (deno 1000 >
# node 900 > quickjs 850), so a build that ships more than one still gets the
# solver yt-dlp would have picked itself.
_JS_RUNTIME_BINARIES = (("deno", "deno"), ("node", "node"), ("quickjs", "qjs"))


def _js_runtime_dirs() -> tuple[Path, ...]:
    """Where a bundled JS runtime can live, in priority order.

    Two layouts, because the packages are not built the same way. Windows and
    Linux stage a whole tree and put the binary in `data/jsruntime`, which is
    JS_RUNTIME_DIR's default. macOS downloads a runtime pack and keeps its own
    data directory in ~/Library/Application Support, so the binary rides in the
    pack next to `backend/` instead.

    Checking both here rather than setting an env var from the desktop shell
    keeps this a Python-side fact that can be tested, instead of a contract
    split across two languages that only breaks on one platform.
    """
    dirs = [JS_RUNTIME_DIR]
    # app/core/config.py -> app/core -> app -> backend/ (or the repo root).
    backend_root = Path(__file__).resolve().parents[2]
    dirs.append(backend_root / "jsruntime")
    dirs.append(backend_root.parent / "jsruntime")
    seen: set[Path] = set()
    return tuple(d for d in dirs if not (d in seen or seen.add(d)))  # type: ignore[func-returns-value]


def bundled_js_runtime() -> tuple[str, Path] | None:
    """The JS runtime shipped with this install, as (yt-dlp name, path).

    None when nothing is bundled, which is the normal case outside a packaged
    build -- yt-dlp then falls back to its own PATH lookup, which is how Docker
    finds the deno it ships. Never raises: a missing or unreadable directory
    just means "not bundled".
    """
    suffix = ".exe" if sys.platform.startswith("win") else ""
    for directory in _js_runtime_dirs():
        try:
            if not directory.is_dir():
                continue
            for name, stem in _JS_RUNTIME_BINARIES:
                exe = directory / f"{stem}{suffix}"
                if exe.is_file():
                    return name, exe
        except OSError:
            continue
    return None


def js_solver_available() -> bool:
    """Whether anything on this machine could run YouTube's challenge solver.

    Used to explain a failure, never to gate one: yt-dlp does its own runtime
    discovery and this is only a best-effort mirror of it. A false positive
    just means the user gets the generic error instead of the specific one.
    """
    if bundled_js_runtime() is not None:
        return True
    return any(shutil.which(exe) for _, exe in _JS_RUNTIME_BINARIES)


DEMUCS_MODEL = os.environ.get("STEMDECK_DEMUCS_MODEL", "htdemucs_6s").strip() or "htdemucs_6s"
MAX_DURATION_SEC = max(60, _env_int("STEMDECK_MAX_DURATION_SEC", 1200))  # 20 min default
# Largest file one upload may carry, in MB. The default of the Max file size
# setting; the setting is clamped to 50 MB .. 2 GB (app/core/settings.py).
MAX_UPLOAD_MB = max(50, _env_int("STEMDECK_MAX_UPLOAD_MB", 400))
JOB_TTL_SECONDS = max(300, _env_int("STEMDECK_JOB_TTL_SECONDS", 24 * 3600))  # 24 h default
# The library list keeps each song's files-present answer until its stems
# folder changes (#976), keyed on the folder's modification time. A folder
# changed more recently than this is never trusted, because a filesystem that
# keeps times coarsely could leave the time unchanged by a change in the same
# tick. FAT keeps two seconds, so this never goes below that.
_LIBRARY_RACY_WINDOW_FLOOR_MS = 2000


def _library_racy_window_ns() -> int:
    """STEMDECK_LIBRARY_RACY_WINDOW_MS, raised to the floor with a warning
    when set below it: a smaller window would trust a folder time that a
    coarse filesystem has not moved yet. Read once, at import."""
    window_ms = _env_int("STEMDECK_LIBRARY_RACY_WINDOW_MS", 3000)
    if window_ms < _LIBRARY_RACY_WINDOW_FLOOR_MS:
        logger.warning(
            "STEMDECK_LIBRARY_RACY_WINDOW_MS=%d is below the %d ms floor; using %d ms",
            window_ms,
            _LIBRARY_RACY_WINDOW_FLOOR_MS,
            _LIBRARY_RACY_WINDOW_FLOOR_MS,
        )
        window_ms = _LIBRARY_RACY_WINDOW_FLOOR_MS
    return window_ms * 1_000_000


LIBRARY_RACY_WINDOW_NS = _library_racy_window_ns()
# TTL for quarantined failed-job dirs (jobs/failed/<id>, kept for diagnostics).
# Swept unconditionally -- even deployments with a persistent library must not
# accumulate failure evidence forever.
FAILED_TTL_SECONDS = max(3600, _env_int("STEMDECK_FAILED_TTL_SECONDS", 7 * 24 * 3600))  # 7 d
# How long an export cache temp must have gone unwritten before the startup
# sweep takes it. A second server that shares the cache folder (one started
# with only STEMDECK_JOBS_DIR changed) may be writing it; an orphan is older.
CACHE_TEMP_MIN_AGE_SECONDS = 600
# Depth of the import queue: jobs waiting for their turn, not counting the one
# running. Counted separately by kind, because the two cost wildly different
# things. A queued upload holds its source file on disk for the whole wait, so
# 20 of them is already an 8 GB worst case. A queued URL holds nothing at all --
# it downloads when its turn comes -- so the only real cost is a registry
# record, and a 50-track playlist should not have to be imported in batches.
MAX_PENDING_UPLOAD_JOBS = max(1, min(200, _env_int("STEMDECK_MAX_PENDING_JOBS", 20)))
MAX_PENDING_URL_JOBS = max(1, min(500, _env_int("STEMDECK_MAX_PENDING_URL_JOBS", 200)))
# Ceiling on how much of a playlist one import may expand to. Enforced twice:
# as yt-dlp's playlistend so nothing beyond it is ever fetched, and again after
# normalization. Unrelated to MAX_PENDING_JOBS, which bounds the queue itself --
# a playlist larger than the queue has room for fills what it can and says so.
PLAYLIST_MAX_ITEMS = max(1, min(200, _env_int("STEMDECK_PLAYLIST_MAX_ITEMS", 50)))
# Old songs waiting for their loudness to be measured again (api/jobs.py), at up
# to TIMEOUT_ANALYZE each. One opened past this is measured on a later open.
LOUDNESS_UPGRADE_QUEUE_MAX = 8
TIMEOUT_FFMPEG = _env_int("STEMDECK_TIMEOUT_FFMPEG", 300)
TIMEOUT_ANALYZE = _env_int("STEMDECK_TIMEOUT_ANALYZE", 120)
TIMEOUT_DEMUCS_STALL = _env_int("STEMDECK_TIMEOUT_DEMUCS_STALL", 1800)
# The separation model's first download (#125). A network that opens the
# connection and then sends nothing used to hold the first Split for the whole
# 30-minute stall limit above. A read gives up after this many seconds without
# a byte, the file is tried this many times with these pauses between tries,
# and a worker silent this long while it downloads is stopped. The worker says
# each failed try on stderr, which resets that limit, so its own error, which
# names the file and the folder, usually arrives first; when the limit fires
# instead (a host whose addresses each swallow the connection, say), the job's
# error names them too.
TIMEOUT_MODEL_DOWNLOAD_READ = max(1, _env_int("STEMDECK_TIMEOUT_MODEL_DOWNLOAD_READ", 30))
MODEL_DOWNLOAD_ATTEMPTS = max(1, _env_int("STEMDECK_MODEL_DOWNLOAD_ATTEMPTS", 3))
MODEL_DOWNLOAD_BACKOFF = (2, 5)
# Settings > Models' Download button (app/core/model_get.py): its process is
# stopped after this many seconds without a line from it. A download says
# its bytes every half second while they come, and gives up by
# itself after TIMEOUT_MODEL_DOWNLOAD_READ seconds without one, tried
# MODEL_DOWNLOAD_ATTEMPTS times on two hosts at most (the mirror, then the
# original): about 200 s with the defaults, well inside this.
TIMEOUT_MODEL_GET_STALL = max(60, _env_int("STEMDECK_TIMEOUT_MODEL_GET_STALL", 300))
_MODEL_MIRROR_DEFAULT = "https://files.stemdeck.app"


def parse_model_mirror(raw: str | None) -> str | None:
    """The base address of the model mirror (app/core/model_download.py), or
    None for no mirror. Unset means the default mirror; an empty value turns
    the mirror off. Only an https address with a host and no user name,
    password, query or fragment is used: anything else is refused with a
    warning and the mirror is off, so a mistyped setting never sends a
    download somewhere unverified by TLS. The files are checked against their
    full SHA-256 either way; https keeps who answers honest too."""
    if raw is None:
        return _MODEL_MIRROR_DEFAULT
    raw = raw.strip()
    if not raw:
        return None
    from urllib.parse import urlsplit

    try:
        parts = urlsplit(raw)
        port_ok = parts.port is None or 0 < parts.port < 65536
    except ValueError:
        parts, port_ok = None, False
    if (
        parts is None
        or not port_ok
        or parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or "?" in raw
        or "#" in raw
        or any(seg in (".", "..") for seg in parts.path.split("/"))
        or "\\" in raw
        or any(ch.isspace() for ch in raw)
    ):
        logger.warning("STEMDECK_MODEL_MIRROR is not an https address; the model mirror is off")
        return None
    return raw.rstrip("/")


# Where the separation model is fetched from first (app/core/model_download.py),
# before its original host. Read once, at import, like every setting here.
MODEL_MIRROR = parse_model_mirror(os.environ.get("STEMDECK_MODEL_MIRROR"))
TIMEOUT_MODEL_STALL = max(1, _env_int("STEMDECK_TIMEOUT_MODEL_STALL", 120))
# Minutes with no separation or analysis running before the idle Demucs
# worker is stopped and the beat model dropped (#975); 0 never unloads. The worker exists to skip a model
# load per job (#309), so this trades memory for the next job's start: measured
# on an RTX 3080, 2026-11-05, a 3 min 53 s song: the idle CUDA worker held
# 1.93 GB of RAM and 1.11 GB of VRAM (CPU worker: 1.46 GB of RAM), and the
# first separation after an unload took 5.8 s longer (9.9 s against 15.7 s).
# Ten minutes keeps a run of imports warm and gives the memory back once the
# user has stopped. The Settings value wins over the environment.
IDLE_UNLOAD_MINUTES_MAX = 1440


def _env_idle_unload_minutes() -> int:
    return max(0, min(IDLE_UNLOAD_MINUTES_MAX, _env_int("STEMDECK_IDLE_UNLOAD_MINUTES", 10)))


IDLE_UNLOAD_MINUTES = _env_idle_unload_minutes()
# How often the idle timer looks. An unload lands at most this late.
IDLE_UNLOAD_CHECK_SEC = 30
# Automatic functional-section analysis. Inference stays on CPU because the
# persistent Demucs worker deliberately keeps its model resident on the chosen
# accelerator between jobs; loading a second model beside it would make VRAM
# use depend on GPU size and the preceding job. The ensemble name remains
# configurable for deployments evaluating a different compatible checkpoint.
SECTION_MODEL = os.environ.get("STEMDECK_SECTION_MODEL", "harmonix-all").strip() or "harmonix-all"
TIMEOUT_SECTIONS = max(60, _env_int("STEMDECK_TIMEOUT_SECTIONS", 30 * 60))
TIMEOUT_SECTIONS_STALL = max(30, _env_int("STEMDECK_TIMEOUT_SECTIONS_STALL", 120))
# Conservative evidence gates for the section refiner. The first real-song
# diagnostic found that the upstream decoder emitted 13 Come As You Are spans
# but our equal-label merge hid six boundaries. It also found a suppressed
# 0.059 activation inside the intro with only 0.18 embedding novelty. Requiring
# 0.05 activation and 0.35 novelty preserves strong independent evidence
# without turning each instrumental entrance into a new functional section.
SECTION_REFINEMENT_GRID_MIN_CONFIDENCE = 70
SECTION_REFINEMENT_BEAT_SNAP_SECONDS = 0.12
SECTION_REFINEMENT_MIN_ACTIVATION = 0.05
SECTION_REFINEMENT_MIN_NOVELTY = 0.35
SECTION_REFINEMENT_NOVELTY_WINDOW_SECONDS = 8.0
SECTION_REFINEMENT_MIN_SEGMENT_SECONDS = 6.0
# The test track's disputed 49.85-65.89 span had a 0.045 Verse/Chorus margin,
# while the surrounding accepted semantic spans were at least 0.10. A weak
# tie becomes neutral Part rather than a confidently wrong functional label.
SECTION_REFINEMENT_MIN_LABEL_MARGIN = 0.08
SECTION_REFINEMENT_RECURRENCE_SIMILARITY = 0.85
SECTION_REFINEMENT_RECURRENCE_LABEL_MARGIN = 0.25
# On-demand lead/backing vocal split (#275). UVR-MDX-NET Karaoke 2 is an
# officially-distributed UVR-project model (MIT + credit-to-UVR per the
# audio-separator README) -- the default. STEMDECK_KARAOKE_MODEL lets a
# deployment swap the checkpoint (e.g. to a roformer model) without a code
# change; see docs/models.md for the license audit behind this default.
VOCAL_SPLIT_MODEL = os.environ.get("STEMDECK_KARAOKE_MODEL", "").strip() or "UVR_MDXNET_KARA_2.onnx"
# The default Karaoke 2 file, pinned for Settings > Models' Download button
# (app/core/model_get.py): the address audio-separator fetches it from (its
# public_model_repo_url_prefix in Separator.download_model_files, 0.44.5),
# and its size and SHA-256, measured 2026-11-26 on that download. GitHub
# publishes no digest for the asset; the bytes are the UVR-published model:
# the MD5 audio-separator identifies a model by (of its last 10,240,000
# bytes), 1d64a6d2c30f709b8c9b4ce1366d96ee, is the Karaoke entry of UVR's own
# mdx_model_data/model_data_new.json, and the size is the asset's in the
# releases API.
KARAOKE_2_URL = (
    "https://github.com/TRvlvr/model_repo/releases/download/all_public_uvr_models/"
    "UVR_MDXNET_KARA_2.onnx"
)
KARAOKE_2_SHA256 = "bf32e15105a09c0f7dddd2b67346146334d6f3ecb399ed7638eba2ab07cbf5f4"
KARAOKE_2_SIZE = 52_786_726
# A first run downloads the checkpoint (hundreds of MB); generous default so a
# slow connection isn't mistaken for a stall.
TIMEOUT_VOCAL_SPLIT = _env_int("STEMDECK_TIMEOUT_VOCAL_SPLIT", 1800)
# How often the split's stall watchdog looks. Coarse on purpose: the timeout
# above is half an hour.
VOCAL_SPLIT_WATCHDOG_POLL_SEC = 30
# Beat-grid stage decodes the whole drums stem (not the 180 s analyze window),
# so it gets its own, larger budget.
TIMEOUT_BEATGRID = _env_int("STEMDECK_TIMEOUT_BEATGRID", 300)

# Recorded takes (docs: audio capture). A take is a folder under
# jobs/<job_id>/takes/<take_id>/ and lives and dies with the job folder.
TAKE_ID_RE = re.compile(r"^t[0-9a-f]{8}\Z")
TAKES_DIRNAME = "takes"
# One job can hold this many takes, finished or not. A bound on disk use by a
# client that creates takes in a loop, not a musical limit.
TAKE_MAX_PER_JOB = 50
# Recording tracks (DAW-style): a track is one mixer lane that owns takes and
# plays its active one. Stored in takes/tracks.json beside the take folders.
TRACK_ID_RE = re.compile(r"^k[0-9a-f]{8}\Z")
TRACKS_FILE = "tracks.json"
TRACK_MAX_PER_JOB = 32
# A video take's filmstrip (GET .../takes/{id}/filmstrip): one sprite of
# frames, this tall, at most this many, from ffmpeg within this long.
FILMSTRIP_FRAME_HEIGHT = 72
FILMSTRIP_MAX_FRAMES = 240
TIMEOUT_FILMSTRIP = _env_int("STEMDECK_TIMEOUT_FILMSTRIP", 120)
# A part body is capped by the 4 MB JSON body middleware in app/main.py; the
# route checks the same number while it streams the body, because the header
# can be absent or wrong.
TAKE_PART_MAX_BYTES = 4 * 1024 * 1024
TAKE_MAX_SEQ = 100_000
# Total size per kind is bounded by the song: its duration plus this much
# slack (count-in, pickup notes, a late Stop), at the largest capture format.
TAKE_SLACK_SEC = 120
TAKE_AUDIO_MAX_BYTES_PER_SEC = 48000 * 2 * 4  # float32 stereo at 48 kHz
TAKE_CAMERA_MAX_BYTES_PER_SEC = 20_000_000 // 8  # 20 Mbit/s, 2.5x the 8 Mbit/s recorder

# Effects chain prints (Advanced mode, static/js/fx/fxPrint.js): the browser
# renders a lane through its effects chain and uploads it, in parts under the
# 4 MB body limit, and the export uses it in place of the stem. Stored in the
# cache folder, never the jobs folder: a print is derived and can be made again.
FX_PRINT_PART_MAX_BYTES = 4 * 1024 * 1024
FX_PRINT_MAX_SEQ = 2_000
# A print is the lane's length plus the chain's tail, capped at this many
# seconds (TAIL_CAP_SEC in static/js/fx/chainModel.js), plus one second of
# slack for rounding.
FX_PRINT_TAIL_MAX_SEC = 4
FX_PRINT_SLACK_SEC = 1
# The chain key the browser sends (chainModel.canonicalChain): eight pedals
# of a dozen controls each fit in well under this.
FX_PRINT_CHAIN_MAX_CHARS = 8192
# The print folder's budget, oldest first. A five minute stereo print is about
# 80 MB at 24 bits.
FX_PRINT_CACHE_MAX_FILES = 40
FX_PRINT_CACHE_MAX_BYTES = 3 * 1024 * 1024 * 1024
# An upload that never finished is removed after this long.
FX_PRINT_SESSION_TTL_SEC = 3600
# Streamer Mode's recorder asks for at most 70% of that (recordModel.js
# BITRATE_MAX), so a busy scene's overshoot still fits.
# A take render's output: the canvas's short side for each size it offers.
# No 4K (the maintainer's decision): a 1080p camera only gets bigger, at a
# large cost in encode time and memory.
CANVAS_SHORT_SIDES = {"720": 720, "1080": 1080}
# The click's level in a take render: the export's default (stems.py).
RENDER_CLICK_GAIN = 0.6
# A backing track without one stem (app/pipeline/backing.py): a sum of five
# WAVs, seconds for a song; the ceiling only guards a stuck disk.
TIMEOUT_BACKING = _env_int("STEMDECK_TIMEOUT_BACKING", 120)

# How a finished song's stems are kept on disk (#783, #1178): "wav" (16-bit
# PCM, as separated), "mp3" (CBR libmp3lame at one of STEM_MP3_KBPS_CHOICES)
# or "opus" (libopus at STEM_OPUS_KBPS, in Ogg: app/core/stem_files.py says
# why that container). The default for an install with no saved choice and no
# env var: (format, MP3 bitrate). One line to change. 128 kbps is the
# maintainer's choice: stems summed again in the mixer carry the coding noise
# of each one. MP3 stays the default because a REAPER project from the stems
# zip (reaper=1) could not be verified to read .opus files (#1178). Opus at
# 96 kbps sounds as good as MP3 at 128 kbps with files about a quarter smaller;
# it is a choice in Settings.
DEFAULT_STEM_STORAGE: tuple[str, int] = ("mp3", 128)
STEM_FORMAT_CHOICES: tuple[str, ...] = ("wav", "mp3", "opus")
STEM_MP3_KBPS_CHOICES: tuple[int, ...] = (128, 192, 256)
# One Opus rate, not a choice: 96 kbps stereo is where Opus is transparent on
# music for most listeners, and a stem library gains nothing from more.
STEM_OPUS_KBPS = 96
# An Opus song on an FFmpeg without libopus is stored as MP3 at this rate
# instead (the default MP3 bitrate above), and the log says so once.
STEM_OPUS_FALLBACK_MP3_KBPS = 128
# A browser that cannot decode Ogg Opus (app/core/stem_files.py) is served
# each stem as a WAV decoded on the server, kept in the cache folder: a
# derived file that can be made again. Oldest first past either limit. A
# five minute stereo stem is about 106 MB as 32-bit float.
STEM_DECODE_CACHE_MAX_FILES = 64
STEM_DECODE_CACHE_MAX_BYTES = 4 * 1024 * 1024 * 1024
# The MP3 or Opus step at the end of the pipeline (app/pipeline/stem_storage.py): one
# ffmpeg per stem, a few seconds each. Terminated when ffmpeg is silent this
# long; the song then keeps its WAVs.
TIMEOUT_STEM_TRANSCODE_STALL = _env_int("STEMDECK_TIMEOUT_STEM_TRANSCODE_STALL", 120)
# Video render of a take (libx264 + AAC). Slower than any audio export: a
# 5-minute 1080p30 encode runs about 1x to 3x realtime on a desktop CPU, and a
# small NAS or laptop CPU can be several times slower than realtime. Bounded by
# this many seconds per second of video, within the floor and the ceiling (the
# floor wins): a flat bound cut a long take short on a slow CPU.
TIMEOUT_VIDEO_RENDER = _env_int("STEMDECK_TIMEOUT_VIDEO_RENDER", 3600)
TIMEOUT_RENDER_MAX = _env_int("STEMDECK_TIMEOUT_RENDER_MAX", 6 * 3600)
VIDEO_RENDER_SEC_PER_SEC = 6.0

# The DaVinci Resolve package of a Performance take (app/pipeline/resolve_package.py,
# app/pipeline/resolve_timeline.py): the picture, the take and the song as
# separate files on one timeline.
# 48 kHz: a whole number of samples in every frame at 24, 30 and 60 fps (2000,
# 1600 and 800), so every audio file ends on the same frame as the picture.
RESOLVE_AUDIO_RATE = 48000
# The picture's quality. Lower than the MP4's 20 (better), because an editor
# encodes it again.
RESOLVE_VIDEO_CRF = 18
# Free space a package needs before it starts, as a multiple of its estimate:
# the media files and the .otioz that holds them are on disk at the same time.
RESOLVE_FREE_SPACE_FACTOR = 2.2
# The estimate's picture, in bits per pixel per frame: a high guess for H.264 at
# CRF 18 of a camera picture (the MP4's GPU cap is 0.5, its CRF 20 is far under).
RESOLVE_VIDEO_EST_BITS_PER_PIXEL = 0.2
# A package over this needs ZIP64 inside the .otioz. Whether DaVinci Resolve
# reads ZIP64 is not verified, so the page says so when such an export is saved.
RESOLVE_ZIP64_BYTES = 4 * 1024**3
# Each audio file is one ffmpeg run (cut, EQ, key, gain, mix, 48 kHz): bounded
# by this many seconds per second of song, never under TIMEOUT_FFMPEG.
RESOLVE_AUDIO_SEC_PER_SEC = 4.0

# The take render's hardware (GPU) H.264 encoders (app/pipeline/video_encoder.py).
# libx264 stays the default and the fallback for every failure. h264_mf
# (Windows Media Foundation) is deliberately absent: it refused 4K on the test
# machine and has no constant-quality mode.
VIDEO_CPU_ENCODER = "libx264"
VIDEO_GPU_ENCODERS = ("h264_nvenc", "h264_qsv", "h264_amf", "h264_vaapi", "h264_videotoolbox")
# The setting's values: "auto" tries the GPU encoders, "cpu" never does, an
# encoder name tries only that one.
VIDEO_ENCODER_CHOICES = ("auto", "cpu", *VIDEO_GPU_ENCODERS)


def _env_choice(name: str, choices: tuple[str, ...]) -> str:
    """An env value from a fixed list, lowercased; "" when unset or unknown."""
    raw = os.environ.get(name, "").strip().lower()
    return raw if raw in choices else ""


# STEMDECK_VIDEO_ENCODER=cpu is the kill switch: it wins over the setting.
# Any other choice ("auto", an encoder name) also wins; "" leaves the setting.
VIDEO_ENCODER_OVERRIDE = _env_choice("STEMDECK_VIDEO_ENCODER", VIDEO_ENCODER_CHOICES)


def _env_render_node(name: str) -> str:
    """A DRM render node from the env ("renderD129" or "/dev/dri/renderD129")
    as its full path; "" when unset. Anything else is ignored with a warning,
    so a typo never reaches an ffmpeg command."""
    raw = os.environ.get(name, "").strip()
    if not raw:
        return ""
    match = re.fullmatch(r"(?:/dev/dri/)?(renderD[0-9]+)", raw)
    if match is None:
        logger.warning(
            "%s=%r is not a render node such as renderD128 or /dev/dri/renderD128; ignored",
            name,
            raw[:64],
        )
        return ""
    return f"/dev/dri/{match.group(1)}"


# h264_vaapi tries every /dev/dri/renderD* node in number order and uses the
# first whose test encode passes (#995: on a hybrid-GPU machine the first node
# can be the one without a working encoder). STEMDECK_VAAPI_DEVICE pins it to
# one node instead, with no other node tried; that node missing means no VAAPI.
VAAPI_DEVICE_OVERRIDE = _env_render_node("STEMDECK_VAAPI_DEVICE")

# A probe is a real 2 s encode of a test picture at the render's size and rate.
VIDEO_ENCODER_PROBE_SEC = 2
TIMEOUT_VIDEO_ENCODER_PROBE = _env_int("STEMDECK_TIMEOUT_VIDEO_ENCODER_PROBE", 20)
# `ffmpeg -encoders` for the audio export capabilities (app/pipeline/
# audio_encoders.py). Runs once per ffmpeg binary and returns in well under a
# second; the bound only matters for an ffmpeg that hangs.
TIMEOUT_AUDIO_ENCODER_LIST = _env_int("STEMDECK_TIMEOUT_AUDIO_ENCODER_LIST", 15)
# `ffmpeg -filters`, asked once per ffmpeg binary whether it has rubberband,
# which a transposed export needs (app/pipeline/audio_encoders.py, #858).
TIMEOUT_AUDIO_FILTER_LIST = _env_int("STEMDECK_TIMEOUT_AUDIO_FILTER_LIST", 15)
# `nvidia-smi`, asked why separation runs on the CPU (app/core/device_reason.py,
# #247). About 0.2 s on an RTX 3080; the first call can take seconds while an
# Optimus laptop wakes its GPU. The answer is kept for NVIDIA_SMI_TTL_SEC, since
# Settings asks on every open and a GPU does not come and go within minutes.
TIMEOUT_NVIDIA_SMI = _env_int("STEMDECK_TIMEOUT_NVIDIA_SMI", 10)
NVIDIA_SMI_TTL_SEC = 300
# A failed nvidia-smi run keeps the last good answer: one timeout must not
# read as "the GPU is gone", which changes the separation recommendation and
# makes a saved speed test stale. Only this many failures in a row clear it.
NVIDIA_SMI_MAX_FAILURES = 3

# The hardware speed test (Settings, Separation; app/core/speed_test.py).
# One device's measuring subprocess is stopped after this many seconds in
# all, or after this many with no line from it (it prints one at least every
# timed run: about 6 s on a CPU at the registry's speed).
TIMEOUT_SPEED_TEST_DEVICE = max(30, _env_int("STEMDECK_TIMEOUT_SPEED_TEST_DEVICE", 180))
TIMEOUT_SPEED_TEST_STALL = max(10, _env_int("STEMDECK_TIMEOUT_SPEED_TEST_STALL", 90))
# How long a stopped subprocess gets to exit before it, and every process it
# started, is killed.
SPEED_TEST_KILL_WAIT_SEC = max(1, _env_int("STEMDECK_SPEED_TEST_KILL_WAIT_SEC", 5))
# The disk test writes one file of this many MiB into the jobs folder, synced,
# and is given up on (reported as "timeout") after this many seconds: a dead
# network share must not hold the test, and the pipeline lock with it.
SPEED_TEST_DISK_MIB = max(1, min(1024, _env_int("STEMDECK_SPEED_TEST_DISK_MIB", 128)))
TIMEOUT_SPEED_TEST_DISK = max(5, _env_int("STEMDECK_TIMEOUT_SPEED_TEST_DISK", 60))
# Skipped when the jobs folder has less free space than this, in MiB.
SPEED_TEST_DISK_MIN_FREE_MIB = max(1, _env_int("STEMDECK_SPEED_TEST_DISK_MIN_FREE_MIB", 512))
# Under this write speed, in MiB/s, the folder is flagged slow: likely a
# network share or a spinning drive.
SPEED_TEST_DISK_SLOW_MB_S = max(1, _env_int("STEMDECK_SPEED_TEST_DISK_SLOW_MB_S", 40))
# A Demucs model other than htdemucs_6s is measured for real only when it is
# downloaded and its warm-up and timed runs are expected to take at most this
# many seconds; otherwise it is estimated.
SPEED_TEST_REAL_MEASURE_MAX_SEC = max(0, _env_int("STEMDECK_SPEED_TEST_REAL_MEASURE_MAX_SEC", 40))

# My models (Settings, Separation; app/core/user_models.py): separation models
# the user adds from a Hugging Face link or from two files on disk. An id is
# "user_" and 12 hex, random, so the same file can be added again after a
# removal; a second copy of a file already there is found by its SHA-256.
USER_MODEL_ID_RE = re.compile(r"^user_[a-f0-9]{12}\Z")
# The model file's limit: 2 GiB, enforced while the bytes arrive, not only
# from a header that could lie.
MAX_USER_MODEL_BYTES = 2 * 1024**3
# The config file's limit. Real RoFormer configs are a few KiB.
MAX_USER_MODEL_CONFIG_BYTES = 256 * 1024
# How many models the list holds, refused and checking ones included.
MAX_USER_MODELS = 12
# The parameter limit, checked from the config before any model is built. A
# 2 GiB fp16 file can hold about a billion parameters, so the file limit alone
# does not bound the memory a model takes. Kim's vocal model has 228 M.
MAX_USER_MODEL_PARAMS = 500_000_000
# Free space a new model needs beyond twice its size under the models folder.
USER_MODEL_DISK_MARGIN_BYTES = 512 * 1024 * 1024
# The test run of a new model (app/pipeline/user_model_check_worker.py): on
# the CPU, on a clip of this many seconds, stopped after this many seconds in
# all or after this many with no line from it.
USER_MODEL_CHECK_CLIP_SEC = 3.0
TIMEOUT_USER_MODEL_CHECK = max(30, _env_int("STEMDECK_TIMEOUT_USER_MODEL_CHECK", 180))
TIMEOUT_USER_MODEL_CHECK_STALL = max(10, _env_int("STEMDECK_TIMEOUT_USER_MODEL_CHECK_STALL", 60))
# The address-space limit of that test run on Linux and macOS, so a model that
# would take the machine's memory fails on its own. Windows has no equivalent;
# the parameter limit above is the guard there.
USER_MODEL_CHECK_MEMORY_BYTES = 6 * 1024**3
# What a Hugging Face model's page answers with: read up to this many bytes.
HF_API_MAX_BYTES = 2 * 1024 * 1024
# How long a probe result is trusted. A pass for a week, a failure for a day (a
# driver installed today is tried tomorrow, or at once with Test encoders), a
# timeout or a busy device for ten minutes (never as a lasting answer).
VIDEO_ENCODER_PASS_TTL_SEC = 7 * 24 * 3600
VIDEO_ENCODER_FAIL_TTL_SEC = 24 * 3600
VIDEO_ENCODER_RETRY_SEC = 600
# Failed GPU renders before that encoder is left alone until the next start.
VIDEO_ENCODER_MAX_FAILURES = 2
# A GPU render whose progress has not moved for this long is stopped and made
# again on the CPU (a hung driver never ends on its own).
TIMEOUT_VIDEO_GPU_STALL = _env_int("STEMDECK_TIMEOUT_VIDEO_GPU_STALL", 60)
# The check of a GPU file: a full decode, bounded by this floor or this many
# seconds per second of video, whichever is longer.
TIMEOUT_VIDEO_VALIDATE_MIN = _env_int("STEMDECK_TIMEOUT_VIDEO_VALIDATE", 120)
VIDEO_VALIDATE_SEC_PER_SEC = 1.0
VIDEO_VALIDATE_DURATION_TOL_SEC = 0.5
# The Settings "Test encoders" run: every candidate at 1080p30 and 4K30,
# stopped when this much time has gone.
VIDEO_ENCODER_TEST_BUDGET_SEC = 150
# The GPU encoders' bitrate ceiling, in bits per pixel per frame (31 Mbps at
# 1080p30, 124 Mbps at 4K30). Measured on the RTX 3080: NVENC at cq 19 spent
# 0.5 to 0.9 Mbps on a real 1080p scene take (libx264 crf 20: 0.34) with a
# higher SSIM, and on pure noise topped out near 35 Mbps whatever the cap, so
# the cap only guards a runaway file.
VIDEO_GPU_MAX_BITS_PER_PIXEL = 0.5

# Ceilings of the limiter at the end of every mixdown (export clipping fix).
# Stems summed at unity measured +0.9 dBFS with 77 clipped samples on a real
# song (docs/plans 01-mastering 3.3).
#
# Lossless exports (WAV, FLAC): a sample-peak limit at -1 dBFS, idle and
# bit-identical below it. Measured on two real songs with +6 dB boosts, a
# hot take, transpose and click: sample peak -1.0 dBFS, true peak -0.6 dBTP
# at worst, no sample at full scale, also after resampling to 48 kHz.
EXPORT_LIMIT_DBFS = -1.0
# Lossy exports (MP3, OGG, the AAC in an MP4): the encoder adds peak on top
# of its input (MP3 measured +0.7 dB in the same document, 4.1), so the
# limit is a true-peak one (4x oversampled) and lower. Measured on the same
# songs: decoded peaks -0.9 to -1.3 dBTP, where the -1 dBFS sample limit
# left -0.4 dBTP for MP3 and OGG and +0.4 dBFS (clipped) for AAC.
EXPORT_LIMIT_LOSSY_DBTP = -1.5

# Every loudness meter (ffmpeg's ebur128) is run with this framelog level.
# Without one, ebur128 logs a line per 100 ms frame at "info". "verbose" moves
# those lines below ffmpeg's default "info" level, so only the summary and any
# printed metadata reach stderr. Not "quiet": ffmpeg 6.1 knows that value but
# 5.1 (Debian 12, the oldest StemDeck runs on: MIN_FFMPEG_VERSION in
# app/pipeline/audio_encoders.py) does not, and it rejects the whole filter
# graph, so nothing is measured at all.
EBUR128_FRAMELOG = "verbose"

# Reading an upload's tags (artist, title, album, lyrics) with ffprobe for the
# Lyrics tab and the artist box (#699). Tags are a nicety, so a probe that
# takes longer than this is abandoned and the upload goes ahead without them.
TIMEOUT_PROBE_TAGS = _env_int("STEMDECK_TIMEOUT_PROBE_TAGS", 15)
# Looking up a finished link's tags after the fact, for tracks imported before
# tags were read: one yt-dlp metadata request (two if YouTube's bot check sends
# it back for cookies), no download. Past this the lookup answers "nothing
# found" rather than keep the page waiting.
TIMEOUT_FETCH_TAGS = _env_int("STEMDECK_TIMEOUT_FETCH_TAGS", 45)
# Caps on what a tag may carry into the job record, which is rewritten whole
# on every save: a name longer than this is not a name, and a lyrics tag
# longer than this is not lyrics.
AUDIO_TAG_MAX_CHARS = 300
AUDIO_TAG_LYRICS_MAX_CHARS = 20000
# The longest name a person may give a track in the library (PATCH
# .../title), counted in characters (code points) after cleaning.
# static/js/trackName.js holds the same number: the dialog refuses what the
# server would. A name the track already has may be longer (an upload's name
# is cut at 120, a link's at none): keeping it, or putting it back, is never
# refused.
TRACK_TITLE_MAX_CHARS = 100
# An upload's tags written in a Windows codepage but read as Latin-1 (an MP3's
# ID3v1 tag, or an ID3v2 frame marked ISO-8859-1): "zapomnia³em" for
# "zapomniałem", "Êèíî" for "Кино". The codepages tried when re-reading
# them, Central European then Cyrillic. See _repair_encoding in
# app/pipeline/audio_tags.py for when a re-reading is taken.
AUDIO_TAG_LEGACY_CODEPAGES = ("cp1250", "cp1251")
# A word of at least this many letters, every one of them accented Latin, is
# taken as mis-decoded ("Êèíî"). Real names this short made only of accents
# exist ("ÆØÅ"), so three letters is not evidence on its own.
AUDIO_TAG_MOJIBAKE_MIN_WORD = 4

# Finding the band a job's artist tag names, on Wikidata, while the job is
# separated (#699), so the artist box and the Lyrics tab have it the moment the
# import is done. Two requests, each abandoned after this many seconds. The
# lookup runs beside separation, which takes far longer, so it costs an import
# no time unless both requests are slow and the separation was fast.
TIMEOUT_ARTIST_LOOKUP = _env_int("STEMDECK_TIMEOUT_ARTIST_LOOKUP", 8)
# Wikimedia asks every client to name itself and a way to reach its maker.
ARTIST_LOOKUP_USER_AGENT = (
    "StemDeck (https://github.com/stemdeckapp/stemdeck; self-hosted stem separation)"
)
# A search and one entity fetch for its hits come to well under this; an
# answer bigger than it is not one worth parsing.
ARTIST_LOOKUP_MAX_BYTES = 8 * 1024 * 1024

# Which recording a job is, found while it separates (app/pipeline/identify.py).
#
# AcoustID: an audio fingerprint of the first FINGERPRINT_LENGTH_SEC seconds
# (fpcalc's default length), made with ffmpeg's chromaprint muxer (or fpcalc,
# FPCALC_BIN, where that FFmpeg has none), looked up with the user's own API
# key. Only runs when the user set one in Settings. TIMEOUT_FINGERPRINT bounds
# either one.
ACOUSTID_LOOKUP_URL = "https://api.acoustid.org/v2/lookup"
# A key is tried once when it is saved (identify.acoustid_key_works), so a key
# AcoustID refuses is caught in Settings rather than failing every import in
# silence. 0 turns the check off, for the browser tests, which must never
# reach AcoustID.
ACOUSTID_CHECK_KEY = _env_int("STEMDECK_ACOUSTID_CHECK_KEY", 1) != 0
# Discogs: the user's own personal access token, set in Settings, for band
# profiles Wikipedia does not cover. A token is tried once when it is saved
# (discogs_auth.discogs_token_works), as an AcoustID key is, so one Discogs
# refuses is caught in Settings. 0 turns the check off, for the browser tests,
# which must never reach Discogs. The check is abandoned after
# TIMEOUT_DISCOGS_CHECK seconds a read, and twice that in all.
DISCOGS_IDENTITY_URL = "https://api.discogs.com/oauth/identity"
DISCOGS_CHECK_TOKEN = _env_int("STEMDECK_DISCOGS_CHECK_TOKEN", 1) != 0
TIMEOUT_DISCOGS_CHECK = _env_int("STEMDECK_TIMEOUT_DISCOGS_CHECK", 8)
FINGERPRINT_LENGTH_SEC = 120
# Decoding two minutes of audio for the fingerprint takes about a second; past
# this the fingerprint is abandoned and identification goes on without it.
TIMEOUT_FINGERPRINT = _env_int("STEMDECK_TIMEOUT_FINGERPRINT", 30)
# AcoustID's score is how closely the fingerprints agree, 0..1. The same
# recording scores well above 0.9; a different mix or a live cut of the song
# lands far lower. Kept high because the answer is saved with nobody looking.
ACOUSTID_MIN_SCORE = 0.8
# AcoustID allows three requests a second per client.
ACOUSTID_MIN_INTERVAL_SEC = 0.34
# MusicBrainz: one request a second per client, and every client names itself
# with a way to reach its maker, or it is throttled harder.
MUSICBRAINZ_API = "https://musicbrainz.org/ws/2"
MUSICBRAINZ_MIN_INTERVAL_SEC = 1.0


def _musicbrainz_user_agent() -> str:
    try:
        from app._version import version

        release = str(version).split("+", 1)[0] or "dev"
    except Exception:
        release = "dev"
    return f"StemDeck/{release} ( https://github.com/stemdeckapp/stemdeck )"


MUSICBRAINZ_USER_AGENT = _musicbrainz_user_agent()
# MusicBrainz sheds load with 503 (and now and then 429) even to a client
# keeping to its rate: measured on 2026-09-27, four of 45 benchmark songs lost
# their identity to a single 503. A refused request is asked again up to this
# many times, waiting MUSICBRAINZ_RETRY_BACKOFF_SEC, then twice that, and so
# on, or what Retry-After asks, never more than MUSICBRAINZ_RETRY_MAX_WAIT_SEC.
MUSICBRAINZ_RETRIES = 3
MUSICBRAINZ_RETRY_BACKOFF_SEC = 1.0
MUSICBRAINZ_RETRY_MAX_WAIT_SEC = 8.0
# The most one request may take, its retries and their waits included: past
# it, a request still being refused gives up, so a run of busy answers never
# holds a lookup (and the shared queue behind it) for a minute.
MUSICBRAINZ_REQUEST_BUDGET_SEC = 20.0
# A request that would wait longer than this for its turn under the rate
# limit is not made at all: a queue that long means something else is
# hammering the service, and identification is best-effort.
RATE_LIMIT_MAX_WAIT_SEC = 15
# A search by name is kept only when MusicBrainz scores it at least this
# (0..100) and its length is within IDENTIFY_DURATION_TOLERANCE_SEC of the
# track's: a name alone can be anybody's song, the length says which.
MUSICBRAINZ_SEARCH_MIN_SCORE = 90
IDENTIFY_DURATION_TOLERANCE_SEC = 4
# A track its tags do not name (a YouTube upload with no music metadata) is
# looked for by its title (app/pipeline/title_parse.py): up to this many
# readings of it on MusicBrainz, then, when none is confident, on LRCLIB.
TITLE_MUSICBRAINZ_SEARCHES = 3
TITLE_LRCLIB_SEARCHES = 2
# A recording found that way is kept only when its credit and release titles
# (or LRCLIB's artist and album) contain at least this share of the title's
# words beyond the song's name: the performers, the show.
TITLE_MIN_COVERAGE = 0.5
# When no reading's words are found in a credit, the artist a reading names is
# looked up on MusicBrainz by name and alias, which finds 周杰倫 from "Jay
# Chou", IU from "아이유" and 鄧麗君 from "邓丽君", and the song is searched for
# among that artist's recordings: for up to this many readings, two requests
# each.
TITLE_ARTIST_SEARCHES = 2
# A music video runs longer than the recording on the album: an intro, a
# story, credits. Among the recordings of an artist found by name, one this
# much shorter than the upload still counts, the nearest length first.
# Measured on 2026-09-27: IU's "Good Day" video is 124 seconds longer than
# the single, BTS "Spring Day" 55, Jay Chou's "Sunny Day" 49.
IDENTIFY_VIDEO_EXTRA_SEC = 150
# Each AcoustID or MusicBrainz request is abandoned after this many seconds.
TIMEOUT_IDENTIFY_REQUEST = _env_int("STEMDECK_TIMEOUT_IDENTIFY_REQUEST", 8)
# How long a finished pipeline waits for identification still in flight.
# Separation takes minutes, so the answer is nearly always waiting already.
IDENTIFY_GRACE_SEC = _env_int("STEMDECK_IDENTIFY_GRACE_SEC", 2)
# POST /api/jobs/{id}/audio-tags identifies an older track before it answers;
# past this it answers with what it has.
TIMEOUT_IDENTIFY_BACKFILL = _env_int("STEMDECK_TIMEOUT_IDENTIFY_BACKFILL", 60)
# A lookup answer bigger than this is not one worth parsing.
IDENTIFY_MAX_BYTES = 4 * 1024 * 1024
# MusicBrainz answers kept on disk, one file per recording or artist MBID, so
# re-identifying a track (a re-split, a backfill) asks nothing twice.
MUSICBRAINZ_CACHE_DIR = CACHE_DIR / "musicbrainz"
MUSICBRAINZ_CACHE_TTL_SEC = 30 * 24 * 3600
# Discogs band profiles (app/pipeline/discogs.py), for bands Wikipedia has no
# article on, asked only with the user's own token (settings.discogs_token).
# Discogs allows 60 requests a minute to a client with a token, so one a
# second across the process. Each request is abandoned after
# TIMEOUT_DISCOGS_REQUEST seconds; a 429 (or a 502/503) is asked again up to
# DISCOGS_RETRIES times, waiting what Retry-After says up to
# DISCOGS_RETRY_MAX_WAIT_SEC, never past DISCOGS_REQUEST_BUDGET_SEC for the
# one request. GET /api/jobs/{id}/artist-extra gives the whole lookup (a
# search, a few releases to check, the artist and its releases: about seven
# requests) DISCOGS_LOOKUP_BUDGET_SEC before it answers without.
DISCOGS_API = "https://api.discogs.com"
DISCOGS_MIN_INTERVAL_SEC = 1.0
TIMEOUT_DISCOGS_REQUEST = _env_int("STEMDECK_TIMEOUT_DISCOGS_REQUEST", 8)
DISCOGS_RETRIES = 2
DISCOGS_RETRY_BACKOFF_SEC = 2.0
DISCOGS_RETRY_MAX_WAIT_SEC = 10.0
DISCOGS_REQUEST_BUDGET_SEC = 20.0
DISCOGS_LOOKUP_BUDGET_SEC = _env_int("STEMDECK_DISCOGS_LOOKUP_BUDGET_SEC", 45)
# A name typed in the artist box, searched on Discogs (GET /api/discogs/artist):
# the search and the profiles of its first few artists, one a second, so the
# user can tell "Nihil (2)" from "Nihil (5)". What is not in by then is left
# out rather than waited for.
DISCOGS_SEARCH_BUDGET_SEC = _env_int("STEMDECK_DISCOGS_SEARCH_BUDGET_SEC", 15)
# An artist's release list at 100 a page is well under a megabyte.
DISCOGS_MAX_BYTES = 2 * 1024 * 1024
# Answers kept on disk, one file per request, as MusicBrainz's are.
DISCOGS_CACHE_DIR = CACHE_DIR / "discogs"
DISCOGS_CACHE_TTL_SEC = 30 * 24 * 3600
# The work behind a soundtrack or cast recording (app/pipeline/work_lookup.py):
# the musical, film or series a job's song is from, found on Wikidata beside
# the band. Past this many seconds the tag backfill answers without it.
TIMEOUT_WORK_BACKFILL = _env_int("STEMDECK_TIMEOUT_WORK_BACKFILL", 30)
# How far up Wikidata's "subclass of" a work's class is followed to find a
# kind of work it is. Three reaches "animated television series" from
# "anime television series"; further only finds classes too broad to mean it.
WORK_CLASS_DEPTH = 3
# A cast recording comes out months after the show opens, and a soundtrack
# can come out a little before its film. A work first shown more than this
# many years after the recording came out cannot be what it is from.
WORK_YEAR_SLACK = 1

# A job's lyrics, found on LRCLIB (lrclib.net) while it separates and kept
# beside its stems as LYRICS_FILE (app/pipeline/lyrics_lookup.py). LRCLIB asks
# clients to name themselves and link their homepage.
LRCLIB_API = "https://lrclib.net/api"
LRCLIB_USER_AGENT = (
    "StemDeck (https://github.com/stemdeckapp/stemdeck; self-hosted stem separation)"
)
LYRICS_FILE = "lyrics.json"
# When LRCLIB was asked and no version was kept: the versions it had, for the
# tab to offer, and when it was asked. The tag backfill does not ask again for
# LYRICS_NOT_FOUND_RETRY_SEC; lyrics.json from any source settles it for good.
LYRICS_CANDIDATES_FILE = "lyrics_candidates.json"
LYRICS_NOT_FOUND_RETRY_SEC = _env_int("STEMDECK_LYRICS_NOT_FOUND_RETRY_DAYS", 30) * 24 * 3600
# Each request is abandoned after this many seconds; /api/get can be slow when
# LRCLIB has to look further afield for an exact match.
TIMEOUT_LYRICS_LOOKUP = _env_int("STEMDECK_TIMEOUT_LYRICS_LOOKUP", 10)
# No further request is started this many seconds into a lookup. The cascade
# is at most five requests, and all of them run beside separation.
LYRICS_LOOKUP_BUDGET_SEC = _env_int("STEMDECK_LYRICS_LOOKUP_BUDGET_SEC", 30)
# LRCLIB answers 503 or 429 when it is busy, for a moment. Each request is
# asked again this many times, waiting LYRICS_LOOKUP_RETRY_SEC and then twice
# that, within the lookup's budget, so one busy moment does not cost a song
# its lyrics.
LYRICS_LOOKUP_RETRIES = 2
LYRICS_LOOKUP_RETRY_SEC = 1.0
# How long a finished pipeline waits for a lookup still in flight. Short for
# the same reason as the band's: the tab looks for lyrics itself when a track
# has none.
LYRICS_LOOKUP_GRACE_SEC = _env_int("STEMDECK_LYRICS_LOOKUP_GRACE_SEC", 2)
# How long the lookup waits for the identification running beside it (a
# fingerprint, then MusicBrainz at one request a second) before it goes by the
# tags instead. Both run beside separation, so the wait costs an import nothing.
LYRICS_IDENTITY_WAIT_SEC = _env_int("STEMDECK_LYRICS_IDENTITY_WAIT_SEC", 60)
# A search answers at most 20 versions of a few kilobytes each.
LYRICS_LOOKUP_MAX_BYTES = 8 * 1024 * 1024
# LRCLIB lengths come from real releases, so the same recording lands within a
# second or two; a live cut or a radio edit does not. The page's
# SAME_RECORDING_SEC and SAME_LENGTH_SEC (static/js/lyrics*.js).
LYRICS_SAME_RECORDING_SEC = 3
# Other versions kept beside the one chosen, for the tab to offer.
LYRICS_OTHERS_MAX = 11
# Moving the timing of lyrics from a version of another length onto the track
# (app/pipeline/lyrics_align.py): the shifts tried, how near a line's start the
# voice's rise is looked for, and how clear the best shift must be: this many
# standard deviations above all shifts, this many times the best shift a
# second or more away, and this share of the lines on a rise of the voice.
# Measured on six library tracks' vocals stems against their LRCLIB versions:
# the same recording scored z 5.1 to 7.3, 1.24 to 1.48 and 66 to 94% of lines
# (two songs of even, repeating lines scored 1.06 and stay unverified); a
# different performance of the song z 2.7, 1.03, 55%; scattered synthetic
# singing at most z 4.9, 1.33, 35%.
LYRICS_ALIGN_MAX_OFFSET_SEC = 60
LYRICS_ALIGN_TOLERANCE_SEC = 0.2
LYRICS_ALIGN_MIN_LINES = 6
LYRICS_ALIGN_MIN_Z = 4.5
LYRICS_ALIGN_MIN_RATIO = 1.15
LYRICS_ALIGN_MIN_HITS = 0.6
# LRCLIB's version the track's own length ("timing": "exact") is checked the
# same way, and moved only when the voice clearly starts at least this much
# later or earlier: a copy of the right length can still be timed to another
# cut (Green Day "Basket Case": the video's lines start 16 s after the copy's).
LYRICS_ALIGN_EXACT_MIN_SHIFT_SEC = 1.0
# How long deleting a job waits for its lyrics timing to stop and let go of
# the vocals stem (the worker is terminated, then killed after 5 s).
RETIME_DELETE_WAIT_SEC = 15
# How far the Lyrics tab's Align panel may move a track's lyrics, either way
# ("offset_sec" in lyrics.json, POST /api/jobs/{id}/lyrics/offset): a long
# intro or a medley's later verse, and no further.
LYRICS_OFFSET_MAX_SEC = 600
# Lyrics timed line by line to the singing (app/pipeline/lyrics_retime.py).
# The words Whisper heard in the vocals are kept beside lyrics.json in this
# file, so timing them again costs no second pass.
LYRICS_TRANSCRIPT_FILE = "lyrics_transcript.json"
# The result is kept only when at least this share of the lyrics' syllables
# was matched to heard words, and this share of the lines anchored where they
# are sung. Measured on 58 songs in ten languages: every one timed well
# matched 0.48 or more and anchored 0.52 or more of its lines; the timings
# that must not be kept (a romanised Japanese copy, a remix's lyrics, German
# transcribed as English, a transcription led astray by a prompt of the
# lyrics) matched 0.00 to 0.26 and anchored 0.00 to 0.32.
LYRICS_RETIME_MIN_MATCHED = 0.35
LYRICS_RETIME_MIN_LINES_SHARE = 0.45
# The alignment's size cap, lyric tokens times heard tokens: its back
# pointers take two bytes a cell. A long Chinese song is about 1500 x 1500.
LYRICS_RETIME_MAX_CELLS = 12_000_000
# A manual timing (PUT .../lyrics/user-synced) has at most this many lines,
# and it or a line-by-line timing at most this many characters: word stamps
# add ten a word to lyrics of up to 100000.
LYRICS_USER_SYNCED_MAX_LINES = 2000
LYRICS_TIMED_MAX_CHARS = 400_000
# Lyrics that lost their letters outside ASCII, mended from a reference that
# has them (app/pipeline/lyrics_repair.py). A copy with no intact twin on
# LRCLIB is checked against the audio only when it has at least this many
# words, none with such a letter, and fewer than this share of them common
# English words. Measured on LRCLIB copies: four English songs (171 to 676
# words) scored 0.23 to 0.27 on that list, eleven Polish copies (Kukulska,
# Kayah, Bisz, stripped or not) 0.
LYRICS_STRIPPED_CHECK_MIN_WORDS = 40
LYRICS_STRIPPED_ENGLISH_MAX_SHARE = 0.1
# Then Whisper decides the language from the vocals, and only a language
# written with such letters, detected with at least this probability, goes
# on to a transcription. Languages written in another script are left out:
# a copy of theirs in Latin letters is a transliteration, which a
# transcription cannot mend.
LYRICS_REPAIR_LANGUAGES = frozenset(
    [
        "pl",
        "cs",
        "sk",
        "sl",
        "hr",
        "bs",
        "hu",
        "ro",
        "tr",
        "de",
        "fr",
        "pt",
        "es",
        "ca",
        "gl",
        "it",
        "vi",
        "lt",
        "lv",
        "et",
        "fi",
        "is",
        "fo",
        "da",
        "no",
        "nn",
        "sv",
        "sq",
        "mt",
        "lb",
    ]
)
LYRICS_REPAIR_MIN_LANGUAGE_PROB = 0.8
# And the transcription must bear it out: at least this many words given
# their letters back, this share of the words paired with what Whisper heard,
# and this share of those pairs given letters. A song written without accents
# in any of those languages pairs the same way and gives back next to none.
LYRICS_REPAIR_MIN_RESTORED = 5
LYRICS_REPAIR_MIN_ALIGNED = 0.4
LYRICS_REPAIR_MIN_RESTORED_SHARE = 0.1
# A word no sure pair covered (a chorus the transcription skipped, a word
# beside a misheard one) takes the spelling the song's sure pairs gave it
# elsewhere, when they gave it only that one, at least this many times, and
# never kept it as it is. On "W biegu" 1 mends 49 words against 46 for 2, the
# three being repeats of "biegne", "cigle" and "pno" whose other occurrence
# was heard.
LYRICS_REPAIR_VOCABULARY_MIN = 1
# The in-order pairing is quadratic: words times reference words beyond this
# are not paired at all (a song is a few hundred of each).
LYRICS_REPAIR_ALIGN_MAX_CELLS = 4_000_000

# Lyrics transcribed from the vocals stem with Whisper when no lookup found
# any (app/pipeline/transcribe.py). Whether it runs is the transcribe_lyrics
# setting. Weights download on first use into <TORCH_HOME>/whisper, beside the
# Demucs checkpoints, and are verified by Whisper's own SHA-256 check.
#
# large-v3-turbo on a GPU: large-v3's encoder with a 4-layer decoder, 1.6 GB.
# small on a CPU, or on a GPU without room for turbo: 0.5 GB.
TRANSCRIBE_MODEL_GPU = os.environ.get("STEMDECK_WHISPER_MODEL_GPU", "").strip() or "turbo"
TRANSCRIBE_MODEL_CPU = os.environ.get("STEMDECK_WHISPER_MODEL_CPU", "").strip() or "small"
# The two default Whisper files, pinned for Settings > Models' Download
# button: the addresses openai-whisper 20250625 fetches them from
# (whisper._MODELS), whose folder is the file's full SHA-256 (what Whisper
# checks on every load), and their sizes, the Content-Length those addresses
# answered on 2026-11-26. A file put there by the button is the one Whisper
# would have fetched itself, so it loads it as its own.
_WHISPER_HOST = "https://openaipublic.azureedge.net/main/whisper/models/"
WHISPER_FILES: dict[str, tuple[str, str, int]] = {
    "turbo": (
        _WHISPER_HOST
        + "aff26ae408abcba5fbf8813c21e62b0941638c5f6eebfb145be0c9839262a19a/large-v3-turbo.pt",
        "aff26ae408abcba5fbf8813c21e62b0941638c5f6eebfb145be0c9839262a19a",
        1_617_941_637,
    ),
    "small": (
        _WHISPER_HOST + "9ecf779972d90ba49c06d968637d720dd632c55bbf19d441fb42bf17a411e794/small.pt",
        "9ecf779972d90ba49c06d968637d720dd632c55bbf19d441fb42bf17a411e794",
        483_617_219,
    ),
}
# Free VRAM the GPU model needs, checked in the worker before loading, since
# the Demucs worker keeps its own allocation resident on the same card.
# Measured on an RTX 3080 (Nirvana "Lithium", 255 s): turbo held in fp16
# peaked at 2172 MB reserved by torch, 2463 MB on the card with the CUDA context.
TRANSCRIBE_GPU_MIN_FREE_MB = _env_int("STEMDECK_WHISPER_GPU_MIN_FREE_MB", 3072)
# Below this, even the small model is not tried on the GPU and runs on the CPU.
TRANSCRIBE_SMALL_GPU_MIN_FREE_MB = _env_int("STEMDECK_WHISPER_SMALL_GPU_MIN_FREE_MB", 1536)
# The whole stage, including a first-run model download on a slow connection.
TIMEOUT_TRANSCRIBE = max(60, _env_int("STEMDECK_TIMEOUT_TRANSCRIBE", 30 * 60))
# No output for this long is a hang. Whisper reports progress once per 30 s
# window of audio, which the small model on a CPU finishes well inside it.
TIMEOUT_TRANSCRIBE_STALL = max(30, _env_int("STEMDECK_TIMEOUT_TRANSCRIBE_STALL", 300))
# Vocals quieter than this, as stem_presence (0-100, relative to the loudest
# stem), are not worth transcribing: Whisper invents words over silence. A stem
# that is absent from a track measured 0-2 across six library tracks.
TRANSCRIBE_MIN_VOCAL_PRESENCE = 3
# Skip silent stretches longer than this around a suspected hallucination
# (Whisper's hallucination_silence_threshold). An isolated vocal has long
# instrumental gaps, which is where Whisper makes up text.
TRANSCRIBE_HALLUCINATION_SILENCE_SEC = 2.0
# Lines are Whisper's segments, broken further at a pause at least this long
# between two words, and at a comma or a pause once a line is this many
# characters long. Nothing is ever longer than the hard cap.
TRANSCRIBE_LINE_BREAK_GAP_SEC = 0.8
TRANSCRIBE_LINE_SOFT_CHARS = 40
TRANSCRIBE_LINE_HARD_CHARS = 64
# A gap between two words at least this long is written as an end stamp, so
# the karaoke wipe waits through it instead of stretching the first word.
TRANSCRIBE_WORD_GAP_SEC = 0.3
# A silence at least this long between two lines starts a new stanza (a blank
# line) in the plain text.
TRANSCRIBE_STANZA_GAP_SEC = 4.0

# MIDI from a song's stems (app/pipeline/midi.py, midi_worker.py): notes
# transcribed by one of three engines (MIDI_ENGINE_STEMS below), each run in
# a fresh worker process per request. Basic Pitch 0.4.0 (Spotify,
# Apache-2.0) is vendored in app/_vendor/transcribe with its ONNX model and
# runs on the CPU. Not the lyrics transcription above, which is Whisper.
#
# Measured in the 2026-11-25 spike (data/transcribe-spike/bp/out/results.json,
# onnxruntime 1.29 on the CPU): a 359 s song took 6.3 to 12.3 s per stem and
# a 229 s song 4.6 to 7.8 s, with a 0.4 to 0.5 GB peak working set. Basic
# Pitch decodes the whole file before it starts, and memory grew by about
# 0.9 MB per second of audio, so the length is capped, checked from the file
# header before anything is decoded: 1200 s is a 20 minute song, about 1.5 GB.
TRANSCRIBE_MAX_SECONDS = max(30, _env_int("STEMDECK_TRANSCRIBE_MAX_SECONDS", 1200))
# The whole run. At the spike's slowest rate (12.3 s for 359 s) the longest
# song allowed takes about 45 s; ten times that is a hang, not a slow machine.
TIMEOUT_MIDI = max(60, _env_int("STEMDECK_TIMEOUT_MIDI", 600))
# No output for this long is a hang. The worker reports each 2 s model window,
# and decoding the longest song allowed is the one quiet stretch.
TIMEOUT_MIDI_STALL = max(30, _env_int("STEMDECK_TIMEOUT_MIDI_STALL", 120))
# The stems a MIDI file is made from: every stem of htdemucs_6s, in the
# order Settings lists them. And the pitch range Basic Pitch searches in
# each (Hz, its minimum_frequency and maximum_frequency). Piano: A0 to about
# C8, the 88 keys. Bass: B0 on a five-string down to 30 Hz, up to 400 Hz,
# above the 24th fret of a four-string's G string (392 Hz); the spike ran
# with exactly these two. Guitar: 60 Hz (a drop-C low string is 65 Hz) to
# 1600 Hz; other: the piano's range; vocals: 65 Hz (C2) to 1100 Hz (C#6):
# the ranges data/midi-bench/results/engines-per-stem.md measured with,
# chosen before scoring. Basic Pitch cannot transcribe drums.
MIDI_STEMS = ("vocals", "drums", "bass", "guitar", "piano", "other")
MIDI_STEM_RANGES: dict[str, tuple[float, float]] = {
    "vocals": (65.0, 1100.0),
    "bass": (30.0, 400.0),
    "guitar": (60.0, 1600.0),
    "piano": (27.5, 4200.0),
    "other": (27.5, 4200.0),
}
# The General MIDI program (0-based) and track name of each stem's file, when
# the engine names no instrument: 53 Voice Oohs, 33 Electric Bass (finger),
# 27 Electric Guitar (clean), 0 Acoustic Grand Piano, 48 String Ensemble 1.
# The drums are on MIDI channel 10, General MIDI's percussion channel, which
# takes no program (midi_file.build_midi). YourMT3+ names an instrument per
# note: its file takes the program most of its notes have (ymt3.stem_notes).
MIDI_DRUM_CHANNEL = 9
MIDI_STEM_PROGRAMS: dict[str, tuple[int, str]] = {
    "vocals": (53, "Vocals"),
    "drums": (0, "Drums"),
    "bass": (33, "Bass"),
    "guitar": (27, "Guitar"),
    "piano": (0, "Keys"),
    "other": (48, "Other"),
}
# How much detail is kept, per stem: Basic Pitch's thresholds (0..1), its
# minimum note length (ms), and "one_voice" (midi_notes.one_voice, one note
# at a time). Notes come from onsets only (midi_notes.onset_notes): Basic
# Pitch's "melodia trick" is never used.
#
# Tuned on the BabySlakh tuning tracks 1 to 10 with scripts/midi_bench.py
# (note onset F1 at 50 ms, mir_eval), weighted on what a person gets: the mix
# separated by htdemucs_6s, then transcribed. "balanced", before (one preset
# for both stems: onset 0.5, frame 0.3, 80 ms, melodia on) and after:
# - bass, separated: F1 0.445 to 0.667 (tuning), 0.544 to 0.772 (held-out
#   tracks 11 to 20); clean stem: 0.573 to 0.879, 0.639 to 0.936. Most of
#   the gain is one_voice: Basic Pitch heard a bass note's octave partial as
#   a second note (2736 of 3952 extra notes on the clean tuning stems; 9
#   after). The higher thresholds drop most of what bleeds in from other
#   instruments (2049 extra notes with no reference note near, 129 after).
# - piano, separated: F1 0.328 to 0.413 (tuning), 0.326 to 0.394 (held-out);
#   clean stem: 0.779 to 0.864, 0.792 to 0.868; MAESTRO v3 test pieces,
#   real recordings never tuned on: 0.755 to 0.813 clean, 0.711 to 0.748
#   separated. The melodia trick makes notes from the frame activation where
#   there is no onset; on piano those were mostly fragments of held notes
#   (1360 extra notes on the clean tuning stems, 272 after) and notes with
#   nothing in the reference near them (556, 59 after), so it is off, and the
#   onset threshold goes up to 0.6. Octave confusions are what is left (2063).
# - Tried and left out, no gain: dropping a weak note that sits a harmonic
#   above a held one on piano (ratios 0.3 to 1.0), and Basic Pitch's inferred
#   onsets off.
# "detailed" keeps more quiet and short notes, "clean" only clear ones, from
# the same sweep; every preset is scored in data/midi-bench/results/after.md.
MIDI_DETAILS = ("balanced", "detailed", "clean")
MIDI_DEFAULT_DETAIL = "balanced"
MIDI_DETAIL_PRESETS: dict[str, dict[str, dict[str, float | bool]]] = {
    "piano": {
        "balanced": {
            "onset_threshold": 0.6,
            "frame_threshold": 0.3,
            "minimum_note_length": 58.0,
            "one_voice": False,
        },
        "detailed": {
            "onset_threshold": 0.5,
            "frame_threshold": 0.2,
            "minimum_note_length": 58.0,
            "one_voice": False,
        },
        "clean": {
            "onset_threshold": 0.7,
            "frame_threshold": 0.4,
            "minimum_note_length": 80.0,
            "one_voice": False,
        },
    },
    "bass": {
        "balanced": {
            "onset_threshold": 0.7,
            "frame_threshold": 0.5,
            "minimum_note_length": 58.0,
            "one_voice": True,
        },
        "detailed": {
            "onset_threshold": 0.6,
            "frame_threshold": 0.4,
            "minimum_note_length": 58.0,
            "one_voice": True,
        },
        "clean": {
            "onset_threshold": 0.8,
            "frame_threshold": 0.5,
            "minimum_note_length": 80.0,
            "one_voice": True,
        },
    },
}
# Guitar, other and vocals take the piano's thresholds, not tuned for them:
# what engines-per-stem.md measured Basic Pitch with ("balanced", chosen
# before scoring). The vocals keep one note at a time (one_voice): a voice
# sings one, and on vocadito one voice scored 0.567 against 0.558 for every
# note (clean, onset F1 at 50 ms).
for _stem in ("guitar", "other", "vocals"):
    MIDI_DETAIL_PRESETS[_stem] = {
        detail: {**preset, "one_voice": _stem == "vocals"}
        for detail, preset in MIDI_DETAIL_PRESETS["piano"].items()
    }
del _stem
# The second piano engine (app/pipeline/piano_hr.py): ByteDance's
# high-resolution piano transcription (Kong et al. 2021, "High-resolution
# Piano Transcription with Pedals by Regressing Onset and Offset Times"),
# piano_transcription_inference 0.0.6 and torchlibrosa 0.1.0 (MIT), vendored
# in app/_vendor/piano_hr, run on the torch StemDeck already ships. Its
# weights (CC BY 4.0) are fetched on first use from the Zenodo record the
# package itself names, pinned by size and SHA-256 (Zenodo publishes the
# file's MD5, 22b961b77c1878239fec963362097045, and the copy hashed here
# matched it on 2026-11-26). The file name holds no "%" and no "=": the
# address does ("=" only), and stem_models.ModelFile refuses a "%".

PIANO_HR_CHECKPOINT_URL = (
    "https://zenodo.org/api/records/4034264/files/CRNN_note_F1=0.9677_pedal_F1=0.9186.pth/content"
)
PIANO_HR_CHECKPOINT_SHA256 = "c3fa9730725bf4a762f1c14bc80cd5986eacda01b026f5a4a2525cd607876141"
PIANO_HR_CHECKPOINT_SIZE = 171_966_578
PIANO_HR_CHECKPOINT_RELPATH = "piano_hr/CRNN_note_F1_0.9677_pedal_F1_0.9186.pth"
# Segments (10 s each, 5 s apart) run at once. Measured 2026-11-26 on a
# 3.3 min stem (BabySlakh Track00011, app/pipeline/piano_hr.model_output),
# torch 2.6.0: on an RTX 3080 (cu124) 1, 4, 8 and 16 at a time took 9.7,
# 2.8, 1.4 and 1.2 s per audio minute, holding 0.3, 0.7, 1.2 and 2.2 GB of
# GPU memory; on a 24-thread CPU 1, 2, 4 and 8 took 38.4, 30.7, 29.0 and
# 28.4 s per minute. Notes identical at every size. 8 on the GPU; 4 on the
# CPU, where 8 gains 2% and halves how often progress is reported (each
# batch is one line, against TIMEOUT_MIDI_STALL).
PIANO_HR_BATCH_GPU = 8
PIANO_HR_BATCH_CPU = 4
# Free GPU memory a run needs to start on the GPU (batch 8 held 1.2 GB, plus
# the allocator's rounding); with less, a separation is likely holding the
# card, and the run goes to the CPU instead of failing on the GPU.
PIANO_HR_GPU_MIN_FREE_MB = max(0, _env_int("STEMDECK_PIANO_HR_GPU_MIN_FREE_MB", 2048))
# The whole piano_hr run. Through the worker on that CPU a minute of audio
# took 36.9 s (scripts/midi_bench.py score --worker, nine BabySlakh songs), so
# the longest song allowed (TRANSCRIBE_MAX_SECONDS, 1200 s) takes about 740 s;
# eight times that is a hang, not a slower computer.
TIMEOUT_MIDI_PIANO_HR = max(60, _env_int("STEMDECK_TIMEOUT_MIDI_PIANO_HR", 6000))
# The longest a first-use download may take, and the longest it may send
# nothing (a try that times out says so on stderr, which resets it). 172 MB
# at 100 KB/s is 29 minutes.
TIMEOUT_MIDI_MODEL_DOWNLOAD = max(60, _env_int("STEMDECK_TIMEOUT_MIDI_MODEL_DOWNLOAD", 3600))
# piano_hr's post-processing thresholds per detail (0..1): onset, offset and
# frame as RegressionPostProcessor takes them, the pedal's offset, and
# whether notes are held by the detected sustain pedal (midi_notes.
# pedal_extend), as the benchmark's references are.
#
# Tuned on the BabySlakh tuning tracks 1 to 10 only (scripts/midi_bench.py
# --engine piano_hr sweep, results/sweep-hr1.json and sweep-hr2.json; onset
# F1 at 50 ms | with offsets): the package's own 0.3 onset, 0.1 frame gave
# 0.909|0.731 clean and 0.367|0.153 separated. The onset threshold is what
# counts (frame moves only the offsets): 0.5 gave 0.919|0.742 and 0.391|0.168,
# 0.6 0.923|0.762 and 0.400|0.169 (frame 0.3), 0.7 0.922|0.761 and
# 0.408|0.178 (frame 0.2), 0.8 0.906|0.754 and 0.375|0.171, 0.9 collapses
# (0.434). Offset 0.2 or 0.4 and the pedal off changed nothing over 0.003.
# "balanced" is 0.7, 0.2, the best separated score on tuning.
#
# Held out (BabySlakh 11 to 20, MAESTRO v3 test pieces, never tuned on;
# results/hr-held-default.md against hr-held-cand-balanced.md, wav), the
# package's defaults then balanced: MAESTRO clean 0.978|0.870 to
# 0.972|0.877, MAESTRO separated 0.933|0.799 to 0.927|0.810, BabySlakh clean
# 0.860|0.728 to 0.901|0.770, separated 0.284|0.106 to 0.350|0.145. Better
# with offsets everywhere and on onsets by 0.04 and 0.07 on BabySlakh; 0.006
# lower on onsets on MAESTRO, where precision went 0.986 to 0.998 and recall
# 0.971 to 0.948. "detailed" is 0.5, 0.1 and "clean" 0.8, 0.3, from the same
# sweep (held out: results/hr-held-cand-detailed.md, hr-held-cand-clean.md).
MIDI_PIANO_HR_PRESETS: dict[str, dict[str, float | bool]] = {
    "balanced": {
        "onset_threshold": 0.7,
        "offset_threshold": 0.3,
        "frame_threshold": 0.2,
        "pedal_offset_threshold": 0.2,
        "pedal": True,
    },
    "detailed": {
        "onset_threshold": 0.5,
        "offset_threshold": 0.3,
        "frame_threshold": 0.1,
        "pedal_offset_threshold": 0.2,
        "pedal": True,
    },
    "clean": {
        "onset_threshold": 0.8,
        "offset_threshold": 0.3,
        "frame_threshold": 0.3,
        "pedal_offset_threshold": 0.2,
        "pedal": True,
    },
}
# The engines, and the stems each can transcribe (app/core/midi_engines.py
# lists them; settings.transcribe_<stem>_engine picks one per stem). Basic
# Pitch hears pitch, not drums. piano_hr knows the piano's 88 keys only.
# YourMT3+ takes every stem but the vocals: on vocadito (40 sung clips,
# separated from a mix) it scored 0.481 onset F1 against Basic Pitch's 0.554
# on annotator A1, 0.249 against 0.357 with offsets, and better only on
# annotator A2 (0.585 against 0.544), so it does not meet Basic Pitch there.
#
# MuScriptor (MUSCRIPTOR_* below) is the engine whose weights the person
# brings. Its vocabulary (MT3_FULL_PLUS, muscriptor/tokenizer/mt3.py) has
# drum tokens and a voice group beside the piano, guitar, bass and orchestral
# groups, so it is offered for all six stems. None of its stems was measured
# here: it is never a default, only a choice.
MIDI_ENGINES = ("basic_pitch", "piano_hr", "ymt3", "muscriptor")
MIDI_ENGINE_STEMS: dict[str, tuple[str, ...]] = {
    "basic_pitch": ("vocals", "bass", "guitar", "piano", "other"),
    "piano_hr": ("piano",),
    "ymt3": ("drums", "bass", "guitar", "piano", "other"),
    "muscriptor": ("vocals", "drums", "bass", "guitar", "piano", "other"),
}
# Each stem's engine until the person picks another: the measured winner
# among the engines that need no weights the person brings
# (data/midi-bench/results/engines-per-stem.md: onset F1 at 50 ms on
# separated stems, paired over the same tracks, 95% bootstrap interval):
# - other: YourMT3+, 0.439 against Basic Pitch's 0.144 (+0.295,
#   +0.232..+0.362, 44 of 49 Slakh songs). Pads, strings and brass are what
#   Basic Pitch's onset decoding misses.
# - piano: YourMT3+, 0.502 against 0.425 (+0.077, +0.031..+0.125, 35 of 49).
#   piano_hr stays a choice: it is better on solo piano (MAESTRO).
# - bass: YourMT3+, octave-aligned 0.551 against 0.521 (+0.030,
#   +0.014..+0.047, 31 of 48). One data set, low certainty, but the same
#   engine as three other stems.
# - drums: YourMT3+, the only engine here that hears drums (0.704 overall on
#   MDB Drums separated, 0.699 on Slakh separated). ADTOF measured better
#   (0.854 on MDB) but its weights are non-commercial and the person would
#   have to bring them.
# - guitar: Basic Pitch. The two data sets disagree: on Slakh (synthetic,
#   rendered with the same patches YourMT3+ trained on, 50 songs separated)
#   YourMT3+ led, 0.482 against 0.330 (+0.153, +0.103..+0.207, 38 of 50); on
#   Guitar-TECHS (real guitar recorded through an amplifier and a microphone,
#   12 excerpts) Basic Pitch led, 0.683 against 0.544 for YourMT3+ as it
#   ships (its class filter), and against 0.603 for all its notes (+0.081,
#   +0.010..+0.156, 10 of 12); on the same excerpts' direct input YourMT3+
#   led, 0.694 against 0.664. A guitar in a song is heard through an
#   amplifier and a microphone, so the real, miked set decides; Basic Pitch
#   also needs no 562 MB download. Through the real worker the same sets
#   scored the same (scripts/midi_bench.py eng, results/bp-worker-small.md,
#   ymt3-worker-gtechs.md).
# - vocals: Basic Pitch, the only engine here that takes them (above).
MIDI_DEFAULT_ENGINES: dict[str, str] = {
    "vocals": "basic_pitch",
    "drums": "ymt3",
    "bass": "ymt3",
    "guitar": "basic_pitch",
    "piano": "ymt3",
    "other": "ymt3",
}
# The third engine (app/pipeline/ymt3.py): YourMT3+ (Chang et al. 2024,
# "YourMT3+: Multi-instrument Music Transcription with Enhanced Transformer
# Architectures and Cross-dataset Stem Augmentation"), the YPTF.MoE+Multi
# variant without pitch-shift augmentation ("noPS"), its inference code
# vendored from the Hugging Face Space mimbres/YourMT3 (Apache-2.0) in
# app/_vendor/ymt3 with a stand-in for transformers and Lightning, run on the
# torch StemDeck already ships. It transcribes every instrument at once and
# names each note's instrument, so a stem's file keeps only the notes of the
# stem's own instrument class (MIDI_YMT3_CLASSES below).
#
# Its weights (Apache-2.0, the model card of huggingface.co/mimbres/YourMT3)
# are the Lightning checkpoint the authors published, 561.5 MB with the
# optimizer's state. StemDeck hosts no files, so the first run downloads that
# checkpoint from Hugging Face at a pinned revision of the repository (the
# address names the commit, so its bytes cannot change), checks its size and
# SHA-256 (the Hub's own LFS hash, which the copy hashed here matched on
# 2026-11-26), and converts it on this computer into a weights-only
# safetensors file (app/pipeline/ymt3_convert.py, scripts/ymt3_weights.py):
# the tensors, sorted, nothing else, so the result is the same bytes on every
# computer and is checked against its own pinned SHA-256 before it is kept.
# The checkpoint is then deleted. Nothing in it is ever run: it is read with
# torch's weights-only loader, its few pickled objects (the training task's
# tokenizer) given an inert stand-in.
YMT3_CHECKPOINT_URL = (
    "https://huggingface.co/mimbres/YourMT3/resolve/e45ebd70398682d54b7bb1901a5216e18f3b1824/"
    "logs/2024/mc13_256_g4_all_v7_mt3f_sqr_rms_moe_wf4_n8k2_silu_rope_rp_b36_nops/"
    "checkpoints/last.ckpt"
)
YMT3_CHECKPOINT_SHA256 = "ae38e415c79efd5592dcb9b658cdb99ddb11d4c4e1eaa364cab04a052473fc25"
YMT3_CHECKPOINT_SIZE = 561_544_628
YMT3_CHECKPOINT_RELPATH = "ymt3/last.ckpt"
YMT3_WEIGHTS_SHA256 = "dbe76ceca4a7edddbe3e05468861567d67a257e50c8dd9824273efc0f198f292"
YMT3_WEIGHTS_SIZE = 188_412_704
YMT3_WEIGHTS_RELPATH = "ymt3/yourmt3_yptf_moe_multi_nops.safetensors"
# Which of the model's notes a stem's file keeps: its General MIDI program
# family (0-based programs; 100 and 101 are the model's two singing voices),
# or the drums. "other" is every pitched note that is none of the piano,
# guitar, bass or voice families: what htdemucs_6s leaves in its sixth stem.
# Measured on separated Slakh stems (engines-per-stem.md): keeping only the
# class lifted onset F1 by 0.108 on guitar to 0.218 on other over keeping
# every pitched note, because it drops what bled in from the other stems.
_YMT3_PIANO = frozenset(range(0, 8))
_YMT3_GUITAR = frozenset(range(24, 32))
_YMT3_BASS = frozenset(range(32, 40))
_YMT3_VOICE = frozenset({100, 101})
MIDI_YMT3_CLASSES: dict[str, dict[str, frozenset[int]]] = {
    "piano": {"programs": _YMT3_PIANO},
    "guitar": {"programs": _YMT3_GUITAR},
    "bass": {"programs": _YMT3_BASS},
    "vocals": {"programs": _YMT3_VOICE},
    "other": {"not_programs": _YMT3_PIANO | _YMT3_GUITAR | _YMT3_BASS | _YMT3_VOICE},
    "drums": {},
}
# The model's vocabulary has one loudness (every note is velocity 1), so a
# file's notes all get this amplitude: velocity 92 of MIDI_VELOCITY_MIN..MAX.
YMT3_NOTE_AMPLITUDE = 0.8
# Segments (2.05 s each) decoded at once. On the GPU 8, the size
# engines-per-stem.md measured on a 10 GB RTX 3080 (48 filled the card and ran
# far slower). On the CPU one: measured 2026-11-26 on a dense separated
# piano (Slakh Track01880, 60 s, 24 threads, ymt3.model_output), 8, 4, 2 and
# 1 at a time took 108.5, 88.6, 90.6 and 84.0 s per audio minute, the longest
# wait between two progress lines 37.2, 27.0, 16.7 and 11.1 s, notes identical
# at every size. Batching buys nothing on the CPU, and one at a time keeps a
# slow CPU's progress lines well inside TIMEOUT_MIDI_STALL.
YMT3_BATCH_GPU = 8
YMT3_BATCH_CPU = 1
# Free GPU memory a run needs to start on the GPU; with less, a separation is
# likely holding the card, and the run goes to the CPU instead of failing.
# Measured through the worker (scripts/midi_bench.py --engine ymt3 eng, the
# "gpu_peak_mb" it reports): torch reserved 1.6 GB on a sparse 90 s stem and
# at most 3.0 GB on a dense one, at batch 8; the CUDA context adds about
# 0.4 GB that torch does not count, so 3.5 GB.
YMT3_GPU_MIN_FREE_MB = max(0, _env_int("STEMDECK_YMT3_GPU_MIN_FREE_MB", 3584))
# Seconds of work per minute of audio, what Settings and the lane tell the
# person before the first run. The model decodes token by token, so a dense
# stem takes longer than a sparse one. Measured 2026-11-26 through the real
# worker, nothing else running (scripts/midi_bench.py --engine ymt3 eng
# --limit, results/ymt3-speed-gpu.md and ymt3-speed-cpu.md), on 90 s
# separated Slakh stems, the worker's start and the model's load (about 12 s)
# included: on an RTX 3080, drums 15.6, bass 16.2, a dense piano 26.4 s per
# audio minute; on a 24-thread CPU, bass 52.8, a dense piano 113.6. The model
# alone (engines-per-stem.md) is 12.1 on that GPU and 68.8 on that CPU. Said
# as 20 and 90: what a typical stem costs, start included, rounded up.
YMT3_SECONDS_PER_MINUTE = {"cuda": 20, "cpu": 90}
# The whole ymt3 run: the longest song allowed (TRANSCRIBE_MAX_SECONDS, 20
# minutes) at a dense stem's CPU rate above (113.6 s a minute) is 2272 s; six
# times that, for a slower CPU, is a hang.
TIMEOUT_MIDI_YMT3 = max(60, _env_int("STEMDECK_TIMEOUT_MIDI_YMT3", 14400))
# Making the weights from the checkpoint: about 5 s here; a slow disk or an
# antivirus scan of 750 MB can take minutes, an hour is a hang.
TIMEOUT_MIDI_MODEL_PREPARE = max(60, _env_int("STEMDECK_TIMEOUT_MIDI_MODEL_PREPARE", 3600))
# The fourth engine (app/pipeline/muscriptor.py): MuScriptor (Rouard, Krause,
# Roebel, Simon-Gabriel and Defossez 2026, "MuScriptor: An Open Model for
# Multi-Instrument Music Transcription", arXiv 2607.08168), Kyutai and
# Mirelo. Its inference code (MIT) is vendored in app/_vendor/muscriptor. Its
# weights are CC BY-NC 4.0, gated on Hugging Face and "provided primarily for
# research": StemDeck never downloads, bundles or copies them. The person
# accepts the terms there, downloads one of the three published folders
# (model.safetensors and config.json) and points StemDeck at it
# (settings.muscriptor_dir). The architecture of each, as config.json and
# the package's own table (_CONFIGS) give it: the size is read from these
# four numbers, and a config.json that is none of the three is refused.
MUSCRIPTOR_SIZES: dict[str, dict[str, int]] = {
    "small": {"dim": 768, "num_heads": 12, "num_layers": 14, "card": 1393},
    "medium": {"dim": 1024, "num_heads": 16, "num_layers": 24, "card": 1395},
    "large": {"dim": 1536, "num_heads": 24, "num_layers": 48, "card": 1395},
}
MUSCRIPTOR_WEIGHTS_FILE = "model.safetensors"
MUSCRIPTOR_CONFIG_FILE = "config.json"
# A config.json larger than this is not one of the three (each is a few
# hundred bytes): it is refused before it is parsed.
MUSCRIPTOR_CONFIG_MAX_BYTES = 64 * 1024
# The folder a person who reaches StemDeck from another device may choose,
# and the one Settings suggests: inside the models folder (a Docker or
# Unraid deployment's data volume). Any other folder only from the computer
# StemDeck runs on (app/api/midi.py).
MUSCRIPTOR_SUGGESTED_DIRNAME = "muscriptor"
# Free GPU memory a run needs to start on the GPU, per size. NOT measured
# (the weights are not available where this was written): the weights in
# float32 (412 MB, 1.23 GB, 5.47 GB as published), the attention cache of one
# 5 s chunk (layers x 2 x 2500 positions x dim x 4 bytes: 0.2, 0.5 and
# 1.5 GB), 0.5 GB of working memory and the CUDA context's 0.4 GB (as for
# YourMT3+ above), rounded up. With less, the run goes to the CPU.
MUSCRIPTOR_GPU_MIN_FREE_MB: dict[str, int] = {
    "small": max(0, _env_int("STEMDECK_MUSCRIPTOR_SMALL_GPU_MIN_FREE_MB", 1536)),
    "medium": max(0, _env_int("STEMDECK_MUSCRIPTOR_MEDIUM_GPU_MIN_FREE_MB", 2688)),
    "large": max(0, _env_int("STEMDECK_MUSCRIPTOR_LARGE_GPU_MIN_FREE_MB", 8192)),
}
# The whole run, and the longest it may say nothing. NOT measured: the model
# writes up to 2000 tokens for each 5 s chunk of audio, one at a time, so a
# 20 minute song is 240 chunks, and the large model on a CPU is slow. The
# worker reports each chunk and, inside one, every few seconds while notes
# arrive (app/pipeline/muscriptor.py); the stall limit allows one chunk of
# the large model on a slow CPU to produce nothing.
TIMEOUT_MIDI_MUSCRIPTOR = max(60, _env_int("STEMDECK_TIMEOUT_MIDI_MUSCRIPTOR", 28800))
TIMEOUT_MIDI_MUSCRIPTOR_STALL = max(30, _env_int("STEMDECK_TIMEOUT_MIDI_MUSCRIPTOR_STALL", 900))
# Which of the model's notes a stem's file keeps, by General MIDI program (the
# model names each note's instrument group by the group's first program), as
# MIDI_YMT3_CLASSES does for YourMT3+, whose class filter was measured on
# separated stems. The vocals are MuScriptor's "voice" group (52 to 54) and
# the two singing programs its vocabulary keeps from YourMT3+ (100, 101).
_MUSCRIPTOR_VOICE = frozenset({52, 53, 54, 100, 101})
MIDI_MUSCRIPTOR_CLASSES: dict[str, dict[str, frozenset[int]]] = {
    "piano": {"programs": _YMT3_PIANO},
    "guitar": {"programs": _YMT3_GUITAR},
    "bass": {"programs": _YMT3_BASS},
    "vocals": {"programs": _MUSCRIPTOR_VOICE},
    "other": {"not_programs": _YMT3_PIANO | _YMT3_GUITAR | _YMT3_BASS | _MUSCRIPTOR_VOICE},
    "drums": {},
}
# Its vocabulary has one loudness, as YourMT3+'s has: the same amplitude.
MUSCRIPTOR_NOTE_AMPLITUDE = YMT3_NOTE_AMPLITUDE
# The written file: ticks per quarter note, and the velocity range a note's
# amplitude (0..1) maps onto, so the quietest note is still heard and the
# loudest leaves headroom.
MIDI_PPQ = 480
MIDI_VELOCITY_MIN = 20
MIDI_VELOCITY_MAX = 110
# A beat grid is trusted for the file's tempo and bar lines when it is steady
# (the beat grid's own regularity gate, BEATGRID_MAX_IRREGULARITY below) and
# at least this many of its beats sit on a detected onset. The same floor the
# section refiner uses to trust the grid for snapping
# (SECTION_REFINEMENT_GRID_MIN_CONFIDENCE). A grid the user edited is trusted
# as it is. Anything else is written at 120 BPM, tempo_source "default".
# Measured on the six beat_this grids in the repository's test libraries
# (2026-11-25): the three steady songs scored irregularity 0.021 to 0.026 and
# confidence 90 to 95 (one meter each, or three bar marks); the three that
# change tempo or meter all the way through (Bohemian Rhapsody, What Is This
# Feeling, one more) scored 62, 64 and 68 with 6 to 11 bar marks, and one of
# them irregularity 0.68. One tempo cannot describe those, so they get the
# default; the gap between 68 and 90 is where 70 sits. Job.bpm (librosa, the
# first 180 s, no beat times) is never used: on What Is This Feeling it says
# 152 where the grid's median beat says 104.
MIDI_TEMPO_MIN_CONFIDENCE = SECTION_REFINEMENT_GRID_MIN_CONFIDENCE
MIDI_DEFAULT_BPM = 120.0

# Beat-grid analysis parameters. 22050 Hz is plenty for onset detection (the
# percussive energy that matters lives well under 11 kHz) and keeps the decode
# cheap; hop 512 gives ~23 ms grid resolution, the librosa default pairing.
# Which beat detector the grid stage uses.
#   "auto"    -- the neural model when it is importable and its weights are
#                available, otherwise librosa. The shipping default.
#   "model"   -- require the model; fail the stage rather than silently
#                degrading. For diagnosing packaging problems.
#   "librosa" -- force the classic tracker. Kept because it needs no model
#                download and no network.
#
# The model is not a nicety. librosa's `beat_track` carries a lognormal tempo
# prior centred on 120 BPM, so a 180 BPM punk track resolves to 90 and the
# click plays half-time -- measured on Green Day "Welcome To Paradise"
# (detected 90.0, true ~180) and reproduced on synthetic punk at 176 (detected
# 117.5). No confidence metric catches it: a half-time grid puts a real drum
# hit under every beat and scores 94%.
BEAT_DETECTOR = os.environ.get("STEMDECK_BEAT_DETECTOR", "").strip().lower() or "auto"
if BEAT_DETECTOR not in ("auto", "model", "librosa"):
    BEAT_DETECTOR = "auto"
# beat_this checkpoint name; resolved through torch.hub, so it lands under
# TORCH_HOME (which configure_portable_environment points at MODELS_DIR).
BEAT_MODEL_CHECKPOINT = os.environ.get("STEMDECK_BEAT_MODEL", "").strip() or "final0"
# The default checkpoint pinned for Settings > Models' Download button: the
# address beat_this asks torch.hub for (beat_this.inference.CHECKPOINT_URL,
# beat-this 1.1.0, plus "/final0.ckpt"), and its size and SHA-256, measured
# 2026-11-26. The host publishes a SHA-1 of the file (its oc-checksum header,
# e1506282faf66ca10e8ab50ee26bd542b7b9ff0a), which that download matched.
BEAT_THIS_FINAL0_URL = "https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/final0.ckpt"
BEAT_THIS_FINAL0_SHA256 = "8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331"
BEAT_THIS_FINAL0_SIZE = 81_058_141

BEATGRID_SR = 22050
BEATGRID_HOP = 512
# Interior gaps: the model only emits beats where it hears them, so a section
# with no drums leaves a hole -- 5.26 s on the Welcome To Paradise breakdown,
# where the drums stem RMS drops to 0.008 against 0.098 for the whole stem. A
# click that stops for five seconds reads as a bug, so gaps that are a clean
# multiple of the local period are subdivided at that period. Both endpoints
# are real detected beats, so the filled beats cannot drift out of the section.
# How far the implied period (gap / inserted-beat count) may sit from the local
# period. Judged per inserted beat, not across the whole gap. 0.15 fills the
# 5.26 s Welcome To Paradise hole (residual 3.1%) while refusing a 1.54x
# interval, which at 0.35 was being split into two beats 23% too fast -- audible
# as a stumble rather than a repair.
BEATGRID_GAP_FILL_MAX_RESIDUAL = 0.15
BEATGRID_GAP_LOCAL_WINDOW = 8  # intervals either side used for the local period
# Gap filling, the grid-consistency pass and edge extension all assume a locally
# regular pulse. On genuinely irregular material they do harm: on Dance of
# Eternity they inserted 85 beats and "corrected" 269 of 1059, wrecking a grid
# the detector had tracked adequately.
#
# The gate is interquartile range over median interval, NOT the coefficient of
# variation. A single drum-free section inflates cv enormously while the pulse
# either side is perfectly steady -- Welcome To Paradise measures cv 0.535 and
# IQR/median 0.054. Measured: 0.054 (regular punk with one 5 s hole), 0.025
# (steady rock), 0.531 (108 time-signature changes). A 10x separation, so the
# threshold sits comfortably in the middle.
BEATGRID_MAX_IRREGULARITY = 0.20
# Phase check. A tracker can land the right tempo on the wrong half of the beat,
# putting every click in a gap between hits -- measured on a bare repeated-kick
# pattern where the whole grid sat in silence and refinement rejected all 45
# beats for having no transient to snap to. Shifting the grid by half a beat is
# accepted only when it improves onset support by this factor, so a grid that is
# already correct (where off-beat hi-hats give the wrong phase *some* support)
# is never flipped.
BEATGRID_PHASE_FLIP_RATIO = 2.0
# Beat times out of librosa land on the 512-hop grid, i.e. quantised to ~23 ms.
# A click carrying that error flams audibly against the drums, so beats are
# refined against a much finer onset envelope (~2.9 ms) and then parabolically
# interpolated to sub-frame precision. The search window is deliberately under
# half a coarse hop: wide enough to correct quantisation, far too narrow to
# drag a beat onto a neighbouring sixteenth.
BEATGRID_REFINE_HOP = 32
# Temporal precision is set by the analysis *window*, not the hop: onset_strength
# defaults to a 2048-sample (93 ms) FFT, which smears a transient far too much to
# localise it. 512 samples (23 ms) with 64 mel bands measured a 0.19 ms standard
# deviation against synthetic transients, versus 4.8 ms at the default. Dropping
# n_mels alongside n_fft avoids empty mel filters at this resolution.
BEATGRID_REFINE_NFFT = 512
BEATGRID_REFINE_MELS = 64
# Must comfortably exceed half the coarse hop (~11.6 ms) or the true peak falls
# outside the search window and refinement makes things *worse* than it found
# them -- measured 10.9 ms worst-case error at a 20 ms window versus 2.0 ms at
# 30 ms, because the coarse quantisation phase beats against the beat interval
# and periodically pushes the true peak past the edge. 30 ms stays under a
# sixteenth note (50 ms) even at the 300 BPM ceiling, so it can never snap to a
# neighbouring subdivision. Widening beyond 30 ms measured identically, so this
# is the knee, not a guess.
BEATGRID_REFINE_WINDOW = 0.030  # seconds, floor for the search window
# Both the search window and the move limit scale with the beat interval, because
# what they have to correct is detector error, and that is a fraction of a beat
# rather than a fixed number of milliseconds. Fixed 30 ms/29 ms values were sized
# for librosa's 23 ms hop and left a 46 ms model error uncorrectable at 90 BPM.
# Ceilings keep the window under a sixteenth note at any plausible tempo.
BEATGRID_REFINE_WINDOW_OF_BEAT = 0.15
BEATGRID_REFINE_WINDOW_MAX = 0.100
BEATGRID_REFINE_MOVE_OF_BEAT = 0.10
BEATGRID_REFINE_MOVE_MIN = 0.029
BEATGRID_REFINE_MOVE_MAX = 0.070
# Peak-picking threshold for the onset list the grid editor snaps to, as a
# multiple of this percentile of the onset envelope. Tuned against an
# independent spectral-flux detector on two real tracks: this pair lands within
# 1.01-1.13x of its onset count, while a lower bar detects 3-5x too many and
# would let a dragged beat snap to noise. The percentile must stay high --
# the envelope is mostly zeros, so the 65th percentile is literally 0.
BEATGRID_ONSET_PERCENTILE = 90
BEATGRID_ONSET_DELTA_MULT = 1.5
# Hard cap on onsets shipped to the client, dropped weakest-first.
BEATGRID_MAX_ONSETS = 6000

# Leading silence (the "Skip silence at the start" option, #1422). Peak level
# below which a sample counts as silence. -66 dBFS is about 1/2000 of full
# scale: beneath the noise floor of any recording that was played to someone,
# and far above the dither and the separator's residue on a stem of true
# silence (below -80). Chosen for caution, not measured: it is only ever the
# level up to which the start is skipped, never a level that is cut out.
LEADING_SILENCE_THRESHOLD_DB = -66.0
# Kept before the first sound, so a soft attack is never clipped.
LEADING_SILENCE_MARGIN_SEC = 0.05
# A silence this short is not worth moving the start for.
LEADING_SILENCE_MIN_SEC = 0.25
# How far into a song to look. A song still silent here is not "a bit of
# silence at the start" (a silent track, or a hidden one): it is left as it is.
LEADING_SILENCE_MAX_SEC = 60.0
# The same bound has to apply to *interpolated* beats, not just snapped ones,
# and as a fraction of a beat rather than of the hop. Beats in a drum-free
# section have no peak to snap to, so they are positioned by interpolation over
# beat index -- and without a clamp that interpolation happily redistributes a
# 5 s silent gap, which measured a 4001 ms displacement on one beat of Welcome
# To Paradise (138x the 29 ms snap limit). Refinement sharpens where a beat
# sits; it must never decide which pulse a beat belongs to.
BEATGRID_REFINE_MAX_INTERP_FRAC = 0.25
# An onset peak must clear this percentile of the whole envelope to count as a
# real hit. Below it, the beat is treated as unplayed and its position is
# interpolated from its neighbours instead of snapped to noise.
BEATGRID_REFINE_PERCENTILE = 70
# A beat counts as "confirmed" when a detected onset lands within this fraction
# of the median beat interval. 0.15 of a 500 ms beat is 75 ms -- wide enough to
# absorb human feel and hop quantisation, tight enough that a half-time or
# double-time grid error fails the check.
BEATGRID_ONSET_TOL_FRAC = 0.15
BEATGRID_ONSET_TOL_MAX = 0.07  # absolute ceiling on the above, seconds
# Max height for the MP4 video stream pulled from YouTube (issue #219).
# Capped to keep downloads reasonable; 1080p of a full song is large.
VIDEO_MAX_HEIGHT = max(144, _env_int("STEMDECK_VIDEO_MAX_HEIGHT", 720))


# Output options for every WAV ffmpeg writes. Without them the muxer inserts a
# LIST/INFO chunk (ISFT "Lavf...", plus any tags carried over from the input)
# between fmt and data. That is valid RIFF, but hardware players and samplers
# that only parse the canonical 44-byte header refuse the file. Both flags are
# needed: -map_metadata -1 drops inherited tags, +bitexact drops the encoder tag.
WAV_PLAIN_HEADER_ARGS = ("-map_metadata", "-1", "-fflags", "+bitexact")


def ffmpeg_executable() -> str:
    """Return the preferred FFmpeg executable.

    In portable mode, setup places FFmpeg under DATA_DIR/ffmpeg. Prefer that
    binary when present; otherwise fall back to PATH so local dev and Docker
    keep working exactly as before.
    """
    return str(FFMPEG_BIN) if FFMPEG_BIN.is_file() else "ffmpeg"


def ffprobe_executable() -> str:
    """Return the preferred ffprobe executable (same bundled dir as ffmpeg)."""
    return str(FFPROBE_BIN) if FFPROBE_BIN.is_file() else "ffprobe"


def ffmpeg_dir() -> Path | None:
    """The directory holding the FFmpeg this process actually runs, or None.

    PATH and yt-dlp both need a directory, and they used to be given
    FFMPEG_DIR: in a desktop install always data/ffmpeg, whatever setup had
    concluded about what lives there. Setup can reject that copy and settle on
    another -- an Intel pair on Apple Silicon (#637), a build missing an
    encoder -- and tell the backend through STEMDECK_FFMPEG/STEMDECK_FFPROBE,
    which ffmpeg_executable() honours. PATH and yt-dlp never got the message,
    so separation used the verified binary while every YouTube import ran the
    rejected one (#651).

    So the directory is derived from the binary, which makes it one answer
    everywhere. It also covers data/ffmpeg/bin/, the nested layout setup
    accepts (#248): yt-dlp was handed data/ffmpeg there, which holds no binary
    at all, and yt-dlp does not fall back to PATH from a directory it was
    given.

    None when there is no single directory to hand over: no binaries (Docker,
    or a source checkout with FFmpeg on PATH, where PATH is already right), or
    ffmpeg and ffprobe in different places. yt-dlp takes one directory and
    looks for both in it, so a split pair is left to PATH, where the desktop
    shell has already put the verified directory first.

    A hand-set STEMDECK_FFMPEG_DIR is still honoured: FFMPEG_BIN defaults to a
    file inside it.

    Evaluated per call, not bound at import, so nothing has to agree with a
    value captured before the environment was final.
    """
    if not (FFMPEG_BIN.is_file() and FFPROBE_BIN.is_file()):
        return None
    directory = FFMPEG_BIN.resolve().parent
    if FFPROBE_BIN.resolve().parent != directory:
        return None
    return directory


def configure_portable_environment() -> None:
    """Keep generated caches inside the portable data folder when requested.

    This is intentionally best-effort. It only sets variables that are still
    unset, so explicit caller/env choices win.
    """
    # FFmpeg first on PATH for anything that runs a bare `ffmpeg`, Demucs
    # decoding a compressed source among them. See ffmpeg_dir() for why this is
    # the verified binary's directory and not FFMPEG_DIR.
    directory = ffmpeg_dir()
    if directory is not None:
        path = os.environ.get("PATH", "")
        ffmpeg_path = str(directory)
        if ffmpeg_path not in path.split(os.pathsep):
            os.environ["PATH"] = ffmpeg_path + (os.pathsep + path if path else "")
        logger.info("FFmpeg directory: %s", directory)
    else:
        logger.info("FFmpeg directory: none of our own, resolving from PATH")
    # Said out loud because the failure it prevents was silent: a data-directory
    # FFmpeg that is not the one in use is the copy setup rejected, and the
    # error a user sees if it is ever run names that binary (#651). Not said
    # for data/ffmpeg/bin/, which is the same install in its nested layout.
    if FFMPEG_DIR.is_dir() and (
        directory is None or not directory.is_relative_to(FFMPEG_DIR.resolve())
    ):
        logger.info(
            "Not using %s: the FFmpeg in use is %s",
            FFMPEG_DIR,
            directory or "whatever PATH resolves",
        )

    align_torch_home()
    if PORTABLE_DATA_DIR_ENABLED:
        os.environ.setdefault("XDG_CACHE_HOME", str(CACHE_DIR))
        os.environ.setdefault("TORCH_HOME", str(MODELS_DIR / "torch"))


def torch_home_in_models_dir() -> Path:
    """Where torch's own folder (torch.hub's Demucs and beat checkpoints,
    Whisper's weights) sits inside the models folder."""
    return MODELS_DIR / "torch"


def align_torch_home() -> None:
    """Point TORCH_HOME into a models folder the user chose (#1252).

    torch.hub, and Whisper through transcribe.whisper_models_dir(), find their
    files under TORCH_HOME, not MODELS_DIR. The desktop shell passes
    TORCH_HOME=<data>/models/torch to the backend and to the setup's model
    warmup (desktop/src-tauri/src/main.rs): the default models folder, as a
    default, like STEMDECK_DEFAULT_JOBS_DIR. Only the backend knows the folder
    the user chose, so it overrides that default here. Left alone otherwise,
    so a TORCH_HOME a deployment or a developer set keeps winning.

    Without this, a moved models folder would hold the Demucs checkpoints
    while every separation looked for them in the old folder and downloaded
    them there again: several GB on the drive the move was meant to free.

    Called before anything imports torch: by configure_portable_environment
    in the server, and by app.pipeline.warmup, which the shell starts on its
    own. Every worker the server starts inherits the result (they copy
    os.environ)."""
    if MODELS_DIR_CHOSEN:
        os.environ["TORCH_HOME"] = str(torch_home_in_models_dir())


def ensure_runtime_dirs() -> None:
    paths = (
        (JOBS_DIR, CACHE_DIR, DOWNLOADS_DIR, MODELS_DIR, LOGS_DIR)
        if PORTABLE_DATA_DIR_ENABLED
        else (JOBS_DIR,)
    )
    for path in paths:
        path.mkdir(parents=True, exist_ok=True)


# Quantize to grid (#1423, app/pipeline/quantize.py).
# Free space a render needs, as a multiple of the copy's stems in the format
# they are kept in (the plan's own number, shown before the render starts),
# plus the one WAV a stem passes through while it is encoded.
QUANTIZE_DISK_MARGIN = 1.5
# How long a render takes, as seconds per second of audio, per stem. Measured
# once (python-stretch 0.3.1, Windows x64, 24 threads): 1.2 to 1.9 s per 60 s
# stereo stem. Rounded up, since a slower machine takes longer: only an
# estimate the plan shows, never a limit.
QUANTIZE_SECONDS_PER_AUDIO_SECOND = 0.035
# The tail rule of the tempo map: a beat gap that needs a stretch outside the
# engine's range is ignored, not refused, when it starts in the last 5 percent
# of the song. A fade-out, a ritard or applause often has one stray or missing
# beat there, and one such gap should not stop a song whose groove is steady.
# A share of the length (not a number of bars) so it means the same for a 90 BPM
# ballad and a 170 BPM track; about 12 s of a 4 minute song. Anything earlier
# is part of the music and still refuses.
QUANTIZE_TAIL_FRACTION = 0.05
