// A live input's monitor route putting its chain host in and taking it out
// (static/js/capture/captureGraph.js, setRouteSpec). The switch has to land
// at a defined context time, inside the route's dip, however late the page's
// timers run. It did not: the rewire was a disconnect() and connect() from a
// timer, and a chain taken out and put in again (two timers) left the route
// connected to nothing between them. On a busy CI page that was 33 render
// quanta of silence after the dip, on a chain with every pedal off (#1211).
//
// The real capture graph runs on fakes: AudioParam automation is evaluated
// on a fake clock the way the Web Audio spec computes it (as in
// lane-dip.test.mjs), connections are a list per node, and the page's timers
// are held and fired by the test, as late and as far apart as it likes.
//
// Run:  node tests/js/capture-route-switch.test.mjs

import { DIP_FADE, DIP_HOLD } from "../../static/js/laneDip.js";
import { normalizeChain } from "../../static/js/fx/chainModel.js";

let pass = 0,
  fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};

const RATE = 44100;
const DIP_END = DIP_FADE + DIP_HOLD + DIP_FADE;

/** An AudioParam on a fake clock (lane-dip.test.mjs has the same one). */
class Param {
  constructor(clock, v) {
    this.clock = clock;
    this.base = v;
    this.events = [];
  }
  get value() { return this.at(this.clock.now); }
  set value(v) { this.base = v; this.events = []; }
  add(e) {
    this.events.push(e);
    this.events.sort((a, b) => a.t - b.t);
    return this;
  }
  setValueAtTime(v, t) { return this.add({ kind: "set", v, t }); }
  linearRampToValueAtTime(v, t) { return this.add({ kind: "linear", v, t }); }
  setTargetAtTime(v, t, tau) { return this.add({ kind: "target", v, t, tau }); }
  cancelScheduledValues(t) { this.events = this.events.filter((e) => e.t < t); return this; }
  at(T) {
    let v = this.base;
    let t0 = 0;
    let target = null;
    for (const e of this.events) {
      const before = target ? target.v + (v - target.v) * Math.exp(-(Math.min(T, e.t) - t0) / target.tau) : v;
      if (e.kind === "linear") {
        if (T < e.t) return before + (e.v - before) * ((T - t0) / (e.t - t0));
        v = e.v;
      } else {
        if (T < e.t) return before;
        v = e.kind === "set" ? e.v : before;
      }
      t0 = e.t;
      target = e.kind === "target" ? e : null;
    }
    return target ? target.v + (v - target.v) * Math.exp(-(T - t0) / target.tau) : v;
  }
}

/**
 * A node: its outputs are a list. disconnect(dest) throws when not
 * connected to dest, as a browser does.
 */
function fakeNode(clock, kind, gain = null) {
  const n = { kind, out: [], gain: gain === null ? null : new Param(clock, gain), disposed: false };
  n.connect = (to) => { n.out.push(to); return to; };
  n.disconnect = (to) => {
    if (to === undefined) { n.out = []; return; }
    if (!n.out.includes(to)) throw new Error("InvalidAccessError: not connected");
    n.out = n.out.filter((x) => x !== to);
  };
  return n;
}

function fakeCtx() {
  const clock = { now: 0 };
  const ctx = {
    clock,
    sampleRate: RATE,
    state: "running",
    get currentTime() { return clock.now; },
    destination: fakeNode(clock, "destination"),
    outputLatency: 0.01,
    baseLatency: 0.005,
    audioWorklet: { addModule: async () => {} },
    createGain: () => fakeNode(clock, "gain", 1),
    createChannelSplitter: () => { ctx.splitter = fakeNode(clock, "splitter"); return ctx.splitter; },
    createChannelMerger: () => fakeNode(clock, "merger"),
    createMediaStreamSource: () => fakeNode(clock, "source"),
    createAnalyser: () => ({ ...fakeNode(clock, "analyser"), fftSize: 1024, getFloatTimeDomainData() {} }),
    createDelay: () => ({ ...fakeNode(clock, "delay"), delayTime: new Param(clock, 0) }),
  };
  return ctx;
}

// The page's timers, held until the test fires them.
const timers = [];
let nextId = 1;
function holdTimers() {
  globalThis.setTimeout = (fn, ms = 0) => { const id = nextId++; timers.push({ id, fn, ms }); return id; };
  globalThis.clearTimeout = (id) => { const i = timers.findIndex((x) => x.id === id); if (i >= 0) timers.splice(i, 1); };
}
/** Fire the oldest held timer (what it schedules waits for the next call). */
function fireOne() {
  const t = timers.shift();
  if (t) t.fn();
  return !!t;
}
function fireAll() {
  let n = 0;
  while (timers.length && n < 1000) { fireOne(); n++; }
}

