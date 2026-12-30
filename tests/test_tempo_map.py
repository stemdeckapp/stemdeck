"""The tempo map for Quantize to grid (#1423): sections, warp, refusals."""

from __future__ import annotations

import json

import numpy as np
import pytest

from app.core.beat_grid import read_grid
from app.core.tempo_map import (
    DEFAULT_TOLERANCE_MS,
    MIN_BEATS,
    QuantizeRefused,
    bar_number,
    default_target_bpm,
    plan_quantize,
)


def _steady(n: int = 64, bpm: float = 120.0, first: float = 0.5) -> list[float]:
    return [first + k * 60.0 / bpm for k in range(n)]


def _grid(beats: list[float], **extra) -> dict:
    return {
        "beats": beats,
        "bars": [{"beat": 0, "beats_per_bar": 4}],
        "duration": beats[-1] + 2.0,
        **extra,
    }


def _body(plan):
    return [s for s in plan.sections if s.first_beat is not None]


# --- the sections ------------------------------------------------------------


def test_the_default_tolerance_is_one_and_a_half_milliseconds():
    # The join-quality gate (#1423) failed at 3 ms: tolerance plus engine error reached 3.5 ms.
    assert DEFAULT_TOLERANCE_MS == 1.5
    assert plan_quantize(_grid(_steady())).tolerance_ms == 1.5


def test_a_steady_grid_is_one_stretch_section_with_an_untouched_head_and_tail():
    plan = plan_quantize(_grid(_steady()))
    body = _body(plan)
    assert len(body) == 1
    assert body[0].ratio == pytest.approx(1.0)
    assert plan.sections[0].src_start == 0.0 and plan.sections[0].ratio == 1.0
    assert plan.sections[-1].ratio == 1.0
    assert plan.max_move_ms == pytest.approx(0.0, abs=1e-6)


def test_the_target_tempo_defaults_to_the_fitted_tempo():
    beats = _steady(bpm=97.0)
    assert plan_quantize(_grid(beats)).target_bpm == pytest.approx(97.0, rel=1e-6)
    assert default_target_bpm(beats) == pytest.approx(97.0, rel=1e-6)


def test_a_tempo_ramp_gives_many_sections_and_every_beat_lands_within_tolerance():
    beats = [0.5]
    for k in range(80):  # 100 BPM drifting up to about 112
        beats.append(beats[-1] + 60.0 / (100.0 + 0.15 * k))
    plan = plan_quantize(_grid(beats), target_bpm=106.0, tolerance_ms=1.5)
    assert len(_body(plan)) > 5
    for b, g in zip(plan.beats_src, plan.beats_dst, strict=True):
        assert abs(plan.warp(b) - g) <= 0.0015 + 1e-9
    assert plan.max_residual_ms <= 1.5


def test_a_tighter_tolerance_makes_more_sections():
    rng = np.random.default_rng(7)
    beats = list(0.5 + np.cumsum(np.r_[0.0, 0.5 + rng.normal(0, 0.004, 120)]))
    loose = plan_quantize(_grid(beats), target_bpm=120.0, tolerance_ms=3.0)
    tight = plan_quantize(_grid(beats), target_bpm=120.0, tolerance_ms=0.5)
    assert len(_body(tight)) > len(_body(loose))
    for plan, tol in ((loose, 3.0), (tight, 0.5)):
        for b, g in zip(plan.beats_src, plan.beats_dst, strict=True):
            assert abs(plan.warp(b) - g) * 1000 <= tol + 1e-6


def test_every_section_edge_beat_is_exactly_on_its_grid_line():
    rng = np.random.default_rng(11)
    beats = list(0.3 + np.cumsum(np.r_[0.0, 0.5 + rng.normal(0, 0.006, 100)]))
    plan = plan_quantize(_grid(beats), target_bpm=120.0)
    for s in _body(plan):
        assert s.dst_start == pytest.approx(plan.beats_dst[s.first_beat], abs=1e-12)
        assert s.dst_end == pytest.approx(plan.beats_dst[s.last_beat], abs=1e-12)


def test_the_grid_lines_are_even_from_the_first_beat():
    plan = plan_quantize(_grid(_steady(bpm=105.0, first=1.25)), target_bpm=100.0)
    assert plan.beats_dst[0] == pytest.approx(1.25)
    gaps = np.diff(plan.beats_dst)
    assert gaps == pytest.approx(0.6)


