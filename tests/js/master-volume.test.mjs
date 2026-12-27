// The master volume (#1392): the dB fader's scale (static/js/masterVolumeModel.js)
// and what the controller does with it (static/js/masterVolume.js): 0 dB is
// today's level (a factor of 0.5), +6 dB is a factor of 1, the bottom is -60 dB (a real level, no -inf),
// a level clamps, it reaches the mixer's gain, a slider and the saved setting
// follow it, and a bad or missing saved level is 0 dB.
//
// Run:  node tests/js/master-volume.test.mjs

import {
  MASTER_POS_DEFAULT, MASTER_POS_MAX, MASTER_DB_MIN, MASTER_DB_MAX,
  clampPosition, clampDb, positionToDb, dbToPosition, dbToFactor, factorToDb,
  positionToFactor, factorToPosition, dbText, positionText, stepPosition,
} from '../../static/js/masterVolumeModel.js';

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
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const positions = Array.from({ length: MASTER_POS_MAX + 1 }, (_, i) => i);

// ── The taper ──
check('the default position is 750, three quarters up', MASTER_POS_DEFAULT === 750);
check('the bottom is exactly -60 dB, a finite level', positionToDb(0) === -60 && Number.isFinite(positionToDb(0)) && MASTER_DB_MIN === -60);
check('no position is -inf', positions.every((p) => Number.isFinite(positionToDb(p))));
check('the top is +6 dB', positionToDb(1000) === 6);
check('the default position is 0 dB', positionToDb(MASTER_POS_DEFAULT) === 0);
check('the knots are where the model says',
  positionToDb(0) === -60 && positionToDb(150) === -30 && positionToDb(400) === -12 && positionToDb(750) === 0 && positionToDb(1000) === 6);
check('the dB rises with every step', positions.slice(1).every((p) => positionToDb(p) > positionToDb(p - 1) || p === 1));
check('the taper is finer near 0 dB than at the extremes',
  (positionToDb(751) - positionToDb(750)) < (positionToDb(401) - positionToDb(400))
  && (positionToDb(401) - positionToDb(400)) < (positionToDb(51) - positionToDb(50)));
check('a position is clamped and rounded; junk is 0 dB\'s position',
  clampPosition(-5) === 0 && clampPosition(2000) === 1000 && clampPosition(12.4) === 12
  && [undefined, null, NaN, Infinity, '700', true, {}, []].every((v) => clampPosition(v) === 750));
check('a dB is clamped to -60 .. +6; junk is 0 dB',
  clampDb(-200) === MASTER_DB_MIN && clampDb(40) === MASTER_DB_MAX && clampDb(-3) === -3
  && [undefined, null, NaN, Infinity, '3', true, {}].every((v) => clampDb(v) === 0));

// ── dB and factor ──
check('0 dB is a factor of exactly 0.5, the level every stem was fixed at before', dbToFactor(0) === 0.5);
check('+6 dB is a factor of exactly 1', dbToFactor(6) === 1 && positionToFactor(1000) === 1);
check('past the top is still 1', dbToFactor(20) === 1);
check('the bottom is a factor of 0.5 * 10^-3, not 0', near(positionToFactor(0), 0.0005) && positionToFactor(0) > 0 && near(dbToFactor(-60), 0.0005) && near(dbToFactor(-90), 0.0005));
check('-6 dB is half of 0 dB', near(dbToFactor(-6.020599913279624), 0.25));
check('+3 dB is 0.5 * 10^(3/20)', near(dbToFactor(3), 0.5 * 10 ** (3 / 20)));
check('the default position plays at 0.5', positionToFactor(MASTER_POS_DEFAULT) === 0.5);
check('the factor rises with the position', positions.slice(1).every((p) => positionToFactor(p) > positionToFactor(p - 1)));
check('factor to dB: 0.5 is 0 dB, 1 is +6, 0.0005 is -60, 0 floors at -60',
  factorToDb(0.5) === 0 && factorToDb(1) === 6 && near(factorToDb(0.0005), -60, 1e-9) && factorToDb(0) === -60 && factorToDb(NaN) === 0);

// ── Round trips ──
check('position to dB to position is the same over every position',
  positions.every((p) => dbToPosition(positionToDb(p)) === p));
check('position to factor to position is the same over every position',
  positions.every((p) => factorToPosition(positionToFactor(p)) === p));
check('a level saved to two decimals comes back to the same position (as the controller saves it)',
  positions.every((p) => {
    const db = positionToDb(p);
    const saved = Math.round(db * 100) / 100;
    return dbToPosition(saved) === p;
  }));
check('-60 dB is the bottom and +6 dB is the top', dbToPosition(-60) === 0 && dbToPosition(-90) === 0 && dbToPosition(6) === 1000 && dbToPosition(0) === 750);

