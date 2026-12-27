"""Runtime, user-toggleable settings (persisted to disk).

These are read live (unlike the env-var constants in config.py, which are fixed
at startup), so the Settings UI can change them without a restart:

- `allow_network`     — whether StemDeck answers requests from other devices.
- `max_duration_sec`  — longest track accepted for processing.
- `max_upload_mb`     : largest file one upload may carry, in MB.
- `jobs_dir`          — where extracted stems are written (needs a restart).
- `models_dir`        - where model weights are kept (needs a restart, #1252).
- `playlist_max_items` — how many tracks one playlist import may queue.
- `video_max_height`  — max video resolution for MP4 export / YouTube pulls.
- `export_sample_rate` — sample rate for exported mixes/regions (WAV/FLAC/MP3).
- `demucs_device`     — compute device for separation: auto | cuda | mps | cpu.
- `separation_quality` — demucs shift-averaging: standard | best (2x slower).
- `stem_models`       - the model per stem: {stem: "auto" | a model id}.
- `speed_test`        - the last hardware speed test's result (saved by the test).
- `idle_unload_minutes` - idle minutes before the separation models unload (0 never).
- `cookies_file`      — optional cookies.txt handed to yt-dlp for YouTube.
- `online_sources`    - whether search and link import (yt-dlp) may run (off).
- `auto_delete_jobs`  — whether finished jobs are deleted after a while (off).
- `auto_delete_days`  — how long they are kept when that is on.
- `acoustid_api_key`  - the user's AcoustID key, for fingerprint identification.
- `discogs_token`     - the user's Discogs token, for band profiles.
- `transcribe_lyrics` - Whisper lyrics when none are found: auto | on | off.
- `transcribe_<stem>`  - MIDI from that stem may be made: auto | off, for each of
                        vocals, drums, bass, guitar, piano and other.
- `transcribe_detail` - how much detail MIDI keeps: balanced | detailed | clean.
- `transcribe_<stem>_engine` - the engine that makes that stem's MIDI: one of
                        midi_engines.for_stem(stem) (transcribe_piano_engine
                        predates the others and keeps its name and values).
- `muscriptor_dir`    - the folder holding the MuScriptor weights the person brings.
- `muscriptor_terms`  - whether the person accepted those weights' terms.
- `deformer_dir`      - the folder holding the DeFormer weights the person brings.
- `deformer_files`    - which of those files were checked, with their size and age.
- `deformer_terms`    - whether the person accepted the DeFormer weights' terms.
- `deformer_cpu`      - whether DeFormer may run on the processor (off).
- `deformer_vram_limit_gb`, `deformer_ram_limit_gb` - the most memory DeFormer
                        may use; absent for automatic.
- `video_encoder`     - H.264 encoder of the take render: auto | cpu | an encoder.
- `stem_format`       - how new songs' stems are stored: wav | mp3 | opus (#783, #1178).
- `stem_mp3_kbps`     - the MP3 bitrate when stem_format is mp3: 128 | 192 | 256.
- `master_volume_db`  - the playback level of Practice, Advanced and Performance, in dB
                        from -60 to +6 (0, today's level, when never set).

Defaults fall back to the config.py constants (which honor their env vars), so
nothing changes until the user overrides a value.
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import threading
import time
import uuid
from pathlib import Path

from app.core import device_reason, memory, speed_test, stem_models
from app.core.config import (
    DATA_DIR,
    DEFAULT_STEM_STORAGE,
    IDLE_UNLOAD_MINUTES,
    IDLE_UNLOAD_MINUTES_MAX,
    MAX_DURATION_SEC,
    MAX_UPLOAD_MB,
    MIDI_DEFAULT_DETAIL,
    MIDI_DETAILS,
    MIDI_STEMS,
    PLAYLIST_MAX_ITEMS,
    STEM_FORMAT_CHOICES,
    STEM_MP3_KBPS_CHOICES,
    VIDEO_ENCODER_CHOICES,
    VIDEO_MAX_HEIGHT,
    available_torch_devices,
    detect_torch_device,
)

_log = logging.getLogger("stemdeck.settings")

_SETTINGS_PATH = DATA_DIR / "settings.json"
_LOCK = threading.RLock()
_state: dict | None = None  # whole settings dict, loaded lazily

# Clamp bounds. Max track length is capped at 60 min (the product ceiling).
_DURATION_MIN, _DURATION_MAX = 60, 3600  # 1 min .. 60 min
# Published through /api/settings so the UI reads the ceiling rather than
# keeping its own copy of it.
DURATION_MIN_SEC, DURATION_MAX_SEC = _DURATION_MIN, _DURATION_MAX
# Max file size, in MB. The floor keeps a typo from refusing every song. The
# ceiling is 2 GB: request.form() spools an upload to a temp file past 1 MB
# (memory stays flat), and the file is then copied into the job folder, so a
# full-size upload needs about twice its size free on disk for a moment. The
# desktop shell's drop backstop is set to this ceiling (dropin.rs).
_UPLOAD_MIN_MB, _UPLOAD_MAX_MB = 50, 2048
UPLOAD_MIN_MB, UPLOAD_MAX_MB = _UPLOAD_MIN_MB, _UPLOAD_MAX_MB
_HEIGHT_MIN, _HEIGHT_MAX = 144, 2160
_PLAYLIST_MIN, _PLAYLIST_MAX = 1, 200
_PORT_MIN, _PORT_MAX = 1024, 65535
DEFAULT_PORT = 8000

# Sample rates offered for mix/region export. 44.1 kHz (the Demucs stem rate, so
# the default is a pass-through) covers most samplers and DAWs; the others cover
# hardware that demands a specific rate (e.g. an Akai MPC rejecting 48 kHz).
EXPORT_SAMPLE_RATES = (22050, 32000, 44100, 48000)
DEFAULT_EXPORT_SAMPLE_RATE = 44100


def _default_allow_network() -> bool:
    # STEMDECK_ALLOW_NETWORK takes precedence when set explicitly.
    # Otherwise: desktop keeps network off (user opts in via UI toggle);
    # server/Docker deployments open it by default since network access is
    # the entire point of a headless deployment.
    env = os.environ.get("STEMDECK_ALLOW_NETWORK")
    if env is not None:
        return env.strip() == "1"
    return os.environ.get("STEMDECK_DESKTOP") != "1"


def _read_json_dict(path: Path) -> dict | None:
    """Parse `path` as a JSON object.

    None means "there is nothing usable here" -- absent, unreadable, not JSON,
    or JSON that is not an object. Callers that need to tell *absent* from
    *unusable* must check existence themselves; that distinction is the whole
    point of _load below."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except Exception:
        _log.warning("could not read settings from %s", path, exc_info=True)
        return None
    return data if isinstance(data, dict) else None


def fsync_dir(directory: Path) -> None:
    """Make a rename in `directory` durable. POSIX only: Windows cannot open a
    directory for fsync, and NTFS journals the rename itself."""
    if os.name == "nt":
        return
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass  # some filesystems (network shares) refuse; the rename still happened
    finally:
        os.close(fd)


