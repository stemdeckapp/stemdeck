// The lane effects above 1x (#1141).
//
// Above 1x the Studio reads its sources at the rate, so everything between
// them and the stretch worklet runs on the song `rate` times faster than it
// sounds (tempoStage.sourceRate). Each lane's EQ and effects chain is built
// for that scale (fxChain.setSourceScale), so they keep acting where they do
// in the song, as they do at 1x and below:
//
//   - every frequency of the song is multiplied by the scale, every time of
//     the song divided by it, every LFO turns that much faster on the clock
//     and keeps its phase in song time, and a reverb's IR is the song's IR
//     time-compressed; what is the browser's (its feedback loop overhead, the
//     waveshaper's latency) is real time and stays
//   - at scale 1 every value is the value without a scale, bit for bit
//   - a 300 Hz cut and a 300 ms delay of the song are still that, through the
//     real stretch processor at 1.5x
//
// Run:  node tests/js/source-scale.test.mjs

import { readFileSync } from 'node:fs';
import { createPedalNode } from '../../static/js/fx/pedals.js';
import { PEDALS, pedalDefaults } from '../../static/js/fx/pedalSpecs.js';
import { createChainHost, createChainHosts } from '../../static/js/fx/chainHost.js';
import { createFxSlot, createEngineFx } from '../../static/js/fxChain.js';
import { normalizeEq, eqSections, sectionCoefs, coefsMagDb, nodeQ } from '../../static/js/eqMath.js';
import { generateIr, irCacheBytes } from '../../static/js/fx/irGen.js';
import { sourceRate } from '../../static/js/tempoStage.js';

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

// ── A fake graph that records every value ──
class Param {
  constructor(v) { this.value = v; this.events = []; this.inputs = []; }
  cancelScheduledValues() { this.events.push('cancel'); }
  setValueAtTime(v) { this.value = v; }
  linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); this.value = v; }
  setTargetAtTime(v, t, tau) { this.events.push(['target', v, t, tau]); this.value = v; }
}
class Node {
  constructor(ctx, kind) { this.ctx = ctx; this.context = ctx; this.kind = kind; this.out = []; ctx.nodes.push(this); }
  connect(d) { this.out.push(d); if (d instanceof Param) d.inputs.push(this); return d; }
  disconnect(d) {
    if (d === undefined) { this.out = []; return; }
    const i = this.out.indexOf(d);
    if (i >= 0) this.out.splice(i, 1);
  }
}
class FakeBuffer {
  constructor(ch, n, sr) { this.numberOfChannels = ch; this.length = n; this.sampleRate = sr; this.duration = n / sr; this.data = Array.from({ length: ch }, () => new Float32Array(n)); }
  getChannelData(c) { return this.data[c]; }
  copyToChannel(src, c) { this.data[c].set(src); }
}
class Ctx {
  constructor(sr = 48000) { this.nodes = []; this.currentTime = 1; this.sampleRate = sr; this.destination = new Node(this, 'dest'); }
  createGain() { const n = new Node(this, 'gain'); n.gain = new Param(1); return n; }
  createBiquadFilter() {
    const n = new Node(this, 'biquad');
    n.type = 'lowpass'; n.frequency = new Param(350); n.Q = new Param(1); n.gain = new Param(0); n.detune = new Param(0);
    // As a BiquadFilterNode answers, by the Web Audio formulas (eqMath).
    n.getFrequencyResponse = (freqs, mag) => {
      const c = sectionCoefs({ type: n.type, f: n.frequency.value, g: n.gain.value, q: n.type === 'lowpass' || n.type === 'highpass' ? 10 ** (n.Q.value / 20) : n.Q.value }, this.sampleRate);
      for (let i = 0; i < freqs.length; i++) mag[i] = 10 ** (coefsMagDb(c, freqs[i], this.sampleRate) / 20);
    };
    return n;
  }
  createDelay(max) { const n = new Node(this, 'delay'); n.max = max; n.delayTime = new Param(0); return n; }
  createWaveShaper() { const n = new Node(this, 'shaper'); n.curve = null; n.oversample = 'none'; return n; }
  createConvolver() { const n = new Node(this, 'convolver'); n.buffer = null; n.normalize = true; return n; }
  createBuffer(ch, n, sr) { return new FakeBuffer(ch, n, sr); }
  createBufferSource() {
    const n = new Node(this, 'source');
    n.buffer = null; n.loop = false; n.playbackRate = new Param(1);
    n.start = (when, offset) => { n.when = when; n.offset = offset; };
    n.stop = () => { n.stopped = true; };
    return n;
  }
  createChannelSplitter() { return new Node(this, 'splitter'); }
  createChannelMerger() { return new Node(this, 'merger'); }
  createAnalyser() { return new Node(this, 'analyser'); }
}

