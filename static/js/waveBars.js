// The maths behind the overview waveform bars (player.js draws them).
//
// Pure: no DOM, no state, so node can test it (tests/js/wave-bars.test.mjs).
//
// Two things live here because they are the cost of a zoom step:
//
// 1. Peak trees. A lane's peaks are kept as a segment tree of min and max, so
//    the extent of any bar is found in O(log n) however many points back the
//    lane. With the detail setting raised a lane carries up to
//    MAX_DETAIL_POINTS points, and scanning them all for each bar on every
//    zoom step would make detail and zoom fight each other.
// 2. The bar window. Zoom widens the lanes, and a bar is one SVG rect.
//    Drawing every bar of the track meant 1,500 rects per lane at 10x, 9,300
//    on a six lane song, all laid out again on every wheel frame. Only the
//    bars on screen (plus a margin) are drawn, so the rect count follows the
//    width of the window and not the zoom.

/** A bar's slot is this many CSS px at the Standard detail (the look before the setting existed). */
export const STANDARD_SLOT_PX = 5;
/** Bar width as a fraction of its slot at Standard: 3px bar, 2px gap. */
export const STANDARD_BAR_FRAC = 0.6;

/**
 * The detail levels of the Settings slider, finest last.
 *   slotPx: how wide one bar's slot is. Narrower slots draw more bars across the
 *     same lane, so a transient is not averaged with its neighbours.
 *   frac: the bar's share of the slot. Thinner slots keep the gap proportionally
 *     smaller so a bar stays a visible line.
 *   pointsPerSec: how many min/max points a second of audio is scanned to when
 *     the song is decoded in the browser. 0 keeps the peaks the server stored
 *     (peaks.json), which is exactly what the app drew before this setting.
 *     Each step has to out-resolve its own slot at the deepest zoom, or the
 *     extra bars would only repeat their neighbours.
 */
export const DETAIL_LEVELS = Object.freeze([
  Object.freeze({ slotPx: STANDARD_SLOT_PX, frac: STANDARD_BAR_FRAC, pointsPerSec: 0 }),
  Object.freeze({ slotPx: 4, frac: 0.65, pointsPerSec: 100 }),
  Object.freeze({ slotPx: 3, frac: 0.7, pointsPerSec: 200 }),
  Object.freeze({ slotPx: 2, frac: 0.75, pointsPerSec: 400 }),
]);
export const DEFAULT_DETAIL = 0;
export const MAX_DETAIL = DETAIL_LEVELS.length - 1;

/**
 * Most points one lane's tree holds. A tree costs 16 bytes a point (min and
 * max, each in two Float32 halves of a tree), so 300,000 is 4.8 MB a lane and
 * about 40 MB for the eight lanes of a full song. A song longer than this
 * allows at its level is scanned more coarsely, never refused.
 */
export const MAX_DETAIL_POINTS = 300000;

/** The level as a whole number inside the range; anything else is the default. */
export function clampDetail(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_DETAIL;
  return Math.min(MAX_DETAIL, Math.max(0, n));
}

/** Points to scan a decoded song of `durationSec` to, at `level` (0 when the stored peaks are used). */
export function detailPointCount(durationSec, level) {
  const pps = DETAIL_LEVELS[clampDetail(level)].pointsPerSec;
  if (!pps || !(durationSec > 0)) return 0;
  return Math.min(MAX_DETAIL_POINTS, Math.max(1, Math.ceil(durationSec * pps)));
}

/**
 * A segment tree over n [min, max] points. Leaves are at n..2n-1, so the
 * leaves double as the peaks themselves; `laneMax` is the loudest absolute
 * value, which the shared normalisation needs.
 */
export function makePeakTree(n) {
  return { n, min: new Float32Array(2 * n), max: new Float32Array(2 * n), laneMax: 0 };
}

/** Fill the inner nodes once the leaves are written. */
export function finishPeakTree(tree) {
  const { n, min, max } = tree;
  let laneMax = 0;
  for (let i = n; i < 2 * n; i++) {
    if (max[i] > laneMax) laneMax = max[i];
    if (-min[i] > laneMax) laneMax = -min[i];
  }
  for (let i = n - 1; i >= 1; i--) {
    const a = 2 * i;
    min[i] = min[a] < min[a + 1] ? min[a] : min[a + 1];
    max[i] = max[a] > max[a + 1] ? max[a] : max[a + 1];
  }
  tree.laneMax = laneMax;
  return tree;
}

/** A tree from peaks.json's shape: an array of [min, max] pairs. Null for none. */
export function peakTreeFromPairs(pairs) {
  const n = pairs?.length || 0;
  if (!n) return null;
  const tree = makePeakTree(n);
  for (let i = 0; i < n; i++) {
    tree.min[n + i] = pairs[i][0];
    tree.max[n + i] = pairs[i][1];
  }
  return finishPeakTree(tree);
}

