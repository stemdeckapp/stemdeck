"""The app's configuration, and Settings > Models.

    GET  /api/config
    GET  /api/models                         every supported model, with "download"
    POST /api/models/{model_id}/download     202 {"state": "running"}
    POST /api/models/download/cancel         200 the download's state
    GET  /api/models/download                the download's state
    GET    /api/models/deformer              the DeFormer weights the person set up
    POST   /api/models/deformer              {"folder", "accept_terms": true}
    DELETE /api/models/deformer              forget the folder (its files stay)
    POST   /api/models/deformer/terms        {"accepted": true | false}

The Download button (app/core/model_get.py has the rules): one download at
a time. A refusal is {"detail": <fixed sentence>, "code": <code>}, checked in
this order: the model (404 not_found, an id that is not a model with a
Download button here), whether it is there already (409 downloaded),
whether a download holds the slot or anything that may read the model's
files runs (409 busy).

DeFormer has no Download button: its weights are the person's own download
(Meta, CC BY-NC 4.0), never StemDeck's, as for MuScriptor. The person
accepts the terms and names the folder that holds deformer_m.pt and/or
deformer_s.pt (app/core/deformer_weights.py checks it, settings keep it).
A refusal is {"detail": <fixed sentence>, "code": <code>}, never the path.
"""

from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from app.core import config, deformer_weights, model_get, model_inventory, stem_models
from app.core.config import EXTRA_STEM_NAMES, STEM_NAMES

logger = logging.getLogger("stemdeck.api.models")

router = APIRouter()

_REFUSALS: dict[str, tuple[int, str]] = {
    "not_found": (404, "There is no model to download by that name."),
    "downloaded": (409, "This model is downloaded already."),
    "busy": (
        409,
        "StemDeck is downloading another model, separating a song or making MIDI. "
        "Try again when it has finished.",
    ),
}

# How long POST /cancel waits for the run to settle, so its answer already
# says "cancelled". The worker is reaped within about 15 s at worst.
_CANCEL_SETTLE_SEC = 20.0

_task: asyncio.Task | None = None


def _refusal(code: str) -> JSONResponse:
    status, detail = _REFUSALS[code]
    return JSONResponse({"detail": detail, "code": code}, status_code=status)


STEM_SET_CLASSIC = "classic"
STEM_SET_DEFORMER = "deformer"

# Why the parts are shown but cannot be picked (GET /api/config
# "locked_reason"); the page words each with the Settings sentence of the same
# meaning (static/js/stemRowView.js).
REASON_CANNOT_RUN = "cannot_run"
REASON_NOT_SET_UP = "not_set_up"
REASON_NO_FIT = "no_fit"

# What the Extract row offers when a job keeps DeFormer's parts beside the
# classic six: guitar and other as their parts (app.core.stem_parts), in the
# row's order (static/js/stemRow.js STEM_ROW): Vocals, then Strings (bass and
# the guitars, strings, sitar), Percussion, Keys and Others.
PART_STEMS: tuple[str, ...] = (
    "vocals",
    "bass",
    "guitar_acoustic",
    "guitar_electric",
    "strings",
    "sitar",
    "drums",
    "pitched_percussion",
    "piano",
    "keys",
    "wind",
    "sfx",
    "rest",
)


def _blocked_reason(chosen: list[str]) -> str:
    """Why none of the DeFormers chosen can run here, as one code the page
    words with the Settings sentence of the same name: "cannot_run" (this
    install has no DeFormer engine), "not_set_up" (no weights, or the terms
    not accepted) or "no_fit" (the GPU or system memory, or the limits the
    person set, are not enough)."""
    if not stem_models.deformer_installed():
        return REASON_CANNOT_RUN
    if not any(stem_models.model_available(model_id) for model_id in chosen):
        return REASON_NOT_SET_UP
    return REASON_NO_FIT