// ── The readout ──
check('0 dB reads "0 dB"', dbText(0) === '0 dB' && positionText(750) === '0 dB');
check('a boost has a plus sign: "+3.5 dB", "+6 dB"', dbText(3.5) === '+3.5 dB' && positionText(1000) === '+6 dB');
check('a cut has a minus sign: "-12 dB", "-0.5 dB"', dbText(-12) === '-12 dB' && positionText(400) === '-12 dB' && dbText(-0.5) === '-0.5 dB');
check('the bottom reads "-60 dB"', positionText(0) === '-60 dB' && dbText(-60) === '-60 dB' && dbText(-90) === '-60 dB');
check('one decimal at most, a tiny value is "0 dB" not "-0 dB" or "+0 dB"',
  dbText(-3.14159) === '-3.1 dB' && dbText(0.04) === '0 dB' && dbText(-0.04) === '0 dB');
check('the readout never uses a typographic dash or minus', positions.every((p) => /^[-+]?[0-9.]+ dB$/.test(positionText(p))));

// ── Keys ──
check('Up is 1 dB: from 0 dB to +1 dB, from +5.5 dB to the top', positionToDb(stepPosition(750, 1)) > 0.9 && positionToDb(stepPosition(750, 1)) < 1.1
  && stepPosition(dbToPosition(5.5), 1) === 1000);
check('Down is 1 dB: from 0 dB to -1 dB', near(positionToDb(stepPosition(750, -1)), -1, 0.02));
check('Page Down is 6 dB', near(positionToDb(stepPosition(750, -6)), -6, 0.05));
check('the ends stop the keys', stepPosition(1000, 1) === 1000 && stepPosition(0, -1) === 0);
check('Up from the bottom leaves -60 dB; Down reaches it', stepPosition(0, 1) > 0 && positionToDb(stepPosition(0, 1)) > -60 && stepPosition(1, -1) === 0);
check('a key press always moves at least one step',
  positions.filter((p) => p < 1000).every((p) => stepPosition(p, 1) > p) && positions.filter((p) => p > 0).every((p) => stepPosition(p, -1) < p));
check('holding Down from 0 dB reaches -60 dB and stops', (() => { let p = 750; for (let i = 0; i < 200 && p > 0; i++) p = stepPosition(p, -1); return p === 0; })());

// ── The controller, with a page stand-in ──
const anything = () => new Proxy(function () {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'length' ? 0 : anything()),
  apply: () => anything(),
  set: () => true,
});
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.document = {
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  addEventListener() {},
  createElement: () => anything(),
  body: anything(),
  documentElement: { dataset: {}, lang: 'en', classList: { toggle() {}, add() {}, remove() {}, contains: () => false } },
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};

// The settings API: what GET answers, and every POST body.
let served = { master_volume_db: 0 };
const posted = [];
globalThis.fetch = async (url, opts = {}) => {
  if (opts.method === 'POST') {
    posted.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({}) };
  }
  return { ok: true, json: async () => served };
};

const state = await import('../../static/js/state.js');
const mv = await import('../../static/js/masterVolume.js');

