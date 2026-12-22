from __future__ import annotations

import sys

import pytest

from app.core import settings as _settings
from app.pipeline import jobqueue as _jobqueue


@pytest.fixture(autouse=True)
def _ample_memory(monkeypatch):
    """Every test runs on a computer with 64 GB of system memory, whatever the
    machine it really runs on, so what DeFormer fits (stem_models.fits,
    deformer.memory_limit) does not change between machines."""
    from app.core import memory as _memory

    monkeypatch.setattr(_memory, "total_ram_mb", lambda: 65536)
    monkeypatch.setattr(_memory, "available_ram_mb", lambda: 49152)


@pytest.fixture(autouse=True)
def _no_wikidata(monkeypatch):
    """No test reaches Wikidata. A job with an artist tag looks its band up
    while it runs (#699), so any pipeline or endpoint test with tags would
    otherwise make a real request. Offline is what this answers, which the
    lookup treats as "no band"; tests that want an answer stub it themselves."""

    def offline(params):
        raise OSError("no network in tests")

    monkeypatch.setattr("app.pipeline.artist_lookup._fetch_json", offline)


@pytest.fixture(autouse=True)
def _no_lrclib(monkeypatch):
    """No test reaches LRCLIB. A job with tags looks its lyrics up while it
    runs, and so does the tag backfill; offline is what this answers, which
    the lookup treats as "no lyrics". Tests that want an answer stub it."""

    def offline(endpoint, params):
        raise OSError("no network in tests")

    monkeypatch.setattr("app.pipeline.lyrics_lookup._fetch_json", offline)


@pytest.fixture(autouse=True)
def _no_whisper(monkeypatch):
    """No test runs Whisper. A job separated on a GPU with no lyrics found
    transcribes its vocals at the end (app/pipeline/transcribe.py), and the
    real worker would download a 1.6 GB model. The worker this points at
    exits at once, which the stage treats as "no transcript". Tests that want
    one point _spawn_worker_cmd at a stub of their own."""
    monkeypatch.setattr(
        "app.pipeline.transcribe._spawn_worker_cmd",
        lambda vocals, device: [sys.executable, "-c", "raise SystemExit(3)"],
    )


@pytest.fixture(autouse=True)
def _isolate_piano_hr(monkeypatch, tmp_path):
    """No test reads, writes or downloads the real piano_hr checkpoint (172 MB
    under MODELS_DIR, app/pipeline/piano_hr.py). Its path is a temporary one,
    the check of a file already verified is forgotten, and the download step
    a run starts exits at once as a failed download. Tests that want one
    point midi._spawn_fetch_cmd at a stub of their own."""
    from app.pipeline import midi as _midi
    from app.pipeline import piano_hr as _piano_hr

    checkpoint = tmp_path / "_models" / "piano_hr" / "piano_hr.pth"
    monkeypatch.setattr(_piano_hr, "checkpoint_path", lambda: checkpoint)
    monkeypatch.setattr(_piano_hr, "_verified", None)
    monkeypatch.setattr(
        _midi,
        "_spawn_fetch_cmd",
        lambda dst, *args: [
            sys.executable,
            "-c",
            'print(\'{"event":"error","code":"download"}\', flush=True); raise SystemExit(3)',
        ],
    )


@pytest.fixture(autouse=True)
def _isolate_model_get(monkeypatch):
    """No test runs the real Download button worker (app/pipeline/
    model_get_worker.py), which would fetch hundreds of MB into torch.hub's
    and Whisper's real folders. The worker it starts exits at once as a
    failed download, and the one-download state starts idle. Tests that want
    one point model_get._spawn_cmd at a stub of their own."""
    from app.core import model_get as _model_get

    _model_get.reset_state()
    monkeypatch.setattr(
        _model_get,
        "_spawn_cmd",
        lambda model_id, token: [
            sys.executable,
            "-c",
            'print(\'{"event":"error","code":"failed"}\', flush=True); raise SystemExit(3)',
        ],
    )
    yield
    _model_get.reset_state()


