"""Time stretch for Quantize to grid (#1423): change a stem's length, keep its pitch.

Everything that touches the stretch engine is in this file. The engine is
Signalsmith Stretch through the `python-stretch` wheel (MIT, the same algorithm
that plays the song in the browser, static/vendor/signalsmith-stretch.js). To
swap the engine (pedalboard's Rubber Band was the measured runner-up), replace
the body of `stretch`; its signature, its exact output length and its bounds
are the contract, and `render_sections` and the tests rely only on those.

Two functions:

- `stretch(x, sr, ratio, out_samples=None)`: one piece of audio, one ratio.
- `render_sections(x, sr, sections, ...)`: a whole stem, one ratio per section
  of a tempo map (app/core/tempo_map.py), joined so no click is heard.

Audio is float32, shaped (channels, samples). `ratio` is output length over
input length, so 1.05 makes the audio 5 percent longer and slower.

Standard library and numpy only (the engine is imported when a stretch runs).
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from typing import Any

import numpy as np

# The ratio range the engine was measured in (onset error under 4 ms median, no
# drift, click trains at 0.9, 1.0 and 1.1). Outside it the result is untested, so
# it is refused here and reported by the tempo map, never clamped.
MIN_RATIO = 0.90
MAX_RATIO = 1.10

# The context taken on each side of a section so the engine's start-up and
# tail do not land inside the section (Signalsmith's block is about 120 ms).
DEFAULT_MARGIN_S = 0.25
# The join between two sections is a crossfade this long, ending
# this long before the beat: transients sit on the beat, so the fade happens in
# the quiet just ahead of it.
DEFAULT_CROSSFADE_S = 0.020
DEFAULT_CROSSFADE_LEAD_S = 0.010
# "linear": the two gains add to 1, which keeps the level when the two sides
# are the same signal. "power": the squares add to 1, which keeps the level
# for unrelated sides but swells by up to 3 dB on the same signal. "auto":
# per join, a blend of the two by how alike the two sides are in the window
# (their correlation): the two sides are one moment stretched by two
# neighbouring ratios, alike for steady parts and less so for busy ones.
DEFAULT_CROSSFADE_SHAPE = "auto"

# The least output length, in samples, a section needs before a join may follow it.
_MIN_JOIN_ROOM = 4

# A fixed seed makes a render repeatable, so two runs write identical files.
_SEED = 1423


class StretchError(ValueError):
    """The input to a stretch was not usable (shape, rate, ratio or values)."""


def _check_audio(x: Any, sr: int) -> np.ndarray:
    arr = np.asarray(x)
    if arr.ndim != 2 or arr.shape[0] < 1:
        raise StretchError("audio must be shaped (channels, samples)")
    if arr.dtype != np.float32:
        raise StretchError("audio must be float32")
    if isinstance(sr, bool) or not isinstance(sr, int | np.integer) or sr < 8000 or sr > 384000:
        raise StretchError("sample rate out of range")
    if not np.isfinite(arr).all():
        raise StretchError("audio holds NaN or infinity")
    return np.ascontiguousarray(arr)


def stretch(x: np.ndarray, sr: int, ratio: float, out_samples: int | None = None) -> np.ndarray:
    """`x` (float32, channels x samples) stretched to `ratio` times its length.

    The pitch does not change. The result has exactly `out_samples` samples
    (default round(len * ratio)): the engine's own length can differ by a sample
    or two from that, so the end is trimmed or padded with silence. A ratio of
    exactly 1.0 with no `out_samples` returns a copy, untouched. The same input
    always gives the same output, so sections can be stretched in any order.

    Raises StretchError for audio that is not float32 (channels, samples),
    holds NaN or infinity, a sample rate outside 8000 to 384000, a ratio
    outside MIN_RATIO..MAX_RATIO, or an `out_samples` that is not a
    non-negative whole number."""
    arr = _check_audio(x, sr)
    if isinstance(ratio, bool) or not isinstance(ratio, int | float | np.floating):
        raise StretchError("ratio must be a number")
    ratio = float(ratio)
    if not math.isfinite(ratio) or not MIN_RATIO <= ratio <= MAX_RATIO:
        raise StretchError(f"ratio {ratio} is outside {MIN_RATIO} to {MAX_RATIO}")
    channels, n = arr.shape
    if out_samples is None:
        out_samples = round(n * ratio)
    elif isinstance(out_samples, bool) or not isinstance(out_samples, int | np.integer):
        raise StretchError("out_samples must be a whole number")
    elif out_samples < 0:
        raise StretchError("out_samples must not be negative")
    out_samples = int(out_samples)
    if n == 0 or out_samples == 0:
        return np.zeros((channels, out_samples), dtype=np.float32)
    if ratio == 1.0 and out_samples == n:
        return arr.copy()

    from python_stretch import Signalsmith

    engine = Signalsmith.Stretch(_SEED)
    engine.preset(channels, float(sr))
    engine.setTimeFactor(1.0 / ratio)
    out = np.asarray(engine.process(arr), dtype=np.float32)
    have = out.shape[1]
    if have >= out_samples:
        return np.ascontiguousarray(out[:, :out_samples])
    padded = np.zeros((channels, out_samples), dtype=np.float32)
    padded[:, :have] = out
    return padded


def _boundary_samples(sections: Sequence[Any], sr: int) -> tuple[list[int], list[int]]:
    """Each section's start in the source and in the output, then the ends, as
    sample counts. Rounded once per boundary, so neighbours share an edge and
    the output length is the rounded total, never a sum of rounded lengths."""
    src = [round(sections[0].src_start * sr)]
    dst = [round(sections[0].dst_start * sr)]
    for s in sections:
        src.append(round(s.src_end * sr))
        dst.append(round(s.dst_end * sr))
    return src, dst


def render_sections(
    x: np.ndarray,
    sr: int,
    sections: Sequence[Any],
    *,
    margin_s: float = DEFAULT_MARGIN_S,
    crossfade_s: float = DEFAULT_CROSSFADE_S,
    lead_s: float = DEFAULT_CROSSFADE_LEAD_S,
    shape: str = DEFAULT_CROSSFADE_SHAPE,
    check: Callable[[], None] | None = None,
) -> tuple[np.ndarray, list[int]]:
    """A whole stem moved onto a tempo map: each section of `sections` (objects
    with src_start, src_end, dst_start, dst_end in seconds, contiguous, the first
    starting at 0) stretched by its own ratio and joined.

    Returns (audio, joins): the output, exactly round(last dst_end * sr) samples
    long, and the sample index where each of the len(sections) - 1 crossfades
    begins. Each section is stretched with `margin_s` of the song on both sides
    so the engine has context, then cut to its own length. Section k and k+1 are
    crossfaded (`shape`) over `crossfade_s`, ending `lead_s` before the beat they share.
    A section that keeps its length is copied, not stretched. `check`, when given,
    is called before each section is stretched, so a caller can stop a long render
    by raising from it; whatever it raises leaves `render_sections` unchanged.

    Raises StretchError when `x` is not usable, `sections` is empty or has a
    ratio outside MIN_RATIO..MAX_RATIO, or a section is too short to hold its
    join."""
    arr = _check_audio(x, sr)
    if not sections:
        raise StretchError("no sections")
    src_b, dst_b = _boundary_samples(sections, sr)
    if src_b[0] != 0 or dst_b[0] != 0:
        raise StretchError("sections must start at 0")
    channels, total_in = arr.shape
    if src_b[-1] > total_in:
        # A tempo map built from a longer file than this stem: the audio ends
        # early. Pad with silence so every stem gets the same output length.
        arr = np.concatenate([arr, np.zeros((channels, src_b[-1] - total_in), np.float32)], axis=1)
        total_in = arr.shape[1]
    if shape not in ("linear", "power", "auto"):
        raise StretchError("shape must be linear, power or auto")
    margin = max(0, round(margin_s * sr))
    # Join j (j >= 1) sits at the start of section j. Its fade and lead shrink
    # to fit a short section before it (a few milliseconds of intro, say), so
    # the window never reaches back into the previous join.
    fades: list[int] = [0] * len(sections)
    leads: list[int] = [0] * len(sections)
    for j in range(1, len(sections)):
        room = dst_b[j] - dst_b[j - 1]
        if room < _MIN_JOIN_ROOM or src_b[j + 1] - src_b[j] <= 0:
            raise StretchError("a section is too short for its join")
        fades[j] = min(max(2, round(crossfade_s * sr)), room // 2)
        leads[j] = min(max(0, round(lead_s * sr)), room - fades[j])

    pieces: list[np.ndarray] = []
    for i in range(len(sections)):
        if check is not None:
            check()
        s0, s1 = src_b[i], src_b[i + 1]
        d0, d1 = dst_b[i], dst_b[i + 1]
        n_src, n_dst = s1 - s0, d1 - d0
        if n_src <= 0 or n_dst <= 0:
            raise StretchError("a section has no length")
        ratio = n_dst / n_src
        if not MIN_RATIO - 1e-9 <= ratio <= MAX_RATIO + 1e-9:
            raise StretchError(f"section {i} ratio {ratio:.4f} is outside the allowed range")
        # The piece covers the output span [d0 - reach, d1]: the fade into this
        # section starts `reach` samples before its first beat. It is cut from
        # a stretch of the source with the margin on both sides.
        want_before = fades[i] + leads[i]
        take_before = min(margin + want_before, s0)
        take_after = min(margin, total_in - s1)
        chunk = arr[:, s0 - take_before : s1 + take_after]
        if n_src == n_dst:
            out = chunk
            before_out = take_before
        else:
            before_out = round(take_before * ratio)
            after_out = round(take_after * ratio)
            out = stretch(chunk, sr, ratio, before_out + n_dst + after_out)
        # `out` starts `before_out` samples before d0. Keep from d0 - want_before.
        start = before_out - min(want_before, before_out)
        got_before = before_out - start
        pieces.append(_pad_front(out[:, start : before_out + n_dst], want_before - got_before))

    result = np.zeros((channels, dst_b[-1]), dtype=np.float32)
    joins: list[int] = []
    result[:, : pieces[0].shape[1]] = pieces[0]
    for i in range(1, len(pieces)):
        fade = fades[i]
        piece = pieces[i]
        win_lo = dst_b[i] - fade - leads[i]
        old = result[:, win_lo : win_lo + fade]
        fade_in, fade_out = _gains(old, piece[:, :fade], shape)
        joins.append(win_lo)
        result[:, win_lo : win_lo + fade] = old * fade_out + piece[:, :fade] * fade_in
        # What lies between the fade and the beat is this section's audio too.
        result[:, win_lo + fade : win_lo + piece.shape[1]] = piece[:, fade:]
    return result, joins


def _pad_front(piece: np.ndarray, missing: int) -> np.ndarray:
    if missing <= 0:
        return piece
    return np.concatenate([np.zeros((piece.shape[0], missing), np.float32), piece], axis=1)


def _gains(a: np.ndarray, b: np.ndarray, shape: str) -> tuple[np.ndarray, np.ndarray]:
    """The gains that fade `b` in and `a` out over their common length."""
    fade = a.shape[1]
    ramp = (np.arange(fade, dtype=np.float64) + 0.5) / fade
    lin_in, lin_out = ramp, 1.0 - ramp
    pow_in, pow_out = np.sin(ramp * math.pi / 2), np.cos(ramp * math.pi / 2)
    if shape == "linear":
        w = 1.0
    elif shape == "power":
        w = 0.0
    else:
        energy = float(np.sum(a.astype(np.float64) ** 2) * np.sum(b.astype(np.float64) ** 2))
        w = 0.0
        if energy > 0.0:
            w = min(1.0, max(0.0, float(np.sum(a.astype(np.float64) * b)) / math.sqrt(energy)))
    return (
        (w * lin_in + (1.0 - w) * pow_in).astype(np.float32),
        (w * lin_out + (1.0 - w) * pow_out).astype(np.float32),
    )