def _atomic_write_json(path: Path, data: dict) -> bool:
    """Write `data` to `path` so an interrupted write cannot destroy what was
    there before.

    write_text() truncates first and writes second, so a process that dies in
    between leaves a file that exists and does not parse -- which _load then
    could not distinguish from a first run, and the next setting change
    persisted a one-key file over it (#509). Same
    same-directory temp + replace the registry already uses; the temp name is
    unique per call so two concurrent writers cannot interleave on it.

    The bytes are on the disk before the rename, as in the registry: this file
    holds jobs_dir, and a power cut that left it torn after a library move would
    bring the app back to the folder the songs left."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(data))
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
        fsync_dir(path.parent)
    except Exception:
        _log.warning("could not persist settings to %s", path, exc_info=True)
        return False
    return True


def quarantine_corrupt(path: Path, what: str = "settings") -> Path | None:
    """Move an unusable file aside rather than leaving it to be overwritten by
    the next save. Returns where it went, or None if it could not be moved.

    Renaming keeps the bytes for diagnosis. Deleting or writing over them
    destroys the only remaining evidence of what the user had configured.
    Shared with the registry (app/core/registry.py), whose file has the same
    problem; `what` only names the file in the log."""
    try:
        stamp = int(time.time())
        target = path.with_name(f"{path.name}.corrupt-{stamp}")
        n = 1
        while target.exists():  # a second quarantine within the same second
            target = path.with_name(f"{path.name}.corrupt-{stamp}-{n}")
            n += 1
        path.replace(target)
        _log.warning("%s at %s were unreadable; moved aside to %s", what, path, target)
        return target
    except OSError:
        _log.warning("could not move unreadable %s at %s aside", what, path, exc_info=True)
        return None


_quarantine_corrupt = quarantine_corrupt


def _load() -> dict:
    """Read settings, telling "no file yet" apart from "file we cannot read".

    Conflating the two is what lost real user settings: a torn write left an
    unparsable file, this returned {} exactly as it would on a first run, and
    the next set_*() then persisted a single key over it."""
    if not _SETTINGS_PATH.exists():
        return {}  # no settings file yet — genuine first run; use defaults

    data = _read_json_dict(_SETTINGS_PATH)
    if data is not None:
        return data

    # The file is there but unusable. Preserve it for diagnosis.
    _quarantine_corrupt(_SETTINGS_PATH)
    return {}


def _ensure() -> dict:
    global _state
    if _state is None:
        _state = _load()
    return _state


def _save() -> bool:
    """Write settings.json. Best-effort for most settings (read-only FS,
    permissions: the in-memory value still applies for this session, so a
    caller here does not fail its request over it) -- but the write outcome
    is still reported back, because one caller (set_jobs_dir) is coupled to
    something irreversible enough that silently swallowing a failure there
    would be actively misleading rather than merely inconvenient (#403)."""
    return _atomic_write_json(_SETTINGS_PATH, _ensure())


def _num(v: object) -> int | None:
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


# ── allow_network ──
def get_allow_network() -> bool:
    with _LOCK:
        v = _ensure().get("allow_network")
        return v if isinstance(v, bool) else _default_allow_network()


def set_allow_network(value: bool) -> bool:
    with _LOCK:
        _ensure()["allow_network"] = bool(value)
        _save()
        return bool(value)


# ── auto_delete_jobs / auto_delete_days ──
#
# Whether finished jobs are deleted after a while, and after how long.
#
# Off unless the user says otherwise, and that direction is the whole point.
# Deleting a finished separation destroys work that cannot be recovered, so the
# behaviour of an install nobody has configured has to be "keep it". It used to
# be the reverse: the sweep ran unless an environment variable switched it off,
# which meant every documented way of starting StemDeck set that variable and
# anyone who started the backend directly silently lost their library within a
# day (#459).
#
# The stored setting wins over the environment, unlike jobs_dir where the env
# pin wins. A mounted volume is not the user's to relocate; how long their own
# work is kept is exactly their call, and StemDeck is single-user with no
# separate operator to protect.
_AUTO_DELETE_DAYS_MIN, _AUTO_DELETE_DAYS_MAX = 1, 365
AUTO_DELETE_DAYS_MIN, AUTO_DELETE_DAYS_MAX = _AUTO_DELETE_DAYS_MIN, _AUTO_DELETE_DAYS_MAX
DEFAULT_AUTO_DELETE_DAYS = 30


def _default_auto_delete_jobs() -> bool:
    """Only an explicit STEMDECK_PERSIST_LIBRARY=0 asks for deletion.

    The variable reads as "persist the library", so 0 means "do not", which is
    the one env-based way left to opt in. Unset, malformed, or 1 all mean keep,
    so a deployment that forgets it loses nothing.
    """
    return os.environ.get("STEMDECK_PERSIST_LIBRARY", "").strip() == "0"


def get_auto_delete_jobs() -> bool:
    with _LOCK:
        v = _ensure().get("auto_delete_jobs")
        return v if isinstance(v, bool) else _default_auto_delete_jobs()


def set_auto_delete_jobs(value: bool) -> bool:
    with _LOCK:
        _ensure()["auto_delete_jobs"] = bool(value)
        _save()
        return bool(value)


def _default_auto_sections() -> bool:
    """Automatic song-structure detection, off until the user asks for it.

    The stage costs a CPU inference pass per job and produces suggestions
    rather than ground truth, so nobody should pay for it without having
    chosen to. STEMDECK_AUTO_SECTIONS=1 turns it on for a deployment that
    wants it from first boot.
    """
    return os.environ.get("STEMDECK_AUTO_SECTIONS", "").strip() == "1"


def _default_auto_lyrics() -> bool:
    """Lyrics found while a song is imported (LRCLIB, then a Whisper
    transcript of the vocals), off until the user turns Detect lyrics on.

    Unlike Detect structure this is a standing choice, kept until changed.
    STEMDECK_AUTO_LYRICS=1 turns it on for a deployment that wants it from
    first boot.
    """
    return os.environ.get("STEMDECK_AUTO_LYRICS", "").strip() == "1"


def get_auto_lyrics() -> bool:
    with _LOCK:
        v = _ensure().get("auto_lyrics")
        return v if isinstance(v, bool) else _default_auto_lyrics()


def set_auto_lyrics(value: bool) -> bool:
    with _LOCK:
        _ensure()["auto_lyrics"] = bool(value)
        _save()
        return bool(value)


def get_auto_sections() -> bool:
    with _LOCK:
        v = _ensure().get("auto_sections")
        return v if isinstance(v, bool) else _default_auto_sections()


def set_auto_sections(value: bool) -> bool:
    with _LOCK:
        _ensure()["auto_sections"] = bool(value)
        _save()
        return bool(value)


def _default_auto_delete_days() -> int:
    """Honour a STEMDECK_JOB_TTL_SECONDS somebody already tuned.

    That knob predates this setting and is in seconds, so it is converted and
    clamped. A TTL shorter than a day becomes one day rather than none: the
    control is in days now, and rounding someone's one-hour sweep down to zero
    would turn a deliberately aggressive setting into a much slower one.
    """
    raw = os.environ.get("STEMDECK_JOB_TTL_SECONDS", "").strip()
    if raw:
        try:
            days = round(int(raw) / 86400) or _AUTO_DELETE_DAYS_MIN
        except ValueError:
            return DEFAULT_AUTO_DELETE_DAYS
        return max(_AUTO_DELETE_DAYS_MIN, min(_AUTO_DELETE_DAYS_MAX, days))
    return DEFAULT_AUTO_DELETE_DAYS


def get_auto_delete_days() -> int:
    with _LOCK:
        v = _num(_ensure().get("auto_delete_days"))
        if v is None:
            return _default_auto_delete_days()
        return max(_AUTO_DELETE_DAYS_MIN, min(_AUTO_DELETE_DAYS_MAX, v))


def set_auto_delete_days(value: int) -> int:
    clamped = max(_AUTO_DELETE_DAYS_MIN, min(_AUTO_DELETE_DAYS_MAX, int(value)))
    with _LOCK:
        _ensure()["auto_delete_days"] = clamped
        _save()
        return clamped


# ── max_duration_sec ──
def get_max_duration_sec() -> int:
    with _LOCK:
        v = _num(_ensure().get("max_duration_sec"))
        return max(_DURATION_MIN, min(_DURATION_MAX, v)) if v is not None else MAX_DURATION_SEC


def set_max_duration_sec(value: int) -> int:
    with _LOCK:
        clamped = max(_DURATION_MIN, min(_DURATION_MAX, int(value)))
        _ensure()["max_duration_sec"] = clamped
        _save()
        return clamped


# ── max_upload_mb ──
def get_max_upload_mb() -> int:
    with _LOCK:
        v = _num(_ensure().get("max_upload_mb"))
        if v is None:
            v = MAX_UPLOAD_MB
        return max(_UPLOAD_MIN_MB, min(_UPLOAD_MAX_MB, v))


def set_max_upload_mb(value: int) -> int:
    with _LOCK:
        clamped = max(_UPLOAD_MIN_MB, min(_UPLOAD_MAX_MB, int(value)))
        _ensure()["max_upload_mb"] = clamped
        _save()
        return clamped


# ── jobs_dir ──
# Where extracted stems are written. Read by config.py at import time (straight
# from settings.json, to avoid importing this module from there), so a change
# only takes effect on the next start -- which is also when the move that goes
# with it has finished. Absent means "wherever the default puts it".
def get_jobs_dir() -> str | None:
    with _LOCK:
        value = _ensure().get("jobs_dir")
        return value if isinstance(value, str) and value.strip() else None


def set_jobs_dir(value: str | None) -> tuple[str | None, bool]:
    """Persist the jobs folder choice. Returns (resolved_value, persisted).

    Unlike every other setting in this module, a failed persist here is not a
    minor inconvenience: this is called only after move_library() has already
    physically relocated the user's library (POST /api/settings/stems-location
    in app/main.py), so quietly keeping the in-memory value "for this session"
    and reporting success would mean the app comes back to the OLD (now-empty)
    folder on the very next restart, with the real data sitting at a location
    nothing points at any more (#403). The caller must check `persisted` and
    tell the user the truth rather than assume a 200 means the choice stuck."""
    with _LOCK:
        if value is None or not str(value).strip():
            _ensure().pop("jobs_dir", None)
            return None, _save()
        resolved = str(Path(str(value)).expanduser().resolve())
        _ensure()["jobs_dir"] = resolved
        return resolved, _save()


# ── models_dir ──
# Where model weights are kept (#1252). Read by config.py at import time, like
# jobs_dir, so a change takes effect on the next start. Written only by
# POST /api/settings/models-location, after the models were copied there and
# checked (app/core/models_location.py). Absent means DATA_DIR/models.
def get_models_dir() -> str | None:
    with _LOCK:
        value = _ensure().get("models_dir")
        return value if isinstance(value, str) and value.strip() else None


def set_models_dir(target: Path, *, moved_from: Path) -> bool:
    """Keep `target` as the models folder, in one write with every other
    setting that names a folder inside `moved_from`, the folder the models
    were copied out of. Returns whether settings.json took it.

    Those other settings are muscriptor_dir and deformer_dir: Settings
    suggests a folder inside the models folder for the weights the person
    brings, and the move copies it with the rest. Left naming the old folder,
    which the move then empties, MuScriptor or DeFormer would stop working
    after the restart. The DeFormer files' recorded ages move with them: the
    copy has a new modification time, and the move checked it byte for byte
    against the original (models_location._copy_checked), so the record is
    taken from the copy when it is still the size that was checked.

    One write, so a failure leaves both as they were: the caller then keeps
    the old folder whole and removes the copies (#403 is why the result is
    returned rather than swallowed)."""
    target = target.expanduser().resolve()
    moved_from = moved_from.expanduser().resolve()
    with _LOCK:
        state = _ensure()
        before = dict(state)
        state["models_dir"] = str(target)
        muscriptor = state.get("muscriptor_dir")
        if isinstance(muscriptor, str) and muscriptor.strip():
            try:
                inside = Path(muscriptor).expanduser().resolve().relative_to(moved_from)
            except (OSError, ValueError, RuntimeError):
                inside = None
            if inside is not None:
                state["muscriptor_dir"] = str(target / inside)
        _move_deformer_dir(state, target, moved_from)
        if _save():
            return True
        # Not on the disk: this process must not act on it either.
        state.clear()
        state.update(before)
        return False


# ── cookies_file ──
# Path to a Netscape-format cookies.txt handed to yt-dlp as `cookiefile`.
#
# This exists because YouTube's bot check ("Sign in to confirm you're not a
# bot") has no other remedy: yt-dlp ships no PO token generator, so an IP that
# YouTube has flagged cannot import anything without credentials (#432).
#
# Deliberately a file path and not `cookiesfrombrowser`: reading a live browser
# profile means touching the user's logged-in session on disk, and yt-dlp can
# only do it reliably while that browser is closed. Exporting a cookies.txt is
# an explicit, revocable act the user controls.
#
# Empty by default, and that matters. Supplying cookies makes yt-dlp skip every
# client that does not support them, which removes the unauthenticated fallback
# clients that work for most people today. Turning this on when you do not need
# it makes imports worse, not better.
def get_cookies_file() -> str | None:
    with _LOCK:
        value = _ensure().get("cookies_file")
        return value if isinstance(value, str) and value.strip() else None


def set_cookies_file(value: str | None) -> str | None:
    """Persist the cookies.txt path, or clear it when given empty/None.

    Raises ValueError when the path does not point at a readable file, so the
    Settings UI can say so immediately rather than the user discovering it as a
    failed import an hour later.

    Only a file inside the data folder is accepted, and a bare name is looked
    up there. Anyone who can reach Settings (the LAN, with network access on)
    could otherwise point yt-dlp at any file on the machine, and yt-dlp echoes
    each line it cannot parse into the backend log. One error for outside,
    missing and unreadable, so the answer says nothing about other paths. A
    path saved before this rule keeps working until it is changed.
    """
    with _LOCK:
        if value is None or not str(value).strip():
            _ensure().pop("cookies_file", None)
            _save()
            return None
        resolved = None
        try:
            # Checked by name before resolve() touches the disk: resolving a
            # \\host\share path opens it, and Windows sends the user's NTLM
            # hash to that host. Checked again after, for a symlink out.
            named = Path(os.path.normpath(DATA_DIR / Path(str(value)).expanduser()))
            if named.is_relative_to(DATA_DIR):
                candidate = named.resolve()
                if candidate.is_relative_to(DATA_DIR.resolve()) and candidate.is_file():
                    with candidate.open("rb") as fh:
                        fh.read(1)
                    resolved = candidate
        except (OSError, ValueError, RuntimeError):
            # A NUL byte, a bad Windows name or a symlink loop: the same answer.
            resolved = None
        if resolved is None:
            raise ValueError("cookies file must be a readable file in the data folder")
        _ensure()["cookies_file"] = str(resolved)
        _save()
        return str(resolved)


# ── muscriptor_dir, muscriptor_terms ──
# The folder that holds the MuScriptor weights the person downloaded
# (app/core/muscriptor_weights.py says what it must hold), and whether they
# accepted the weights' terms in Settings, Models: CC BY-NC 4.0,
# non-commercial, provided primarily for research by Kyutai and Mirelo, and
# the rights to the music they transcribe are theirs to have. The folder is
# only ever named here: nothing is copied out of it or written into it.
#
# The engine runs only with both (app/pipeline/midi.py): a folder set by
# hand in settings.json without the terms is not enough. The folder is
# checked again before every run, since its files may have moved since.
# Only a stored JSON true is an acceptance, as for online_sources.
def get_muscriptor_dir() -> str | None:
    with _LOCK:
        value = _ensure().get("muscriptor_dir")
        return value if isinstance(value, str) and value.strip() else None


def set_muscriptor_dir(value: str | None, *, root: Path | None) -> str | None:
    """Keep the folder ``value`` names, or forget it when given empty/None.
    ``root``: the folder it must be inside (muscriptor_weights.check), None
    for any local folder. Raises muscriptor_weights.WeightsError, whose
    message never names the path. Returns the resolved folder kept."""
    from app.core import muscriptor_weights

    if value is None or not str(value).strip():
        with _LOCK:
            _ensure().pop("muscriptor_dir", None)
            _save()
        return None
    # Checked outside the lock: it reads files, which may be slow.
    weights = muscriptor_weights.check(value, root=root)
    with _LOCK:
        _ensure()["muscriptor_dir"] = str(weights.folder)
        _save()
    return str(weights.folder)


def get_muscriptor_terms() -> bool:
    with _LOCK:
        return _ensure().get("muscriptor_terms") is True


def set_muscriptor_terms(value: bool) -> bool:
    with _LOCK:
        _ensure()["muscriptor_terms"] = value is True
        _save()
        return value is True


# ── deformer_dir, deformer_files, deformer_terms ──
# The folder that holds the DeFormer weights the person downloaded
# (app/core/deformer_weights.py says what it must hold), which of its files
# were checked against the pins (deformer_files: model id -> {"size",
# "mtime_ns"}, written with the folder, never alone), and whether they
# accepted the weights' terms: Meta's CC BY-NC 4.0, non-commercial use only.
# The folder is only ever named here: nothing is copied out of it or written
# into it.
#
# A DeFormer is available only with all three (stem_models.brought_ready): a
# folder set by hand in settings.json without the terms is not enough, and a
# file is taken as checked only while it is still the size and age recorded
# when it was hashed. Only a stored JSON true is an acceptance, as for
# online_sources. Taking the terms back keeps the folder and the per-stem
# choices: every DeFormer choice then resolves to the recommendation, and
# accepting again brings them back as they were.
def get_deformer_dir() -> str | None:
    with _LOCK:
        value = _ensure().get("deformer_dir")
        return value if isinstance(value, str) and value.strip() else None


def _deformer_records(weights) -> dict[str, dict[str, int]]:
    return {
        model_id: {"size": checked.size, "mtime_ns": checked.mtime_ns}
        for model_id, checked in weights.files.items()
    }


def set_deformer_dir(value: str | None, *, root: Path | None):
    """Keep the folder ``value`` names and the files checked in it, or forget
    both when given empty/None. ``root``: the folder it must be inside
    (deformer_weights.check), None for any local folder. Raises
    deformer_weights.WeightsError, whose message never names the path.
    Returns the deformer_weights.Weights kept, or None. Blocking: the first
    check of a file hashes it."""
    from app.core import deformer_weights

    if value is None or not str(value).strip():
        with _LOCK:
            state = _ensure()
            state.pop("deformer_dir", None)
            state.pop("deformer_files", None)
            _save()
        return None
    # Checked outside the lock: it reads and hashes files, which is slow.
    weights = deformer_weights.check(value, root=root)
    with _LOCK:
        state = _ensure()
        state["deformer_dir"] = str(weights.folder)
        state["deformer_files"] = _deformer_records(weights)
        _save()
    return weights


def get_deformer_terms() -> bool:
    with _LOCK:
        return _ensure().get("deformer_terms") is True


def set_deformer_terms(value: bool) -> bool:
    """Keep whether the terms are accepted. Anything but True is "not
    accepted": the API refuses a value that is not a JSON boolean before
    this is reached."""
    with _LOCK:
        _ensure()["deformer_terms"] = value is True
        _save()
        return value is True


# ── deformer_cpu, deformer_vram_limit_gb, deformer_ram_limit_gb ──
# What the person lets DeFormer use (stem_models.DeformerPolicy).

DEFORMER_LIMIT_KINDS = ("vram", "ram")


def get_deformer_cpu() -> bool:
    with _LOCK:
        return _ensure().get("deformer_cpu") is True


def set_deformer_cpu(value: bool) -> bool:
    with _LOCK:
        _ensure()["deformer_cpu"] = value is True
        _save()
        return value is True


def deformer_limit_range(kind: str) -> tuple[int, int] | None:
    """(lowest, highest) GB a person may set for ``kind`` on this computer:
    never more than it has. None when it has too little for DeFormer to use a
    limit at all, or does not say how much it has."""
    if kind == "vram":
        total, low = stem_model_vram_mb("cuda"), stem_models.DEFORMER_MIN_VRAM_LIMIT_GB
        if total is None or total < stem_models.DEFORMER_MIN_VRAM_MB:
            return None
    else:
        total, low = memory.total_ram_mb(), stem_models.DEFORMER_MIN_RAM_LIMIT_GB
    if total is None or total // 1024 < low:
        return None
    return low, total // 1024


def check_deformer_limit(kind: str, value: object) -> int | None:
    """``value`` as a limit in whole GB, None for automatic. ValueError, whose
    message names the range, for anything else."""
    if value is None:
        return None
    bounds = deformer_limit_range(kind)
    if bounds is None:
        raise ValueError(f"deformer_{kind}_limit_gb cannot be set on this computer")
    low, high = bounds
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise ValueError(f"deformer_{kind}_limit_gb must be a whole number from {low} to {high}")
    return value


def get_deformer_limit(kind: str) -> int | None:
    """The saved limit in GB, held to what this computer has now (a settings
    file can come from a bigger one), or None for automatic."""
    with _LOCK:
        value = _ensure().get(f"deformer_{kind}_limit_gb")
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    bounds = deformer_limit_range(kind)
    if bounds is None:
        return None
    return max(bounds[0], min(bounds[1], value))


def set_deformer_limit(kind: str, value: object) -> int | None:
    checked = check_deformer_limit(kind, value)
    with _LOCK:
        if checked is None:
            _ensure().pop(f"deformer_{kind}_limit_gb", None)
        else:
            _ensure()[f"deformer_{kind}_limit_gb"] = checked
        _save()
    return checked


def deformer_policy() -> stem_models.DeformerPolicy:
    """What a job that starts now lets DeFormer use. The processor only where
    the free memory can be read, so the worker can keep its reserve."""
    vram, ram = get_deformer_limit("vram"), get_deformer_limit("ram")
    return stem_models.DeformerPolicy(
        cpu=get_deformer_cpu() and memory.available_ram_mb() is not None,
        vram_limit_mb=None if vram is None else vram * 1024,
        ram_limit_mb=None if ram is None else ram * 1024,
    )


def _deformer_record(state: dict, model_id: str) -> tuple[int, int] | None:
    records = state.get("deformer_files")
    rec = records.get(model_id) if isinstance(records, dict) else None
    if not isinstance(rec, dict):
        return None
    size, mtime_ns = rec.get("size"), rec.get("mtime_ns")
    if any(isinstance(v, bool) or not isinstance(v, int) for v in (size, mtime_ns)):
        return None
    return size, mtime_ns


def get_deformer_stamp(model_id: str) -> tuple[Path, int] | None:
    """(the file, its modification time) of DeFormer ``model_id`` in the
    folder kept, when that file was checked and is still the pinned size and
    the age recorded then; None otherwise. Terms aside. One stat, no hashing:
    the registry calls this whenever it looks at the model."""
    import stat as stat_mod

    model = stem_models.MODELS.get(model_id)
    if model is None or model.brought is None:
        return None
    with _LOCK:
        state = _ensure()
        folder = state.get("deformer_dir")
        record = _deformer_record(state, model_id)
    if not isinstance(folder, str) or not folder.strip() or record is None:
        return None
    size, mtime_ns = record
    if size != model.brought.size:
        return None
    path = Path(folder) / model.brought.name
    try:
        st = os.stat(path)
    except (OSError, ValueError):
        return None
    if not stat_mod.S_ISREG(st.st_mode) or st.st_size != size or st.st_mtime_ns != mtime_ns:
        return None
    return path, mtime_ns


def get_deformer_file(model_id: str) -> Path | None:
    """The checked file of DeFormer ``model_id`` (get_deformer_stamp), or None."""
    stamp = get_deformer_stamp(model_id)
    return stamp[0] if stamp is not None else None


def _move_deformer_dir(state: dict, target: Path, moved_from: Path) -> None:
    """set_models_dir's part for deformer_dir: point it into ``target`` when
    it was inside ``moved_from``, with each checked file's record taken from
    its copy when the copy is the size recorded. Replaces, never mutates,
    the stored records: set_models_dir restores a shallow copy on failure."""
    folder = state.get("deformer_dir")
    if not isinstance(folder, str) or not folder.strip():
        return
    try:
        inside = Path(folder).expanduser().resolve().relative_to(moved_from)
    except (OSError, ValueError, RuntimeError):
        return
    new_folder = target / inside
    state["deformer_dir"] = str(new_folder)
    records: dict[str, dict[str, int]] = {}
    for model_id in stem_models.BROUGHT:
        model = stem_models.MODELS[model_id]
        record = _deformer_record(state, model_id)
        if record is None or model.brought is None:
            continue
        try:
            st = os.stat(new_folder / model.brought.name)
        except OSError:
            continue
        if st.st_size == record[0]:
            records[model_id] = {"size": st.st_size, "mtime_ns": st.st_mtime_ns}
    state["deformer_files"] = records


# ── online_sources ──
# Whether StemDeck may reach YouTube and SoundCloud through yt-dlp at all:
# the search in the top box, its previews, importing a link and expanding a
# playlist (#1089). Off until the user turns it on in Settings, Experimental,
# after accepting that what they search for and import is their own
# responsibility.
#
# Off for an install that has a settings file from before this key existed,
# too. A missing key is off, never migrated to on: the user has not accepted
# anything yet, so nothing may assume they did. No environment variable turns
# it on for the same reason. Only a stored JSON true counts.
def get_online_sources() -> bool:
    with _LOCK:
        return _ensure().get("online_sources") is True


def set_online_sources(value: bool) -> bool:
    with _LOCK:
        _ensure()["online_sources"] = bool(value)
        _save()
        return bool(value)


# ── playlist_max_items ──
# How many tracks one playlist import may queue. A waiting link costs a registry
# record, so the ceiling is generous; the real reason to keep this adjustable is
# that "import 200 tracks" is a decision about the user's evening, not about
# resources.
def get_playlist_max_items() -> int:
    with _LOCK:
        v = _num(_ensure().get("playlist_max_items"))
        return max(_PLAYLIST_MIN, min(_PLAYLIST_MAX, v)) if v is not None else PLAYLIST_MAX_ITEMS


def set_playlist_max_items(value: int) -> int:
    with _LOCK:
        clamped = max(_PLAYLIST_MIN, min(_PLAYLIST_MAX, int(value)))
        _ensure()["playlist_max_items"] = clamped
        _save()
        return clamped


# ── video_max_height ──
def get_video_max_height() -> int:
    with _LOCK:
        v = _num(_ensure().get("video_max_height"))
        return max(_HEIGHT_MIN, min(_HEIGHT_MAX, v)) if v is not None else VIDEO_MAX_HEIGHT


def set_video_max_height(value: int) -> int:
    with _LOCK:
        clamped = max(_HEIGHT_MIN, min(_HEIGHT_MAX, int(value)))
        _ensure()["video_max_height"] = clamped
        _save()
        return clamped


# ── port ──
# The preferred port the server binds on launch. The desktop launcher reads this
# (default 8000) before spawning the backend; a self-hosted server's --port wins.
# Changing it needs a restart — the socket is bound at startup.
def get_port() -> int:
    with _LOCK:
        v = _num(_ensure().get("port"))
        return max(_PORT_MIN, min(_PORT_MAX, v)) if v is not None else DEFAULT_PORT


def set_port(value: int) -> int:
    with _LOCK:
        clamped = max(_PORT_MIN, min(_PORT_MAX, int(value)))
        _ensure()["port"] = clamped
        _save()
        return clamped


# ── export_sample_rate ──
# Sample rate (Hz) the mix/region export encodes at. Read live per request by the
# mixdown endpoint (app/api/stems.py), so a change applies to the next export
# without a restart. Restricted to a small allowlist rather than clamped: an
# arbitrary rate is more likely a mistake than an intent, and hardware samplers
# only accept specific rates.
def get_export_sample_rate() -> int:
    with _LOCK:
        v = _num(_ensure().get("export_sample_rate"))
        return v if v in EXPORT_SAMPLE_RATES else DEFAULT_EXPORT_SAMPLE_RATE


def set_export_sample_rate(value: int) -> int:
    """Persist an export sample rate. Rejects anything outside the allowlist with
    ValueError (surfaced as a 422) rather than clamping to the nearest rate."""
    try:
        rate = int(value)
    except (TypeError, ValueError):
        raise ValueError("export_sample_rate must be an integer") from None
    if rate not in EXPORT_SAMPLE_RATES:
        raise ValueError(
            "export_sample_rate must be one of: " + ", ".join(map(str, EXPORT_SAMPLE_RATES))
        )
    with _LOCK:
        _ensure()["export_sample_rate"] = rate
        _save()
        return rate


# ── demucs_device ──
# Compute device for stem separation. "auto" (default) resolves to the best
# available device via a hardware probe at job time; "cuda"/"mps"/"cpu" force
# it. Read live per job (app/pipeline/separate.py), so changes apply to the
# NEXT separation without a restart. STEMDECK_DEMUCS_DEVICE seeds the default
# so existing env-based deployments keep their forced device.
_DEVICE_CHOICES = ("auto", "cuda", "mps", "cpu")


def _default_demucs_device() -> str:
    env = os.environ.get("STEMDECK_DEMUCS_DEVICE", "").strip().lower()
    return env if env in ("cuda", "mps", "cpu") else "auto"


def get_demucs_device_choice() -> str:
    """The persisted user choice ("auto" | "cuda" | "mps" | "cpu") -- what the
    Settings UI displays, as opposed to what jobs run on (see below)."""
    with _LOCK:
        v = _ensure().get("demucs_device")
        return v if isinstance(v, str) and v in _DEVICE_CHOICES else _default_demucs_device()


def get_demucs_device() -> str:
    """The device the next separation job will actually use: the forced choice,
    or a fresh hardware probe when the choice is "auto"."""
    choice = get_demucs_device_choice()
    return detect_torch_device() if choice == "auto" else choice


def set_demucs_device(value: str) -> str:
    """Persist a device choice. Forcing "cuda"/"mps" verifies the device is
    actually available first and raises ValueError if not -- rejecting the
    write loudly beats persisting a device that would silently fall back or
    crash the next job (the #247 lesson, applied to the server path)."""
    choice = (value or "").strip().lower()
    if choice not in _DEVICE_CHOICES:
        raise ValueError("demucs_device must be one of: " + ", ".join(_DEVICE_CHOICES))
    if choice in ("cuda", "mps") and choice not in available_torch_devices():
        raise ValueError(f"{choice} is not available on this machine")
    with _LOCK:
        _ensure()["demucs_device"] = choice
        _save()
        return choice


# ── separation_quality ──
# "standard" (default) runs demucs once. "best" adds --shifts 2: demucs
# re-runs separation on a randomly time-shifted copy of the input and
# averages the two -- measurably cleaner stems, at ~2x the separation time.
# Applies on any device; a CPU user who picks "best" is accepting the wait
# knowingly. STEMDECK_SEPARATION_QUALITY seeds the default so existing
# env-based deployments can force it.
_QUALITY_CHOICES = ("standard", "best")


def _default_separation_quality() -> str:
    env = os.environ.get("STEMDECK_SEPARATION_QUALITY", "").strip().lower()
    return env if env in _QUALITY_CHOICES else "standard"


def get_separation_quality() -> str:
    with _LOCK:
        v = _ensure().get("separation_quality")
        return v if isinstance(v, str) and v in _QUALITY_CHOICES else _default_separation_quality()


def set_separation_quality(value: str) -> str:
    choice = (value or "").strip().lower()
    if choice not in _QUALITY_CHOICES:
        raise ValueError("separation_quality must be one of: " + ", ".join(_QUALITY_CHOICES))
    with _LOCK:
        _ensure()["separation_quality"] = choice
        _save()
        return choice


# ── stem_models ──
# Which model separates each selectable stem (app/core/stem_models.py): a dict
# of stem to "auto" or a model id. "auto" (and a missing key, so an install
# from before this reads as all "auto") resolves per job to the recommendation
# for the device that job runs on. Read when separation starts
# (app/pipeline/separate.py), so a change applies to the next separation and a
# running one keeps the plan it started with.
def _saved_stem_models() -> dict:
    v = _ensure().get("stem_models")
    return v if isinstance(v, dict) else {}


def get_stem_model_choices() -> dict[str, str]:
    """The saved choice per stem, all five SELECTABLE_STEMS keys. A value that
    is not one of the stem's choices reads as "auto". A choice that is not
    available on this install is kept as saved: it resolves to the
    recommendation, and Settings marks it. A model the person added is one of
    the choices only while it is usable (stem_models.choices_for); removing
    it scrubs it from here (scrub_stem_model).

    Lock order: this module's _LOCK, then the user-model store's. The store
    never calls back into settings while it holds its own."""
    with _LOCK:
        saved = _saved_stem_models()
        out: dict[str, str] = {}
        for stem in stem_models.SELECTABLE_STEMS:
            v = saved.get(stem)
            ok = isinstance(v, str) and v in stem_models.choices_for(stem)
            out[stem] = v if ok else "auto"
        return out


def check_stem_model_choices(value: object) -> dict[str, str]:
    """``value`` as a whitelisted partial choice, or ValueError with a fixed
    message that never echoes it. Writes nothing; an empty object is valid."""
    if not isinstance(value, dict):
        raise ValueError("stem_models must be an object of stem to model")
    out: dict[str, str] = {}
    for key, raw in value.items():
        if key not in stem_models.SELECTABLE_STEMS:
            raise ValueError(
                "stem_models: unknown stem; choose from " + ", ".join(stem_models.SELECTABLE_STEMS)
            )
        # The whitelist's own strings from here on, never the request's.
        stem = stem_models.SELECTABLE_STEMS[stem_models.SELECTABLE_STEMS.index(key)]
        allowed = ("auto", *stem_models.choices_for(stem))
        choice = raw.strip().lower() if isinstance(raw, str) else None
        if choice not in allowed:
            raise ValueError(f"stem_models.{stem} must be one of: " + ", ".join(allowed))
        choice = allowed[allowed.index(choice)]
        if choice != "auto" and not stem_models.model_available(choice):
            raise ValueError(f"stem_models.{stem}: {choice} is not available on this install")
        out[stem] = choice
    return out


def set_stem_model_choices(patch: object) -> dict[str, str]:
    """Merge ``patch`` into the saved choices and persist them, after the whole
    patch is checked: one bad value changes nothing. Returns every choice."""
    checked = check_stem_model_choices(patch)
    with _LOCK:
        if checked:
            _ensure()["stem_models"] = {**get_stem_model_choices(), **checked}
            _save()
        return get_stem_model_choices()


def stem_model_vram_mb(device: str) -> int | None:
    """The GPU memory the recommendation weighs on ``device``, in MiB: the
    first NVIDIA GPU's total, from nvidia-smi, on "cuda"; None elsewhere and
    when it is not known (an AMD GPU under ROCm, no nvidia-smi)."""
    if device != "cuda":
        return None
    gpu = device_reason.nvidia_gpu()
    mib = gpu.get("memory_mb") if gpu else None
    return mib if isinstance(mib, int) and not isinstance(mib, bool) else None


def resolve_stem_models(device: str) -> dict[str, str]:
    """The model each selectable stem is separated with by a job that starts
    now on ``device`` (the job's real device, not the "auto" choice).

    A stem left on "auto" (or on a choice this install cannot run) takes the
    speed test's plan for ``device`` when a test result is saved and still
    describes this machine; otherwise the static recommendation."""
    choices = get_stem_model_choices()
    plan = stem_models.resolve(
        choices, device, stem_model_vram_mb(device), memory.total_ram_mb(), deformer_policy()
    )
    measured = measured_stem_models(device)
    if measured is None:
        return plan
    for stem in stem_models.SELECTABLE_STEMS:
        choice = choices[stem]
        # A usable model the person added is a valid choice, so a benchmark
        # never overrides it.
        if not (choice in stem_models.choices_for(stem) and stem_models.model_available(choice)):
            plan[stem] = measured[stem]
    return plan


def scrub_stem_model(model_id: str) -> list[str]:
    """Set every stem whose saved choice is ``model_id`` back to "auto" and
    persist it: a model the person removed is never left as a choice.
    Returns the stems that changed. The caller must not hold the user-model
    store's lock (lock order: this module's _LOCK first)."""
    with _LOCK:
        saved = _saved_stem_models()
        changed = [s for s in stem_models.SELECTABLE_STEMS if saved.get(s) == model_id]
        if changed:
            _ensure()["stem_models"] = {
                **saved,
                **{stem: "auto" for stem in changed},
            }
            _save()
        return changed


def recommended_stem_models(device: str) -> dict[str, str]:
    """What "auto" picks per stem on ``device``: the speed test's plan when a
    fresh result is saved, else the static recommendation."""
    vram_mb = stem_model_vram_mb(device)
    static = {
        stem: stem_models.recommended(stem, device, vram_mb)
        for stem in stem_models.SELECTABLE_STEMS
    }
    return measured_stem_models(device) or static


def stem_models_reason(device: str) -> str:
    """Why "auto" picks what it picks on ``device``: the static reason
    (stem_models.recommendation_reason), or "over-budget" when a fresh speed
    test moved the vocals from Kim, which the static rule picks there, to
    htdemucs_6s."""
    vram_mb = stem_model_vram_mb(device)
    reason = stem_models.recommendation_reason(device, vram_mb)
    if reason == "gpu":
        measured = measured_stem_models(device)
        if measured is not None and measured["vocals"] == speed_test.MEASURED_MODEL:
            return "over-budget"
    return reason


def measured_stem_models(device: str) -> dict[str, str] | None:
    """The saved speed test's plan for a job on ``device``, or None when there
    is none, it is stale, the deployment pins its own model, or a model in it
    cannot run here. Kim is allowed only where the static rule allows it."""
    if stem_models.deployment_pinned():
        return None
    vram_mb = stem_model_vram_mb(device)
    kim_ok = stem_models.recommended("vocals", device, vram_mb) == speed_test.KIM
    plan = speed_test.measured_plan(get_speed_test_public(), device, kim_ok)
    if plan is None:
        return None
    if not all(stem_models.model_available(model_id) for model_id in plan.values()):
        return None
    return plan


# ── speed_test ──
# The last hardware speed test (app/core/speed_test.py, Settings, Separation):
# what it measured and recommended, and the hardware it ran on. Replaced by
# every finished run. Read through speed_test.sanitize, so a hand-edited or
# older value reads as "never run" rather than steering a job.
def get_speed_test() -> dict | None:
    """The saved result, checked, or None when there is none."""
    with _LOCK:
        return speed_test.sanitize(_ensure().get("speed_test"))


def get_speed_test_public() -> dict | None:
    """The saved result as the API serves it, with "stale" set against this
    machine's fingerprint; None when there is none."""
    saved = get_speed_test()
    return speed_test.public(saved) if saved is not None else None


def set_speed_test(result: object) -> dict:
    """Save a finished run's result, replacing the last one. ValueError when it
    does not check, and nothing is written."""
    clean = speed_test.sanitize(result)
    if clean is None:
        raise ValueError("speed_test result does not check")
    with _LOCK:
        _ensure()["speed_test"] = clean
        _save()
        return clean


# ── idle_unload_minutes ──
# Minutes with no separation or analysis running before the separation worker
# and the beat model are unloaded (#975), 0 for never. Read on every check of the idle timer
# (app/pipeline/idle_unload.py), so a change applies without a restart.
# STEMDECK_IDLE_UNLOAD_MINUTES seeds the default; a value saved here wins.
def get_idle_unload_minutes() -> int:
    with _LOCK:
        v = _num(_ensure().get("idle_unload_minutes"))
        if v is None:
            return IDLE_UNLOAD_MINUTES
        return max(0, min(IDLE_UNLOAD_MINUTES_MAX, v))


def set_idle_unload_minutes(value: int) -> int:
    clamped = max(0, min(IDLE_UNLOAD_MINUTES_MAX, int(value)))
    with _LOCK:
        _ensure()["idle_unload_minutes"] = clamped
        _save()
        return clamped


# ── master_volume_db ──
# The playback level of Practice, Advanced and Performance (#1392): a DAW fader
# in dB. 0 dB is the level every install played at before the control existed
# (a gain of 0.5 on every stem), so a missing or unusable saved value falls back
# to it and nothing changes after an update. -60 is the floor (a real,
# very quiet level, never silence); +6 is the top of the fader. A value read
# from disk below -60 is clamped to it. The page turns the dB
# into a gain, 0.5 * 10^(dB/20) (static/js/masterVolumeModel.js); playback
# only, an export never reads it. Stored to two decimals.
MASTER_VOLUME_DB_MIN, MASTER_VOLUME_DB_MAX = -60.0, 6.0
DEFAULT_MASTER_VOLUME_DB = 0.0


def get_master_volume_db() -> float:
    with _LOCK:
        v = _ensure().get("master_volume_db")
        if not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v):
            return DEFAULT_MASTER_VOLUME_DB
        return max(MASTER_VOLUME_DB_MIN, min(MASTER_VOLUME_DB_MAX, round(float(v), 2)))