@pytest.fixture(autouse=True)
def _isolate_ymt3(monkeypatch, tmp_path):
    """No test reads, writes, downloads or converts YourMT3+'s real files (a
    561 MB checkpoint and a 188 MB weights file under MODELS_DIR,
    app/pipeline/ymt3.py). config.MODELS_DIR, which their PinnedFile looks
    up when asked, is a temporary folder, each file's verified state is
    forgotten, and the conversion step exits at once as a failed one (the
    download fails already, _isolate_piano_hr). Tests that want either point
    midi._spawn_fetch_cmd or midi._spawn_convert_cmd at a stub of their own."""
    from app.core import config as _config
    from app.pipeline import midi as _midi
    from app.pipeline import ymt3 as _ymt3

    monkeypatch.setattr(_config, "MODELS_DIR", tmp_path / "_models")
    for pinned in (_ymt3.CHECKPOINT, _ymt3.WEIGHTS):
        monkeypatch.setitem(pinned._verified, "ident", None)
    monkeypatch.setattr(
        _midi,
        "_spawn_convert_cmd",
        lambda ckpt, out: [
            sys.executable,
            "-c",
            'print(\'{"event":"error","code":"convert"}\', flush=True); raise SystemExit(3)',
        ],
    )


@pytest.fixture(autouse=True)
def _no_acoustid_or_musicbrainz(monkeypatch, tmp_path):
    """No test reaches api.acoustid.org or musicbrainz.org. Every job with an
    artist tag is identified while it runs (app/pipeline/identify.py), and so
    is the tag backfill; offline is what this answers, which identification
    treats as "not found" and falls back to the tags. The MusicBrainz cache
    goes to a temporary directory, so no test reads or writes the real one.
    Tests that want an answer stub the two requests themselves."""

    def offline(*args, **kwargs):
        raise OSError("no network in tests")

    monkeypatch.setattr("app.pipeline.musicbrainz._fetch_json", offline)
    monkeypatch.setattr("app.pipeline.identify._acoustid_request", offline)
    monkeypatch.setattr("app.pipeline.musicbrainz.CACHE_DIR", tmp_path / "_musicbrainz_cache")


@pytest.fixture(autouse=True)
def _no_discogs(monkeypatch):
    """No test reaches api.discogs.com. A Discogs token is tried once when it
    is saved (app/pipeline/discogs_auth.py); offline is what this answers,
    which keeps the token on trust. Tests that want an answer stub it."""

    def offline(*args, **kwargs):
        raise OSError("no network in tests")

    monkeypatch.setattr("app.pipeline.discogs_auth._ask_identity", offline)


@pytest.fixture(autouse=True)
def _no_discogs_api(monkeypatch, tmp_path):
    """No test reaches api.discogs.com for a band's profile either
    (app/pipeline/discogs.py, GET /api/jobs/{id}/artist-extra). Offline is
    what this answers, which the lookup treats as "nothing found". Its disk
    cache goes to a temporary directory and its memory is emptied, so no test
    reads another's answers. Tests that want an answer stub _send."""
    from app.pipeline import discogs as _discogs

    def offline(*args, **kwargs):
        raise OSError("no network in tests")

    monkeypatch.setattr(_discogs, "_send", offline)
    monkeypatch.setattr(_discogs, "CACHE_DIR", tmp_path / "_discogs_cache")
    _discogs.forget()
    yield
    _discogs.forget()


@pytest.fixture(autouse=True)
def _isolate_backing_cache(tmp_path, monkeypatch):
    """The backing and rest sums go to a temporary cache, never the real one."""
    monkeypatch.setattr("app.pipeline.backing.CACHE_ROOT", tmp_path / "_backing_cache")


@pytest.fixture(autouse=True)
def _isolate_export_caches(tmp_path, monkeypatch):
    """Exports render to a temporary cache, never the real one. The startup
    sweep that every TestClient lifespan runs removes the half-written files
    in these caches, which in the real one could be a running server's."""
    monkeypatch.setattr("app.api.stems._MIXDOWN_CACHE_DIR", tmp_path / "_cache" / "mixdown")
    monkeypatch.setattr("app.api.stems._CLICK_CACHE_DIR", tmp_path / "_cache" / "click")
    monkeypatch.setattr("app.api.stems._FX_PRINT_DIR", tmp_path / "_cache" / "fx-print")


@pytest.fixture(autouse=True)
def _isolate_jobs_dir(tmp_path, monkeypatch):
    """Point every JOBS_DIR at a temp dir, for every test, no exceptions.

    Several modules do `from app.core.config import JOBS_DIR`, which binds the
    value at import time, so patching config alone is not enough. Individual
    fixtures used to patch it one module at a time and any test that forgot ran
    against the developer's real jobs/ directory. That is not a hypothetical:
    the suite writes the registry and starts the TTL sweep through TestClient's
    lifespan, and together those wiped a local library.
    """
    jobs = tmp_path / "_jobs_root"
    jobs.mkdir(parents=True, exist_ok=True)
    import app.core.config as cfg

    monkeypatch.setattr(cfg, "JOBS_DIR", jobs)
    for name, module in list(sys.modules.items()):
        if name.startswith("app.") and getattr(module, "JOBS_DIR", None) is not None:
            monkeypatch.setattr(module, "JOBS_DIR", jobs, raising=False)
    yield


