"""The beat grid a song plays, clicks and exports to (#1095).

Two files in the song's stems folder hold it:

- `beats.json`, the grid the pipeline detected (app/pipeline/beatgrid.py).
  Written once and served immutable, and missing when detection found no
  steady beat.
- `beats.user.json`, the user's own grid from the grid editor:
  {"version": 1, "beats": [...], "bars": [...]}. Written by
  PATCH /api/jobs/{id}/beats, removed by DELETE.

The rule every reader follows is `read_grid`: the user's grid wins when it
holds beats, and stands on its own when no grid was detected, so a song the
detector gave up on can still get a click. The detected grid's onsets and
statistics stay underneath an edit, because editing beats never moves where
the transients are.

Read by the page (GET .../beats), the click and REAPER exports
(app/api/stems.py) and the MIDI writer and its worker (app/pipeline/midi.py,
midi_worker.py). Standard library only, so the worker can import it.
"""

from __future__ import annotations

import json
import logging
import math
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DETECTED_FILENAME = "beats.json"
USER_FILENAME = "beats.user.json"


def _load(path: Path, what: str) -> Any | None:
    """The JSON in `path`, or None when it is missing or cannot be read. A
    file that is there and unreadable is logged: silently ignoring it is how
    a user ends up asking why their grid edits disappeared."""
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        logger.warning("ignoring unreadable %s in %s", what, path.parent)
        return None


def fitted_bpm(beats: list[float]) -> float | None:
    """The tempo that fits `beats` best: a least-squares line of beat time
    against beat index, whose slope is the seconds per beat. Exact on an even
    grid however its times were rounded, where the median interval of times
    rounded to the microsecond is off by up to a microsecond per beat.
    Mirrors fitTempo in static/js/beatgridMath.js. None for fewer than two
    beats or a slope that is not a tempo."""
    n = len(beats)
    if n < 2:
        return None
    k_mean = (n - 1) / 2
    t_mean = math.fsum(beats) / n
    sxy = math.fsum((k - k_mean) * (t - t_mean) for k, t in enumerate(beats))
    sxx = n * (n * n - 1) / 12
    period = sxy / sxx
    if not math.isfinite(period) or period <= 0:
        return None
    return 60.0 / period


def read_grid(stems_dir: Path) -> tuple[dict[str, Any] | None, bool]:
    """(the song's grid, whether it is the user's), or (None, False) when it
    has none.

    The user's grid is used when its file holds a non-empty list of beats.
    Over a detected grid it replaces the beats and bar marks and keeps the
    rest; without one it stands alone, with no onsets to snap to. Either way
    its `bpm` is worked out from its own beats (fitted_bpm), so an export of
    a grid set to 123.5 BPM says 123.5 rather than what was detected."""
    detected = _load(stems_dir / DETECTED_FILENAME, "beat grid")
    if not isinstance(detected, dict):
        detected = None
    edits = _load(stems_dir / USER_FILENAME, "beat edits")
    if not (isinstance(edits, dict) and isinstance(edits.get("beats"), list) and edits["beats"]):
        return detected, False
    base = detected if detected is not None else {"version": 1, "source": "user", "onsets": []}
    grid = {**base, "beats": edits["beats"], "bars": edits.get("bars") or []}
    try:
        bpm = fitted_bpm([float(t) for t in edits["beats"]])
    except (TypeError, ValueError):
        bpm = None
    if bpm is not None:
        grid["bpm"] = round(bpm, 3)
    return grid, True
