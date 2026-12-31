// The waveform detail setting's store (static/js/waveDetail.js): Standard when
// nothing or nonsense is stored, clamped steps, saved, and listeners told once
// per change.
//
// Run:  node tests/js/wave-detail.test.mjs

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
};

// Each case needs a fresh module, because the level is read once at load.
let n = 0;
const load = () => import(`../../static/js/waveDetail.js?case=${n++}`);

{
  store.clear();
  const m = await load();
  check("nothing stored is Standard", m.getWaveDetail() === 0);
}
{
  store.clear();
  store.set("stemdeck.waveDetail", "2");
  const m = await load();
  check("a stored step is read back", m.getWaveDetail() === 2);
}
{
  store.clear();
  store.set("stemdeck.waveDetail", "banana");
  const m = await load();
  check("nonsense stored is Standard", m.getWaveDetail() === 0);
}
{
  store.clear();
  store.set("stemdeck.waveDetail", "99");
  const m = await load();
  check("a step past the end is the last step", m.getWaveDetail() === 3);
}
{
  store.clear();
  const m = await load();
  const seen = [];
  m.onWaveDetailChange((v) => seen.push(v));
  check("setting returns the level in force", m.setWaveDetail(3) === 3 && m.getWaveDetail() === 3);
  check("it is saved", store.get("stemdeck.waveDetail") === "3");
  m.setWaveDetail(3);
  check("the same level tells no one", seen.length === 1 && seen[0] === 3);
  check("a level is clamped", m.setWaveDetail(-5) === 0 && m.setWaveDetail("1") === 1);
}
{
  store.clear();
  const m = await load();
  globalThis.localStorage = { getItem: () => null, setItem: () => { throw new Error("full"); } };
  const warn = console.warn;
  console.warn = () => {};
  const level = m.setWaveDetail(2);
  console.warn = warn;
  check("a storage failure still applies the level for this session", level === 2 && m.getWaveDetail() === 2);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
