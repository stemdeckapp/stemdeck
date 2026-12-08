// DJ Mode: the rules behind the decks and a set, as pure functions.
//
// No DOM, no fetch and no imports, so tests/js/dj-model.test.mjs runs it in
// node. Everything the views draw is derived from these: the Camelot code of
// a key, how well two neighbours fit (key and tempo), where each song sits
// in the set, the transition at each join and how Auto-mix plays it, the
// set's own edits (add, move, remove, a join changed) and the cue sheet.
//
// The set is the Queue (djSet.js keeps it on the server): the Decks' Queue,
// the Playlist and the Timeline all show it, and Auto-mix plays it.

// ── Keys and the Camelot wheel ──

// The Camelot number of each tonic, minor keys (A) and major keys (B).
// Enharmonic spellings map to the same number.
const MINOR = {
  "G#": 1, Ab: 1, "D#": 2, Eb: 2, "A#": 3, Bb: 3, F: 4, C: 5, G: 6, D: 7,
  A: 8, E: 9, B: 10, "F#": 11, Gb: 11, "C#": 12, Db: 12,
};
const MAJOR = {
  B: 1, Cb: 1, "F#": 2, Gb: 2, "C#": 3, Db: 3, "G#": 4, Ab: 4, "D#": 5, Eb: 5,
  "A#": 6, Bb: 6, F: 7, C: 8, G: 9, D: 10, A: 11, E: 12,
};

/**
 * The Camelot code of a key as analysis stores it ("G min", "F# maj"), also
 * accepting "Gm", "G minor" and "G major".
 * @returns {{num: number, letter: "A"|"B", code: string}|null}
 */
