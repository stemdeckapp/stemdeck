// The one-time localStorage to desktop store copy (static/js/utils.js).
//
// mark_store_migration_done lets the next upgrade clear WebKit's data, and
// localStorage with it (clear_webkit_data, macOS). So it is written only once
// every key that needed copying is in the store: a key whose store_set failed
// is tried again on the next start, never cleared away (#1023).
//
// Run:  node tests/js/store-migration.test.mjs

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

const warnings = [];
console.warn = (...args) => warnings.push(args.map(String).join(' '));
globalThis.window = {};

function local(items) {
  const keys = Object.keys(items);
  globalThis.localStorage = {
    getItem: (k) => (k in items ? items[k] : null),
    setItem: () => {},
    key: (i) => keys[i] ?? null,
    get length() { return keys.length; },
  };
}

function bridge(answer) {
  const calls = [];
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        return answer(cmd, args);
      },
    },
  };
  return calls;
}

let copies = 0;
const load = () => import(`../../static/js/utils.js?case=${++copies}`);
const wrote = (calls) => calls.filter((c) => c.cmd === 'store_set').map((c) => c.args.key);
const marked = (calls) => calls.some((c) => c.cmd === 'mark_store_migration_done');

const items = {
  'stemdeck.folders': '{"v":1,"folders":[]}',
  'stemdeck:mix:e2e0deadbeef': '{"lanes":[]}',
  'stemdeck:mix:broken': '{"lanes":',
};

// 1. Every key copied: the flag is written.
{
  local(items);
  const calls = bridge(() => null);
  const utils = await load();
  await utils.runStoreMigrationIfNeeded();
  check('the keys are copied', JSON.stringify(wrote(calls)) === JSON.stringify(['stemdeck.folders', 'stemdeck:mix:e2e0deadbeef']), JSON.stringify(wrote(calls)));
  check('an unreadable key is skipped, not a failure', marked(calls));
}

// 2. One key's save fails: the others are still copied, the flag is not
// written, and the next start tries again.
{
  local(items);
  const calls = bridge((cmd, args) => {
    if (cmd === 'store_set' && args.key === 'stemdeck.folders') throw 'could not save user-data.json: access denied';
    return null;
  });
  const utils = await load();
  warnings.length = 0;
  await utils.runStoreMigrationIfNeeded();
  check('the other key is still copied', wrote(calls).includes('stemdeck:mix:e2e0deadbeef'), JSON.stringify(wrote(calls)));
  check('no flag after a failed copy', !marked(calls));
  check('logged', warnings.some((w) => w.includes('migration incomplete')), warnings.join(' | '));
}

// 3. The store cannot be reached mid-copy: reported as unavailable, no flag.
{
  local(items);
  const calls = bridge((cmd) => {
    if (cmd === 'store_set') throw 'user-data-unavailable: not saved';
    return null;
  });
  const utils = await load();
  const seen = [];
  utils.onStoreUnavailable((err) => seen.push(String(err)));
  await utils.runStoreMigrationIfNeeded();
  check('reported as unavailable', seen.length === 1, seen.join(' | '));
  check('no flag while unavailable', !marked(calls));
}

// 4. Nothing to copy (a fresh install): the flag is written.
{
  local({});
  const calls = bridge(() => null);
  const utils = await load();
  await utils.runStoreMigrationIfNeeded();
  check('fresh install: nothing copied', wrote(calls).length === 0);
  check('fresh install: the flag is written', marked(calls));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
