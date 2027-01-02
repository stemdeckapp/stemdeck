// The browser's monitor and the desktop app's audio engine, one heard at a
// time (static/js/capture/nativeMonitor.js, nativeMonitorModel.js, #1451).
//
// The engine here is a fake that keeps the contract written at the top of
// desktop/src-tauri/src/audioengine/mod.rs: sessions, runs, and a "stopped"
// that can arrive before the answer of the start it ends. Its own behaviour is
// covered by the cargo tests. That sound really moves from one monitor to the
// other needs a computer with an audio interface.
//
// Run:  node tests/js/native-monitor.test.mjs

import { readFileSync } from "node:fs";
import {
  NATIVE_MONITOR_VISIBLE, bufferDelayMs, buffersOf, chooseMonitor, compareDevices, inputsDiffer, isBuiltInPair,
  countDropouts, largerBuffer, measureProblem, measuredFor, measuredView, monitorStatusLines, monitorStatusView, nativeRequest, normalizeMeasured, normalizeNativeMonitor,
  outputChoices, runDelay, setupProblem, shownDeviceName, whyKey, withDevice, withMeasured,
} from "../../static/js/capture/nativeMonitorModel.js";
import { createAudioEngine, createMonitorSwitch, createNativeMonitor, monitorIdle, pageAudioEngine, reportMonitor } from "../../static/js/capture/nativeMonitor.js";
import { monitorDelayView } from "../../static/js/capture/latencyMath.js";
import { getMonitorMeasured, setMonitorMeasured } from "../../static/js/capture/captureSettings.js";
import { calibrationKey, loadCalibration, saveCalibration } from "../../static/js/capture/latencyCalibration.js";
import { TRANSLATIONS } from "../../static/js/i18n.js";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); } else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};
const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
// The failures below are provoked, and each is logged.
console.warn = () => {};

const CONFIG = normalizeNativeMonitor({
  mode: "native", inputDevice: "focusrite", outputDevice: "focusrite", inChannel: 1, frames: 128,
});
const FACTS = { enabled: true, wanted: true, inputOpen: true, config: CONFIG, effectsOn: false, channels: [1], held: false };

// ── What is stored ──
check("it is offered", NATIVE_MONITOR_VISIBLE === true);
globalThis.window = {};
eq("but not in a page outside the desktop app", pageAudioEngine(), null);
eq("the defaults: the browser's monitor, no device, 128 frames", normalizeNativeMonitor(null),
  { mode: "browser", inputDevice: "", outputDevice: "", inChannel: null, outLeft: 0, outRight: 1, frames: 128 });
eq("unusable stored values fall back to the defaults",
  normalizeNativeMonitor({ mode: "turbo", inputDevice: 4, inChannel: -1, outLeft: 1.5, outRight: "2", frames: 32 }), normalizeNativeMonitor(null));
eq("no request until a device and an input are chosen",
  [nativeRequest(normalizeNativeMonitor({ mode: "native" })), nativeRequest({ ...CONFIG, inChannel: null })], [null, null]);
eq("a request has the fields the engine accepts, and no other", Object.keys(nativeRequest(CONFIG)),
  ["inputDevice", "outputDevice", "inChannel", "outLeft", "outRight", "frames"]);

// ── Which monitor plays ──
const pick = (facts) => { const c = chooseMonitor({ ...FACTS, ...facts }); return `${c.use}:${c.why}`; };
for (const [name, facts, want] of [
  ["everything set: the engine", {}, "native:null"],
  ["Hear myself off: neither", { wanted: false }, "off:null"],
  ["no input open: neither", { inputOpen: false }, "off:null"],
  ["the interface unplugged, which closes the input too: the reason stays", { inputOpen: false, blocked: "device-lost" }, "off:device-lost"],
  ["with the browser's monitor chosen there is none", { inputOpen: false, blocked: "device-lost", config: normalizeNativeMonitor(null) }, "off:null"],
  ["and none with Hear myself off", { wanted: false, blocked: "device-lost" }, "off:null"],
  ["a page without the engine: the browser's, with nothing to explain", { enabled: false }, "browser:null"],
  ["the browser's monitor chosen: the same", { config: normalizeNativeMonitor(null) }, "browser:null"],
  ["a pedal active: the browser's, because of the effects", { effectsOn: true }, "browser:effects"],
  ["two inputs armed: the browser's, which plays both", { channels: [0, 1] }, "browser:one-input"],
  ["two tracks on one input: the engine", { channels: [1, 1] }, "native:null"],
  ["no device chosen: the browser's", { config: { ...CONFIG, inputDevice: "" } }, "browser:not-set-up"],
  ["the latency test: the browser's, as without the engine", { held: true }, "browser:null"],
  ["the engine's delay is measured: neither, or the clicks would play again", { silent: true }, "off:null"],
  ["measured with the browser's monitor chosen: neither too", { silent: true, config: normalizeNativeMonitor(null) }, "off:null"],
  ["after a failure: the browser's", { blocked: "device-lost" }, "browser:device-lost"],
  ["after feedback: neither", { blocked: "feedback" }, "off:feedback"],
  ["after feedback, with a pedal active: still neither", { blocked: "feedback", effectsOn: true }, "off:feedback"],
]) eq(name, pick(facts), want);

