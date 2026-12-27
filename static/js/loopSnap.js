// Snap-to-grid for loop selection (#1384), kept apart from transport.js so it
// can be tested without a DOM (the same reason loopRegion.js is its own module).
//
// Everything here reads the beat grid it is handed on every call, so a grid the
// person has just edited or re-tempoed is what the next drag snaps to. Nothing
// is cached.
//
// `beats` is the grid's beat times in seconds, ascending. `bars` is the grid's
// bar marks, `[{ beat: index, beats_per_bar: n }]`, the same shape beatgrid.js
// keeps. A grid with no bar marks is read as 4 beats to a bar from beat 0, which
// is what the metronome's own accent does when it has nothing better.

// The finest a snap step may be on screen. Below this, neighbouring snap points
// sit so close that a pointer cannot tell them apart and the snap just feels
// like jitter.
export const SNAP_MIN_PX = 16;

// Coarsest first. `bars` steps are whole bars, `div` steps split one beat.
export const SNAP_LADDER = [
  { id: "bars4", bars: 4 },
  { id: "bars2", bars: 2 },
  { id: "bar", bars: 1 },
  { id: "beat", div: 1 },
  { id: "half", div: 2 },
  { id: "quarter", div: 4 },
  { id: "eighth", div: 8 },
  { id: "sixteenth", div: 16 },
];

const DEFAULT_BEATS_PER_BAR = 4;

// Whether this drag snaps: the saved toggle, flipped by holding Shift. Without a
// beat grid there is nothing to snap to, whatever the toggle says.
export function snapActive({ enabled, shiftKey, hasGrid }) {
  if (!hasGrid) return false;
  return !!enabled !== !!shiftKey;
}

// Index i of the beat interval holding t: beats[i] <= t < beats[i + 1], clamped
// to the last interval. Needs at least two beats.
function intervalIndex(beats, t) {
  let lo = 0;
  let hi = beats.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (beats[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function usableMarks(bars) {
  const marks = (Array.isArray(bars) ? bars : [])
    .filter((b) => Number.isInteger(b?.beat) && b.beat >= 0 && Number.isInteger(b.beats_per_bar) && b.beats_per_bar >= 1)
    .sort((a, b) => a.beat - b.beat);
  return marks.length ? marks : [{ beat: 0, beats_per_bar: DEFAULT_BEATS_PER_BAR }];
}

// Beats in the bar that beat `idx` falls in.
function beatsPerBarAt(marks, idx) {
  let bpb = marks[0].beats_per_bar;
  for (const m of marks) {
    if (m.beat <= idx) bpb = m.beats_per_bar;
    else break;
  }
  return bpb;
}

// Beat indices where a bar begins, in order. Bars before the first mark are
// the first mark's length counted backwards, so a grid whose first mark sits
// after a pickup still has bar lines there.
export function barStartIndices(beatCount, bars) {
  const marks = usableMarks(bars);
  const starts = [];
  const first = marks[0];
  for (let i = first.beat - first.beats_per_bar; i >= 0; i -= first.beats_per_bar) starts.unshift(i);
  for (let m = 0; m < marks.length; m++) {
    const end = m + 1 < marks.length ? marks[m + 1].beat : beatCount;
    for (let i = marks[m].beat; i < end; i += marks[m].beats_per_bar) starts.push(i);
  }
  return starts;
}

// The step to snap to at `pxPerSec`, for a grid whose beat here lasts
// `beatSec` and whose bar here holds `beatsPerBar` beats: the finest one on the
// ladder whose spacing is still at least SNAP_MIN_PX. When even the coarsest is
// tighter than that (a very long track), the coarsest.
export function chooseSnapLevel({ pxPerSec, beatSec, beatsPerBar = DEFAULT_BEATS_PER_BAR }) {
  if (!(pxPerSec > 0) || !(beatSec > 0)) return SNAP_LADDER[0];
  const beatPx = pxPerSec * beatSec;
  let pick = SNAP_LADDER[0];
  for (const level of SNAP_LADDER) {
    const px = level.bars ? level.bars * beatsPerBar * beatPx : beatPx / level.div;
    if (px >= SNAP_MIN_PX) pick = level;
  }
  return pick;
}

// Where the grid step at the pointer is, as the level and beat interval
// behind it. Null when the grid cannot snap anything (fewer than two beats) or
// `t` is outside it: before the first beat or after the last there is no grid
// to land on, so the pointer is left alone.
function levelAt(t, { beats, bars, pxPerSec }) {
  if (!Array.isArray(beats) || beats.length < 2 || !Number.isFinite(t)) return null;
  if (t < beats[0] || t > beats[beats.length - 1]) return null;
  const i = intervalIndex(beats, t);
  const marks = usableMarks(bars);
  const level = chooseSnapLevel({
    pxPerSec,
    beatSec: beats[i + 1] - beats[i],
    beatsPerBar: beatsPerBarAt(marks, i),
  });
  return { i, level };
}

// The step in play at `t`, for tests and for anything that wants to show it.
export function snapLevelAt(t, grid) {
  return levelAt(t, grid)?.level ?? null;
}

// `t` moved to the nearest snap point, or returned as it is when there is no
// grid to snap to.
export function snapTime(t, grid) {
  const at = levelAt(t, grid);
  if (!at) return t;
  const { beats, bars } = grid;
  const { i, level } = at;

  if (level.div) {
    const period = beats[i + 1] - beats[i];
    const k = Math.round(((t - beats[i]) / period) * level.div);
    return beats[i] + (k / level.div) * period;
  }

  const starts = barStartIndices(beats.length, bars).filter((_, j) => j % level.bars === 0);
  // Nearest bar line at or either side of t. Lines outside the beats we have
  // are not guessed at.
  let best = null;
  let bestDist = Infinity;
  for (const s of starts) {
    const d = Math.abs(beats[s] - t);
    if (d < bestDist) {
      best = beats[s];
      bestDist = d;
    }
  }
  return best ?? t;
}
