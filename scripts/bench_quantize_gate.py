"""The join-quality gate for Quantize to grid (#1423, phase 1).

Renders real stems through a tempo map (app/core/tempo_map.py) and the section
splice (app/core/time_stretch.render_sections), then measures, on the output:

  (a) timing: the drum onset nearest every grid beat, against where the
      original's onset says it should land. Gate: every beat within 3 ms.
  (b) joins: the biggest sample-to-sample step inside each crossfade, against
      the biggest step in the original file. Gate: not larger. Also reported,
      not gated: the same step against the original's biggest step around that
      spot, and the level change across each join in dB.
  (c) speed: seconds to render 8 stems one after another. Gate: under 180 s.

    uv run python scripts/bench_quantize_gate.py JOB_STEMS_DIR [--bpm 100]
        [--out data/quantize-gate] [--timing-stems 8] [--shape linear]

JOB_STEMS_DIR is only read (a song's stems folder from a test library, never
the real one). Output WAVs and report.json go under --out, which must be
inside this repository's git-ignored data/ folder.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO))

from app.core.beat_grid import read_grid  # noqa: E402
from app.core.tempo_map import DEFAULT_TOLERANCE_MS, QuantizeRefused, plan_quantize  # noqa: E402
from app.core.time_stretch import render_sections  # noqa: E402

AUDIO_SUFFIXES = {".mp3", ".wav", ".opus", ".flac", ".ogg"}
ONSET_WINDOW_S = 0.035
ONSET_MIN_RISE_DB = 8.0
AMBIGUOUS_RATIO = 0.7  # a rival peak this much of the top one makes the onset unclear
SOURCE_ONSET_NEAR_BEAT_S = 0.015
GATE_TIMING_MS = 3.0
GATE_SECONDS = 180.0


def load(path: Path) -> tuple[np.ndarray, int]:
    import soundfile as sf

    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    return np.ascontiguousarray(data.T), int(sr)


def onset_track(mono: np.ndarray, sr: int) -> tuple[np.ndarray, float]:
    """A 1 ms-hop log energy rise: (rise in dB per frame, seconds per frame)."""
    hop = max(1, round(sr * 0.001))
    win = hop * 3
    sq = np.concatenate([[0.0], np.cumsum(mono.astype(np.float64) ** 2)])
    starts = np.arange(0, len(mono) - win, hop)
    energy = (sq[starts + win] - sq[starts]) / win
    db = 10.0 * np.log10(energy + 1e-12)
    rise = np.concatenate([[0.0], np.diff(db)])
    return rise, hop / sr


def onset_near(rise: np.ndarray, frame_s: float, centre_s: float) -> tuple[float, float] | None:
    """(time, rise in dB) of the sharpest rise within the window of `centre_s`."""
    lo = max(0, round((centre_s - ONSET_WINDOW_S) / frame_s))
    hi = min(len(rise), round((centre_s + ONSET_WINDOW_S) / frame_s) + 1)
    if hi - lo < 3:
        return None
    seg = rise[lo:hi]
    k = int(np.argmax(seg)) + lo
    rival = np.concatenate([seg[: max(0, k - lo - 5)], seg[k - lo + 6 :]])
    if rival.size and float(rival.max()) >= AMBIGUOUS_RATIO * float(rise[k]):
        return None
    pos = float(k)
    if 0 < k < len(rise) - 1:
        a, b, c = rise[k - 1], rise[k], rise[k + 1]
        denom = a - 2 * b + c
        if denom < 0:
            pos = k + 0.5 * (a - c) / denom  # parabola through the peak
    return (pos * frame_s, float(rise[k]))


def max_step(x: np.ndarray, lo: int, hi: int) -> float:
    lo, hi = max(1, lo), min(x.shape[1], hi)
    if hi - lo < 1:
        return 0.0
    return float(np.max(np.abs(np.diff(x[:, lo - 1 : hi], axis=1))))


def rms_db(x: np.ndarray, lo: int, hi: int) -> float:
    lo, hi = max(0, lo), min(x.shape[1], hi)
    if hi - lo < 1:
        return -120.0
    return 10.0 * np.log10(float(np.mean(x[:, lo:hi].astype(np.float64) ** 2)) + 1e-12)


def timing_report(src_drums, out_drums, sr, plan) -> dict:
    """Per grid beat: where the drum onset lands in the output against the grid
    line (`total`, what the gate judges) and against where the tempo map itself
    puts that onset (`engine`, which leaves out the map's own allowed residual)."""
    s_rise, frame = onset_track(src_drums.mean(axis=0), sr)
    o_rise, _ = onset_track(out_drums.mean(axis=0), sr)
    total, engine, skipped = [], [], 0
    for k, (b, g) in enumerate(zip(plan.beats_src, plan.beats_dst, strict=True)):
        ratio = (
            next(
                s.ratio
                for s in plan.sections
                if s.first_beat is not None and s.first_beat <= k <= s.last_beat
            )
            if k < len(plan.beats_src)
            else 1.0
        )
        so = onset_near(s_rise, frame, b)
        oo = onset_near(o_rise, frame, g)
        if so is None or oo is None or so[1] < ONSET_MIN_RISE_DB or oo[1] < ONSET_MIN_RISE_DB:
            skipped += 1
            continue
        delta = so[0] - b
        if abs(delta) > SOURCE_ONSET_NEAR_BEAT_S:
            skipped += 1
            continue
        total.append((oo[0] - (g + delta * ratio)) * 1000.0)
        engine.append((oo[0] - (plan.warp(so[0]))) * 1000.0)
    e, f = np.abs(np.array(total)), np.abs(np.array(engine))
    return {
        "beats_total": len(plan.beats_src),
        "beats_measured": len(total),
        "beats_skipped_no_clear_onset": skipped,
        "total_vs_grid_ms_median": round(float(np.median(e)), 3),
        "total_vs_grid_ms_p90": round(float(np.percentile(e, 90)), 3),
        "total_vs_grid_ms_p99": round(float(np.percentile(e, 99)), 3),
        "total_vs_grid_ms_max": round(float(e.max()), 3),
        "beats_over_3ms": int((e > GATE_TIMING_MS).sum()),
        "engine_only_ms_median": round(float(np.median(f)), 3),
        "engine_only_ms_p90": round(float(np.percentile(f, 90)), 3),
        "engine_only_ms_max": round(float(f.max()), 3),
    }


def join_report(src, out, joins, sr, plan, fade) -> dict:
    file_max = max_step(src, 1, src.shape[1])
    ratios_file, ratios_local, levels = [], [], []
    for w in joins:
        lo, hi = w - round(0.002 * sr), w + fade + round(0.002 * sr)
        step = max_step(out, lo, hi)
        ratios_file.append(step / file_max)
        t_src = plan.unwarp(w / sr)
        c = round(t_src * sr)
        wide = round(0.030 * sr)
        local = max_step(src, c - wide, c + wide + fade)
        ratios_local.append(step / local if local > 0 else 0.0)
        levels.append(rms_db(out, w, w + fade) - rms_db(src, c, c + fade))
    levels_a = np.abs(np.array(levels))
    return {
        "joins": len(joins),
        "source_file_max_step": round(file_max, 5),
        "join_step_over_file_max_max": round(float(max(ratios_file)), 4),
        "join_step_over_local_source_max": round(float(max(ratios_local)), 4),
        "join_step_over_local_source_p99": round(float(np.percentile(ratios_local, 99)), 4),
        "level_change_db_max_abs": round(float(levels_a.max()), 3),
        "level_change_db_p90_abs": round(float(np.percentile(levels_a, 90)), 3),
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("stems_dir", type=Path)
    ap.add_argument("--bpm", type=float, default=None)
    ap.add_argument("--out", type=Path, default=REPO / "data" / "quantize-gate")
    ap.add_argument("--timing-stems", type=int, default=8)
    ap.add_argument("--shape", default="auto", choices=["linear", "power", "auto"])
    ap.add_argument("--tolerance-ms", type=float, default=DEFAULT_TOLERANCE_MS)
    ap.add_argument("--no-write", action="store_true")
    args = ap.parse_args()

    out_dir = args.out.resolve()
    data_dir = (REPO / "data").resolve()
    if data_dir not in out_dir.parents and out_dir != data_dir:
        print(f"--out must be inside {data_dir}", file=sys.stderr)
        return 2
    stems_dir = args.stems_dir.resolve()
    grid, edited = read_grid(stems_dir)
    try:
        plan = plan_quantize(
            grid, target_bpm=args.bpm, edited=edited, tolerance_ms=args.tolerance_ms
        )
    except QuantizeRefused as exc:
        print(f"REFUSED {exc.code}: {exc} {exc.details}")
        return 3
    print(
        f"plan: {plan.target_bpm:.3f} BPM, {len(plan.sections)} sections, ratio "
        f"{plan.min_ratio:.4f}..{plan.max_ratio:.4f}, max move {plan.max_move_ms:.1f} ms, "
        f"residual {plan.max_residual_ms:.2f} ms"
    )
    files = sorted(p for p in stems_dir.iterdir() if p.suffix.lower() in AUDIO_SUFFIXES)
    report: dict = {
        "stems_dir_name": stems_dir.parent.name,
        "target_bpm": round(plan.target_bpm, 3),
        "sections": len(plan.sections),
        "min_ratio": round(plan.min_ratio, 4),
        "max_ratio": round(plan.max_ratio, 4),
        "max_move_ms": round(plan.max_move_ms, 2),
        "plan_max_residual_ms": round(plan.max_residual_ms, 3),
        "shape": args.shape,
        "tolerance_ms": args.tolerance_ms,
    }
    out_dir.mkdir(parents=True, exist_ok=True)

    # (c) speed: render stems one after another, as the app will.
    timed = files[: args.timing_stems]
    t0 = time.perf_counter()
    rendered: dict[str, tuple[np.ndarray, np.ndarray, list[int], int]] = {}
    for p in timed:
        x, sr = load(p)
        t1 = time.perf_counter()
        y, joins = render_sections(x, sr, plan.sections, shape=args.shape)
        print(f"  {p.stem}: {len(x[0]) / sr:.0f} s of audio in {time.perf_counter() - t1:.1f} s")
        rendered[p.stem] = (x, y, joins, sr)
    total = time.perf_counter() - t0
    report["stems_rendered"] = [p.stem for p in timed]
    report["seconds_for_stems_including_decode"] = round(total, 1)
    report["gate_c_speed_pass"] = len(timed) >= 8 and total < GATE_SECONDS

    # equal length, sample-exact
    lengths = {y.shape[1] for _, y, _, _ in rendered.values()}
    report["output_lengths"] = sorted(lengths)
    report["expected_length"] = round(plan.dst_duration * next(iter(rendered.values()))[3])

    # (a) timing on the drums
    if "drums" in rendered:
        x, y, _, sr = rendered["drums"]
        report["timing_drums"] = timing_report(x, y, sr, plan)
    # (b) joins on every rendered stem
    fade_samples = {}
    report["joins_by_stem"] = {}
    for name, (x, y, joins, sr) in rendered.items():
        fade = max(2, round(0.020 * sr))
        fade_samples[name] = fade
        report["joins_by_stem"][name] = join_report(x, y, joins, sr, plan, fade)
    worst_file = max(r["join_step_over_file_max_max"] for r in report["joins_by_stem"].values())
    report["gate_a_timing_pass"] = (
        "timing_drums" in report
        and report["timing_drums"]["total_vs_grid_ms_max"] <= GATE_TIMING_MS
    )
    report["gate_b_joins_pass"] = worst_file <= 1.0
    if not args.no_write:
        import soundfile as sf

        for name in ("drums",):
            if name in rendered:
                sf.write(
                    str(out_dir / f"{name}_quantized.wav"), rendered[name][1].T, rendered[name][3]
                )
    (out_dir / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