@pytest.fixture(autouse=True)
def _isolate_models_location():
    """A models folder move closes every write until the restart (#1252),
    module-wide. One test's move must not refuse the next test's writes."""
    from app.core import models_location as _models_location

    _models_location.reset_state()
    yield
    _models_location.reset_state()


@pytest.fixture(autouse=True)
def _isolate_job_queue():
    """The queue is module-global, so a job left waiting by one test would be
    picked up by the next test's worker."""
    from app.core import registry as _registry

    _jobqueue._queue.clear()
    _jobqueue._running_id = None
    _jobqueue._paused = False
    # Every TestClient's shutdown leaves this set, and a pipeline failure under
    # it is read as an interruption rather than a failure.
    _jobqueue._stopping = False
    # restore() populates this at import time from whatever registry is on disk;
    # the app lifespan drains it into the queue, which would otherwise leak a
    # real job into a test's queue.
    _registry._pending_resume.clear()
    # Deletion records are module-global too, so one test's deleted id would
    # suppress another test's orphan recovery (#521).
    _registry._deleted.clear()
    yield
    _jobqueue._queue.clear()
    _jobqueue._running_id = None
    _jobqueue._paused = False
    _jobqueue._stopping = False
    _registry._pending_resume.clear()
    _registry._deleted.clear()


@pytest.fixture(autouse=True)
def _isolate_registry_jobs():
    """The registry's job table is module-global, and most tests put a job in it
    with `_jobs[job.id] = job`, which no monkeypatch undoes. Several files never
    cleared it, and tests share ids ("abcdefabcdef"), so the job one test left
    (a song with takes, say) showed up in the next test that asserts an empty
    registry. Which file runs before which changes with the xdist split, so the
    failure came and went between runs of the same commit."""
    from app.core import registry as _registry

    with _registry._lock:
        _registry._jobs.clear()
    yield
    with _registry._lock:
        _registry._jobs.clear()


@pytest.fixture(autouse=True)
def _isolate_library_answers():
    """The library list keeps each song's disk answer module-wide (#976). Tests
    reuse job ids, so one test's kept answer must not meet the next test."""
    from app.api import jobs as _jobs_api

    _jobs_api._stems_answers.clear()
    _jobs_api._no_source_seen.clear()
    yield
    _jobs_api._stems_answers.clear()
    _jobs_api._no_source_seen.clear()


@pytest.fixture(autouse=True)
def _relax_secure_origin_gate(monkeypatch):
    """Server mode refuses a plaintext request from a non-local client, and
    TestClient's peer is "testclient" -- not loopback -- so the gate would 403
    the entire suite for a reason none of those tests are about. The gate has
    its own file, tests/test_secure_origin_gate.py, which puts it back."""
    import app.main as _main

    monkeypatch.setattr(_main, "_secure_origin_required", lambda: False)
    yield


@pytest.fixture(autouse=True)
def _test_hosts_are_own_names(monkeypatch):
    """The cross-site guard refuses a Host it does not know while network access
    is off, and the test clients address the app as "testserver", "test" or "t".
    Treated here as the machine's own names, so the gate tests that switch
    network access off fail for their own reason. tests/test_csrf_guard.py
    checks the real rule."""
    from app.core import csrf as _csrf

    real = _csrf.own_hostnames()
    monkeypatch.setattr(
        _csrf, "own_hostnames", lambda: real | frozenset({"testserver", "test", "t"})
    )
    yield


