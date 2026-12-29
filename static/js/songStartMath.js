// Where Play begins when "Skip silence at the start" is on (#1422). Pure
// logic, no DOM: tests/js/song-start.test.mjs pins it.
//
// The silence is never cut from the audio. The player only starts from the
// song's first sound when Play is pressed at the very beginning, so the stems,
// the beat grid, the lyrics and every export keep the song's own times.

/** How close to 0 the playhead has to be to count as "at the very start". The
 *  Stop button's own tolerance (player.js STOP_TOLERANCE_SEC): Stop puts the
 *  playhead at 0, a song that ended is reset to 0, and a click on the ruler's
 *  first pixels lands within it. */
export const AT_START_SEC = 0.15;

/** A start worth using: finite, past the tolerance, and well inside the song. A
 *  reply that fails any of these is read as "nothing to skip". */
export function cleanStart(value, duration) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= AT_START_SEC) return 0;
  if (Number.isFinite(duration) && duration > 0 && v >= duration - 1) return 0;
  return v;
}

/**
 * Where Play should begin instead of `position`, or null to leave it.
 * Only from the very start, never from a spot the person chose, and never
 * with a loop on: the loop's own start is where Play begins then.
 */
export function playStartTarget(position, { enabled, startSec, loopEnabled, duration }) {
  if (!enabled || loopEnabled) return null;
  const start = cleanStart(startSec, duration);
  if (start <= 0) return null;
  const pos = Number(position);
  if (!Number.isFinite(pos) || pos < 0 || pos >= AT_START_SEC) return null;
  return start;
}
