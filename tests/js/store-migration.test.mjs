// The one-time localStorage to desktop store copy (static/js/utils.js).
//
// mark_store_migration_done lets the next upgrade clear WebKit's data, and
// localStorage with it (clear_webkit_data, macOS). So it is written only once
// every key that needed copying is in the store: a key whose store_set failed
// is tried again on the next start, never cleared away (#1023). Each key is
// decided on its own, so a run that stopped after the fixed keys still copies
// the mixes next time, and a key the store already holds is never replaced by
// the older localStorage copy.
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

// A desktop store held in `stored`; `fail(cmd, args)` returns an error to
// throw for that call, or nothing.
function bridge(stored = {}, fail = () => null) {
  const calls = [];
  window.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        const error = fail(cmd, args);
        if (error) throw error;
        if (cmd === 'store_get') return args.key in stored ? stored[args.key] : null;
        if (cmd === 'store_set') stored[args.key] = args.value;
        return null;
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
  const calls = bridge();
  const utils = await load();
  await utils.runStoreMigrationIfNeeded();
  check('the keys are copied', JSON.stringify(wrote(calls)) === JSON.stringify(['stemdeck.folders', 'stemdeck:mix:e2e0deadbeef']), JSON.stringify(wrote(calls)));
  check('an unreadable key is skipped, not a failure', marked(calls));
}

// 2. One key's save fails: the others are still copied, the flag is not
// written, and the next start tries again.
{
  local(items);
  const calls = bridge({}, (cmd, args) =>
    cmd === 'store_set' && args.key === 'stemdeck.folders' ? 'could not save user-data.json: access denied' : null);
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
  const calls = bridge({}, (cmd) => (cmd === 'store_set' ? 'user-data-unavailable: not saved' : null));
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
  const calls = bridge();
  const utils = await load();
  await utils.runStoreMigrationIfNeeded();
  check('fresh install: nothing copied', wrote(calls).length === 0);
  check('fresh install: the flag is written', marked(calls));
}

// 5. The review case: the fixed keys were copied, then the store went out of
// reach before a mix was. On the next start (Try again) the fixed keys are in
// the store, and the mix must still be copied before the flag is written.
{
  const mixes = {
    'stemdeck.folders': '{"v":1,"folders":[]}',
    'stemdeck:mix:aaa': '{"lanes":[1]}',
    'stemdeck:mix:bbb': '{"lanes":[2]}',
  };
  local(mixes);
  const stored = {};
  let reachable = true;
  const first = bridge(stored, (cmd, args) => {
    if (cmd === 'store_set' && args.key === 'stemdeck:mix:bbb') reachable = false;
    return reachable ? null : 'user-data-unavailable: user-data.json could not be read';
  });
  let utils = await load();
  utils.onStoreUnavailable(() => {});
  await utils.runStoreMigrationIfNeeded();
  check('first start: stopped before the last mix', !('stemdeck:mix:bbb' in stored) && !marked(first), JSON.stringify(stored));

  const second = bridge(stored);
  utils = await load();
  await utils.runStoreMigrationIfNeeded();
  check('next start: the missing mix is copied', JSON.stringify(stored['stemdeck:mix:bbb']) === '{"lanes":[2]}', JSON.stringify(stored));
  check('next start: only what was missing', JSON.stringify(wrote(second)) === JSON.stringify(['stemdeck:mix:bbb']), JSON.stringify(wrote(second)));
  check('next start: then the flag', marked(second));
}

// 6. A key the store already holds is not replaced by the localStorage copy,
// even when another key needs copying.
{
  local({
    'stemdeck.folders': '{"v":1,"folders":["old"]}',
    'stemdeck:mix:ccc': '{"lanes":["old"]}',
  });
  const stored = { 'stemdeck:mix:ccc': { lanes: ['new'] } };
  const calls = bridge(stored);
  const utils = await load();
  await utils.runStoreMigrationIfNeeded();
  check('the store keeps its own value', JSON.stringify(stored['stemdeck:mix:ccc']) === '{"lanes":["new"]}', JSON.stringify(stored));
  check('only the missing key is written', JSON.stringify(wrote(calls)) === JSON.stringify(['stemdeck.folders']), JSON.stringify(wrote(calls)));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
