// DJ Mode: the set's plan, as pure functions.
//
// One plan says when everything in a set happens, and both the Timeline
// (which draws it) and Auto-mix (which plays it, djDecks.js) read it, so
// the times the Timeline shows are the times heard. From the set's songs
// (their length, tempo and beat grid) and its joins (bars, style, and the
// join's preparation: outAt, where the outgoing song starts its
// transition, and inFrom, where the incoming song starts), it gives:
//
//   - each song's start and end in set time, and the part of it played
//   - each join's start in set time, its length, and the two songs'
//     speeds over it, a step on every beat (the tempo glide)
//   - the crossfader's travel and the stems each style silences, by time
//
// Each song plays at its own tempo (rate 1). At a join the two tempos
// glide to meet: the incoming song starts at the outgoing one's tempo, so
// their beats lock, and both glide together, one tempo, until the incoming
// song is back at its own by the join's end. The shared tempo is a
// smoothstep in beats (no jump in speed at either end).
//
// The two songs stay locked on their own grids, bar by bar: every downbeat
// of the outgoing song lands exactly with the matching downbeat (or half,
// or two bars) of the incoming one, so a song whose drummer drifts stays
// in step. Between downbeats each song's place follows a smooth curve
// (glideCurve), not each single beat: a live drummer's beats vary a few
// percent one to the next, and a beat grid can hold one short or long
// beat, and following each beat on its own would jump the speed by as
// much at every beat.
//
// A join the speed faders cannot reach (more than SPEED_RANGE percent
// apart, half and double time counted, measured on each song's local
// tempo over two bars), a song with no tempo, or a beat grid with a beat
// far off its neighbours (a detection error, GRID_SLIP) is played as a
// cut, which needs no matched tempo: the outgoing song plays its bars from
// outAt at its own tempo and the incoming one starts on the outgoing one's
// downbeat at their end, from inFrom. The style "cut" is that too.
//
// No DOM, no Web Audio; tests/js/dj-plan.test.mjs runs it in node.

import { BEATS_PER_BAR, FALLBACK_BPM, JOIN_BEATS_MAX, JOIN_MS_MAX, FADE_MIN, cleanJoin, blendPlan, joinFade, fadeTravel } from "./djModel.js";
import { beatTime, beatPhase, downbeatSet, localBpm, matchRate } from "./djDeckClock.js";

// The speed fader's reach, percent either way (djDecks.js SPEED_RANGE).
export const SPEED_RANGE = 8;

// Auto-mix arms a join (puts its whole schedule on the audio clock) this
// many seconds before it starts. The timer that decides when runs every
// 50 ms in a tab in front, and about once a second in a hidden tab or a
// minimised window (tickLoop.js, the performance skill): armed 8 s ahead,
// a timer that is late by 1 s still arms with 7 s to spare, more than the
// decks' own schedule (djDeckEngine SCHEDULE_AHEAD, 3 s) and a start's
// lead need. A webview that stalls its timers for several seconds (a
// desktop app made idle) still arms in time. Anything later than that
// starts the join where it should be by then (joinStateAt), never late.
export const ARM_LEAD_SEC = 8;

/** Arm now: the join starts in `until` seconds (real time), or has started. */
export const armDue = (until) => until <= ARM_LEAD_SEC;

// The crossfader's points per beat of a join: ramped linearly between
// them, an equal-power curve within 0.3 dB at 4 a beat.
export const XF_POINTS_PER_BEAT = 4;
// A cut's crossfader moves in this time, ending on the downbeat: not a
// step, so it does not click, and too short to hear as a fade.
export const CUT_SEC = 0.005;

// One beat of a grid this far off the median of the 8 around it is a
// detection error (a beat missed, doubled or misplaced), not a musician:
// a live drummer's beats vary by a few percent (5 percent measured on a
// real grid), a missed or doubled beat by 50 to 100. A join over such a
// beat plays as a cut (why "grid"), since its bars cannot be locked.
export const GRID_SLIP = 0.2;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const smooth = (x) => {
  const p = clamp(x, 0, 1);
  return p * p * (3 - 2 * p);
};

// ── A song's beats ──

/**
 * A song's beats as the plan counts them: its beat grid when it has one
 * ({beats, bars, bpm}), else a grid at its BPM from 0 (FALLBACK_BPM when
 * it has none; `tempo` false then, and its joins are cuts).
 * @returns {{beats: number[], down: Set<number>, bpm: number, real: boolean, tempo: boolean, duration: number}}
 */
export function songBeats(song) {
  const duration = Math.max(0, Number(song?.duration) || 0);
  const g = song?.grid;
  if (Array.isArray(g?.beats) && g.beats.length >= 2) {
    const beats = g.beats;
    const own = Number(g.bpm) > 0 ? Number(g.bpm) : Number(song.bpm) > 0 ? Number(song.bpm) : localBpm(beats, beats[0], FALLBACK_BPM);
    return { beats, down: downbeatSet(beats, g.bars), bpm: own, real: true, tempo: true, duration };
  }
  const known = Number(song?.bpm) > 0;
  const bpm = known ? Number(song.bpm) : FALLBACK_BPM;
  const ibi = 60 / bpm;
  const n = Math.max(2, Math.ceil(duration / ibi) + 2);
  const beats = Array.from({ length: n }, (_, i) => i * ibi);
  return { beats, down: downbeatSet(beats, []), bpm, real: false, tempo: known, duration };
}