export function camelot(key) {
  const text = String(key ?? "").trim();
  const m = /^([A-Ga-g])([#b♯♭]?)\s*(.*)$/.exec(text);
  if (!m) return null;
  const tonic = m[1].toUpperCase() + m[2].replace("♯", "#").replace("♭", "b");
  const rest = m[3].trim().toLowerCase();
  const minor = rest === "m" || rest.startsWith("min");
  const major = rest === "" || rest.startsWith("maj");
  if (!minor && !major) return null;
  const num = (minor ? MINOR : MAJOR)[tonic];
  if (!num) return null;
  const letter = minor ? "A" : "B";
  return { num, letter, code: `${num}${letter}` };
}

/** Steps between two wheel numbers, the short way round (0 to 6). */
export function wheelSteps(a, b) {
  const d = Math.abs(a - b) % 12;
  return Math.min(d, 12 - d);
}

/**
 * How the key of the next track fits the key of this one.
 * - same: the same code.
 * - adjacent: one step round the wheel, same letter (a fifth apart).
 * - relative: the same number, the other letter (relative major or minor).
 * - boost: seven steps forward, same letter (one semitone up, "energy boost").
 * - diagonal: one step round and the other letter (a mood change).
 * - clash: anything else. unknown: a key is missing.
 */
export function harmonicMatch(keyA, keyB) {
  const a = camelot(keyA);
  const b = camelot(keyB);
  if (!a || !b) return "unknown";
  if (a.code === b.code) return "same";
  const steps = wheelSteps(a.num, b.num);
  if (a.letter === b.letter && steps === 1) return "adjacent";
  if (a.num === b.num) return "relative";
  if (a.letter === b.letter && (b.num - a.num + 12) % 12 === 7) return "boost";
  if (a.letter !== b.letter && steps === 1) return "diagonal";
  return "clash";
}

/** good, ok, bad or unknown, for the colour of a hint. */
export function harmonicLevel(match) {
  if (match === "same" || match === "adjacent" || match === "relative") return "good";
  if (match === "boost" || match === "diagonal") return "ok";
  if (match === "clash") return "bad";
  return "unknown";
}

/** The codes that fit a key well (same, adjacent, relative), for the wheel. */
export function compatibleCodes(key) {
  const c = camelot(key);
  if (!c) return [];
  const up = (c.num % 12) + 1;
  const down = ((c.num + 10) % 12) + 1;
  const other = c.letter === "A" ? "B" : "A";
  return [c.code, `${up}${c.letter}`, `${down}${c.letter}`, `${c.num}${other}`];
}

// ── Tempo ──

/**
 * The tempo change from one track to the next, in percent, taking half and
 * double time into account (a 70 BPM track mixes into a 140 BPM one at 0%).
 * @returns {{pct: number, half: boolean}|null}
 */
export function tempoJump(bpmA, bpmB) {
  const a = Number(bpmA);
  const b = Number(bpmB);
  if (!(a > 0) || !(b > 0)) return null;
  let best = b;
  for (const c of [b * 2, b / 2]) if (Math.abs(c - a) < Math.abs(best - a)) best = c;
  return { pct: ((best - a) / a) * 100, half: best !== b };
}

/** good (3% or less), ok (8% or less), bad (more) or unknown. */
export function tempoLevel(jump) {
  if (!jump) return "unknown";
  const p = Math.abs(jump.pct);
  if (p <= 3) return "good";
  if (p <= 8) return "ok";
  return "bad";
}

/** Everything a playlist row says about the join between two tracks. */
export function transitionHint(a, b) {
  const match = harmonicMatch(a?.key, b?.key);
  const jump = tempoJump(a?.bpm, b?.bpm);
  const harmonic = harmonicLevel(match);
  const tempo = tempoLevel(jump);
  const rank = { good: 0, unknown: 1, ok: 1, bad: 2 };
  const worst = Math.max(rank[harmonic], rank[tempo]);
  return { match, harmonic, jump, tempo, overall: worst === 0 ? "good" : worst === 1 ? "ok" : "bad" };
}

/** Score for "what could come next": lower is better. */
export function nextScore(from, cand) {
  const h = transitionHint(from, cand);
  const keyCost = { same: 0, adjacent: 0.5, relative: 0.8, boost: 2, diagonal: 2.5, clash: 6, unknown: 4 }[h.match];
  const tempoCost = h.jump ? Math.abs(h.jump.pct) / 2 : 4;
  return keyCost + tempoCost;
}

/** Candidates sorted best first after `from`. */
export function suggestNext(from, candidates) {
  if (!from) return [...candidates];
  return [...candidates].sort((x, y) => nextScore(from, x) - nextScore(from, y));
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// ── Live decks ──

/** The deck's tempo as it plays: the song's BPM moved by the speed fader. */
export function playingBpm(bpm, pct) {
  const b = Number(bpm);
  return b > 0 ? b * (1 + (Number(pct) || 0) / 100) : null;
}

/** The speed fader setting (percent) that plays `bpm` at `target`, held to ±range. */
export function matchPct(bpm, target, range = 8) {
  const b = Number(bpm);
  const t = Number(target);
  if (!(b > 0) || !(t > 0)) return 0;
  return clamp((t / b - 1) * 100, -range, range);
}

// The decks' tempos are aligned within this many BPM (the golden ring on
// both platters, djDecks.js), and stop being aligned only past the second:
// a speed fader dragged through the match does not make the ring blink.
export const ALIGN_ON_BPM = 0.1;
export const ALIGN_OFF_BPM = 0.2;

/**
 * How far apart two playing tempos are, in BPM, half and double time
 * counting as the same tempo (70 against 140 is 0): the smallest of
 * |a - b|, |2a - b| and |a - 2b|. Null when either is not known.
 */
export function tempoGap(bpmA, bpmB) {
  const a = Number(bpmA);
  const b = Number(bpmB);
  if (!(a > 0) || !(b > 0)) return null;
  return Math.min(Math.abs(a - b), Math.abs(2 * a - b), Math.abs(a - 2 * b));
}

/**
 * Whether two playing tempos are aligned, given whether they were: on at
 * ALIGN_ON_BPM or closer, off only past ALIGN_OFF_BPM, and in between it
 * stays as it was. Not aligned when either tempo is not known.
 */
export function tempoAligned(bpmA, bpmB, was = false) {
  const gap = tempoGap(bpmA, bpmB);
  if (gap === null) return false;
  // A hair of float error from the speed fader's percent is not a gap.
  if (gap <= ALIGN_ON_BPM + 1e-9) return true;
  if (gap > ALIGN_OFF_BPM + 1e-9) return false;
  return Boolean(was);
}

// The beats are lined up within this many ms of each other on the phase
// meter (the same 10 ms as its green, djDeckClock.PHASE_LINED_MS; the model
// test checks the two agree), and stop being lined up only past the second,
// so a reading that wobbles round 10 ms does not make the ring blink.
export const LINE_ON_MS = 10;
export const LINE_OFF_MS = 15;

/**
 * Whether the two decks' beats are matched, which the golden ring on both
 * discs and the bar's "Beats lined up" both mean. All of:
 *   - both decks playing (a paused deck is never lined up)
 *   - both with a beat grid
 *   - their tempos aligned (tempoAligned: 0.1 BPM on, 0.2 off, half and
 *     double time counting)
 *   - the phase meter's reading (smoothed, in ms) within LINE_ON_MS, until
 *     it is past LINE_OFF_MS
 * `was` is the last answer, for both hysteresis bands.
 *
 * `comparable` is whether a phase could be read at all (both playing, both
 * grids, a reading); without it there is no verdict on the beats, only on
 * the tempos.
 * @returns {{tempo: boolean, comparable: boolean, phase: boolean, lined: boolean}}
 */
export function beatMatch({ bpmA, bpmB, playingA, playingB, gridA, gridB, phaseMs, was = null }) {
  const tempo = tempoAligned(bpmA, bpmB, was?.tempo);
  const comparable = !!playingA && !!playingB && !!gridA && !!gridB && Number.isFinite(phaseMs);
  let phase = false;
  if (comparable) {
    const m = Math.abs(phaseMs);
    if (m <= LINE_ON_MS + 1e-9) phase = true;
    else if (m > LINE_OFF_MS + 1e-9) phase = false;
    else phase = !!(was?.comparable && was.phase);
  }
  return { tempo, comparable, phase, lined: tempo && phase };
}

/**
 * What the bar between the waveforms says, from beatMatch's answer and the
 * two decks' playing tempos: i18n keys and their values.
 *   - lined up: "Beats lined up", both at one tempo
 *   - both playing, phase read, not lined up: "Beats not lined up", with
 *     the tempos
 *   - no phase to read (a deck paused, a grid missing): the tempos only,
 *     "Same tempo, 101 BPM" or "Different tempos"; never a word on the beats
 * @returns {{lined: boolean, text: string, textArgs: object, sub: string, subArgs: object, a: number|null, b: number|null}}
 */
export function beatStatus(match, bpmA, bpmB) {
  const a = Number(bpmA) > 0 ? Math.round(bpmA * 10) / 10 : null;
  const b = Number(bpmB) > 0 ? Math.round(bpmB * 10) / 10 : null;
  const tempos = { a: a == null ? "-" : a.toFixed(1), b: b == null ? "-" : b.toFixed(1) };
  const bpm = a == null ? null : Number(a.toFixed(1));
  if (match?.lined) return { lined: true, text: "dj.dk.lined", textArgs: {}, sub: "dj.dk.linedSub", subArgs: { bpm }, a, b };
  if (match?.comparable) {
    return match.tempo
      ? { lined: false, text: "dj.dk.apart", textArgs: {}, sub: "dj.dk.linedSub", subArgs: { bpm }, a, b }
      : { lined: false, text: "dj.dk.apart", textArgs: {}, sub: "dj.dk.apartSub", subArgs: tempos, a, b };
  }
  if (a == null || b == null) return { lined: false, text: "dj.dk.apart", textArgs: {}, sub: "dj.dk.apartSub", subArgs: tempos, a, b };
  return match?.tempo
    ? { lined: false, text: "dj.dk.sameTempo", textArgs: { bpm }, sub: "dj.dk.apartSub", subArgs: tempos, a, b }
    : { lined: false, text: "dj.dk.diffTempo", textArgs: {}, sub: "dj.dk.apartSub", subArgs: tempos, a, b };
}

// Which library songs fit the decks, and Auto-mix's queue: djFit.js.

/**
 * Equal-power crossfader gains: x from -1 (all A) to 1 (all B).
 * @returns {{a: number, b: number}}
 */
export function crossfadeGains(x) {
  const p = (clamp(Number(x) || 0, -1, 1) + 1) / 2;
  return { a: Math.cos((p * Math.PI) / 2), b: Math.sin((p * Math.PI) / 2) };
}

// An EQ knob runs from -1 (the band off) through 0 (flat) to 1 (+6 dB).
export const EQ_CUT_DB = -26;
export const EQ_BOOST_DB = 6;

/** An EQ knob's value in dB; -Infinity at -1 (the band killed). */
export function eqDb(v) {
  const k = clamp(Number(v) || 0, -1, 1);
  if (k <= -1) return -Infinity;
  return k < 0 ? Math.abs(k) * EQ_CUT_DB : k * EQ_BOOST_DB;
}

/** An EQ knob's linear gain (0 when killed). */
export function eqGain(v) {
  const db = eqDb(v);
  return db === -Infinity ? 0 : 10 ** (db / 20);
}

// ── A deck's stems: mute and solo ──

/**
 * Which of a deck's stems are heard, as a mixing desk decides it. `parts` is
 * the deck's stem names; `on` each one's mute switch the other way round
 * (true: not muted, as the Parts chips keep it); `solo` each one's S. While
 * any stem is soloed, only the soloed stems are heard; with none soloed,
 * every stem that is not muted. A muted stem stays silent when it is soloed
 * too: mute is the last word, so clearing a solo never brings back a stem
 * that was switched off on purpose. A stem missing from `on` counts as on,
 * one missing from `solo` as not soloed.
 * @returns {Record<string, boolean>} true for each stem heard
 */
export function partsHeard(parts, on, solo) {
  const soloing = parts.some((p) => solo?.[p] === true);
  return Object.fromEntries(parts.map((p) => [p, on?.[p] !== false && (!soloing || solo?.[p] === true)]));
}

// A platter turns at 33 1/3 RPM: one turn is 1.8 seconds of song.
export const PLATTER_TURN_SEC = 1.8;

/** Seconds of song a platter turned by `radians` moves (negative backwards). */
export function jogSeconds(radians) {
  return ((Number(radians) || 0) / (2 * Math.PI)) * PLATTER_TURN_SEC;
}

/** The platter's angle in degrees at `sec` into the song. */
export function platterAngle(sec) {
  return (((Number(sec) || 0) / PLATTER_TURN_SEC) * 360) % 360;
}

// How long the disc takes to come up to speed, and to brake to a stop, in
// seconds: a steady push and a steady brake, so a stop ends instead of
// creeping on.
export const SPIN_START_SEC = 0.22;
export const SPIN_STOP_SEC = 0.35;
// A position change bigger than playing explains is a jump (a seek, Cue,
// a loop pass, a jump point): the disc jumps with it.
const SPIN_JUMP_SEC = 0.25;

/**
 * One frame of the disc. The disc turns with the song: a second of song
 * is 360 / PLATTER_TURN_SEC degrees (33 1/3 rpm at 1x), so a deck at 1.08x
 * turns 8% faster, and the position is the one the strips are drawn from.
 * Starting, it comes up to speed (`ease` rises to 1 over SPIN_START_SEC);
 * stopping, it brakes from the speed it had to a stop in SPIN_STOP_SEC,
 * slowing evenly, and is then still. A jump moves it
 * at once, and while stopped a drag on it moves it with the hand.
 *
 * @param {{angle:number, ease:number, speed:number, pos:number|null}} s
 *   the last frame's state (start from {angle: 0, ease: 0, speed: 0, pos: null})
 * @param {{dt:number, pos:number, playing:boolean, rate:number}} f
 * @returns the next state; `angle` in degrees, 0 to 360
 */
export function spinStep(s, { dt, pos, playing, rate }) {
  const turn = 360 / PLATTER_TURN_SEC;
  const step = Math.max(0, Math.min(0.1, Number(dt) || 0));
  const r = Number(rate) > 0 ? Number(rate) : 1;
  const moved = s.pos === null ? 0 : pos - s.pos;
  let { angle, ease, speed } = s;
  ease = playing ? Math.min(1, ease + step / SPIN_START_SEC) : Math.max(0, ease - step / SPIN_STOP_SEC);
  if (playing) speed = turn * r;
  const jumped = moved < -0.02 || moved > r * step + SPIN_JUMP_SEC;
  if (jumped || (!playing && moved !== 0)) angle += moved * turn;
  else if (playing) angle += moved * turn * ease;
  else angle += speed * ease * step;
  angle = ((angle % 360) + 360) % 360;
  return { angle, ease, speed, pos };
}

/**
 * Seconds of real time until a fade of `bars` bars has to start so it ends
 * with the deck's song: what is left of the song at its playing speed, less
 * the fade's length. Never below 0.
 */
export function fadeCountdown({ duration, pos, bpm, pct }, bars) {
  const rate = 1 + (Number(pct) || 0) / 100;
  const left = Math.max(0, (Number(duration) || 0) - (Number(pos) || 0)) / rate;
  const play = playingBpm(bpm, pct);
  return Math.max(0, left - (play ? barsToSec(bars, play) : 0));
}

/** "4:02.6": minutes, seconds and tenths, for the platter. */
export function fmtTenths(sec) {
  const tenths = Math.max(0, Math.floor((Number(sec) || 0) * 10 + 1e-6));
  const m = Math.floor(tenths / 600);
  const s = Math.floor(tenths / 10) % 60;
  return `${m}:${String(s).padStart(2, "0")}.${tenths % 10}`;
}

/** "00:00" or "1:02:05" for the recording clock. */
export function fmtRecClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// ── Layout of the set ──

export const BEATS_PER_BAR = 4;

/** Seconds that `bars` bars last at `bpm`. */
export function barsToSec(bars, bpm, beatsPerBar = BEATS_PER_BAR) {
  return bpm > 0 ? (bars * beatsPerBar * 60) / bpm : 0;
}

// The tempo a song without one is laid out at.
export const FALLBACK_BPM = 120;

// Where each song sits in the set, its tempo over time and each join's
// times are the set's plan: djPlan.js.

// ── Transitions ──
//
// Each join of the set has a length in bars and a style. A join belongs to
// the song it brings in: a song moved keeps how it comes in. Auto-mix plays
// the join the Playlist and Timeline show (joinFor), and every style is one
// the live decks play (blendPlan): the crossfader and the songs' own stems.

export const JOIN_BARS = Object.freeze([4, 8, 16, 32]);
export const JOIN_STYLES = Object.freeze(["blend", "bassSwap", "vocalsOut", "drumsOut", "cut"]);
export const DEFAULT_JOIN = Object.freeze({ bars: 16, style: "blend" });

// The longest a song can be, in seconds, for a join's outAt and inFrom
// (app/api/dj.py JOIN_POINT_MAX): a day.
export const JOIN_POINT_MAX = 86400;

// A Free length (the Timeline's overlap edge): `beats` of the outgoing song
// for a join that glides, `ms` for a cut (any length, not on the beat).
// The limits are the server's (app/api/dj.py JOIN_BEATS_MAX, JOIN_MS_MAX):
// 64 bars, and five minutes.
export const JOIN_BEATS_MAX = 256;
export const JOIN_MS_MAX = 300000;

// A join's two fades, as fractions of its overlap (in its beats): where the
// playing song's fade-out starts (`fadeOut`) and where the next song's
// fade-in ends (`fadeIn`), and the curve both follow. Only the styles that
// move the crossfader evenly have them; a bass swap keeps its fixed swap,
// and a cut has no overlap. The default (0, 1, equal power) is the even
// crossfade every join had before them. A fade-out that starts at the very
// end, or a fade-in that ends at the very start, would be a jump: each
// keeps FADE_MIN of the overlap.
export const JOIN_CURVES = Object.freeze(["linear", "smooth", "power"]);
export const FADE_STYLES = Object.freeze(["blend", "vocalsOut", "drumsOut"]);
export const DEFAULT_FADE = Object.freeze({ fadeOut: 0, fadeIn: 1, curve: "power" });
export const FADE_MIN = 0.05;

const point = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= JOIN_POINT_MAX ? Math.round(v * 1000) / 1000 : null);
const intIn = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
const share = (v, lo, hi) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 1000) / 1000 : null);

