// The notice for a desktop library list that did not open whole
// (static/js/storeNotice.js and utils.js storeOpenNotice, #1169).
//
// When the shell restored user-data.json from its backup, or started it empty
// because the backup could not be read either, only logs/setup.log said so.
// store_ready now hands the page a notice naming every file it set aside, and
// the page shows it until OK, which tells the shell it was seen. This checks
// the notice is its own element that leaves the page usable (not inert),
// names each file, shows no file list when there is none, and that OK removes
// it and calls back; and that utils.js keeps what store_ready said and
// forgets it on dismiss. A stand-in document is enough: the module only
// builds elements.
//
// Run:  node tests/js/store-notice.test.mjs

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
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
  getBoundingClientRect() { return { height: 123.4 }; }
}

function makeDocument() {
  const body = new Element('body');
  const app = new Element('div');
  app.id = 'app';
  body.append(app);
  const props = {};
  return {
    body,
    // The root's style, where the space for the #error box below is kept.
    documentElement: {
      style: {
        props,
        setProperty: (name, value) => { props[name] = value; },
        removeProperty: (name) => { delete props[name]; },
      },
    },
    createElement: (tag) => new Element(tag),
    getElementById: (id) => body.all().find((e) => e.id === id) ?? null,
  };
}

const KEPT = ['D:\\Stems\\user-data.json.corrupt-3', 'D:\\Stems\\user-data.json.corrupt-4'];
const { showStoreNotice } = await import('../../static/js/storeNotice.js?case=1');
const doc = makeDocument();
let closed = 0;
const notice = showStoreNotice(
  {
    title: 'Library list started empty',
    message: 'StemDeck could not read your library list or its backup.',
    keptLabel: 'What could not be read was kept:',
    kept: KEPT,
    okLabel: 'OK',
    onClose: () => closed++,
  },
  doc,
);
const inside = notice.all();
const buttons = inside.filter((e) => e.tagName === 'BUTTON');
check('its own element, on the body', notice.parent === doc.body && notice.id === 'store-notice');
check('an alert, not a modal', notice.attributes.role === 'alert' && notice.attributes['aria-modal'] === undefined);
check('the page beneath stays usable', doc.getElementById('app').attributes.inert === undefined);
check('the title comes first, for the Guide', notice.children[0]?.textContent === 'Library list started empty');
check('the message is shown', inside.some((e) => e.textContent === 'StemDeck could not read your library list or its backup.'));
const codes = inside.filter((e) => e.tagName === 'CODE').map((e) => e.textContent);
check('every kept file is named in full', JSON.stringify(codes) === JSON.stringify(KEPT), codes.join());
check('one button: OK, the Guide row', buttons.length === 1 && buttons[0].className === 'store-notice-ok' && buttons[0].textContent === 'OK');
check('shown once', showStoreNotice({ title: 'x', message: 'y', okLabel: 'z' }, doc) === notice);
// #1169 review: it takes the #error box's place, and the box moves below it
// by its height (daw.css), so neither hides the other at any width.
check('the #error box is moved below it', doc.documentElement.style.props['--store-notice-space'] === '134px',
  JSON.stringify(doc.documentElement.style.props));
buttons[0].click();
check('OK removes it', doc.getElementById('store-notice') === null);
check('and gives the space back', !('--store-notice-space' in doc.documentElement.style.props));
check('and calls back once', closed === 1);

const { showStoreNotice: showAgain } = await import('../../static/js/storeNotice.js?case=2');
const doc2 = makeDocument();
const bare = showAgain({ title: 'Library list restored', message: 'm', keptLabel: 'k', kept: [], okLabel: 'OK' }, doc2);
check('no file list when nothing was set aside', !bare.all().some((e) => e.tagName === 'UL' || e.textContent === 'k'));

// utils.js: what store_ready said, until it is dismissed.
console.warn = () => {};
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const calls = [];
const said = { kind: 'restored', kept: [KEPT[0]] };
globalThis.window = {
  __TAURI__: { core: { invoke: async (cmd) => { calls.push(cmd); return cmd === 'store_ready' ? said : null; } } },
};
const utils = await import('../../static/js/utils.js?case=notice');
check('nothing before the store is ready', utils.storeOpenNotice() === null);
await utils.storeReady();
check('the notice store_ready handed over', utils.storeOpenNotice() === said);
await utils.dismissStoreNotice();
check('dismiss forgets it', utils.storeOpenNotice() === null);
check('and tells the shell', calls.includes('store_notice_seen'), calls.join());

const plain = await import('../../static/js/utils.js?case=none');
window.__TAURI__.core.invoke = async () => null;
await plain.storeReady();
check('null when the open lost nothing', plain.storeOpenNotice() === null);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
