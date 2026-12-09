// A control's reset to its default (static/js/controlReset.js): a
// double-click or Home calls the control's own setter, takes the event so
// nothing under it acts on it, and other keys pass through untouched.
//
// Run:  node tests/js/control-reset.test.mjs

import { isResetKey, bindReset } from '../../static/js/controlReset.js';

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

// A stand-in element: listeners by type, and an event that records what was taken.
function fakeEl() {
  const on = new Map();
  return {
    addEventListener: (type, fn) => on.set(type, [...(on.get(type) || []), fn]),
    removeEventListener: (type, fn) => on.set(type, (on.get(type) || []).filter((f) => f !== fn)),
    fire(type, props = {}) {
      const e = { type, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...props };
      for (const fn of on.get(type) || []) fn(e);
      return e;
    },
    count: (type) => (on.get(type) || []).length,
  };
}

check('Home asks for the default', isResetKey({ key: 'Home' }));
check('Home with a modifier does not', !isResetKey({ key: 'Home', shiftKey: true }) && !isResetKey({ key: 'Home', ctrlKey: true }) && !isResetKey({ key: 'Home', metaKey: true }) && !isResetKey({ key: 'Home', altKey: true }));
check('End, 0 and the arrows do not', ['End', '0', 'ArrowUp', 'ArrowLeft'].every((key) => !isResetKey({ key })));
check('no event is no reset', !isResetKey(null) && !isResetKey(undefined));

{
  // A fader whose default is 0.8, moved to 0.3: what its own setter does.
  let value = 0.3;
  const applied = [];
  const setter = (v) => { value = v; applied.push(v); };
  const el = fakeEl();
  const off = bindReset(el, () => setter(0.8));

  const dbl = el.fire('dblclick');
  check('a double-click puts it at its default through its setter', value === 0.8 && applied.length === 1);
  check('the double-click is taken, so nothing under it acts on it', dbl.prevented && dbl.stopped);

  value = 0.1;
  const home = el.fire('keydown', { key: 'Home' });
  check('Home does the same reset', value === 0.8 && applied.length === 2);
  check('Home is taken: a range input does not also jump to its minimum', home.prevented && home.stopped);

  value = 0.1;
  const end = el.fire('keydown', { key: 'End' });
  const arrow = el.fire('keydown', { key: 'ArrowUp' });
  check('other keys leave the value and pass through', value === 0.1 && !end.prevented && !end.stopped && !arrow.prevented && applied.length === 2);

  const shiftHome = el.fire('keydown', { key: 'Home', shiftKey: true });
  check('Shift+Home is not a reset', value === 0.1 && !shiftHome.prevented);

  off();
  el.fire('dblclick');
  el.fire('keydown', { key: 'Home' });
  check('unwired, neither resets any more', value === 0.1 && applied.length === 2 && el.count('dblclick') === 0 && el.count('keydown') === 0);
}

{
  // Two resets in a row land on the default, not past it (a double-click
  // after the first click already moved a range input).
  let value = 0;
  const el = fakeEl();
  bindReset(el, () => { value = 0; });
  value = 5;
  el.fire('dblclick');
  el.fire('dblclick');
  check('a reset is idempotent', value === 0);
}

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed === 0 ? 0 : 1);