@pytest.fixture(autouse=True)
def _isolate_network_settings(tmp_path, monkeypatch):
    """Isolate the runtime network gate for every test. Without this, a stray
    settings.json in the repo (written by a local dev server) could flip the
    gate off and 403 the whole suite, since TestClient's client host is not
    loopback. Each test starts from the env default (on, outside desktop mode)."""
    monkeypatch.setattr(_settings, "_SETTINGS_PATH", tmp_path / "settings.json")
    # Network access defaults OFF in production, which would 403 TestClient
    # (whose client host isn't loopback). Default the suite ON; gate tests set
    # it explicitly. Tests checking the real default clear this env var.
    monkeypatch.setenv("STEMDECK_ALLOW_NETWORK", "1")
    # Song-structure extraction is env-seeded too. A developer who exported
    # STEMDECK_AUTO_SECTIONS=0 in their shell must not change what the pipeline
    # tests assert; the tests that care set it themselves.
    monkeypatch.delenv("STEMDECK_AUTO_SECTIONS", raising=False)
    _settings._state = None  # force a fresh load from the isolated path
    yield
    _settings._state = None


@pytest.fixture(autouse=True)
def _isolate_controllers(tmp_path, monkeypatch):
    """No test reads or writes the real controller mappings (#1150): the
    store's path is DATA_DIR/controllers.json, which is the repo root in a
    source checkout. Its "recovered" flag is module state, so it is reset too."""
    from app.core import controllers as _controllers

    monkeypatch.setattr(_controllers, "_CONTROLLERS_PATH", tmp_path / "data" / "controllers.json")
    monkeypatch.setattr(_controllers, "_recovered", False)
    yield


@pytest.fixture(autouse=True)
def _isolate_user_models(tmp_path, monkeypatch):
    """No test reads or writes the real models folder's user models (My
    models, app/core/user_models.py). Every use of their folder goes through
    user_models.root(), looked up at call time, so replacing that one function
    moves them all; config.MODELS_DIR itself is left alone, since other code
    reads it for the built-in models. The module's memory copy is forgotten
    on both sides."""
    from app.core import user_models as _user_models

    user_root = tmp_path / "_models" / "user"
    monkeypatch.setattr(_user_models, "root", lambda: user_root)
    _user_models.reset_state()
    yield
    _user_models.reset_state()


@pytest.fixture
def online_sources_on(_isolate_network_settings):
    """Turn online sources on (#1089). They are off by default, and every test
    starts from that: search, previews, link imports and playlists answer 403
    until the user accepts the disclaimer in Settings, Experimental. A test of
    one of those paths asks for this; a test of the refusal does not."""
    _settings.set_online_sources(True)
    yield


@pytest.fixture(autouse=True)
def _isolate_vocal_split_status(tmp_path, monkeypatch):
    """Every split a test runs records its outcome (#832): never in the real
    data folder, and never carried from one test into the next."""
    from app.core import mac_hardware as _mac_hardware
    from app.pipeline import vocal_split_status as _vss

    monkeypatch.setattr(_vss, "_status_path", tmp_path / "vocal-split-status.json")
    _vss.reset_state()
    # The hardware answer is cached per process; a test that fakes a Mac
    # must not leave its answer for the next one.
    _mac_hardware.apple_silicon_hardware.cache_clear()
    yield
    _vss.reset_state()
    _mac_hardware.apple_silicon_hardware.cache_clear()


@pytest.fixture(autouse=True)
def _isolate_video_encoder(tmp_path, monkeypatch):
    """No test touches the machine's GPU encoders or the real probe cache.
    The suite defaults to the CPU kill switch, so every existing render runs
    libx264 exactly as before; tests/test_video_encoder.py clears it."""
    from app.pipeline import video_encoder as _ve

    monkeypatch.setattr(_ve, "_cache_path", tmp_path / "video_encoders.json")
    monkeypatch.setattr(_ve, "VIDEO_ENCODER_OVERRIDE", "cpu")
    # Never the machine's own /dev/dri, nor a STEMDECK_VAAPI_DEVICE it sets.
    monkeypatch.setattr(_ve, "DRI_DIR", tmp_path / "no-dri")
    # Nor its /sys/class/drm (the GPU ids in the probe cache key).
    monkeypatch.setattr(_ve, "SYS_DRM_DIR", tmp_path / "no-sys")
    monkeypatch.setattr(_ve, "VAAPI_DEVICE_OVERRIDE", "")
    _ve.reset_state()
    yield
    _ve.reset_state()


@pytest.fixture(autouse=True)
def _isolate_dj_store(tmp_path, monkeypatch):
    """DJ Mode's lists and cue points (app/api/dj.py) are written under the
    data folder, which in tests is the repository itself unless pointed away.
    Every test gets a folder of its own, so nothing is written there and no
    list carries from one test into the next."""
    from app.api import dj as _dj

    monkeypatch.setattr(_dj, "_DJ_DIR", tmp_path / "dj-store")
