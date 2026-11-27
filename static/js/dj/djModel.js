// DJ Mode (preview mockup): the rules behind a set, as pure functions.
//
// No DOM, no fetch and no imports, so tests/js/dj-model.test.mjs runs it in
// node. Everything the views draw is derived from these: the Camelot code of
// a key, how well two neighbours fit (key and tempo), where each track sits
// in the mix, the envelopes (volume, per-stem, tempo) and the cue sheet.
//
// A real implementation keeps these rules; only the data behind them
// changes (djData.js holds the mockup's invented part).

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

/**
 * Whether the two decks' beats line up: both tempos known and the same to
 * the tenth of a BPM shown on the decks.
 * @returns {{lined: boolean, a: number|null, b: number|null}}
 */
export function beatStatus(bpmA, bpmB) {
  const a = Number(bpmA) > 0 ? Math.round(bpmA * 10) / 10 : null;
  const b = Number(bpmB) > 0 ? Math.round(bpmB * 10) / 10 : null;
  return { lined: a != null && b != null && a === b, a, b };
}

/**
 * What a library song goes with, given what the decks are playing: "both",
 * "afterA", "afterB" (key and tempo fit that deck), else why not: "faster",
 * "slower" (more than the speed fader reaches), "clash" (the keys), or
 * "unknown" (a key or tempo is missing). Each deck is {bpm, key} as it plays,
 * or null when empty. The reason given is the one against the deck closest
 * in tempo. The level colours it: "good" for both decks or a close fit,
 * "ok" for a fit that needs a bigger tempo or key step, "bad" for a reason
 * against, "unknown".
 * @returns {{kind: string, level: "good"|"ok"|"bad"|"unknown"}}
 */
export function goesWith(track, deckA, deckB) {
  const judge = (deck) => {
    if (!deck) return null;
    const hint = transitionHint(deck, track);
    let reason = "fits";
    if (hint.tempo === "bad") reason = hint.jump.pct > 0 ? "faster" : "slower";
    else if (hint.harmonic === "bad") reason = "clash";
    else if (hint.tempo === "unknown" || hint.harmonic === "unknown") reason = "unknown";
    return { reason, level: hint.overall, far: hint.jump ? Math.abs(hint.jump.pct) : Infinity };
  };
  const a = judge(deckA);
  const b = judge(deckB);
  if (!a && !b) return { kind: "unknown", level: "unknown" };
  const fitsA = a?.reason === "fits";
  const fitsB = b?.reason === "fits";
  if (fitsA && fitsB) return { kind: "both", level: "good" };
  if (fitsA) return { kind: "afterA", level: a.level };
  if (fitsB) return { kind: "afterB", level: b.level };
  const near = !a ? b : !b ? a : a.far <= b.far ? a : b;
  return { kind: near.reason, level: near.reason === "unknown" ? "unknown" : "bad" };
}

/** Sort order for "Fits now": songs that fit first, clashes last. */
export const GOES_RANK = Object.freeze({ both: 0, afterA: 1, afterB: 1, slower: 2, faster: 2, clash: 3, unknown: 4 });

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

// ── Lists ──

/** A copy of `list` with the item at `from` moved to `to`. */
export function moveItem(list, from, to) {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const dest = Math.max(0, Math.min(out.length - 1, to));
  const [item] = out.splice(from, 1);
  out.splice(dest, 0, item);
  return out;
}

// ── Layout of the mix ──

export const BEATS_PER_BAR = 4;

/** Seconds that `bars` bars last at `bpm`. */
export function barsToSec(bars, bpm, beatsPerBar = BEATS_PER_BAR) {
  return bpm > 0 ? (bars * beatsPerBar * 60) / bpm : 0;
}

/**
 * Where each track plays in the mix.
 *
 * Each track is time-stretched to the set tempo where it starts, so its
 * length in the mix is its own length times its BPM over the mix BPM. The
 * next track starts the transition's length in bars before this one ends.
 * An overlap never takes more than half of either track.
 *
 * `tempoAt(fraction)` reads the tempo curve (fraction 0 to 1 of the mix).
 * The curve is in mix time and the mix length depends on the tempo, so the
 * layout runs twice: the second pass reads the curve against the first
 * pass's length.
 *
 * @returns {{items: Array<{start:number,end:number,mixBpm:number,rate:number,overlapIn:number,overlapOut:number}>, total:number}}
 */
