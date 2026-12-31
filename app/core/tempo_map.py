"""The tempo map for Quantize to grid (#1423): where every part of a song moves.

A song's beat grid (app/core/beat_grid.py: `read_grid`, so the user's edits win)
says where the beats are. Quantizing moves them onto an even grid at one target
tempo T: beat k lands at `first_beat + k * 60 / T`. The audio between two beats
is stretched by the ratio that makes the gap one beat of T long, so every beat
lands on the grid and nothing in between moves independently of its beat.

`plan_quantize` turns a grid into sections. Every beat is a candidate section
boundary ("full quantize"), and neighbouring beats are merged into one section
when that keeps every beat inside the section within `tolerance_ms` of its grid
line, so a steady drummer gives a few long sections (few joins to hide) and a
loose one gives many short ones. The part before the first beat and after the
last one is not stretched (ratio 1), so the intro does not move.

`TempoPlan.warp(t)` maps a time in the original to its time in the copy, and
`unwarp` maps back. It is piecewise linear, increasing, and exact at every
section edge. Everything that carries times (beats, sections, lyrics, MIDI)
goes through it, so the copy cannot drift from its own audio.

A plan is refused, never clamped, when it cannot be trusted: too few beats, a
grid the detector itself called irregular, or a beat gap that would need a
stretch outside MIN_RATIO..MAX_RATIO (the range the engine was measured in).
The refusal says where, by beat and bar, so the user can fix the grid.

One exception, the tail rule: when every such gap lies in the last
QUANTIZE_TAIL_FRACTION of the song (a stray beat at the fade-out or the
applause, not the groove), the grid is cut at the last good beat before the
first of them. The music up to there is quantized, the rest is carried over
unstretched like the intro, and the plan says so in `tail_ignored`. A bad gap
anywhere earlier still refuses the whole song.

Pure functions over the grid. No audio, no files.
"""

from __future__ import annotations

import bisect
import math
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

from app.core.beat_grid import fitted_bpm
from app.core.config import BEATGRID_MAX_IRREGULARITY, QUANTIZE_TAIL_FRACTION
from app.core.time_stretch import MAX_RATIO, MIN_RATIO

MIN_BEATS = 8
DEFAULT_TOLERANCE_MS = 1.5
# A section longer than this many beats is split even when it would fit: a
# longer one buys no audible quality and makes the merge search quadratic.
MAX_SECTION_BEATS = 128
MIN_TARGET_BPM = 30.0
MAX_TARGET_BPM = 300.0


