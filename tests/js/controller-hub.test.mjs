// The controller pipeline end to end, through a simulated MIDI source
// (static/js/controller/controllerHub.js, #1152): every rule of the plan's
// message-handling section, as the hub applies it to targets.
import { createHub } from "../../static/js/controller/controllerHub.js";
import { registerProvider, resetTargets } from "../../static/js/controller/targets.js";
import { configureAppFocus } from "../../static/js/controller/appFocus.js";
import { emptyDocument } from "../../static/js/controller/mappingSchema.js";
import { bindingOf, deviceOf, fakeClock, fakeServer, fakeSource, fakeTargets, settle } from "./controller-fakes.mjs";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}
const near = (a, b, e = 1e-6) => Math.abs(a - b) <= e;

const PORT = { id: "in-1", name: "nanoKONTROL2", manufacturer: "" };
const OUT = { id: "out-1", name: "nanoKONTROL2" };

/** A hub on a fake source, with one saved device holding `bindings`. */
async function setup(bindings, { device = {}, plug = true, docExtra = null } = {}) {
  resetTargets();
  const t = fakeTargets();
  registerProvider(t.provider);
  const doc = emptyDocument();
  doc.devices.d_aaaaaa = deviceOf("nanoKONTROL2", bindings, device);
  if (docExtra) docExtra(doc);
  const server = fakeServer(doc);
  const clock = fakeClock();
  const source = fakeSource();
  const hub = createHub({ win: {}, store: server.store(), clock, sourceFactory: () => source });
  await hub.activate();
  if (plug) {
    source.plug({ ...PORT }, { ...OUT });
    await settle();
  }
  let at = 0;
  const send = (bytes, dt = 30) => {
    at += dt;
    clock.advance(dt);
    source.msg(PORT.id, bytes, clock.now());
  };
  return { hub, t, server, clock, source, send, at: () => at };
}

configureAppFocus({ doc: null, isKaraokeOpen: () => false, isStreamerOpen: () => false });

// 6.1 Note On velocity 0.
{
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  const { hub, t, send } = await setup([b]);
  send([0x90, 36, 127]);
  send([0x90, 36, 0], 120);
  check("Note On then Note On velocity 0 toggles mute once", t.state.muted === true);
  send([0x90, 36, 127], 300);
  send([0x80, 36, 0], 120);
  check("the next press toggles it back", t.state.muted === false);
  await hub.dispose();
}

// 6.4 14-bit pairs.
{
  const b = bindingOf("studio.lane.vocals.volume", { type: "cc14", channel: 0, number: 7, bits: 14 }, { takeover: "jump" });
  const { hub, t, send, clock } = await setup([b]);
  send([0xb0, 7, 100]);
  send([0xb0, 39, 5], 1);
  clock.advance(20);
  check("an MSB then its LSB land as one 14-bit value", near(t.state.vol, Math.round((((100 << 7) | 5) / 16383) * 1000) / 1000), String(t.state.vol));
  const plain = bindingOf("studio.lane.vocals.volume", { type: "cc", channel: 0, number: 7 }, { takeover: "jump" });
  await hub.dispose();
  const s2 = await setup([plain]);
  s2.send([0xb0, 7, 127]);
  s2.send([0xb0, 39, 0], 30);
  check("a 7-bit binding on CC 7 ignores CC 39", s2.t.state.vol === 1);
  await s2.hub.dispose();
}

// 6.6 Relative encoders.
for (const [encoding, up, down] of [["relative-twos", 1, 127], ["relative-signmag", 1, 65], ["relative-offset64", 65, 63]]) {
  const b = bindingOf("studio.transport.seek", { type: "cc", channel: 0, number: 16, encoding });
  const { hub, t, send } = await setup([b]);
  send([0xb0, 16, up]);
  send([0xb0, 16, up]);
  send([0xb0, 16, down]);
  check(`${encoding}: up, up, down is one step of 0.5 s forward`, near(t.state.seek, 0.5), String(t.state.seek));
  await hub.dispose();
}
{
  const b = bindingOf("studio.transport.seek", { type: "cc", channel: 0, number: 16, encoding: "relative-twos" }, { step: 2 });
  const { hub, t, send } = await setup([b]);
  send([0xb0, 16, 3]);
  check("acceleration is kept and multiplied by the binding's step", near(t.state.seek, 6));
  send([0xb0, 16, 0]);
  check("zero is no movement", near(t.state.seek, 6));
  await hub.dispose();
}

