// The Studio's stretch worklet above 1x (#1141).
//
// A worklet is handed 128 input frames per quantum. The Studio read its
// sources at 1x, so a tempo stage asked to play faster consumed 128 * tempo
// frames a quantum from 128: measured here against the processor before the
// fix, 7.47% of the output was zeros at 1.08x and 33.3% at 1.5x on both
// stages, and a click every 0.25 s of the song came out every 250.0 ms at
// both rates: the song moved at 1x under a playhead moving at the rate.
//
// Above 1x the engines now read their sources at the rate (tempoStage.js
// sourceRate) and set `feed` to it, and the worklet reads them back at their
// own pitch before the stage. Checked here, with the processor driven
// exactly as an AudioWorklet drives it, with the Signalsmith core and
// without it (WSOLA):
//
//   - at 1x and below the output is the output of the processor before the
//     fix, sample for sample (hashes taken from it, 32 configurations: both
//     stages, 44.1 and 48 kHz, 0.5x to 1x, with and without a transposed
//     lane, each through a seek; the Signalsmith stage with a stand-in core,
//     see standInCore)
//   - above 1x nothing runs dry, and the song moves at the rate
//   - the latency pipelineLatencySeconds computes is what comes out
//   - a speed change, a seek and a loop pass restart as before, and the
//     restart runs dry nowhere past its priming
//
// Run:  node tests/js/studio-feed.test.mjs
// Print the reference hashes of another processor (the pre-fix one):
//       node tests/js/studio-feed.test.mjs --hashes <path to processor.js>

import { readFileSync } from 'node:fs';
import { pipelineLatencySeconds, sourceRate } from '../../static/js/tempoStage.js';

const BLOCK = 128;
const INPUT_COUNT = 13;
const ZERO_INPUT = 6;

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
const CORE = vendor('signalsmith-stretch.js');
const hashArg = process.argv.indexOf('--hashes');
const PROCESSOR = hashArg > 0 ? readFileSync(process.argv[hashArg + 1], 'utf8') : vendor('soundtouch-processor.js');

/**
 * A stand-in for the Signalsmith core, in plain JS, for the identity checks.
 *
 * The real core's output is not the same from one process to the next:
 * measured in node, the first instance in a process parts from every later
 * one at frame 13,938 of the same input, which is where V8 moves its
 * WebAssembly to the optimising compiler, and a reference taken on one
 * machine would not hold on another. What the fix could change is the
 * processor's side: what it hands the core, in what pieces, and what it does
 * with what comes back. This core makes each output a fixed function of
 * everything handed to it so far, so any change there changes the hash.
 */
function standInCore() {
  return () => {
    const heap = new Float32Array(4 * 4096 + 16);
    let len = 0;
    let carryL = 0;
    let carryR = 0;
    return Promise.resolve({
      HEAP8: { buffer: heap.buffer },
      _main() {},
      _configure() {},
      _reset() { carryL = 0; carryR = 0; },
      _inputLatency: () => 441,
      _outputLatency: () => 389,
      _setBuffers(_ch, n) { len = n; return 0; },
      _process(take, block) {
        for (let i = 0; i < block; i++) {
          const j = take > 0 ? Math.min(take - 1, Math.floor((i * take) / block)) : -1;
          const l = j >= 0 ? heap[j] : 0;
          const r = j >= 0 ? heap[len + j] : 0;
          carryL = 0.5 * carryL + l;
          carryR = 0.5 * carryR + r;
          heap[2 * len + i] = carryL * 0.5;
          heap[3 * len + i] = carryR * 0.5;
        }
      },
    });
  };
}

async function create(sr, core) {
  if (core === 'stand-in') globalThis.SignalsmithStretchCore = standInCore();
  else if (core) new Function(CORE)();
  else delete globalThis.SignalsmithStretchCore;
  let Cls = null;
  const messages = [];
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', PROCESSOR)(
    sr,
    class { constructor() { this.port = { postMessage: (m) => messages.push(m) }; } },
    (_name, c) => { Cls = c; },
  );
  const p = new Cls();
  // The core instantiates asynchronously; an engine's play() resets well
  // after. Waited for here, not for a fixed time: the first compile in a
  // process can take longer than the later ones, and a core that arrived
  // after the reset would only be swapped in at the next one.
  for (let waited = 0; core && !p._signalsmith && waited < 5000; waited += 10) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  if (core && !p._signalsmith) throw new Error('the Signalsmith core did not load');
  p.port.onmessage({ data: { type: 'reset' } });
  return { p, messages };
}

