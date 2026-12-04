// The beat grid editor's tempo maths (#1095), pure: no DOM, no module state.
// beatgrid.js holds the grid and calls these; tests/js/beatgrid-math.test.mjs
// runs them in node.
//
// A grid is { beats, bars, anchors }: ascending beat times in seconds, bar
// marks [{ beat: index, beats_per_bar }] sorted by index, and the indices of
// beats the user placed by hand. Every function returns new arrays.

export const MIN_BPM = 30;
export const MAX_BPM = 300;
// The most beats the server keeps in an edited grid (_MAX_EDITED_BEATS in
// app/api/jobs.py). A grid past it would be refused on save.
export const MAX_GRID_BEATS = 20000;
// A beat this close to the end of the song counts as at the end. It is the
// microsecond a grid is saved to: a time 1e-15 under the end, left by
// floating point, would otherwise come and go with the direction of a shift.
const EDGE = 1e-6;

/**
 * The tempo a grid keeps: a least-squares line of beat time against beat
 * index. Its slope is the seconds per beat, its intercept the time of beat 0,
 * and the RMS of what is left over says how far the beats stray from it.
 *
 * Not the median interval. On an even grid saved to the microsecond every
 * interval is off by up to a microsecond, and the median picks one of them;
 * the fit uses every beat and lands on the tempo the grid was built at. On an
 * uneven grid it is the steady tempo closest to all of it. Mirrors
 * fitted_bpm in app/core/beat_grid.py.
 *
 * @param {number[]} beats
 * @returns {{bpm:number, period:number, offset:number, rms:number}|null}
 */
export function fitTempo(beats) {
  if (!Array.isArray(beats) || beats.length < 2) return null;
  const n = beats.length;
  const kMean = (n - 1) / 2;
  let tMean = 0;
  for (const t of beats) tMean += t;
  tMean /= n;
  // Centred sums: products of large times and large indices would lose the
  // digits that hold the tempo.
  let sxy = 0;
  for (let k = 0; k < n; k++) sxy += (k - kMean) * (beats[k] - tMean);
  const sxx = (n * (n * n - 1)) / 12;
  const period = sxy / sxx;
  if (!Number.isFinite(period) || period <= 0) return null;
  const offset = tMean - period * kMean;
  let ss = 0;
  for (let k = 0; k < n; k++) {
    const r = beats[k] - (offset + period * k);
    ss += r * r;
  }
  return { bpm: 60 / period, period, offset, rms: Math.sqrt(ss / n) };
}

/** A typed tempo as a number of BPM, or null when it is not one in range. */
export function parseBpm(value) {
  const text = String(value ?? "").trim().replace(",", ".");
  if (!/^\d+(\.\d+)?$|^\.\d+$/.test(text)) return null;
  const bpm = Number(text);
  return Number.isFinite(bpm) && bpm >= MIN_BPM && bpm <= MAX_BPM ? bpm : null;
}

/** A tempo as the BPM box shows it: up to two decimals, no trailing zeros. */
export function formatBpm(bpm) {
  return String(Math.round(bpm * 100) / 100);
}

/**
 * Beats at `bpm` from `first` to the end of the song: beat k sits at
 * first + k * 60 / bpm while that is before `duration`. Each time comes from
 * its index, never from the beat before, so no rounding error builds up over
 * a long song.
 *
 * @returns {number[]|null}  null past MAX_GRID_BEATS
 */
export function evenBeats(first, bpm, duration) {
  const out = [];
  for (let k = 0; ; k++) {
    const t = first + (k * 60) / bpm;
    if (t >= duration - EDGE) break;
    if (out.length >= MAX_GRID_BEATS) return null;
    out.push(t);
  }
  return out;
}

/**
 * The grid respaced at `bpm`, anchored on its first beat (0 when it has
 * none). Bar marks keep their beat numbers, and those past the new end are
 * dropped; placed beats are forgotten, since every beat has just been
 * placed by the tempo.
 *
 * @returns {{beats:number[], bars:object[], anchors:number[]}|{error:string}}
 *   error "invalid" (tempo out of range), "tooFew" (under two beats fit
 *   before the end) or "tooMany" (past MAX_GRID_BEATS)
 */
