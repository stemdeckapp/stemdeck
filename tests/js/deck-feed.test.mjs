// The worklet's deck mode: the `feed` parameter and {type: 'hold'} (DJ Mode).
//
// A worklet is handed 128 input frames per quantum. With the sources read at
// 1x (the Studio), a tempo stage asked to play faster than 1x runs dry:
// measured in Chromium at 1.08x, 7.4% of the output was zeros (1 - 1/1.08).
// A deck therefore reads its sources at its tempo (feed = tempo); the
// worklet reads that back at its own pitch and stretches it as the Studio
// does. Checked here, with the processor driven exactly as an AudioWorklet
// drives it, with the Signalsmith core and without it (WSOLA):
//
//   - feed left out and feed at 1 are the same output, sample for sample
//   - at 0.92x, 1.04x and 1.08x a tone keeps its pitch, with no gaps
//   - the latency tempoStage.deckLatencySeconds computes is what comes out
//   - a tempo change while held is a glide: no flush, no gap
//
// Run:  node tests/js/deck-feed.test.mjs

import { readFileSync } from 'node:fs';
import { deckLatencySeconds } from '../../static/js/tempoStage.js';

const BLOCK = 128;
const INPUT_COUNT = 13;
const ZERO_INPUT = 6;
const SR = 48000;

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

const vendor = (name) => readFileSync(new URL(`../../static/vendor/${name}`, import.meta.url), 'utf8');
const PROCESSOR = vendor('soundtouch-processor.js');
const CORE = vendor('signalsmith-stretch.js');

async function create({ core, hold, sr = SR }) {
  if (core) new Function(CORE)();
  else delete globalThis.SignalsmithStretchCore;
  let Cls = null;
  const messages = [];
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', PROCESSOR)(
    sr,
    class { constructor() { this.port = { postMessage: (m) => messages.push(m) }; } },
    (_name, c) => { Cls = c; },
  );
  const p = new Cls();
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (hold) p.port.onmessage({ data: { type: 'hold', on: true } });
  p.port.onmessage({ data: { type: 'reset' } });
  return { p, messages };
}

/** Feed `input` block by block; `rate(blockIndex)` gives tempo and feed. */
function run(p, input, rate, outLength, { withFeed = true } = {}) {
  const out = new Float32Array(Math.ceil(outLength / BLOCK) * BLOCK);
  for (let pos = 0, b = 0; pos < out.length; pos += BLOCK, b++) {
    const block = new Float32Array(BLOCK);
    if (pos < input.length) block.set(input.subarray(pos, Math.min(pos + BLOCK, input.length)));
    const inputs = Array.from({ length: INPUT_COUNT }, (_, k) => (k === ZERO_INPUT ? [block, block] : []));
    const l = new Float32Array(BLOCK);
    const r = rate(b);
    const params = { tempo: new Float32Array([r]) };
    if (withFeed) params.feed = new Float32Array([r]);
    p.process(inputs, [[l, new Float32Array(BLOCK)]], params);
    out.set(l, pos);
  }
  return out;
}

const lastOf = (messages, type) => messages.filter((m) => m.type === type).at(-1);

// A steady tone's frequency from its upward zero crossings, interpolated
// between samples: exact for a clean sine, and for one read through a
// stretcher averaged over a second of it.
function frequency(x, from, len) {
  let n = 0;
  let first = -1;
  let last = -1;
  for (let i = from + 1; i < from + len; i++) {
    if (x[i - 1] <= 0 && x[i] > 0) {
      const at = i - 1 + -x[i - 1] / (x[i] - x[i - 1]);
      if (first < 0) first = at;
      last = at;
      n++;
    }
  }
  return (SR * (n - 1)) / (last - first);
}

function longestZeroRun(x, from) {
  let run = 0;
  let longest = 0;
  for (let i = from; i < x.length; i++) {
    if (x[i] === 0) { run++; longest = Math.max(longest, run); } else run = 0;
  }
  return longest;
}