/** The song second at beat `x` (fractional: 2.5 is half way from beat 2 to 3). */
export function posAtBeat(g, x) {
  const i = Math.floor(x);
  const a = beatTime(g.beats, i);
  const b = beatTime(g.beats, i + 1);
  return a + (x - i) * (b - a);
}

/** The beat (fractional) at song second `sec`. */
export function beatAt(g, sec) {
  return beatPhase(g.beats, sec);
}

/**
 * A downbeat's index near song second `sec`: "near" the nearest, "before"
 * the last at or before it, "after" the first at or after it. Null with no
 * downbeat within 32 beats.
 */
export function downbeatNear(g, sec, mode = "near") {
  const x = beatAt(g, sec);
  const i0 = Math.max(0, Math.floor(x));
  let best = null;
  for (let i = Math.max(0, i0 - 32); i <= i0 + 33; i++) {
    if (!g.down.has(i)) continue;
    if (mode === "before" && i > x + 1e-6) continue;
    if (mode === "after" && i < x - 1e-6) continue;
    if (best === null || Math.abs(i - x) < Math.abs(best - x)) best = i;
  }
  return best;
}

/** `sec` on the nearest bar of the song (unchanged when it has no downbeat near). */
export function snapToBar(g, sec) {
  const i = downbeatNear(g, sec, "near");
  return i === null ? sec : posAtBeat(g, i);
}

/** The bar after (`dir` 1) or before (-1) song second `sec`. */
export function stepBar(g, sec, dir) {
  const here = downbeatNear(g, sec, dir > 0 ? "after" : "before");
  if (here === null) return sec + dir * (BEATS_PER_BAR * 60) / g.bpm;
  let i = here;
  if (Math.abs(posAtBeat(g, i) - sec) < 1e-3) {
    let guard = 0;
    do i += dir; while (!g.down.has(i) && i > 0 && guard++ < 64);
  }
  return posAtBeat(g, Math.max(0, i));
}

// ── One join ──

/**
 * Where a join starts by default, as a beat index of the outgoing song:
 * the last of its section boundaries that leaves room for `n` beats after
 * it, on its nearest bar; without one, the bar that leaves `n` beats to
 * the song's end. Never before `minX` (the beat where the song's own
 * incoming join ends).
 */
function defaultOut(side, n, minX) {
  const g = side.g;
  const lastX = beatAt(g, g.duration);
  const fits = (x) => x >= minX - 1e-6 && x + n <= lastX + 1e-6;
  const bounds = (side.sections || [])
    .map((s) => Number(s?.start))
    .filter((t) => Number.isFinite(t) && t > 0 && t < g.duration)
    .sort((a, b) => b - a);
  for (const t of bounds) {
    const i = downbeatNear(g, t, "near");
    if (i !== null && fits(i)) return i;
  }
  const end = downbeatNear(g, posAtBeat(g, lastX - n), "before");
  if (end !== null && fits(end)) return end;
  const first = downbeatNear(g, posAtBeat(g, minX), "after");
  return first !== null ? Math.max(first, minX) : minX;
}

/**
 * How a join plays, from the outgoing and the incoming song ({id,
 * duration, g: songBeats, sections}) and the join ({bars, style, outAt,
 * outFor, inFrom}).
 *
 * `outMin` is where in the outgoing song its own incoming join ends (the
 * transition never starts before it); `outRate` the outgoing song's speed
 * when the join starts (1: its own tempo, as the set plans it; Auto-mix
 * passes the speed it really plays at).
 *
 * @returns {{
 *   bars, style, playStyle, why, beats, factor, glide,
 *   outAt, outIdx, outEnd, inFrom, inIdx, inEnd, outRate,
 *   dur, overlap, inStartsAt, bpmOut, bpmIn,
 *   steps: Array<{t, dur, outRate, inRate, outPos, inPos}>
 * }}
 *   `dur` is the join's length in real seconds; `steps` the glide, one a
 *   beat of the outgoing song (`t` from the join's start; each song's
 *   speed and where it is at the step's start); `inStartsAt` when the
 *   incoming song starts (0, or `dur` for a cut); `why` is null for a
 *   glide, else "style", "noTempo", "grid" (a beat far off its
 *   neighbours, GRID_SLIP) or "far" (out of the faders' reach).
 */
