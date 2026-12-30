// The maths behind the overview waveform bars (static/js/waveBars.js): the peak
// tree against a plain scan, the Standard bars against the algorithm they
// replaced, the bar window, and the detail levels.
//
// Run:  node tests/js/wave-bars.test.mjs

import {
  DETAIL_LEVELS, DEFAULT_DETAIL, MAX_DETAIL, MAX_DETAIL_POINTS, STANDARD_SLOT_PX, STANDARD_BAR_FRAC,
  clampDetail, detailPointCount, peakTreeFromPairs, peakTreeFromSamples, peakRange,
  barWindow, windowCovers, barRects,
} from "../../static/js/waveBars.js";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};

// A small deterministic generator, so a failure repeats.
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const f32 = (v) => Math.fround(v);

// The scan the tree replaced (player.js barsWaveformSvg, before the window).
function oldBars(peaks, norm, barCount) {
  const n = peaks.length;
  const off = (1 - 0.6) / 2;
  const rects = [];
  for (let i = 0; i < barCount; i++) {
    const start = Math.floor((i * n) / barCount);
    const end = Math.max(start + 1, Math.floor(((i + 1) * n) / barCount));
    let mn = 0;
    let mx = 0;
    for (let j = start; j < end && j < n; j++) {
      if (peaks[j][0] < mn) mn = peaks[j][0];
      if (peaks[j][1] > mx) mx = peaks[j][1];
    }
    const amp = Math.min(1, Math.max(-mn, mx) * norm);
    const h = Math.max(0.7, amp * 44);
    rects.push(
      `<rect x="${(i + off).toFixed(3)}" y="${(24 - h / 2).toFixed(2)}" `
      + `width="0.6" height="${h.toFixed(2)}" rx="0.3"></rect>`,
    );
  }
  return rects.join("");
}

function randomPairs(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = f32(rnd() * 0.9);
    const b = f32(rnd() * 0.9);
    out.push([-a, b]);
  }
  return out;
}

// The tree answers any range like a plain scan.
{
  let ok = true;
  let detail = "";
  for (const n of [1, 2, 3, 7, 64, 1000, 3001]) {
    const pairs = randomPairs(n);
    const tree = peakTreeFromPairs(pairs);
    const out = [0, 0];
    for (let k = 0; k < 200 && ok; k++) {
      const l = Math.floor(rnd() * n);
      const r = l + 1 + Math.floor(rnd() * (n - l));
      let mn = 0;
      let mx = 0;
      for (let j = l; j < r; j++) { mn = Math.min(mn, pairs[j][0]); mx = Math.max(mx, pairs[j][1]); }
      peakRange(tree, l, r, out);
      if (out[0] !== mn || out[1] !== mx) { ok = false; detail = `n=${n} [${l},${r})`; }
    }
  }
  check("the peak tree matches a plain scan for any range, any size", ok, detail);
}
{
  const tree = peakTreeFromPairs([[-0.2, 0.5], [-0.9, 0.1]]);
  check("laneMax is the loudest absolute value", tree.laneMax === f32(0.9));
  check("no points, no tree", peakTreeFromPairs([]) === null && peakTreeFromPairs(null) === null);
  const out = [9, 9];
  peakRange(tree, 5, 9, out);
  check("a range past the end is empty, which is a flat bar", out[0] === 0 && out[1] === 0);
}

// Standard bars are the bars the app drew before the window existed.
{
  let same = true;
  for (const [n, bars] of [[3000, 280], [3000, 1552], [1500, 220], [400, 40], [50, 300]]) {
    const pairs = randomPairs(n).map(([a, b]) => [f32(a), f32(b)]);
    const tree = peakTreeFromPairs(pairs);
    const norm = 1 / tree.laneMax;
    if (barRects(tree, norm, bars, 0, bars, STANDARD_BAR_FRAC) !== oldBars(pairs, norm, bars)) same = false;
  }
  check("Standard bars are identical to the scan they replaced", same);
}
{
  const pairs = randomPairs(3000).map(([a, b]) => [f32(a), f32(b)]);
  const tree = peakTreeFromPairs(pairs);
  const all = barRects(tree, 1, 500, 0, 500);
  const part = barRects(tree, 1, 500, 100, 140);
  check("a window is exactly the matching bars of the whole", all.includes(part) && (part.match(/<rect/g) || []).length === 40);
  check("an empty window is empty", barRects(tree, 1, 500, 10, 10) === "" && barRects(null, 1, 500, 0, 5) === "");
  check("a frac sets the bar width and its centring", barRects(tree, 1, 10, 0, 1, 0.75).includes('width="0.75"') && barRects(tree, 1, 10, 0, 1, 0.75).includes('x="0.125"'));
}