// Every value a built pedal set, in the order its nodes were made.
function snapshot(ctx) {
  return ctx.nodes.filter((n) => n.kind !== 'dest').map((n) => {
    const s = { kind: n.kind };
    if (n.kind === 'gain') {
      s.gain = n.gain.value;
      s.lfoDepth = ctx.nodes.some((m) => m.kind === 'source' && m.out.includes(n));
    }
    if (n.kind === 'biquad') { s.type = n.type; s.f = n.frequency.value; s.q = n.Q.value; s.g = n.gain.value; }
    if (n.kind === 'delay') { s.t = n.delayTime.value; }
    if (n.kind === 'source') { s.rate = n.playbackRate.value; s.offset = n.offset; s.when = n.when; }
    if (n.kind === 'convolver') { s.irLength = n.buffer?.length; s.irRate = n.buffer?.sampleRate; }
    if (n.kind === 'shaper') { s.oversample = n.oversample; s.curve = n.curve; }
    return s;
  });
}

function build(type, preset, inst, { scale, loopExtra = { mono: 0, pingpong: 0, shaper4x: 0 }, sr = 48000 } = {}) {
  const ctx = new Ctx(sr);
  const pedal = { iid: 'p1', type, on: true, p: { ...pedalDefaults(type, inst), ...preset } };
  const env = { inst, bpm: 120, loopExtra, songTime: 3.3, when: 1 };
  if (scale !== undefined) env.scale = scale;
  createPedalNode(ctx, pedal, env);
  return snapshot(ctx);
}

const S = 1.5;
const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

// ── Every preset of every pedal, at scale 1 and at 1.5 ──
for (const [type, spec] of Object.entries(PEDALS)) {
  for (const preset of spec.presets) {
    const name = `${type} "${preset.id}"`;
    const plain = build(type, preset.p, preset.inst);
    const one = build(type, preset.p, preset.inst, { scale: 1 });
    const same = plain.length === one.length && plain.every((s, i) => Object.keys(s).every((k) => Object.is(s[k], one[i][k])));
    check(`${name}: at scale 1 every value is the value without a scale, bit for bit`, same);

    const fast = build(type, preset.p, preset.inst, { scale: S });
    const bad = [];
    if (fast.length !== plain.length) bad.push(`node count ${fast.length} against ${plain.length}`);
    for (let i = 0; i < Math.min(fast.length, plain.length); i++) {
      const a = plain[i];
      const b = fast[i];
      if (a.kind !== b.kind) { bad.push(`node ${i} is ${b.kind}, not ${a.kind}`); continue; }
      if (a.kind === 'biquad' && !(close(b.f, a.f * S) && b.q === a.q && b.g === a.g)) bad.push(`biquad ${i} at ${b.f} Hz, not ${a.f * S}`);
      if (a.kind === 'delay' && !close(b.t, a.t / S)) bad.push(`delay ${i} ${b.t} s, not ${a.t / S}`);
      if (a.kind === 'source' && !(close(b.rate, a.rate * S) && b.offset === a.offset && b.when === a.when)) bad.push(`LFO ${i} at ${b.rate}, not ${a.rate * S}, or its phase moved`);
      if (a.kind === 'gain') {
        // An LFO's depth is a time for the delay lines it moves (delay, chorus),
        // so it is divided too; the phaser's is in cents, a ratio.
        const want = a.lfoDepth && type !== 'phaser' ? a.gain / S : a.gain;
        if (!close(b.gain, want)) bad.push(`gain ${i} ${b.gain}, not ${want}`);
      }
      if (a.kind === 'convolver' && !(Math.abs(b.irLength - a.irLength / S) <= 1 && b.irRate === a.irRate)) bad.push(`IR of ${b.irLength} frames, not ${a.irLength / S}`);
      if (a.kind === 'shaper' && !(b.curve === a.curve && b.oversample === a.oversample)) bad.push(`shaper ${i} changed`);
    }
    check(`${name}: at ${S}x every frequency x${S}, every time and depth /${S}, every LFO x${S} in phase`, bad.length === 0, bad.slice(0, 3).join('; '));
  }
}