def set_master_volume_db(value: float) -> float:
    clamped = max(MASTER_VOLUME_DB_MIN, min(MASTER_VOLUME_DB_MAX, round(float(value), 2)))
    with _LOCK:
        _ensure()["master_volume_db"] = clamped
        _save()
        return clamped


# ── stem_format / stem_mp3_kbps ──
# How a song's stems are stored once it finishes (#783, #1178): "wav", "mp3"
# at a CBR bitrate (the default, at 128 kbps), or "opus" at STEM_OPUS_KBPS.
# Read when a job finishes (app/pipeline/stem_storage.py), so a change applies
# to the next song without a restart; songs already in the library keep
# whatever they were stored as. An install with no saved choice stores MP3;
# one that saved "opus" keeps Opus. STEMDECK_STEM_FORMAT and
# STEMDECK_STEM_MP3_KBPS seed the defaults for Docker and Unraid; a choice
# saved in Settings wins over them, as for separation_quality.
def _default_stem_format() -> str:
    env = os.environ.get("STEMDECK_STEM_FORMAT", "").strip().lower()
    return env if env in STEM_FORMAT_CHOICES else DEFAULT_STEM_STORAGE[0]


def _default_stem_mp3_kbps() -> int:
    raw = os.environ.get("STEMDECK_STEM_MP3_KBPS", "").strip().lower().removesuffix("k")
    try:
        kbps = int(raw)
    except ValueError:
        return DEFAULT_STEM_STORAGE[1]
    return kbps if kbps in STEM_MP3_KBPS_CHOICES else DEFAULT_STEM_STORAGE[1]