// 6.10 Pickup.
{
  const b = bindingOf("studio.lane.vocals.volume", { type: "cc", channel: 0, number: 7 }, { takeover: "pickup" });
  const { hub, t, send, clock } = await setup([b]);
  t.state.vol = 0.5;
  send([0xb0, 7, 127]);
  check("pickup: a far hardware value is ignored", t.state.vol === 0.5);
  check("and shown as a ghost position", near(hub.ghost(b.id), 1));
  send([0xb0, 7, 110]);
  check("still above the software value: ignored", t.state.vol === 0.5);
  send([0xb0, 7, 40]);
  clock.advance(20);
  check("crossing it engages and applies", near(t.state.vol, Math.round((40 / 127) * 1000) / 1000), String(t.state.vol));
  check("no ghost once engaged", hub.ghost(b.id) === null);
  send([0xb0, 7, 120]);
  clock.advance(20);
  check("engaged: the next value applies at once", near(t.state.vol, Math.round((120 / 127) * 1000) / 1000));
  t.state.vol = 0.1; // the mouse moved it
  hub._tick();
  send([0xb0, 7, 121]);
  clock.advance(20);
  check("a change by another path lets go: the hardware must pick it up again", t.state.vol === 0.1);
  await hub.dispose();
}
{
  const b = bindingOf("studio.lane.vocals.volume", { type: "cc", channel: 0, number: 7 }, { takeover: "jump" });
  const { hub, t, send, clock } = await setup([b]);
  send([0xb0, 7, 127]);
  clock.advance(20);
  check("jump applies the first value at once", t.state.vol === 1);
  await hub.dispose();
}

// 6.11 Bursts.
{
  const b = bindingOf("studio.lane.vocals.volume", { type: "cc", channel: 0, number: 7 }, { takeover: "jump" });
  const { hub, t, source, clock } = await setup([b]);
  for (let i = 0; i < 1000; i += 1) {
    clock.advance(0.1);
    source.msg(PORT.id, [0xb0, 7, i % 128], clock.now());
  }
  source.msg(PORT.id, [0xb0, 7, 77], clock.now());
  const before = t.calls.set;
  clock.advance(20);
  check("1000 values in 100 ms land with the last one", near(t.state.vol, Math.round((77 / 127) * 1000) / 1000), String(t.state.vol));
  check("and are applied about once per 16 ms, not 1000 times", t.calls.set < 20 && t.calls.set >= before, String(t.calls.set));
  await hub.dispose();
}
{
  const b = bindingOf("studio.transport.seek", { type: "cc", channel: 0, number: 16, encoding: "relative-twos" });
  const { hub, t, source, clock } = await setup([b]);
  for (let i = 0; i < 50; i += 1) {
    clock.advance(1);
    source.msg(PORT.id, [0xb0, 16, 1], clock.now());
  }
  clock.advance(20);
  check("coalesced relative steps add up, none lost", near(t.state.seek, 25), String(t.state.seek));
  await hub.dispose();
}

