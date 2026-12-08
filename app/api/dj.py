"""DJ Mode: its saved lists, its Queue, and each song's cue points.

Three JSON files under the data folder, no database:

- ``dj/crates.json``: the person's own lists (a name and the songs in it, in
  order) and Recently played (the songs last started on a deck, newest first,
  at most ``RECENT_MAX``). Favorites are the library's own favourite flag
  (``PUT /api/jobs/{id}/favorite``), so there is one truth for them.
- ``dj/cues.json``: per song, the cue points added on a deck ("+ Add"), in
  song seconds.
- ``dj/queue.json``: the Queue, DJ Mode's one set: the songs Auto-mix plays
  from top to bottom, each once, at most ``QUEUE_MAX``, and how each comes
  in (``joins``: a length in bars and a style, by job id; a song with none
  comes in with the default). A join may also carry its preparation:
  ``outAt``, where in the song before it the transition starts (seconds),
  with ``outFor``, the job id of the song it was set for, and ``inFrom``,
  where this song starts (seconds); a Free length (``beats`` of the song
  before it, or ``ms`` for a cut) in place of its bars; and its fades
  (``fadeOut``, ``fadeIn``: fractions of the overlap, and ``curve``). The
  Queue under the decks, the Playlist
  and the Timeline all show it. The page sends the whole list on every
  change (add, move, remove, a transition changed), so the order it shows
  is the order kept. A file from before transitions has no ``joins``, and
  one from before the preparation, the Free length or the fades has joins
  without them; all load.

Routes, under ``/api/dj``::

    GET    /crates                         every list and Recently played
    POST   /crates          {name}         a new list (201)
    PATCH  /crates/{crate}  {name}         rename a list
    DELETE /crates/{crate}                 delete a list (its songs stay in the library)
    POST   /crates/{crate}/songs {job_id}  add a song; to "recent", play it first
    DELETE /crates/{crate}/songs/{job_id}  take a song out
    GET    /cues/{job_id}                  a song's cue points
    PUT    /cues/{job_id}   {cues}         replace them
    GET    /queue                          the Queue, its transitions and its revision
    PUT    /queue    {songs, joins?, rev}  replace it (each once; the ones that cannot
                                           play are left out, and the answer says so);
                                           409 with the Queue as it is when `rev` is
                                           not the revision stored (another tab saved)

Checked in this order, before any I/O: the list id against ``CRATE_ID_RE``
(or ``recent``), the job id against ``JOB_ID_RE``, the body, then the job in
the registry. Every refusal is ``{"detail": <fixed sentence>, "code": <code>}``,
never the submitted value back. The three files are written whole and
atomically under one lock, so two tabs cannot interleave a read and a write.
"""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import secrets
import threading
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    StrictStr,
    field_validator,
    model_validator,
)

from app.core import config
from app.core.config import JOB_ID_RE
from app.core.registry import get as registry_get
from app.core.settings import quarantine_corrupt
from app.core.takes import write_json_atomic

logger = logging.getLogger("stemdeck.api")

router = APIRouter(prefix="/dj", tags=["dj"])

CRATE_ID_RE = re.compile(r"^c[0-9a-f]{12}\Z")
RECENT_ID = "recent"
NAME_MAX = 60
LISTS_MAX = 200
SONGS_PER_LIST_MAX = 5000
RECENT_MAX = 50
CUES_MAX = 64
QUEUE_MAX = 500
STORE_VERSION = 1
# A transition's lengths in bars, and its styles: the ones Auto-mix plays
# (static/js/dj/djModel.js JOIN_BARS, JOIN_STYLES, blendPlan). A song with
# no transition stored comes in with the default, 16 bars of "blend".
JOIN_BARS = (4, 8, 16, 32)
JOIN_STYLES = ("blend", "bassSwap", "vocalsOut", "drumsOut", "cut")
# A join's outAt and inFrom are song seconds: at most a day
# (static/js/dj/djModel.js JOIN_POINT_MAX). The page holds them to the song.
JOIN_POINT_MAX = 86400.0
# A Free length: whole beats of the song before (64 bars at most), or, for a
# cut, milliseconds (five minutes at most) (static/js/dj/djModel.js
# JOIN_BEATS_MAX, JOIN_MS_MAX).
JOIN_BEATS_MAX = 256
JOIN_MS_MAX = 300000
# A join's fades (djModel.js JOIN_CURVES, FADE_MIN): where the playing song's
# fade-out starts and the next song's fade-in ends, as fractions of the
# overlap, each leaving FADE_MIN of it; and the curve both follow.
JOIN_CURVES = ("linear", "smooth", "power")
FADE_MIN = 0.05