export function layoutSet(tracks, transitions, tempoAt) {
  let total = tracks.reduce((s, tr) => s + (tr.duration || 0), 0) || 1;
  let out = null;
  for (let pass = 0; pass < 2; pass++) {
    const items = [];
    let start = 0;
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i];
      const own = tr.bpm > 0 ? tr.bpm : 120;
      const curve = tempoAt ? tempoAt(Math.min(1, start / total)) : null;
      const mixBpm = curve > 0 ? curve : own;
      const rate = mixBpm / own;
      const len = (tr.duration || 0) / rate;
      const item = { start, end: start + len, mixBpm, rate, overlapIn: items.length ? items[items.length - 1].overlapOut : 0, overlapOut: 0 };
      items.push(item);
      if (i < tracks.length - 1) {
        const nextLen = (tracks[i + 1].duration || 0) / rate;
        const bars = transitions[i]?.bars ?? 16;
        const overlap = Math.min(barsToSec(bars, mixBpm), len / 2, nextLen / 2);
        item.overlapOut = overlap;
        start = item.end - overlap;
      }
    }
    total = items.length ? items[items.length - 1].end : 0;
    out = { items, total };
  }
  return out;
}

// ── Envelopes ──
// An envelope is a list of points {x, v}, x from 0 to 1 across what it
// belongs to (a track, a transition, the mix), v from lo to hi.

/** The envelope's value at x, linear between points. */
export function envValue(points, x) {
  if (!points?.length) return 1;
  if (x <= points[0].x) return points[0].v;
  for (let i = 1; i < points.length; i++) {
    const p = points[i - 1];
    const q = points[i];
    if (x <= q.x) return q.x === p.x ? q.v : p.v + ((q.v - p.v) * (x - p.x)) / (q.x - p.x);
  }
  return points[points.length - 1].v;
}

const EPS = 0.002;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * A copy with point i moved to (x, v): x stays between its neighbours, and
 * the first and last points stay at the ends (only their value moves).
 */
export function envMove(points, i, x, v, { lo = 0, hi = 1 } = {}) {
  const out = points.map((p) => ({ ...p }));
  if (!out[i]) return out;
  const last = out.length - 1;
  let nx = x;
  if (i === 0) nx = out[0].x;
  else if (i === last) nx = out[last].x;
  else nx = clamp(x, out[i - 1].x + EPS, out[i + 1].x - EPS);
  out[i] = { x: nx, v: clamp(v, lo, hi) };
  return out;
}

/** A copy with a point added at x, on the line (v omitted) or at v. */
export function envAdd(points, x, v, { lo = 0, hi = 1 } = {}) {
  const nx = clamp(x, 0, 1);
  const nv = clamp(v ?? envValue(points, nx), lo, hi);
  const out = points.map((p) => ({ ...p }));
  // Never before the first point or after the last, never on a neighbour.
  const index = out.findIndex((p) => p.x > nx);
  if (index <= 0) return { points: out, index: -1 };
  if (Math.abs(out[index - 1].x - nx) < EPS * 2 || Math.abs(out[index].x - nx) < EPS * 2) return { points: out, index: -1 };
  out.splice(index, 0, { x: nx, v: nv });
  return { points: out, index };
}

/** A copy with point i removed. The two end points stay. */
export function envRemove(points, i) {
  if (i <= 0 || i >= points.length - 1) return points.map((p) => ({ ...p }));
  return points.filter((_, j) => j !== i).map((p) => ({ ...p }));
}

// ── Stems ──

export const TRANSITION_STEMS = Object.freeze(["drums", "bass", "vocals", "other"]);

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

/** A CUE sheet for the rendered file. */
export function cueSheet({ title, performer, file, tracks, layout }) {
  const marks = markTimes(layout);
  const lines = [`PERFORMER ${cueQuote(performer)}`, `TITLE ${cueQuote(title)}`, `FILE ${cueQuote(file)} WAVE`];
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

/**
 * The song search's groups, in the order shown: the library's songs that
 * match first, then the online results (only while online search is on), and
 * last the imports started from an earlier search that are no longer among
 * the online results, so their progress stays in sight.
 *
 * An online result the library already has (its link is a song's source) is
 * left out: it is among the library's songs. A result being imported carries
 * its import. An import that has finished is a library song, not an import.
 * @param {{local: object[], online: object[]|null, imports: Map<string, object>, librarySources: Set<string>}} s
 *   `online` is null while online search is off or has nothing to show;
 *   `imports` maps a result's link to its import ({phase, ...}).
 * @returns {{kind: "local"|"online"|"importing", rows: object[]}[]} only the groups with rows
 */
export function songSearchGroups({ local, online, imports, librarySources }) {
  const groups = [{ kind: "local", rows: local || [] }];
  const shown = new Set();
  if (online) {
    const rows = [];
    for (const item of online) {
      const url = item?.url;
      if (!url || shown.has(url) || librarySources?.has(url)) continue;
      shown.add(url);
      rows.push({ item, import: imports?.get(url) || null });
    }
    groups.push({ kind: "online", rows });
  }
  const waiting = [];
  for (const [url, imp] of imports || []) {
    if (shown.has(url) || imp.phase === "done") continue;
    waiting.push({ item: imp.item, import: imp });
  }
  groups.push({ kind: "importing", rows: waiting });
  return groups.filter((g) => g.rows.length);
}