/**
 * A join with only what the decks can play: an unknown length or style is
 * the default's. Its preparation is kept when it is usable:
 *   - outAt: where in the outgoing song the transition starts (seconds),
 *     with outFor, the outgoing song it was set for: a song moved or taken
 *     out puts another song before this one, and an outAt set for the old
 *     one means nothing in the new (djPlan.planJoin uses it only when
 *     outFor is the song before).
 *   - inFrom: where in this song it starts (seconds).
 *   - beats (1 to JOIN_BEATS_MAX) or ms (0 to JOIN_MS_MAX): a Free length,
 *     in place of `bars` (ms for a cut, beats for the others).
 *   - fadeOut, fadeIn (fractions of the overlap) and curve: the fades.
 * A missing or unusable one, or one at its default, is left out (djPlan
 * puts the default there).
 */
export function cleanJoin(j) {
  const bars = JOIN_BARS.includes(j?.bars) ? j.bars : DEFAULT_JOIN.bars;
  const style = JOIN_STYLES.includes(j?.style) ? j.style : DEFAULT_JOIN.style;
  const out = { bars, style };
  const outAt = point(j?.outAt);
  if (outAt !== null && typeof j?.outFor === "string" && j.outFor) {
    out.outAt = outAt;
    out.outFor = j.outFor;
  }
  const inFrom = point(j?.inFrom);
  if (inFrom !== null) out.inFrom = inFrom;
  const beats = intIn(j?.beats, 1, JOIN_BEATS_MAX);
  if (beats !== null) out.beats = beats;
  const ms = intIn(j?.ms, 0, JOIN_MS_MAX);
  if (ms !== null) out.ms = ms;
  const fadeOut = share(j?.fadeOut, 0, 1 - FADE_MIN);
  if (fadeOut !== null && fadeOut !== DEFAULT_FADE.fadeOut) out.fadeOut = fadeOut;
  const fadeIn = share(j?.fadeIn, FADE_MIN, 1);
  if (fadeIn !== null && fadeIn !== DEFAULT_FADE.fadeIn) out.fadeIn = fadeIn;
  if (JOIN_CURVES.includes(j?.curve) && j.curve !== DEFAULT_FADE.curve) out.curve = j.curve;
  return out;
}