def test_the_intro_before_the_first_beat_does_not_move():
    plan = plan_quantize(_grid(_steady(bpm=105.0, first=1.25)), target_bpm=100.0)
    assert plan.warp(0.0) == 0.0
    assert plan.warp(1.0) == 1.0
    assert plan.warp(1.25) == pytest.approx(1.25)


def test_the_length_of_the_copy_is_the_sum_of_its_sections():
    plan = plan_quantize(_grid(_steady(bpm=120.0)), target_bpm=110.0)
    assert plan.dst_duration == pytest.approx(plan.sections[-1].dst_end)
    total = sum(s.dst_end - s.dst_start for s in plan.sections)
    assert plan.dst_duration == pytest.approx(total)
    assert plan.sections[0].dst_start == 0.0
    for a, b in zip(plan.sections, plan.sections[1:], strict=False):
        assert a.dst_end == pytest.approx(b.dst_start) and a.src_end == pytest.approx(b.src_start)


# --- refusals ----------------------------------------------------------------


def test_a_ratio_of_point_eight_is_refused_with_the_bar_number():
    beats = _steady(n=40, bpm=120.0)
    # A long gap in bar 4 (beats 12 to 15 are bar 4): the gap needs 0.5 / 0.625 = 0.8.
    beats = beats[:13] + [b + 0.125 for b in beats[13:]]
    with pytest.raises(QuantizeRefused) as err:
        plan_quantize(_grid(beats), target_bpm=120.0)
    assert err.value.code == "ratio"
    region = err.value.details["regions"][0]
    assert region["bar"] == 4
    assert region["first_beat"] == 13
    assert region["min_ratio"] == pytest.approx(0.8)
    assert "bar 4" in str(err.value)


def test_a_target_far_from_the_song_is_refused_never_clamped():
    with pytest.raises(QuantizeRefused) as err:
        plan_quantize(_grid(_steady(bpm=100.0)), target_bpm=200.0)
    assert err.value.code == "ratio"
    assert len(err.value.details["regions"]) == 1  # one run, not one entry per beat


def test_the_ratio_limits_are_inclusive_at_both_ends():
    # A 100 BPM song: a ratio of 0.9 is a target of 111.11 BPM, 1.1 is 90.91 BPM.
    low = plan_quantize(_grid(_steady(bpm=100.0)), target_bpm=111.1)
    assert low.min_ratio >= 0.9
    high = plan_quantize(_grid(_steady(bpm=100.0)), target_bpm=90.91)
    assert high.max_ratio <= 1.1
    for bpm in (111.2, 90.8):
        with pytest.raises(QuantizeRefused):
            plan_quantize(_grid(_steady(bpm=100.0)), target_bpm=bpm)


def test_too_few_beats_is_refused():
    with pytest.raises(QuantizeRefused) as err:
        plan_quantize(_grid(_steady(n=MIN_BEATS - 1)))
    assert err.value.code == "too_few_beats"
    plan_quantize(_grid(_steady(n=MIN_BEATS)))


def test_a_grid_the_detector_called_irregular_is_refused_unless_the_user_made_it():
    grid = _grid(_steady(), irregularity=0.5)
    with pytest.raises(QuantizeRefused) as err:
        plan_quantize(grid)
    assert err.value.code == "irregular"
    assert plan_quantize(grid, edited=True).sections


@pytest.mark.parametrize("bpm", [0, -5, 29.9, 300.1, float("nan"), float("inf"), True, "120"])
def test_a_target_tempo_out_of_range_is_refused(bpm):
    with pytest.raises(QuantizeRefused) as err:
        plan_quantize(_grid(_steady()), target_bpm=bpm)
    assert err.value.code == "bad_tempo"


@pytest.mark.parametrize(
    "grid",
    [
        None,
        {},
        {"beats": "x"},
        {"beats": [1, 2, "a"] + [3] * 10},
        {"beats": [1.0, 0.5] + [2.0] * 10},
        {"beats": [0.0, 0.5, 0.5] + [1.0 * k for k in range(3, 12)]},
        {"beats": [float("nan")] * 10},
        {"beats": [-1.0, 0.0] + [float(k) for k in range(1, 10)]},
    ],
)
def test_a_grid_that_is_not_a_grid_is_refused(grid):
    with pytest.raises(QuantizeRefused):
        plan_quantize(grid, duration=100.0)