// ── Choosing the devices ──
{
  const dev = (id, name, over = {}) => ({ id, name, inputs: 2, outputs: 2, sampleRate: 48000, minFrames: null, maxFrames: null, ...over });
  const focusrite = dev("f", "Focusrite USB ASIO", { minFrames: 16, maxFrames: 1024 });
  const realtek = dev("r", "Realtek ASIO", { minFrames: 1024, maxFrames: 1024 });
  const yamaha = dev("y", "Yamaha Steinberg USB ASIO", { minFrames: 256, maxFrames: 256 });
  const windows = { sameDevice: true, devices: [focusrite, realtek, yamaha] };
  const none = normalizeNativeMonitor({ mode: "native" });
  const problem = (config, list) => setupProblem(config, list)?.key.split(".").at(-1) ?? null;

  eq("the buffers a device takes", [focusrite, realtek, yamaha, dev("x", "X")].map((d) => buffersOf(d)),
    [[64, 128, 256, 512], [], [256], [64, 128, 256, 512]]);
  eq("the outputs offered: pairs, and a last one without a partner", [0, 1, 2, 5].map(outputChoices),
    [[], [[0, 0]], [[0, 1]], [[0, 1], [2, 3], [4, 4]]]);

  const picked = withDevice(none, "input", focusrite, windows);
  eq("one Windows driver is both sides, and its input is not guessed",
    [picked.inputDevice, picked.outputDevice, picked.inChannel], ["f", "f", null]);
  eq("until an input is chosen it says so", problem(picked, windows), "choose");
  eq("then nothing is wrong", problem({ ...picked, inChannel: 1 }, windows), null);
  eq("nothing chosen: the same words", problem(none, windows), "choose");
  eq("a buffer the device takes is set with it", withDevice(none, "input", yamaha, windows).frames, 256);
  eq("a buffer the device stopped taking is named", problem({ ...picked, inChannel: 0, inputDevice: "y", outputDevice: "y" }, windows), "otherBuffer");
  eq("no device again: nothing is kept of it", withDevice(picked, "input", null, windows), none);
  eq("a device that is gone", problem({ ...picked, inputDevice: "gone", outputDevice: "gone" }, windows), "gone");
  eq("an input the device does not have", problem({ ...picked, inChannel: 2 }, windows), "choose");
  eq("1024 frames only: the device, its size and the sizes that work are named",
    setupProblem(withDevice(none, "input", realtek, windows), windows),
    { key: "settings.rec.native.bufferRange", vars: { device: "Realtek", frames: "1024", sizes: "64, 128, 256, 512" } });
  eq("a range out of reach is written as one", setupProblem(
    { ...none, inputDevice: "b", outputDevice: "b", inChannel: 0 },
    { sameDevice: true, devices: [dev("b", "Big", { minFrames: 1024, maxFrames: 4096 })] },
  ).vars.frames, "1024-4096");

  const mic = dev("BuiltInMicrophoneDevice", "Micrófono del MacBook Pro", { inputs: 1, outputs: 0 });
  const speakers = dev("BuiltInSpeakerDevice", "Altavoces del MacBook Pro", { inputs: 0 });
  const phones = dev("BuiltInHeadphoneOutputDevice", "External Headphones", { inputs: 0 });
  const scarlett = dev("usb", "Scarlett Solo USB");
  const mac = { sameDevice: false, devices: [mic, speakers, phones, scarlett] };
  const micOn = withDevice(none, "input", mic, mac);
  eq("Core Audio: each side is its own, and a single input needs no choice",
    [micOn.inputDevice, micOn.outputDevice, micOn.inChannel], ["BuiltInMicrophoneDevice", "", 0]);
  eq("the built-in microphone into the built-in speakers is refused, in any language", problem(withDevice(micOn, "output", speakers, mac), mac), "builtIn");
  eq("into headphones it is not", problem(withDevice(micOn, "output", phones, mac), mac), null);
  for (const [a, b, want] of [
    ["MacBook Pro Microphone", "MacBook Pro Speakers", true],
    ["Built-in Microphone", "Built-in Output", true],
    ["Studio Display Microphone", "MacBook Air Speakers", true],
    ["Built-in Microphone", "Built-in Headphones", false],
    ["Built-in Microphone", "Scarlett Solo USB", false],
    ["Scarlett Solo USB", "MacBook Pro Speakers", false],
    ["Focusrite USB ASIO", "Focusrite USB ASIO", false],
  ]) eq(`${a} into ${b}: ${want ? "refused" : "allowed"}`, isBuiltInPair(dev("1", a), dev("2", b)), want);
  eq("without both devices there is no pair", isBuiltInPair(mic, undefined), false);
}

