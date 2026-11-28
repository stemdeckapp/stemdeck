"""/api/controllers: the controller mapping document (#1150).

GET    /api/controllers                       {document, recovered, readOnly}
PUT    /api/controllers                       {baseRevision, document, backup?} -> {revision}
GET    /api/controllers/export?device=<id|all>  the export file, as an attachment

The rules live in app/core/controllers.py. Here: the size cap before the body
is buffered, the id check before any lookup, and generic error details.

PUT is an unsafe method, so the cross-site guard (app/core/csrf.py) refuses it
from another site before it reaches this module. Answers:
  200  {revision}
  409  {detail, document}: the base revision is stale, or the stored or sent
       document is newer than this build; the page reloads, applies its
       change again and retries
  413  above 512 KiB
  422  not a valid document
  503  the file could not be written; the previous one is unchanged
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.core import controllers as store

logger = logging.getLogger("stemdeck.api.controllers")

router = APIRouter()

# The document cap plus room for the envelope around it.
_BODY_MAX_BYTES = store.MAX_BYTES + 4096


class PutBody(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")
    baseRevision: Annotated[int, Field(ge=0)]  # the wire name
    document: dict[str, Any]
    backup: bool = False


def _reject_constant(token: str) -> float:
    raise ValueError(f"{token} is not a number")


async def _read_capped(request: Request) -> bytes:
    """The body, refused past the cap: first on the declared length, before
    anything is read, then while it streams, for a body longer than it said."""
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            if int(declared) > _BODY_MAX_BYTES:
                raise HTTPException(status_code=413, detail="mappings too large")
        except ValueError:
            raise HTTPException(status_code=422, detail="bad content length") from None
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > _BODY_MAX_BYTES:
            raise HTTPException(status_code=413, detail="mappings too large")
        chunks.append(chunk)
    return b"".join(chunks)


def _get() -> dict[str, Any]:
    try:
        doc, recovered = store.load()
    except store.WriteFailed:
        logger.exception("controller mappings unreadable and could not be set aside")
        raise HTTPException(status_code=503, detail="controller mappings unavailable") from None
    return {"document": doc, "recovered": recovered, "readOnly": store.is_newer(doc)}


@router.get("/controllers")
def get_controllers() -> dict[str, Any]:
    return _get()


@router.put("/controllers")
async def put_controllers(request: Request):
    raw = await _read_capped(request)
    try:
        data = json.loads(raw, parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        raise HTTPException(
            status_code=422, detail="body must be JSON with finite numbers"
        ) from None
    try:
        body = PutBody.model_validate(data)
    except ValidationError as exc:
        detail = "; ".join(
            f"{'.'.join(str(p) for p in err['loc']) or 'body'}: {err['msg']}"
            for err in exc.errors(include_input=False, include_url=False)[:5]
        )
        raise HTTPException(status_code=422, detail=detail[:500]) from None
    try:
        revision = await asyncio.to_thread(
            store.save, body.baseRevision, body.document, backup=body.backup
        )
    except store.Conflict as c:
        return JSONResponse(
            status_code=409, content={"detail": "mappings changed", "document": c.document}
        )
    except store.TooLarge:
        raise HTTPException(status_code=413, detail="mappings too large") from None
    except store.Invalid as e:
        logger.info("controller mappings refused: %s", e)
        raise HTTPException(status_code=422, detail="not a valid controller document") from None
    except (store.WriteFailed, OSError, ValueError):
        logger.exception("controller mappings could not be saved")
        raise HTTPException(status_code=503, detail="mappings could not be saved") from None
    return {"revision": revision}


@router.get("/controllers/export")
def export_controllers(device: Annotated[str, Query(max_length=20)] = "all"):
    if device != "all" and not store.DEVICE_ID_RE.match(device):
        raise HTTPException(status_code=404)
    doc = _get()["document"]
    # Imported here: app.main imports this router.
    from app.main import app_version

    out = store.export(doc, device, f"StemDeck {app_version()}")
    if out is None:
        raise HTTPException(status_code=404)
    if device == "all":
        part = "all"
    else:
        part = store.safe_filename_part(str(doc["devices"][device].get("name") or ""))
    return JSONResponse(
        content=out,
        headers={"Content-Disposition": f'attachment; filename="stemdeck-controller-{part}.json"'},
    )
