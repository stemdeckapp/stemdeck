// DJ Mode: a deck's filter knob and its effects strip, as pure functions.
//
// No DOM, no Web Audio and no imports, so tests/js/dj-fx.test.mjs runs it in
// node. djMixer.js builds the sound from these; djDecks.js draws the
// controls. The effects are the Studio's own pedals (static/js/fx: the
// delay, the reverb, the chorus in its flanger preset), driven with the
// settings below; nothing of their DSP is copied here.

/** The effects the strip offers, in its order. */
export const FX_EFFECTS = Object.freeze(["echo", "reverb", "flanger"]);
/** The beat choices, in beats. */
export const FX_BEATS = Object.freeze([0.25, 0.5, 1, 2]);
/** The parts an effect can be put on: the deck's parts (djDeckEngine.PARTS). */
export const FX_PARTS = Object.freeze(["vocals", "drums", "bass", "other"]);
/** A new deck's strip: echo at half a beat, half amount, off, on every part. */
export const FX_DEFAULTS = Object.freeze({ effect: "echo", amount: 0.5, beats: 0.5, on: false });

// ── The filter knob ──

// The knob's middle, where it is off: a hair either side counts as the
// middle, so a knob left a pixel off centre does not colour the sound.
export const FILTER_DEAD = 0.02;
// At the ends: the low-pass down to 150 Hz (a kick's body and little else),
// the high-pass up to 6 kHz (hats and air). Both start beyond hearing (20 kHz
// and 20 Hz) at the middle, so the first move from it is heard as a gentle
// sweep, not a step.
export const FILTER_LP_TOP_HZ = 20000;
export const FILTER_LP_END_HZ = 150;
export const FILTER_HP_BOTTOM_HZ = 20;
export const FILTER_HP_END_HZ = 6000;
// The resonance, as a BiquadFilterNode's Q in dB: Butterworth (-3 dB, no
// peak) at the middle, rising to a 4 dB peak at the cutoff at either end,
// where a sweep is meant to be heard. More rings on a bass line; a mixer's
// filter usually sits about here.
export const FILTER_Q_FLAT_DB = -3;
export const FILTER_Q_END_DB = 4;

/**
 * What the filter knob at `v` (-1 to 1) does: off at the middle; to the left
 * a low-pass, to the right a high-pass, each sweeping exponentially from
 * beyond hearing at the middle to its end.
 * @returns {{type: "off"|"lowpass"|"highpass", hz: number, qDb: number}}
 */
export function filterSetting(v) {
  const x = Math.max(-1, Math.min(1, Number(v) || 0));
  const a = Math.abs(x);
  if (a <= FILTER_DEAD) return { type: "off", hz: 0, qDb: FILTER_Q_FLAT_DB };
  // From just past the dead zone (0) to the end (1).
  const k = (a - FILTER_DEAD) / (1 - FILTER_DEAD);
  const qDb = FILTER_Q_FLAT_DB + (FILTER_Q_END_DB - FILTER_Q_FLAT_DB) * k;
  if (x < 0) return { type: "lowpass", hz: FILTER_LP_TOP_HZ * (FILTER_LP_END_HZ / FILTER_LP_TOP_HZ) ** k, qDb };
  return { type: "highpass", hz: FILTER_HP_BOTTOM_HZ * (FILTER_HP_END_HZ / FILTER_HP_BOTTOM_HZ) ** k, qDb };
}

// ── The effects ──

/** Seconds of `beats` beats at `bpm` (the deck's playing tempo). */
export function beatSeconds(beats, bpm) {
  const b = Number(bpm) > 0 ? Number(bpm) : 120;
  return (Number(beats) * 60) / b;
}

// The pedals' own limits (pedalSpecs.js): the delay's time, the reverb's
// decay and the chorus's rate.
const ECHO_MIN_SEC = 0.02;
const ECHO_MAX_SEC = 2;
const REVERB_MIN_SEC = 0.2;
const REVERB_MAX_SEC = 10;
const FLANGER_MIN_HZ = 0.05;
const FLANGER_MAX_HZ = 10;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

/**
 * The pedal settings for an effect at `amount` (0 to 1), `beats` and the
 * deck's playing tempo `bpm`:
 *   - echo: a repeat every `beats` beats; the amount raises the repeats'
 *     level and how many there are (mix and feedback)
 *   - reverb: rings for four times `beats` beats (RT60), so 1 is a bar; the
 *     amount is how much of it is heard
 *   - flanger: one sweep every four times `beats` beats; the amount is how
 *     deep and how resonant it is
 * The echo follows the tempo as it changes (the delay glides); the reverb's
 * length is set when the effect or its beats change.
 * @returns {object} the pedal's `p` values to set
 */
export function fxParams({ effect, amount, beats, bpm }) {
  const a = clamp(Number(amount) || 0, 0, 1);
  const beat = beatSeconds(beats, bpm);
  if (effect === "echo") {
    return { sync: "off", time: clamp(beat, ECHO_MIN_SEC, ECHO_MAX_SEC), fb: 0.2 + 0.5 * a, mix: 0.15 + 0.55 * a };
  }
  if (effect === "reverb") {
    return { decay: clamp(4 * beat, REVERB_MIN_SEC, REVERB_MAX_SEC), mix: 0.1 + 0.6 * a };
  }
  if (effect === "flanger") {
    return { rate: clamp(1 / (4 * beat), FLANGER_MIN_HZ, FLANGER_MAX_HZ), depth: 0.8, fb: 0.2 + 0.6 * a, mix: 0.2 + 0.5 * a };
  }
  return {};
}

/**
 * Which parts go through the effect and which go round it: `on` is the
 * strip's stem choice ({vocals: true, ...}); a part missing from it counts
 * as chosen, as a new deck has every part chosen.
 * @returns {{fx: string[], dry: string[]}}
 */
export function fxRoute(on) {
  const fx = [];
  const dry = [];
  for (const p of FX_PARTS) (on?.[p] === false ? dry : fx).push(p);
  return { fx, dry };
}

/** The beat choice as the strip writes it: "1/4", "1/2", "1", "2". */
export function beatLabel(beats) {
  const b = Number(beats);
  if (b === 0.25) return "1/4";
  if (b === 0.5) return "1/2";
  return String(b);
}

// A press of the On button longer than this is a hold: the effect is on
// while it is held and goes off when it is let go. A shorter one switches
// it on, or off, and leaves it so.
export const HOLD_MS = 300;

/**
 * The On button's state after a release: `wasOn` before the press, `heldMs`
 * how long it was held. A press of an effect that was off switches it on;
 * held past HOLD_MS, letting go switches it off again. A press of an effect
 * that was on switches it off, however long.
 */
export function onAfterRelease(wasOn, heldMs) {
  if (wasOn) return false;
  return !(heldMs >= HOLD_MS);
}
