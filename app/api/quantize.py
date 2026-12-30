"""Quantize to grid (#1423): the plan a copy would follow, and the request that
makes it.

    GET  /api/jobs/{job_id}/quantize/plan?bpm=   what a copy would do; writes nothing
    POST /api/jobs/{job_id}/quantize             queue the copy, 202 {job_id, ...}

The copy is a new job (its id is in the answer): the Queue shows it, and
POST /api/jobs/{job_id}/cancel on it stops it. The song it is made from is only
read. Why a song is refused, and with which status, is app/pipeline/quantize.py
(REFUSAL_STATUS): 422 for a song the plan cannot work on (no beat grid, an
uneven one, a stretch past the limit), 409 for a song or a queue that is busy,
507 for a disk that is too full. A refusal's `detail` is {"code", "message",
"details"}: the code is what the page translates, and the message names no path.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from app.core.config import JOB_ID_RE, JOBS_DIR
from app.core.models import Job
from app.core.registry import get as registry_get
from app.core.tempo_map import MAX_TARGET_BPM, MIN_TARGET_BPM, QuantizeRefused
from app.pipeline.quantize import REFUSAL_STATUS, prepare, result_summary, start

logger = logging.getLogger("stemdeck.quantize")

router = APIRouter()


class QuantizeBody(BaseModel):
    """The request to make a copy. No other key is accepted."""

    model_config = ConfigDict(extra="forbid")

    # The tempo the beats are moved onto, in BPM. Left out: the tempo that fits
    # the song's beats best, which GET .../plan reports as `default_bpm`.
    bpm: float | None = Field(default=None, ge=MIN_TARGET_BPM, le=MAX_TARGET_BPM)


def _reject_non_finite(_token: str) -> float:
    """json.loads parse_constant hook: NaN and Infinity are not JSON, and
    pydantic's refusal of one echoes it back, which a JSON response cannot
    carry (the 422 itself failed with a 500)."""
    raise ValueError("non-finite numbers are not accepted")


async def _parse_body(request: Request) -> QuantizeBody:
    """The request's body, with a non-finite number refused while it is read
    and nothing the client sent echoed back."""
    try:
        data = json.loads(await request.body() or b"{}", parse_constant=_reject_non_finite)
    except (ValueError, UnicodeDecodeError):
        raise HTTPException(status_code=422, detail="invalid JSON body") from None
    if not isinstance(data, dict):
        raise HTTPException(status_code=422, detail="expected a JSON object")
    try:
        return QuantizeBody(**data)
    except ValueError:
        raise HTTPException(
            status_code=422, detail="invalid body: bpm must be a number from 30 to 300"
        ) from None


def _original(job_id: str) -> Job:
    """The song a copy is asked of: 404 for an id that is not a job's, or no
    song, before anything is read from disk."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    job = registry_get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="job not found")
    return job


def _refusal(exc: QuantizeRefused) -> HTTPException:
    return HTTPException(
        status_code=REFUSAL_STATUS.get(exc.code, 422),
        detail={"code": exc.code, "message": str(exc), "details": exc.details},
    )


@router.get("/{job_id}/quantize/plan")
def quantize_plan(
    job_id: str,
    bpm: float | None = Query(
        default=None, ge=MIN_TARGET_BPM, le=MAX_TARGET_BPM, allow_inf_nan=False
    ),
) -> dict[str, Any]:
    """What a copy of this song at `bpm` would do: sections, the stretch range,
    how far a beat moves, the new length, the disk it needs and the time it
    takes. Writes nothing. Refused as the request would be, except for the disk:
    a full one is reported (`disk_ok` false), not refused, so the page can say
    how much room is missing."""
    job = _original(job_id)
    try:
        prepared = prepare(job, JOBS_DIR, bpm)
    except QuantizeRefused as exc:
        raise _refusal(exc) from None
    except Exception:
        logger.exception("[%s] quantize plan failed", job_id)
        raise HTTPException(status_code=500, detail="could not plan the copy") from None
    return {"ok": True, **result_summary(prepared)}


@router.post("/{job_id}/quantize")
async def quantize_job(job_id: str, request: Request) -> JSONResponse:
    """Queue a quantized copy of this song. 202 with the copy's job id and the
    plan it will follow; the copy appears in the Queue and, when it is done, in
    the library under this song. The song itself is never changed."""
    if not JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=404, detail="job not found")
    body = await _parse_body(request)
    job = _original(job_id)
    try:
        # Reads the stems and the grid: off the event loop.
        child, prepared = await asyncio.to_thread(start, job, body.bpm, JOBS_DIR)
    except QuantizeRefused as exc:
        raise _refusal(exc) from None
    except Exception:
        logger.exception("[%s] quantize could not start", job_id)
        raise HTTPException(status_code=500, detail="could not start the copy") from None
    return JSONResponse(
        {
            "job_id": child.id,
            "status": child.status,
            "title": child.title,
            "derived_from": child.derived_from,
            "plan": result_summary(prepared),
        },
        status_code=202,
    )