/**
 * A tree from decoded samples (channel 0, as the server's scan reads it):
 * `points` equal bins, each with its lowest and highest sample. The same
 * binning the pairs path always used, so the two are the same picture at the
 * same point count.
 */
export function peakTreeFromSamples(samples, points) {
  const len = samples.length;
  const n = Math.max(1, Math.min(points, len || 1));
  const tree = makePeakTree(n);
  const binSize = Math.max(1, Math.floor(len / n));
  const { min, max } = tree;
  for (let i = 0; i < n; i++) {
    const start = i * binSize;
    const end = i === n - 1 ? len : Math.min(len, start + binSize);
    let mn = 0;
    let mx = 0;
    for (let j = start; j < end; j++) {
      const v = samples[j];
      if (v > mx) mx = v;
      else if (v < mn) mn = v;
    }
    min[n + i] = mn;
    max[n + i] = mx;
  }
  return finishPeakTree(tree);
}

/**
 * The lowest and highest point in [l, r) of `tree`, never above 0 or below 0
 * respectively (a bar always includes the centre line, as the plain scan did).
 * Written into `out` as [min, max].
 */
export function peakRange(tree, l, r, out) {
  const { n, min, max } = tree;
  let mn = 0;
  let mx = 0;
  let lo = Math.max(0, l) + n;
  let hi = Math.min(n, r) + n;
  while (lo < hi) {
    if (lo & 1) {
      if (min[lo] < mn) mn = min[lo];
      if (max[lo] > mx) mx = max[lo];
      lo++;
    }
    if (hi & 1) {
      hi--;
      if (min[hi] < mn) mn = min[hi];
      if (max[hi] > mx) mx = max[hi];
    }
    lo >>= 1;
    hi >>= 1;
  }
  out[0] = mn;
  out[1] = mx;
  return out;
}

/**
 * The bars to draw: the ones on screen plus a quarter of a viewport each side, so a
 * short scroll does not have to draw again. Everything when the whole lane is
 * not much wider than that.
 *
 * @param {{bars:number, contentPx:number, viewPx:number, scrollPx:number}} v
 * @returns {{lo:number, hi:number}} bars [lo, hi)
 */
export function barWindow({ bars, contentPx, viewPx, scrollPx }) {
  if (!(bars > 0)) return { lo: 0, hi: 0 };
  if (!(contentPx > 0) || !(viewPx > 0)) return { lo: 0, hi: bars };
  const slot = contentPx / bars;
  const margin = viewPx / 4;
  const lo = Math.max(0, Math.floor((scrollPx - margin) / slot));
  const hi = Math.min(bars, Math.ceil((scrollPx + viewPx + margin) / slot));
  return { lo: Math.min(lo, bars), hi: Math.max(hi, Math.min(lo, bars)) };
}

/**
 * Whether what was drawn still covers what is on screen. A scroll only draws
 * again when the visible bars reach the edge of the drawn ones, so most scroll
 * events cost nothing.
 */
export function windowCovers(drawn, { bars, contentPx, viewPx, scrollPx }) {
  if (!drawn || drawn.bars !== bars) return false;
  if (drawn.lo === 0 && drawn.hi === bars) return true;
  const slot = contentPx / bars;
  const first = Math.floor(scrollPx / slot);
  const last = Math.ceil((scrollPx + viewPx) / slot);
  return (drawn.lo === 0 || first >= drawn.lo) && (drawn.hi === bars || last <= drawn.hi);
}

/**
 * The <rect>s of bars [lo, hi) in a viewBox `bars` units wide (one unit a slot),
 * 48 units tall, mirrored about y = 24.
 *
 * @param {object} tree  from makePeakTree / peakTreeFromPairs
 * @param {number} norm  the shared normalisation (1 / loudest peak of any lane)
 * @param {number} bars  bars across the whole lane
 * @param {number} lo    first bar drawn
 * @param {number} hi    one past the last
 * @param {number} frac  bar width as a share of its slot
 */
export function barRects(tree, norm, bars, lo, hi, frac = STANDARD_BAR_FRAC) {
  const n = tree?.n || 0;
  if (!n || !(bars > 0) || hi <= lo) return "";
  const off = (1 - frac) / 2;
  const out = new Array(hi - lo);
  const ext = [0, 0];
  for (let i = lo; i < hi; i++) {
    const start = Math.floor((i * n) / bars);
    const end = Math.max(start + 1, Math.floor(((i + 1) * n) / bars));
    peakRange(tree, start, end, ext);
    const amp = Math.min(1, Math.max(-ext[0], ext[1]) * norm);
    // Min height keeps silent regions as a faint baseline dotted line (as the
    // WaveSurfer bars did) instead of vanishing entirely.
    const h = Math.max(0.7, amp * 44);
    out[i - lo] =
      `<rect x="${(i + off).toFixed(3)}" y="${(24 - h / 2).toFixed(2)}" `
      + `width="${frac}" height="${h.toFixed(2)}" rx="0.3"></rect>`;
  }
  return out.join("");
}
