// MIDI from the desktop app's bridge (desktop/src-tauri/src/midiio/) (#1151, #1152).
//
// Same interface as webMidiSource.js. Used whenever window.__TAURI__ exists:
// Web MIDI is never used in the desktop app, so a device is never opened twice
// on Windows, where WinMM ports are exclusive.
//
// The page cannot listen to Tauri events (it is a remote origin to Tauri), so
// it passes a Channel to midi_io_subscribe and every batch arrives on it:
//   {k:"ports", inputs:[{id,name}], outputs:[...]}
//   {k:"m", p:<port>, d:[t, b0, b1, b2, t, b0, ...]}  b2 is -1 for two bytes
//   {k:"closed", p, dir:"in"|"out", reason:"gone"|"error"}
//   {k:"dropped", n}
// Subscribing starts a new session in Rust and closes every port the previous
// one opened, so a reload never inherits ports. Known noise: Rust dropping the
// previous session's channel posts {end: true} for a callback this page no
// longer has, and Tauri logs a console warning for it. That is harmless.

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

function codeOf(err) {
  const s = String(err?.message ?? err ?? "");
  return s.split(":", 1)[0].trim();
}

export function createTauriMidiSource(tauri = window.__TAURI__) {
  const { on, emit } = emitter();
  let session = null;
  let channel = null;
  let lastPorts = { inputs: [], outputs: [] };
  let platform = "desktop";
  let warned = false;

  function onBatch(batch) {
    if (!batch || typeof batch !== "object") return;
    switch (batch.k) {
      case "ports":
        lastPorts = {
          inputs: (batch.inputs || []).map((p) => ({ id: String(p.id), name: String(p.name || ""), manufacturer: "" })),
          outputs: (batch.outputs || []).map((p) => ({ id: String(p.id), name: String(p.name || ""), manufacturer: "" })),
        };
        emit("ports", lastPorts);
        break;
      case "m": {
        const d = Array.isArray(batch.d) ? batch.d : [];
        for (let i = 0; i + 3 < d.length; i += 4) {
          const bytes = d[i + 3] < 0 ? [d[i + 1], d[i + 2]] : [d[i + 1], d[i + 2], d[i + 3]];
          emit("message", String(batch.p), bytes, d[i]);
        }
        break;
      }
      case "closed":
        emit("closed", String(batch.p), batch.dir === "out" ? "out" : "in", batch.reason || "gone");
        break;
      case "dropped":
        emit("dropped", Number(batch.n) || 0);
        break;
      default:
        break;
    }
  }

  async function invoke(cmd, args) {
    return tauri.core.invoke(cmd, args);
  }

  async function start() {
    if (session !== null) return { ok: true };
    let status;
    try {
      status = await invoke("midi_io_status");
    } catch (err) {
      if (!warned) console.warn("[controllers] the desktop app has no MIDI bridge:", err);
      warned = true;
      return { ok: false, reason: "unavailable" };
    }
    if (!status || typeof status !== "object") return { ok: false, reason: "unavailable" };
    platform = status.backend || platform;
    if (!status.available) {
      return { ok: false, reason: status.error === "linux-disabled" ? "linux-disabled" : "backend", detail: status.error || "" };
    }
    try {
      channel = new tauri.core.Channel();
      channel.onmessage = onBatch;
      session = await invoke("midi_io_subscribe", { channel });
    } catch (err) {
      if (!warned) console.warn("[controllers] the MIDI bridge did not start:", err);
      warned = true;
      session = null;
      return { ok: false, reason: "unavailable" };
    }
    if (typeof session !== "number") {
      session = null;
      return { ok: false, reason: "unavailable" };
    }
    return { ok: true };
  }

  async function call(cmd, portId, extra = {}) {
    if (session === null) throw Object.assign(new Error("not started"), { code: "unavailable" });
    try {
      return await invoke(cmd, { session, portId, ...extra });
    } catch (err) {
      throw Object.assign(new Error(String(err?.message ?? err)), { code: codeOf(err) });
    }
  }

  function send(portId, messages) {
    if (session === null || !messages.length) return;
    const list = messages.filter((m) => m?.length && m[0] >= 0x80 && m[0] < 0xf0).map((m) => Array.from(m));
    if (!list.length) return;
    call("midi_io_send", portId, { messages: list }).catch((err) => {
      if (err.code !== "not-open") console.warn("[controllers] sending to an output failed:", err);
    });
  }

  return {
    kind: "tauri",
    get platform() {
      return platform;
    },
    start,
    on,
    openInput: (id) => call("midi_io_open_input", id),
    closeInput: (id) => call("midi_io_close_input", id),
    openOutput: (id) => call("midi_io_open_output", id),
    closeOutput: (id) => call("midi_io_close_output", id),
    send,
    stop() {
      // Rust closes this session's ports when the next page subscribes; a
      // stopped source just stops listening.
      if (channel) channel.onmessage = () => {};
      session = null;
    },
    ports: () => lastPorts,
  };
}
