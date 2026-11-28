"""Controller mappings: DATA_DIR/controllers.json (#1150).

One document for desktop, web and Docker, written only through this module.
The page reads and writes it through /api/controllers (app/api/controllers.py);
static/js/controller/mappingSchema.js holds the same rules on the client, and
a change to one is a change to the other.

Why a file of its own, not settings.json: settings.json holds jobs_dir, which is
coupled to something irreversible. A mapping document changes far more often and
is far larger, and a bug in validating it must never be able to quarantine the
file that says where the library is. The safe-write helpers are shared; the
blast radius is not.

What keeps a person's mappings safe:

- Atomic write (temp file, flush, fsync, replace, directory fsync), so a crash
  during a save leaves the previous file, never a truncated one (risk R1).
- A file that fails to load is moved aside, never written over, and the page is
  told (`recovered`) until the next successful save.
- `revision` is owned here and goes up on every write. A write must name the
  revision it was based on; a stale one gets 409 and the current document, so
  two editors never silently overwrite each other (risk R3).
- A document with a version above KNOWN_VERSION was written by a newer StemDeck:
  it is served as it is and never written over by this build (risk R2).
- Unknown fields are kept: validation checks shape and limits, and the stored
  document is the one that was sent, not a re-serialized model.
- Before an import or a "Remove all" is saved, the current file is copied to
  controllers.json.bak-<unix time>; the newest five are kept (risk R4).
- Factory reset (/api/reset) leaves this file alone: mappings describe the
  person's hardware, not their library (decision D8).
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
    model_validator,
)

from app.core.config import DATA_DIR
from app.core.settings import _atomic_write_json, fsync_dir, quarantine_corrupt

_log = logging.getLogger("stemdeck.controllers")

SCHEMA = "stemdeck.controllers"
EXPORT_SCHEMA = "stemdeck.controller-mapping"
KNOWN_VERSION = 1

MAX_BYTES = 512 * 1024
# A stored file larger than this is not one any StemDeck wrote; reading a newer
# build's file still tolerates a cap that build may have raised.
_MAX_READ_BYTES = 8 * MAX_BYTES
BACKUPS_KEPT = 5

DEVICE_ID_RE = re.compile(r"^d_[a-z0-9]{6,12}$")

_CONTROLLERS_PATH: Path = DATA_DIR / "controllers.json"
_LOCK = threading.Lock()
# Set when a stored file could not be read and was moved aside; reported to the
# page until the next successful save, so every tab learns it, not only the
# first one to load.
_recovered = False


class Conflict(Exception):
    """The write was based on an old revision, or the stored or sent document is
    newer than this build. Carries the current document."""

    def __init__(self, document: dict[str, Any]):
        super().__init__("conflict")
        self.document = document


class Invalid(Exception):
    """The document does not satisfy the schema. The message is for the log."""


class TooLarge(Exception):
    """The document is above MAX_BYTES."""


class WriteFailed(Exception):
    """The document could not be stored; the previous file is unchanged."""


# ---------------------------------------------------------------------------
# The schema. Every list and string a client controls is bounded. Values that
# name a kind (a binding type, an encoding, a button mode) are checked as short
# words, not against this build's list: a later phase adds values at the same
# version, and an older build must keep them, not refuse the whole document.
# ---------------------------------------------------------------------------

Word = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9-]{0,31}$")]
Name = Annotated[str, StringConstraints(max_length=200)]
DeviceId = Annotated[str, StringConstraints(pattern=r"^d_[a-z0-9]{6,12}$")]
BindingId = Annotated[str, StringConstraints(pattern=r"^b_[a-z0-9]{6,12}$")]
Target = Annotated[
    str, StringConstraints(max_length=120, pattern=r"^[a-z0-9]+(\.[a-zA-Z0-9_-]+){1,6}$")
]
Platform = Annotated[str, StringConstraints(pattern=r"^[a-z0-9]{1,16}$")]
PortId = Annotated[str, StringConstraints(max_length=512)]
Channel = Annotated[int, Field(ge=0, le=15)]
Byte = Annotated[int, Field(ge=0, le=127)]
Unit = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
Step = Annotated[float, Field(ge=-3600, le=3600, allow_inf_nan=False)]

_STRICT = ConfigDict(strict=True, extra="allow")


class Source(BaseModel):
    model_config = _STRICT
    type: Word
    channel: Channel
    number: Annotated[int, Field(ge=0, le=16383)] | None = None
    bits: Literal[7, 14]
    encoding: Word

    @model_validator(mode="after")
    def _number_fits_type(self) -> Source:
        if self.type in ("cc", "note", "polyat") and (self.number is None or self.number > 127):
            raise ValueError("number must be 0 to 127")
        if self.type == "cc14" and (self.number is None or self.number > 31):
            raise ValueError("number must be 0 to 31")
        return self


class Button(BaseModel):
    model_config = _STRICT
    mode: Word


class Feedback(BaseModel):
    model_config = _STRICT
    type: Word
    channel: Channel | None = None
    number: Byte | None = None
    on: Byte | None = None
    off: Byte | None = None
    values: (
        Annotated[
            dict[Annotated[str, StringConstraints(max_length=32)], Byte], Field(max_length=32)
        ]
        | None
    ) = None


class Binding(BaseModel):
    model_config = _STRICT
    id: BindingId
    scope: Word
    layer: Word | None = None
    target: Target
    source: Source
    button: Button | None = None
    takeover: Word | None = None
    invert: bool = False
    range: Annotated[list[Unit], Field(min_length=2, max_length=2)] | None = None
    step: Step | None = None
    feedback: Feedback | None = None


class Match(BaseModel):
    model_config = _STRICT
    name: Name
    manufacturer: Name | None = None
    ordinal: Annotated[int, Field(ge=1, le=64)] | None = None
    seenIds: (  # the stored field name
        Annotated[dict[Platform, Annotated[list[PortId], Field(max_length=8)]], Field(max_length=8)]
        | None
    ) = None


class Output(BaseModel):
    model_config = _STRICT
    mode: Word
    name: Name | None = None


class Device(BaseModel):
    model_config = _STRICT
    name: Annotated[str, StringConstraints(min_length=1, max_length=200)]
    match: Match
    enabled: bool
    output: Output | None = None
    bindings: Annotated[list[Binding], Field(max_length=1024)]

    @model_validator(mode="after")
    def _unique_binding_ids(self) -> Device:
        if not self.name.strip():
            raise ValueError("name must not be blank")
        ids = [b.id for b in self.bindings]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate binding id")
        return self


class DocumentHead(BaseModel):
    """What every version shares. A newer document is checked only this far."""

    model_config = _STRICT
    schema_: Literal["stemdeck.controllers"] = Field(alias="schema")
    version: Annotated[int, Field(ge=1, le=1_000_000)]
    revision: Annotated[int, Field(ge=0)]
    devices: dict[str, Any]
    prefs: dict[str, Any] | None = None


class Document(DocumentHead):
    devices: Annotated[dict[DeviceId, Device], Field(max_length=64)]  # type: ignore[assignment]


def document_bytes(doc: dict[str, Any]) -> int:
    """UTF-8 bytes of compact JSON: the same measure the page's
    mappingSchema.documentBytes uses (JSON.stringify), so the two agree on the
    cap for names in any script."""
    return len(json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def is_newer(doc: dict[str, Any]) -> bool:
    v = doc.get("version")
    return isinstance(v, int) and not isinstance(v, bool) and v > KNOWN_VERSION


def validate(doc: Any) -> None:
    """Raise Invalid or TooLarge. A newer version passes on its head alone."""
    if not isinstance(doc, dict):
        raise Invalid("document is not an object")
    try:
        DocumentHead.model_validate(doc)
        if not is_newer(doc):
            Document.model_validate(doc)
    except ValidationError as e:
        raise Invalid(f"{e.error_count()} problem(s): {e.errors()[0].get('msg')}") from None
    try:
        size = document_bytes(doc)
    except (RecursionError, ValueError):
        raise Invalid("document cannot be serialized") from None
    if size > MAX_BYTES:
        raise TooLarge()


def empty_document() -> dict[str, Any]:
    return {"schema": SCHEMA, "version": KNOWN_VERSION, "revision": 0, "devices": {}, "prefs": {}}


# ---------------------------------------------------------------------------
# Load and save
# ---------------------------------------------------------------------------


def _load_locked() -> dict[str, Any]:
    """The stored document, or an empty one. A file that is there but cannot be
    used is moved aside first, so nothing is ever written over it."""
    global _recovered
    path = _CONTROLLERS_PATH
    if not path.exists():
        return empty_document()
    try:
        if path.stat().st_size > _MAX_READ_BYTES:
            raise Invalid("file too large")
        doc = json.loads(path.read_bytes().decode("utf-8-sig"))
        validate(doc)
    except (OSError, UnicodeDecodeError, ValueError, RecursionError, Invalid, TooLarge):
        _log.warning("controller mappings at %s could not be read", path, exc_info=True)
        if quarantine_corrupt(path, "controller mappings") is None:
            # Could not move it: refuse to go on, or the next save would
            # replace the only copy.
            raise WriteFailed("unreadable mappings could not be set aside") from None
        _recovered = True
        return empty_document()
    return doc


def load() -> tuple[dict[str, Any], bool]:
    """(document, recovered). `recovered` is true while a stored file that
    could not be read has been set aside and nothing was saved since."""
    with _LOCK:
        doc = _load_locked()
        return doc, _recovered


def _backup_locked() -> None:
    """Copy the current file to controllers.json.bak-<unix time>, keeping the
    newest BACKUPS_KEPT. Durable before the replacing write begins."""
    path = _CONTROLLERS_PATH
    if not path.exists():
        return
    stamp = int(time.time())
    target = path.with_name(f"{path.name}.bak-{stamp}")
    n = 1
    while target.exists():
        target = path.with_name(f"{path.name}.bak-{stamp}-{n}")
        n += 1
    data = json.loads(path.read_bytes().decode("utf-8-sig"))
    if not _atomic_write_json(target, data):
        raise WriteFailed("backup could not be written")
    backups = sorted(path.parent.glob(f"{path.name}.bak-*"), key=_backup_order, reverse=True)
    for old in backups[BACKUPS_KEPT:]:
        try:
            old.unlink()
        except OSError:
            _log.warning("could not remove old controller backup %s", old, exc_info=True)
    fsync_dir(path.parent)


def _backup_order(p: Path) -> tuple[int, int]:
    m = re.search(r"\.bak-(\d+)(?:-(\d+))?$", p.name)
    if not m:
        return (0, 0)
    return (int(m.group(1)), int(m.group(2) or 0))


def save(base_revision: int, document: dict[str, Any], *, backup: bool = False) -> int:
    """Store `document` as the next revision and return it.

    Raises Conflict (stale base revision, or a newer document on either side),
    Invalid, TooLarge or WriteFailed. Read, check and write happen under one
    lock, so two writers cannot both pass the revision check."""
    global _recovered
    with _LOCK:
        current = _load_locked()
        if is_newer(current) or is_newer(document):
            raise Conflict(current)
        if base_revision != current.get("revision"):
            raise Conflict(current)
        validate(document)
        stored = dict(document)
        stored["revision"] = int(current.get("revision", 0)) + 1
        if document_bytes(stored) > MAX_BYTES:
            raise TooLarge()
        if backup:
            _backup_locked()
        if not _atomic_write_json(_CONTROLLERS_PATH, stored):
            raise WriteFailed("mappings could not be written")
        _recovered = False
        return stored["revision"]


# ---------------------------------------------------------------------------
# Export
# ---------------------------------------------------------------------------


def export(doc: dict[str, Any], device: str, exported_by: str) -> dict[str, Any] | None:
    """The export file for one device id or "all", or None for an unknown
    device. No device ids, port ids, ordinal, enabled flag or binding ids: those
    belong to one machine. Mirrors mappingSchema.exportDocument."""
    devices = doc.get("devices") if isinstance(doc.get("devices"), dict) else {}
    if device == "all":
        ids = list(devices)
    elif device in devices:
        ids = [device]
    else:
        return None
    out = []
    for dev_id in ids:
        d = devices[dev_id]
        if not isinstance(d, dict):
            continue
        copy = json.loads(json.dumps(d))
        match = dict(copy.get("match") or {})
        match.pop("seenIds", None)
        match.pop("ordinal", None)
        copy["match"] = match
        copy.pop("enabled", None)
        copy["bindings"] = [
            {k: v for k, v in b.items() if k != "id"}
            for b in copy.get("bindings") or []
            if isinstance(b, dict)
        ]
        out.append(copy)
    return {
        "schema": EXPORT_SCHEMA,
        "version": KNOWN_VERSION,
        "exportedBy": exported_by,
        "devices": out,
    }


def safe_filename_part(name: str) -> str:
    """A file name part from a device name: only [A-Za-z0-9._-], never raw input."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-.")[:60]
    return cleaned or "device"
