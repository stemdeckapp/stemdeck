// MIDI from the browser's Web MIDI (Chrome, Edge) (#1152).
//
// The source interface, shared with tauriMidiSource.js:
//   start({ request }) -> { ok: true } | { ok: false, reason, detail }
//     reason: "insecure" (Web MIDI only exists on https:// or localhost),
//             "unsupported" (no Web MIDI), "prompt" (permission not asked
//             yet, and `request` was false), "blocked" (permission denied)
//   on(type, fn): "ports" ({inputs, outputs}), "message" (portId, bytes, t),
//                 "closed" (portId, dir, reason), "dropped" (n)
//   openInput(id), closeInput(id), openOutput(id), closeOutput(id): promises
//   send(portId, [bytes, ...])
//   platform: "webmidi"
// Sources never interpret messages; they hand whole messages to the hub.
//
// Rules this file keeps:
// - requestMIDIAccess is called only when `request` is true (the "Allow MIDI
//   access" button) or the permission is already granted, so nobody who does
//   not use controllers ever sees a prompt.
// - Handlers are assigned (`onmidimessage =`, `onstatechange =`), never added,
//   so a reconnect or a second open can never leave two handlers on one port,
//   each press toggling twice (risk S3).
// - SysEx is not asked for (`sysex: false`); system and real-time messages are
//   dropped here, before the parser.

function emitter() {
  const handlers = { ports: new Set(), message: new Set(), closed: new Set(), dropped: new Set() };
  return {
    on(type, fn) {
      handlers[type]?.add(fn);
      return () => handlers[type]?.delete(fn);
    },
    emit(type, ...args) {
      for (const fn of handlers[type] || []) {
        try {
          fn(...args);
        } catch (err) {
          console.warn(`[controllers] ${type} handler failed:`, err);
        }
      }
    },
  };
}

async function permissionState(win) {
  try {
    const status = await win.navigator?.permissions?.query?.({ name: "midi", sysex: false });
    return status?.state || "prompt";
  } catch {
    // Some browsers do not know the "midi" permission name.
    return "prompt";
  }
}

export function createWebMidiSource(win = window) {
  const { on, emit } = emitter();
  let access = null;
  const openIn = new Set();
  const openOut = new Set();

  function listPorts() {
    const list = (map) => [...(map?.values?.() || [])]
      .filter((p) => p.state === "connected")
      .map((p) => ({ id: p.id, name: p.name || "", manufacturer: p.manufacturer || "" }));
    return { inputs: list(access?.inputs), outputs: list(access?.outputs) };
  }

  function attach(input) {
    input.onmidimessage = (ev) => {
      const data = ev.data;
      if (!data || !data.length || data[0] >= 0xf0) return;
      emit("message", input.id, data, ev.timeStamp);
    };
  }

  function onState(ev) {
    const port = ev.port;
    if (port && port.state === "disconnected") {
      const dir = port.type === "output" ? "out" : "in";
      const set = dir === "in" ? openIn : openOut;
      if (set.delete(port.id)) emit("closed", port.id, dir, "gone");
    }
    emit("ports", listPorts());
  }

  async function start({ request = false } = {}) {
    if (access) return { ok: true };
    if (!win.isSecureContext) return { ok: false, reason: "insecure" };
    if (typeof win.navigator?.requestMIDIAccess !== "function") return { ok: false, reason: "unsupported" };
    const state = await permissionState(win);
    if (state === "denied") return { ok: false, reason: "blocked" };
    if (state !== "granted" && !request) return { ok: false, reason: "prompt" };
    try {
      access = await win.navigator.requestMIDIAccess({ sysex: false });
    } catch (err) {
      const name = err?.name || "";
      return { ok: false, reason: name === "NotSupportedError" ? "unsupported" : "blocked", detail: String(err?.message || err) };
    }
    access.onstatechange = onState;
    emit("ports", listPorts());
    return { ok: true };
  }

  async function openInput(id) {
    const input = access?.inputs?.get(id);
    if (!input || input.state !== "connected") throw Object.assign(new Error("unknown port"), { code: "unknown-port" });
    attach(input);
    try {
      await input.open?.();
    } catch (err) {
      input.onmidimessage = null;
      throw Object.assign(new Error(String(err?.message || err)), { code: "in-use" });
    }
    openIn.add(id);
  }

  async function closeInput(id) {
    const input = access?.inputs?.get(id);
    openIn.delete(id);
    if (!input) return;
    input.onmidimessage = null;
    try {
      await input.close?.();
    } catch (err) {
      console.warn("[controllers] closing an input failed:", err);
    }
  }

  async function openOutput(id) {
    const out = access?.outputs?.get(id);
    if (!out || out.state !== "connected") throw Object.assign(new Error("unknown port"), { code: "unknown-port" });
    try {
      await out.open?.();
    } catch (err) {
      throw Object.assign(new Error(String(err?.message || err)), { code: "in-use" });
    }
    openOut.add(id);
  }

  async function closeOutput(id) {
    const out = access?.outputs?.get(id);
    openOut.delete(id);
    try {
      await out?.close?.();
    } catch (err) {
      console.warn("[controllers] closing an output failed:", err);
    }
  }

  function send(id, messages) {
    const out = access?.outputs?.get(id);
    if (!out || !openOut.has(id)) return;
    for (const m of messages) {
      if (!m?.length || m[0] < 0x80 || m[0] >= 0xf0) continue;
      try {
        out.send(m);
      } catch (err) {
        console.warn("[controllers] sending to an output failed:", err);
        return;
      }
    }
  }

  function stop() {
    for (const id of [...openIn]) closeInput(id);
    for (const id of [...openOut]) closeOutput(id);
    if (access) access.onstatechange = null;
    access = null;
  }

  return {
    kind: "webmidi",
    platform: "webmidi",
    start,
    on,
    openInput,
    closeInput,
    openOutput,
    closeOutput,
    send,
    stop,
    ports: () => (access ? listPorts() : { inputs: [], outputs: [] }),
  };
}

/** Why Web MIDI cannot run here, without asking for anything. Null when it may. */
export async function webMidiBlockedReason(win = window) {
  if (!win.isSecureContext) return "insecure";
  if (typeof win.navigator?.requestMIDIAccess !== "function") return "unsupported";
  const state = await permissionState(win);
  if (state === "denied") return "blocked";
  if (state !== "granted") return "prompt";
  return null;
}