export function planJoin(out, into, join, { outMin = 0, outRate = 1, range = SPEED_RANGE } = {}) {
  const j = cleanJoin(join);
  const og = out.g;
  const ig = into.g;
  // A Free length in beats is held to whole beats, a length in bars to whole bars.
  const freeBeats = j.beats !== undefined;
  const want = freeBeats ? j.beats : j.bars * BEATS_PER_BAR;
  // A cut with a Free length lasts `ms`, on no beat.
  const cutMs = j.style === "cut" && j.ms !== undefined ? j.ms : null;
  const minX = beatAt(og, clamp(outMin, 0, og.duration));
  const rate0 = Number(outRate) > 0 ? Number(outRate) : 1;

  // Where it starts in each song.
  let outIdx;
  if (j.outAt !== undefined && j.outFor === out.id) outIdx = beatAt(og, clamp(j.outAt, 0, og.duration));
  else outIdx = defaultOut(out, want, minX);
  if (outIdx < minX - 1e-6) {
    const up = downbeatNear(og, posAtBeat(og, minX), "after");
    outIdx = up !== null ? Math.max(up, minX) : minX;
  }
  let inIdx;
  if (j.inFrom !== undefined) inIdx = beatAt(ig, clamp(j.inFrom, 0, ig.duration));
  else {
    const first = downbeatNear(ig, 0, "after");
    inIdx = first !== null ? first : 0;
  }
  const outAt = posAtBeat(og, outIdx);
  const inFrom = posAtBeat(ig, inIdx);

  // The two tempos, and how the incoming song's beats count against the
  // outgoing one's (1, or 2 and 1/2 for double and half time).
  const tempo = og.tempo && ig.tempo;
  const bpmOut = localBpm(og.beats, outAt, og.bpm) * rate0;
  let factor = 1;
  if (tempo) factor = matchRate(localBpm(ig.beats, inFrom, ig.bpm), bpmOut, range).factor;

  // As many beats as both songs have room for, in whole bars.
  const roomOut = beatAt(og, og.duration) - outIdx;
  const roomIn = (beatAt(ig, ig.duration) - inIdx) / factor;
  const room = Math.min(roomOut, roomIn);
  let beats = want;
  if (beats > room + 1e-6) {
    beats = room >= BEATS_PER_BAR && !freeBeats ? Math.floor((room + 1e-6) / BEATS_PER_BAR) * BEATS_PER_BAR : Math.max(1, Math.floor(room + 1e-6));
  }
  const bpmIn = localBpm(ig.beats, posAtBeat(ig, inIdx + beats * factor), ig.bpm);
  const outEndCut = posAtBeat(og, outIdx + beats);

  // The glide: one tempo for both, from the outgoing song's to the
  // incoming song's own (in the outgoing song's beats), a step a beat.
  // It is in reach when each song's local tempo (the median of 8 beats,
  // localBpm) needs a speed inside the faders' range at every beat: the
  // speeds the faders cover, not single beats of a grid.
  let why = j.style === "cut" ? "style" : !tempo ? "noTempo" : null;
  if (!why && (gridSlips(og, outIdx, beats) || gridSlips(ig, inIdx, beats * factor))) why = "grid";
  const t1 = bpmIn / factor;
  const mixBpm = (k) => bpmOut + (t1 - bpmOut) * smooth((k + 0.5) / beats);
  if (!why) {
    const lo = 1 - range / 100 - 1e-9;
    const hi = 1 + range / 100 + 1e-9;
    for (let k = 0; k < beats && !why; k++) {
      const T = mixBpm(k);
      const needOut = T / localBpm(og.beats, posAtBeat(og, outIdx + k + 0.5), og.bpm);
      const needIn = (T * factor) / localBpm(ig.beats, posAtBeat(ig, inIdx + (k + 0.5) * factor), ig.bpm);
      if (!(needOut >= lo && needOut <= hi && needIn >= lo && needIn <= hi)) why = "far";
    }
  }
  const steps = why ? [] : glideSteps({ og, ig, outIdx, inIdx, factor, beats, rate0, mixBpm });
  const reach = !why;
  const free = j.style === "cut" ? cutMs !== null : freeBeats;
  const base = { bars: j.bars, style: j.style, free, ms: cutMs, beats, factor, outAt, outIdx, inFrom, inIdx, outRate: rate0, bpmOut, bpmIn, outEnd: outEndCut };
  if (reach) {
    const dur = steps.reduce((s, x) => s + x.dur, 0);
    return {
      ...base, playStyle: j.style, why: null, glide: true, steps, fade: joinFade(j),
      dur, overlap: dur, inStartsAt: 0, inEnd: posAtBeat(ig, inIdx + beats * factor),
    };
  }
  if (cutMs !== null) {
    // As long as asked, held to what is left of the playing song; its
    // beats (fractional) are where the jump falls on its grid.
    const dur = Math.min(cutMs / 1000, Math.max(0, og.duration - outAt) / rate0);
    const outEnd = outAt + dur * rate0;
    return {
      ...base, beats: Math.max(0, beatAt(og, outEnd) - outIdx), outEnd, playStyle: "cut", why, glide: false, steps: [], fade: null,
      dur, overlap: 0, inStartsAt: dur, inEnd: inFrom,
    };
  }
  const dur = Math.max(0, outEndCut - outAt) / rate0;
  return {
    ...base, playStyle: "cut", why, glide: false, steps: [], fade: null,
    dur, overlap: 0, inStartsAt: dur, inEnd: inFrom,
  };
}

