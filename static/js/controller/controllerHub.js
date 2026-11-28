// The controller pipeline: source, devices, bindings, targets, lights (#1152).
//
//   source (Web MIDI or the desktop bridge)
//     -> ports  -> deviceIdentity.matchPorts -> open what is switched on
//     -> bytes  -> echo check -> midiMessage.parse -> midiAssembler (per port)
//     -> events -> Learn (when on, it takes everything)
//               -> bindings.lookup -> scope and focus gate -> targets
//   a tick (every TICK_MS) reads each bound target and sends lights that
//   changed, and notices values another path moved (pickup lets go then).
//
// Dormant by default: nothing starts until activate() is called, by the
// Controllers pane or because a saved device is switched on. Even then the
// browser's permission prompt only ever comes from the pane's "Allow MIDI
// access" button (activate({ request: true })).
//
// Events are dropped, never queued, when their scope is not showing or their
// target cannot be used: queuing would apply them later to whatever is open
// then (risk S1).

import { parse } from "./midiMessage.js";
import { createAssembler } from "./midiAssembler.js";
import {
  HOLD_MS, buttonFlush, buttonHoldDue, buttonInput, createButton, createIndex, createTakeover,
  eventDelta, isButton, isRelative, lookup, normalizedValue, releaseMomentary, takeoverAccepts,
  takeoverApplied, takeoverReset, takeoverWatch,
} from "./bindings.js";
import { compareKey, matchPorts, nextOrdinal, normalizeName, pairOutput, withSeenId } from "./deviceIdentity.js";
import { createCoalescer, createFeedback } from "./scheduler.js";
import { resolveTarget, scopeActive } from "./targets.js";
import { createMappingStore } from "./mappingStore.js";
import { newId } from "./mappingSchema.js";
import { studioMayAct } from "./appFocus.js";
import { createWebMidiSource } from "./sources/webMidiSource.js";
import { createTauriMidiSource } from "./sources/tauriMidiSource.js";

export const TICK_MS = 100;
const MONITOR_KEEP = 8;
const TAB_CHANNEL = "stemdeck-controllers";

const realClock = {
  now: () => performance.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h),
};

function pickSource(win) {
  if (win.__TAURI__?.core?.invoke) return createTauriMidiSource(win.__TAURI__);
  return createWebMidiSource(win);
}

/** True for a message a person makes by pressing something: identifies a unit. */
function isPress(ev) {
  return (ev.type === "noteon") || (ev.type === "cc" && ev.value >= 64);
}