const lastOf = (messages, type) => messages.filter((m) => m.type === type).at(-1);

/**
 * Drive `p` for `frames` output frames. `plan(q)` returns, for quantum q,
 * {tempo, feed (omitted: no feed parameter, as the engines before the fix),
 * reset (a seek or a restart before this quantum), unpitched(i), pitched(i)}
 * where the two give the input sample at frame i of the quantum (pitched on
 * input 8, two semitones up, only when given). Returns [left, right].
 */
function drive(p, frames, plan) {
  const outL = new Float32Array(Math.ceil(frames / BLOCK) * BLOCK);
  const outR = new Float32Array(outL.length);
  for (let pos = 0, q = 0; pos < outL.length; pos += BLOCK, q++) {
    const step = plan(q, pos);
    if (step.reset) p.port.onmessage({ data: { type: 'reset' } });
    const u = new Float32Array(BLOCK);
    for (let i = 0; i < BLOCK; i++) u[i] = step.unpitched(pos + i);
    const inputs = Array.from({ length: INPUT_COUNT }, () => []);
    inputs[ZERO_INPUT] = [u, u];
    if (step.pitched) {
      const v = new Float32Array(BLOCK);
      for (let i = 0; i < BLOCK; i++) v[i] = step.pitched(pos + i);
      inputs[8] = [v, v];
    }
    const params = { tempo: new Float32Array([step.tempo]) };
    if (step.feed !== undefined) params.feed = new Float32Array([step.feed]);
    const l = new Float32Array(BLOCK);
    const r = new Float32Array(BLOCK);
    p.process(inputs, [[l, r]], params);
    outL.set(l, pos);
    outR.set(r, pos);
  }
  return [outL, outR];
}