// Whether a real grid has a beat far off its neighbours (GRID_SLIP) in the
// `n` beats from beat `from`. An even grid made from a BPM has none.
function gridSlips(g, from, n) {
  if (!g.real) return false;
  for (let k = 0; k < Math.ceil(n - 1e-9); k++) {
    const x = from + k;
    const span = posAtBeat(g, x + 1) - posAtBeat(g, x);
    const med = 60 / localBpm(g.beats, posAtBeat(g, x + 0.5), g.bpm);
    if (!(span > 0) || Math.abs(span / med - 1) > GRID_SLIP) return true;
  }
  return false;
}

/**
 * Each song's place over a glide, as a smooth curve through its downbeats
 * (a cubic Hermite curve, C1: no jump in speed anywhere). Knots are the
 * bar lines of the outgoing song (every BEATS_PER_BAR of its beats, and
 * the join's end), each at the time the shared tempo reaches it and at the
 * song's own grid place there, so every downbeat lands exactly. The speed
 * at a knot is the mean of the two bars around it: a window of two bars,
 * enough to even out a live drummer's beat-to-beat swing and one short or
 * long beat of a grid, short enough to follow a song whose tempo really
 * moves, bar by bar. The outgoing song starts at the speed it plays at, and
 * the incoming one ends at its own (1), as it goes on after the join.
 * A step a beat: its speed is the curve's mean over the beat, so the
 * decks, which play a step at one speed, are exactly on the curve at every
 * step and on the grid at every downbeat.
 */
function glideSteps({ og, ig, outIdx, inIdx, factor, beats, rate0, mixBpm }) {
  const durs = Array.from({ length: beats }, (_, k) => 60 / mixBpm(k));
  const at = [0];
  for (let k = 0; k < beats; k++) at.push(at[k] + durs[k]);
  const knots = [];
  for (let b = 0; b < beats; b += BEATS_PER_BAR) knots.push(b);
  knots.push(beats);
  const curve = (g, idx, per, s0, s1) => {
    const tau = knots.map((b) => at[b]);
    const pos = knots.map((b) => posAtBeat(g, idx + b * per));
    const m = knots.slice(1).map((_, i) => (pos[i + 1] - pos[i]) / (tau[i + 1] - tau[i]));
    const slope = knots.map((_, i) => (i === 0 ? s0 ?? m[0] : i === knots.length - 1 ? s1 ?? m[i - 1] : (m[i - 1] + m[i]) / 2));
    // The place at beat k of the outgoing song (k on the steps' times).
    return (k) => {
      let i = Math.min(knots.length - 2, Math.floor(k / BEATS_PER_BAR));
      if (k >= beats) i = knots.length - 2;
      const h = tau[i + 1] - tau[i];
      const u = k >= beats ? 1 : (at[k] - tau[i]) / h;
      if (u === 0) return pos[i];
      if (u === 1) return pos[i + 1];
      const u2 = u * u;
      const u3 = u2 * u;
      return (2 * u3 - 3 * u2 + 1) * pos[i] + (u3 - 2 * u2 + u) * h * slope[i] + (-2 * u3 + 3 * u2) * pos[i + 1] + (u3 - u2) * h * slope[i + 1];
    };
  };
  const outAt = curve(og, outIdx, 1, rate0, null);
  const inAt = curve(ig, inIdx, factor, null, 1);
  const steps = [];
  for (let k = 0; k < beats; k++) {
    const o0 = outAt(k);
    const i0 = inAt(k);
    steps.push({ t: at[k], dur: durs[k], outRate: (outAt(k + 1) - o0) / durs[k], inRate: (inAt(k + 1) - i0) / durs[k], outPos: o0, inPos: i0 });
  }
  return steps;
}

