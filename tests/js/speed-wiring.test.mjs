// What else follows the Studio's speed above 1x (#1141), besides the engines
// (tests/js/audio-routing.test.mjs, alt-source.test.mjs):
//
//   - the click: it joins the lanes ahead of the stretch, where above 1x the
//     song runs `sourceScale` times faster than it sounds, so its voice is
//     rendered for sampleRate / scale (metronome.js)
//   - the EQ panels: a lane's spectrum is read against sampleRate / scale,
//     and its curve drawn at that rate, flat past where the song ends
//     (eqEngine.js spectrumSampleRate, curveBasis)
//
// At 1x and below the scale is 1 and each is what it always was.
//
// Run:  node tests/js/speed-wiring.test.mjs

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

// eqEngine.js reaches the page through state.js and mixer.js at import;
// enough of a page for them to load.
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

const { createMetronome, LEVEL_DOWNBEAT } = await import('../../static/js/metronome.js');
const { renderVoice, DEFAULT_CLICK_SOUND } = await import('../../static/js/clickSounds.js');
const eq = await import('../../static/js/eqEngine.js');
const { setAudioEngine } = await import('../../static/js/state.js');

// ── The click's voice ──
function clickAt(scale) {
  const made = [];
  const ctx = {
    currentTime: 0,
    sampleRate: 48000,
    createGain: () => ({ gain: { value: 1, setTargetAtTime() {} }, connect() {}, disconnect() {} }),
    createBuffer: (ch, length, sampleRate) => ({ length, sampleRate, copyToChannel() {} }),
    createBufferSource: () => {
      const s = { buffer: null, connect() {}, disconnect() {}, start() {}, stop() {} };
      made.push(s);
      return s;
    },
  };
  const engine = {
    audioContext: ctx,
    getMasterNode: () => ({}),
    sourceTimeToCtxTime: (t) => t + 1,
    ctxTimeToSourceTime: (c) => c - 1,
    isClockReady: () => true,
    getScheduleEpoch: () => 0,
    sourceScale: () => scale,
  };
  const metro = createMetronome(engine, [0, 1, 2, 3], { beatsPerBar: 4 });
  metro.playCountIn([{ time: 0.5, level: LEVEL_DOWNBEAT }]);
  metro.destroy?.();
  return made.at(-1)?.buffer;
}
{
  const plain = renderVoice(DEFAULT_CLICK_SOUND, LEVEL_DOWNBEAT, 48000).length;
  const one = clickAt(1);
  const fast = clickAt(1.5);
  check('click: at scale 1 the voice is the one rendered at the context rate', one?.length === plain && one.sampleRate === 48000, `${one?.length} against ${plain}`);
  const want = renderVoice(DEFAULT_CLICK_SOUND, LEVEL_DOWNBEAT, 48000 / 1.5).length;
  check('click: at 1.5x it is rendered for sampleRate / 1.5, so it is 1 / 1.5 as long, at the context rate',
    fast?.length === want && Math.abs(fast.length - plain / 1.5) <= 1 && fast.sampleRate === 48000, `${fast?.length} frames, ${plain} at 1x`);
}

// ── The EQ panels ──
{
  let scale = 1;
  setAudioEngine({ audioContext: { sampleRate: 48000 }, supportsEq: true, sourceScale: () => scale });
  const node = { context: { sampleRate: 48000 } };
  const freqs = Float64Array.from([20, 1000, 15000, 20000]);
  check('spectrum: at 1x a lane tap is read at the context rate', eq.spectrumSampleRate('bass', node) === 48000);
  let basis = eq.curveBasis('bass', freqs);
  check('curve: at 1x it is drawn at the live rate, at the frequencies asked', basis.rate === 48000 && basis.at === freqs);
  scale = 1.5;
  check('spectrum: at 1.5x a lane tap is read against 32 kHz, its bins back on the song', eq.spectrumSampleRate('bass', node) === 32000);
  check('spectrum: the master tap is after the stretch, at the context rate', eq.spectrumSampleRate(eq.MASTER, node) === 48000);
  basis = eq.curveBasis('bass', freqs);
  check('curve: at 1.5x it is drawn at 32 kHz, flat past 16 kHz where the song read at 1.5x ends',
    basis.rate === 32000 && basis.at[1] === 1000 && basis.at[2] === 15000 && basis.at[3] === 16000, `${[...basis.at].join(',')}`);
  check('curve: the master is drawn at the live rate', eq.curveBasis(eq.MASTER, freqs).rate === 48000);
  setAudioEngine(null);
}

console.log(`
${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
