// DJ Mode: a deck's clock and its beat grid, as pure functions.
//
// No DOM, no Web Audio and no imports, so tests/js/dj-deck-clock.test.mjs
// runs it in node. djDeckEngine.js schedules the audio from these, and the
// Decks view reads the beat grid through them.
//
// A deck's clock is a list of anchors. An anchor says: at AudioContext time
// `c` the sources are read at song second `p`, at `rate` seconds of song per
// second, inside `loop` ({start, end}) or with none. Every tempo change, jump,
// loop and start adds one; nothing between two anchors is ever re-timed, so a
// tempo change is a glide and a loop pass is exact. What is heard trails what
// is read by the worklet's latency (tempoStage.deckLatencySeconds).

/** Fold song second `u` into `loop` once it has passed the loop's end. */
export function foldLoop(u, loop) {
  if (!loop || !(loop.end > loop.start) || u < loop.end) return u;
  const len = loop.end - loop.start;
  return loop.start + ((u - loop.end) % len);
}

/** The song second read at context time `c` (c at or after the anchor). */
export function sourceAt(anchor, c) {
  if (!anchor) return 0;
  const u = anchor.p + Math.max(0, c - anchor.c) * anchor.rate;
  return foldLoop(u, anchor.loop);
}

/** The anchor in force at context time `c`: the last one at or before it. */
export function anchorAt(anchors, c) {
  for (let i = anchors.length - 1; i >= 0; i--) if (anchors[i].c <= c) return anchors[i];
  return anchors[0] || null;
}

/**
 * The pieces that play song time from (c, p) until context time `untilC`:
 * each {when, chunk, offset, dur} starts at `when`, plays `dur` song seconds
 * of chunk `chunk` from `offset` into it, and never crosses a chunk edge, the
 * loop's end or the song's end. `has(chunk)` says whether a chunk's audio is
 * there; planning stops at the first that is not.
 *
 * With `endC`, nothing is planned past that context time: the last piece is
 * cut there, and the answer's (c, p) is exactly (endC, the song second read
 * then). A speed change scheduled ahead (djDeckEngine scheduleRates) plans
 * up to its time at the old speed, then on from there at the new one.
 *
 * @returns {{pieces: object[], c: number, p: number, ended: boolean, waitingFor: number|null}}
 */
export function planPieces({ c, p, untilC, endC = Infinity, rate, loop, chunkSec, duration, has = () => true }) {
  const pieces = [];
  const looping = loop && loop.end > loop.start;
  let ended = false;
  let waitingFor = null;
  let guard = 0;
  const stop = Math.min(untilC, endC);
  while (c < stop - 1e-12 && guard++ < 10000) {
    if (looping && p >= loop.end - 1e-9) p = loop.start;
    if (p >= duration - 1e-9) { ended = true; break; }
    const chunk = Math.floor(p / chunkSec + 1e-9);
    if (!has(chunk)) { waitingFor = chunk; break; }
    let end = Math.min((chunk + 1) * chunkSec, duration);
    if (looping && p < loop.end) end = Math.min(end, loop.end);
    let dur = end - p;
    if (dur <= 1e-9) { p = end; continue; }
    // Cut at endC: the piece ends on the step, the next plays at its speed.
    if (c + dur / rate > endC) {
      dur = (endC - c) * rate;
      pieces.push({ when: c, chunk, offset: p - chunk * chunkSec, dur });
      p += dur;
      c = endC;
      break;
    }
    pieces.push({ when: c, chunk, offset: p - chunk * chunkSec, dur });
    c += dur / rate;
    p = end;
  }
  if (looping && p >= loop.end - 1e-9) p = loop.start;
  return { pieces, c, p, ended, waitingFor };
}

// ── Beat grid ──