const tone = (hz, seconds) => Float32Array.from({ length: Math.round(SR * seconds) }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / SR));

// --- the Studio: feed left out is feed at 1 ---
for (const core of [false, true]) {
  const input = tone(330, 1);
  const without = run((await create({ core, hold: false })).p, input, () => 0.9, SR, { withFeed: false });
  const { p } = await create({ core, hold: false });
  const withOne = new Float32Array(without.length);
  for (let pos = 0; pos < withOne.length; pos += BLOCK) {
    const block = new Float32Array(BLOCK);
    block.set(input.subarray(pos, Math.min(pos + BLOCK, input.length)));
    const inputs = Array.from({ length: INPUT_COUNT }, (_, k) => (k === ZERO_INPUT ? [block, block] : []));
    const l = new Float32Array(BLOCK);
    p.process(inputs, [[l, new Float32Array(BLOCK)]], { tempo: new Float32Array([0.9]), feed: new Float32Array([1]) });
    withOne.set(l, pos);
  }
  check(`${core ? 'Signalsmith' : 'WSOLA'}: feed at 1 is the output without feed, sample for sample`, without.every((v, i) => Object.is(v, withOne[i])));
}

// --- the key kept, no gaps, both stages ---
for (const core of [true, false]) {
  for (const rate of [0.92, 1.04, 1.08]) {
    const { p } = await create({ core, hold: true });
    // A source read at `rate`: a 440 Hz tone arrives at 440 * rate.
    const out = run(p, tone(440 * rate, 3), () => rate, SR * 3);
    const hz = frequency(out, SR, SR);
    const cents = 1200 * Math.log2(hz / 440);
    const stage = core ? 'Signalsmith' : 'WSOLA';
    check(`${stage}, ${rate}x: a tone keeps its pitch (within 2 cents)`, Math.abs(cents) <= 2, `${hz.toFixed(3)} Hz, ${cents.toFixed(2)} cents`);
    check(`${stage}, ${rate}x: nothing runs dry`, longestZeroRun(out, SR / 2) === 0, `longest zero run ${longestZeroRun(out, SR / 2)}`);
  }
}

// --- the latency a deck computes is what comes out ---
for (const sr of [44100, 48000]) {
  for (const core of [true, false]) {
    for (const rate of [0.92, 1, 1.04, 1.08]) {
      const { p, messages } = await create({ core, hold: true, sr });
      const at = Math.round(sr * 0.5);
      const input = new Float32Array(sr);
      input[at] = 1;
      const out = run(p, input, () => rate, sr * 2);
      let peak = 0;
      let peakAt = 0;
      for (let i = 0; i < out.length; i++) if (Math.abs(out[i]) > peak) { peak = Math.abs(out[i]); peakAt = i; }
      const computed = deckLatencySeconds({
        workletFrames: lastOf(messages, 'latency').frames,
        stage: lastOf(messages, 'tempoStage'),
        rate,
        sampleRate: sr,
      });
      const measured = (peakAt - at) / sr;
      // WSOLA moves in whole sequences; its latency is a fit (tempoStage.js).
      const within = core ? 1 : 2.5;
      check(`${core ? 'Signalsmith' : 'WSOLA'}, ${sr} Hz, held at ${rate}x: the computed latency is what comes out (${within} ms)`,
        Math.abs(measured - computed) * 1000 <= within,
        `measured ${(measured * 1000).toFixed(2)} ms, computed ${(computed * 1000).toFixed(2)} ms`);
    }
  }
}

// --- a tempo change while held is a glide ---
for (const core of [true, false]) {
  const { p } = await create({ core, hold: true });
  const out = run(p, tone(440, 4), (b) => 1 + 0.04 * Math.sin(b / 40), SR * 4);
  check(`${core ? 'Signalsmith' : 'WSOLA'}, held: a moving tempo never flushes or runs dry`, longestZeroRun(out, SR / 2) === 0, `longest zero run ${longestZeroRun(out, SR / 2)}`);
}

console.log(`
${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
