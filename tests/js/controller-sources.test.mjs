// The two MIDI sources and the mapping store
// (static/js/controller/sources/*.js, mappingStore.js, #1152).
import { createWebMidiSource, webMidiBlockedReason } from "../../static/js/controller/sources/webMidiSource.js";
import { createTauriMidiSource } from "../../static/js/controller/sources/tauriMidiSource.js";
import { MAX_TRIES, createMappingStore } from "../../static/js/controller/mappingStore.js";
import { emptyDocument } from "../../static/js/controller/mappingSchema.js";
import { fakeServer } from "./controller-fakes.mjs";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}

// --- A fake Web MIDI, as Chrome shapes it --------------------------------
function fakeWebMidi({ secure = true, permission = "granted", supported = true } = {}) {
  const requests = [];
  let access = null;
  function port(id, type, name) {
    const listeners = [];
    return {
      id, type, name, manufacturer: "KORG INC.", state: "connected", connection: "closed",
      onmidimessage: null,
      sent: [],
      addEventListener: (t, fn) => listeners.push(fn),
      async open() { this.connection = "open"; },
      async close() { this.connection = "closed"; },
      send(bytes) { this.sent.push(Array.from(bytes)); },
      // What the device does: deliver one message to every handler there is.
      fire(bytes) {
        const ev = { data: Uint8Array.from(bytes), timeStamp: 1 };
        if (this.onmidimessage) this.onmidimessage(ev);
        for (const fn of listeners) fn(ev);
      },
    };
  }
  const input = port("in-1", "input", "nanoKONTROL2");
  const output = port("out-1", "output", "nanoKONTROL2");
  const win = {
    isSecureContext: secure,
    navigator: {
      permissions: { query: async () => ({ state: permission }) },
      ...(supported ? {
        requestMIDIAccess: async (opts) => {
          requests.push(opts);
          if (permission === "denied") throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
          access = { inputs: new Map([[input.id, input]]), outputs: new Map([[output.id, output]]), onstatechange: null };
          return access;
        },
      } : {}),
    },
  };
  return { win, input, output, requests, access: () => access };
}

{
  const f = fakeWebMidi({ secure: false });
  const r = await createWebMidiSource(f.win).start({ request: true });
  check("plain http on a LAN address: insecure, and nothing is asked", r.reason === "insecure" && f.requests.length === 0);
}
{
  const f = fakeWebMidi({ supported: false });
  check("no Web MIDI: unsupported", (await createWebMidiSource(f.win).start({ request: true })).reason === "unsupported");
}
{
  const f = fakeWebMidi({ permission: "prompt" });
  const s = createWebMidiSource(f.win);
  const r = await s.start();
  check("permission not asked yet: no prompt unless the button asks", r.reason === "prompt" && f.requests.length === 0);
  check("the reason is readable without asking", (await webMidiBlockedReason(f.win)) === "prompt");
  const r2 = await s.start({ request: true });
  check("the Allow button asks, without SysEx", r2.ok && f.requests.length === 1 && f.requests[0].sysex === false);
}
{
  const f = fakeWebMidi({ permission: "denied" });
  check("permission denied: blocked", (await createWebMidiSource(f.win).start({ request: true })).reason === "blocked");
}
{
  const f = fakeWebMidi();
  const s = createWebMidiSource(f.win);
  const got = [];
  let ports = null;
  s.on("message", (id, bytes) => got.push([id, Array.from(bytes)]));
  s.on("ports", (p) => { ports = p; });
  check("granted already: starts without a prompt", (await s.start()).ok);
  check("ports are listed with their names", ports.inputs[0].name === "nanoKONTROL2" && ports.outputs[0].id === "out-1");
  for (let i = 0; i < 5; i += 1) await s.openInput("in-1");
  f.input.fire([0x90, 36, 127]);
  check("opening five times leaves one handler: one press is one message", got.length === 1, String(got.length));
  f.input.fire([0xf8]);
  f.input.fire([0xf0, 1, 0xf7]);
  check("clock and SysEx are dropped before the parser", got.length === 1);
  // Unplug and plug back five times.
  for (let i = 0; i < 5; i += 1) {
    f.input.state = "disconnected";
    f.access().onstatechange({ port: f.input });
    f.input.state = "connected";
    f.access().onstatechange({ port: f.input });
    await s.openInput("in-1");
  }
  f.input.fire([0x90, 36, 0]);
  check("after five reconnects one message is still one message", got.length === 2);
  await s.closeInput("in-1");
  f.input.fire([0x90, 36, 127]);
  check("a closed input delivers nothing", got.length === 2 && f.input.onmidimessage === null);
  await s.openOutput("out-1");
  s.send("out-1", [[0xb0, 48, 127], [0xf0, 1, 0xf7], [0xff]]);
  check("output: lights go out, SysEx and system messages never", f.output.sent.length === 1 && f.output.sent[0].join() === "176,48,127");
}
{
  const f = fakeWebMidi();
  const s = createWebMidiSource(f.win);
  const closed = [];
  s.on("closed", (id, dir) => closed.push(`${id}:${dir}`));
  await s.start();
  await s.openInput("in-1");
  f.input.state = "disconnected";
  f.access().onstatechange({ port: f.input });
  check("an open input that disconnects is reported closed", closed.join() === "in-1:in");
  let threw = null;
  try { await s.openInput("in-1"); } catch (err) { threw = err.code; }
  check("a disconnected port cannot be opened", threw === "unknown-port");
}

