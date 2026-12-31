// The bar model behind the timeline's Bars ruler (#1427), kept apart from
// transport.js so it can be tested without a DOM (the same reason rulerTicks.js
// and loopSnap.js are modules of their own).
//
// Everything here is a pure function of the grid it is handed. Nothing is
// cached between calls, so a grid the person has just edited, or the grid of
// the next song, is what the next call reads.
//
// `beats` is the grid's beat times in seconds, strictly increasing. `bars` is
// the grid's bar marks, `[{ beat: index, beats_per_bar: n }]`, the shape
// beatgrid.js keeps: a mark is written only where the bar length changes.
//
// ONE definition of a bar number, shared with the editor canvas and with the
// loop Snap (loopSnap.js):
//   1. A mark starts a bar at its beat. Inside a mark's stretch a new bar
//      starts every `beats_per_bar` beats. The next mark always starts a bar,
//      so a partial bar before it counts as one bar.
//   2. Bar 1 is the first mark's beat. Beats before it are an unnumbered
//      pickup or intro, and no number is guessed backwards.
//   3. After the last beat there is no number.
//   4. A grid with no usable mark has no bars. Nothing assumes 4/4.

// Most marks (bar lines plus beat ticks) the ruler will ever draw. The step
// goes up, and the beat ticks go, until the count fits, so an hour-long import
// at 10x cannot create more elements than this. Not yet measured on a long
// song while dragging a beat in Grid: raise it only with a measurement.
export const MAX_RULER_MARKS = 600;

// Spacing the ruler will not go below, in pixels. A label is a bare number, so
// 48 px keeps "128" and its neighbour apart; a bar line closer than 6 px is a
// smear; a beat tick closer than 10 px is noise.
export const BAR_LABEL_MIN_PX = 48;
export const BAR_LINE_MIN_PX = 6;
export const BEAT_TICK_MIN_PX = 10;

export const RULER_UNITS = ["time", "bars"];

/** The saved unit, or "time" for anything that is not a known unit. */
export function normalizeRulerUnit(v) {
  return v === "bars" ? "bars" : "time";
}

/**
 * The marks that can start a bar: an integer beat index >= 0 and an integer
 * beats_per_bar >= 1, sorted by beat. A malformed one is dropped, and so is an
 * earlier mark on the same beat. No marks left means no bars: there is no 4/4
 * default.
 */
export function usableBarMarks(bars) {
  const ok = (Array.isArray(bars) ? bars : []).filter(
    (b) => Number.isInteger(b?.beat) && b.beat >= 0
      && Number.isInteger(b.beats_per_bar) && b.beats_per_bar >= 1,
  );
  ok.sort((a, b) => a.beat - b.beat);
  return ok.filter((m, i) => i + 1 === ok.length || ok[i + 1].beat !== m.beat);
}

/** True when `beats` is a list of at least two finite, strictly increasing times. */
export function usableBeats(beats) {
  if (!Array.isArray(beats) || beats.length < 2) return false;
  for (let i = 0; i < beats.length; i++) {
    if (typeof beats[i] !== "number" || !Number.isFinite(beats[i])) return false;
    if (i > 0 && !(beats[i] > beats[i - 1])) return false;
  }
  return true;
}

/**
 * Why the Bars ruler can or cannot be shown for this grid: "noGrid" (fewer than
 * two usable beats), "noBars" (a grid, but no bar mark that lands on it) or
 * "ok". The button's tooltip is chosen from this.
 */
export function rulerAvailability({ beats, bars } = {}) {
  if (!usableBeats(beats)) return "noGrid";
  const marks = usableBarMarks(bars).filter((m) => m.beat < beats.length);
  return marks.length ? "ok" : "noBars";
}

/**
 * Where each bar begins: `[{ beat: index, bar: number }]`, bar numbers from 1.
 * Marks at or past `beatCount` are ignored.
 */
export function barStarts(beatCount, bars) {
  const marks = usableBarMarks(bars).filter((m) => m.beat < beatCount);
  const starts = [];
  let bar = 1;
  for (let m = 0; m < marks.length; m++) {
    const end = m + 1 < marks.length ? marks[m + 1].beat : beatCount;
    for (let i = marks[m].beat; i < end; i += marks[m].beats_per_bar) {
      starts.push({ beat: i, bar: bar++ });
    }
  }
  return starts;
}

/**
 * The grid read as bars: `{ beats, starts, maxBeatsPerBar }`, or null when the grid has no
 * bars to show (see rulerAvailability).
 */
export function buildBarModel(beats, bars) {
  if (rulerAvailability({ beats, bars }) !== "ok") return null;
  const marks = usableBarMarks(bars).filter((m) => m.beat < beats.length);
  return {
    beats,
    starts: barStarts(beats.length, bars),
    // The most beats a bar holds, so a readout can be sized for its widest "beat" number.
    maxBeatsPerBar: Math.max(...marks.map((m) => m.beats_per_bar)),
  };
}

