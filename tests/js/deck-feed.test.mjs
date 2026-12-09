// The worklet's deck mode: the `feed` parameter, {type: 'hold'} and a deck's
// pre-fed start, {type: 'restart'} (DJ Mode).
//
// A worklet is handed 128 input frames per quantum. With the sources read at
// 1x (the Studio), a tempo stage asked to play faster than 1x runs dry:
// measured in Chromium at 1.08x, 7.4% of the output was zeros (1 - 1/1.08).
// A deck therefore reads its sources at its tempo (feed = tempo); the
// worklet reads that back at its own pitch and stretches it as the Studio
// does. A deck on the Signalsmith stage starts by restart: its sources start
// deckPrefeedFrames into the song and the song before that is handed over,
// so the first sample out is the play position's. Checked here, with the
// processor driven exactly as an AudioWorklet drives it, with the
// Signalsmith core and without it (WSOLA):
//
//   - feed left out and feed at 1 are the same output, sample for sample
//   - at 0.92x, 1.04x and 1.08x a tone keeps its pitch, with no gaps
//   - after a restart the play position is the first sample out, and the
//     sources' samples follow the ones handed over without a seam
//   - the latency tempoStage.deckLatencySeconds computes is what comes out
//   - a tempo change while held is a glide: no flush, no gap
//
// Run:  node tests/js/deck-feed.test.mjs

import { readFileSync } from 'node:fs';
import { deckLatencySeconds, deckPrefeedFrames, deckWarmFrames } from '../../static/js/tempoStage.js';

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

const lastOf = (messages, type) => messages.filter((m) => m.type === type).at(-1);

/**
 * A deck started on `input` (source frames, read at `rate`) as the engine
 * starts one: on the Signalsmith stage the first deckPrefeedFrames go over
 * in the restart and the rest is fed live; on WSOLA all of it is live.
 * Returns the output and the frames handed over.
 */
function start(p, messages, input, rate, outLength, { sr = SR, rateAt = () => rate, history = null } = {}) {
  // Settle the stage first (the hold's flush swaps Signalsmith in).
  runBlocks(p, new Float32Array(0), () => rate, BLOCK, 0);
  const stage = lastOf(messages, 'tempoStage');
  let pre = 0;
  if (stage?.stage === 'signalsmith') {
    pre = deckPrefeedFrames({ stage, rate });
    // The song before the play position (silence before the song's start).
    const warm = deckWarmFrames(sr);
    const l = new Float32Array(warm + pre);
    if (history) l.set(history.subarray(history.length - warm), 0);
    l.set(input.subarray(0, pre), warm);
    p.port.onmessage({ data: { type: 'restart', frame: BLOCK, warm, l, r: l.slice() } });
  } else {
    p.port.onmessage({ data: { type: 'reset' } });
  }
  const out = runBlocks(p, input.subarray(pre), rateAt, outLength, BLOCK);
  return { out, pre, stage, sr };
}

/** Feed `input` block by block from context frame `frame0`; `rate(blockIndex)` gives tempo and feed. */
function runBlocks(p, input, rate, outLength, frame0, { withFeed = true, feed = null } = {}) {
  const out = new Float32Array(Math.ceil(outLength / BLOCK) * BLOCK);
  for (let pos = 0, b = 0; pos < out.length; pos += BLOCK, b++) {
    globalThis.currentFrame = frame0 + pos;
    const block = new Float32Array(BLOCK);
    if (pos < input.length) block.set(input.subarray(pos, Math.min(pos + BLOCK, input.length)));
    const inputs = Array.from({ length: INPUT_COUNT }, (_, k) => (k === ZERO_INPUT ? [block, block] : []));
    const l = new Float32Array(BLOCK);
    const r = rate(b);
    const params = { tempo: new Float32Array([r]) };
    if (withFeed) params.feed = new Float32Array([feed ?? r]);
    p.process(inputs, [[l, new Float32Array(BLOCK)]], params);
    out.set(l, pos);
  }
  return out;
}

// A steady tone's frequency from its upward zero crossings, interpolated
// between samples: exact for a clean sine, and for one read through a
// stretcher averaged over a second of it.
function frequency(x, from, len, sr = SR) {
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
  return (sr * (n - 1)) / (last - first);
}

function longestZeroRun(x, from, to = x.length) {
  let run = 0;
  let longest = 0;
  for (let i = from; i < to; i++) {
    if (x[i] === 0) { run++; longest = Math.max(longest, run); } else run = 0;
  }
  return longest;
}

function peakIndex(x, from = 0, to = x.length) {
  let peak = 0;
  let at = from;
  for (let i = from; i < to; i++) if (Math.abs(x[i]) > peak) { peak = Math.abs(x[i]); at = i; }
  return at;
}

const tone = (hz, seconds, sr = SR) => Float32Array.from({ length: Math.round(sr * seconds) }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / sr));