def get_stem_format() -> str:
    with _LOCK:
        v = _ensure().get("stem_format")
        return v if isinstance(v, str) and v in STEM_FORMAT_CHOICES else _default_stem_format()


def get_stem_mp3_kbps() -> int:
    with _LOCK:
        v = _ensure().get("stem_mp3_kbps")
        ok = isinstance(v, int) and not isinstance(v, bool) and v in STEM_MP3_KBPS_CHOICES
        return v if ok else _default_stem_mp3_kbps()


def check_stem_format(value: object) -> str:
    """The whitelisted format for ``value``, or ValueError (never echoing it)."""
    choice = value.strip().lower() if isinstance(value, str) else ""
    if choice not in STEM_FORMAT_CHOICES:
        raise ValueError("stem_format must be one of: " + ", ".join(STEM_FORMAT_CHOICES))
    return STEM_FORMAT_CHOICES[STEM_FORMAT_CHOICES.index(choice)]


def check_stem_mp3_kbps(value: object) -> int:
    """The whitelisted bitrate for ``value``, or ValueError (never echoing it)."""
    kbps = value if isinstance(value, int) and not isinstance(value, bool) else None
    if kbps not in STEM_MP3_KBPS_CHOICES:
        raise ValueError(
            "stem_mp3_kbps must be one of: " + ", ".join(map(str, STEM_MP3_KBPS_CHOICES))
        )
    return kbps