/** Index of the last beat at or before `t`, or -1 before the first. */
export function beatIndexAt(beats, t) {
  let lo = 0;
  let hi = (beats?.length || 0) - 1;
  if (hi < 0 || t < beats[0]) return -1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (beats[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The beat at index `i`, extrapolated past either end of the grid by the
 * interval of the beats nearest that end.
 */
export function beatTime(beats, i) {
  const n = beats?.length || 0;
  if (!n) return 0;
  if (i >= 0 && i < n) return beats[i];
  if (n < 2) return beats[0];
  if (i < 0) return beats[0] + i * (beats[1] - beats[0]);
  return beats[n - 1] + (i - n + 1) * (beats[n - 1] - beats[n - 2]);
}

/**
 * Which beats start a bar. `bars` is the grid's meter list ([{beat,
 * beats_per_bar}], each from that beat on); before its first entry the first
 * meter is counted backwards, and with no entries every fourth beat from the
 * first is a downbeat. The last meter carries on for EXTRA_BEATS past the
 * grid, where beatTime extrapolates the beats themselves.
 * @returns {Set<number>} beat indices
 */
export function downbeatSet(beats, bars) {
  const n = beats?.length || 0;
  const out = new Set();
  const list = (Array.isArray(bars) ? bars : [])
    .filter((b) => Number.isInteger(b?.beat) && b.beats_per_bar > 0)
    .sort((a, b) => a.beat - b.beat);
  if (!list.length) {
    for (let i = 0; i < n + EXTRA_BEATS; i += 4) out.add(i);
    return out;
  }
  for (let i = list[0].beat; i >= 0; i -= list[0].beats_per_bar) out.add(i);
  list.forEach((m, k) => {
    const stop = k + 1 < list.length ? list[k + 1].beat : n + EXTRA_BEATS;
    for (let i = m.beat; i < stop; i += m.beats_per_bar) out.add(i);
  });
  return out;
}

const EXTRA_BEATS = 64;

/** The song's tempo around `t`: the median of the eight beat intervals there. */
export function localBpm(beats, t, fallback = null) {
  const n = beats?.length || 0;
  if (n < 3) return fallback;
  const i = Math.max(0, Math.min(n - 2, beatIndexAt(beats, t)));
  const from = Math.max(0, Math.min(n - 9, i - 4));
  const gaps = [];
  for (let k = from; k < Math.min(n - 1, from + 8); k++) gaps.push(beats[k + 1] - beats[k]);
  gaps.sort((a, b) => a - b);
  const mid = gaps[gaps.length >> 1];
  return mid > 0 ? 60 / mid : fallback;
}

/**
 * The rate that plays a song whose local tempo is `bpm` at `target` BPM,
 * held to ±range percent. Half and double time count: a 70 BPM song matches
 * a 140 BPM deck at 1x. `factor` is the tempo multiple matched (1, 2 or 1/2);
 * `ok` is false when even the nearest multiple is out of reach.
 */
export function matchRate(bpm, target, range = 8) {
  const b = Number(bpm);
  const t = Number(target);
  if (!(b > 0) || !(t > 0)) return { rate: 1, factor: 1, ok: false };
  let best = { rate: t / b, factor: 1 };
  for (const factor of [2, 0.5]) {
    const rate = (t * factor) / b;
    if (Math.abs(rate - 1) < Math.abs(best.rate - 1)) best = { rate, factor };
  }
  const max = 1 + range / 100;
  const min = 1 - range / 100;
  const ok = best.rate >= min - 1e-9 && best.rate <= max + 1e-9;
  return { rate: Math.min(max, Math.max(min, best.rate)), factor: best.factor, ok };
}

/**
 * Where deck B must be heard, now, for its downbeats to land on deck A's.
 *
 * A is heard at `aHeard` and moves at `aRate`; its next downbeat is
 * `aNext` song seconds away, (aNext - aHeard) / aRate seconds from now. B,
 * moving at `bRate`, must then be heard that many seconds before one of its
 * own downbeats: of B's downbeats the one that needs the shortest jump from
 * `bHeard` is taken.
 *
 * @returns {number|null} B's song second to be heard now, or null
 */
export function alignTarget({ aHeard, aRate, aBeats, aDownbeats, bHeard, bRate, bBeats, bDownbeats }) {
  if (!aBeats?.length || !bBeats?.length || !(aRate > 0) || !(bRate > 0)) return null;
  // A's next downbeat at or after now (extrapolated past its grid).
  let i = Math.max(0, beatIndexAt(aBeats, aHeard));
  let guard = 0;
  while ((!aDownbeats.has(i) || beatTime(aBeats, i) < aHeard) && guard++ < 64) i++;
  if (guard >= 64) return null;
  const wait = (beatTime(aBeats, i) - aHeard) / aRate;
  // B's downbeats around where it is; the closest landing wins.
  const lead = wait * bRate;
  const j0 = Math.max(0, beatIndexAt(bBeats, bHeard + lead));
  let best = null;
  for (let j = Math.max(0, j0 - 8); j <= j0 + 8; j++) {
    if (!bDownbeats.has(j)) continue;
    const target = beatTime(bBeats, j) - lead;
    if (target < 0) continue;
    if (best === null || Math.abs(target - bHeard) < Math.abs(best - bHeard)) best = target;
  }
  return best;
}

/**
 * A loop of `count` beats from the beat at or before `heard`, on the grid's
 * own beats (never a length worked out from the BPM).
 * @returns {{start: number, end: number, beats: number}|null}
 */
export function beatLoop(beats, heard, count) {
  if (!beats?.length || !(count > 0)) return null;
  const i = Math.max(0, beatIndexAt(beats, heard));
  const start = beatTime(beats, i);
  const end = beatTime(beats, i + count);
  return end > start ? { start, end, beats: count } : null;
}

/** The beat nearest `t`, for snapping a new cue point. */
export function nearestBeat(beats, t) {
  if (!beats?.length) return t;
  const i = beatIndexAt(beats, t);
  if (i < 0) return beats[0];
  const a = beats[i];
  const b = i + 1 < beats.length ? beats[i + 1] : a;
  return t - a <= b - t ? a : b;
}

// ── Staying in step ──

/** Where song second `t` falls in the grid, in beats (3.5 is half way from beat 3 to 4). */
export function beatPhase(beats, t) {
  if (!beats?.length) return 0;
  let i = beatIndexAt(beats, t);
  if (i < 0) {
    const first = beats.length > 1 ? beats[1] - beats[0] : 0.5;
    return (t - beats[0]) / first;
  }
  if (i >= beats.length - 1) i = beats.length - 1;
  const a = beatTime(beats, i);
  const b = beatTime(beats, i + 1);
  return i + (b > a ? (t - a) / (b - a) : 0);
}

/**
 * Half and double time: how each deck's beats are counted when the two are
 * compared, so that every beat counted on one lands on one of the other's.
 * `la` and `lb` are a beat's length in real seconds on each deck (its grid's
 * beat over its rate). A deck whose beat is more than 1.5 times the other's
 * is in half time against it (as djModel.tempoGap counts it) and is counted
 * in half beats: 2. Otherwise 1. The phase meter (phaseOffset) and the lock
 * (lockRate) both count by this, so they agree on what "in step" is.
 * @returns {{a: 1|2, b: 1|2}}
 */
export function beatScale(la, lb) {
  if (lb > la * 1.5) return { a: 1, b: 2 };
  if (la > lb * 1.5) return { a: 2, b: 1 };
  return { a: 1, b: 1 };
}

/**
 * The rate that keeps deck B in step with deck A (a phase-locked loop on
 * the two grids). A song played by a drummer moves its tempo from bar to
 * bar, so one Match beat drifts apart within seconds; this follows A.
 *
 * - Counted beats: each deck's beats as beatScale counts them (`aScale`,
 *   `bScale`, 1 or 2), so B at 70 BPM follows A at 140 BPM at 1x, one of
 *   its beats on every other one of A's.
 * - Feed-forward: B's rate so its counted beats per second, where it plays,
 *   are A's (`aIbi`, `bIbi`: the length of a beat around each, in song
 *   seconds).
 * - Correction: B is `(bScale * bPhase - aScale * aPhase) - offset` counted
 *   beats off (offset is the whole number of them between the decks when
 *   they were matched); each one off changes the rate by `gain`, held to
 *   ±maxCorr, so a jittery grid cannot swing the speed.
 * - Held to ±range of 1 (the speed fader's reach).
 */
export function lockRate({ aPhase, bPhase, offset, aRate, aIbi, bIbi, aScale = 1, bScale = 1, gain = 0.25, maxCorr = 0.03, range = 8 }) {
  if (!(aIbi > 0) || !(bIbi > 0) || !(aRate > 0) || !(aScale > 0) || !(bScale > 0)) return null;
  const feed = ((aScale * aRate) / aIbi) * (bIbi / bScale);
  const err = bScale * bPhase - aScale * aPhase - offset;
  const corr = Math.max(-maxCorr, Math.min(maxCorr, -gain * err));
  const r = feed * (1 + corr);
  return Math.max(1 - range / 100, Math.min(1 + range / 100, r));
}

// ── The phase meter ──

// The meter's states, in real milliseconds between the two decks' beats.
// Within LINED_MS the two attacks are heard as one: two onsets start to be
// heard as a flam at about 20 ms, and this is half of that. Up to CLOSE_MS a
// flam can be heard on hard attacks but a nudge puts it right; past it the
// beats are heard apart.
export const PHASE_LINED_MS = 10;
export const PHASE_CLOSE_MS = 30;

/**
 * How far deck A's beat is from deck B's, now: each deck's place in its own
 * grid (beatPhase) at the song second it is heard at, the fractions'
 * difference wrapped to within half a beat, in real time at the length of a
 * beat as each deck plays it (its grid's beat there over its rate), the two
 * averaged. A deck in half time against the other is read in half beats.
 * Positive: A's beat comes first, A is ahead.
 * @returns {{beats: number, ms: number, beatMs: number} | null} null without
 *   both grids; `beatMs` is the beat's length in real ms the reading used
 */
export function phaseOffset({ aBeats, aPos, aRate = 1, bBeats, bPos, bRate = 1 }) {
  if (!(aBeats?.length > 1) || !(bBeats?.length > 1) || !(aRate > 0) || !(bRate > 0)) return null;
  let pa = beatPhase(aBeats, aPos);
  let pb = beatPhase(bBeats, bPos);
  const ibi = (b, p) => {
    const i = Math.floor(p);
    return beatTime(b, i + 1) - beatTime(b, i);
  };
  // Each deck's beat in real seconds. A deck in half time against the other
  // (its beat twice as long, as tempoGap counts it) is read in half beats,
  // so its every beat lands on one of the other deck's: compared beat for
  // beat, 70 against 140 BPM agreed only once a second and the golden ring
  // went on and off with it.
  let la = ibi(aBeats, pa) / aRate;
  let lb = ibi(bBeats, pb) / bRate;
  const k = beatScale(la, lb);
  pa *= k.a;
  la /= k.a;
  pb *= k.b;
  lb /= k.b;
  const d = (pa - Math.floor(pa)) - (pb - Math.floor(pb));
  // Within half a beat either way: [-0.5, 0.5).
  const beats = d - Math.round(d);
  const beatMs = ((la + lb) / 2) * 1000;
  return { beats, ms: beats * beatMs, beatMs };
}

/**
 * The meter's reading smoothed to be read, on the circle of a beat so a
 * reading that wraps from just under half a beat to just over minus half
 * does not swing through zero: the two decks' offset as a point on that
 * circle, eased towards each new reading with time constant `tau` seconds.
 * `s` is the last {x, y} (null to start at the reading).
 * @returns {{x: number, y: number, beats: number}}
 */
export function smoothPhase(s, beats, dt, tau = 0.15) {
  const a = 2 * Math.PI * beats;
  const nx = Math.cos(a);
  const ny = Math.sin(a);
  const k = s ? 1 - Math.exp(-Math.max(0, dt) / tau) : 1;
  const x = s ? s.x + (nx - s.x) * k : nx;
  const y = s ? s.y + (ny - s.y) * k : ny;
  let b = Math.atan2(y, x) / (2 * Math.PI);
  if (b >= 0.5) b -= 1;
  return { x, y, beats: b };
}

/** The meter's state for an offset in ms: "lined", "close" or "off". */
export function phaseState(ms) {
  const m = Math.abs(ms);
  return m <= PHASE_LINED_MS ? "lined" : m <= PHASE_CLOSE_MS ? "close" : "off";
}