// ── What is the browser's stays real time ──
{
  const loopExtra = { mono: 128, pingpong: 128, shaper4x: 192 };
  const sr = 48000;
  const one = build('delay', { char: 'digital', time: 0.3, fb: 0.4 }, 'guitar', { loopExtra });
  const fast = build('delay', { char: 'digital', time: 0.3, fb: 0.4 }, 'guitar', { loopExtra, scale: S });
  const lines = (snap) => snap.filter((s) => s.kind === 'delay').map((s) => s.t);
  const [first1, loop1] = lines(one);
  const [firstS, loopS] = lines(fast);
  check('delay: the first repeat is 300 ms of the song, 200 ms of the clock at 1.5x', close(first1, 0.3) && close(firstS, 0.2));
  check('delay: the loop is short by the browser\'s 128 frames at either scale', close(loop1, 0.3 - 128 / sr) && close(loopS, 0.2 - 128 / sr), `${loop1}, ${loopS}`);
  const align = (snap) => snap.filter((s) => s.kind === 'delay').map((s) => s.t);
  const d1 = align(build('drive', { blend: 0.5 }, 'bass', { loopExtra }));
  const dS = align(build('drive', { blend: 0.5 }, 'bass', { loopExtra, scale: S }));
  check('drive: its clean paths are aligned by the shaper\'s 192 frames at either scale', d1.length > 0 && d1.every((t, i) => close(t, 192 / sr) && close(dS[i], 192 / sr)));
}

// ── The reverb's IR is the song's, time-compressed ──
{
  const sr = 48000;
  const [a] = generateIr({ type: 'spring', decay: 2, drip: 0.5, rate: sr });
  const [b] = generateIr({ type: 'spring', decay: 2, drip: 0.5, rate: sr / S });
  check('reverb: the IR for 1.5x is 1/1.5 of the length', Math.abs(b.length - a.length / S) <= 1, `${b.length} against ${a.length}`);
  // Energy decays by 60 dB in `decay` seconds of the song: 2 s at 1x, 1.33 s
  // of the clock at 1.5x. Measured as the energy left past 1.0 s of the song.
  const tail = (x, from) => { let e = 0; for (let i = from; i < x.length; i++) e += x[i] * x[i]; return 10 * Math.log10(e); };
  const ta = tail(a, Math.round(sr * 1.0));
  const tb = tail(b, Math.round((sr * 1.0) / S));
  check('reverb: as much of it is left at the same song time (within 1 dB)', Math.abs(ta - tb) < 1, `${ta.toFixed(2)} dB, ${tb.toFixed(2)} dB`);

  // Every speed above 1x is its own IR rate. Fifty speeds of the longest
  // decay (3.8 MB each at 48 kHz) stay within the cache's 16 MB, and the
  // IR used last is still there.
  for (let k = 1; k <= 50; k++) generateIr({ type: 'hall', decay: 10, rate: sr / (1 + k / 100) });
  const last = generateIr({ type: 'hall', decay: 10, rate: sr / 1.5 });
  check('reverb: the IR cache stays within 16 MB over fifty speeds', irCacheBytes() <= 16 * 1024 * 1024, `${(irCacheBytes() / 1e6).toFixed(1)} MB`);
  check('reverb: and keeps the IR used last', generateIr({ type: 'hall', decay: 10, rate: sr / 1.5 }) === last);
}