// 6.15 Feedback, echo and the loop breaker.
{
  const fb = { type: "cc", channel: 0, number: 48, on: 127, off: 0 };
  const b = bindingOf("studio.lane.vocals.mute", { type: "cc", channel: 0, number: 48, encoding: "button" }, { button: { mode: "toggle-on-press" }, feedback: fb });
  const { hub, t, source, send, clock } = await setup([b]);
  hub._tick();
  check("lights: the mute light is sent off at first (D4: lit when muted)", source.sent.at(-1)?.bytes.join() === "176,48,0");
  send([0xb0, 48, 127]);
  hub._tick();
  check("muting lights it", t.state.muted && source.sent.at(-1).bytes.join() === "176,48,127");
  const count = source.sent.length;
  hub._tick();
  check("only changes are sent", source.sent.length === count);
  clock.advance(5);
  source.msg(PORT.id, [0xb0, 48, 127], clock.now());
  check("the device echoing the light back is not a press", t.state.muted === true);
  t.state.muted = false; // the mouse
  clock.advance(30);
  hub._tick();
  check("a mouse change is sent too: lights follow state, not events", source.sent.at(-1).bytes.join() === "176,48,0");
  await hub.dispose();
}
{
  const fb = { type: "cc", channel: 0, number: 48, on: 127, off: 0 };
  const b = bindingOf("studio.lane.vocals.mute", { type: "cc", channel: 0, number: 48, encoding: "button" }, { button: { mode: "toggle-every" }, feedback: fb });
  const { hub, source, clock } = await setup([b]);
  // A device that sends every light back twice, 5 ms later: the first copy is
  // an echo, the second toggles again, and the lights would flicker forever.
  for (let i = 0; i < 60; i += 1) {
    hub._tick();
    const last = source.sent.at(-1);
    clock.advance(5);
    if (last) {
      source.msg(PORT.id, last.bytes, clock.now());
      source.msg(PORT.id, last.bytes, clock.now());
    }
    clock.advance(12);
  }
  const st = hub.state().devices[0];
  check("a feedback loop is broken: lights switched off for that device", st.lightsOff === true);
  const n = source.sent.length;
  hub._tick();
  clock.advance(30);
  hub._tick();
  check("and nothing more is sent to it", source.sent.length === n);
  await hub.dispose();
}

// 6.12 Inert and dialog states.
{
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  const { hub, t, send } = await setup([b]);
  const modal = { getClientRects: () => [{}] };
  const fakeDoc = { querySelectorAll: () => [modal], body: { classList: { contains: () => false } }, defaultView: null };
  configureAppFocus({ doc: fakeDoc });
  send([0x90, 36, 127]);
  check("a modal dialog showing: MIDI is ignored (D7)", t.state.muted === false);
  configureAppFocus({ doc: null, isKaraokeOpen: () => true });
  send([0x90, 36, 127], 300);
  check("Karaoke open: MIDI is ignored", t.state.muted === false);
  configureAppFocus({ isKaraokeOpen: () => false, isStreamerOpen: () => true });
  send([0x90, 36, 127], 300);
  check("Performance open: MIDI is ignored", t.state.muted === false);
  configureAppFocus({ isStreamerOpen: () => false });
  t.state.usable = false;
  send([0x90, 36, 127], 300);
  check("a target that cannot be used (inert, hidden, disabled): ignored", t.state.muted === false);
  t.state.usable = true;
  t.state.active = false;
  send([0x90, 36, 127], 300);
  check("its scope not showing: ignored", t.state.muted === false);
  t.state.active = true;
  hub._tick();
  send([0x90, 36, 127], 300);
  check("nothing was queued: one press now is one toggle", t.state.muted === true);
  const lb = { classList: { contains: (c) => c === "ctl-learn" } };
  configureAppFocus({ doc: { querySelectorAll: () => [], body: lb, defaultView: null } });
  send([0x90, 36, 127], 300);
  check("MIDI Learn on: the bindings do not act", t.state.muted === true);
  configureAppFocus({ doc: null });
  await hub.dispose();
}
{
  const b = bindingOf("studio.transport.seek", { type: "cc", channel: 0, number: 16, encoding: "relative-twos" });
  const { hub, t, send } = await setup([b]);
  configureAppFocus({ isCountInRunning: () => true });
  send([0xb0, 16, 1]);
  check("a seek waits for no count-in: ignored while one runs", t.state.seek === 0);
  configureAppFocus({ isCountInRunning: () => false, isRecording: () => true });
  send([0xb0, 16, 1]);
  check("and while a take records", t.state.seek === 0);
  configureAppFocus({ isRecording: () => false });
  await hub.dispose();
}