# Where the three files live. None means DATA_DIR/dj, read when it is needed so
# a test (tests/conftest.py) can point it at its own folder.
_DJ_DIR: Path | None = None
_lock = threading.Lock()

# Control characters, and the line and paragraph separators.
_BAD_NAME_CHARS = re.compile(r"[\x00-\x1f\x7f  ]")


def _dir() -> Path:
    return _DJ_DIR if _DJ_DIR is not None else Path(config.DATA_DIR) / "dj"


def _refuse(status: int, code: str, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail, "code": code}, status_code=status)


def _not_found() -> JSONResponse:
    return _refuse(404, "not_found", "Not found.")


# --- the files ---------------------------------------------------------------


def _read(name: str) -> dict[str, Any]:
    """A file's object, or {} when there is none or it cannot be used.

    One that cannot be used (truncated, not JSON, not an object) is moved
    aside to <name>.corrupt-<time> first, as settings.json and the registry
    are: the next write would otherwise put an empty store over the only
    copy of the person's lists, Queue or cue points."""
    path = _dir() / name
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_bytes().decode("utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, RecursionError, ValueError):
        logger.warning("dj: could not read %s, starting it empty", name, exc_info=True)
        quarantine_corrupt(path, f"DJ Mode's {name}")
        return {}
    if not isinstance(data, dict):
        logger.warning("dj: %s is not a JSON object, starting it empty", name)
        quarantine_corrupt(path, f"DJ Mode's {name}")
        return {}
    return data


def _write(name: str, data: dict[str, Any]) -> None:
    write_json_atomic(_dir() / name, {"version": STORE_VERSION, **data})


def _crates_state() -> tuple[list[dict[str, Any]], list[str]]:
    """The lists and Recently played, with anything malformed left out."""
    data = _read("crates.json")
    lists = []
    for c in data.get("crates") or []:
        if not isinstance(c, dict) or not CRATE_ID_RE.match(str(c.get("id"))):
            continue
        name = c.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        songs = [s for s in (c.get("songs") or []) if isinstance(s, str) and JOB_ID_RE.match(s)]
        lists.append({"id": c["id"], "name": name[:NAME_MAX], "songs": songs[:SONGS_PER_LIST_MAX]})
    recent = [s for s in (data.get("recent") or []) if isinstance(s, str) and JOB_ID_RE.match(s)]
    return lists[:LISTS_MAX], recent[:RECENT_MAX]


def _save_crates(lists: list[dict[str, Any]], recent: list[str]) -> None:
    _write("crates.json", {"crates": lists, "recent": recent})


def _known(songs: list[str]) -> list[str]:
    """The songs still in the library: a deleted song drops out of every list."""
    return [s for s in songs if registry_get(s) is not None]


def _crate_out(c: dict[str, Any]) -> dict[str, Any]:
    return {"id": c["id"], "name": c["name"], "kind": "list", "songs": _known(c["songs"])}


def _recent_out(recent: list[str]) -> dict[str, Any]:
    return {"id": RECENT_ID, "name": "", "kind": "recent", "songs": _known(recent)}


# --- bodies ------------------------------------------------------------------


class CrateName(BaseModel):
    name: StrictStr = Field(min_length=1, max_length=200)

    @field_validator("name")
    @classmethod
    def _clean(cls, v: str) -> str:
        v = v.strip()
        if not v or len(v) > NAME_MAX or _BAD_NAME_CHARS.search(v):
            raise ValueError("bad name")
        return v


class SongRef(BaseModel):
    job_id: StrictStr = Field(min_length=1, max_length=64)


class CuesBody(BaseModel):
    cues: list[float] = Field(max_length=CUES_MAX)


def _join_point(v: Any) -> float | None:
    """A join's outAt or inFrom: a number of seconds from 0 to JOIN_POINT_MAX,
    to the millisecond. A bool is not a number here."""
    if v is None:
        return None
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError("not a number")
    f = float(v)
    if not math.isfinite(f) or f < 0 or f > JOIN_POINT_MAX:
        raise ValueError("out of range")
    return round(f, 3)


def _join_share(v: Any, lo: float, hi: float) -> float | None:
    """A fade's place: a fraction of the overlap from lo to hi, to a
    thousandth. A bool is not a number here."""
    if v is None:
        return None
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        raise ValueError("not a number")
    f = float(v)
    if not math.isfinite(f) or f < lo or f > hi:
        raise ValueError("out of range")
    return round(f, 3)


class JoinBody(BaseModel):
    """How a song of the Queue comes in: a length in bars and a style, and
    optionally its preparation (outAt with outFor, inFrom), a Free length
    (beats, or ms for a cut) and its fades (fadeOut, fadeIn, curve)."""

    model_config = ConfigDict(extra="forbid")

    bars: StrictInt
    style: StrictStr = Field(max_length=32)
    outAt: float | None = None
    outFor: StrictStr | None = Field(default=None, max_length=64)
    inFrom: float | None = None
    beats: StrictInt | None = Field(default=None, ge=1, le=JOIN_BEATS_MAX)
    ms: StrictInt | None = Field(default=None, ge=0, le=JOIN_MS_MAX)
    fadeOut: float | None = None
    fadeIn: float | None = None
    curve: StrictStr | None = Field(default=None, max_length=16)

    @field_validator("outAt", "inFrom", mode="before")
    @classmethod
    def _point(cls, v: Any) -> float | None:
        return _join_point(v)

    @field_validator("fadeOut", mode="before")
    @classmethod
    def _fade_out(cls, v: Any) -> float | None:
        return _join_share(v, 0.0, 1.0 - FADE_MIN)

    @field_validator("fadeIn", mode="before")
    @classmethod
    def _fade_in(cls, v: Any) -> float | None:
        return _join_share(v, FADE_MIN, 1.0)

    @field_validator("curve")
    @classmethod
    def _curve(cls, v: str | None) -> str | None:
        if v is not None and v not in JOIN_CURVES:
            raise ValueError("bad curve")
        return v

    @field_validator("outFor")
    @classmethod
    def _out_for(cls, v: str | None) -> str | None:
        if v is not None and not JOB_ID_RE.match(v):
            raise ValueError("bad song")
        return v

    @model_validator(mode="after")
    def _out_pair(self) -> JoinBody:
        # Where the transition starts means something only for the song it was set in.
        if (self.outAt is None) != (self.outFor is None):
            raise ValueError("outAt and outFor go together")
        return self

    def stored(self) -> dict[str, Any]:
        out: dict[str, Any] = {"bars": self.bars, "style": self.style}
        if self.outAt is not None:
            out["outAt"] = self.outAt
            out["outFor"] = self.outFor
        if self.inFrom is not None:
            out["inFrom"] = self.inFrom
        for key in ("beats", "ms", "fadeOut", "fadeIn", "curve"):
            value = getattr(self, key)
            if value is not None:
                out[key] = value
        return out

    @field_validator("bars")
    @classmethod
    def _bars(cls, v: int) -> int:
        if v not in JOIN_BARS:
            raise ValueError("bad bars")
        return v

    @field_validator("style")
    @classmethod
    def _style(cls, v: str) -> str:
        if v not in JOIN_STYLES:
            raise ValueError("bad style")
        return v


class QueueBody(BaseModel):
    songs: list[StrictStr] = Field(max_length=QUEUE_MAX)
    # The revision the page built its list on (GET's or the last PUT's).
    # Without it the list is saved whatever is there now.
    rev: StrictInt | None = Field(default=None, ge=0)
    # How each song comes in, by its job id. Left out, the transitions kept
    # stay as they are (a page from before transitions saves only songs).
    joins: dict[StrictStr, JoinBody] | None = Field(default=None, max_length=QUEUE_MAX)


def _parse(model: type[BaseModel], raw: bytes) -> BaseModel | JSONResponse:
    """A body, with NaN and Infinity refused at parse time and nothing echoed back."""

    def _no_constants(_token: str) -> float:
        raise ValueError("non-finite")

    try:
        data = json.loads(raw or b"null", parse_constant=_no_constants)
    except (ValueError, UnicodeDecodeError):
        return _refuse(422, "bad_body", "The request body is not valid JSON.")
    if not isinstance(data, dict):
        return _refuse(422, "bad_body", "The request body must be a JSON object.")
    try:
        return model(**data)
    except Exception:
        return _refuse(422, "bad_body", "The request body is not valid.")


# The body is read by hand (Request) rather than declared, so a NaN or a
# wrong type gets this module's fixed refusal and not Pydantic's echo of it.
#
# The routes that read a body (async, on the event loop) do their locked
# read, change and fsynced write in a worker thread (asyncio.to_thread):
# the lock may be held by another request, and the fsync takes as long as
# the disk does, and neither may hold up every other request and stream
# the loop serves. The routes without a body are plain functions, which
# FastAPI already runs in its thread pool.
async def _body(request: Request, model: type[BaseModel]) -> BaseModel | JSONResponse:
    return _parse(model, await request.body())


# --- lists -------------------------------------------------------------------


@router.get("/crates")
def list_crates() -> dict[str, Any]:
    with _lock:
        lists, recent = _crates_state()
    return {"crates": [_crate_out(c) for c in lists] + [_recent_out(recent)]}


@router.post("/crates", status_code=201)
async def create_crate(request: Request):
    body = await _body(request, CrateName)
    if isinstance(body, JSONResponse):
        return body

    def save():
        with _lock:
            lists, recent = _crates_state()
            if len(lists) >= LISTS_MAX:
                return _refuse(409, "too_many_lists", "There are as many lists as DJ Mode keeps.")
            if any(c["name"].casefold() == body.name.casefold() for c in lists):
                return _refuse(409, "name_taken", "A list with that name already exists.")
            crate = {"id": "c" + secrets.token_hex(6), "name": body.name, "songs": []}
            lists.append(crate)
            _save_crates(lists, recent)
        return JSONResponse(_crate_out(crate), status_code=201)

    return await asyncio.to_thread(save)


@router.patch("/crates/{crate_id}")
async def rename_crate(crate_id: str, request: Request):
    if crate_id == RECENT_ID:
        return _refuse(409, "fixed_list", "Recently played cannot be renamed.")
    if not CRATE_ID_RE.match(crate_id):
        return _not_found()
    body = await _body(request, CrateName)
    if isinstance(body, JSONResponse):
        return body

    def save():
        with _lock:
            lists, recent = _crates_state()
            crate = next((c for c in lists if c["id"] == crate_id), None)
            if crate is None:
                return _not_found()
            if any(c is not crate and c["name"].casefold() == body.name.casefold() for c in lists):
                return _refuse(409, "name_taken", "A list with that name already exists.")
            crate["name"] = body.name
            _save_crates(lists, recent)
        return _crate_out(crate)

    return await asyncio.to_thread(save)


@router.delete("/crates/{crate_id}")
def delete_crate(crate_id: str):
    if crate_id == RECENT_ID:
        return _refuse(409, "fixed_list", "Recently played cannot be deleted.")
    if not CRATE_ID_RE.match(crate_id):
        return _not_found()
    with _lock:
        lists, recent = _crates_state()
        kept = [c for c in lists if c["id"] != crate_id]
        if len(kept) == len(lists):
            return _not_found()
        _save_crates(kept, recent)
    return {"deleted": crate_id}


@router.post("/crates/{crate_id}/songs")
async def add_song(crate_id: str, request: Request):
    if crate_id != RECENT_ID and not CRATE_ID_RE.match(crate_id):
        return _not_found()
    body = await _body(request, SongRef)
    if isinstance(body, JSONResponse):
        return body
    if not JOB_ID_RE.match(body.job_id):
        return _not_found()
    job = registry_get(body.job_id)
    if job is None or job.status != "done":
        return _not_found()

    def save():
        with _lock:
            lists, recent = _crates_state()
            if crate_id == RECENT_ID:
                recent = [body.job_id] + [s for s in recent if s != body.job_id]
                recent = recent[:RECENT_MAX]
                _save_crates(lists, recent)
                return _recent_out(recent)
            crate = next((c for c in lists if c["id"] == crate_id), None)
            if crate is None:
                return _not_found()
            if body.job_id not in crate["songs"]:
                if len(crate["songs"]) >= SONGS_PER_LIST_MAX:
                    return _refuse(
                        409, "list_full", "This list holds as many songs as a list keeps."
                    )
                crate["songs"].append(body.job_id)
                _save_crates(lists, recent)
        return _crate_out(crate)

    return await asyncio.to_thread(save)


@router.delete("/crates/{crate_id}/songs/{job_id}")
def remove_song(crate_id: str, job_id: str):
    if crate_id != RECENT_ID and not CRATE_ID_RE.match(crate_id):
        return _not_found()
    if not JOB_ID_RE.match(job_id):
        return _not_found()
    with _lock:
        lists, recent = _crates_state()
        if crate_id == RECENT_ID:
            recent = [s for s in recent if s != job_id]
            _save_crates(lists, recent)
            return _recent_out(recent)
        crate = next((c for c in lists if c["id"] == crate_id), None)
        if crate is None:
            return _not_found()
        crate["songs"] = [s for s in crate["songs"] if s != job_id]
        _save_crates(lists, recent)
    return _crate_out(crate)


# --- cue points --------------------------------------------------------------


def _all_cues() -> dict[str, list[float]]:
    raw = _read("cues.json").get("cues")
    if not isinstance(raw, dict):
        return {}
    out = {}
    for job_id, cues in raw.items():
        if isinstance(job_id, str) and JOB_ID_RE.match(job_id) and isinstance(cues, list):
            out[job_id] = [
                float(c) for c in cues[:CUES_MAX] if isinstance(c, int | float) and math.isfinite(c)
            ]
    return out


@router.get("/cues/{job_id}")
def get_cues(job_id: str):
    if not JOB_ID_RE.match(job_id):
        return _not_found()
    if registry_get(job_id) is None:
        return _not_found()
    with _lock:
        cues = _all_cues().get(job_id, [])
    return {"job_id": job_id, "cues": cues}


@router.put("/cues/{job_id}")
async def put_cues(job_id: str, request: Request):
    if not JOB_ID_RE.match(job_id):
        return _not_found()
    body = await _body(request, CuesBody)
    if isinstance(body, JSONResponse):
        return body
    job = registry_get(job_id)
    if job is None:
        return _not_found()
    duration = float(job.duration_sec or 0)
    # A cue past the song's end can never be jumped to.
    limit = duration + 1 if duration > 0 else math.inf
    if any(not math.isfinite(c) or c < 0 or c > limit for c in body.cues):
        return _refuse(422, "bad_cue", "A cue point is outside the song.")
    cues = sorted({round(c, 3) for c in body.cues})

    def save():
        with _lock:
            everything = _all_cues()
            if cues:
                everything[job_id] = cues
            else:
                everything.pop(job_id, None)
            _write("cues.json", {"cues": everything})
        return {"job_id": job_id, "cues": cues}

    return await asyncio.to_thread(save)


# --- the Queue ---------------------------------------------------------------


def _clean_join(raw: Any) -> dict[str, Any] | None:
    """A stored transition the decks can play, or None (malformed, or one a
    later version wrote that this one does not know). Its preparation is
    kept when it is usable and left out when it is not: the transition
    still plays, from the default places."""
    if not isinstance(raw, dict):
        return None
    bars, style = raw.get("bars"), raw.get("style")
    if isinstance(bars, bool) or bars not in JOIN_BARS or style not in JOIN_STYLES:
        return None
    out: dict[str, Any] = {"bars": bars, "style": style}
    try:
        out_at = _join_point(raw.get("outAt"))
        in_from = _join_point(raw.get("inFrom"))
    except ValueError:
        out_at = in_from = None
    out_for = raw.get("outFor")
    if out_at is not None and isinstance(out_for, str) and JOB_ID_RE.match(out_for):
        out["outAt"] = out_at
        out["outFor"] = out_for
    if in_from is not None:
        out["inFrom"] = in_from
    # The Free length and the fades: each kept when it is usable.
    for key, lo, hi in (("beats", 1, JOIN_BEATS_MAX), ("ms", 0, JOIN_MS_MAX)):
        v = raw.get(key)
        if isinstance(v, int) and not isinstance(v, bool) and lo <= v <= hi:
            out[key] = v
    for key, lo, hi in (("fadeOut", 0.0, 1.0 - FADE_MIN), ("fadeIn", FADE_MIN, 1.0)):
        try:
            share = _join_share(raw.get(key), lo, hi)
        except ValueError:
            share = None
        if share is not None:
            out[key] = share
    if raw.get("curve") in JOIN_CURVES:
        out["curve"] = raw["curve"]
    return out


def _queue_state() -> tuple[list[str], dict[str, dict[str, Any]], int]:
    """The stored Queue, with anything malformed or repeated left out; how
    its songs come in (only for songs in it); and its revision: how many
    times it has been saved (0 before the first). A Queue saved before
    transitions has none: every song comes in with the default."""
    data = _read("queue.json")
    raw = data.get("songs")
    out: list[str] = []
    for s in raw if isinstance(raw, list) else []:
        if isinstance(s, str) and JOB_ID_RE.match(s) and s not in out:
            out.append(s)
    out = out[:QUEUE_MAX]
    raw_joins = data.get("joins")
    joins: dict[str, dict[str, Any]] = {}
    if isinstance(raw_joins, dict):
        for job_id, j in raw_joins.items():
            clean = _clean_join(j)
            if clean is not None and job_id in out:
                joins[job_id] = clean
    rev = data.get("rev")
    rev = rev if isinstance(rev, int) and not isinstance(rev, bool) and rev >= 0 else 0
    return out, joins, rev


def _playable(job_id: str) -> bool:
    """A song the decks can play: in the library, finished, not in the Trash."""
    job = registry_get(job_id)
    return job is not None and job.status == "done" and job.trashed_at is None


def _queue_out(songs: list[str], joins: dict[str, dict[str, Any]], rev: int) -> dict[str, Any]:
    # A song deleted from the library, put in the Trash, or not finished, is
    # not offered, and neither is how it comes in.
    kept = [s for s in songs if _playable(s)]
    return {"songs": kept, "joins": {s: joins[s] for s in kept if s in joins}, "rev": rev}


@router.get("/queue")
def get_queue() -> dict[str, Any]:
    with _lock:
        songs, joins, rev = _queue_state()
    return _queue_out(songs, joins, rev)


@router.put("/queue")
async def put_queue(request: Request):
    """Replace the Queue with the songs of the body that can be played.

    A song that cannot (deleted, in the Trash, not finished) is left out and
    the rest kept, rather than the whole list refused: the page holds the
    Queue it had, and a song taken out of the library from another tab or the
    phone is still in it. Refusing every save that named it left the server
    on the old list for the rest of the visit, every add, move and remove
    lost. The answer is the list kept, so the page drops what was left out,
    and its new revision.

    ``joins`` says how each song comes in ({bars, style}, and optionally
    outAt with outFor and inFrom, a Free length (beats or ms) and the fades
    (fadeOut, fadeIn, curve), by job id); each one names a song of
    ``songs``. Sent, it replaces the transitions kept;
    left out (a page from before transitions), the ones kept stay with
    their songs.
    """
    body = await _body(request, QueueBody)
    if isinstance(body, JSONResponse):
        return body
    if any(not JOB_ID_RE.match(s) for s in body.songs):
        return _not_found()
    if len(set(body.songs)) != len(body.songs):
        return _refuse(422, "repeated_song", "A song is in the Queue once.")
    if body.joins is not None and any(k not in body.songs for k in body.joins):
        return _refuse(422, "bad_join", "A transition names a song that is not in the Queue.")
    songs = [s for s in body.songs if _playable(s)]
    sent = None if body.joins is None else {k: j.stored() for k, j in body.joins.items()}

    def save():
        with _lock:
            stored, stored_joins, rev = _queue_state()
            # Saved since this page last read it (another tab): refused, with
            # what is there now, so the page puts its change on top of that
            # rather than over it. Last write wins lost the other tab's change.
            if body.rev is not None and body.rev != rev:
                return JSONResponse(
                    {
                        "detail": "The Queue was changed elsewhere.",
                        "code": "queue_changed",
                        **_queue_out(stored, stored_joins, rev),
                    },
                    status_code=409,
                )
            base = stored_joins if sent is None else sent
            joins = {s: base[s] for s in songs if s in base}
            _write("queue.json", {"songs": songs, "joins": joins, "rev": rev + 1})
        return {"songs": songs, "joins": joins, "rev": rev + 1}

    return await asyncio.to_thread(save)
