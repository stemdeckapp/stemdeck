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
/** A new deck's strip: echo at half a beat, off, on every part. */
export const FX_DEFAULTS = Object.freeze({ effect: "echo", beats: 0.5, on: false });

/**
 * The second control of each effect, beside Dry/wet: how many repeats the
 * echo has and how resonant the flanger is (both its feedback, `fb`), and
 * how long the reverb's tail is (`decay`).
 */
export const FX_SECOND = Object.freeze({ echo: "fb", reverb: "decay", flanger: "fb" });

/**
 * Each effect's own Dry/wet (`wet`, the pedal's mix, 0 to 1) and second
 * control, as a new deck has them. They are what one Amount knob at its
 * default of half gave before it was split in two (#1220): echo mix 0.425
 * and feedback 0.45, reverb mix 0.4 and a tail of four times the beats,
 * flanger mix 0.45 and feedback 0.5. So a deck nobody touches sounds as it
 * did. Each effect keeps its own, since the second control is a different
 * thing on each and a Dry/wet set for a reverb is rarely right for an echo.
 */
export const FX_SETTINGS = Object.freeze({
  echo: Object.freeze({ wet: 0.425, fb: 0.45 }),
  reverb: Object.freeze({ wet: 0.4, decay: 0.5 }),
  flanger: Object.freeze({ wet: 0.45, fb: 0.5 }),
});

/**
 * The most feedback the echo and the flanger take. Each pass round the loop
 * keeps this much of the last, so at 0.8 a repeat is 1.9 dB under the one
 * before it: the echo's tail falls 60 dB in 31 repeats (under 8 s at half a
 * beat at 120 BPM), and a steady note fed into the loop builds up to at most
 * 1 / (1 - 0.8) = 5 times (+14 dB) its own level. That is where the repeats
 * stop dying away in musical time: at 0.9 the build-up is 10 times (+20 dB),
 * the delay's loop shaper (delayPedal.js) flattens it into a wash that
 * outlasts the phrase, and the flanger's comb peaks start to whistle; the
 * pedals' own tops (0.98 and 0.9) are for a guitarist's self-oscillation,
 * not a deck in a mix. The old Amount knob reached 0.7 (echo) and 0.8
 * (flanger) at its top, so the top stays where the flanger already was.
 */
export const FX_FEEDBACK_MAX = 0.8;

// The reverb's Decay control, 0 to 1, is the tail as a multiple of the
// chosen beats, from 1 to 16 times on a doubling scale: 1x, 2x, 4x (the
// middle, a bar at 1 beat, as before), 8x, 16x.
const REVERB_TIMES_MIN = 1;
const REVERB_TIMES_MAX = 16;

/** How many times the chosen beats the reverb rings (RT60) at Decay `d`, 0 to 1. */
export function reverbTimes(d) {
  const x = Math.max(0, Math.min(1, Number(d) || 0));
  return REVERB_TIMES_MIN * (REVERB_TIMES_MAX / REVERB_TIMES_MIN) ** x;
}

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
// A control's value held to [lo, hi], or `def` when it has none.
const valueOr = (x, def, lo, hi) => (x == null || !Number.isFinite(Number(x)) ? def : clamp(Number(x), lo, hi));

/**
 * The pedal settings for an effect, from its Dry/wet `wet` (0 to 1), its
 * second control (`fb` for the echo and the flanger, 0 to FX_FEEDBACK_MAX;
 * `decay` for the reverb, 0 to 1), `beats` and the deck's playing tempo
 * `bpm`. A control left out takes the effect's default (FX_SETTINGS).
 *   - echo: a repeat every `beats` beats; `fb` is how much of each repeat
 *     comes round again, so how many there are
 *   - reverb: rings for reverbTimes(decay) times `beats` beats (RT60): four
 *     times at the default, so 1 beat is a bar
 *   - flanger: one sweep every four times `beats` beats; `fb` is how
 *     resonant it is
 * Dry/wet is the pedal's mix, as it reads. The echo follows the tempo as it
 * changes (the delay glides); the reverb's length is set when the effect,
 * its beats or its Decay change.
 * @returns {object} the pedal's `p` values to set
 */
export function fxParams({ effect, wet, fb, decay, beats, bpm }) {
  const def = FX_SETTINGS[effect];
  if (!def) return {};
  const mix = valueOr(wet, def.wet, 0, 1);
  const beat = beatSeconds(beats, bpm);
  if (effect === "echo") {
    return { sync: "off", time: clamp(beat, ECHO_MIN_SEC, ECHO_MAX_SEC), fb: valueOr(fb, def.fb, 0, FX_FEEDBACK_MAX), mix };
  }
  if (effect === "reverb") {
    return { decay: clamp(reverbTimes(valueOr(decay, def.decay, 0, 1)) * beat, REVERB_MIN_SEC, REVERB_MAX_SEC), mix };
  }
  return { rate: clamp(1 / (4 * beat), FLANGER_MIN_HZ, FLANGER_MAX_HZ), depth: 0.8, fb: valueOr(fb, def.fb, 0, FX_FEEDBACK_MAX), mix };
}

/**
 * A copy of every effect's settings, `from` (as a deck keeps them) over the
 * defaults, each value held to its range.
 * @returns {{echo: {wet, fb}, reverb: {wet, decay}, flanger: {wet, fb}}}
 */
export function fxSettings(from) {
  const out = {};
  for (const f of FX_EFFECTS) {
    const def = FX_SETTINGS[f];
    const s = from?.[f];
    const second = FX_SECOND[f];
    out[f] = {
      wet: valueOr(s?.wet, def.wet, 0, 1),
      [second]: valueOr(s?.[second], def[second], 0, second === "fb" ? FX_FEEDBACK_MAX : 1),
    };
  }
  return out;
}

/**
 * Which parts go through the effect and which go round it: `on` is the
 * strip's stem choice ({vocals: true, ...}); a part missing from it counts
 * as not chosen, as a new deck has no part chosen.
 * @returns {{fx: string[], dry: string[]}}
 */
export function fxRoute(on) {
  const fx = [];
  const dry = [];
  for (const p of FX_PARTS) (on?.[p] === true ? fx : dry).push(p);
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