// ── The lane EQ slot ──
{
  const ctx = new Ctx();
  const slot = createFxSlot(ctx);
  const eq = normalizeEq({ params: { bands: [{ type: 'bell', f: 300, g: -12, q: 1.4 }, { type: 'highcut', f: 9000, slope: 12 }] } });
  slot.setEq(eq, { immediate: true });
  const bq = () => ctx.nodes.filter((n) => n.kind === 'biquad');
  const atOne = bq().map((n) => n.frequency.value);
  slot.setScale(1);
  check('EQ: scale 1 to 1 changes nothing', bq().every((n, i) => n.frequency.value === atOne[i] && n.frequency.events.length === 0));
  slot.setScale(S);
  // At once: the speed change restarts the sources, so a ramp would only put
  // the first 20 ms of the new reading through the wrong EQ.
  check('EQ: at 1.5x the bands move to 450 Hz and 13.5 kHz at once, not ramped', close(bq()[0].frequency.value, 450) && close(bq()[1].frequency.value, 13500)
    && !bq()[0].frequency.events.some((e) => Array.isArray(e) && e[0] === 'ramp'));
  check('EQ: their Q and gain stay', bq()[0].Q.value === nodeQ(eqSections(eq)[0]) && bq()[0].gain.value === -12);
  const db = slot.getNodeResponseDb([300])[0];
  check('EQ: read back at 300 Hz of the song it is the -12 dB cut', Math.abs(db + 12) < 0.01, `${db.toFixed(3)} dB`);
  slot.setEq(normalizeEq({ params: { bands: [{ type: 'bell', f: 1000, g: 6, q: 1 }] } }), { immediate: true });
  check('EQ: a new band set at 1.5x lands at 1.5 times its frequency', close(bq().at(-1).frequency.value, 1500));
  slot.setScale(1);
  check('EQ: back to 1x it is at its own frequency again', close(bq().at(-1).frequency.value, 1000));

  // The engine side: every lane slot, and one attached later.
  const ctx2 = new Ctx();
  const members = [];
  const fx = createEngineFx(ctx2, (name) => members.filter((m) => m.controlName === name), { members: () => members });
  const add = (name) => {
    const m = { controlName: name, gain: ctx2.createGain() };
    members.push(m);
    fx.attachSource(m, m.gain, ctx2.createAnalyser());
    return m;
  };
  add('bass');
  fx.setLaneEq('bass', eq, { immediate: true });
  fx.setSourceScale(S);
  const late = add('bass');
  check('EQ: the engine scales every lane slot, and one attached after', members.every((m) => m.fx.getNodeResponseDb([300])[0] < -11.99) && fx.sourceScale() === S && !!late.fx);
}