def set_stem_storage(fmt: object = None, kbps: object = None) -> tuple[str, int]:
    """Persist either or both, after both are validated: a request with one
    bad value changes nothing. Returns what now applies."""
    choice = check_stem_format(fmt) if fmt is not None else None
    rate = check_stem_mp3_kbps(kbps) if kbps is not None else None
    with _LOCK:
        if choice is not None:
            _ensure()["stem_format"] = choice
        if rate is not None:
            _ensure()["stem_mp3_kbps"] = rate
        if choice is not None or rate is not None:
            _save()
        return get_stem_format(), get_stem_mp3_kbps()


# ── video_encoder ──
# The H.264 encoder of the take render (app/pipeline/video_encoder.py): "auto"
# (default) uses NVENC on Windows when it passes a real test encode here, else
# libx264, "cpu" always libx264, an encoder name only that one (libx264 when it fails).
# Read per render. STEMDECK_VIDEO_ENCODER overrides it (video_encoder.policy).
def get_video_encoder() -> str:
    with _LOCK:
        v = _ensure().get("video_encoder")
        return v if isinstance(v, str) and v in VIDEO_ENCODER_CHOICES else "auto"


def set_video_encoder(value: str) -> str:
    choice = (value or "").strip().lower()
    if choice not in VIDEO_ENCODER_CHOICES:
        raise ValueError("video_encoder must be one of: " + ", ".join(VIDEO_ENCODER_CHOICES))
    # The stored value is the whitelist's own string, never the request's.
    choice = VIDEO_ENCODER_CHOICES[VIDEO_ENCODER_CHOICES.index(choice)]
    with _LOCK:
        _ensure()["video_encoder"] = choice
        _save()
        return choice


