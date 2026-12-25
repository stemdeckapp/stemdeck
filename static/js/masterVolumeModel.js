// The master volume's scale (#1392): the level a person sees (a whole number of
// percent, 0 to 100) and the gain the mixer multiplies every stem by.
//
// The gain is the level over 100, linear, so 0 is silence and the default of
// 50 is a gain of 0.5: exactly the fixed level every stem was played at before
// the control existed (state.js masterVolume). Nothing changes on update, and
// 100 is twice that (+6 dB), the head-room above today's level.
//
// No DOM and no imports, so tests/js/master-volume.test.mjs runs it in node.

export const MASTER_LEVEL_MIN = 0;
export const MASTER_LEVEL_MAX = 100;
/** Today's loudness: the level a fresh install, and an update, starts at. */
export const MASTER_LEVEL_DEFAULT = 50;

/**
 * A level as a whole number from 0 to 100. Anything that is not a finite
 * number (a missing or bad saved value, a boolean, text) is the default;
 * a number past either end is clamped to it.
 */
export function clampLevel(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return MASTER_LEVEL_DEFAULT;
  return Math.round(Math.max(MASTER_LEVEL_MIN, Math.min(MASTER_LEVEL_MAX, value)));
}

/** The gain a level plays at: level / 100. */
export function levelToGain(level) {
  return clampLevel(level) / 100;
}

/** The level a gain shows as (the inverse of levelToGain). */
export function gainToLevel(gain) {
  return clampLevel(typeof gain === "number" ? gain * 100 : gain);
}

/** The level as the text the slider shows. */
export function levelText(level) {
  return `${clampLevel(level)}%`;
}