// No stored latency figure (latencyCalibration.js reads it at open).
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};
globalThis.AudioWorkletNode = class {
  constructor() { this.port = { postMessage() {}, onmessage: null }; this.out = []; }
  connect(to) { this.out.push(to); }
  disconnect() { this.out = []; }
};
Object.defineProperty(globalThis, "navigator", {
  value: {
    mediaDevices: {
      async getUserMedia() {
        const track = {
          label: "Fake", stop() {}, addEventListener() {}, removeEventListener() {},
          getSettings: () => ({ deviceId: "fake1", channelCount: 1 }),
        };
        return { getAudioTracks: () => [track], getTracks: () => [track] };
      },
    },
  },
  configurable: true,
});

const { openCapture } = await import("../../static/js/capture/captureGraph.js");

async function open() {
  const ctx = fakeCtx();
  const { capture } = await openCapture({ audioContext: ctx }, { deviceId: "fake1" });
  return { ctx, capture };
}

// Every chain in these tests has its pedals off and its trim at 0 dB: a host
// whose path carries the input at exactly 1, as the bypass e2e test's.
const SPEC = {
  desc: normalizeChain({ inst: "guitar", pedals: [] }, "guitar"),
  inst: "guitar",
  bpm: null,
  loopExtra: { mono: 128, shaper4x: 0 },
  lowLatency: false,
};
const routeWith = (spec) => [{ key: "0", channels: [0], spec }];

/** The route's dip node: what the route's merger feeds. */
function routeNode(ctx) {
  for (const m of ctx.splitter.out) {
    if (m.kind === "merger" && m.out[0]?.gain) return m.out[0];
  }
  return null;
}

/** Sum over every path from `n` to the monitor of the product of its gains at T. */
function weight(n, T, monitor, depth = 0) {
  if (n === monitor) return 1;
  if (depth > 50 || !n.out) return 0;
  const g = n.gain ? n.gain.at(T) : 1;
  if (g === 0) return 0;
  let s = 0;
  for (const c of n.out) s += weight(c, T, monitor, depth + 1);
  return g * s;
}

/**
 * The route's paths at T, its dip left out: 1 is the input carried exactly
 * once, 0 a route connected to nothing, 2 the input carried twice.
 */
function pathsAt(node, T, monitor) {
  let s = 0;
  for (const c of node.out) s += weight(c, T, monitor);
  return s;
}

/** Times from a to b, one frame apart. */
function* frames(a, b) {
  for (let f = Math.ceil(a * RATE); f / RATE <= b; f++) yield f / RATE;
}

/** The first time in [a, b] the route does not carry its input exactly once, or null. */
function firstWrong(node, a, b, monitor) {
  for (const T of frames(a, b)) {
    const p = pathsAt(node, T, monitor);
    if (Math.abs(p - 1) > 1e-12) return { T, p };
  }
  return null;
}

holdTimers();

// ─── The failing sequence: a chain out and back in, the page busy ───

{
  const { ctx, capture } = await open();
  const monitor = capture.monitorNode;
  capture.setMonitor(true, 1);
  capture.setMonitorRoutes(routeWith(SPEC));
  ctx.clock.now = 0.2;
  fireAll();
  const node = routeNode(ctx);
  check("a route is built", !!node);
  check("with its chain in, the route carries its input exactly once", firstWrong(node, 0.1, 0.2, monitor) === null);
  check("one host in the monitor path", capture.chainHostCount() === 1);

  // Out, and a quantum later back in, as the bypass test's fresh() does.
  const out = 1.0;
  ctx.clock.now = out;
  capture.setMonitorRoutes(routeWith(null));
  check("taken out: no host counted at once", capture.chainHostCount() === 0);
  ctx.clock.now = out + 128 / RATE;
  capture.setMonitorRoutes(routeWith(SPEC));
  check("put in again: one host", capture.chainHostCount() === 1);
  const dipsEnd = ctx.clock.now + DIP_END;

  // The page is busy: no timer runs until well after both dips. Then they
  // run one by one, 96 ms (33 quanta) apart, with the context's clock going on.
  ctx.clock.now = dipsEnd + 0.06;
  let wrong = firstWrong(node, dipsEnd, ctx.clock.now, monitor);
  check("before any timer runs, the route carries its input exactly once after the dips", wrong === null, JSON.stringify(wrong));
  let step = 0;
  while (timers.length && step < 20) {
    fireOne();
    step++;
    const from = ctx.clock.now;
    ctx.clock.now += 0.096;
    const w = firstWrong(node, from, ctx.clock.now, monitor);
    if (w && !wrong) wrong = { ...w, afterTimer: step };
  }
  check("as late timers run one by one, the route never drops out or doubles after the dips", wrong === null, JSON.stringify(wrong));
  check("and the route ends on the new host alone",
    node.out.length === 2 && Math.abs(pathsAt(node, ctx.clock.now, monitor) - 1) < 1e-12,
    `${node.out.length} paths from the route node`);
}