# ── transcribe_lyrics ──
# Whether a job with no lyrics found gets them transcribed from its vocals stem
# with Whisper (app/pipeline/transcribe.py). "auto" (default) does it when the
# job was separated on a cuda GPU only: NVIDIA, or AMD under a ROCm build of
# torch, which serves it as cuda too (#825). Anywhere else, Apple's MPS
# included, Whisper runs on the CPU, about 200 s a song rather than 30 s, so
# "auto" leaves it off; "on" and "off" force it. Read per job, so
# a change applies to the next import. STEMDECK_TRANSCRIBE_LYRICS seeds the
# default for env-based deployments.
_TRANSCRIBE_CHOICES = ("auto", "on", "off")


def _default_transcribe_lyrics() -> str:
    env = os.environ.get("STEMDECK_TRANSCRIBE_LYRICS", "").strip().lower()
    return env if env in _TRANSCRIBE_CHOICES else "auto"


def get_transcribe_lyrics() -> str:
    with _LOCK:
        v = _ensure().get("transcribe_lyrics")
        return (
            v if isinstance(v, str) and v in _TRANSCRIBE_CHOICES else _default_transcribe_lyrics()
        )


def set_transcribe_lyrics(value: str) -> str:
    choice = (value or "").strip().lower()
    if choice not in _TRANSCRIBE_CHOICES:
        raise ValueError("transcribe_lyrics must be one of: " + ", ".join(_TRANSCRIBE_CHOICES))
    with _LOCK:
        _ensure()["transcribe_lyrics"] = choice
        _save()
        return choice


