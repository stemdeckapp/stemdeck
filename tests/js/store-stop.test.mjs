// The stop for a desktop library list that cannot be opened (static/js/storeStop.js, #1023).
//
// The page reads and writes nothing more once the store cannot be opened, so
// the message has to stay. It used to be the shared #error box, which its own
// close button, Escape, every import submit and any later error could hide or
// replace, leaving a stopped page with no message. This checks the overlay is
// its own element outside #error, has no close control, has the one Try again
// (the Guide's .store-retry-btn), makes the page beneath inert, and is shown
// once. A stand-in document is enough: the module only builds elements.
//
// Run:  node tests/js/store-stop.test.mjs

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

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.parent = null;
    this.id = '';
    this.className = '';
    this.textContent = '';
    this.disabled = false;
    this.focused = false;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ currentTarget: this }); }
  focus() { this.focused = true; }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}

function makeDocument() {
  const body = new Element('body');
  const app = new Element('div');
  app.id = 'app';
  const error = new Element('div');
  error.id = 'error';
  app.append(error);
  body.append(app);
  return {
    body,
    createElement: (tag) => new Element(tag),
    getElementById: (id) => body.all().find((e) => e.id === id) ?? null,
  };
}

const { showStoreStop } = await import('../../static/js/storeStop.js');
const doc = makeDocument();
let retries = 0;
const overlay = showStoreStop(
  { message: 'StemDeck cannot open your library list right now.', retryLabel: 'Try again', onRetry: () => retries++ },
  doc,
);

const inside = overlay.all();
const buttons = inside.filter((e) => e.tagName === 'BUTTON');
check('its own element, on the body', overlay.parent === doc.body && overlay.id === 'store-stop');
check('not inside the #error box', !doc.getElementById('error').all().includes(overlay));
check('an alert dialog', overlay.attributes.role === 'alertdialog' && overlay.attributes['aria-modal'] === 'true');
check('the message is shown', inside.some((e) => e.textContent === 'StemDeck cannot open your library list right now.'));
check('one button only: no close control', buttons.length === 1, buttons.map((b) => b.className).join());
check('it is Try again, the Guide row', buttons[0]?.className === 'store-retry-btn' && buttons[0]?.textContent === 'Try again');
check('it has the focus', buttons[0]?.focused === true);
check('the page beneath is inert', doc.getElementById('app').attributes.inert === '');
buttons[0].click();
check('Try again runs once', retries === 1);
check('and cannot be pressed twice', buttons[0].disabled === true);

const again = showStoreStop({ message: 'other', retryLabel: 'x', onRetry: () => {} }, doc);
check('shown once', again === overlay && doc.body.children.filter((e) => e.id === 'store-stop').length === 1);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