// ── What is said ──
{
  const codes = [
    // ERR_* in audioengine/mod.rs, then the reasons of "stopped".
    "unavailable", "closed", "stale-session", "already-running", "unknown-device", "same-device-only", "bad-channel",
    "bad-buffer", "bad-gain", "device-busy", "driver-timeout", "backend",
    "sleep", "device-lost", "no-audio", "feedback", "internal",
    "effects", "one-input", "not-set-up", "built-in",
  ];
  // pt-PT holds only what differs from pt.
  const tables = Object.entries(TRANSLATIONS).filter(([lang]) => lang !== "pt-PT").map(([, table]) => table);
  const silent = codes.filter((c) => tables.some((table) => !(whyKey(c) in table)));
  eq("every code has a sentence in every language", silent, []);
  eq("nothing is said while the window closes", whyKey("closing"), null);
  const shown = Object.values(TRANSLATIONS).flatMap((table) => Object.entries(table))
    .filter(([, v]) => /ASIO/.test(v));
  eq("no sentence of the app names the driver type", shown, []);
  const wanted = ["mode", "device", "output", "input", "channels", "buffer", "refresh", "measure"];
  const settings = readFileSync(new URL("../../static/js/capture/nativeMonitorSettings.js", import.meta.url), "utf8");
  const guide = readFileSync(new URL("../../static/js/helpMode.js", import.meta.url), "utf8");
  eq("every control of the settings is in the Guide", wanted.filter((name) => !guide.includes(`["settings.rec.native.${name}.title", "help.set.recMonitor`)), []);
  eq("and the list above is every control", [...settings.matchAll(/withRow\("(\w+)"/g)].map((m) => m[1]).sort(), [...wanted].sort());
  const own = Object.keys(TRANSLATIONS.en).filter((key) => /^settings\.rec\.native\.|^help\.(set\.)?recMonitor|^rec\.native\.|^rec\.monitorDelay\.native/.test(key));
  const gaps = tables.flatMap((table) => own.filter((key) => !table[key]
    || (table !== TRANSLATIONS.en && table[key].length > 30 && table[key] === TRANSLATIONS.en[key])));
  eq("every sentence of it is translated", gaps, []);
  const holes = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  eq("with the same placeholders", Object.values(TRANSLATIONS).flatMap((table) => own
    .filter((key) => table[key] && holes(table[key]) !== holes(TRANSLATIONS.en[key]))), []);
  const running = { phase: "running", device: "Focusrite USB", frames: 128, sampleRate: 44100, experimental: false };
  eq("the engine's line", monitorStatusView({ use: "native" }, running), { key: "rec.native.on", vars: { device: "Focusrite USB", frames: 128, rate: 44.1 } });
  eq("Core Audio's line says Experimental", monitorStatusView({ use: "native" }, { ...running, experimental: true }).key, "rec.native.onExperimental");
  eq("the browser's monitor by choice: no line", monitorStatusView({ use: "browser", why: null }, { phase: "idle" }), null);

  const keys = (facts, state = { phase: "idle" }) => monitorStatusLines(chooseMonitor({ ...FACTS, ...facts }), state).map((l) => l.key);
  eq("a failure says why, and that the browser's monitor is heard", keys({ blocked: "sleep" }), ["rec.native.sleep", "rec.native.browserHeard"]);
  eq("but not when the input is gone too", keys({ blocked: "device-lost", inputOpen: false }), ["rec.native.lost"]);
  eq("nor while it opens again", keys({ blocked: "device-lost", inputLive: false }), ["rec.native.lost"]);
  eq("after feedback nothing is heard, and nothing says so", keys({ blocked: "feedback" }), ["rec.native.feedback"]);
  eq("effects name the browser's monitor themselves", keys({ effectsOn: true }), ["rec.native.effects"]);
  eq("the browser's monitor by choice: nothing", keys({ config: normalizeNativeMonitor(null) }), []);
  eq("crackling: the next buffer size", monitorStatusLines(chooseMonitor(FACTS), { ...running, crackles: true, largerBuffer: 256 }).at(-1),
    { key: "rec.native.crackling", vars: { frames: 256 } });
  eq("at the largest one: other words", keys({}, { ...running, crackles: true, largerBuffer: null }), ["rec.native.on", "rec.native.cracklingLargest"]);
  // Every reason the player can do something about names the next step.
  const acts = /turn Hear myself|in Settings|Restart StemDeck|headphones/;
  eq("every failure names a next step", codes.filter((c) => !["unavailable", "effects", "one-input"].includes(c) && !acts.test(TRANSLATIONS.en[whyKey(c)])), []);
  const heard = tables.flatMap((table) => codes.filter((c) => !["effects", "one-input"].includes(c) && table[whyKey(c)].includes(table["rec.native.browserHeard"])));
  eq("no failure claims by itself that the browser's monitor is heard", heard, []);
}

// ── Crackling ──
{
  // The dropouts of each second, added up as the engine counts them.
  const run = (...seconds) => {
    let underruns = 0;
    return seconds.reduce((watch, n) => countDropouts(watch, { underruns: underruns += n }), null).crackles;
  };
  eq("one bad second, or two, is no crackling", [run(40), run(3, 0, 3)], [false, false]);
  eq("three are", run(1, 0, 1, 0, 0, 1), true);
  eq("spread over more than ten seconds they are not", run(1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1), false);
  eq("it stays said when it gets better", run(1, 1, 1, ...Array(20).fill(0)), true);
  eq("dropouts the driver reports count too", [1, 2, 3].reduce((w, glitches) => countDropouts(w, { glitches }), null).crackles, true);
  eq("the next size up that every device takes",
    [largerBuffer(128, { minFrames: 16, maxFrames: 512 }, { minFrames: 512, maxFrames: 1024 }), largerBuffer(256, { maxFrames: 256 }), largerBuffer(512)], [512, null, null]);
}
eq("a driver's name without the driver type",
  ["Focusrite USB ASIO", "MacBook Pro Speakers", "ASIO4ALL v2", "Generic Low Latency ASIO Driver", "CASIO USB-MIDI"].map(shownDeviceName),
  ["Focusrite USB", "MacBook Pro Speakers", "4ALL v2", "Generic Low Latency Driver", "CASIO USB-MIDI"]);

// ── The delay ──
eq("128 frames each way at 44.1 kHz make 5.8 ms", bufferDelayMs({ inputFrames: 128, outputFrames: 128, sampleRate: 44100 }), 5.8);
eq("what waits between the two sides counts", bufferDelayMs({ inputFrames: 128, outputFrames: 128, queuedFrames: 64, sampleRate: 48000 }), 6.7);
{
  const measured = { roundTripSeconds: 0.02, latencySource: "measured" };
  const guessed = { roundTripSeconds: 0.26, latencySource: "estimated" };
  eq("the delay line shows the engine's delay", monitorDelayView(measured, null, 5.8), { key: "rec.monitorDelay.native", ms: 5.8, source: "native" });
  eq("and still says when takes are placed by an estimate", monitorDelayView(measured, guessed, 5.8).key, "rec.monitorDelay.nativeEstimated");
  eq("without the engine it is as before", monitorDelayView(measured), { key: "rec.monitorDelay.measured", ms: 20, source: "measured" });
}

// ── The measured delay ──
const ANSWER = { sampleRate: 44100, inputFrames: 128, outputFrames: 128, clicks: 10, heard: 10, medianMs: 17.04, minMs: 16.9, maxMs: 17.26, inputPeak: 0.4, glitches: 0 };
{
  const problem = (over) => measureProblem({ ...ANSWER, ...over })?.key.split(".").at(-1) ?? null;
  eq("ten clicks close together are a figure", problem({}), null);
  eq("and so are eight", problem({ heard: 8 }), null);
  eq("fewer are not, and the count is said", measureProblem({ ...ANSWER, heard: 7 }),
    { key: "settings.rec.native.measure.some", vars: { found: 7, total: 10 } });
  eq("none: the cable", problem({ heard: 0, medianMs: null, minMs: null, maxMs: null }), "nothing");
  eq("times that disagree are no figure", measureProblem({ ...ANSWER, minMs: 4.04, maxMs: 300 }),
    { key: "settings.rec.native.measure.uneven", vars: { min: 4, max: 300 } });

  const store = withMeasured({}, CONFIG, ANSWER);
  eq("a request finds the figure of its setup", measuredFor(store, nativeRequest(CONFIG))?.medianMs, 17.04);
  eq("another input of the device has the same delay", measuredFor(store, { ...CONFIG, inChannel: 0 })?.medianMs, 17.04);
  eq("another buffer or device has not been measured",
    [measuredFor(store, { ...CONFIG, frames: 64 }), measuredFor(store, { ...CONFIG, outputDevice: "x" })], [null, null]);
  eq("a second buffer is kept next to the first, and a second measure replaces",
    Object.values(withMeasured(withMeasured(store, { ...CONFIG, frames: 64 }, { ...ANSWER, medianMs: 9 }), CONFIG, { ...ANSWER, medianMs: 16 })).map((m) => m.medianMs), [16, 9]);
  eq("unusable stored figures are dropped",
    [null, [], 7, { a: null, b: { ...ANSWER, medianMs: null }, c: { ...ANSWER, sampleRate: "x" } }].map(normalizeMeasured), [{}, {}, {}, {}]);
  eq("the sentence has the figure, its range and the buffers' share", measuredView(measuredFor(store, CONFIG)).vars,
    { ms: 17, min: 16.9, max: 17.3, frames: 128, rate: 44.1, buffers: 5.8 });

  const run = { sampleRate: 44100, inputFrames: 128, outputFrames: 128, queuedFrames: 0 };
  const figure = measuredFor(store, CONFIG);
  eq("a run as it was measured: the measured delay", runDelay(run, figure), { ms: 17, measured: true });
  eq("what waits between the two sides comes on top", runDelay({ ...run, queuedFrames: 128 }, figure), { ms: 19.9, measured: true });
  eq("not measured: the buffers", runDelay(run, null), { ms: 5.8, measured: false });
  eq("another rate or granted buffer than measured: the buffers again",
    [runDelay({ ...run, sampleRate: 48000 }, figure), runDelay({ ...run, outputFrames: 256 }, figure)].map((d) => d.measured), [false, false]);
  const estimated = { roundTripSeconds: 0.26, latencySource: "estimated" };
  eq("the delay line says it was measured", monitorDelayView({ roundTripSeconds: 0.02, latencySource: "measured" }, null, 17, true),
    { key: "rec.monitorDelay.nativeMeasured", ms: 17, source: "native" });
  eq("and still that takes are placed by an estimate", monitorDelayView(estimated, null, 17, true).key, "rec.monitorDelay.nativeMeasuredEstimated");
}

// ── Recording one input, hearing another ──
for (const [a, b, want] of [
  ["Analogue 1 + 2 (Focusrite USB Audio)", "Focusrite USB ASIO", "same"],
  ["Microphone (Scarlett Solo USB) (1235:8211)", "Focusrite USB ASIO", "same"],
  ["Line (2- MG-XU) (0499:1703)", "Yamaha Steinberg USB ASIO", "same"],
  ["Microphone (Realtek(R) Audio)", "Realtek ASIO", "same"],
  ["Microphone (Logitech StreamCam)", "Focusrite USB ASIO", "different"],
  ["MacBook Pro Microphone (Built-in)", "Scarlett Solo USB", "different"],
  ["Microphone (Logitech StreamCam)", "ASIO4ALL v2", "unknown"],
  ["Microphone (High Definition Audio Device)", "Focusrite USB ASIO", "unknown"],
  ["", "Focusrite USB ASIO", "unknown"],
]) eq(`${a || "(no name)"} and ${b}: ${want}`, compareDevices(a, b), want);
{
  const focusrite = (channel) => ({ name: "Focusrite USB ASIO", channel });
  const label = "Analogue 1 + 2 (Focusrite USB Audio)";
  eq("one interface, one input: no warning", inputsDiffer({ label, channels: [1] }, focusrite(1)), false);
  eq("one interface, another of its inputs: a warning", inputsDiffer({ label, channels: [0] }, focusrite(1)), true);
  eq("the third input, which the browser lists as a device's first: no warning",
    inputsDiffer({ label: "Analogue 3 + 4 (Focusrite USB Audio)", channels: [0] }, focusrite(2)), false);
  eq("nothing armed: only the devices are compared", inputsDiffer({ label, channels: [] }, focusrite(1)), false);
  eq("another device: a warning", inputsDiffer({ label: "Microphone (Logitech StreamCam)", channels: [0] }, focusrite(0)), true);
}

// ── The two monitors together ──

const LIST = { sameDevice: true, devices: [{ id: "focusrite", name: "Focusrite USB ASIO", inputs: 2, outputs: 2, sampleRate: 44100 }] };
const turn = () => new Promise((r) => setTimeout(r, 0));

/** A Tauri with an engine. `hold` keeps starts unanswered until `answer()`. */
function fakeTauri({ status = { available: true, backend: "asio", error: null }, list = LIST } = {}) {
  const f = {
    calls: [], session: 0, runs: 0, run: null, channel: null, hold: false, pending: null,
    failStart: null, failStop: null, stoppedFirst: null, stopReason: "requested",
    heard: () => f.run !== null,
    count: (cmd) => f.calls.filter((c) => c.cmd === `audio_engine_${cmd}`).length,
    /** The run ends by itself. */
    end(reason) {
      const run = f.run;
      f.run = null;
      if (run) f.channel.onmessage({ k: "stopped", run, reason });
    },
    say: (m) => f.channel.onmessage({ k: "status", run: f.run, ...m }),
    answer() { const p = f.pending; f.pending = null; p?.resolve(); },
  };
  class Channel { constructor() { this.onmessage = null; } }
  const started = () => {
    f.runs += 1;
    f.run = f.runs;
    const answer = { run: f.run, sampleRate: 44100, inputFrames: 128, outputFrames: 128 };
    if (f.stoppedFirst) f.end(f.stoppedFirst);
    return answer;
  };
  async function invoke(cmd, args) {
    f.calls.push({ cmd, args });
    if (cmd === "audio_engine_status") return status;
    if (cmd === "audio_engine_subscribe") { f.channel = args.channel; f.session += 1; return f.session; }
    if (args.session !== f.session) throw "stale-session";
    if (cmd === "audio_engine_list") return list;
    if (cmd === "audio_engine_start") {
      if (f.failStart) throw f.failStart;
      if (f.run) throw "already-running";
      if (f.hold) await new Promise((resolve, reject) => { f.pending = { resolve, reject }; });
      return started();
    }
    if (cmd === "audio_engine_stop") {
      if (f.pending) { f.pending.reject("requested"); f.pending = null; }
      f.end(f.stopReason);
      f.stopReason = "requested";
      if (f.failStop) throw f.failStop;
      return null;
    }
    if (cmd === "audio_engine_measure") {
      if (f.run) throw "already-running";
      return ANSWER;
    }
    throw `no command ${cmd}`;
  }
  f.core = { invoke, Channel };
  return f;
}

/** The page: a switch over a fake browser monitor. Notes every moment neither or both are heard. */
function page({ measuredOf, ...opts } = {}) {
  const tauri = fakeTauri(opts);
  const p = { tauri, facts: { ...FACTS, wanted: false }, browser: false, log: [], native: null };
  const sw = createMonitorSwitch({
    native: () => p.native,
    facts: () => p.facts,
    setBrowser(on) {
      if (on !== p.browser) p.log.push(on ? "browser on" : "browser off");
      p.browser = on;
    },
  });
  p.native = createNativeMonitor(createAudioEngine(tauri), (kind) => { if (kind === "state") sw.update(); }, measuredOf);
  p.choice = sw.choice;
  p.set = async (facts) => { Object.assign(p.facts, facts); sw.update(); for (let i = 0; i < 5; i++) await turn(); };
  // As the checkbox does (recordUi.js).
  p.tick = (on) => { if (on) p.native.retry(); return p.set({ wanted: on }); };
  p.heard = () => [p.browser && "browser", tauri.heard() && "native"].filter(Boolean).join("+") || "none";
  return p;
}

{
  const p = page();
  await p.set({});
  check("nothing is asked of the engine before Hear myself is on", p.tauri.calls.length === 0);
  p.tauri.hold = true;
  await p.tick(true);
  eq("while the engine starts, the browser's monitor is heard", p.heard(), "browser");
  eq("and the line says so", monitorStatusView(p.choice(), p.native.state()).key, "rec.native.starting");
  p.tauri.answer();
  await turn(); await turn();
  eq("once it is heard, the browser's is not", p.heard(), "native");
  eq("the calls follow the contract's order", p.tauri.calls.map((c) => c.cmd.slice(13)), ["status", "subscribe", "list", "start"]);
  eq("the granted buffer and the delay", [p.native.state().frames, p.native.state().delayMs], [128, 5.8]);
  p.tauri.say({ inputFrames: 256, outputFrames: 256, queuedFrames: 0 });
  eq("follow what the driver delivers", [p.native.state().frames, p.native.state().delayMs], [256, 11.6]);
  p.tauri.hold = false;
  await p.set({ effectsOn: true });
  eq("a pedal goes on: the browser's monitor, alone", p.heard(), "browser");
  eq("and the line says effects are on", monitorStatusView(p.choice(), p.native.state()).key, "rec.native.effects");
  await p.set({ effectsOn: false });
  eq("the pedal goes off: the engine again", p.heard(), "native");
  await p.set({ held: true });
  eq("the latency test runs without the engine", p.heard(), "browser");
  await p.set({ held: false });
  eq("and the engine returns after it", p.heard(), "native");
  await p.set({ inputOpen: false });
  eq("the input closes: nothing is heard", p.heard(), "none");
  await p.set({ inputOpen: true });
  await p.tick(false);
  eq("Hear myself off: nothing is heard", p.heard(), "none");
}

// Every stop the engine reports by itself.
for (const reason of ["device-lost", "no-audio", "sleep", "internal", "closing"]) {
  const p = page();
  await p.tick(true);
  p.tauri.end(reason);
  eq(`${reason}: the browser's monitor is back at once`, p.heard(), "browser");
  await p.set({});
  eq(`${reason}: the engine does not start again by itself`, p.tauri.count("start"), 1);
  await p.tick(false);
  await p.tick(true);
  eq(`${reason}: turning Hear myself off and on tries again`, p.heard(), "native");
}
{
  const p = page();
  await p.tick(true);
  p.tauri.end("feedback");
  await p.set({});
  eq("feedback: neither monitor is heard", p.heard(), "none");
  await p.set({ wanted: false });
  eq("and the reason stays on screen with Hear myself off", monitorStatusView(p.choice(), p.native.state()).key, "rec.native.feedback");
}

// An interface that is unplugged takes the browser's input with it.
for (const order of ["the engine first", "the input first"]) {
  const p = page();
  await p.tick(true);
  if (order === "the input first") {
    p.tauri.stopReason = "device-lost";
    await p.set({ inputOpen: false });
  } else {
    p.tauri.end("device-lost");
    await p.set({ inputOpen: false });
  }
  eq(`unplugged, ${order}: nothing is heard, and the reason is said`,
    [p.heard(), ...monitorStatusLines(p.choice(), p.native.state()).map((l) => l.key)], ["none", "rec.native.lost"]);
  await p.set({ inputOpen: true });
  eq(`unplugged, ${order}: plugged in again, it waits for the player`, [p.heard(), p.tauri.count("start")], ["browser", 1]);
  await p.tick(false);
  await p.tick(true);
  eq(`unplugged, ${order}: and then plays`, p.heard(), "native");
}
{
  const p = page();
  await p.tick(true);
  // The run is over, its message still on the way, when a pedal goes on.
  const run = p.tauri.run;
  p.tauri.run = null;
  await p.set({ effectsOn: true });
  p.tauri.channel.onmessage({ k: "stopped", run, reason: "feedback" });
  await p.set({});
  eq("feedback told after the stop was answered: neither monitor is heard", [p.heard(), p.choice().why], ["none", "feedback"]);
}
{
  const p = page();
  await p.tick(true);
  for (const underruns of [2, 2, 5]) p.tauri.say({ inputFrames: 128, outputFrames: 128, underruns });
  eq("two bad seconds are not worth a word", p.native.state().crackles, false);
  p.tauri.say({ inputFrames: 128, outputFrames: 128, underruns: 9 });
  eq("the third suggests the next buffer, and it goes on playing", [p.heard(), ...monitorStatusLines(p.choice(), p.native.state())],
    ["native", monitorStatusView(p.choice(), p.native.state()), { key: "rec.native.crackling", vars: { frames: 256 } }]);
  await p.set({ config: { ...CONFIG, frames: 256 } });
  eq("with another buffer the count starts again", [p.heard(), p.native.state().crackles], ["native", false]);
}

// Starts that fail.
for (const code of ["device-busy", "no-audio", "driver-timeout", "bad-buffer", "backend: it broke"]) {
  const p = page();
  p.tauri.failStart = code;
  await p.tick(true);
  eq(`start answers ${code}: the browser's monitor`, [p.heard(), p.tauri.count("start")], ["browser", 1]);
  check(`start answers ${code}: it was never muted`, !p.log.includes("browser off"), p.log.join(", "));
}
{
  const p = page({ status: { available: false, backend: null, error: "no-backend" } });
  await p.tick(true);
  eq("a build without a backend: the browser's monitor", [p.heard(), p.choice().why], ["browser", "unavailable"]);
  const old = page();
  old.tauri.core.invoke = async () => { throw "Command audio_engine_status not found"; };
  await old.tick(true);
  eq("an app without the commands: the same", [old.heard(), old.choice().why], ["browser", "unavailable"]);
}
{
  const p = page({
    status: { available: true, backend: "coreaudio", error: null },
    list: {
      sameDevice: false,
      devices: [
        { id: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", inputs: 1, outputs: 0, sampleRate: 48000 },
        { id: "BuiltInSpeakerDevice", name: "MacBook Pro Speakers", inputs: 0, outputs: 2, sampleRate: 48000 },
      ],
    },
  });
  p.facts.config = { ...CONFIG, inputDevice: "BuiltInMicrophoneDevice", outputDevice: "BuiltInSpeakerDevice", inChannel: 0 };
  await p.tick(true);
  eq("the built-in microphone and speakers: the engine is never asked to start",
    [p.heard(), p.choice().why, p.tauri.count("start")], ["browser", "built-in", 0]);
}
{
  const engine = (status) => createAudioEngine(fakeTauri({ status }));
  const ready = engine({ available: true, backend: "coreaudio", error: null });
  eq("Settings asks whether the engine is there", await ready.trouble(), null);
  check("and whether it is experimental", ready.experimental());
  eq("a build without a backend", await engine({ available: false, backend: null, error: "no-backend" }).trouble(), "unavailable");
  eq("a driver that hangs is not a missing engine", await engine({ available: false, backend: "asio", error: "driver-timeout" }).trouble(), "driver-timeout");
}
{
  const p = page();
  p.tauri.stoppedFirst = "device-lost";
  await p.tick(true);
  eq("a stop that arrives before its start's answer counts", [p.heard(), p.choice().why], ["browser", "device-lost"]);
}
{
  const p = page();
  p.tauri.hold = true;
  await p.tick(true);
  await p.tick(false);
  eq("turned off while it starts: the start is ended, nothing is heard", [p.heard(), p.tauri.count("stop")], ["none", 1]);
  p.tauri.hold = false;
  await p.tick(true);
  eq("turned on again: the engine", p.heard(), "native");
}
{
  const p = page();
  p.tauri.hold = true;
  p.tick(true);
  await turn(); await turn(); await turn();
  p.tauri.hold = false;
  p.tick(false);
  await p.tick(true);
  eq("turned off and on while it starts: the engine, once", [p.heard(), p.tauri.runs], ["native", 1]);
}
{
  const p = page();
  await p.tick(true);
  p.tauri.failStop = "driver-timeout";
  await p.set({ effectsOn: true });
  eq("the driver hangs as it stops: the browser's monitor", p.heard(), "browser");
  await p.set({ effectsOn: false });
  eq("and the line says the driver does not answer", [p.heard(), monitorStatusView(p.choice(), p.native.state()).key], ["browser", "rec.native.timeout"]);
}
{
  const p = page();
  await p.tick(true);
  await p.tick(false);
  p.tauri.session += 1;
  await p.tick(true);
  eq("a session that ended is replaced", [p.heard(), p.tauri.count("subscribe")], ["native", 2]);
  await p.set({ config: { ...CONFIG, inChannel: 0 } });
  eq("another input chosen: the engine restarts on it", [p.heard(), p.tauri.calls.at(-1).args.request.inChannel], ["native", 0]);
}

// ── Measuring while it plays ──
{
  let store = {};
  const p = page({ measuredOf: (request) => measuredFor(store, request) });
  await p.tick(true);
  eq("before a measure, the delay is the buffers'", [p.native.state().delayMs, p.native.state().measured], [5.8, false]);
  await p.set({ silent: true });
  eq("while it measures, neither monitor is heard", p.heard(), "none");
  store = withMeasured(store, CONFIG, ANSWER);
  await p.set({ silent: false });
  eq("then the engine is back, with the measured delay", [p.heard(), p.native.state().delayMs, p.native.state().measured], ["native", 17, true]);
  p.tauri.say({ inputFrames: 256, outputFrames: 256, queuedFrames: 0 });
  eq("until the driver delivers another buffer", [p.native.state().delayMs, p.native.state().measured], [11.6, false]);
}
{
  const engine = createAudioEngine(fakeTauri());
  eq("a measure cancelled before the device opens never opens it",
    await engine.measure(nativeRequest(CONFIG), () => false).catch((err) => err.code), "requested");
  const tauri = fakeTauri();
  const again = createAudioEngine(tauri);
  await again.devices();
  tauri.session += 1;
  eq("a session that ended is replaced for a measure too", (await again.measure(nativeRequest(CONFIG))).heard, 10);
}
{
  const listeners = new Set();
  globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
  globalThis.document = {
    addEventListener: (_, fn) => listeners.add(fn), removeEventListener: (_, fn) => listeners.delete(fn),
    dispatchEvent: (ev) => [...listeners].forEach((fn) => fn(ev)),
  };
  let idle = false;
  reportMonitor({ use: "native" }, { phase: "running" });
  monitorIdle().then(() => { idle = true; });
  await turn();
  check("a measure waits while the engine still plays", !idle);
  reportMonitor({ use: "off" }, { phase: "idle" });
  await turn();
  check("and goes on once it stopped", idle && !listeners.size);
}

// ── The latency takes are placed with ──
{
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  saveCalibration("mic1", 48000, { roundTripMs: 268, source: "measured" });
  const before = JSON.stringify([...store]);
  const p = page();
  await p.tick(true);
  p.tauri.say({ inputFrames: 64, outputFrames: 64, queuedFrames: 0 });
  await p.tick(false);
  const result = await createAudioEngine(p.tauri).measure(nativeRequest(CONFIG));
  eq("the engine's round trip is answered", result.medianMs, 17.04);
  eq("monitoring and measuring through the engine store nothing", JSON.stringify([...store]), before);
  // As the button does (nativeMonitorSettings.js).
  setMonitorMeasured(withMeasured(getMonitorMeasured(), CONFIG, result));
  eq("the measured delay is stored under its own key", [...store.keys()], [calibrationKey("mic1", 48000), "stemdeck:capture:nativeMonitorMeasured"]);
  eq("and read back", measuredFor(getMonitorMeasured(), nativeRequest(CONFIG)).medianMs, 17.04);
  eq("the calibration for takes is untouched", [JSON.stringify([...store].slice(0, 1)), loadCalibration("mic1", 48000).roundTripMs], [before, 268]);
  store.set("stemdeck:capture:nativeMonitorMeasured", "{broken");
  eq("a stored figure that cannot be read counts as none", getMonitorMeasured(), {});
  const capture = Object.freeze({ roundTripSeconds: 0.268, latencySource: "measured" });
  monitorDelayView(capture, null, 15);
  eq("showing the engine's delay leaves the input's round trip alone", capture.roundTripSeconds, 0.268);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