// ─── The switch is on the context's clock, inside the dip ───

{
  const { ctx, capture } = await open();
  const monitor = capture.monitorNode;
  capture.setMonitor(true, 1);
  ctx.clock.now = 0.5;
  capture.setMonitorRoutes(routeWith(SPEC));
  const node = routeNode(ctx);
  const t0 = ctx.clock.now;
  // No timer runs at all.
  let moved = null;
  let prev = null;
  let outsideDip = null;
  for (const T of frames(t0 - 0.01, t0 + 0.1)) {
    const sig = node.out.map((c) => c.gain.at(T)).join(",");
    if (prev !== null && sig !== prev) {
      moved = T;
      const dip = node.gain.at(T);
      const dipBefore = node.gain.at(T - 1 / RATE);
      if (dip !== 0 || dipBefore !== 0) outsideDip = { T, dip, dipBefore };
    }
    prev = sig;
  }
  check("a chain goes in with no timer run", moved !== null && firstWrong(node, t0 + DIP_END, t0 + 0.1, monitor) === null);
  check("at the middle of the dip", moved !== null && Math.abs(moved - (t0 + DIP_FADE + DIP_HOLD / 2)) <= 1 / RATE, String(moved));
  check("inside its silence", outsideDip === null, JSON.stringify(outsideDip));
  check("the dip is back at 1 after 32 ms", node.gain.at(t0 + DIP_END) === 1);
}

// ─── A timer never takes away a path that still sounds ───

{
  const { ctx, capture } = await open();
  capture.setMonitor(true, 1);
  capture.setMonitorRoutes(routeWith(SPEC));
  ctx.clock.now = 0.2;
  fireAll();
  const node = routeNode(ctx);
  ctx.clock.now = 1.0;
  capture.setMonitorRoutes(routeWith(null));
  const paths = node.out.length;
  // The cleanup timer fires while the context's clock has not moved (an
  // audio thread behind the page): the old host's paths are not shut yet.
  fireOne();
  check("a cleanup timer that fires before the context's clock reaches the switch takes nothing away",
    node.out.length === paths && paths === 2, `${paths} then ${node.out.length}`);
  check("and waits for the clock again", timers.length === 1);
  ctx.clock.now = 1.0 + DIP_FADE + DIP_HOLD / 2 + 256 / RATE;
  fireAll();
  check("once the clock has passed the switch, the old host is taken away, the direct path left",
    node.out.length === 1 && node.out[0].out.includes(capture.monitorNode), `${node.out.length} paths`);
}

// ─── A route dropped while its old host waits to be taken away ───

{
  const { ctx, capture } = await open();
  capture.setMonitor(true, 1);
  capture.setMonitorRoutes(routeWith(SPEC));
  ctx.clock.now = 0.2;
  fireAll();
  const node = routeNode(ctx);
  ctx.clock.now = 1.0;
  capture.setMonitorRoutes(routeWith(null));
  // The whole device monitored: the route goes before its cleanup runs.
  capture.setMonitorRoutes(null);
  ctx.clock.now = 2.0;
  fireAll();
  check("a dropped route is wired to nothing, even after a late cleanup", node.out.length === 0, `${node.out.length} outputs`);
}

// ─── Silent monitoring switches at once, with no dip ───

{
  const { ctx, capture } = await open();
  const monitor = capture.monitorNode;
  capture.setMonitor(false);
  ctx.clock.now = 0.3;
  capture.setMonitorRoutes(routeWith(SPEC));
  const node = routeNode(ctx);
  check("monitoring silent: no dip", node.gain.events.length === 0);
  check("and the chain carries the input from now", firstWrong(node, 0.3, 0.31, monitor) === null);
  ctx.clock.now = 0.4;
  capture.setMonitorRoutes(routeWith(null));
  check("taken out while silent: the direct path from now", firstWrong(node, 0.4, 0.41, monitor) === null);
  ctx.clock.now = 0.5;
  fireAll();
  check("and the old host is taken away", node.out.length === 1);
}

// ─── Taken out with a dip, monitoring silenced, put in at once ───

{
  const { ctx, capture } = await open();
  const monitor = capture.monitorNode;
  capture.setMonitor(true, 1);
  capture.setMonitorRoutes(routeWith(SPEC));
  ctx.clock.now = 0.2;
  fireAll();
  const node = routeNode(ctx);
  ctx.clock.now = 1.0;
  capture.setMonitorRoutes(routeWith(null));
  // The old host shuts at the dip's middle, 16 ms on; before that, Hear
  // myself goes off and a chain goes in at once.
  ctx.clock.now = 1.002;
  capture.setMonitor(false);
  capture.setMonitorRoutes(routeWith(SPEC));
  const wrong = firstWrong(node, 1.002, 1.1, monitor);
  check("a switch made at once also shuts a host still due to shut later: never carried twice", wrong === null, JSON.stringify(wrong));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