def transcribe_lyrics_enabled(device: str | None) -> bool:
    """Whether a job separated on ``device`` gets its lyrics transcribed.

    ``device`` is the job's compute_device, so a GPU job that fell back to the
    CPU ("cpu (fallback from cuda)") counts as a CPU one under "auto": the GPU
    has just failed, and a CPU pass is the slow case "auto" exists to avoid.
    """
    choice = get_transcribe_lyrics()
    if choice == "auto":
        return device == "cuda"
    return choice == "on"


# -- transcribe_<stem>, transcribe_detail, transcribe_<stem>_engine
# MIDI from a song's stems (app/pipeline/midi.py). Per stem, "auto" (default)
# lets the studio offer and make it, "off" refuses it for that stem (POST
# .../midi answers 403 "disabled"). transcribe_detail is the preset a run uses
# when the request names none (config.MIDI_DETAIL_PRESETS).
# transcribe_<stem>_engine picks the stem's engine among those that can
# transcribe it (app/core/midi_engines.py); unset, it is the stem's default
# (config.MIDI_DEFAULT_ENGINES). A stored engine that cannot take the stem
# (one no longer registered) reads as the default too. Read per request, so
# a change applies to the next one. Before there were six stems only
# transcribe_piano, transcribe_bass and transcribe_piano_engine existed; they
# keep their names and values.
MIDI_STEM_CHOICES = ("auto", "off")
MIDI_ENABLE_KEYS = {stem: f"transcribe_{stem}" for stem in MIDI_STEMS}
MIDI_ENGINE_KEYS = {stem: f"transcribe_{stem}_engine" for stem in MIDI_STEMS}
MIDI_DETAIL_KEY = "transcribe_detail"
# Every key the Transcription tab owns, in the order GET /api/settings lists them.
MIDI_SETTING_KEYS = (
    *MIDI_ENABLE_KEYS.values(),
    MIDI_DETAIL_KEY,
    *MIDI_ENGINE_KEYS.values(),
)