// Every field of a clean join, for comparing two.
const JOIN_KEYS = ["bars", "style", "outAt", "outFor", "inFrom", "beats", "ms", "fadeOut", "fadeIn", "curve"];

/** Whether a join is the default one with nothing prepared (not stored). */
export function isDefaultJoin(j) {
  return sameJoin(j, DEFAULT_JOIN);
}

/** Whether two joins are the same, as cleanJoin reads them. */
export function sameJoin(a, b) {
  const x = cleanJoin(a);
  const y = cleanJoin(b);
  return JOIN_KEYS.every((k) => x[k] === y[k]);
}

/**
 * Whether a join has a Free length: `ms` for a cut, `beats` for the
 * others (the field of the other kind is kept but not used).
 */
export function isFreeJoin(j) {
  const c = cleanJoin(j);
  return c.style === "cut" ? c.ms !== undefined : c.beats !== undefined;
}

/**
 * The fades a join plays with ({fadeOut, fadeIn, curve}), or null for a
 * style that has none (a bass swap, a cut).
 */
export function joinFade(j) {
  const c = cleanJoin(j);
  if (!FADE_STYLES.includes(c.style)) return null;
  return { fadeOut: c.fadeOut ?? DEFAULT_FADE.fadeOut, fadeIn: c.fadeIn ?? DEFAULT_FADE.fadeIn, curve: c.curve ?? DEFAULT_FADE.curve };
}