// 32-bit FNV-1a over the float32 bytes of both channels.
function hash(l, r) {
  let h = 0x811c9dc5;
  for (const x of [l, r]) {
    const bytes = new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// A deterministic music-like input: two tones and seeded noise.
function signal(sr, seed) {
  let s = seed >>> 0;
  return (i) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return 0.3 * Math.sin((2 * Math.PI * 220 * i) / sr) + 0.2 * Math.sin((2 * Math.PI * 1310 * i) / sr)
      + 0.1 * ((s / 2 ** 32) * 2 - 1);
  };
}

// --- at 1x and below: the output of the processor before the fix ---
//
// The engines before the fix never set `feed`; after it they set it to
// exactly 1 at these rates. Each run plays 0.6 s, seeks (a reset), plays on,
// and the transposed runs carry a lane two semitones up as well.
const IDENTITY_CONFIGS = [];
for (const core of [false, 'stand-in']) {
  for (const sr of [44100, 48000]) {
    for (const rate of [0.5, 0.75, 0.92, 1]) {
      for (const transposed of [false, true]) IDENTITY_CONFIGS.push({ core, sr, rate, transposed });
    }
  }
}
const configName = (c) => `${c.core ? 'signalsmith stage' : 'wsola'} ${c.sr} ${c.rate}x${c.transposed ? ' +2' : ''}`;

async function identityRun(c, { withFeed }) {
  const { p } = await create(c.sr, c.core);
  const u = signal(c.sr, 1);
  const v = signal(c.sr, 2);
  const seekAt = Math.floor((c.sr * 0.6) / BLOCK);
  const [l, r] = drive(p, c.sr, (q) => ({
    tempo: c.rate,
    feed: withFeed ? sourceRate(c.rate) : undefined,
    reset: q === seekAt,
    unpitched: u,
    pitched: c.transposed ? v : null,
  }));
  return hash(l, r);
}

if (hashArg > 0) {
  for (const c of IDENTITY_CONFIGS) console.log(`  '${configName(c)}': '${await identityRun(c, { withFeed: false })}',`);
  process.exit(0);
}

// Taken from static/vendor/soundtouch-processor.js at origin/next-release
// 24b6b00, before the fix, with `--hashes`.
const BEFORE = {
  'wsola 44100 0.5x': 'c809c555',
  'wsola 44100 0.5x +2': '4869d3a5',
  'wsola 44100 0.75x': 'ef52d331',
  'wsola 44100 0.75x +2': 'cfe286cd',
  'wsola 44100 0.92x': 'f28aa3c5',
  'wsola 44100 0.92x +2': 'ec9bad65',
  'wsola 44100 1x': '00e1c165',
  'wsola 44100 1x +2': 'c20982d5',
  'wsola 48000 0.5x': '530100f1',
  'wsola 48000 0.5x +2': '57335d41',
  'wsola 48000 0.75x': '6526f445',
  'wsola 48000 0.75x +2': '64b3ed41',
  'wsola 48000 0.92x': '357ec715',
  'wsola 48000 0.92x +2': 'aacc4c81',
  'wsola 48000 1x': 'c0e4a179',
  'wsola 48000 1x +2': 'c90cd645',
  'signalsmith stage 44100 0.5x': '4b51ea4d',
  'signalsmith stage 44100 0.5x +2': '04866ba9',
  'signalsmith stage 44100 0.75x': '638619dd',
  'signalsmith stage 44100 0.75x +2': 'd1dc1951',
  'signalsmith stage 44100 0.92x': 'd9b04235',
  'signalsmith stage 44100 0.92x +2': 'b9076b95',
  'signalsmith stage 44100 1x': '00e1c165',
  'signalsmith stage 44100 1x +2': 'c20982d5',
  'signalsmith stage 48000 0.5x': 'dbb6ae99',
  'signalsmith stage 48000 0.5x +2': 'e3e961cd',
  'signalsmith stage 48000 0.75x': '6a969dfd',
  'signalsmith stage 48000 0.75x +2': '8b9ac8dd',
  'signalsmith stage 48000 0.92x': 'ef957ee5',
  'signalsmith stage 48000 0.92x +2': 'f533dc65',
  'signalsmith stage 48000 1x': 'c0e4a179',
  'signalsmith stage 48000 1x +2': 'c90cd645',
};

for (const c of IDENTITY_CONFIGS) {
  const name = configName(c);
  const got = await identityRun(c, { withFeed: true });
  check(`${name}: the output is the processor's before the fix, sample for sample`, got === BEFORE[name], `hash ${got}, before ${BEFORE[name]}`);
}

// --- above 1x: the sources read at the rate ---

/**
 * A source read at `rate` from song frame `from`, as an AudioBufferSourceNode
 * at playbackRate = rate reads it: wall frame i is song frame from + i *
 * rate, linearly interpolated (assumed to be what Chromium does; not
 * verified here).
 */
const readAt = (song, rate, from = 0) => (i) => {
  const p = from + i * rate;
  const k = Math.floor(p);
  const t = p - k;
  const a = song(k);
  return t === 0 ? a : a + (song(k + 1) - a) * t;
};

const toneSong = (hz, sr) => (k) => (k < 0 ? 0 : 0.5 * Math.sin((2 * Math.PI * hz * k) / sr));
// A click every `period` seconds of the song, from `period` on.
const clickSong = (period, sr) => (k) => (k > 0 && k % Math.round(period * sr) === 0 ? 1 : 0);
// A 60 ms burst of 1 kHz every `period` seconds of the song: what WSOLA,
// which skips song between its sequences above 1x, cannot lose entirely.
const burstSong = (period, sr) => (k) => {
  const n = Math.round(period * sr);
  const at = k % n;
  return k >= n && at < 0.06 * sr ? 0.5 * Math.sin((2 * Math.PI * 1000 * at) / sr) : 0;
};

function zeroCount(x, from) {
  let z = 0;
  for (let i = from; i < x.length; i++) if (x[i] === 0) z++;
  return z;
}

// Onsets: the first sample over `threshold` after `gap` seconds of none.
function onsets(x, threshold, gapFrames) {
  const out = [];
  let last = -Infinity;
  for (let i = 0; i < x.length; i++) {
    if (Math.abs(x[i]) > threshold) {
      if (i - last > gapFrames) out.push(i);
      last = i;
    }
  }
  return out;
}

// Peaks: the largest sample of each run over `threshold`.
function peaks(x, threshold, gapFrames) {
  const out = [];
  for (let i = 0; i < x.length;) {
    if (Math.abs(x[i]) > threshold) {
      let best = i;
      for (let j = i; j < Math.min(x.length, i + gapFrames); j++) if (Math.abs(x[j]) > Math.abs(x[best])) best = j;
      out.push(best);
      i += gapFrames;
    } else i++;
  }
  return out;
}

// Least-squares slope of y against its index: the mean spacing, robust to
// where each single event lands.
function slope(y) {
  const n = y.length;
  const mx = (n - 1) / 2;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) { num += (i - mx) * (y[i] - my); den += (i - mx) ** 2; }
  return num / den;
}