// Index i of the beat holding t: beats[i] <= t, or -1 when t is before the first.
function beatIndexAt(beats, t) {
  if (t < beats[0]) return -1;
  let lo = 0;
  let hi = beats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (beats[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The bar and the beat in it (both from 1) the time `t` falls in, or null:
 * before bar 1, after the last beat, or no model.
 */
export function positionAt(model, t) {
  if (!model || !Number.isFinite(t)) return null;
  const { beats, starts } = model;
  if (t > beats[beats.length - 1]) return null;
  const i = beatIndexAt(beats, t);
  if (i < 0 || i < starts[0].beat) return null;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid].beat <= i) lo = mid;
    else hi = mid - 1;
  }
  return { bar: starts[lo].bar, beat: i - starts[lo].beat + 1 };
}

function median(values) {
  if (!values.length) return 0;
  const s = values.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The unit the ruler is drawn in: "bars" only when it was asked for and can be. */
export function rulerMode({ unit, availability }) {
  return normalizeRulerUnit(unit) === "bars" && availability === "ok" ? "bars" : "time";
}

/**
 * What the Bars ruler draws for a track `durationSec` long laid out over
 * `widthPx` pixels.
 *
 *   barLines   [{ time, bar, label }]  `label` marks the ones that get a number
 *   beatTicks  [time]                  short ticks, only when beats are far apart
 *   labelStep, lineStep                every n-th bar is numbered / drawn
 *   signature                          changes whenever the drawing would
 *
 * Labels sit on bars where (bar - 1) % labelStep === 0 (1, 5, 9 for 4), the
 * usual DAW convention. The steps double (1, 2, 4, 8, ...) from the median bar
 * width, and a label is also skipped when it would sit closer than
 * BAR_LABEL_MIN_PX to the one before, which covers a fast or irregular stretch.
 * Never more than MAX_RULER_MARKS marks in total.
 */
export function planRuler({ durationSec, widthPx, model }) {
  const empty = { barLines: [], beatTicks: [], labelStep: 1, lineStep: 1, signature: "bars|empty" };
  if (!model || !(durationSec > 0)) return empty;
  const { beats, starts } = model;
  const pxPerSec = widthPx > 0 ? widthPx / durationSec : 0;

  const beatSec = median(beats.slice(1).map((b, i) => b - beats[i]));
  const barGaps = starts.slice(1).map((s, i) => beats[s.beat] - beats[starts[i].beat]);
  const barSec = barGaps.length ? median(barGaps) : beatSec * Math.max(1, beats.length - starts[0].beat);
  const barPx = barSec * pxPerSec;
  const beatPx = beatSec * pxPerSec;

  // Unknown width (the ruler has no box yet): start at 1, the cap still holds.
  let lineStep = 1;
  let labelStep = 1;
  if (barPx > 0) {
    while (lineStep * barPx < BAR_LINE_MIN_PX) lineStep *= 2;
    while (labelStep * barPx < BAR_LABEL_MIN_PX) labelStep *= 2;
  }
  let showBeats = beatPx >= BEAT_TICK_MIN_PX;

  const inside = starts.filter((s) => beats[s.beat] <= durationSec);
  const beatCount = () => (showBeats && lineStep === 1
    ? beats.filter((b, i) => i >= starts[0].beat && b <= durationSec).length
    : 0);
  const lineCount = () => inside.reduce((n, s) => n + ((s.bar - 1) % lineStep === 0 ? 1 : 0), 0);

  while (lineCount() > MAX_RULER_MARKS) {
    lineStep *= 2;
    if (labelStep < lineStep) labelStep = lineStep;
  }
  if (labelStep < lineStep) labelStep = lineStep;
  if (lineCount() + beatCount() > MAX_RULER_MARKS) showBeats = false;
  const withBeats = showBeats && lineStep === 1;

  const barLines = [];
  let lastLabelPx = -Infinity;
  for (const s of inside) {
    if ((s.bar - 1) % lineStep !== 0) continue;
    const time = beats[s.beat];
    let label = (s.bar - 1) % labelStep === 0;
    if (label && pxPerSec > 0 && time * pxPerSec - lastLabelPx < BAR_LABEL_MIN_PX) label = false;
    if (label) lastLabelPx = time * pxPerSec;
    barLines.push({ time, bar: s.bar, label });
  }

  const beatTicks = [];
  if (withBeats) {
    const barTimes = new Set(inside.map((s) => beats[s.beat]));
    for (let i = starts[0].beat; i < beats.length; i++) {
      if (beats[i] > durationSec) break;
      if (!barTimes.has(beats[i])) beatTicks.push(beats[i]);
    }
  }

  return {
    barLines,
    beatTicks,
    labelStep,
    lineStep,
    signature: `bars|${labelStep}|${lineStep}|${withBeats ? 1 : 0}|${barLines.length}`,
  };
}