def _midi_choices(key: str) -> tuple[str, ...]:
    from app.core import midi_engines

    if key == MIDI_DETAIL_KEY:
        return MIDI_DETAILS
    for stem, engine_key in MIDI_ENGINE_KEYS.items():
        if key == engine_key:
            return midi_engines.for_stem(stem)
    if key in MIDI_ENABLE_KEYS.values():
        return MIDI_STEM_CHOICES
    raise ValueError("not a transcription setting")


def _midi_default(key: str) -> str:
    from app.core import midi_engines

    if key == MIDI_DETAIL_KEY:
        return MIDI_DEFAULT_DETAIL
    for stem, engine_key in MIDI_ENGINE_KEYS.items():
        if key == engine_key:
            return midi_engines.default_for(stem)
    return "auto"


def get_midi_setting(key: str) -> str:
    """The value in force for a transcribe_* key: the stored one when it is
    still a valid choice, else the key's default."""
    choices = _midi_choices(key)
    with _LOCK:
        v = _ensure().get(key)
    return v if isinstance(v, str) and v in choices else _midi_default(key)


def check_midi_setting(key: str, value: object) -> str:
    """The stored form of a transcribe_* value, or ValueError with a fixed
    message that lists the whitelist and never echoes the value."""
    choices = _midi_choices(key)
    choice = value.strip().lower() if isinstance(value, str) else None
    if choice not in choices:
        raise ValueError(f"{key} must be one of: " + ", ".join(choices))
    return choices[choices.index(choice)]


def set_midi_setting(key: str, value: object) -> str:
    choice = check_midi_setting(key, value)
    with _LOCK:
        _ensure()[key] = choice
        _save()
        return choice


def midi_settings() -> dict[str, str]:
    """Every transcribe_* MIDI setting in force (GET /api/settings)."""
    return {key: get_midi_setting(key) for key in MIDI_SETTING_KEYS}


def get_transcribe_detail() -> str:
    return get_midi_setting(MIDI_DETAIL_KEY)


def get_transcribe_engine(stem: str) -> str:
    """The engine that makes ``stem``'s MIDI (app/core/midi_engines.py)."""
    return get_midi_setting(MIDI_ENGINE_KEYS[stem])


def midi_stem_enabled(stem: str) -> bool:
    """Whether MIDI may be made from ``stem`` (one of config.MIDI_STEMS)."""
    key = MIDI_ENABLE_KEYS.get(stem)
    return key is not None and get_midi_setting(key) != "off"


def lyrics_mending_enabled() -> bool:
    """Whether found lyrics that lost their accents may be mended from the
    vocals (transcribe.mend_lyrics), on any device unless the setting is "off".

    Unlike a transcription, "auto" does not keep this to CUDA: its gates hold
    it to the rare song whose lyrics are missing letters, which otherwise
    shows broken words on every CPU and Mac install."""
    return get_transcribe_lyrics() != "off"


# ── acoustid_api_key ──
# The user's own AcoustID application key, for identifying a track by its
# audio fingerprint (app/pipeline/identify.py). Entered in Settings and never
# shipped: AcoustID keys are per application and free to register. Without
# one, nothing is fingerprinted and identification falls back to searching
# MusicBrainz by the tags.
#
# A secret in the sense that it is the user's: never logged, and never handed
# back by the API. /api/settings publishes only whether one is set and its
# last two characters, so the field can show which key it holds. Real keys
# are about ten characters, so two is a hint and not a useful part of one.
_ACOUSTID_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
ACOUSTID_KEY_HINT_CHARS = 2


def acoustid_key_format_ok(key: str) -> bool:
    """Whether ``key`` has the shape of an AcoustID key at all."""
    return bool(_ACOUSTID_KEY_RE.match(key))


def get_acoustid_api_key() -> str | None:
    with _LOCK:
        value = _ensure().get("acoustid_api_key")
        return value if isinstance(value, str) and _ACOUSTID_KEY_RE.match(value) else None


def set_acoustid_api_key(value: str | None) -> str | None:
    """Persist the key, or clear it when given empty/None. Raises ValueError,
    without the value in the message, when it cannot be an AcoustID key."""
    with _LOCK:
        if value is None or not str(value).strip():
            _ensure().pop("acoustid_api_key", None)
            _save()
            return None
        key = str(value).strip()
        if not _ACOUSTID_KEY_RE.match(key):
            raise ValueError("acoustid_api_key must be 8 to 64 letters, digits, - or _")
        _ensure()["acoustid_api_key"] = key
        _save()
        return key


def acoustid_api_key_hint() -> str | None:
    """The last two characters of the key, for the Settings field, or None."""
    key = get_acoustid_api_key()
    return key[-ACOUSTID_KEY_HINT_CHARS:] if key else None


# ── discogs_token ──
# The user's own Discogs personal access token, for band profiles, members and
# releases of bands Wikipedia has no article on. Entered in Settings and never
# shipped: Discogs tokens are per user and free. Without one, Discogs is never
# asked.
#
# A secret as the AcoustID key is: never logged, never put in a URL, and never
# handed back by the API, which publishes only whether one is set and its last
# two characters. Discogs tokens are 40 letters and digits; the range is kept
# loose so a change in their length does not lock anyone out.
_DISCOGS_TOKEN_RE = re.compile(r"^[A-Za-z0-9]{20,80}$")
DISCOGS_TOKEN_HINT_CHARS = 2


def discogs_token_format_ok(token: str) -> bool:
    """Whether ``token`` has the shape of a Discogs personal access token."""
    return bool(_DISCOGS_TOKEN_RE.match(token))


def get_discogs_token() -> str | None:
    with _LOCK:
        value = _ensure().get("discogs_token")
        return value if isinstance(value, str) and _DISCOGS_TOKEN_RE.match(value) else None


def set_discogs_token(value: str | None) -> str | None:
    """Persist the token, or clear it when given empty/None. Raises ValueError,
    without the value in the message, when it cannot be a Discogs token."""
    with _LOCK:
        if value is None or not str(value).strip():
            _ensure().pop("discogs_token", None)
            _save()
            return None
        token = str(value).strip()
        if not _DISCOGS_TOKEN_RE.match(token):
            raise ValueError("discogs_token must be 20 to 80 letters or digits")
        _ensure()["discogs_token"] = token
        _save()
        return token


def discogs_token_hint() -> str | None:
    """The last two characters of the token, for the Settings field, or None."""
    token = get_discogs_token()
    return token[-DISCOGS_TOKEN_HINT_CHARS:] if token else None