def test_a_missing_song_length_is_refused():
    grid = {"beats": _steady()}
    with pytest.raises(QuantizeRefused) as err:
        plan_quantize(grid)
    assert err.value.code == "bad_duration"
    assert plan_quantize(grid, duration=60.0).src_duration == 60.0


def test_a_song_length_shorter_than_the_last_beat_does_not_cut_the_grid():
    beats = _steady()
    plan = plan_quantize({"beats": beats}, duration=1.0)
    assert plan.src_duration == pytest.approx(beats[-1])


# --- warp --------------------------------------------------------------------


@pytest.mark.parametrize("seed", range(8))
def test_warp_is_increasing_and_unwarp_is_its_exact_inverse(seed):
    rng = np.random.default_rng(seed)
    bpm = rng.uniform(70, 160)
    beats = list(rng.uniform(0, 2) + np.cumsum(np.r_[0.0, 60 / bpm + rng.normal(0, 0.008, 150)]))
    plan = plan_quantize(_grid(beats), target_bpm=bpm * rng.uniform(0.97, 1.03))
    ts = np.sort(rng.uniform(-1.0, plan.src_duration + 3.0, 400))
    warped = np.array([plan.warp(float(t)) for t in ts])
    assert (np.diff(warped) > 0).all()
    back = np.array([plan.unwarp(float(w)) for w in warped])
    assert back == pytest.approx(ts, abs=1e-9)
    for s in plan.sections:
        assert plan.warp(s.src_start) == pytest.approx(s.dst_start, abs=1e-9)
        assert plan.unwarp(s.dst_end) == pytest.approx(s.src_end, abs=1e-9)


def test_warp_outside_the_song_keeps_the_offset_at_ratio_one():
    plan = plan_quantize(_grid(_steady(bpm=120.0)), target_bpm=110.0)
    end = plan.sections[-1]
    assert plan.warp(end.src_end + 5.0) == pytest.approx(end.dst_end + 5.0)
    assert plan.warp(-2.0) == pytest.approx(-2.0)
    assert plan.unwarp(end.dst_end + 5.0) == pytest.approx(end.src_end + 5.0)


# --- the user's grid wins ----------------------------------------------------


def test_a_grid_the_user_edited_is_the_grid_that_is_planned(tmp_path):
    detected = {
        "version": 1,
        "beats": _steady(bpm=100.0),
        "bars": [{"beat": 0, "beats_per_bar": 4}],
        "duration": 60.0,
        "irregularity": 0.9,  # the detector's own verdict, replaced by the edit
        "onsets": [],
    }
    (tmp_path / "beats.json").write_text(json.dumps(detected), encoding="utf-8")
    user = _steady(bpm=90.0, first=2.0)
    (tmp_path / "beats.user.json").write_text(
        json.dumps({"version": 1, "beats": user, "bars": [{"beat": 0, "beats_per_bar": 3}]}),
        encoding="utf-8",
    )
    grid, edited = read_grid(tmp_path)
    assert edited is True
    plan = plan_quantize(grid, edited=edited)
    assert plan.beats_src == tuple(user)
    assert plan.target_bpm == pytest.approx(90.0, rel=1e-4)
    # The same folder without the edit is the detected grid, refused as irregular.
    (tmp_path / "beats.user.json").unlink()
    grid, edited = read_grid(tmp_path)
    with pytest.raises(QuantizeRefused) as err:
        plan_quantize(grid, edited=edited)
    assert err.value.code == "irregular"


# --- bar numbers -------------------------------------------------------------


def test_bar_numbers_count_from_the_first_bar_mark():
    bars = [{"beat": 2, "beats_per_bar": 4}]
    assert bar_number(0, bars) == 1  # a pickup counts as bar 1
    assert bar_number(2, bars) == 1
    assert bar_number(5, bars) == 1
    assert bar_number(6, bars) == 2
    assert bar_number(22, bars) == 6


def test_bar_numbers_follow_a_change_of_meter():
    bars = [{"beat": 0, "beats_per_bar": 4}, {"beat": 8, "beats_per_bar": 3}]
    assert bar_number(7, bars) == 2
    assert bar_number(8, bars) == 3
    assert bar_number(11, bars) == 4


@pytest.mark.parametrize(
    "bars", [None, [], "x", [1, 2], [{"beat": "a"}], [{"beat": True, "beats_per_bar": 4}]]
)
def test_unreadable_bar_marks_mean_four_beats_a_bar(bars):
    assert bar_number(8, bars) == 3