// 6.9 Momentary, hold, and the release after lost input.
{
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "momentary" } });
  const { hub, t, send, source, clock } = await setup([b]);
  send([0x90, 36, 127]);
  check("momentary: held down mutes", t.state.muted === true);
  clock.advance(600);
  check("a press held 500 ms is a hold", t.state.holds === 1);
  source.emit("dropped", 12);
  check("a dropped notice lets go of a held binding", t.state.muted === false);
  send([0x90, 36, 127], 300);
  configureAppFocus({ isKaraokeOpen: () => true });
  send([0x80, 36, 0], 100);
  check("a release while the Studio cannot act waits", t.state.muted === true);
  configureAppFocus({ isKaraokeOpen: () => false });
  hub._tick();
  check("and is applied when the Studio is back", t.state.muted === false);
  send([0x90, 36, 127], 300);
  source.unplug(PORT.id);
  await settle();
  check("a vanished device's hold is released", t.state.muted === false);
  await hub.dispose();
}

// Reconnect five times.
{
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  const { hub, t, source, send } = await setup([b]);
  const handlers = source.handlerCount();
  for (let i = 0; i < 5; i += 1) {
    source.unplug(PORT.id);
    await settle();
    source.plug({ ...PORT });
    await settle();
  }
  check("five reconnects add no handler", source.handlerCount() === handlers);
  check("the port is open once", source.opened.size === 1 && hub.state().devices[0].connected);
  send([0x90, 36, 127], 300);
  check("one press after five reconnects toggles exactly once", t.state.muted === true);
  await hub.dispose();
}

// Device identity.
{
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  const { hub, t, source, server, send } = await setup([b], { device: { match: { seenIds: { webmidi: ["old-id"] } } } });
  await settle();
  check("replug in another socket (new id, same name): matched by name", hub.state().devices[0].connected);
  check("and the new id is remembered", server.doc.devices.d_aaaaaa.match.seenIds.webmidi.includes("in-1"));
  send([0x90, 36, 127], 300);
  check("and its bindings work", t.state.muted === true);
  await hub.dispose();
}
{
  const b1 = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  const b2 = bindingOf("studio.transport.play", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "trigger" } });
  const { hub, t, source, server, clock } = await setup([b1], {
    plug: false,
    device: { match: { ordinal: 1, seenIds: { webmidi: ["s1"] } } },
    docExtra: (d) => { d.devices.d_bbbbbb = deviceOf("nanoKONTROL2", [b2], { match: { ordinal: 2, seenIds: { webmidi: ["s2"] } } }); },
  });
  source.plug({ id: "x1", name: "nanoKONTROL2" });
  source.plug({ id: "x2", name: "nanoKONTROL2" });
  await settle();
  const st = hub.state();
  check("two identical units in new sockets: neither is matched", st.devices.every((d) => !d.connected));
  check("both need identifying", st.devices.every((d) => d.needsIdentify) && st.ambiguous.length === 1);
  clock.advance(300);
  source.msg("x2", [0x90, 36, 127], clock.now());
  await settle();
  check("a press while identifying does not act on any binding", t.state.muted === false && t.state.playing === 0);
  check("the pressed unit becomes #1", server.doc.devices.d_aaaaaa.match.seenIds.webmidi[0] === "x2");
  clock.advance(300);
  source.msg("x1", [0x90, 36, 127], clock.now());
  await settle();
  check("the other becomes #2", server.doc.devices.d_bbbbbb.match.seenIds.webmidi[0] === "x1");
  const after = hub.state().devices;
  check("both are matched now", after.every((d) => d.connected));
  clock.advance(300);
  source.msg("x2", [0x90, 36, 127], clock.now());
  clock.advance(300);
  source.msg("x1", [0x90, 36, 127], clock.now());
  check("each unit drives its own mapping", t.state.muted === true && t.state.playing === 1);
  source.unplug("x2");
  await settle();
  check("unplugging #1 does not turn #2 into #1", hub.state().devices.find((d) => d.deviceId === "d_bbbbbb").connected
    && !hub.state().devices.find((d) => d.deviceId === "d_aaaaaa").connected);
  await hub.dispose();
}