// --- the Studio: feed left out is feed at 1 ---
// Below 1x the Studio sets `feed` to exactly 1 (tempoStage.sourceRate); above
// it, to its rate, which tests/js/studio-feed.test.mjs covers.
for (const core of [false, true]) {
  const input = tone(330, 1);
  const without = runBlocks((await create({ core, hold: false })).p, input, () => 0.9, SR, 0, { withFeed: false });
  const withOne = runBlocks((await create({ core, hold: false })).p, input, () => 0.9, SR, 0, { feed: 1 });
  check(`${core ? 'Signalsmith' : 'WSOLA'}: feed at 1 is the output without feed, sample for sample`, without.every((v, i) => Object.is(v, withOne[i])));
}

// --- the Studio never restarts: a restart message is ignored by its stage ---
{
  const input = tone(330, 1);
  const plain = runBlocks((await create({ core: true, hold: false })).p, input, () => 0.9, SR, 0, { feed: 1 });
  const { p } = await create({ core: true, hold: false });
  globalThis.currentFrame = 0;
  const flushedOnly = runBlocks(p, input, () => 0.9, SR, 0, { feed: 1 });
  check('Signalsmith, the Studio: its output does not depend on the deck path', plain.every((v, i) => Object.is(v, flushedOnly[i])));
}

// --- the key kept, no gaps, both stages ---
for (const core of [true, false]) {
  for (const rate of [0.92, 1.04, 1.08]) {
    const { p, messages } = await create({ core, hold: true });
    // A source read at `rate`: a 440 Hz tone arrives at 440 * rate.
    const { out } = start(p, messages, tone(440 * rate, 3), rate, SR * 3);
    const hz = frequency(out, SR, SR);
    const cents = 1200 * Math.log2(hz / 440);
    const stage = core ? 'Signalsmith' : 'WSOLA';
    check(`${stage}, ${rate}x: a tone keeps its pitch (within 2 cents)`, Math.abs(cents) <= 2, `${hz.toFixed(3)} Hz, ${cents.toFixed(2)} cents`);
    // Signalsmith sounds from the first quantum; WSOLA primes for a while.
    const from = core ? Math.round(SR * 0.01) : SR / 2;
    check(`${stage}, ${rate}x: nothing runs dry`, longestZeroRun(out, from) === 0, `longest zero run ${longestZeroRun(out, from)}`);
  }
}

// --- a pre-fed start: the play position is the first sample out ---
for (const sr of [44100, 48000]) {
  for (const rate of [0.92, 1, 1.04, 1.08]) {
    // A click just past the fade-in (2 ms), inside the frames handed over and
    // after them, one per run (a phase vocoder smears clicks close together
    // into each other): source frame j, counted from the play position, is
    // heard at output frame j, so the play position is the first sample out.
    const errs = [];
    let pre = 0;
    for (const m of [Math.round(sr * 0.0025), 600, 1200, 4000, 9000]) {
      const { p, messages } = await create({ core: true, hold: true, sr });
      const input = new Float32Array(sr);
      input[m] = 1;
      const run = start(p, messages, input, rate, sr / 2, { sr });
      pre = run.pre;
      errs.push(peakIndex(run.out) - m);
    }
    // A phase vocoder places a click to a few frames off 1x: up to 12 at
    // 48 kHz (0.25 ms) here, as it does in a core that never stopped.
    const within = rate === 1 ? 0 : 13;
    check(`pre-fed, ${sr} Hz, ${rate}x: source frame j from the play position is output frame j (${within} frames)`,
      errs.every((e) => Math.abs(e) <= within) && pre > 1200,
      `handed over ${pre} frames, errors ${errs.join(', ')}`);
    // A tone from the play position sounds at full level in the first
    // quantum, past the 2 ms fade.
    const t = tone(440 * rate, 2, sr);
    const { p: p2, messages: m2 } = await create({ core: true, hold: true, sr });
    const { out: o2 } = start(p2, m2, t.subarray(sr), rate, sr / 4, { sr, history: t.subarray(0, sr) });
    const fade = Math.round(sr * 0.002);
    let level = 0;
    for (let i = fade; i < fade + BLOCK; i++) level = Math.max(level, Math.abs(o2[i]));
    check(`pre-fed, ${sr} Hz, ${rate}x: it sounds at full level from the end of the 2 ms fade (${level.toFixed(3)} of 0.5)`, level > 0.45);
  }
}

// --- at 1x the first sample out is the play position's, to the frame ---
{
  const sr = SR;
  // A tone that starts at the play position (silence before it, as at the
  // song's start): the output lines up with it at lag 0, from the first
  // quantum on.
  const t = tone(441, 1, sr);
  const { p, messages } = await create({ core: true, hold: true, sr });
  const { out } = start(p, messages, t, 1, sr / 4, { sr });
  let best = 0;
  let bestLag = 0;
  for (let lag = -40; lag <= 40; lag++) {
    let s = 0;
    for (let i = 128; i < 1024; i++) s += out[i] * (t[i + lag] || 0);
    if (s > best) { best = s; bestLag = lag; }
  }
  check(`pre-fed, 1x: the output lines up with the song from the play position (lag ${bestLag} frames)`, bestLag === 0);
}

