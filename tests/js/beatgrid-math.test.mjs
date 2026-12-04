// The grid editor's tempo maths (static/js/beatgridMath.js, #1095): the tempo
// a grid keeps, an even grid at a typed tempo, and a whole-grid shift.
//
// Run:  node tests/js/beatgrid-math.test.mjs

import {
  MAX_GRID_BEATS, evenBeats, fitTempo, formatBpm, parseBpm, respaceAtTempo, shiftGrid,
} from "../../static/js/beatgridMath.js";

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ""}`); }
}

/** An even grid as the editor saves it: from the index, to the microsecond. */
const saved = (first, bpm, n) => Array.from({ length: n }, (_, k) => +(first + (k * 60) / bpm).toFixed(6));

// A seeded generator, so a jitter failure can be reproduced.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

// ── fitTempo ──
{
  const fit = fitTempo(saved(0.237, 123.5, 600));
  check("an exact grid fits its own tempo", Math.abs(fit.bpm - 123.5) < 1e-6, `got ${fit?.bpm}`);
  check("and its first beat", Math.abs(fit.offset - 0.237) < 1e-6, `got ${fit?.offset}`);
  check("with nothing left over but the microsecond rounding", fit.rms < 1e-6, `rms ${fit?.rms}`);
}
{
  // The median interval of a grid saved to the microsecond can be a whole
  // microsecond off, which at 123.5 BPM is visible in two decimals of BPM on
  // a long song. The fit is not.
  const beats = saved(12.345678, 97.13, 900);
  check("a long saved grid shows its tempo to two decimals", formatBpm(fitTempo(beats).bpm) === "97.13");
}
{
  const next = rng(1095);
  const truth = saved(1.5, 128, 400);
  // Hand-played timing: every beat up to 15 ms early or late.
  const jittered = truth.map((t) => t + (next() - 0.5) * 0.03);
  const fit = fitTempo(jittered);
  check("jittered beats fit the tempo under them", Math.abs(fit.bpm - 128) < 0.01, `got ${fit.bpm}`);
  check("and report the jitter as left over", fit.rms > 0.005 && fit.rms < 0.01, `rms ${fit.rms}`);
}
{
  // An outlier moves the median interval's neighbours, not the whole fit.
  const beats = saved(0, 120, 200);
  beats[100] += 0.2;
  check("one misplaced beat barely moves the fitted tempo", Math.abs(fitTempo(beats).bpm - 120) < 0.01);
}
check("no tempo from one beat", fitTempo([1]) === null);
check("no tempo from nothing", fitTempo([]) === null && fitTempo(null) === null);
check("no tempo from beats that run backwards", fitTempo([2, 1, 0]) === null);

// ── parseBpm, formatBpm ──
check("a whole tempo parses", parseBpm("120") === 120);
check("a decimal tempo parses", parseBpm("123.45") === 123.45);
check("a decimal comma parses", parseBpm("123,5") === 123.5);
check("the range ends are allowed", parseBpm("30") === 30 && parseBpm("300") === 300);
check("below the range is refused", parseBpm("29.99") === null);
check("above the range is refused", parseBpm("300.01") === null);
check("text is refused", parseBpm("fast") === null && parseBpm("") === null && parseBpm("1e2") === null);
check("formatBpm keeps two decimals at most", formatBpm(123.456) === "123.46");
check("formatBpm drops trailing zeros", formatBpm(120) === "120" && formatBpm(123.5) === "123.5");

// ── evenBeats, respaceAtTempo ──
{
  const duration = 600; // ten minutes
  const bpm = 123.5;
  const first = 0.25;
  const beats = evenBeats(first, bpm, duration);
  const expected = Math.ceil(((duration - first) * bpm) / 60);
  check("ten minutes at 123.5 BPM has every beat that fits", beats.length === expected, `${beats.length} vs ${expected}`);
  check("and none at or past the end", beats[beats.length - 1] < duration);
  let worst = 0;
  for (let k = 0; k < beats.length; k++) worst = Math.max(worst, Math.abs(beats[k] - (first + (k * 60) / bpm)));
  check("no beat drifts from its index's time", worst < 1e-9, `worst ${worst}`);
  // What adding the period beat after beat would have built instead.
  let acc = first;
  for (let k = 1; k < beats.length; k++) acc += 60 / bpm;
  const last = beats[beats.length - 1];
  check("the last beat is where the closed form puts it", Math.abs(last - (first + ((beats.length - 1) * 60) / bpm)) < 1e-12);
  check("summing the period would have drifted further", Math.abs(acc - last) >= Math.abs(last - (first + ((beats.length - 1) * 60) / bpm)));
  check("its tempo reads back exactly", formatBpm(fitTempo(beats).bpm) === "123.5");
}
{
  const grid = {
    beats: saved(0.4, 120, 12),
    bars: [{ beat: 0, beats_per_bar: 4 }, { beat: 8, beats_per_bar: 3 }],
    anchors: [3, 7],
  };
  const out = respaceAtTempo(grid, 60, 6);
  check("respacing keeps the first beat", out.beats[0] === 0.4);
  check("and spaces the rest at the tempo", out.beats.length === 6 && Math.abs(out.beats[5] - 5.4) < 1e-12);
  check("bar marks keep their beat numbers", out.bars.length === 1 && out.bars[0].beat === 0);
  check("marks past the new end are dropped", !out.bars.some((b) => b.beat >= out.beats.length));
  check("placed beats are forgotten", out.anchors.length === 0);
  check("the grid passed in is untouched", grid.beats.length === 12 && grid.bars.length === 2);
  const faster = respaceAtTempo(grid, 240, 6);
  check("a faster tempo keeps every mark that still has its beat", faster.bars.map((b) => b.beat).join() === "0,8");
}
check("a grid with no beats starts at 0", respaceAtTempo({ beats: [], bars: [] }, 120, 2).beats.join() === "0,0.5,1,1.5");
check("too few beats for the song is refused", respaceAtTempo({ beats: [5.8], bars: [] }, 60, 6).error === "tooFew");
check("an out-of-range tempo is refused", respaceAtTempo({ beats: [], bars: [] }, 400, 6).error === "invalid");
check(
  "more beats than a grid can hold is refused",
  respaceAtTempo({ beats: [], bars: [] }, 300, (MAX_GRID_BEATS + 10) / 5).error === "tooMany",
);

// ── shiftGrid ──
const grid6 = () => ({ beats: saved(0, 120, 12), bars: [{ beat: 0, beats_per_bar: 4 }], anchors: [5] });
{
  const out = shiftGrid(grid6(), 0.2, 6);
  check("a small shift moves every beat", out.beats.length === 12 && out.beats.every((t, k) => Math.abs(t - (0.2 + k * 0.5)) < 1e-12));
  check("and its marks stay on their beats", out.bars[0].beat === 0 && out.anchors[0] === 5 && out.shift === 0);
}
{
  // Beat 0 at 0 s and the last beat at 5.5 s of a 6 s song: without the fill
  // this grid could move 0.5 s later and not at all earlier.
  const out = shiftGrid(grid6(), -0.3, 6);
  check("a shift past the start drops the beat that left", out.beats[0] > 0 && Math.abs(out.beats[0] - 0.2) < 1e-12);
  check("and fills the end at the grid's spacing", out.beats.length === 12 && Math.abs(out.beats[11] - 5.7) < 1e-12);
  check("every beat index moved back one", out.shift === -1 && out.anchors[0] === 4);
  check("the downbeat moves to the next bar's first beat", out.bars.length === 1 && out.bars[0].beat === 3);
  check("which is the same moment the bar line was", Math.abs(out.beats[out.bars[0].beat] - (2 - 0.3)) < 1e-12);
}
{
  const out = shiftGrid(grid6(), 0.6, 6);
  check("a shift past the end drops the beat that left", out.beats[out.beats.length - 1] <= 6);
  check("and fills the start at the grid's spacing", Math.abs(out.beats[0] - 0.1) < 1e-12 && out.shift === 1);
  check("a beat added in front is before the downbeat", out.bars[0].beat === 1);
  check("the downbeat is still the beat it was", Math.abs(out.beats[1] - 0.6) < 1e-12);
}
{
  // Out and back in two separate moves comes back to the same grid: the
  // downbeat returns to the first beat rather than staying one bar in.
  const away = shiftGrid(grid6(), -0.3, 6);
  const back = shiftGrid(away, 0.3, 6);
  check("moving back restores every beat", back.beats.length === 12 && back.beats.every((t, k) => Math.abs(t - k * 0.5) < 1e-9));
  check("and the first bar line", back.bars.length === 1 && back.bars[0].beat === 0);
}
{
  const g = { beats: saved(0.1, 120, 20), bars: [{ beat: 0, beats_per_bar: 4 }, { beat: 8, beats_per_bar: 3 }], anchors: [] };
  const out = shiftGrid(g, -4.2, 10.1);
  const lines = out.bars.map((b) => out.beats[b.beat]);
  check("a region that left entirely gives way to the next", out.bars.length === 1 && out.bars[0].beats_per_bar === 3);
  check("whose downbeats are where they were", lines.every((t) => [4.1, 5.6, 7.1, 8.6].some((x) => Math.abs(t - (x - 4.2)) < 1e-9)));
}
{
  // An intro left without bar lines on purpose stays without them.
  const g = { beats: saved(0, 120, 12), bars: [{ beat: 6, beats_per_bar: 4 }], anchors: [] };
  const out = shiftGrid(g, 0.6, 6);
  check("a later first mark is not pulled to the start", out.bars[0].beat === 7);
}
{
  const g = { beats: saved(0, 120, 12), bars: [], anchors: [] };
  check("no shift returns the grid as it was", shiftGrid(g, 0, 6).beats.join() === g.beats.join());
  check("a grid of one beat cannot move", shiftGrid({ beats: [1], bars: [] }, 0.1, 6) === null);
  check("a shift past the whole song is refused", shiftGrid(g, 7, 6) === null && shiftGrid(g, -7, 6) === null);
}
{
  // An uneven grid keeps its own spacing, filled at the spacing of its edge.
  const g = { beats: [0.1, 0.5, 1.0, 1.6, 2.3], bars: [], anchors: [] };
  const out = shiftGrid(g, 0.5, 3.2);
  check("an uneven grid keeps its intervals", Math.abs(out.beats[out.beats.length - 1] - out.beats[out.beats.length - 2] - 0.7) < 1e-12);
  check("and fills its start at its first interval", Math.abs(out.beats[0] - 0.2) < 1e-12);
}
{
  // A run of 1 ms nudges, computed from where it started, ends exactly there.
  const g = grid6();
  let out = g;
  for (let ms = 1; ms <= 250; ms++) out = shiftGrid(g, ms / 1000, 6);
  check("250 nudges of 1 ms land 250 ms later", Math.abs(out.beats[0] - 0.25) < 1e-12);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
