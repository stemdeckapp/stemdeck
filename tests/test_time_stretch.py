"""The time stretch for Quantize to grid (#1423): the engine wrapper and the splice."""

from __future__ import annotations

import numpy as np
import pytest

from app.core.tempo_map import Section
from app.core.time_stretch import MAX_RATIO, MIN_RATIO, StretchError, render_sections, stretch

SR = 22050


def _sine(seconds: float, hz: float = 440.0, channels: int = 2) -> np.ndarray:
    t = np.arange(round(seconds * SR)) / SR
    wave = (0.5 * np.sin(2 * np.pi * hz * t)).astype(np.float32)
    return np.tile(wave, (channels, 1))


def _clicks(seconds: float, period: float, first: float = 0.2) -> tuple[np.ndarray, list[float]]:
    x = np.zeros((1, round(seconds * SR)), dtype=np.float32)
    times = []
    t = first
    while t < seconds - 0.1:
        i = round(t * SR)
        x[0, i : i + 6] = np.hanning(8)[1:7].astype(np.float32)
        times.append(i / SR)
        t += period
    return x, times


def _click_times(x: np.ndarray) -> list[float]:
    mono = np.abs(x).max(axis=0)
    peak = mono.max()
    idx = np.flatnonzero(mono > 0.3 * peak)
    out, last = [], -(10**9)
    for i in idx:
        if i - last > 0.05 * SR:
            out.append(i)
        last = i
    return [i / SR for i in out]


# --- stretch -----------------------------------------------------------------


def test_a_ratio_of_one_returns_the_audio_unchanged_as_a_copy():
    x = _sine(1.0)
    y = stretch(x, SR, 1.0)
    assert y is not x
    assert np.array_equal(x, y)


def test_a_ratio_of_one_with_the_same_length_is_a_pass_through_within_one_sample():
    x = _sine(0.5)
    y = stretch(x, SR, 1.0, out_samples=x.shape[1])
    assert y.shape == x.shape
    assert np.max(np.abs(x - y)) == 0.0


def test_the_length_is_exact_for_thirty_random_ratios_and_lengths():
    rng = np.random.default_rng(1423)
    for _ in range(30):
        ratio = float(rng.uniform(MIN_RATIO, MAX_RATIO))
        n = int(rng.integers(50, 30000))
        x = rng.uniform(-0.5, 0.5, (int(rng.integers(1, 3)), n)).astype(np.float32)
        y = stretch(x, SR, ratio)
        assert y.shape == (x.shape[0], round(n * ratio))
        assert y.dtype == np.float32


def test_the_length_can_be_forced_and_is_then_exact():
    x = _sine(0.5)
    for out in (1, 5000, 11500, 11600):
        assert stretch(x, SR, 1.05, out_samples=out).shape == (2, out)


def test_the_same_input_gives_the_same_output():
    x = _sine(0.7)
    assert np.array_equal(stretch(x, SR, 1.07), stretch(x, SR, 1.07))