def _stem_set() -> tuple[str, bool, str | None]:
    """(stem set, keeps the parts, why the parts are blocked).

    As soon as one stem is saved on a DeFormer the row lists every part
    DeFormer makes. A job that picks a part runs ONE DeFormer for the whole
    song (stem_models.promote_for_parts, applied in app/pipeline/separate.py),
    so the parts are offered whenever a DeFormer can run here: ("deformer",
    True, None). A DeFormer chosen that cannot (no engine, no weights, MPS, a
    GPU or memory too small) gives ("classic", False, code): the parts still
    show, greyed, with the reason. No DeFormer chosen: ("classic", False,
    None) without probing the device. Never fails the page: on any error the
    answer is the classic set with no parts, which every install makes."""
    try:
        from app.core import settings

        choices = settings.get_stem_model_choices()
        chosen = [
            choices[stem]
            for stem in stem_models.SELECTABLE_STEMS
            if stem_models.engine_of(choices.get(stem, "auto")) == "deformer"
        ]
        if not chosen:
            return STEM_SET_CLASSIC, False, None
        plan = settings.resolve_stem_models(settings.get_demucs_device())
        if stem_models.single_deformer(stem_models.promote_for_parts(plan)) is not None:
            return STEM_SET_DEFORMER, True, None
        return STEM_SET_CLASSIC, False, _blocked_reason(chosen)
    except Exception:  # noqa: BLE001 -- the Extract row must still draw
        logger.warning("could not work out the stem set; showing the classic stems", exc_info=True)
    return STEM_SET_CLASSIC, False, None


@router.get("/config")
def get_config() -> dict:
    # extra_stem_names (#275) are produced only when a job's on-demand
    # lead/backing vocal split has run -- kept separate from stem_names so
    # existing clients that assume "every job produces exactly these stems"
    # are unaffected; new clients merge it into their lane vocab (see
    # syncStemNamesFromAPI in static/js/constants.js).
    #
    # active_stems is what the Extract row offers, in order, and stem_set says
    # which models make them ("classic" or "deformer", _stem_set). A job that
    # keeps DeFormer's parts (one DeFormer for all five stems) offers the
    # thirteen leaves, guitar and other as their parts; any other job the
    # classic six. stem_names stays the six whatever the set, for the clients
    # that read it.
    stem_set, keeps_parts, locked_reason = _stem_set()
    # locked_stems: the parts a DeFormer chosen would make but this computer
    # cannot run it for; shown greyed with locked_reason, never offered.
    # Empty, with no reason, when no DeFormer is chosen.
    locked = [s for s in PART_STEMS if s not in STEM_NAMES] if locked_reason else []
    return {
        "stem_names": list(STEM_NAMES),
        "extra_stem_names": list(EXTRA_STEM_NAMES),
        "active_stems": list(PART_STEMS if keeps_parts else STEM_NAMES),
        "stem_set": stem_set,
        "locked_stems": locked,
        "locked_reason": locked_reason,
    }


@router.get("/models")
def list_models() -> dict:
    """Settings, Models: every supported model, its purpose, and its state and
    size on disk (app/core/model_inventory.py), with the Download button's
    run. No path in the answer. A plain def: FastAPI runs it in the thread
    pool, since it looks at files and may import torch to find torch.hub's
    folder."""
    return model_inventory.inventory()


@router.get("/models/download")
def get_download() -> dict:
    """The Download button's run, as the page polls it while one runs."""
    return model_get.snapshot()


def _pipeline_busy() -> bool:
    """Anything that may read a pipeline model's files: a separation running,
    one waiting in a queue that is not paused, the pipeline lock held (a
    split, a fill, a re-extract, a speed test), or the server stopping. Read
    on the event loop, as the queue and the lock are."""
    from app.api import speed_test
    from app.pipeline import jobqueue
    from app.pipeline.runner import _pipeline_lock

    running, waiting = jobqueue.snapshot()
    queued = bool(waiting) and not jobqueue.is_paused()
    return (
        running is not None
        or queued
        or _pipeline_lock.locked()
        or jobqueue.is_stopping()
        or speed_test.is_running()
    )


def _midi_busy() -> bool:
    """A MIDI run in progress: it may be reading an engine's weights, or
    fetching them itself."""
    from app.pipeline import midi as midi_run

    return midi_run.current() is not None


def _complete(plan: model_get.Plan) -> bool:
    """Whether every file of ``plan`` is there at its pinned size: by size
    only, as GET /api/models says it (the worker checks each SHA-256)."""
    from app.pipeline import ymt3

    if plan.convert_to is not None:
        return ymt3.model_state() == "downloaded"
    try:
        return all(f.dest.stat().st_size == f.size for f in plan.files)
    except OSError:
        return False


def _available(model_id: str) -> bool:
    entry = next(
        (m for m in model_inventory.inventory()["models"] if m.get("id") == model_id), None
    )
    return bool(entry and entry.get("downloadable"))


