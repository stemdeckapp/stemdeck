// DJ Mode: a deck's filter knob and effect strip (static/js/dj/djFx.js).
//
// The beat-to-time mapping (the echo's repeat, the reverb's length, the
// flanger's sweep, at the deck's playing tempo), each effect's Dry/wet and
// second control (Feedback or Decay, #1220), which parts go through the
// effect, the filter knob's sweep and the On button's press or hold. The
// sound itself is checked in tests/e2e/dj-effects.spec.mjs.
//
// Run:  node tests/js/dj-fx.test.mjs

import {
  FX_EFFECTS, FX_BEATS, FX_PARTS, FX_DEFAULTS, FX_SECOND, FX_SETTINGS, FX_FEEDBACK_MAX, beatSeconds, fxParams, fxSettings, reverbTimes, fxRoute, beatLabel,
  filterSetting, FILTER_DEAD, FILTER_LP_END_HZ, FILTER_HP_END_HZ, FILTER_Q_END_DB, HOLD_MS, onAfterRelease,
} from '../../static/js/dj/djFx.js';
import { PARTS } from '../../static/js/dj/djDeckEngine.js';

let passed = 0;
let failed = 0;
function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ''}`);
  }
}
const near = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

// ── What the strip offers ──
check('three effects: echo, reverb, flanger', FX_EFFECTS.join() === 'echo,reverb,flanger');
check('four beat choices: 1/4, 1/2, 1, 2', FX_BEATS.join() === '0.25,0.5,1,2' && FX_BEATS.map(beatLabel).join() === '1/4,1/2,1,2');
check('the effect\'s parts are the deck\'s parts', FX_PARTS.join() === PARTS.join());
check('a new deck: echo, half a beat, off', FX_DEFAULTS.effect === 'echo' && FX_DEFAULTS.beats === 0.5 && FX_DEFAULTS.on === false && !('amount' in FX_DEFAULTS));
check('the second control: echo and flanger Feedback, reverb Decay', FX_SECOND.echo === 'fb' && FX_SECOND.flanger === 'fb' && FX_SECOND.reverb === 'decay');

// ── Beats to time ──
check('a beat at 120 BPM is 0.5 s', near(beatSeconds(1, 120), 0.5));
check('half a beat at 128 BPM is 234.375 ms', near(beatSeconds(0.5, 128), 0.234375));
check('2 beats at 90 BPM is 1.333 s', near(beatSeconds(2, 90), 4 / 3));
check('no tempo counts as 120', near(beatSeconds(1, null), 0.5) && near(beatSeconds(1, 0), 0.5));
for (const [beats, bpm, sec] of [[0.25, 120, 0.125], [0.5, 120, 0.25], [1, 120, 0.5], [2, 120, 1], [1, 124.8, 60 / 124.8], [0.5, 120 * 0.92, 30 / (120 * 0.92)]]) {
  const p = fxParams({ effect: 'echo', beats, bpm });
  check(`echo: ${beatLabel(beats)} beat at ${bpm.toFixed(1)} BPM repeats every ${(sec * 1000).toFixed(2)} ms`, near(p.time, sec) && p.sync === 'off', JSON.stringify(p));
}
check('echo follows the playing tempo: +4% is a 4% shorter repeat', near(fxParams({ effect: 'echo', beats: 1, bpm: 124.8 }).time * 1.04, fxParams({ effect: 'echo', beats: 1, bpm: 120 }).time));
check('echo holds to the delay pedal\'s 2 s', fxParams({ effect: 'echo', beats: 2, bpm: 40 }).time === 2);
check('reverb rings four times the beats: 1 is a bar (2 s at 120)', near(fxParams({ effect: 'reverb', beats: 1, bpm: 120 }).decay, 2));
check('reverb at 1/4 at 120 rings half a second', near(fxParams({ effect: 'reverb', beats: 0.25, bpm: 120 }).decay, 0.5));
check('reverb holds to the pedal\'s 10 s', fxParams({ effect: 'reverb', beats: 2, bpm: 40 }).decay === 10);
check('flanger sweeps once in four times the beats: 1 at 120 is 0.5 Hz', near(fxParams({ effect: 'flanger', beats: 1, bpm: 120 }).rate, 0.5));
check('flanger at 1/4 at 120 is 2 Hz', near(fxParams({ effect: 'flanger', beats: 0.25, bpm: 120 }).rate, 2));
// ── Dry/wet and the second control (#1220) ──

// What the one Amount knob gave at `a` before it was split: the formulas it
// used, kept here as the reference the defaults must still match.
function oldAmount(effect, a, beats, bpm) {
  const beat = (beats * 60) / bpm;
  if (effect === 'echo') return { sync: 'off', time: Math.max(0.02, Math.min(2, beat)), fb: 0.2 + 0.5 * a, mix: 0.15 + 0.55 * a };
  if (effect === 'reverb') return { decay: Math.max(0.2, Math.min(10, 4 * beat)), mix: 0.1 + 0.6 * a };
  return { rate: Math.max(0.05, Math.min(10, 1 / (4 * beat))), depth: 0.8, fb: 0.2 + 0.6 * a, mix: 0.2 + 0.5 * a };
}
const sameParams = (a, b) => Object.keys(a).length === Object.keys(b).length
  && Object.keys(a).every((k) => (typeof a[k] === 'number' ? near(a[k], b[k], 1e-12) : a[k] === b[k]));
// Untouched, every effect sounds as the Amount knob did at its default of
// half: every beat choice, at slow, house and fast tempos.
for (const effect of FX_EFFECTS) {
  let ok = true;
  let bad = '';
  for (const beats of FX_BEATS) {
    for (const bpm of [70, 124, 174]) {
      const now = fxParams({ effect, beats, bpm });
      const was = oldAmount(effect, 0.5, beats, bpm);
      // The defaults given explicitly, as a deck passes them, are the same.
      const given = fxParams({ effect, ...FX_SETTINGS[effect], beats, bpm });
      if (!sameParams(now, was) || !sameParams(given, was)) { ok = false; bad = `${beats} beats at ${bpm}: ${JSON.stringify(now)} against ${JSON.stringify(was)}`; }
    }
  }
  check(`${effect}: untouched, the same as the old Amount at its default`, ok, bad);
}
check('the defaults: echo 42.5% and 45%, reverb 40% and 4x, flanger 45% and 50%',
  FX_SETTINGS.echo.wet === 0.425 && FX_SETTINGS.echo.fb === 0.45 && FX_SETTINGS.reverb.wet === 0.4 && FX_SETTINGS.reverb.decay === 0.5
  && FX_SETTINGS.flanger.wet === 0.45 && FX_SETTINGS.flanger.fb === 0.5);

// Dry/wet is the pedal's mix, and only the mix.
{
  const lo = fxParams({ effect: 'echo', wet: 0.1, beats: 1, bpm: 120 });
  const hi = fxParams({ effect: 'echo', wet: 0.9, beats: 1, bpm: 120 });
  check('echo: Dry/wet is its mix, and leaves the repeats alone', near(lo.mix, 0.1) && near(hi.mix, 0.9) && lo.fb === hi.fb && near(lo.fb, 0.45));
  check('Dry/wet at 0 is dry, at 1 the effect alone', fxParams({ effect: 'reverb', wet: 0, beats: 1, bpm: 120 }).mix === 0 && fxParams({ effect: 'flanger', wet: 1, beats: 1, bpm: 120 }).mix === 1);
  check('Dry/wet is held to 0 to 1', fxParams({ effect: 'reverb', wet: 7, beats: 1, bpm: 120 }).mix === 1 && fxParams({ effect: 'reverb', wet: -2, beats: 1, bpm: 120 }).mix === 0);
}
// Feedback: the echo's repeats and the flanger's resonance, and only those.
{
  const few = fxParams({ effect: 'echo', fb: 0.1, beats: 1, bpm: 120 });
  const many = fxParams({ effect: 'echo', fb: 0.7, beats: 1, bpm: 120 });
  check('echo: Feedback is how much comes round again, the mix stays', near(few.fb, 0.1) && near(many.fb, 0.7) && few.mix === many.mix && near(few.mix, 0.425));
  const f = fxParams({ effect: 'flanger', fb: 0.3, beats: 1, bpm: 120 });
  check('flanger: Feedback is its regeneration, the mix and depth stay', near(f.fb, 0.3) && near(f.mix, 0.45) && f.depth === 0.8);
  check('Feedback 0 is no feedback at all', fxParams({ effect: 'echo', fb: 0, beats: 1, bpm: 120 }).fb === 0 && fxParams({ effect: 'flanger', fb: 0, beats: 1, bpm: 120 }).fb === 0);
}
// The runaway clamp: never past FX_FEEDBACK_MAX, which is under both pedals'
// own tops, and at which a repeat is still well under the one before it.
{
  check('the feedback top is 0.8', FX_FEEDBACK_MAX === 0.8);
  let ok = true;
  for (const effect of ['echo', 'flanger']) {
    for (const fb of [0.81, 0.9, 0.98, 1, 1.5, 99]) if (fxParams({ effect, fb, beats: 1, bpm: 120 }).fb !== FX_FEEDBACK_MAX) ok = false;
  }
  check('echo and flanger: feedback past the top is held at 0.8', ok);
  check('the top is under the delay pedal\'s 0.98 and the chorus pedal\'s 0.9', FX_FEEDBACK_MAX < 0.9 && FX_FEEDBACK_MAX < 0.98);
  // At the top, each repeat is 1.9 dB under the last, the tail falls 60 dB
  // in 31 repeats, and a steady note builds up at most 5 times (+14 dB).
  const perRepeatDb = 20 * Math.log10(FX_FEEDBACK_MAX);
  check('at the top a repeat is 1.9 dB under the one before', near(perRepeatDb, -1.938, 1e-3));
  check('at the top the tail falls 60 dB within 31 repeats', Math.ceil(60 / -perRepeatDb) === 31);
  check('at the top a steady note builds up at most 5 times', near(1 / (1 - FX_FEEDBACK_MAX), 5, 1e-9));
  check('feedback below 0 is held at 0', fxParams({ effect: 'echo', fb: -1, beats: 1, bpm: 120 }).fb === 0);
  check('a missing or broken value takes the default', near(fxParams({ effect: 'echo', fb: 'x', beats: 1, bpm: 120 }).fb, 0.45) && near(fxParams({ effect: 'echo', fb: null, beats: 1, bpm: 120 }).fb, 0.45));
}
// Decay: the reverb's tail, as 1 to 16 times the beats, doubling a quarter
// of the way; the mix stays.
{
  check('Decay at 0, 1/4, 1/2, 3/4 and 1 is 1, 2, 4, 8 and 16 times the beats', [0, 0.25, 0.5, 0.75, 1].map(reverbTimes).every((x, i) => near(x, 2 ** i)));
  check('Decay is held to 0 to 1', reverbTimes(-3) === 1 && reverbTimes(4) === 16);
  const short = fxParams({ effect: 'reverb', decay: 0, beats: 1, bpm: 120 });
  const long = fxParams({ effect: 'reverb', decay: 0.75, beats: 1, bpm: 120 });
  check('reverb: Decay 0 at 1 beat at 120 rings half a second, 0.75 four seconds', near(short.decay, 0.5) && near(long.decay, 4));
  check('reverb: Decay leaves the mix alone', short.mix === long.mix && near(short.mix, 0.4));
  check('reverb: Decay still holds to the pedal\'s 0.2 s and 10 s', fxParams({ effect: 'reverb', decay: 0, beats: 0.25, bpm: 174 }).decay === 0.2 && fxParams({ effect: 'reverb', decay: 1, beats: 2, bpm: 120 }).decay === 10);
  check('Decay does nothing to the echo, Feedback nothing to the reverb', sameParams(fxParams({ effect: 'echo', decay: 1, beats: 1, bpm: 120 }), fxParams({ effect: 'echo', beats: 1, bpm: 120 }))
    && sameParams(fxParams({ effect: 'reverb', fb: 0.8, beats: 1, bpm: 120 }), fxParams({ effect: 'reverb', beats: 1, bpm: 120 })));
}
// A deck's settings: every effect, its own values, held to their ranges.
{
  const s = fxSettings();
  check('a new deck keeps each effect\'s defaults, as its own copy', FX_EFFECTS.every((f) => sameParams(s[f], FX_SETTINGS[f])) && s.echo !== FX_SETTINGS.echo && !Object.isFrozen(s.echo));
  const t = fxSettings({ echo: { wet: 2, fb: 0.95 }, reverb: { decay: -1 } });
  check('settings from a deck are held to their ranges, the rest default', t.echo.wet === 1 && t.echo.fb === 0.8 && t.reverb.decay === 0 && t.reverb.wet === 0.4 && sameParams(t.flanger, FX_SETTINGS.flanger));
  check('an unknown effect has no settings', Object.keys(fxParams({ effect: 'phaser', beats: 1, bpm: 120 })).length === 0);
}

// ── Which parts go through the effect ──
check('no part through the effect by default', fxRoute({}).fx.length === 0 && fxRoute({}).dry.join() === PARTS.join());
check('vocals only: drums, bass and other stay dry', (() => {
  const r = fxRoute({ vocals: true, drums: false, bass: false, other: false });
  return r.fx.join() === 'vocals' && r.dry.join() === 'drums,bass,other';
})());
check('drums on alone: only the drums through the effect', fxRoute({ drums: true }).fx.join() === 'drums' && fxRoute({ drums: true }).dry.join() === 'vocals,bass,other');
check('none chosen: every part dry', fxRoute({ vocals: false, drums: false, bass: false, other: false }).fx.length === 0);

// ── The filter knob ──
check('the middle is off', filterSetting(0).type === 'off' && filterSetting(FILTER_DEAD).type === 'off' && filterSetting(-FILTER_DEAD).type === 'off');
check('left is a low-pass, right a high-pass', filterSetting(-0.5).type === 'lowpass' && filterSetting(0.5).type === 'highpass');
check('fully left: the low-pass at 150 Hz with its 4 dB peak', near(filterSetting(-1).hz, FILTER_LP_END_HZ, 1e-6) && near(filterSetting(-1).qDb, FILTER_Q_END_DB));
check('fully right: the high-pass at 6 kHz', near(filterSetting(1).hz, FILTER_HP_END_HZ, 1e-6));
check('just off the middle it starts beyond hearing (no step)', filterSetting(-0.03).hz > 18000 && filterSetting(0.03).hz < 25 && filterSetting(0.03).qDb < -2.5);
{
  let ok = true;
  for (let v = 0.05; v <= 1; v += 0.05) {
    if (!(filterSetting(-v).hz < filterSetting(-(v - 0.05)).hz || v - 0.05 <= FILTER_DEAD)) ok = false;
    if (!(filterSetting(v).hz > filterSetting(v - 0.05).hz || v - 0.05 <= FILTER_DEAD)) ok = false;
  }
  check('the sweep moves one way all along each side', ok);
}
check('out of range holds to the ends', near(filterSetting(-3).hz, filterSetting(-1).hz) && near(filterSetting(9).hz, filterSetting(1).hz));

// ── On: a press or a hold ──
check('a short press of an effect that was off leaves it on', onAfterRelease(false, 120) === true);
check(`held ${HOLD_MS} ms or more, letting go switches it off again`, onAfterRelease(false, HOLD_MS) === false && onAfterRelease(false, 2000) === false);
check('a press of an effect that was on switches it off, short or long', onAfterRelease(true, 50) === false && onAfterRelease(true, 900) === false);

console.log(`\n${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