export function createHub({ win = window, store = createMappingStore(), clock = realClock, sourceFactory = pickSource } = {}) {
  let source = null;
  let status = { phase: "dormant", reason: null, detail: "", kind: null, platform: null };
  let ports = { inputs: [], outputs: [] };
  let match = { assigned: new Map(), ambiguous: [], unknown: [] };
  let index = new Map();
  const openInputs = new Map(); // port id -> { deviceId, assembler, ambiguous }
  const openOutputs = new Map(); // device id -> port id
  const lightsReason = new Map(); // device id -> "ok" | "none" | "missing" | "ambiguous"
  const portErrors = new Map(); // port id -> code
  const runtime = new Map(); // binding id -> { take, button, ghost }
  const monitor = new Map(); // port id -> [recent events]
  const pendingOff = new Map(); // binding id -> binding: a momentary release held while the Studio could not act
  const scopeWas = new Map();
  const changeListeners = new Set();
  const activityListeners = new Set();
  const tickListeners = new Set();
  const taps = new Set();
  let ticker = null;
  let reconciling = Promise.resolve();
  let owner = true;
  let tabs = null;
  const tabId = Math.random().toString(36).slice(2);

  const coalescer = createCoalescer(clock);
  const feedback = createFeedback(clock, (deviceId, bytes) => {
    const portId = openOutputs.get(deviceId);
    if (portId && source && owner) source.send(portId, [bytes]);
  }, { onLoop: () => changed() });

  function changed() {
    for (const fn of changeListeners) {
      try {
        fn();
      } catch (err) {
        console.warn("[controllers] listener failed:", err);
      }
    }
  }

  function doc() {
    return store.document;
  }

  function deviceOf(id) {
    return id && doc().devices?.[id] ? doc().devices[id] : null;
  }

  function rt(binding) {
    let r = runtime.get(binding.id);
    if (!r) {
      r = { take: createTakeover(), button: createButton(), ghost: null, held: false };
      runtime.set(binding.id, r);
    }
    return r;
  }

  function resetDevice(deviceId) {
    for (const b of deviceOf(deviceId)?.bindings || []) {
      const r = runtime.get(b.id);
      if (r) takeoverReset(r.take);
    }
    feedback.resetLoop(deviceId);
    feedback.snapshot(deviceId);
  }

  // --- Gate --------------------------------------------------------------

  function mayAct(binding, target) {
    if (!owner) return false;
    if (!scopeActive(binding.scope)) return false;
    if (binding.scope === "studio" && !studioMayAct({ kind: target?.seek ? "seek" : "mix" })) return false;
    return Boolean(target && target.available());
  }

  // --- Applying ----------------------------------------------------------

  function applyButton(binding, action) {
    const target = resolveTarget(binding.target);
    if (!target) return;
    const r = rt(binding);
    // A momentary release undoes only what its own press did: a press that
    // was dropped (a dialog was open) leaves nothing to undo, so the release
    // cannot unmute a lane the mouse muted.
    if (action === "off" && !r.held) return;
    if (!mayAct(binding, target)) {
      // A momentary release must not be lost, or the lane stays held; it is
      // applied when the Studio can act again (tick).
      if (action === "off") pendingOff.set(binding.id, binding);
      return;
    }
    pendingOff.delete(binding.id);
    try {
      if (action === "activate") {
        if (target.kinds.includes("toggle")) target.toggle();
        else if (target.kinds.includes("trigger")) target.fire();
      } else if ((action === "on" || action === "off") && target.kinds.includes("momentary")) {
        target.setOn(action === "on");
        r.held = action === "on";
      }
    } catch (err) {
      console.warn("[controllers] a target failed:", err);
    }
  }

  function onButton(binding, ev) {
    const r = rt(binding);
    const { action, flushAt } = buttonInput(binding, r.button, ev, ev.t);
    if (flushAt != null) {
      clock.setTimer(() => {
        const a = buttonFlush(binding, r.button, flushAt);
        if (a) applyButton(binding, a);
      }, Math.max(0, flushAt - ev.t) + 1);
    }
    if (action) applyButton(binding, action);
    if (r.button.down && action) {
      const pressedAt = r.button.at;
      clock.setTimer(() => {
        if (r.button.at === pressedAt && buttonHoldDue(r.button, pressedAt + HOLD_MS)) {
          const target = resolveTarget(binding.target);
          if (target?.hold && mayAct(binding, target)) target.hold();
        }
      }, HOLD_MS);
    }
  }

  function dispatch(deviceId, ev) {
    for (const binding of lookup(index, deviceId, ev)) {
      const target = resolveTarget(binding.target);
      if (!target) continue;
      try {
        if (isButton(binding)) {
          // The press and release state follows the hardware whatever is
          // showing; applyButton decides whether the action may happen.
          onButton(binding, ev);
          continue;
        }
        if (!mayAct(binding, target)) continue;
        if (isRelative(binding)) {
          if (!target.kinds.includes("relative")) continue;
          const d = eventDelta(binding, ev);
          if (!d) continue;
          const amount = d * (binding.step ?? target.defaultStep ?? 1);
          coalescer.relative(target.id, amount, (a) => target.step(a));
        } else {
          if (!target.kinds.includes("absolute")) continue;
          const n = normalizedValue(binding, ev);
          if (n === null) continue;
          const bits = binding.source.bits;
          const r = rt(binding);
          if (binding.takeover === "pickup" && !takeoverAccepts(r.take, n, target.get(bits))) {
            r.ghost = n;
            continue;
          }
          r.ghost = null;
          feedback.noteInput(binding.id);
          coalescer.absolute(target.id, n, (value) => {
            target.set(value, bits);
            takeoverApplied(r.take, target.get(bits));
          });
        }
      } catch (err) {
        console.warn("[controllers] a binding failed:", err);
      }
    }
  }

  function record(portId, ev) {
    const list = monitor.get(portId) || [];
    list.push(ev);
    if (list.length > MONITOR_KEEP) list.shift();
    monitor.set(portId, list);
    for (const fn of activityListeners) {
      try {
        fn(portId, ev);
      } catch (err) {
        console.warn("[controllers] activity listener failed:", err);
      }
    }
  }

  async function identify(portId) {
    // Two identical units could not be told apart: a press assigns this one
    // to the first of them by number (#1 before #2) and remembers its id.
    const group = match.ambiguous.find((g) => g.portIds.includes(portId));
    if (!group) return;
    const ordered = [...group.deviceIds].sort((a, b) =>
      (Number(deviceOf(a)?.match?.ordinal) || 1) - (Number(deviceOf(b)?.match?.ordinal) || 1));
    const deviceId = ordered[0];
    const device = deviceOf(deviceId);
    if (!device) return;
    try {
      await store.edit({ op: "setMatch", device: deviceId, match: withSeenId(device.match, status.platform, portId) });
    } catch (err) {
      console.warn("[controllers] could not save which unit is which:", err);
    }
  }

  function onMessage(portId, bytes, t) {
    if (!owner) return;
    const port = openInputs.get(portId);
    if (!port) return;
    if (port.deviceId && feedback.classifyInput(port.deviceId, bytes) === "echo") return;
    const ev = parse(bytes);
    if (!ev) return;
    coalescer.flushDue();
    const stamp = Number.isFinite(t) ? t : clock.now();
    const events = port.assembler.push(ev).map((e) => ({ ...e, device: port.deviceId, port: portId, t: stamp }));
    record(portId, { ...ev, device: port.deviceId, port: portId, t: stamp });
    if (port.ambiguous) {
      if (isPress(ev)) identify(portId);
      return;
    }
    for (const fn of taps) {
      try {
        if (fn(events, { deviceId: port.deviceId, portId })) return;
      } catch (err) {
        console.warn("[controllers] Learn failed on an event:", err);
      }
    }
    if (!port.deviceId) return;
    for (const e of events) dispatch(port.deviceId, e);
  }

  function releaseHeld(deviceIds = null) {
    for (const [deviceId, device] of Object.entries(doc().devices || {})) {
      if (deviceIds && !deviceIds.includes(deviceId)) continue;
      for (const b of device.bindings || []) {
        const r = runtime.get(b.id);
        if (r && releaseMomentary(b, r.button) === "off") applyButton(b, "off");
      }
    }
  }

  // --- Lights and outside changes ---------------------------------------

  function feedbackBytes(fb, value, absolute) {
    const ch = (fb.channel ?? 0) & 0x0f;
    const num = (fb.number ?? 0) & 0x7f;
    let v;
    if (absolute) v = Math.max(0, Math.min(127, Math.round(Number(value) * 127)));
    else v = value ? (fb.on ?? 127) : (fb.off ?? 0);
    return [(fb.type === "note" ? 0x90 : 0xb0) | ch, num, v & 0x7f];
  }

  function tick() {
    coalescer.flushDue();
    // A scope that comes back to the screen starts over: pickup lets go and
    // every light is sent again.
    for (const scope of ["studio", "dj"]) {
      const now = scopeActive(scope) && (scope !== "studio" || studioMayAct());
      if (now && scopeWas.get(scope) === false) {
        for (const r of runtime.values()) takeoverReset(r.take);
        feedback.snapshot();
      }
      scopeWas.set(scope, now);
    }
    for (const [id, binding] of [...pendingOff]) {
      const target = resolveTarget(binding.target);
      if (!target) pendingOff.delete(id);
      else if (mayAct(binding, target)) applyButton(binding, "off");
    }
    for (const [deviceId, device] of Object.entries(doc().devices || {})) {
      if (!device.enabled) continue;
      for (const b of device.bindings || []) {
        const target = resolveTarget(b.target);
        if (!target) continue;
        const absolute = !isButton(b) && !isRelative(b);
        const r = runtime.get(b.id);
        if (absolute && r && b.takeover === "pickup") {
          try {
            takeoverWatch(r.take, target.get(b.source.bits));
          } catch (err) {
            console.warn("[controllers] reading a target failed:", err);
          }
        }
        if (!b.feedback || !openOutputs.has(deviceId) || !scopeActive(b.scope)) continue;
        try {
          const value = absolute ? target.get(b.source.bits) : target.get();
          feedback.update(b.id, deviceId, feedbackBytes(b.feedback, value, absolute), { moving: absolute });
        } catch (err) {
          console.warn("[controllers] a light failed:", err);
        }
      }
    }
    for (const fn of tickListeners) {
      try {
        fn();
      } catch (err) {
        console.warn("[controllers] tick listener failed:", err);
      }
    }
  }

  // --- Ports and devices -------------------------------------------------

  async function openInput(portId, deviceId, ambiguous) {
    try {
      await source.openInput(portId);
      portErrors.delete(portId);
      openInputs.set(portId, { deviceId, assembler: createAssembler(), ambiguous });
      if (deviceId) resetDevice(deviceId);
    } catch (err) {
      portErrors.set(portId, err?.code || "failed");
      console.warn("[controllers] could not open a MIDI input:", err?.code || err);
    }
  }

  async function closeInput(portId) {
    const port = openInputs.get(portId);
    openInputs.delete(portId);
    if (port?.deviceId) releaseHeld([port.deviceId]);
    try {
      await source.closeInput(portId);
    } catch (err) {
      console.warn("[controllers] could not close a MIDI input:", err?.code || err);
    }
  }

  async function syncOutputs() {
    const platform = status.platform;
    const want = new Map();
    for (const [portId, port] of openInputs) {
      if (!port.deviceId || port.ambiguous) continue;
      const device = deviceOf(port.deviceId);
      const input = ports.inputs.find((p) => p.id === portId);
      const pair = pairOutput(input, ports.outputs, device?.output, platform);
      lightsReason.set(port.deviceId, pair.reason);
      if (pair.portId) want.set(port.deviceId, pair.portId);
    }
    for (const [deviceId, portId] of [...openOutputs]) {
      if (want.get(deviceId) !== portId) {
        openOutputs.delete(deviceId);
        try {
          await source.closeOutput(portId);
        } catch (err) {
          console.warn("[controllers] could not close a MIDI output:", err?.code || err);
        }
      }
    }
    for (const [deviceId, portId] of want) {
      if (openOutputs.get(deviceId) === portId) continue;
      try {
        await source.openOutput(portId);
        openOutputs.set(deviceId, portId);
        feedback.snapshot(deviceId);
      } catch (err) {
        lightsReason.set(deviceId, err?.code === "in-use" ? "in-use" : "missing");
      }
    }
  }

  async function reconcileNow() {
    if (!source || status.phase !== "ready") return;
    const platform = status.platform;
    const devices = doc().devices || {};
    match = matchPorts(ports.inputs, devices, platform);
    const want = new Map(); // port id -> { deviceId, ambiguous }
    for (const [portId, deviceId] of match.assigned) {
      if (devices[deviceId]?.enabled) want.set(portId, { deviceId, ambiguous: false });
    }
    for (const g of match.ambiguous) {
      if (g.deviceIds.some((id) => devices[id]?.enabled)) {
        for (const portId of g.portIds) want.set(portId, { deviceId: null, ambiguous: true });
      }
    }
    for (const portId of [...openInputs.keys()]) {
      const w = want.get(portId);
      const have = openInputs.get(portId);
      if (!w || w.deviceId !== have.deviceId || w.ambiguous !== have.ambiguous) await closeInput(portId);
    }
    for (const [portId, w] of want) {
      if (!openInputs.has(portId)) await openInput(portId, w.deviceId, w.ambiguous);
    }
    await syncOutputs();
    // A device matched by its name in a new socket remembers this id too.
    for (const [portId, deviceId] of match.assigned) {
      const device = devices[deviceId];
      if (!device?.enabled) continue;
      const seen = device.match?.seenIds?.[platform] || [];
      if (seen.includes(portId)) continue;
      try {
        await store.edit({ op: "setMatch", device: deviceId, match: withSeenId(device.match, platform, portId) });
      } catch (err) {
        if (err?.code !== "readOnly") console.warn("[controllers] could not remember a port:", err);
      }
    }
    changed();
  }

  function reconcile() {
    reconciling = reconciling.then(reconcileNow, reconcileNow).catch((err) => {
      console.warn("[controllers] reconcile failed:", err);
    });
    return reconciling;
  }

  function onPorts(list) {
    ports = list;
    // Ports that came back may open now.
    for (const id of [...portErrors.keys()]) {
      if (!list.inputs.some((p) => p.id === id)) portErrors.delete(id);
    }
    reconcile();
  }

  function onClosed(portId, dir) {
    if (dir === "in") {
      const port = openInputs.get(portId);
      openInputs.delete(portId);
      if (port?.deviceId) releaseHeld([port.deviceId]);
    } else {
      for (const [deviceId, p] of [...openOutputs]) if (p === portId) openOutputs.delete(deviceId);
    }
    changed();
  }

  // --- Tabs (web only) ---------------------------------------------------

  function setupTabs() {
    if (source?.kind !== "webmidi" || typeof win.BroadcastChannel !== "function") return;
    tabs = new win.BroadcastChannel(TAB_CHANNEL);
    const claim = () => {
      const was = owner;
      owner = true;
      tabs.postMessage({ type: "claim", id: tabId });
      if (!was) {
        feedback.snapshot();
        for (const r of runtime.values()) takeoverReset(r.take);
        changed();
      }
    };
    tabs.onmessage = (ev) => {
      if (ev.data?.type === "claim" && ev.data.id !== tabId && owner) {
        owner = false;
        releaseHeld();
        changed();
      }
    };
    win.addEventListener("focus", claim);
    owner = win.document?.hasFocus?.() ?? true;
    if (owner) claim();
  }

  // --- Public ------------------------------------------------------------

  async function activate({ request = false } = {}) {
    if (status.phase === "ready") return status;
    if (!source) {
      source = sourceFactory(win);
      source.on("ports", onPorts);
      source.on("message", onMessage);
      source.on("closed", onClosed);
      source.on("dropped", () => releaseHeld());
    }
    status = { ...status, phase: "starting", kind: source.kind };
    changed();
    const r = await source.start({ request });
    if (!r.ok) {
      status = { phase: "unavailable", reason: r.reason, detail: r.detail || "", kind: source.kind, platform: source.platform };
      changed();
      return status;
    }
    status = { phase: "ready", reason: null, detail: "", kind: source.kind, platform: source.platform };
    if (!store.loaded) {
      try {
        await store.load();
      } catch (err) {
        console.warn("[controllers] mappings could not be loaded:", err);
      }
    }
    index = createIndex(doc().devices);
    setupTabs();
    if (ticker === null) ticker = setInterval(tick, TICK_MS);
    ports = source.ports();
    await reconcile();
    return status;
  }

  store.onChange(() => {
    index = createIndex(doc().devices);
    for (const id of [...runtime.keys()]) {
      if (!Object.values(doc().devices || {}).some((d) => d.bindings?.some((b) => b.id === id))) {
        runtime.delete(id);
        feedback.forget(id);
      }
    }
    if (status.phase === "ready") reconcile();
    changed();
  });

  /** Switch a port nobody saved yet on: it becomes a device, with no bindings. */
  async function enableNewPort(portId) {
    const port = ports.inputs.find((p) => p.id === portId);
    if (!port) return null;
    const platform = status.platform;
    const name = normalizeName(port.name, platform) || "MIDI";
    const id = newId("d");
    await store.edit({
      op: "addDevice",
      id,
      value: {
        name,
        match: { name, manufacturer: port.manufacturer || null, ordinal: nextOrdinal(doc().devices, name), seenIds: { [platform]: [portId] } },
        enabled: true,
        output: { mode: "auto", name: null },
        bindings: [],
      },
    });
    return id;
  }

  function state() {
    const devices = Object.entries(doc().devices || {}).map(([deviceId, d]) => {
      const portId = [...match.assigned].find(([, dev]) => dev === deviceId)?.[0] ?? null;
      const ambiguousGroup = match.ambiguous.find((g) => g.deviceIds.includes(deviceId)) || null;
      return {
        deviceId,
        name: d.name,
        ordinal: Number(d.match?.ordinal) || 1,
        enabled: Boolean(d.enabled),
        portId,
        connected: Boolean(portId && openInputs.has(portId)),
        error: portId ? portErrors.get(portId) || null : null,
        needsIdentify: Boolean(ambiguousGroup),
        lights: lightsReason.get(deviceId) || null,
        lightsOff: feedback.lightsOff(deviceId),
        outputPortId: openOutputs.get(deviceId) || null,
        bindings: d.bindings || [],
        sameNameCount: Object.values(doc().devices || {}).filter((o) => compareKey(o.name) === compareKey(d.name)).length,
      };
    });
    const newPorts = match.unknown
      .map((id) => ports.inputs.find((p) => p.id === id))
      .filter(Boolean)
      .map((p) => ({ portId: p.id, name: normalizeName(p.name, status.platform) }));
    return {
      status: { ...status },
      owner,
      devices,
      newPorts,
      ambiguous: match.ambiguous.map((g) => ({ ...g })),
      outputs: ports.outputs.map((p) => ({ ...p })),
      readOnly: store.readOnly,
      recovered: store.recovered,
    };
  }

  return {
    activate,
    state,
    store,
    reconcile,
    enableNewPort,
    recent: (portId) => [...(monitor.get(portId) || [])],
    ghost: (bindingId) => runtime.get(bindingId)?.ghost ?? null,
    takeover: (bindingId) => runtime.get(bindingId)?.take ?? null,
    onChange(fn) {
      changeListeners.add(fn);
      return () => changeListeners.delete(fn);
    },
    onActivity(fn) {
      activityListeners.add(fn);
      return () => activityListeners.delete(fn);
    },
    onTick(fn) {
      tickListeners.add(fn);
      return () => tickListeners.delete(fn);
    },
    /** Learn: see every event first; return true to keep it from the bindings. */
    tap(fn) {
      taps.add(fn);
      return () => taps.delete(fn);
    },
    resetLights(deviceId) {
      feedback.resetLoop(deviceId);
      feedback.snapshot(deviceId);
      changed();
    },
    /** Stop the tick and close every port (tests; the page never needs it). */
    async dispose() {
      if (ticker !== null) clearInterval(ticker);
      ticker = null;
      coalescer.clear();
      for (const portId of [...openInputs.keys()]) await closeInput(portId);
      for (const [deviceId, portId] of [...openOutputs]) {
        openOutputs.delete(deviceId);
        await source?.closeOutput(portId).catch(() => {});
      }
      tabs?.close?.();
      source?.stop?.();
    },
    // For tests.
    _tick: tick,
  };
}

// --- The page's one hub ----------------------------------------------------

let hub = null;

/** The hub, made on first use. Making it starts nothing. */
export function getHub() {
  if (!hub) hub = createHub();
  return hub;
}

/**
 * Called once after boot. Reads the mappings; starts MIDI only when a saved
 * device is switched on, and then without a permission prompt (a browser that
 * has not granted it yet waits for the pane's button).
 */
export async function initControllers() {
  const h = getHub();
  try {
    await h.store.load();
  } catch (err) {
    console.warn("[controllers] mappings could not be loaded:", err);
    return h;
  }
  const anyOn = Object.values(h.store.document.devices || {}).some((d) => d.enabled);
  if (anyOn) await h.activate({ request: false });
  return h;
}