/** A fade's shape at `p` (0 to 1) for a linear or smooth (S) curve: 0 to 1. */
function fadeShape(curve, p) {
  return curve === "smooth" ? p * p * (3 - 2 * p) : p;
}

/**
 * Each song's own crossfader travel `f` of the way through a join (0 to 1,
 * in its beats) with fade `fade` (joinFade): xOut for the playing song,
 * xIn for the next one, each 0 to 1, read through the equal-power
 * crossfader (crossfadeGains) as each song's gain. The playing song's
 * travel holds at 0 until fadeOut, the next song's reaches 1 at fadeIn.
 * Equal power moves each travel evenly; linear and smooth set the travel
 * that gives a gain on a straight line or an S. With the default fade both
 * travels are `f` itself, bit for bit: the even crossfade.
 * @returns {{xOut: number, xIn: number}}
 */
export function fadeTravel(fade, f) {
  const p = Math.min(1, Math.max(0, Number(f) || 0));
  const d = fade || DEFAULT_FADE;
  const u = Math.min(1, p / d.fadeIn);
  const v = Math.max(0, (p - d.fadeOut) / (1 - d.fadeOut));
  if (d.curve === "power") return { xOut: v, xIn: u };
  // A gain g on the incoming side is sin(x pi/2), on the outgoing cos(x pi/2).
  const k = 2 / Math.PI;
  return { xOut: k * Math.acos(Math.min(1, Math.max(-1, 1 - fadeShape(d.curve, v)))), xIn: k * Math.asin(Math.min(1, Math.max(-1, fadeShape(d.curve, u)))) };
}