// ── The chain host ──
{
  const ctx = new Ctx();
  const desc = { on: true, trim: 0, pedals: [{ iid: 'd', type: 'delay', on: true, p: { ...pedalDefaults('delay', 'guitar'), char: 'digital', time: 0.3, fb: 0 } }] };
  const sp = { desc, inst: 'guitar', bpm: 120, loopExtra: { mono: 0, pingpong: 0, shaper4x: 0 } };
  const host = createChainHost(ctx);
  host.apply(sp, { songTime: 0, when: 1 }, { immediate: true });
  const delays = () => ctx.nodes.filter((n) => n.kind === 'delay').map((n) => n.delayTime.value);
  check('chain: built at 1x, the delay is 300 ms', delays().length > 0 && delays().every((t) => close(t, 0.3)));
  const built = ctx.nodes.length;
  host.setScale(S);
  check('chain: a change of scale alone builds nothing (the restart after it does)', ctx.nodes.length === built && host.chainCount() === 1);
  host.resync({ songTime: 0, when: 1 });
  // Built immediately, nothing had ramped: the one ramp to 0 is the old
  // chain's output fading out over 20 ms, as a seek does.
  const fades = () => ctx.nodes.filter((n) => n.kind === 'gain' && n.gain.events.some((e) => Array.isArray(e) && e[0] === 'ramp' && e[1] === 0));
  check('chain: the restart fades the old chain out and puts one new one in', host.chainCount() === 1 && fades().length === 1);
  check('chain: the new one is built for 1.5x, 200 ms', close(delays().at(-1), 0.2));
  const before = ctx.nodes.length;
  host.setScale(S);
  host.resync({ songTime: 0, when: 1 });
  check('chain: the same scale again builds nothing, and a restart then rebuilds no chain without an LFO', ctx.nodes.length === before);
  // A chain taken off the lane rings out; a flush still fades its tail.
  host.apply(null, { songTime: 0, when: 1 });
  check('chain: taken off, its tail rings on', host.chainCount() === 1);
  // Its input has faded (that is the taking off); the flush fades its output.
  const fadedBefore = fades().length;
  host.flush({ songTime: 0, when: 1 });
  check('chain: a flush fades the tail of a chain taken off the lane too', host.chainCount() === 0 && fades().length === fadedBefore + 1);

  // Song time, for an LFO's phase, runs `scale` times the clock.
  const ctx2 = new Ctx();
  const m = { controlName: 'gtr', gain: ctx2.createGain(), dip: ctx2.createGain() };
  const hosts = createChainHosts(ctx2, { members: () => [m], membersOf: () => [m], liveNodes: () => [] });
  const chorusDesc = (rate) => ({ on: true, trim: 0, pedals: [{ iid: 'c', type: 'chorus', on: true, p: { ...pedalDefaults('chorus', 'guitar'), rate } }] });
  const laneSpec = (rate) => ({ desc: chorusDesc(rate), inst: 'guitar', bpm: 120, loopExtra: { mono: 0, pingpong: 0, shaper4x: 0 } });
  hosts.setLane('gtr', laneSpec(0.5), { immediate: true });
  hosts.setScale(S);
  ctx2.currentTime = 1;
  hosts.start(10, 1);
  const lastLfo = () => ctx2.nodes.filter((n) => n.kind === 'source').at(-1);
  check('chain: the restart after a change of scale builds the LFO chain for it', close(lastLfo().playbackRate.value, 0.5 * S));
  ctx2.currentTime = 3;
  // 2 s of the clock at 1.5x is 3 s of the song: song time 13. Then 1.25x
  // from there, 2 s more of the clock: 13 + 2.5 = 15.5, an LFO at 0.25 Hz
  // (a new structure, so built now) 3.875 turns round: phase 0.875.
  const sources = ctx2.nodes.length;
  hosts.setScale(1.25);
  check('chain: playing, a change of scale builds nothing by itself', ctx2.nodes.length === sources);
  ctx2.currentTime = 5;
  hosts.setLane('gtr', laneSpec(0.25));
  check('chain: song time runs at each scale in turn, so an LFO built at 5 s is at song time 15.5',
    close(lastLfo().offset, 0.875) && close(lastLfo().playbackRate.value, 0.25 * 1.25), `offset ${lastLfo().offset}, rate ${lastLfo().playbackRate.value}`);

  // Paused, nothing restarts: the change of scale flushes at once.
  hosts.stop(15.5);
  const n0 = ctx2.nodes.length;
  hosts.setScale(1);
  check('chain: paused, a change of scale flushes the tails and builds the chain for it at once',
    ctx2.nodes.length > n0 && close(lastLfo().playbackRate.value, 0.25));
}