class QuantizeRefused(ValueError):
    """The song cannot be quantized as asked. `code` is a stable key for the
    page to translate; `details` carries what to show (for "ratio": `regions`,
    each with the beat numbers, bar, time and ratio of a gap that is too
    wide)."""

    def __init__(self, code: str, message: str, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.details = details or {}


@dataclass(frozen=True)
class Section:
    """One stretch: the original's [src_start, src_end) becomes the copy's
    [dst_start, dst_end), seconds. `first_beat` and `last_beat` are the grid
    beat indexes at its edges, None for the untouched head and tail."""

    src_start: float
    src_end: float
    dst_start: float
    dst_end: float
    first_beat: int | None = None
    last_beat: int | None = None

    @property
    def ratio(self) -> float:
        return (self.dst_end - self.dst_start) / (self.src_end - self.src_start)


@dataclass(frozen=True)
class TempoPlan:
    target_bpm: float
    sections: tuple[Section, ...]
    beats_src: tuple[float, ...]
    beats_dst: tuple[float, ...]
    src_duration: float
    dst_duration: float
    tolerance_ms: float
    # Largest gap between a beat's original time and its new one, ms.
    max_move_ms: float
    # Largest distance of any beat from its grid line after the sections are
    # applied, ms. At most `tolerance_ms`; boundary beats are exact.
    max_residual_ms: float
    # Set when the tail rule cut the grid short: {"from_beat": the 1-based
    # number of the last beat that is quantized, "from_seconds": its time in the
    # original (where the unstretched tail starts), "beats": how many detected
    # beats after it were ignored, "bar": its bar}. None when nothing was cut.
    tail_ignored: dict[str, Any] | None = None
    _src_starts: tuple[float, ...] = field(default=(), repr=False, compare=False)
    _dst_starts: tuple[float, ...] = field(default=(), repr=False, compare=False)

    @property
    def min_ratio(self) -> float:
        return min(s.ratio for s in self.sections)

    @property
    def max_ratio(self) -> float:
        return max(s.ratio for s in self.sections)

    def warp(self, t: float) -> float:
        """The copy's time for the original's time `t` (seconds). Before the
        start and past the end it keeps the nearest section's offset at ratio 1."""
        return _map(t, self._src_starts, self._dst_starts, self.sections, forward=True)

    def unwarp(self, t: float) -> float:
        """The original's time for the copy's time `t`: the inverse of `warp`."""
        return _map(t, self._dst_starts, self._src_starts, self.sections, forward=False)


def _map(
    t: float,
    from_starts: Sequence[float],
    to_starts: Sequence[float],
    sections: Sequence[Section],
    *,
    forward: bool,
) -> float:
    first, last = sections[0], sections[-1]
    if forward:
        if t <= first.src_start:
            return first.dst_start + (t - first.src_start)
        if t >= last.src_end:
            return last.dst_end + (t - last.src_end)
    else:
        if t <= first.dst_start:
            return first.src_start + (t - first.dst_start)
        if t >= last.dst_end:
            return last.src_end + (t - last.dst_end)
    i = bisect.bisect_right(from_starts, t) - 1
    i = max(0, min(i, len(sections) - 1))
    s = sections[i]
    if forward:
        a0, a1, b0, b1 = s.src_start, s.src_end, s.dst_start, s.dst_end
    else:
        a0, a1, b0, b1 = s.dst_start, s.dst_end, s.src_start, s.src_end
    return b0 + (t - a0) * (b1 - b0) / (a1 - a0)


def default_target_bpm(beats: Sequence[float]) -> float | None:
    """The whole-song tempo that fits the beats best (the plan's default T)."""
    return fitted_bpm([float(b) for b in beats])


def bar_number(beat_index: int, bars: Any) -> int:
    """The 1-based bar a beat belongs to, from the grid's bar marks
    ([{"beat": index, "beats_per_bar": n}, ...]). Four beats a bar from the first
    beat when the marks are missing or unreadable. A pickup before the first
    mark counts as bar 1."""
    marks: list[tuple[int, int]] = []
    if isinstance(bars, list):
        for m in bars:
            if not isinstance(m, dict):
                continue
            at, n = m.get("beat"), m.get("beats_per_bar")
            if (
                isinstance(at, int)
                and isinstance(n, int)
                and not isinstance(at, bool)
                and not isinstance(n, bool)
                and at >= 0
                and n >= 1
            ):
                marks.append((at, n))
    marks.sort()
    if not marks:
        marks = [(0, 4)]
    if beat_index < marks[0][0]:
        return 1
    bar = 1
    for j, (at, n) in enumerate(marks):
        end = marks[j + 1][0] if j + 1 < len(marks) else None
        if end is None or beat_index < end:
            return bar + (beat_index - at) // n
        bar += -(-(end - at) // n)  # whole bars up to the next mark, a part counts
    return bar


def _clean_beats(raw: Any) -> list[float]:
    if not isinstance(raw, list):
        raise QuantizeRefused("no_grid", "The song has no beat grid.")
    beats: list[float] = []
    for b in raw:
        if isinstance(b, bool) or not isinstance(b, int | float) or not math.isfinite(b) or b < 0:
            raise QuantizeRefused("bad_grid", "The beat grid holds a value that is not a time.")
        beats.append(float(b))
    if any(b1 <= b0 for b0, b1 in zip(beats, beats[1:], strict=False)):
        raise QuantizeRefused("bad_grid", "The beat grid is not in increasing order.")
    return beats


def _ratio_regions(
    beats: Sequence[float], period: float, bars: Any, lo: float, hi: float
) -> list[dict[str, Any]]:
    """Runs of neighbouring beat gaps whose stretch would leave [lo, hi]."""
    regions: list[dict[str, Any]] = []
    k = 0
    n = len(beats) - 1
    while k < n:
        r = period / (beats[k + 1] - beats[k])
        if lo <= r <= hi:
            k += 1
            continue
        j = k
        ratios = []
        while j < n:
            rj = period / (beats[j + 1] - beats[j])
            if lo <= rj <= hi:
                break
            ratios.append(rj)
            j += 1
        regions.append(
            {
                "first_beat": k + 1,  # 1-based, as a person counts
                "last_beat": j + 1,
                "bar": bar_number(k, bars),
                "start_s": round(beats[k], 3),
                "min_ratio": round(min(ratios), 4),
                "max_ratio": round(max(ratios), 4),
            }
        )
        k = j
    return regions


def plan_quantize(
    grid: dict[str, Any] | None,
    *,
    duration: float | None = None,
    target_bpm: float | None = None,
    edited: bool = False,
    tolerance_ms: float = DEFAULT_TOLERANCE_MS,
    min_ratio: float = MIN_RATIO,
    max_ratio: float = MAX_RATIO,
) -> TempoPlan:
    """The tempo map that moves `grid`'s beats onto an even grid at `target_bpm`.

    `grid` is `read_grid`'s grid and `edited` is its second value (the user's
    own grid, trusted whatever the detector thought of it). `duration` is the
    song's length in seconds; it defaults to the grid's own. `target_bpm`
    defaults to the tempo that fits the beats best.

    Raises QuantizeRefused: "no_grid", "bad_grid", "too_few_beats" (under
    MIN_BEATS), "irregular" (the detector's own gate, not for a user's grid),
    "bad_tempo" (target outside 30 to 300 BPM), "bad_duration", or "ratio" with
    `details["regions"]` when a beat gap needs a stretch outside the range."""
    if not isinstance(grid, dict):
        raise QuantizeRefused("no_grid", "The song has no beat grid.")
    beats = _clean_beats(grid.get("beats"))
    if len(beats) < MIN_BEATS:
        raise QuantizeRefused(
            "too_few_beats",
            f"The beat grid has {len(beats)} beats; at least {MIN_BEATS} are needed.",
            {"beats": len(beats), "needed": MIN_BEATS},
        )
    if not edited:
        irregularity = grid.get("irregularity")
        if (
            isinstance(irregularity, int | float)
            and not isinstance(irregularity, bool)
            and irregularity > BEATGRID_MAX_IRREGULARITY
        ):
            raise QuantizeRefused(
                "irregular",
                "The beats are too uneven to quantize. Fix the grid first.",
                {"irregularity": irregularity, "limit": BEATGRID_MAX_IRREGULARITY},
            )
    if duration is None:
        duration = grid.get("duration")
    if (
        isinstance(duration, bool)
        or not isinstance(duration, int | float)
        or not math.isfinite(duration)
        or duration <= 0
    ):
        raise QuantizeRefused("bad_duration", "The song's length is not known.")
    duration = max(float(duration), beats[-1])

    if target_bpm is None:
        target_bpm = default_target_bpm(beats)
    if (
        target_bpm is None
        or isinstance(target_bpm, bool)
        or not isinstance(target_bpm, int | float)
        or not math.isfinite(target_bpm)
        or not MIN_TARGET_BPM <= target_bpm <= MAX_TARGET_BPM
    ):
        raise QuantizeRefused(
            "bad_tempo",
            f"The target tempo must be between {MIN_TARGET_BPM:g} and {MAX_TARGET_BPM:g} BPM.",
        )
    target_bpm = float(target_bpm)
    period = 60.0 / target_bpm

    bars = grid.get("bars")
    tail_ignored: dict[str, Any] | None = None
    regions = _ratio_regions(beats, period, bars, min_ratio, max_ratio)
    if regions:
        tail_from = duration * (1.0 - QUANTIZE_TAIL_FRACTION)
        # Region "first_beat" is the 1-based number of the gap's first beat, so
        # the last good beat (0-based index) is first_beat - 1.
        cut = regions[0]["first_beat"] - 1
        if regions[0]["start_s"] >= round(tail_from, 3) and cut + 1 >= MIN_BEATS:
            tail_ignored = {
                "from_beat": cut + 1,
                "from_seconds": round(beats[cut], 3),
                "beats": len(beats) - 1 - cut,
                "bar": bar_number(cut, bars),
            }
            beats = beats[: cut + 1]
            regions = []
    if regions:
        first = regions[0]
        raise QuantizeRefused(
            "ratio",
            f"At {target_bpm:g} BPM, bar {first['bar']} (and {len(regions) - 1} more places)"
            f" would need a stretch outside {min_ratio:g} to {max_ratio:g}.",
            {"regions": regions, "min_ratio": min_ratio, "max_ratio": max_ratio},
        )

    n = len(beats)
    grid_dst = [beats[0] + k * period for k in range(n)]
    tol = tolerance_ms / 1000.0

    sections: list[Section] = []
    if beats[0] > 0:
        sections.append(Section(0.0, beats[0], 0.0, beats[0]))
    i = 0
    max_residual = 0.0
    while i < n - 1:
        best = i + 1
        best_err = 0.0
        j = i + 1
        while j < n and j - i <= MAX_SECTION_BEATS:
            ratio = (grid_dst[j] - grid_dst[i]) / (beats[j] - beats[i])
            worst = 0.0
            for m in range(i + 1, j):
                at = grid_dst[i] + (beats[m] - beats[i]) * ratio
                worst = max(worst, abs(at - grid_dst[m]))
            if worst > tol:
                break
            best, best_err = j, worst
            j += 1
        sections.append(
            Section(
                beats[i], beats[best], grid_dst[i], grid_dst[best], first_beat=i, last_beat=best
            )
        )
        max_residual = max(max_residual, best_err)
        i = best
    if duration > beats[-1]:
        sections.append(
            Section(beats[-1], duration, grid_dst[-1], grid_dst[-1] + (duration - beats[-1]))
        )

    plan = TempoPlan(
        target_bpm=target_bpm,
        sections=tuple(sections),
        beats_src=tuple(beats),
        beats_dst=tuple(grid_dst),
        src_duration=duration,
        dst_duration=sections[-1].dst_end,
        tolerance_ms=tolerance_ms,
        max_move_ms=max(abs(d - s) for s, d in zip(beats, grid_dst, strict=True)) * 1000.0,
        max_residual_ms=max_residual * 1000.0,
        tail_ignored=tail_ignored,
        _src_starts=tuple(s.src_start for s in sections),
        _dst_starts=tuple(s.dst_start for s in sections),
    )
    return plan