/** Which step of a glide holds `t` seconds into the join (the last for t past its end). */
function stepAt(pj, t) {
  const s = pj.steps;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid].t <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The beat of the outgoing song (from the join's start, fractional) at `t` seconds into the join. */
export function joinBeatAt(pj, t) {
  if (!pj.glide) return pj.dur > 0 ? (clamp(t, 0, pj.dur) / pj.dur) * pj.beats : 0;
  if (t <= 0) return 0;
  if (t >= pj.dur) return pj.beats;
  const k = stepAt(pj, t);
  return k + (t - pj.steps[k].t) / pj.steps[k].dur;
}

/** Seconds into the join at beat `b` of the outgoing song (from the join's start, fractional). */
export function joinTimeAtBeat(pj, b) {
  if (!pj.glide) return pj.beats > 0 ? (clamp(b, 0, pj.beats) / pj.beats) * pj.dur : 0;
  if (b <= 0) return 0;
  if (b >= pj.beats) return pj.dur;
  const k = Math.floor(b);
  return pj.steps[k].t + (b - k) * pj.steps[k].dur;
}

/**
 * The join `t` seconds after it starts: where each song is and at what
 * speed (`inPos` null while the incoming song has not started), the
 * crossfader's travel from the outgoing song to the incoming one (0 to 1),
 * and the stems the style silences.
 * @returns {{t, outPos, outRate, inPos: number|null, inRate, x, outMuted: string[], inMuted: string[]}}
 */
export function joinStateAt(pj, t) {
  const tc = clamp(t, 0, pj.dur);
  if (!pj.glide) {
    const started = t >= pj.dur;
    return {
      t, outPos: pj.outAt + tc * pj.outRate, outRate: pj.outRate,
      inPos: started ? pj.inFrom + Math.max(0, t - pj.dur) : null, inRate: 1,
      x: started ? 1 : 0, xOut: started ? 1 : 0, xIn: started ? 1 : 0, outMuted: [], inMuted: [],
    };
  }
  if (t >= pj.dur) {
    const last = pj.steps[pj.steps.length - 1];
    return { t, outPos: pj.outEnd, outRate: last.outRate, inPos: pj.inEnd + (t - pj.dur), inRate: 1, x: 1, xOut: 1, xIn: 1, outMuted: [], inMuted: [] };
  }
  const k = stepAt(pj, tc);
  const s = pj.steps[k];
  const f = joinBeatAt(pj, tc) / pj.beats;
  const plan = blendPlan(pj.playStyle, f);
  const x = travelAt(pj, f, plan);
  return {
    t, outPos: s.outPos + (tc - s.t) * s.outRate, outRate: s.outRate,
    inPos: s.inPos + (tc - s.t) * s.inRate, inRate: s.inRate,
    ...x, outMuted: plan.outMuted, inMuted: plan.inMuted,
  };
}

/**
 * Each song's crossfader travel `f` of the way through a glide (`plan`:
 * blendPlan's at f): with the join's fades (djModel.fadeTravel) for a
 * style that has them, else the style's own even travel for both. `x`,
 * the one crossfader the decks show, is the two travels' mean (the
 * travel itself when they are equal, as with the default fades).
 * @returns {{x: number, xOut: number, xIn: number}}
 */
function travelAt(pj, f, plan = blendPlan(pj.playStyle, f)) {
  if (!pj.fade) return { x: plan.x, xOut: plan.x, xIn: plan.x };
  const tr = fadeTravel(pj.fade, f);
  return { x: (tr.xOut + tr.xIn) / 2, xOut: tr.xOut, xIn: tr.xIn };
}

/**
 * Everything a join does after `fromT` seconds into it (0: all of it), on
 * a clock where the join starts at `h0` (the AudioContext time it is heard
 * from, or the set time on the Timeline): when the incoming song starts
 * and from where; each song's speed changes; the crossfader's points
 * ({at, x}: travel 0 to 1, ramped between); the stems the style switches
 * ({at, side: "out"|"in", part, on}); and when it ends.
 * @returns {{start: {at, inPos, inRate, outPos, outRate, x, outMuted, inMuted}, inStart: number, end: number,
 *   outRates: Array<{at, rate}>, inRates: Array<{at, rate}>, xf: Array<{at, x}>, parts: Array<{at, side, part, on}>}}
 */
export function joinSchedule(pj, h0, fromT = 0) {
  const t0 = clamp(fromT, 0, pj.dur);
  const st = joinStateAt(pj, t0);
  const at = (t) => h0 + t;
  const out = { start: { at: at(t0), ...st }, inStart: at(Math.max(t0, pj.inStartsAt)), end: at(pj.dur), outRates: [], inRates: [], xf: [], parts: [] };
  const xfAt = (when, tr) => ({ at: at(when), x: tr.x, xOut: tr.xOut, xIn: tr.xIn });
  if (!pj.glide) {
    out.xf.push(xfAt(t0, st));
    if (t0 < pj.dur) {
      out.xf.push(xfAt(Math.max(t0, pj.dur - CUT_SEC), { x: 0, xOut: 0, xIn: 0 }));
      out.xf.push(xfAt(pj.dur, { x: 1, xOut: 1, xIn: 1 }));
    }
    return out;
  }
  for (const s of pj.steps) {
    if (s.t + s.dur <= t0 + 1e-9) continue;
    const when = Math.max(t0, s.t);
    out.outRates.push({ at: at(when), rate: s.outRate });
    out.inRates.push({ at: at(when), rate: s.inRate });
  }
  out.inRates.push({ at: at(pj.dur), rate: 1 });
  // The crossfader: XF_POINTS_PER_BEAT points a beat, on the beats as the
  // glide times them, each song's own travel at each (its fade), and a
  // point on each fade's corner (where the fade-out starts and the fade-in
  // ends), so a ramp between two points never cuts the corner off.
  out.xf.push(xfAt(t0, st));
  const pts = [];
  pj.steps.forEach((s, k) => {
    for (let q = 0; q < XF_POINTS_PER_BEAT; q++) pts.push({ t: s.t + (q / XF_POINTS_PER_BEAT) * s.dur, f: (k + q / XF_POINTS_PER_BEAT) / pj.beats });
  });
  if (pj.fade) {
    for (const c of [pj.fade.fadeOut, pj.fade.fadeIn]) {
      if (c > 0 && c < 1 && !pts.some((p) => Math.abs(p.f - c) < 1e-9)) pts.push({ t: joinTimeAtBeat(pj, c * pj.beats), f: c });
    }
    pts.sort((a, b) => a.t - b.t);
  }
  for (const p of pts) {
    if (p.t <= t0 + 1e-9) continue;
    out.xf.push(xfAt(p.t, travelAt(pj, p.f)));
  }
  out.xf.push(xfAt(pj.dur, { x: 1, xOut: 1, xIn: 1 }));
  // The stems: those the style silences at the start (at `fromT`), then a
  // change wherever the style's list changes on a beat, and all back on at
  // the end.
  const parts = [];
  for (const p of st.outMuted) parts.push({ at: at(t0), side: "out", part: p, on: false });
  for (const p of st.inMuted) parts.push({ at: at(t0), side: "in", part: p, on: false });
  let prev = { outMuted: [], inMuted: [] };
  for (let k = 0; k <= pj.beats; k++) {
    const t = k < pj.beats ? pj.steps[k].t : pj.dur;
    const now = k < pj.beats ? blendPlan(pj.playStyle, k / pj.beats) : { outMuted: [], inMuted: [] };
    for (const [side, key] of [["out", "outMuted"], ["in", "inMuted"]]) {
      if (t <= t0 + 1e-9) continue;
      for (const p of prev[key]) if (!now[key].includes(p)) parts.push({ at: at(t), side, part: p, on: true });
      for (const p of now[key]) if (!prev[key].includes(p)) parts.push({ at: at(t), side, part: p, on: false });
    }
    prev = now;
  }
  out.parts = parts;
  return out;
}

/** Each song's gain `t` seconds into a join, 0 to 1 (the Timeline draws the fades with it). */
export function joinGainsAt(pj, t) {
  const st = joinStateAt(pj, t);
  return { out: Math.cos((st.xOut * Math.PI) / 2), in: st.inPos === null ? 0 : Math.sin((st.xIn * Math.PI) / 2) };
}

// ── A join's Free length and its fades, from the Timeline ──

/**
 * The Free length of a join whose overlap ends `t` seconds after it starts
 * (its right edge dragged there): {beats} of the outgoing song for a join
 * that glides (whole bars with `snap`, else whole beats, so the beats stay
 * locked), {ms} for the style cut (on a bar of the outgoing song, `g`,
 * with `snap`, else any length). Past the join's end the beats go on at
 * its last beat's length.
 * @returns {{beats: number}|{ms: number}}
 */
export function freeLengthAt(pj, t, snap, g = null) {
  const tt = Math.max(0, Number(t) || 0);
  if (pj.style === "cut") {
    let sec = tt;
    if (snap && g) sec = (snapToBar(g, pj.outAt + tt * pj.outRate) - pj.outAt) / pj.outRate;
    return { ms: Math.round(clamp(sec, 0, JOIN_MS_MAX / 1000) * 1000) };
  }
  let b;
  if (tt <= pj.dur) b = joinBeatAt(pj, tt);
  else {
    const last = pj.glide ? pj.steps[pj.steps.length - 1].dur : pj.beats > 0 ? pj.dur / pj.beats : 60 / pj.bpmOut;
    b = pj.beats + (tt - pj.dur) / last;
  }
  const n = snap ? Math.max(1, Math.round(b / BEATS_PER_BAR)) * BEATS_PER_BAR : Math.max(1, Math.round(b));
  return { beats: Math.min(JOIN_BEATS_MAX, n) };
}

/**
 * A Free length a step longer (`dir` 1) or shorter (-1) than the join's
 * now (the arrow keys on its edge): a bar with `snap`, else a beat (onto
 * the next whole bar or beat when it is between them). For the style cut,
 * in ms, to the outgoing song's (`g`) next bar or beat after the jump.
 * @returns {{beats: number}|{ms: number}}
 */
export function stepFreeLength(pj, dir, snap, g = null) {
  const d = dir < 0 ? -1 : 1;
  if (pj.style === "cut") {
    const end = pj.outAt + pj.dur * pj.outRate;
    let pos;
    if (g && snap) pos = stepBar(g, end, d);
    else if (g) {
      const x = beatAt(g, end);
      const r = Math.round(x);
      pos = posAtBeat(g, Math.abs(x - r) < 1e-3 ? r + d : d > 0 ? Math.ceil(x) : Math.floor(x));
    } else pos = end + (d * 60) / pj.bpmOut;
    return { ms: Math.round(clamp((pos - pj.outAt) / pj.outRate, 0, JOIN_MS_MAX / 1000) * 1000) };
  }
  const unit = snap ? BEATS_PER_BAR : 1;
  const now = pj.beats / unit;
  const r = Math.round(now);
  const next = Math.abs(now - r) < 1e-6 ? r + d : d > 0 ? Math.ceil(now) : Math.floor(now);
  return { beats: clamp(Math.max(1, next) * unit, unit === 1 ? 1 : BEATS_PER_BAR, JOIN_BEATS_MAX) };
}

/** Seconds into a glide where a fade handle at fraction `frac` of its overlap is. */
export function fadeTime(pj, frac) {
  return joinTimeAtBeat(pj, clamp(frac, 0, 1) * pj.beats);
}

/**
 * The fraction of a glide's overlap at `t` seconds into it, for a fade
 * handle (`which` "out": where the fade-out starts, "in": where the fade-in
 * ends): on a whole beat with `snap`, and held so each fade keeps
 * FADE_MIN of the overlap.
 */
export function fadeFracAt(pj, t, which, snap) {
  let b = joinBeatAt(pj, t);
  if (snap) b = Math.round(b);
  const f = pj.beats > 0 ? b / pj.beats : 0;
  const v = which === "out" ? clamp(f, 0, 1 - FADE_MIN) : clamp(f, FADE_MIN, 1);
  return Math.round(v * 1000) / 1000;
}

/**
 * A fade handle a beat earlier or later (`dir` -1 or 1): from fraction
 * `frac` of the overlap to the next whole beat that way, held as
 * fadeFracAt holds it.
 */
export function stepFade(pj, frac, which, dir) {
  const b = clamp(frac, 0, 1) * pj.beats;
  const r = Math.round(b);
  // A fraction is kept to a thousandth (cleanJoin): a handle put on a beat
  // is that close to it, and counts as on it.
  const on = Math.abs(b - r) <= pj.beats * 0.0005 + 1e-9;
  const next = on ? r + (dir < 0 ? -1 : 1) : dir < 0 ? Math.floor(b) : Math.ceil(b);
  const f = pj.beats > 0 ? next / pj.beats : 0;
  const v = which === "out" ? clamp(f, 0, 1 - FADE_MIN) : clamp(f, FADE_MIN, 1);
  return Math.round(v * 1000) / 1000;
}

// ── The whole set ──

/**
 * The set's plan: `songs` in play order ({id, duration, bpm, grid?,
 * sections?}), `joins[i]` how song i + 1 comes in (raw, as stored; a
 * missing one is the default).
 *
 * @returns {{items: Array<{id, start, end, from, to, solo, soloAt, bpm, overlapIn, overlapOut, g}>, joins: Array<object>, total: number}}
 *   items[i]: song i is heard from set second `start` (song second
 *   `from`) to `end` (song second `to`); from `soloAt` (song second
 *   `solo`, where its incoming join ends) it plays alone at its own tempo
 *   until its outgoing join. joins[i] is planJoin's answer for the join
 *   into song i + 1, with its `start` and `end` in set seconds.
 */
export function planSet(songs, joins = [], { range = SPEED_RANGE } = {}) {
  const items = [];
  const plans = [];
  let entry = { start: 0, from: 0, solo: 0, soloAt: 0, overlap: 0 };
  for (let i = 0; i < songs.length; i++) {
    const s = songs[i];
    const g = songBeats(s);
    const item = {
      id: s.id, start: entry.start, from: entry.from, solo: entry.solo, soloAt: entry.soloAt,
      end: 0, to: g.duration, bpm: g.tempo ? g.bpm : null, overlapIn: entry.overlap, overlapOut: 0, g,
    };
    items.push(item);
    if (i < songs.length - 1) {
      const nx = songs[i + 1];
      const pj = planJoin(
        { id: s.id, g, sections: s.sections },
        { id: nx.id, g: songBeats(nx), sections: nx.sections },
        joins[i],
        { outMin: item.solo, range },
      );
      pj.start = item.soloAt + (pj.outAt - item.solo);
      pj.end = pj.start + pj.dur;
      plans.push(pj);
      item.end = pj.end;
      item.to = pj.outEnd;
      item.overlapOut = pj.overlap;
      entry = { start: pj.start + pj.inStartsAt, from: pj.inFrom, solo: pj.inEnd, soloAt: pj.end, overlap: pj.overlap };
    } else {
      item.end = item.soloAt + Math.max(0, g.duration - item.solo);
    }
  }
  return { items, joins: plans, total: items.length ? Math.max(...items.map((it) => it.end)) : 0 };
}

/**
 * Song `i` at set second `sec`: where it is and at what speed. Held to the
 * part of the song the set plays.
 * @returns {{pos: number, rate: number}|null}
 */
export function songTimeAt(plan, i, sec) {
  const it = plan?.items?.[i];
  if (!it) return null;
  const s = clamp(sec, it.start, it.end);
  const before = i > 0 ? plan.joins[i - 1] : null;
  const after = plan.joins[i] || null;
  if (before && s < it.soloAt) {
    const st = joinStateAt(before, s - before.start);
    return st.inPos === null ? { pos: it.from, rate: 1 } : { pos: st.inPos, rate: st.inRate };
  }
  if (after && s >= after.start) {
    const st = joinStateAt(after, s - after.start);
    return { pos: st.outPos, rate: st.outRate };
  }
  return { pos: it.solo + (s - it.soloAt), rate: 1 };
}

/** The set second at which song `i` is at song second `pos` (null for no such song). */
export function setTimeOf(plan, i, pos) {
  const it = plan?.items?.[i];
  if (!it) return null;
  const p = Number(pos) || 0;
  const before = i > 0 ? plan.joins[i - 1] : null;
  const after = plan.joins[i] || null;
  let sec;
  if (before && p < it.solo) {
    if (!before.glide) sec = it.start;
    else sec = before.start + timeAtPos(before, p, "in");
  } else if (after && p >= after.outAt) {
    sec = after.glide ? after.start + timeAtPos(after, p, "out") : after.start + (p - after.outAt) / after.outRate;
  } else sec = it.soloAt + (p - it.solo);
  return clamp(sec, it.start, it.end);
}

// Seconds into a glide at which one of its songs is at song second `p`.
function timeAtPos(pj, p, side) {
  const key = side === "in" ? "inPos" : "outPos";
  const rate = side === "in" ? "inRate" : "outRate";
  const s = pj.steps;
  let k = 0;
  while (k + 1 < s.length && s[k + 1][key] <= p) k++;
  return clamp(s[k].t + (p - s[k][key]) / s[k][rate], 0, pj.dur);
}

/** The song heard at set second `sec` (the later one where two are), or -1. */
export function songAt(plan, sec) {
  const items = plan?.items || [];
  for (let i = items.length - 1; i >= 0; i--) if (sec >= items[i].start && sec < items[i].end) return i;
  if (items.length && Math.abs(sec - plan.total) <= 1e-6) return items.length - 1;
  return -1;
}

/** The join under set second `sec` (its start included, its end not), or -1. */
export function joinAt(plan, sec) {
  const js = plan?.joins || [];
  for (let j = 0; j < js.length; j++) if (sec >= js[j].start && sec < js[j].end) return j;
  return -1;
}

/**
 * Where the Timeline draws the plan, in set seconds: each song's block and
 * each join's transition. The Timeline multiplies these by its zoom; the
 * node test holds them against the times joinSchedule gives Auto-mix.
 */
export function planBoxes(plan) {
  return {
    blocks: plan.items.map((it) => ({ left: it.start, width: it.end - it.start })),
    regions: plan.joins.map((pj) => ({ left: pj.start, width: pj.dur })),
  };
}

// ── Placing a song on the Timeline ──
// A song dropped from the library, or a block dragged left or right, goes
// into a gap between two songs: gap k is before song k (0 the start, n
// after the last song). During a hands-free run the song playing and those
// before it stay where they are: the first gap open is the one after it.

/**
 * The gap at set second `x` among the plan's blocks (planBoxes): the
 * number of blocks whose middle is at or before it (two songs overlap in
 * a transition; their middles keep their order). Never before gap `open`.
 */
export function gapAt(blocks, x, open = 0) {
  let k = 0;
  while (k < blocks.length && x >= blocks[k].left + blocks[k].width / 2) k++;
  return Math.min(blocks.length, Math.max(0, open, k));
}

/**
 * Where gap `k` is drawn, in set seconds: the start of the first song, the
 * end of the last, and between two songs the middle of where they overlap
 * (of the space between them when they do not).
 */
export function gapTime(blocks, k) {
  if (!blocks.length) return 0;
  if (k <= 0) return blocks[0].left;
  const prev = blocks[Math.min(k, blocks.length) - 1];
  if (k >= blocks.length) return prev.left + prev.width;
  return (prev.left + prev.width + blocks[k].left) / 2;
}

/** The place song `from` ends at when it is dropped into gap `k` (its own place counted out). */
export function gapToIndex(from, k) {
  return k > from ? k - 1 : k;
}

/**
 * The last song that stays in place during a hands-free run: the place in
 * `ids` of `lockId` (the song playing, or the next one once its join is too
 * close to plan again), or -1 when no run is on (everything can move).
 * Songs 0 to that place cannot move, be taken out or have a song put
 * before or between them.
 */
export function runLocked(ids, run, lockId) {
  return run && lockId ? ids.indexOf(lockId) : -1;
}

/**
 * Where song `id` ends up when it is put into gap `gap` of the set `ids`
 * (the end when `gap` is null): {from, to}, its place now (-1 when it is
 * not in the set) and its place after. One rule for every view's drop and
 * move (the Playlist, the Queue, the Timeline): a song already in the set
 * has its own place counted out (gapToIndex).
 */
export function placeInGap(ids, id, gap) {
  const from = ids.indexOf(id);
  const n = ids.length;
  if (gap == null || !Number.isFinite(Number(gap))) return { from, to: from < 0 ? n : n - 1 };
  const k = Math.max(0, Math.min(n, Math.trunc(Number(gap))));
  return { from, to: from < 0 ? k : gapToIndex(from, k) };
}

/**
 * Whether an edit of the set leaves the run's lock alone (`locked`, from
 * runLocked): the song at `from` (-1 for a song not in the set) goes to
 * place `to` (null: taken out). A locked song neither moves nor leaves,
 * and no song lands at or before the last locked place.
 */
export function editAllowed(locked, from, to) {
  if (from >= 0 && from <= locked) return false;
  return to == null || to > locked;
}