// --- the frames handed over and the live ones meet without a seam ---
for (const rate of [0.92, 1, 1.08]) {
  const { p, messages } = await create({ core: true, hold: true });
  // A tone the deck was already in the middle of: the song before the play
  // position goes over too, as the engine sends it.
  const song = tone(440 * rate, 2);
  const { out, pre } = start(p, messages, song.subarray(SR), rate, SR / 2, { history: song.subarray(0, SR) });
  // The start fades in over 2 ms; from then on a steady tone is steady: no
  // step past twice the tone's own largest step (the fade's own steepest
  // is 1.6 times it), and its level stays put across the frames where the
  // sources take over from the frames handed over.
  const maxStep = 0.5 * 2 * Math.PI * 440 / SR;
  let worst = 0;
  for (let i = 1; i < out.length; i++) worst = Math.max(worst, Math.abs(out[i] - out[i - 1]));
  const level = (a, b) => { let m = 0; for (let i = a; i < b; i++) m = Math.max(m, Math.abs(out[i])); return m; };
  let seamLow = 1;
  for (let i = pre - 512; i < pre + 512; i += 64) seamLow = Math.min(seamLow, level(i, i + 128));
  check(`pre-fed, ${rate}x: no click from the start or the seam (largest step ${worst.toFixed(4)}, the tone's ${maxStep.toFixed(4)})`, worst <= maxStep * 2);
  check(`pre-fed, ${rate}x: the level holds across the seam (lowest ${seamLow.toFixed(3)} of 0.5)`, seamLow > 0.47);
  check(`pre-fed, ${rate}x: full level 2 ms in`, level(Math.round(SR * 0.002), Math.round(SR * 0.004)) > 0.47);
}

// --- the latency a deck computes is what comes out ---
for (const sr of [44100, 48000]) {
  for (const core of [true, false]) {
    for (const rate of [0.92, 1, 1.04, 1.08]) {
      const { p, messages } = await create({ core, hold: true, sr });
      // A click the sources read half a second in (source frame `at`), heard
      // one latency after the context time the sources read it at.
      const input = new Float32Array(sr * 2);
      const at = Math.round(sr * 0.5);
      input[at] = 1;
      const { out, pre } = start(p, messages, input, rate, sr * 2, { sr });
      const peakAt = peakIndex(out);
      const computed = deckLatencySeconds({
        workletFrames: lastOf(messages, 'latency').frames,
        stage: lastOf(messages, 'tempoStage'),
        rate,
        sampleRate: sr,
      });
      // The sources start `pre` frames in, so they read frame `at` at output frame at - pre.
      const measured = (peakAt - (at - pre)) / sr;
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
  const { p, messages } = await create({ core, hold: true });
  const glide = (b) => 1 + 0.08 * Math.sin(b / 40);
  const { out } = start(p, messages, tone(440, 4), 1, SR * 4, { rateAt: glide });
  const from = core ? Math.round(SR * 0.01) : SR / 2;
  check(`${core ? 'Signalsmith' : 'WSOLA'}, held: a tempo moving 0.92x to 1.08x and back never flushes or runs dry`, longestZeroRun(out, from) === 0, `longest zero run ${longestZeroRun(out, from)}`);
}

// --- a restart waits for its quantum, and a reset cancels it ---
{
  const { p, messages } = await create({ core: true, hold: true });
  runBlocks(p, new Float32Array(0), () => 1, BLOCK, 0);
  const stage = lastOf(messages, 'tempoStage');
  const n = deckPrefeedFrames({ stage, rate: 1 });
  const l = tone(440, n / SR);
  p.port.onmessage({ data: { type: 'restart', frame: BLOCK * 10, l, r: l.slice() } });
  const before = runBlocks(p, new Float32Array(0), () => 1, BLOCK * 9, BLOCK);
  const atIt = runBlocks(p, new Float32Array(0), () => 1, BLOCK, BLOCK * 10);
  check('a restart is silent until its quantum, and sounds on it', before.every((v) => v === 0) && atIt.some((v) => v !== 0));
  check('a restart on time reports nothing late', !messages.some((m) => m.type === 'restartLate'));
  p.port.onmessage({ data: { type: 'restart', frame: BLOCK * 30, l, r: l.slice() } });
  p.port.onmessage({ data: { type: 'reset' } });
  const after = runBlocks(p, new Float32Array(0), () => 1, BLOCK * 30, BLOCK * 11);
  check('a reset cancels a restart still waiting', after.slice(BLOCK * 22).every((v) => v === 0));
}

console.log(`
${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