def test_the_pitch_is_kept_while_the_length_changes():
    x = _sine(2.0, hz=440.0, channels=1)
    y = stretch(x, SR, 1.08)
    assert y.shape[1] == round(x.shape[1] * 1.08)
    mid = y[0, SR // 2 : -SR // 2]
    spectrum = np.abs(np.fft.rfft(mid * np.hanning(len(mid))))
    hz = np.argmax(spectrum) * SR / len(mid)
    assert hz == pytest.approx(440.0, abs=3.0)


def test_clicks_stay_on_their_stretched_positions_without_drift():
    x, times = _clicks(20.0, 0.5)
    for ratio in (0.9, 1.1):
        y = stretch(x, SR, ratio)
        found = _click_times(y)
        assert len(found) == len(times)
        errors = np.array(found) - np.array(times) * ratio
        assert np.max(np.abs(errors)) < 0.002


@pytest.mark.parametrize(
    "ratio", [0.89, 1.11, 0.0, -1.0, float("nan"), float("inf"), True, "1", None]
)
def test_a_ratio_outside_the_measured_range_is_refused_never_clamped(ratio):
    with pytest.raises(StretchError):
        stretch(_sine(0.1), SR, ratio)


def test_the_ratio_limits_themselves_are_allowed():
    for ratio in (MIN_RATIO, MAX_RATIO):
        assert stretch(_sine(0.1), SR, ratio).shape[1] == round(0.1 * SR * ratio)


@pytest.mark.parametrize(
    "x",
    [
        np.zeros(100, dtype=np.float32),
        np.zeros((2, 100), dtype=np.float64),
        np.zeros((2, 100), dtype=np.int16),
        np.zeros((0, 100), dtype=np.float32),
        np.zeros((2, 3, 4), dtype=np.float32),
        np.full((1, 100), np.nan, dtype=np.float32),
        np.full((1, 100), np.inf, dtype=np.float32),
    ],
)
def test_audio_that_is_not_float32_channels_by_samples_is_refused(x):
    with pytest.raises(StretchError):
        stretch(x, SR, 1.05)


@pytest.mark.parametrize("sr", [0, 100, 1_000_000, 44100.0, True, "44100", None])
def test_a_sample_rate_out_of_range_is_refused(sr):
    with pytest.raises(StretchError):
        stretch(_sine(0.1), sr, 1.05)


@pytest.mark.parametrize("out", [-1, 1.5, True, "5"])
def test_an_output_length_that_is_not_a_count_is_refused(out):
    with pytest.raises(StretchError):
        stretch(_sine(0.1), SR, 1.05, out_samples=out)


def test_empty_input_gives_empty_output_of_the_asked_length():
    assert stretch(np.zeros((2, 0), np.float32), SR, 1.05).shape == (2, 0)
    assert stretch(np.zeros((2, 0), np.float32), SR, 1.05, out_samples=10).shape == (2, 10)


# --- render_sections ---------------------------------------------------------


def _sections(*spans):
    """Sections from (src_len, ratio) pairs in seconds, back to back from 0."""
    out, s, d = [], 0.0, 0.0
    for length, ratio in spans:
        out.append(Section(s, s + length, d, d + length * ratio))
        s += length
        d += length * ratio
    return out


def test_the_output_has_exactly_the_planned_length_and_one_join_per_seam():
    x = _sine(6.0)
    sections = _sections((1.0, 1.0), (1.5, 1.05), (1.5, 0.95), (2.0, 1.0))
    y, joins = render_sections(x, SR, sections)
    assert y.shape == (2, round(sections[-1].dst_end * SR))
    assert len(joins) == 3
    assert joins == sorted(joins)


def test_check_is_called_before_each_section_and_can_stop_the_render():
    x = _sine(6.0)
    sections = _sections((1.0, 1.0), (1.5, 1.05), (1.5, 0.95), (2.0, 1.0))
    calls = []
    render_sections(x, SR, sections, check=lambda: calls.append(1))
    assert len(calls) == len(sections)

    class Stop(Exception):
        pass

    seen = []

    def stop_at_the_third():
        seen.append(1)
        if len(seen) == 3:
            raise Stop

    with pytest.raises(Stop):
        render_sections(x, SR, sections, check=stop_at_the_third)
    assert len(seen) == 3  # the fourth section was never started


def test_sections_of_ratio_one_reproduce_the_input_exactly():
    x = _sine(3.0)
    y, _ = render_sections(x, SR, _sections((1.0, 1.0), (1.0, 1.0), (1.0, 1.0)))
    assert np.max(np.abs(y - x)) < 1e-6


def test_each_beat_lands_on_its_new_time_across_joins():
    x, times = _clicks(12.0, 0.5, first=0.5)
    # Ratios that change every 2 s; the join falls on a click.
    sections = _sections(*[(2.0, r) for r in (1.04, 0.96, 1.08, 0.93, 1.0, 1.02)])
    y, _ = render_sections(x, SR, sections)
    found = _click_times(y)
    from app.core.tempo_map import TempoPlan

    plan = TempoPlan(
        1.0,
        tuple(sections),
        (),
        (),
        12.0,
        sections[-1].dst_end,
        3.0,
        0.0,
        0.0,
        tuple(s.src_start for s in sections),
        tuple(s.dst_start for s in sections),
    )
    expected = [plan.warp(t) for t in times]
    assert len(found) == len(expected)
    assert np.max(np.abs(np.array(found) - np.array(expected))) < 0.002


def test_a_steady_tone_has_no_click_at_the_joins():
    x = _sine(8.0, hz=220.0, channels=1)
    sections = _sections(*[(1.0, r) for r in (1.03, 0.97, 1.06, 0.94, 1.0, 1.04, 0.96, 1.02)])
    y, joins = render_sections(x, SR, sections)
    own = np.max(np.abs(np.diff(x[0])))
    for w in joins:
        around = y[0, w - 40 : w + 600]
        assert np.max(np.abs(np.diff(around))) < 1.35 * own


def test_both_crossfade_shapes_are_accepted_and_a_wrong_one_is_refused():
    x = _sine(3.0)
    sections = _sections((1.5, 1.04), (1.5, 0.96))
    for shape in ("linear", "power", "auto"):
        y, _ = render_sections(x, SR, sections, shape=shape)
        assert y.shape[1] == round(sections[-1].dst_end * SR)
    with pytest.raises(StretchError):
        render_sections(x, SR, sections, shape="cosine")


def test_audio_shorter_than_the_map_is_padded_with_silence_to_the_planned_length():
    x = _sine(2.0)
    sections = _sections((1.5, 1.05), (1.5, 0.95))
    y, _ = render_sections(x, SR, sections)
    assert y.shape[1] == round(sections[-1].dst_end * SR)
    assert np.max(np.abs(y[:, -SR // 4 :])) < 1e-6  # the end is the padding


def test_a_few_milliseconds_of_intro_still_joins_and_keeps_the_length():
    x = _sine(3.0)
    for head in (0.003, 0.012, 0.03):
        sections = _sections((head, 1.0), (1.5, 1.04), (1.5 - head, 0.96))
        y, joins = render_sections(x, SR, sections)
        assert y.shape[1] == round(sections[-1].dst_end * SR)
        assert len(joins) == 2 and joins[0] >= 0


def test_sections_that_cannot_be_rendered_are_refused():
    x = _sine(3.0)
    with pytest.raises(StretchError):
        render_sections(x, SR, [])
    with pytest.raises(StretchError):
        render_sections(x, SR, _sections((1.0, 1.0), (1.0, 1.2)))  # ratio out of range
    with pytest.raises(StretchError):
        render_sections(x, SR, _sections((0.0001, 1.0), (1.0, 1.0)))  # 2 samples, no room to join
    with pytest.raises(StretchError):
        render_sections(x, SR, [Section(0.5, 1.5, 0.5, 1.5)])  # does not start at 0
