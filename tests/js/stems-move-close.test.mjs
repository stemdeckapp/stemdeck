// What the page shows for a close during a stems move
// (static/js/stemsMoveClose.js, #1167 review).
//
// The close waits for the whole move, which can take minutes, so the first
// close is told it waits, with the move's progress read every second, and a
// later one is asked whether to close now. This checks the waiting notice
// shows the progress and stops reading once the move is over, and that the
// question has its two Guide-named buttons: Close now calls back and stays
// disabled, Keep moving removes the question. A stand-in document and timers
// are enough: the module only builds elements.
//
// Run:  node tests/js/stems-move-close.test.mjs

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
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn({ currentTarget: this }); }
  focus() { this.focused = true; }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}

function makeDocument() {
  const body = new Element('body');
  return {
    body,
    createElement: (tag) => new Element(tag),
    getElementById: (id) => body.all().find((e) => e.id === id) ?? null,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const { showCloseWaiting, showCloseConfirm } = await import('../../static/js/stemsMoveClose.js');

// The waiting notice.
const doc = makeDocument();
const ticks = [];
const timers = {
  setInterval: (fn) => { ticks.push(fn); return 7; },
  clearInterval: (id) => { timers.cleared = id; },
};
const answers = [
  { moving: true, done: 3, total: 10 },
  { moving: true, done: 7, total: 10 },
  { moving: false, done: 10, total: 10 },
];
let reads = 0;
const wait = showCloseWaiting(
  {
    message: 'StemDeck closes as soon as the stems folder has finished moving.',
    progressText: (done, total) => `Moving item ${done} of ${total}.`,
    readProgress: async () => answers[Math.min(reads++, answers.length - 1)],
  },
  doc,
  timers,
);
await settle();
const progress = wait.all().find((e) => e.className === 'stems-move-wait-progress');
check('its own element, on the body', wait.parent === doc.body && wait.id === 'stems-move-wait');
check('a status, not a modal', wait.attributes.role === 'status' && wait.attributes['aria-modal'] === undefined);
check('the message is shown', wait.all().some((e) => e.textContent.startsWith('StemDeck closes as soon')));
check('the progress is read at once', progress.textContent === 'Moving item 3 of 10.', progress.textContent);
await ticks[0]();
check('and every tick', progress.textContent === 'Moving item 7 of 10.', progress.textContent);
await ticks[0]();
check('reading stops once the move is over', timers.cleared === 7);
check('shown once', showCloseWaiting({ message: 'x', progressText: () => '', readProgress: async () => null }, doc, timers) === wait);

// The question a second close asks.
let closed = 0;
let kept = 0;
const ask = showCloseConfirm(
  {
    title: 'Close StemDeck while the stems folder is moving?',
    message: 'The move stops where it is, and nothing is lost.',
    closeLabel: 'Close now',
    keepLabel: 'Keep moving',
    onClose: () => closed++,
    onKeep: () => kept++,
  },
  doc,
);
const buttons = ask.all().filter((e) => e.tagName === 'BUTTON');
const closeNow = buttons.find((b) => b.className === 'stems-close-now');
const keep = buttons.find((b) => b.className === 'stems-keep-moving');
check('a modal question', ask.id === 'stems-move-close-confirm' && ask.attributes['aria-modal'] === 'true');
check('titled, for the Guide and a screen reader', ask.attributes['aria-labelledby'] === 'stems-move-close-title');
check('two buttons, the Guide rows', buttons.length === 2 && closeNow?.textContent === 'Close now' && keep?.textContent === 'Keep moving');
check('Keep moving has the focus', keep.focused === true);
closeNow.click();
check('Close now calls back once', closed === 1);
check('and cannot be pressed again', closeNow.disabled && keep.disabled);

const doc2 = makeDocument();
const { showCloseConfirm: askAgain } = await import('../../static/js/stemsMoveClose.js?case=2');
const second = askAgain({ title: 't', message: 'm', closeLabel: 'c', keepLabel: 'k', onKeep: () => kept++ }, doc2);
second.all().find((e) => e.className === 'stems-keep-moving').click();
check('Keep moving takes the question away', doc2.getElementById('stems-move-close-confirm') === null && kept === 1);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
