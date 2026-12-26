// The master volume's scale (#1392): a DAW fader in decibels. Three numbers
// travel together, and this file is the only place that converts between them:
//
//   position  what the slider holds, a whole number 0 to 1000
//   dB        what a person reads: silence ("-inf") at the bottom, 0 dB the
//             default, +6 dB at the top
//   factor    what the mixer multiplies every stem by (state.js masterVolume)
//
// 0 dB is the level every stem was played at before the control existed, a
// factor of 0.5, so an update changes nothing you hear:
//
//   factor = 0.5 * 10^(dB / 20)
//
// That makes +6 dB a factor of 0.9976, and the top of the fader (+6 dB) is
// pinned to exactly 1.0, the highest the mixer asks for. Silence is a factor
// of 0. Very loud songs can clip near the top: the master fader is a plain
// gain stage, with no limiter after it.
//
// The taper is a piecewise-linear dB curve, the shape of a mixing console's
// fader: the dB per step grows toward the bottom, so the travel around 0 dB is
// fine (0.024 dB per step) and the quiet end is coarse (0.3 dB per step).
// 0 dB sits at three quarters of the travel (position 750). The knots:
//
//   position   0     100   300   500   750   1000
//   dB       -inf*  -60   -30   -12     0     +6        (*-90 dB, shown as -inf)
//
// Position 0 is silence; the curve itself continues to -90 dB there, which is
// the floor a saved level uses for silence (JSON cannot hold -inf).
//
// No DOM and no imports, so tests/js/master-volume.test.mjs runs it in node.

export const MASTER_POS_MIN = 0;
export const MASTER_POS_MAX = 1000;
/** 0 dB: the default and the reset position, three quarters of the way up. */
export const MASTER_POS_DEFAULT = 750;

/** The floor of the scale: position 0, silence. Also how a saved level says silence. */
export const MASTER_DB_MIN = -90;
export const MASTER_DB_DEFAULT = 0;
/** The top of the fader. Its factor is pinned to exactly 1. */
export const MASTER_DB_MAX = 6;

/** The factor at 0 dB: the fixed level every stem played at before (state.js). */
export const MASTER_UNITY_FACTOR = 0.5;

// [position, dB], rising in both.
const KNOTS = [
  [0, -90],
  [100, -60],
  [300, -30],
  [500, -12],
  [750, 0],
  [1000, 6],
];

/** A fader position as a whole number from 0 to 1000; anything else is 0 dB's position. */
export function clampPosition(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return MASTER_POS_DEFAULT;
  return Math.round(Math.max(MASTER_POS_MIN, Math.min(MASTER_POS_MAX, value)));
}

/**
 * A level in dB. Anything that is not a finite number (a missing or bad saved
 * value, a boolean, text) is 0 dB; a number past either end is clamped to it.
 */
export function clampDb(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return MASTER_DB_DEFAULT;
  return Math.max(MASTER_DB_MIN, Math.min(MASTER_DB_MAX, value));
}

/** A fader position in dB: -Infinity at position 0, +6 at the top. */
export function positionToDb(position) {
  const p = clampPosition(position);
  if (p === MASTER_POS_MIN) return -Infinity;
  for (let i = 1; i < KNOTS.length; i++) {
    const [p1, d1] = KNOTS[i];
    if (p <= p1) {
      const [p0, d0] = KNOTS[i - 1];
      return d0 + ((d1 - d0) * (p - p0)) / (p1 - p0);
    }
  }
  return MASTER_DB_MAX;
}

/** The fader position of a level in dB (the inverse of positionToDb), rounded to a whole step. */
export function dbToPosition(db) {
  if (db === -Infinity) return MASTER_POS_MIN;
  const d = clampDb(db);
  if (d <= MASTER_DB_MIN) return MASTER_POS_MIN;
  for (let i = 1; i < KNOTS.length; i++) {
    const [p1, d1] = KNOTS[i];
    if (d <= d1) {
      const [p0, d0] = KNOTS[i - 1];
      return Math.round(p0 + ((p1 - p0) * (d - d0)) / (d1 - d0));
    }
  }
  return MASTER_POS_MAX;
}

/** The factor a level in dB plays at: 0.5 * 10^(dB/20), 0 for silence, 1 at the top. */
export function dbToFactor(db) {
  if (db === -Infinity) return 0;
  const d = clampDb(db);
  if (d <= MASTER_DB_MIN) return 0;
  if (d >= MASTER_DB_MAX) return 1;
  return MASTER_UNITY_FACTOR * 10 ** (d / 20);
}

/** The level in dB a factor plays at (the inverse of dbToFactor). */
export function factorToDb(factor) {
  if (typeof factor !== "number" || !Number.isFinite(factor)) return MASTER_DB_DEFAULT;
  if (factor <= 0) return -Infinity;
  if (factor >= 1) return MASTER_DB_MAX;
  return clampDb(20 * Math.log10(factor / MASTER_UNITY_FACTOR));
}

/** The factor a fader position plays at. */
export function positionToFactor(position) {
  return dbToFactor(positionToDb(position));
}

/** The fader position a factor shows as. */
export function factorToPosition(factor) {
  return dbToPosition(factorToDb(factor));
}

/**
 * The level as the text the slider shows: "0 dB", "+3.5 dB", "-12 dB", and
 * "-inf" for silence. One decimal at most; a trailing ".0" is dropped.
 */
export function dbText(db) {
  if (db === -Infinity || (typeof db === "number" && db <= MASTER_DB_MIN)) return "-inf";
  const d = clampDb(db);
  let s = (Math.round(d * 10) / 10).toFixed(1);
  if (s.endsWith(".0")) s = s.slice(0, -2);
  if (s === "-0") s = "0";
  return `${d > 0 && s !== "0" ? "+" : ""}${s} dB`;
}

/** The text a fader position shows. */
export function positionText(position) {
  return dbText(positionToDb(position));
}

/**
 * A key press's move: `deltaDb` up or down from `position`, as a new position.
 * Silence counts as -90 dB. It always moves at least one step, so a press is
 * never lost to the rounding, and stops at either end.
 */
export function stepPosition(position, deltaDb) {
  const p = clampPosition(position);
  const db = p === MASTER_POS_MIN ? MASTER_DB_MIN : positionToDb(p);
  let next = dbToPosition(db + deltaDb);
  if (deltaDb > 0 && next <= p) next = p + 1;
  if (deltaDb < 0 && next >= p) next = p - 1;
  return clampPosition(next);
}