async def _run(plan: model_get.Plan, token: str, cancel, holds_lock: bool) -> None:
    from app.pipeline.runner import _pipeline_lock

    # The ending is published last, after the lock is released: a page that
    # reads "done" may start a job at once, and that job must find the lock
    # free. run_blocking has removed the run's folders before it answers.
    ending = None
    try:
        ending = await asyncio.to_thread(model_get.run_blocking, plan, token, cancel)
    except Exception:
        logger.exception("models: the download of %s failed", plan.model_id)
    finally:
        if holds_lock:
            _pipeline_lock.release()
        if ending is None:
            # run_blocking never raises; this is the backstop.
            await asyncio.to_thread(model_get.remove_staging, plan, token)
            ending = {"state": "failed", "phase": None, "error_code": "failed"}
        model_get.settle(ending)


def _task_done(task: asyncio.Task) -> None:
    if not task.cancelled() and task.exception() is not None:
        logger.error("models: the download task raised", exc_info=task.exception())


@router.post("/models/{model_id}/download", status_code=202)
async def start_download(model_id: str) -> JSONResponse:
    """Download one supported model now, the way the first job that needs it
    would. Answers at once; GET /api/models/download has the progress."""
    global _task
    from app.pipeline.runner import _pipeline_lock

    if not model_get.MODEL_ID_RE.match(model_id):
        return _refusal("not_found")
    # Off the loop: the plan and the inventory look at files, and may import torch.
    plan = await asyncio.to_thread(model_get.plan_for, model_id)
    if plan is None or not await asyncio.to_thread(_available, model_id):
        return _refusal("not_found")
    if await asyncio.to_thread(_complete, plan):
        return _refusal("downloaded")
    # No await from here to the claim and the lock: nothing else on the event
    # loop can start a job, a MIDI run or another download in between, and an
    # unlocked semaphore is acquired without suspending.
    pipeline = plan.family == "pipeline"
    if model_get.is_running() or (_pipeline_busy() if pipeline else _midi_busy()):
        return _refusal("busy")
    cancel = model_get.claim(model_id, plan.total)
    if cancel is None:
        return _refusal("busy")
    if pipeline:
        await _pipeline_lock.acquire()
    token = model_get.new_token()
    _task = asyncio.create_task(_run(plan, token, cancel, pipeline))
    _task.add_done_callback(_task_done)
    logger.info("models: downloading %s", model_id)
    return JSONResponse({"state": "running"}, status_code=202)


@router.post("/models/download/cancel")
async def cancel_download() -> dict:
    """Stop the download: its process ends and what it left is removed.
    Answers with the state, "cancelled" once it has settled."""
    model_get.cancel_running()
    deadline = time.monotonic() + _CANCEL_SETTLE_SEC
    while time.monotonic() < deadline and model_get.is_running():
        await asyncio.sleep(0.05)
    return model_get.snapshot()


# -- DeFormer's weights (app/core/deformer_weights.py)
#
# The person points StemDeck at the folder of weights they downloaded from
# Hugging Face. A user-supplied path on the server (the security skill), so
# the MuScriptor rules (app/api/midi.py): from another device only a folder
# inside the models folder (the data volume of a Docker or Unraid install);
# from the computer StemDeck runs on any local folder. Network paths never.
# The terms are accepted with every folder that is set, and may be taken back
# on their own (POST .../terms), which keeps the folder and the choices but
# makes every DeFormer choice resolve to the recommendation. No busy check:
# nothing here writes, moves or removes a file, and a separation already
# running keeps the file path its request line carried.

# The folder under the models folder that Settings suggests.
DEFORMER_SUGGESTED_DIRNAME = "deformer"

_DEFORMER_REFUSALS: dict[str, tuple[int, str]] = {
    "terms": (400, "Accept the DeFormer weights' terms to use them."),
    "outside": (
        403,
        "From another device, only a folder inside StemDeck's models folder can be chosen.",
    ),
    "network": (422, "Choose a folder on this computer, not a network location."),
    "not_a_folder": (422, "That folder does not exist."),
    "missing_files": (422, "The folder must hold deformer_m.pt or deformer_s.pt."),
    "unknown_weights": (
        422,
        "A weights file in that folder is not the published DeFormer file. "
        "Download it again from Hugging Face.",
    ),
}


class DeformerFolderBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    folder: str = Field(min_length=1, max_length=deformer_weights.MAX_PATH_CHARS)
    accept_terms: StrictBool = False


class DeformerTermsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Strict: only a JSON true or false, never "true", 1 or null.
    accepted: StrictBool


def _deformer_refusal(code: str) -> JSONResponse:
    status, detail = _DEFORMER_REFUSALS[code]
    return JSONResponse({"detail": detail, "code": code}, status_code=status)


def _from_host(request: Request) -> bool:
    """Whether the request comes from the computer StemDeck runs on: the
    network gate's own test (app/main.py), asked at request time because
    main imports this router."""
    from app.main import _is_host_request

    return _is_host_request(request.client.host if request.client else None)


def _deformer_root() -> Path:
    """The folder a person on another device may choose weights inside: the
    models folder, read when asked."""
    return config.MODELS_DIR


def _deformer_state(anywhere: bool) -> dict:
    """What Settings shows for DeFormer. One stat per weights file, never a
    hash: a file counts as ready while it is the size and age it was when
    checked (settings.get_deformer_stamp)."""
    from app.core.settings import get_deformer_dir, get_deformer_file, get_deformer_terms

    folder = get_deformer_dir()
    models: dict[str, dict] = {}
    any_ready = False
    any_there = False
    for model_id in stem_models.BROUGHT:
        brought = stem_models.MODELS[model_id].brought
        if brought is None:
            continue
        ready = folder is not None and get_deformer_file(model_id) is not None
        if folder is not None and not ready:
            try:
                any_there = any_there or (Path(folder) / brought.name).exists()
            except (OSError, ValueError):
                pass  # an unreadable or malformed folder path counts as no file there
        any_ready = any_ready or ready
        models[model_id] = {"file": brought.name, "size": brought.size, "ready": ready}
    if folder is None:
        state, error = "not_set", None
    elif any_ready:
        state, error = "ready", None
    else:
        # The folder kept no longer holds a file that was checked: changed or
        # replaced since (unknown_weights), or gone (missing_files).
        state, error = "invalid", ("unknown_weights" if any_there else "missing_files")
    return {
        "folder": folder,
        "state": state,
        "error": error,
        "terms_accepted": get_deformer_terms(),
        "installable": stem_models.model_installable("deformer_m"),
        "models": models,
        # Where Settings suggests the files go, the one place another device
        # may choose; and whether this request may choose any other.
        "suggested_folder": str(_deformer_root() / DEFORMER_SUGGESTED_DIRNAME),
        "anywhere": anywhere,
    }


@router.get("/models/deformer")
async def deformer_settings(request: Request) -> dict:
    return await asyncio.to_thread(_deformer_state, _from_host(request))


@router.post("/models/deformer", response_model=None)
async def set_deformer(request: Request, body: DeformerFolderBody) -> dict | JSONResponse:
    """Keep the folder of DeFormer weights the person downloaded, and their
    acceptance of the weights' terms. Each deformer_m.pt or deformer_s.pt in
    it is hashed once here and must be the published file. Nothing is
    copied: the folder is named in settings and read where it is."""
    from app.core.settings import set_deformer_dir, set_deformer_terms

    if body.accept_terms is not True:
        return _deformer_refusal("terms")
    anywhere = _from_host(request)
    root = None if anywhere else _deformer_root()
    try:
        await asyncio.to_thread(set_deformer_dir, body.folder, root=root)
    except deformer_weights.WeightsError as exc:
        return _deformer_refusal(exc.code)
    set_deformer_terms(True)
    return await asyncio.to_thread(_deformer_state, anywhere)


@router.delete("/models/deformer")
async def forget_deformer(request: Request) -> dict:
    """Forget the folder. Its files stay where they are: they are the
    person's, and StemDeck never deletes them. Choices naming a DeFormer
    stay saved and resolve to the recommendation until a folder is set again."""
    from app.core.settings import set_deformer_dir

    await asyncio.to_thread(set_deformer_dir, None, root=None)
    return await asyncio.to_thread(_deformer_state, _from_host(request))


@router.post("/models/deformer/terms")
async def set_deformer_terms_route(request: Request, body: DeformerTermsBody) -> dict:
    """Accept the DeFormer weights' terms, or take the acceptance back."""
    from app.core.settings import set_deformer_terms

    set_deformer_terms(body.accepted)
    return await asyncio.to_thread(_deformer_state, _from_host(request))


def cancel_all() -> None:
    """The server is stopping (main.lifespan)."""
    model_get.cancel_running()