const fedPlan = (rate, song, extra = {}) => (q) => ({
  tempo: rate, feed: sourceRate(rate), unpitched: readAt(song, rate), ...extra,
});

// Nothing runs dry, both stages, both rates.
for (const core of [true, false]) {
  for (const sr of [44100, 48000]) {
    for (const rate of [1.08, 1.25, 1.5]) {
      const { p, messages } = await create(sr, core);
      const [out] = drive(p, sr * 4, fedPlan(rate, toneSong(440, sr)));
      // Past the priming: what the latency says the first sound is, plus a
      // quantum (WSOLA emits whole sequences, so 0.4 s for it).
      const lat = pipelineLatencySeconds({
        workletFrames: lastOf(messages, 'latency').frames, stage: lastOf(messages, 'tempoStage'),
        rate, transposed: false, sampleRate: sr,
      });
      const from = core ? Math.ceil(lat * sr) + BLOCK : Math.round(sr * 0.4);
      const z = zeroCount(out, from);
      check(`${core ? 'Signalsmith' : 'WSOLA'}, ${sr} Hz, ${rate}x: no zero sample after the priming (before the fix: ${(100 * (1 - 1 / rate)).toFixed(1)}%)`,
        z === 0, `${z} zeros of ${out.length - from} (${((100 * z) / (out.length - from)).toFixed(3)}%)`);
    }
  }
}

// The song moves at the rate: a click every 0.25 s of the song comes out
// every 0.25 / rate s (Signalsmith), and so does a burst's onset (WSOLA).
for (const core of [true, false]) {
  for (const rate of [1.08, 1.5]) {
    const sr = 48000;
    const { p } = await create(sr, core);
    const song = core ? clickSong(0.25, sr) : burstSong(0.25, sr);
    const [out] = drive(p, sr * 8, fedPlan(rate, song));
    const at = core ? peaks(out, 0.15, Math.round(0.08 * sr)) : onsets(out, 0.1, Math.round(0.1 * sr));
    const spacing = (slope(at) / sr) * 1000;
    const asked = 250 / rate;
    const expected = Math.floor(((8 * rate) - 0.4) / 0.25);
    check(`${core ? 'Signalsmith' : 'WSOLA'}, ${rate}x: the song moves at the rate, an event every ${asked.toFixed(1)} ms (before the fix: 250.0 ms)`,
      Math.abs(spacing - asked) < 0.2 && at.length >= expected - 1,
      `${at.length} events, mean spacing ${spacing.toFixed(2)} ms`);
  }
}