// --- The desktop bridge -----------------------------------------------------
function fakeTauri({ status = { available: true, backend: "winmm", error: null }, failSubscribe = false } = {}) {
  const calls = [];
  let channel = null;
  class Channel { constructor() { this.onmessage = null; channel = this; } }
  return {
    calls,
    push: (batch) => channel?.onmessage?.(batch),
    tauri: {
      core: {
        Channel,
        invoke: async (cmd, args) => {
          calls.push({ cmd, args });
          if (cmd === "midi_io_status") return status;
          if (cmd === "midi_io_subscribe") {
            if (failSubscribe) throw new Error("command midi_io_subscribe not found");
            return 7;
          }
          if (cmd === "midi_io_open_input" && args.portId === "busy") throw "in-use";
          return null;
        },
      },
    },
  };
}
{
  const f = fakeTauri();
  const s = createTauriMidiSource(f.tauri);
  const got = [];
  const ports = [];
  const closed = [];
  const dropped = [];
  s.on("message", (id, bytes, t) => got.push([id, bytes.join(), t]));
  s.on("ports", (p) => ports.push(p));
  s.on("closed", (id, dir, reason) => closed.push(`${id}:${dir}:${reason}`));
  s.on("dropped", (n) => dropped.push(n));
  const r = await s.start();
  check("desktop: starts through the bridge", r.ok && s.platform === "winmm");
  check("subscribe passes a channel", f.calls.find((c) => c.cmd === "midi_io_subscribe")?.args.channel instanceof f.tauri.core.Channel);
  f.push({ k: "ports", inputs: [{ id: "a", name: "nano" }], outputs: [] });
  f.push({ k: "m", p: "a", d: [1.5, 0x90, 36, 127, 2.5, 0xc0, 5, -1] });
  f.push({ k: "closed", p: "a", dir: "in", reason: "gone" });
  f.push({ k: "dropped", n: 12 });
  f.push({ end: true });
  check("ports arrive", ports[0].inputs[0].id === "a");
  check("a batch becomes messages, two-byte ones unpadded", got.length === 2 && got[0][1] === "144,36,127" && got[1][1] === "192,5" && got[0][2] === 1.5);
  check("closed and dropped notices arrive", closed.join() === "a:in:gone" && dropped.join() === "12");
  await s.openInput("a");
  check("calls carry the session", f.calls.at(-1).args.session === 7 && f.calls.at(-1).args.portId === "a");
  let code = null;
  try { await s.openInput("busy"); } catch (err) { code = err.code; }
  check("a port another program holds reads as in use", code === "in-use");
  s.send("a", [[0xb0, 48, 127], [0xf0, 0x7e, 0xf7]]);
  await new Promise((r2) => setTimeout(r2, 0));
  const sendCall = f.calls.find((c) => c.cmd === "midi_io_send");
  check("output: only channel messages go to the bridge", sendCall.args.messages.length === 1 && sendCall.args.messages[0].join() === "176,48,127");
}
{
  const f = fakeTauri({ status: { available: false, backend: "alsa", error: "linux-disabled" } });
  const r = await createTauriMidiSource(f.tauri).start();
  check("Linux while MIDI is off there: its own reason, no subscribe", r.reason === "linux-disabled" && !f.calls.some((c) => c.cmd === "midi_io_subscribe"));
}
{
  const warn = console.warn;
  let warnings = 0;
  console.warn = () => { warnings += 1; };
  const f = fakeTauri({ failSubscribe: true });
  const r = await createTauriMidiSource(f.tauri).start();
  const older = { core: { invoke: async () => null, Channel: class {} } };
  const r2 = await createTauriMidiSource(older).start();
  console.warn = warn;
  check("an older shell without the bridge: unavailable, one warning", r.reason === "unavailable" && warnings === 1);
  check("a stub that answers null: unavailable", r2.reason === "unavailable");
}

// --- The mapping store ------------------------------------------------------
{
  const server = fakeServer();
  const store = createMappingStore({ fetchFn: server.fetchFn });
  await store.load();
  const other = createMappingStore({ fetchFn: server.fetchFn });
  await other.load();
  await other.edit({ op: "addDevice", id: "d_aaaaaa", value: { name: "A", match: { name: "A" }, enabled: true, bindings: [] } });
  await store.edit({ op: "addDevice", id: "d_bbbbbb", value: { name: "B", match: { name: "B" }, enabled: false, bindings: [] } });
  check("a 409 reloads, applies the same edit again and saves: neither edit is lost",
    Boolean(server.doc.devices.d_aaaaaa) && Boolean(server.doc.devices.d_bbbbbb) && server.doc.revision === 2);
  check("the stale try was sent with the old revision", server.puts.some((p) => p.baseRevision === 0) && server.puts.filter((p) => p.baseRevision === 0).length === 2);
}
{
  let n = 0;
  const always409 = async (url, opts = {}) => {
    if (!opts.method) return { ok: true, status: 200, json: async () => ({ document: emptyDocument(), recovered: false }) };
    n += 1;
    return { ok: false, status: 409, json: async () => ({ document: { ...emptyDocument(), revision: n } }) };
  };
  const store = createMappingStore({ fetchFn: always409 });
  let code = null;
  try { await store.edit({ op: "removeAllBindings" }); } catch (err) { code = err.code; }
  check(`gives up after ${MAX_TRIES} tries with a conflict`, code === "conflict" && n === MAX_TRIES);
}
{
  const server = fakeServer({ ...emptyDocument(), version: 2 });
  const store = createMappingStore({ fetchFn: server.fetchFn });
  await store.load();
  let code = null;
  try { await store.edit({ op: "removeAllBindings" }); } catch (err) { code = err.code; }
  check("a document from a newer StemDeck is read-only here", store.readOnly && code === "readOnly" && server.puts.length === 0);
}
{
  const server = fakeServer();
  const store = createMappingStore({ fetchFn: server.fetchFn });
  await store.edit({ op: "removeAllBindings" }, { backup: true });
  check("the backup flag reaches the server", server.puts[0].backup === true);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