// ── One build per chain for a speed change ──
//
// Every reverb build hands its convolver a new IR on the main thread, and a
// retired chain goes on convolving its tail. A speed change while playing is
// followed by the engine's restart; that restart is the only build.
{
  const pedal = (iid, type, p = {}) => ({ iid, type, on: true, p: { ...pedalDefaults(type, 'guitar'), ...p } });
  const plain = { on: true, trim: 0, pedals: [pedal('a', 'drive'), pedal('d', 'reverb', { type: 'plate', decay: 2.5 })] };
  const withLfo = { on: true, trim: 0, pedals: [pedal('b', 'chorus'), pedal('d', 'reverb', { type: 'plate', decay: 2.5 })] };
  const engine = (desc) => {
    const ctx = new Ctx();
    const members = [];
    const fx = createEngineFx(ctx, (name) => members.filter((m) => m.controlName === name), { members: () => members, liveNodes: () => [] });
    for (const name of ['a', 'b']) {
      const m = { controlName: name, gain: ctx.createGain() };
      members.push(m);
      fx.attachSource(m, m.gain, ctx.createAnalyser());
      fx.setLaneChain(name, { desc, inst: 'guitar', bpm: 120, loopExtra: { mono: 0, pingpong: 0, shaper4x: 0 } }, { immediate: true });
    }
    fx.transportStart(0, 1);
    ctx.currentTime = 5;
    return { ctx, fx, convolvers: () => ctx.nodes.filter((n) => n.kind === 'convolver').length };
  };
  for (const [label, desc] of [['a chain without an LFO', plain], ['a chain with an LFO', withLfo]]) {
    // The full-decode engine: setSourceScale, then its restart (transportStart).
    let e = engine(desc);
    let c0 = e.convolvers();
    e.fx.setSourceScale(S);
    e.fx.transportStart(5, 5.01);
    check(`speed change, full-decode engine, ${label}: one build per lane`, e.convolvers() - c0 === 2, `${e.convolvers() - c0} builds for 2 lanes`);
    // The chunked engine: setSourceScale, then seek() and play().
    e = engine(desc);
    c0 = e.convolvers();
    e.fx.setSourceScale(S);
    e.fx.transportSeek(5);
    const afterSeek = e.convolvers() - c0;
    e.fx.transportStart(5, 5.01);
    // An LFO chain is rebuilt by play() as after any seek, so its phase
    // follows the start; that is the seek's cost, not the speed change's.
    check(`speed change, chunked engine, ${label}: one build per lane at its seek, ${desc === withLfo ? 'and the LFO resync any seek has' : 'and nothing more'}`,
      afterSeek === 2 && e.convolvers() - c0 === (desc === withLfo ? 4 : 2), `${afterSeek} at the seek, ${e.convolvers() - c0} in all`);
  }
}

// ── Through the real stretch processor at 1.5x ──
//
// A 300 Hz cut and a 300 ms delay of the song, set up by the code above,
// stay that once the sources are read at 1.5x and the worklet stretches it.
const BLOCK = 128;
const vendor = (name) => readFileSync(new URL(`../../static/vendor/${name}`, import.meta.url), 'utf8');
async function processor(sr) {
  new Function(vendor('signalsmith-stretch.js'))();
  let Cls = null;
  new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', vendor('soundtouch-processor.js'))(
    sr, class { constructor() { this.port = { postMessage() {} }; } }, (_n, c) => { Cls = c; });
  const p = new Cls();
  for (let w = 0; !p._signalsmith && w < 5000; w += 10) await new Promise((r) => setTimeout(r, 10));
  p.port.onmessage({ data: { type: 'reset' } });
  return p;
}
function stretch(p, wall, rate) {
  const out = new Float32Array(Math.ceil(wall.length / BLOCK) * BLOCK);
  for (let pos = 0; pos < out.length; pos += BLOCK) {
    const u = new Float32Array(BLOCK);
    u.set(wall.subarray(pos, Math.min(pos + BLOCK, wall.length)));
    const inputs = Array.from({ length: 13 }, () => []);
    inputs[6] = [u, u];
    const l = new Float32Array(BLOCK);
    p.process(inputs, [[l, new Float32Array(BLOCK)]], { tempo: new Float32Array([rate]), feed: new Float32Array([sourceRate(rate)]) });
    out.set(l, pos);
  }
  return out;
}
// The song read at `rate`, linearly interpolated, as a source at that
// playbackRate is (assumed of Chromium, not verified here).
function readAt(song, rate, frames) {
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const x = i * rate;
    const k = Math.floor(x);
    const t = x - k;
    out[i] = k + 1 < song.length ? song[k] + (song[k + 1] - song[k]) * t : 0;
  }
  return out;
}
function biquad(x, section, sr) {
  const c = sectionCoefs(section, sr);
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
const rmsDb = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return 10 * Math.log10(s / (b - a)); };