// A device that is off, and a new one.
{
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  const { hub, t, source, send, server } = await setup([b], { device: { enabled: false } });
  check("a device that is off is not opened", source.opened.size === 0);
  send([0x90, 36, 127]);
  check("and does nothing", t.state.muted === false);
  source.plug({ id: "new-1", name: "2- Launch Control" });
  await settle();
  const st = hub.state();
  check("a port with no saved device is listed as new, not opened", st.newPorts.some((p) => p.portId === "new-1" && p.name === "Launch Control") && !source.opened.has("new-1"));
  const id = await hub.enableNewPort("new-1");
  await settle();
  check("switching it on saves a device and opens it", Boolean(server.doc.devices[id]?.enabled) && source.opened.has("new-1"));
  await hub.dispose();
}

// In use, and unavailable sources.
{
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  resetTargets();
  registerProvider(fakeTargets().provider);
  const doc = emptyDocument();
  doc.devices.d_aaaaaa = deviceOf("nanoKONTROL2", [b]);
  const server = fakeServer(doc);
  const source = fakeSource();
  source.failOpen = "in-use";
  const hub = createHub({ win: {}, store: server.store(), clock: fakeClock(), sourceFactory: () => source });
  await hub.activate();
  source.plug({ ...PORT });
  await settle();
  check("a port another program holds is reported in use", hub.state().devices[0].error === "in-use");
  await hub.dispose();
  const s2 = fakeSource();
  s2.startResult = { ok: false, reason: "insecure" };
  const h2 = createHub({ win: {}, store: fakeServer().store(), clock: fakeClock(), sourceFactory: () => s2 });
  const st = await h2.activate();
  check("a source that cannot start gives its reason", st.phase === "unavailable" && st.reason === "insecure");
  await h2.dispose();
}

// Two tabs (web).
{
  const channels = [];
  class FakeBC {
    constructor() { this.onmessage = null; channels.push(this); }
    postMessage(data) { for (const c of channels) if (c !== this && c.onmessage) c.onmessage({ data }); }
    close() {}
  }
  const mkWin = (focused) => {
    const listeners = {};
    return {
      BroadcastChannel: FakeBC,
      document: { hasFocus: () => focused },
      addEventListener: (t, fn) => { listeners[t] = fn; },
      focus: () => listeners.focus?.(),
    };
  };
  const b = bindingOf("studio.lane.vocals.mute", { type: "note", channel: 0, number: 36, encoding: "button" }, { button: { mode: "toggle-on-press" } });
  resetTargets();
  const t = fakeTargets();
  registerProvider(t.provider);
  const doc = emptyDocument();
  doc.devices.d_aaaaaa = deviceOf("nanoKONTROL2", [b]);
  const server = fakeServer(doc);
  const clock = fakeClock();
  const srcA = fakeSource({ kind: "webmidi" });
  const srcB = fakeSource({ kind: "webmidi" });
  const winA = mkWin(true);
  const winB = mkWin(false);
  const hubA = createHub({ win: winA, store: server.store(), clock, sourceFactory: () => srcA });
  const hubB = createHub({ win: winB, store: server.store(), clock, sourceFactory: () => srcB });
  await hubA.activate();
  await hubB.activate();
  srcA.plug({ ...PORT });
  srcB.plug({ ...PORT });
  await settle();
  clock.advance(100);
  srcA.msg(PORT.id, [0x90, 36, 127], clock.now());
  srcB.msg(PORT.id, [0x90, 36, 127], clock.now());
  check("two tabs: only the focused one acts", t.state.muted === true);
  check("the other says so", hubA.state().owner === true && hubB.state().owner === false);
  winB.focus();
  clock.advance(300);
  srcA.msg(PORT.id, [0x90, 36, 127], clock.now());
  srcB.msg(PORT.id, [0x90, 36, 127], clock.now());
  check("focusing the other tab moves ownership: still one toggle per press", t.state.muted === false && hubB.state().owner && !hubA.state().owner);
  await hubA.dispose();
  await hubB.dispose();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