export function respaceAtTempo({ beats, bars }, bpm, duration) {
  if (!Number.isFinite(bpm) || bpm < MIN_BPM || bpm > MAX_BPM) return { error: "invalid" };
  const first = beats.length ? beats[0] : 0;
  const next = evenBeats(first, bpm, duration);
  if (next === null) return { error: "tooMany" };
  if (next.length < 2) return { error: "tooFew" };
  return {
    beats: next,
    bars: bars.filter((b) => b.beat < next.length).map((b) => ({ ...b })),
    anchors: [],
  };
}

/** `i` brought into [0, n) by whole steps of n: the first beat of a bar. */
const _earliest = (i, n) => ((i % n) + n) % n;

/**
 * Bar marks after every beat index moved by `shift`, for a grid now `length`
 * beats long. A downbeat stays on the same beat; where its beat left the
 * front of the grid, the mark moves to the next downbeat of its region, and
 * a mark that reaches the next region's start gives way to it. A first mark
 * that sat on its region's earliest downbeat stays on the earliest one, so
 * beats added in front still fall in bars.
 */
function _moveBars(bars, shift, length) {
  const out = [];
  const from = []; // which mark of `bars` each entry of `out` is
  bars.forEach((b, i) => {
    let beat = b.beat + shift;
    if (beat < 0) beat = _earliest(beat, b.beats_per_bar);
    while (out.length && out[out.length - 1].beat >= beat) { out.pop(); from.pop(); }
    out.push({ ...b, beat });
    from.push(i);
  });
  // Only the grid's own first mark, never a later one that took its place:
  // that one would claim the end of the region before it.
  if (out.length && from[0] === 0 && bars[0].beat < bars[0].beats_per_bar) {
    const lead = _earliest(out[0].beat, out[0].beats_per_bar);
    if (out.length === 1 || lead < out[1].beat) out[0].beat = lead;
  }
  return out.filter((b) => b.beat < length);
}

/**
 * The whole grid moved by `delta` seconds, its spacing kept, so its tempo and
 * its bar lines move with it. Beats that leave the song are dropped, and the
 * edge left open is filled at that edge's spacing, so the grid still covers
 * the song and any offset within a beat can be reached. Without the fill, a
 * grid whose first beat sits near 0 and whose last sits near the end could
 * barely move, and a beat in between could never be lined up.
 *
 * Bar marks and placed beats keep their beats (see _moveBars). Each time is
 * worked out from the grid passed in, never from a previous step, so a drag
 * or a run of nudges computed from where it started loses nothing.
 *
 * @param {{beats:number[], bars:object[], anchors:number[]}} grid
 * @param {number} delta     seconds, later when positive
 * @param {number} duration  the song's length in seconds
 * @returns {{beats:number[], bars:object[], anchors:number[], shift:number}|null}
 *   shift is how far every beat index moved; null when fewer than two beats
 *   would be left, or none of the grid's own
 */
export function shiftGrid({ beats, bars, anchors = [] }, delta, duration) {
  const n = beats.length;
  if (n < 2 || !Number.isFinite(delta)) return null;
  if (delta === 0) {
    return { beats: beats.slice(), bars: bars.map((b) => ({ ...b })), anchors: anchors.slice(), shift: 0 };
  }
  const headGap = beats[1] - beats[0];
  const tailGap = beats[n - 1] - beats[n - 2];

  let lo = 0;
  while (lo < n && beats[lo] + delta < -EDGE) lo++;
  let hi = n;
  while (hi > lo && beats[hi - 1] + delta >= duration - EDGE) hi--;
  // None of the grid's own beats left in the song: no beat to hold the bar
  // lines to. A drag or a nudge never gets near this.
  if (hi === lo) return null;

  const head = [];
  if (lo === 0 && headGap > 0) {
    const start = beats[0] + delta;
    for (let j = 1; start - j * headGap >= -EDGE; j++) head.push(Math.max(0, start - j * headGap));
    head.reverse();
  }
  const tail = [];
  if (hi === n && tailGap > 0) {
    const end = beats[n - 1] + delta;
    for (let j = 1; end + j * tailGap < duration - EDGE; j++) tail.push(end + j * tailGap);
  }
  const moved = [...head];
  for (let i = lo; i < hi; i++) moved.push(Math.max(0, beats[i] + delta));
  moved.push(...tail);
  if (moved.length < 2 || moved.length > MAX_GRID_BEATS) return null;

  const shift = head.length - lo;
  return {
    beats: moved,
    bars: _moveBars(bars, shift, moved.length),
    anchors: anchors.map((a) => a + shift).filter((a) => a >= 0 && a < moved.length),
    shift,
  };
}