// WSOLA's mean latency, from a chirp whose pitch names the song time: over
// each 40 ms of output from 1 s on, the song time its frequency says, against
// the wall time the sources read it at. A click is no probe for it above 1x:
// it skips song between sequences, and took the click with it at 1.5x.
const CHIRP_F0 = 200;
const CHIRP_K = 100; // Hz per second of song
const chirpSong = (sr) => (k) => {
  const t = k / sr;
  return k < 0 ? 0 : 0.5 * Math.sin(2 * Math.PI * (CHIRP_F0 * t + 0.5 * CHIRP_K * t * t));
};
function chirpLatency(out, sr, rate) {
  const win = Math.round(0.04 * sr);
  const lats = [];
  for (let a = sr; a + win < out.length; a += win) {
    const z = [];
    for (let i = a + 1; i < a + win; i++) {
      if (out[i - 1] <= 0 && out[i] > 0) z.push(i - 1 + -out[i - 1] / (out[i] - out[i - 1]));
    }
    if (z.length < 4) continue;
    const f = ((z.length - 1) * sr) / (z.at(-1) - z[0]);
    const tSong = (f - CHIRP_F0) / CHIRP_K;
    lats.push((z[0] + z.at(-1)) / 2 / sr - tSong / rate);
  }
  return lats.reduce((s, v) => s + v, 0) / lats.length;
}

// The latency the engines compute is what comes out: a click the sources
// read at wall frame w is heard one latency later (Signalsmith), and the
// mean of WSOLA's sawtooth is one latency.
for (const core of [true, false]) {
  for (const sr of [44100, 48000]) {
    for (const rate of [1.08, 1.25, 1.5]) {
      for (const transposed of [false, true]) {
        const { p, messages } = await create(sr, core);
        let measured;
        if (core) {
          const songAt = Math.round(sr * 0.75 * rate);
          const song = (k) => (k === songAt ? 1 : 0);
          const [out] = drive(p, sr * 2, fedPlan(rate, song, transposed ? { pitched: () => 0 } : {}));
          measured = (peaks(out, 0.05, sr)[0] - songAt / rate) / sr;
        } else {
          const [out] = drive(p, sr * 10, fedPlan(rate, chirpSong(sr), transposed ? { pitched: () => 0 } : {}));
          measured = chirpLatency(out, sr, rate);
        }
        const computed = pipelineLatencySeconds({
          workletFrames: lastOf(messages, 'latency').frames,
          stage: lastOf(messages, 'tempoStage'),
          rate,
          transposed,
          sampleRate: sr,
        });
        const within = core ? 1 : 5;
        check(`${core ? 'Signalsmith' : 'WSOLA'}, ${sr} Hz, ${rate}x${transposed ? ', a lane transposed' : ''}: the computed latency is what comes out (${within} ms)`,
          Math.abs(measured - computed) * 1000 <= within,
          `measured ${(measured * 1000).toFixed(2)} ms, computed ${(computed * 1000).toFixed(2)} ms`);
      }
    }
  }
}