/** Each song's gain `f` of the way through a join with fade `fade`, 0 to 1 (for drawing). */
export function fadeGains(fade, f) {
  const x = fadeTravel(fade, f);
  return { out: Math.cos((x.xOut * Math.PI) / 2), in: Math.sin((x.xIn * Math.PI) / 2) };
}

/** How song `id` comes in: its join, from the set's joins by song id. */
export function joinInto(joins, id) {
  return cleanJoin(joins?.[id]);
}

/** The joins between neighbours in order: joins[i] is how song i + 1 comes in. */
export function joinsOf(ids, joins) {
  return ids.slice(1).map((id) => joinInto(joins, id));
}

/**
 * The join Auto-mix plays from `outId` into `inId`: the set's own when the
 * two are neighbours in it, in that order (the join the Playlist and the
 * Timeline show there); otherwise (a song put on a deck by hand) the default.
 */
export function joinFor(ids, joins, outId, inId) {
  const i = ids.indexOf(outId);
  return i >= 0 && ids[i + 1] === inId ? joinInto(joins, inId) : { ...DEFAULT_JOIN };
}

/**
 * Where a blend stands `f` of the way through (0 to 1): how far the
 * crossfader has moved towards the incoming deck (0 to 1), and which stems
 * of each deck are silenced.
 *   blend      the crossfader moves evenly.
 *   bassSwap   the crossfader moves evenly; the incoming bass is silent
 *              until halfway, then the outgoing bass is.
 *   vocalsOut  the crossfader moves evenly; the outgoing vocals go silent
 *              as the blend starts.
 *   drumsOut   the same with the outgoing drums.
 *   cut        the crossfader stays on the outgoing deck, then jumps over
 *              at the end.
 * @returns {{x: number, outMuted: string[], inMuted: string[]}}
 */
