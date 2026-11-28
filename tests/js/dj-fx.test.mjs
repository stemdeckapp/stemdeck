// DJ Mode: a deck's filter knob and effect strip (static/js/dj/djFx.js).
//
// The beat-to-time mapping (the echo's repeat, the reverb's length, the
// flanger's sweep, at the deck's playing tempo), which parts go through the
// effect, the filter knob's sweep and the On button's press or hold. The
// sound itself is checked in tests/e2e/dj-effects.spec.mjs.
//
// Run:  node tests/js/dj-fx.test.mjs

import {
  FX_EFFECTS, FX_BEATS, FX_PARTS, FX_DEFAULTS, beatSeconds, fxParams, fxRoute, beatLabel,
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
check('a new deck: echo, half amount, half a beat, off', FX_DEFAULTS.effect === 'echo' && FX_DEFAULTS.amount === 0.5 && FX_DEFAULTS.beats === 0.5 && FX_DEFAULTS.on === false);

// ── Beats to time ──
check('a beat at 120 BPM is 0.5 s', near(beatSeconds(1, 120), 0.5));
check('half a beat at 128 BPM is 234.375 ms', near(beatSeconds(0.5, 128), 0.234375));
check('2 beats at 90 BPM is 1.333 s', near(beatSeconds(2, 90), 4 / 3));
check('no tempo counts as 120', near(beatSeconds(1, null), 0.5) && near(beatSeconds(1, 0), 0.5));
for (const [beats, bpm, sec] of [[0.25, 120, 0.125], [0.5, 120, 0.25], [1, 120, 0.5], [2, 120, 1], [1, 124.8, 60 / 124.8], [0.5, 120 * 0.92, 30 / (120 * 0.92)]]) {
  const p = fxParams({ effect: 'echo', amount: 0.5, beats, bpm });
  check(`echo: ${beatLabel(beats)} beat at ${bpm.toFixed(1)} BPM repeats every ${(sec * 1000).toFixed(2)} ms`, near(p.time, sec) && p.sync === 'off', JSON.stringify(p));
}
check('echo follows the playing tempo: +4% is a 4% shorter repeat', near(fxParams({ effect: 'echo', amount: 0.5, beats: 1, bpm: 124.8 }).time * 1.04, fxParams({ effect: 'echo', amount: 0.5, beats: 1, bpm: 120 }).time));
check('echo holds to the delay pedal\'s 2 s', fxParams({ effect: 'echo', amount: 0.5, beats: 2, bpm: 40 }).time === 2);
check('reverb rings four times the beats: 1 is a bar (2 s at 120)', near(fxParams({ effect: 'reverb', amount: 0.5, beats: 1, bpm: 120 }).decay, 2));
check('reverb at 1/4 at 120 rings half a second', near(fxParams({ effect: 'reverb', amount: 0.5, beats: 0.25, bpm: 120 }).decay, 0.5));
check('reverb holds to the pedal\'s 10 s', fxParams({ effect: 'reverb', amount: 0.5, beats: 2, bpm: 40 }).decay === 10);
check('flanger sweeps once in four times the beats: 1 at 120 is 0.5 Hz', near(fxParams({ effect: 'flanger', amount: 0.5, beats: 1, bpm: 120 }).rate, 0.5));
check('flanger at 1/4 at 120 is 2 Hz', near(fxParams({ effect: 'flanger', amount: 0.5, beats: 0.25, bpm: 120 }).rate, 2));
// The amount: more of the effect, never past the pedals' limits.
{
  const lo = fxParams({ effect: 'echo', amount: 0, beats: 1, bpm: 120 });
  const hi = fxParams({ effect: 'echo', amount: 1, beats: 1, bpm: 120 });
  check('echo: more amount is more level and more repeats', hi.mix > lo.mix && hi.fb > lo.fb && hi.fb < 0.98 && hi.mix <= 1);
  const f = fxParams({ effect: 'flanger', amount: 1, beats: 1, bpm: 120 });
  check('flanger: its feedback stays inside the chorus pedal\'s 0.9', f.fb <= 0.9 && f.mix <= 1);
  check('amount is held to 0 to 1', near(fxParams({ effect: 'reverb', amount: 7, beats: 1, bpm: 120 }).mix, fxParams({ effect: 'reverb', amount: 1, beats: 1, bpm: 120 }).mix));
}

// ── Which parts go through the effect ──
check('every part through the effect by default', fxRoute({}).fx.join() === PARTS.join() && fxRoute({}).dry.length === 0);
check('vocals only: drums, bass and other stay dry', (() => {
  const r = fxRoute({ vocals: true, drums: false, bass: false, other: false });
  return r.fx.join() === 'vocals' && r.dry.join() === 'drums,bass,other';
})());
check('drums off: the rest through the effect', fxRoute({ drums: false }).dry.join() === 'drums' && fxRoute({ drums: false }).fx.join() === 'vocals,bass,other');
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