// A transposed lane and an unpitched one stay together above 1x: a 300 Hz
// burst on each, at the same song time, comes out at the same time, early
// in the song and a minute in (the pitch chains run in real time ahead of
// the feed resampler, so all of them share its clock).
{
  const sr = 44100;
  const WIN = Math.round(sr * 0.002);
  const BURST = Math.round(sr * 0.05);
  const burstAt = (at) => (k) => {
    const j = k - at;
    if (j < 0 || j >= BURST) return 0;
    const shape = Math.min(1, j / 64) * Math.min(1, (BURST - j) / 64);
    return shape * 0.5 * Math.sin((2 * Math.PI * 300 * k) / sr);
  };
  const onsetOf = (out) => {
    const env = [];
    let peak = 0;
    for (let a = 0; a + WIN <= out.length; a += WIN) {
      let s = 0;
      for (let i = a; i < a + WIN; i++) s += out[i] * out[i];
      const rms = Math.sqrt(s / WIN);
      env.push(rms);
      peak = Math.max(peak, rms);
    }
    const j = env.findIndex((v) => v > peak * 0.25);
    return j < 0 ? NaN : j * WIN;
  };
  // `lane`: the semitone input (8 is +2, 1 is -5) or ZERO_INPUT.
  const onset = async (rate, songSec, lane) => {
    const { p } = await create(sr, true);
    const at = Math.round(songSec * sr);
    const src = readAt(burstAt(at), rate);
    const frames = Math.ceil(((songSec + 1) * sr) / rate);
    const out = new Float32Array(Math.ceil(frames / BLOCK) * BLOCK);
    for (let pos = 0; pos < out.length; pos += BLOCK) {
      const u = new Float32Array(BLOCK);
      for (let i = 0; i < BLOCK; i++) u[i] = src(pos + i);
      const inputs = Array.from({ length: INPUT_COUNT }, () => []);
      inputs[ZERO_INPUT] = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
      inputs[lane] = [u, u];
      // The transposed lane's input is wired whichever lane carries the burst.
      if (lane === ZERO_INPUT) inputs[8] = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
      const l = new Float32Array(BLOCK);
      p.process(inputs, [[l, new Float32Array(BLOCK)]], { tempo: new Float32Array([rate]), feed: new Float32Array([rate]) });
      out.set(l, pos);
    }
    return onsetOf(out);
  };
  for (const rate of [1.25, 1.5]) {
    for (const lane of [8, 1]) {
      const skews = [];
      for (const songSec of [1, 60]) skews.push(((await onset(rate, songSec, lane)) - (await onset(rate, songSec, ZERO_INPUT))) / sr * 1000);
      const semis = lane - ZERO_INPUT;
      const name = `${semis > 0 ? '+' : ''}${semis}`;
      // The chain's own grain: WSOLA copies 70 ms and then jumps, so where a
      // burst lands in that sawtooth moves its onset by up to 70 * |1 - 1/r|
      // ms (7.6 at +2, 23 at -5). A clock that drifted would be far past it.
      const grain = 70 * Math.abs(1 - 1 / 2 ** (semis / 12));
      check(`${rate}x: a lane at ${name} stays within a grain of the unpitched lanes (30 ms, as below 1x)`, skews.every((s) => Math.abs(s) <= 30), `skew ${skews.map((s) => s.toFixed(2)).join(' ms, ')} ms`);
      check(`${rate}x: and does not drift from them over a minute (within its grain, ${grain.toFixed(1)} ms)`, Math.abs(skews[1] - skews[0]) <= grain, `drift ${(skews[1] - skews[0]).toFixed(2)} ms`);
    }
  }
}

// A speed change, a seek and a loop pass restart the stage as they always
// have (the engines stop their sources, reset the processor and start them
// again): silence while it primes, then sound with no gap. Including the
// speed changes across 1x, into and out of the feed.
for (const core of [true, false]) {
  const sr = 48000;
  const { p, messages } = await create(sr, core);
  // [seconds, rate, song position the sources start at]
  const steps = [[1.5, 1.5, 0], [1.5, 1.2, 2.25], [1.5, 0.8, 4.05], [1.5, 1.5, 5.25], [1.5, 1.5, 3]];
  const names = ['start at 1.5x', 'a speed change to 1.2x', 'a speed change to 0.8x', 'a speed change back to 1.5x', 'a loop pass back at 1.5x'];
  const song = toneSong(440, sr);
  const starts = [];
  let total = 0;
  for (const [sec] of steps) { starts.push(total); total += Math.round((sec * sr) / BLOCK) * BLOCK; }
  const stepAt = (pos) => { let s = 0; while (s + 1 < starts.length && pos >= starts[s + 1]) s++; return s; };
  const [out] = drive(p, total, (q, pos) => {
    const s = stepAt(pos);
    const [, rate, from] = steps[s];
    return {
      tempo: rate,
      feed: sourceRate(rate),
      reset: pos === starts[s],
      unpitched: (i) => readAt(song, sourceRate(rate), from * sr)(i - starts[s]),
    };
  });
  for (let s = 0; s < steps.length; s++) {
    const end = s + 1 < starts.length ? starts[s + 1] : out.length;
    // The priming is silence; from the first sound on, nothing is. "Sound"
    // is over -120 dBFS: the Signalsmith core's window can put out one
    // sample of 1e-13 before the zeros it still has to play out.
    let first = starts[s];
    while (first < end && Math.abs(out[first]) < 1e-6) first++;
    const z = zeroCount(out.subarray(0, end), first);
    const primeMs = ((first - starts[s]) / sr) * 1000;
    check(`${core ? 'Signalsmith' : 'WSOLA'}: ${names[s]} sounds again after ${primeMs.toFixed(0)} ms of priming, with no gap after`,
      first < end && primeMs < 400 && z === 0, `${z} zeros after the first sound`);
  }
}

console.log(`
${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