// A range input stand-in: the listeners by type, a value, and a style.
function fakeSlider() {
  const on = new Map();
  const attrs = {};
  return {
    value: '750', title: '', isConnected: true,
    style: { props: {}, setProperty(k, v) { this.props[k] = v; } },
    setAttribute: (k, v) => { attrs[k] = v; }, attrs,
    addEventListener: (type, fn) => on.set(type, [...(on.get(type) || []), fn]),
    removeEventListener() {},
    fire(type, props = {}) {
      const e = { type, key: '', preventDefault() {}, stopPropagation() {}, ...props };
      for (const fn of on.get(type) || []) fn(e);
    },
  };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

check('a fresh start plays at 0.5, as before', state.masterVolume === 0.5);

const a = fakeSlider();
const b = fakeSlider();
const textA = { textContent: '' };
mv.bindMasterVolumeSlider(a, textA);
mv.bindMasterVolumeSlider(b);
check('a slider opens at 0 dB', a.value === '750' && textA.textContent === '0 dB' && a.attrs['aria-valuetext'] === '0 dB');

a.value = '1000';
a.fire('input');
check('the top sets the mixer\'s gain to exactly 1', state.masterVolume === 1, String(state.masterVolume));
check('the other slider and the text follow it', b.value === '1000' && textA.textContent === '+6 dB' && a.attrs['aria-valuetext'] === '+6 dB');
check('the fill follows it', a.style.props['--speed-frac'] === '1');

a.value = '400';
a.fire('input');
check('-12 dB plays at 0.5 * 10^(-12/20)', near(state.masterVolume, 0.5 * 10 ** (-12 / 20)) && textA.textContent === '-12 dB');

a.value = '0';
a.fire('input');
check('the bottom plays at -60 dB, not silence, and reads -60 dB', near(state.masterVolume, 0.0005) && textA.textContent === '-60 dB', String(state.masterVolume));

a.value = '5000';
a.fire('input');
check('a position past the end clamps to the top', state.masterVolume === 1 && a.value === '1000');

a.fire('dblclick');
check('a double-click goes back to 0 dB, a gain of 0.5', state.masterVolume === 0.5 && b.value === '750' && textA.textContent === '0 dB');
a.value = '20';
a.fire('input');
a.fire('keydown', { key: 'Home' });
check('Home goes back to 0 dB', state.masterVolume === 0.5);

// Arrow keys step in dB; Page keys by 6 dB; with a modifier the key is left alone.
let prevented = 0;
const key = (k, extra = {}) => a.fire('keydown', { key: k, preventDefault() { prevented++; }, ...extra });
key('ArrowDown');
check('Arrow Down is -1 dB', near(mv.getMasterPosition() && positionToDb(mv.getMasterPosition()), -1, 0.02) && textA.textContent === '-1 dB', textA.textContent);
key('ArrowUp'); key('ArrowRight');
check('Arrow Up and Right are +1 dB each', textA.textContent === '+1 dB', textA.textContent);
key('PageDown');
check('Page Down is -6 dB', textA.textContent === '-5 dB', textA.textContent);
check('the arrow keys are taken, so the browser does not also move the slider', prevented === 4, String(prevented));
key('ArrowUp', { shiftKey: true });
check('a key with a modifier is left alone', textA.textContent === '-5 dB' && prevented === 4);
a.fire('dblclick');

// Only the last move is saved, once, a moment after it, in dB.
posted.length = 0;
for (const v of ['100', '300', '400']) { a.value = v; a.fire('input'); }
check('nothing is saved while the slider is still moving', posted.length === 0);
await wait(600);
check('the last level is saved once, as master_volume_db', posted.length === 1 && posted[0].master_volume_db === -12, JSON.stringify(posted));
a.value = '0';
a.fire('input');
await wait(600);
check('the bottom is saved as -60', posted.at(-1).master_volume_db === -60, JSON.stringify(posted));
a.value = '1000';
a.fire('input');
await wait(600);
check('the top is saved as 6', posted.at(-1).master_volume_db === 6, JSON.stringify(posted));

// ── Reading it back at start ──
// A read that finishes after the person already moved a slider leaves it alone.
mv.setMasterPosition(700);
served = { master_volume_db: -30 };
await mv.loadMasterLevel();
check('a slow read does not undo a level the person just set', near(state.masterVolume, positionToFactor(700)));

// A fresh copy of the controller is a page that has just started.
const start = () => import(`../../static/js/masterVolume.js?start=${Math.random()}`);
let fresh = await start();
posted.length = 0;
await fresh.loadMasterLevel();
check('the saved level is restored at start', near(state.masterVolume, 0.5 * 10 ** (-30 / 20)), String(state.masterVolume));
check('restoring does not save it again', posted.length === 0);
served = { master_volume_db: -60 };
await (await start()).loadMasterLevel();
check('a saved -60 restores the bottom', near(state.masterVolume, 0.0005));
served = { master_volume_db: -90 };
await (await start()).loadMasterLevel();
check('a saved -90 (older value) reads as -60 dB', near(state.masterVolume, 0.0005));
served = { master_volume_db: 6 };
await (await start()).loadMasterLevel();
check('a saved +6 restores the top', state.masterVolume === 1);

// A bad or missing saved level reads as 0 dB.
for (const bad of [undefined, null, 'loud', 'NaN', true, [], {}]) {
  served = { master_volume_db: bad };
  state.setMasterVolume(0.1);
  fresh = await start();
  await fresh.loadMasterLevel();
  check(`a saved level of ${JSON.stringify(bad)} reads as 0 dB`, state.masterVolume === 0.5, String(state.masterVolume));
}
served = {};
state.setMasterVolume(0.1);
await (await start()).loadMasterLevel();
check('no saved level at all reads as 0 dB', state.masterVolume === 0.5);
served = { master_volume_db: 900 };
await (await start()).loadMasterLevel();
check('a saved level past the end reads as +6 dB', state.masterVolume === 1);
served = { master_volume_db: -900 };
await (await start()).loadMasterLevel();
check('a saved level below the floor reads as -60 dB', near(state.masterVolume, 0.0005));
globalThis.fetch = async () => { throw new Error('offline'); };
state.setMasterVolume(0.3);
await (await start()).loadMasterLevel();
check('an unreachable server leaves the level as it is', state.masterVolume === 0.3);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