export function blendPlan(style, f) {
  const p = Math.min(1, Math.max(0, Number(f) || 0));
  switch (style) {
    case "bassSwap":
      return p < 0.5 ? { x: p, outMuted: [], inMuted: ["bass"] } : { x: p, outMuted: ["bass"], inMuted: [] };
    case "vocalsOut":
      return { x: p, outMuted: ["vocals"], inMuted: [] };
    case "drumsOut":
      return { x: p, outMuted: ["drums"], inMuted: [] };
    case "cut":
      return { x: p >= 1 ? 1 : 0, outMuted: [], inMuted: [] };
    default:
      return { x: p, outMuted: [], inMuted: [] };
  }
}

/**
 * The song Auto-mix brings in next. When the outgoing song is in the set,
 * the one after it (null at the end). Otherwise the set's first song that
 * is on no deck. `onDeck` is the ids on the decks now.
 */
export function nextInSet(ids, outId, onDeck = []) {
  const i = outId == null ? -1 : ids.indexOf(outId);
  if (i >= 0) return ids[i + 1] ?? null;
  return ids.find((id) => !onDeck.includes(id)) ?? null;
}

// ── The set's edits ──
// The set is {songs: [ids in play order], joins: {id: {bars, style}}}. Each
// edit returns a copy; a song is in the set once.

const songsOf = (s) => (Array.isArray(s?.songs) ? s.songs : []);
const joinsMap = (s) => (s?.joins && typeof s.joins === "object" ? s.joins : {});

/**
 * `id` right after `after` (first when `after` is null; last when `after`
 * is not in the set), taken out of wherever it was. Kept as "after that
 * song" rather than an index, so the edit means the same laid on a set
 * another tab changed meanwhile.
 */
export function setPlace(state, id, after) {
  const rest = songsOf(state).filter((x) => x !== id);
  let songs;
  if (after === null) songs = [id, ...rest];
  else {
    const i = rest.indexOf(after);
    songs = i < 0 ? [...rest, id] : [...rest.slice(0, i + 1), id, ...rest.slice(i + 1)];
  }
  return { songs, joins: { ...joinsMap(state) } };
}

/** `id` last, taken out of wherever it was. */
export function setAppend(state, id) {
  return { songs: [...songsOf(state).filter((x) => x !== id), id], joins: { ...joinsMap(state) } };
}

