// The master volume (#1392): the scale (static/js/masterVolumeModel.js) and
// what the controller does with it (static/js/masterVolume.js): the default
// is today's level, a level clamps, it reaches the mixer's gain, a slider and
// the saved setting follow it, and a bad or missing saved level is today's.
//
// Run:  node tests/js/master-volume.test.mjs

import {
  MASTER_LEVEL_DEFAULT, clampLevel, gainToLevel, levelToGain, levelText,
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

// ── The scale ──
check('the default is 50', MASTER_LEVEL_DEFAULT === 50);
check('the default plays at 0.5, the level every stem was fixed at before', levelToGain(MASTER_LEVEL_DEFAULT) === 0.5);
check('0 is silence and 100 is twice today', levelToGain(0) === 0 && levelToGain(100) === 1);
check('gain and level are each other\'s inverse over every whole level',
  Array.from({ length: 101 }, (_, i) => i).every((i) => gainToLevel(levelToGain(i)) === i));
check('a level past either end clamps', clampLevel(-5) === 0 && clampLevel(250) === 100);
check('a fraction rounds to a whole level', clampLevel(49.6) === 50 && clampLevel(12.2) === 12);
check('anything that is not a finite number is today\'s level',
  [undefined, null, NaN, Infinity, -Infinity, '70', true, {}, []].every((v) => clampLevel(v) === 50));
check('the text is the level in percent', levelText(0) === '0%' && levelText(50) === '50%' && levelText(300) === '100%');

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
let served = { master_volume: 50 };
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
    value: '50', title: '', isConnected: true,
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
check('a slider opens at 50%', a.value === '50' && textA.textContent === '50%' && a.attrs['aria-valuetext'] === '50%');

a.value = '80';
a.fire('input');
check('moving a slider sets the mixer\'s gain', state.masterVolume === 0.8, String(state.masterVolume));
check('the other slider and the text follow it', b.value === '80' && textA.textContent === '80%');
check('the fill follows it', a.style.props['--speed-frac'] === '0.8');

a.value = '400';
a.fire('input');
check('a level past the end clamps to 100', state.masterVolume === 1 && a.value === '100');

a.fire('dblclick');
check('a double-click goes back to today\'s level', state.masterVolume === 0.5 && b.value === '50');
a.value = '20';
a.fire('input');
a.fire('keydown', { key: 'Home' });
check('Home goes back to today\'s level', state.masterVolume === 0.5);

// Only the last move is saved, once, a moment after it.
posted.length = 0;
for (const v of ['10', '30', '65']) { a.value = v; a.fire('input'); }
check('nothing is saved while the slider is still moving', posted.length === 0);
await wait(600);
check('the last level is saved once, as master_volume', posted.length === 1 && posted[0].master_volume === 65, JSON.stringify(posted));

// ── Reading it back at start ──
// A read that finishes after the person already moved a slider leaves it alone.
mv.setMasterLevel(70);
served = { master_volume: 35 };
await mv.loadMasterLevel();
check('a slow read does not undo a level the person just set', state.masterVolume === 0.7);

// A fresh copy of the controller is a page that has just started.
const start = () => import(`../../static/js/masterVolume.js?start=${Math.random()}`);
let fresh = await start();
posted.length = 0;
await fresh.loadMasterLevel();
check('the saved level is restored at start', state.masterVolume === 0.35, String(state.masterVolume));
check('restoring does not save it again', posted.length === 0);

// A bad or missing saved level reads as today's.
for (const bad of [undefined, null, 'loud', 'NaN', true, [], {}]) {
  served = { master_volume: bad };
  state.setMasterVolume(0.1);
  fresh = await start();
  await fresh.loadMasterLevel();
  check(`a saved level of ${JSON.stringify(bad)} reads as 50%`, state.masterVolume === 0.5, String(state.masterVolume));
}
served = {};
state.setMasterVolume(0.1);
await (await start()).loadMasterLevel();
check('no saved level at all reads as 50%', state.masterVolume === 0.5);
served = { master_volume: 900 };
await (await start()).loadMasterLevel();
check('a saved level past the end reads as 100%', state.masterVolume === 1);
globalThis.fetch = async () => { throw new Error('offline'); };
state.setMasterVolume(0.3);
await (await start()).loadMasterLevel();
check('an unreachable server leaves the level as it is', state.masterVolume === 0.3);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