// From samples: the bins are the same as the plain binning.
{
  const samples = new Float32Array(1000).map(() => f32(rnd() * 2 - 1));
  const tree = peakTreeFromSamples(samples, 100);
  let ok = tree.n === 100;
  for (let i = 0; i < 100 && ok; i++) {
    let mn = 0;
    let mx = 0;
    for (let j = i * 10; j < (i === 99 ? 1000 : i * 10 + 10); j++) { mn = Math.min(mn, samples[j]); mx = Math.max(mx, samples[j]); }
    if (tree.min[100 + i] !== mn || tree.max[100 + i] !== mx) ok = false;
  }
  check("samples are binned into equal min/max points", ok);
  check("more points than samples is one a sample", peakTreeFromSamples(new Float32Array(5), 50).n === 5);
  check("the last bin takes the remainder", peakTreeFromSamples(Float32Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.7]), 2).max[3] === f32(0.7));
}

// The window.
{
  const v = { bars: 1000, contentPx: 5000, viewPx: 800, scrollPx: 2000 };
  const w = barWindow(v);
  check("the window holds the screen plus a quarter view each side", w.lo === Math.floor((2000 - 200) / 5) && w.hi === Math.ceil((2000 + 800 + 200) / 5));
  check("the window is bounded by the lane", barWindow({ ...v, scrollPx: 0 }).lo === 0 && barWindow({ ...v, scrollPx: 4200 }).hi === 1000);
  check("a lane not much wider than the screen is drawn whole", (() => { const x = barWindow({ bars: 200, contentPx: 1000, viewPx: 800, scrollPx: 100 }); return x.lo === 0 && x.hi === 200; })());
  check("no layout yet draws everything", (() => { const x = barWindow({ bars: 200, contentPx: 0, viewPx: 0, scrollPx: 0 }); return x.lo === 0 && x.hi === 200; })());
  check("no bars is an empty window", barWindow({ bars: 0, contentPx: 10, viewPx: 10, scrollPx: 0 }).hi === 0);
  const drawn = { bars: 1000, lo: w.lo, hi: w.hi };
  check("the screen inside the drawn window needs nothing", windowCovers(drawn, v));
  check("a small scroll stays covered", windowCovers(drawn, { ...v, scrollPx: 2150 }));
  check("a scroll past the margin draws again", !windowCovers(drawn, { ...v, scrollPx: 2300 }) && !windowCovers(drawn, { ...v, scrollPx: 1700 }));
  check("a new bar count draws again", !windowCovers(drawn, { ...v, bars: 1200 }));
  check("nothing drawn yet draws", !windowCovers(null, v));
  check("a whole-lane window covers any scroll", windowCovers({ bars: 200, lo: 0, hi: 200 }, { bars: 200, contentPx: 1000, viewPx: 800, scrollPx: 200 }));
  check("a window touching the lane's end covers a scroll to that end", windowCovers({ bars: 1000, lo: 700, hi: 1000 }, { bars: 1000, contentPx: 5000, viewPx: 800, scrollPx: 4200 }));
}

// The levels.
{
  check("Standard is the look before the setting", DEFAULT_DETAIL === 0 && DETAIL_LEVELS[0].slotPx === STANDARD_SLOT_PX && DETAIL_LEVELS[0].frac === STANDARD_BAR_FRAC && DETAIL_LEVELS[0].pointsPerSec === 0);
  check("each step draws narrower slots and scans finer", DETAIL_LEVELS.every((l, i) => i === 0 || (l.slotPx < DETAIL_LEVELS[i - 1].slotPx && l.pointsPerSec > DETAIL_LEVELS[i - 1].pointsPerSec)));
  check("a bar never fills its slot", DETAIL_LEVELS.every((l) => l.frac > 0 && l.frac < 1));
  check("the level is clamped to a whole step", clampDetail(-3) === 0 && clampDetail(99) === MAX_DETAIL && clampDetail("2") === 2 && clampDetail(1.6) === 2);
  check("a bad level is Standard", clampDetail("x") === 0 && clampDetail(null) === 0 && clampDetail(undefined) === 0 && clampDetail(NaN) === 0);
  check("Standard scans nothing: the stored peaks are used", detailPointCount(300, 0) === 0);
  check("a level scans by the second", detailPointCount(300, 3) === 120000 && detailPointCount(240, 1) === 24000);
  check("a long song is capped, not refused", detailPointCount(36000, 3) === MAX_DETAIL_POINTS && detailPointCount(0, 3) === 0);
  // 16 bytes a point, eight lanes, is the memory ceiling the setting documents.
  check("the cap keeps a full song's trees under 40 MB", MAX_DETAIL_POINTS * 16 * 8 <= 40 * 1024 * 1024);
  const tree = peakTreeFromSamples(new Float32Array(1000), 100);
  check("a tree costs 16 bytes a point", tree.min.byteLength + tree.max.byteLength === 100 * 16);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