/** The set without `id`, and without how it came in. */
export function setRemove(state, id) {
  const joins = { ...joinsMap(state) };
  delete joins[id];
  return { songs: songsOf(state).filter((x) => x !== id), joins };
}

/** How `id` comes in, changed; the default is not stored. A song not in the set: no change. */
export function setJoin(state, id, join) {
  const songs = songsOf(state);
  const joins = { ...joinsMap(state) };
  if (!songs.includes(id)) return { songs: [...songs], joins };
  const j = cleanJoin(join);
  if (isDefaultJoin(j)) delete joins[id];
  else joins[id] = j;
  return { songs: [...songs], joins };
}

/**
 * Where `id` goes to land at `index` among the songs shown (`shown`: the
 * set's songs that can play now, in order): {after} for setPlace, or
 * {last: true} for setAppend. `index` counts the shown songs without `id`.
 */
export function placeAt(shown, id, index) {
  const rest = shown.filter((x) => x !== id);
  const at = Math.max(0, Math.min(rest.length, Number.isInteger(index) ? index : rest.length));
  if (at >= rest.length) return { last: true };
  return { after: at === 0 ? null : rest[at - 1] };
}

/**
 * The selected song after the set changed: the same song wherever it went;
 * when it left, the song now in its place (the last one when it was last).
 * @returns {{index: number, id: string|null}}
 */
export function keepSelection(ids, selId, oldIndex) {
  const i = selId == null ? -1 : ids.indexOf(selId);
  if (i >= 0) return { index: i, id: selId };
  if (!ids.length) return { index: 0, id: null };
  const at = Math.max(0, Math.min(ids.length - 1, Number(oldIndex) || 0));
  return { index: at, id: ids[at] };
}

// ── Time and cue sheets ──

/** "3:07" or "1:02:05". */
export function fmtClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

/** A percentage with its sign: "+2.4", "−1.0" (a real minus), "±0.0". */
export function fmtPct(pct) {
  const r = Math.round((Number(pct) || 0) * 10) / 10;
  return `${r > 0 ? "+" : r < 0 ? "−" : "±"}${Math.abs(r).toFixed(1)}`;
}

/** A cue sheet INDEX time: minutes, seconds and frames (75 a second). */
export function cueTime(sec) {
  const frames = Math.max(0, Math.round((Number(sec) || 0) * 75));
  const m = Math.floor(frames / (75 * 60));
  const s = Math.floor(frames / 75) % 60;
  const f = frames % 75;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}:${String(f).padStart(2, "0")}`;
}

/**
 * Where a track is marked in a cue sheet or chapter list: the middle of the
 * transition into it (where it takes over), 0 for the first.
 */
export function markTimes(layout) {
  return layout.items.map((it, i) => (i === 0 ? 0 : it.start + it.overlapIn / 2));
}

const cueQuote = (s) => `"${String(s ?? "").replace(/"/g, "'")}"`;

/**
 * A cue sheet's FILE type for the rendered file, by its extension: MP3 for
 * an MP3; WAVE for a WAV and for FLAC, as cue sheet readers expect (the
 * format has no FLAC type).
 */
export function cueFileType(file) {
  return /\.mp3$/i.test(String(file ?? "")) ? "MP3" : "WAVE";
}

/** A CUE sheet for the rendered file. */
export function cueSheet({ title, performer, file, tracks, layout }) {
  const marks = markTimes(layout);
  const lines = [`PERFORMER ${cueQuote(performer)}`, `TITLE ${cueQuote(title)}`, `FILE ${cueQuote(file)} ${cueFileType(file)}`];
  tracks.forEach((tr, i) => {
    lines.push(`  TRACK ${String(i + 1).padStart(2, "0")} AUDIO`);
    lines.push(`    TITLE ${cueQuote(tr.title)}`);
    if (tr.artist) lines.push(`    PERFORMER ${cueQuote(tr.artist)}`);
    lines.push(`    INDEX 01 ${cueTime(marks[i])}`);
  });
  return lines.join("\n") + "\n";
}

/** A plain track list with times, which also works as video chapters. */
export function trackList({ tracks, layout }) {
  const marks = markTimes(layout);
  return tracks.map((tr, i) => `${fmtClock(marks[i])} ${tr.artist ? `${tr.artist} - ` : ""}${tr.title}`).join("\n") + "\n";
}
