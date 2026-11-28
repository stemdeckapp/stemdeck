// Shared fakes for the controller tests: a MIDI source, a clock, a mapping
// server and a set of targets. Not a test file itself (no .test.mjs).
import { createMappingStore } from "../../static/js/controller/mappingStore.js";
import { emptyDocument } from "../../static/js/controller/mappingSchema.js";

/** A clock whose time moves only when the test says so. */
export function fakeClock() {
  let now = 1000;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      seq += 1;
      timers.set(seq, { at: now + Math.max(0, ms), fn });
      return seq;
    },
    clearTimer(h) {
      timers.delete(h);
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        let next = null;
        for (const [h, t] of timers) if (t.at <= end && (!next || t.at < next[1].at)) next = [h, t];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

/** /api/controllers in memory, with the server's revision and 409 rules. */
export function fakeServer(initial = emptyDocument()) {
  let doc = structuredClone(initial);
  const puts = [];
  async function fetchFn(url, opts = {}) {
    if (!opts.method || opts.method === "GET") {
      return { ok: true, status: 200, json: async () => ({ document: structuredClone(doc), recovered: false, readOnly: false }) };
    }
    const body = JSON.parse(opts.body);
    puts.push(body);
    if (body.baseRevision !== doc.revision) {
      return { ok: false, status: 409, json: async () => ({ document: structuredClone(doc) }) };
    }
    doc = { ...body.document, revision: doc.revision + 1 };
    return { ok: true, status: 200, json: async () => ({ revision: doc.revision }) };
  }
  return {
    fetchFn,
    puts,
    get doc() {
      return doc;
    },
    set doc(d) {
      doc = d;
    },
    store: () => createMappingStore({ fetchFn }),
  };
}

/** A MIDI source as the hub sees one. Messages reach only open ports, like a real one. */
export function fakeSource({ kind = "test", platform = "webmidi" } = {}) {
  const handlers = { ports: new Set(), message: new Set(), closed: new Set(), dropped: new Set() };
  const s = {
    kind,
    platform,
    inputs: [],
    outputs: [],
    opened: new Set(),
    openedOut: new Set(),
    openCalls: 0,
    sent: [],
    startResult: { ok: true },
    failOpen: null,
    on(type, fn) {
      handlers[type].add(fn);
      return () => handlers[type].delete(fn);
    },
    emit(type, ...args) {
      for (const fn of handlers[type]) fn(...args);
    },
    handlerCount: () => Object.values(handlers).reduce((n, h) => n + h.size, 0),
    async start() {
      return s.startResult;
    },
    async openInput(id) {
      if (s.failOpen) throw Object.assign(new Error(s.failOpen), { code: s.failOpen });
      if (!s.inputs.some((p) => p.id === id)) throw Object.assign(new Error("unknown"), { code: "unknown-port" });
      s.openCalls += 1;
      s.opened.add(id);
    },
    async closeInput(id) {
      s.opened.delete(id);
    },
    async openOutput(id) {
      s.openedOut.add(id);
    },
    async closeOutput(id) {
      s.openedOut.delete(id);
    },
    send(id, messages) {
      for (const m of messages) s.sent.push({ id, bytes: Array.from(m) });
    },
    ports: () => ({ inputs: [...s.inputs], outputs: [...s.outputs] }),
    stop() {},
    plug(input, output = null) {
      s.inputs.push(input);
      if (output) s.outputs.push(output);
      s.emit("ports", s.ports());
    },
    unplug(id) {
      s.inputs = s.inputs.filter((p) => p.id !== id);
      if (s.opened.delete(id)) s.emit("closed", id, "in", "gone");
      s.emit("ports", s.ports());
    },
    msg(id, bytes, t) {
      if (s.opened.has(id)) s.emit("message", id, bytes, t);
    },
  };
  return s;
}

/** Studio-like targets with plain state, so a test can read what happened. */
export function fakeTargets() {
  const state = { vol: 0.5, muted: false, playing: 0, seek: 0, usable: true, active: true, holds: 0 };
  const calls = { set: 0, step: 0 };
  const targets = {
    "studio.lane.vocals.volume": {
      id: "studio.lane.vocals.volume",
      scope: "studio",
      kinds: ["absolute", "relative"],
      get: () => state.vol,
      set: (n) => {
        calls.set += 1;
        state.vol = Math.round(n * 1000) / 1000;
      },
      step: (a) => {
        calls.step += 1;
        state.vol = Math.max(0, Math.min(1, state.vol + a));
      },
      defaultStep: 0.01,
      available: () => state.usable,
    },
    "studio.lane.vocals.mute": {
      id: "studio.lane.vocals.mute",
      scope: "studio",
      kinds: ["toggle", "momentary"],
      get: () => state.muted,
      toggle: () => {
        state.muted = !state.muted;
      },
      setOn: (on) => {
        state.muted = on;
      },
      hold: () => {
        state.holds += 1;
      },
      available: () => state.usable,
    },
    "studio.transport.play": {
      id: "studio.transport.play",
      scope: "studio",
      kinds: ["trigger"],
      get: () => state.playing > 0,
      fire: () => {
        state.playing += 1;
      },
      available: () => state.usable,
    },
    "studio.transport.seek": {
      id: "studio.transport.seek",
      scope: "studio",
      kinds: ["relative"],
      seek: true,
      get: () => 0,
      step: (a) => {
        state.seek += a;
      },
      defaultStep: 0.5,
      available: () => state.usable,
    },
  };
  const provider = {
    scope: "studio",
    active: () => state.active,
    list: () => Object.values(targets),
    resolve: (id) => targets[id] || null,
  };
  return { state, calls, provider, targets };
}

let idSeq = 0;
export function bindingOf(target, source, extra = {}) {
  idSeq += 1;
  return {
    id: `b_${String(idSeq).padStart(8, "0")}`,
    scope: "studio",
    layer: "base",
    target,
    source: { bits: 7, encoding: "absolute", ...source },
    button: null,
    takeover: null,
    invert: false,
    range: null,
    step: null,
    feedback: null,
    ...extra,
  };
}

export function deviceOf(name, bindings, extra = {}) {
  return {
    name,
    match: { name, manufacturer: null, ordinal: 1, seenIds: {}, ...(extra.match || {}) },
    enabled: extra.enabled ?? true,
    output: extra.output || { mode: "auto", name: null },
    bindings,
  };
}

/** Let queued promise work (reconcile, store writes) finish. */
export async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r));
}