{
  const sr = 48000;
  const rate = 1.5;
  const song = Float32Array.from({ length: sr * 6 }, (_, k) => 0.5 * Math.sin((2 * Math.PI * 300 * k) / sr));
  const wall = readAt(song, rate, sr * 3);
  // The band the slot sets at 1.5x, from the slot itself.
  const ctx = new Ctx(sr);
  const slot = createFxSlot(ctx);
  const eq = normalizeEq({ params: { bands: [{ type: 'bell', f: 300, g: -12, q: 1.4 }] } });
  slot.setEq(eq, { immediate: true });
  slot.setScale(sourceRate(rate));
  const node = ctx.nodes.find((n) => n.kind === 'biquad');
  const section = { ...eqSections(eq)[0], f: node.frequency.value };
  const unscaled = { ...eqSections(eq)[0] };
  const dry = stretch(await processor(sr), wall, rate);
  const cut = stretch(await processor(sr), biquad(wall, section, sr), rate);
  const wrong = stretch(await processor(sr), biquad(wall, unscaled, sr), rate);
  const a = sr;
  const b = sr * 2.5;
  const got = rmsDb(cut, a, b) - rmsDb(dry, a, b);
  const without = rmsDb(wrong, a, b) - rmsDb(dry, a, b);
  check(`EQ through the stretch at 1.5x: a -12 dB cut at 300 Hz of the song takes 300 Hz down 12 dB (${got.toFixed(2)} dB)`, Math.abs(got + 12) < 0.5);
  check(`EQ: left at 300 Hz on the clock it would act at 200 Hz of the song, taking 300 Hz down only ${(-without).toFixed(2)} dB`, without > -7);

  // A digital delay of 300 ms of the song, at 1.5x, from the pedal itself.
  const pctx = new Ctx(sr);
  createPedalNode(pctx, { iid: 'd', type: 'delay', on: true, p: { ...pedalDefaults('delay', 'guitar'), char: 'digital', time: 0.3, fb: 0, mix: 0.5 } },
    { inst: 'guitar', bpm: 120, loopExtra: { mono: 0, pingpong: 0, shaper4x: 0 }, songTime: 0, when: 0, scale: sourceRate(rate) });
  const lineSec = pctx.nodes.find((n) => n.kind === 'delay').delayTime.value;
  const click = new Float32Array(sr * 6);
  click[Math.round(sr * 0.6 * rate)] = 1;
  const wallClick = readAt(click, rate, sr * 2);
  const d = Math.round(lineSec * sr);
  const echoed = Float32Array.from(wallClick, (v, i) => v + (i >= d ? wallClick[i - d] : 0));
  const out = stretch(await processor(sr), echoed, rate);
  const peaksAt = [];
  for (let i = 0; i < out.length;) {
    if (Math.abs(out[i]) > 0.1) {
      let best = i;
      for (let j = i; j < Math.min(out.length, i + 2000); j++) if (Math.abs(out[j]) > Math.abs(out[best])) best = j;
      peaksAt.push(best);
      i += 4000;
    } else i++;
  }
  const heardMs = peaksAt.length === 2 ? ((peaksAt[1] - peaksAt[0]) / sr) * 1000 : NaN;
  check(`delay through the stretch at 1.5x: a 300 ms delay of the song repeats 300 ms of song later, ${(300 / rate).toFixed(1)} ms heard (${heardMs.toFixed(2)} ms)`,
    Math.abs(heardMs - 300 / rate) < 1, `${peaksAt.length} peaks`);
}

console.log(`
${passed}/${passed + failed} checks passed`);
if (failed) process.exit(1);
