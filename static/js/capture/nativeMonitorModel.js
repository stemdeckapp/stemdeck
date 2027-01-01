// Which of the two monitors plays "Hear myself", and what the recording panel
// says about it (#1451). Pure: no DOM, no Web Audio, no Tauri, so
// tests/js/native-monitor.test.mjs runs it in node.
//
//   browser   the capture graph's monitor (captureGraph.js), with the live
//             effects. Every build has it.
//   native    the desktop app's engine (desktop/src-tauri/src/audioengine/):
//             one input channel straight to an output, a few milliseconds
//             late, without effects.
//
// One of them is heard at a time. Both at once would play the input twice, a
// few hundred milliseconds apart.

/**
 * Keeps low latency monitoring out of sight. Settings has no controls for it
 * yet (#1452), which turns this on for the desktop app.
 */
export const NATIVE_MONITOR_VISIBLE = false;

/** The buffer sizes the engine takes, in frames. */
export const NATIVE_BUFFERS = [64, 128, 256, 512];
const DEFAULT_BUFFER = 128;

const channel = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const text = (v) => (typeof v === "string" ? v : "");

/**
 * The stored choices made safe. The browser monitor is the default, and no
 * device is ever assumed: a guess could send an instrument to the wrong
 * output. Whether Hear myself is on is not stored, as for the browser monitor.
 */
export function normalizeNativeMonitor(raw) {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    mode: r.mode === "native" ? "native" : "browser",
    inputDevice: text(r.inputDevice),
    outputDevice: text(r.outputDevice),
    inChannel: channel(r.inChannel),
    outLeft: channel(r.outLeft) ?? 0,
    outRight: channel(r.outRight) ?? 1,
    frames: NATIVE_BUFFERS.includes(r.frames) ? r.frames : DEFAULT_BUFFER,
  };
}

/** What `audio_engine_start` is asked for, or null until a device and an input are chosen. */
export function nativeRequest(config) {
  const { inputDevice, outputDevice, inChannel, outLeft, outRight, frames } = config;
  if (!inputDevice || !outputDevice || inChannel === null) return null;
  return { inputDevice, outputDevice, inChannel, outLeft, outRight, frames };
}

/**
 * Which monitor should play now: {use: "off" | "browser" | "native", why,
 * request}. `why` is set when low latency monitoring was chosen and something
 * else plays: "effects", "one-input", "not-set-up" or the engine's reason.
 *
 *   enabled    this page can use the engine (the desktop app)
 *   wanted     Hear myself is on
 *   inputOpen  an input is open, or about to be: closing it ends monitoring
 *   config     normalizeNativeMonitor's
 *   effectsOn  an armed track's live effects change the sound
 *   channels   the input channels the armed tracks record
 *   held       the latency test is running: it times the browser's path
 *   blocked    why the engine last failed or stopped, until Hear myself is
 *              turned on again. It is not started again on its own.
 */
export function chooseMonitor({
  enabled = false, wanted = false, inputOpen = false, config, effectsOn = false, channels = [], held = false,
  blocked = null,
}) {
  const off = (why = null) => ({ use: "off", why, request: null });
  const browser = (why = null) => ({ use: "browser", why, request: null });
  // Any monitor would howl again.
  if (blocked === "feedback") return off("feedback");
  if (!wanted || !inputOpen) return off();
  if (!enabled || config?.mode !== "native" || held) return browser();
  // The engine has no effects.
  if (effectsOn) return browser("effects");
  // It plays one input, and the other armed one would go silent unnoticed.
  if (new Set(channels).size > 1) return browser("one-input");
  const request = nativeRequest(config);
  if (!request) return browser("not-set-up");
  if (blocked) return browser(blocked);
  return { use: "native", why: null, request };
}

// Every code the engine can answer or stop with (audioengine/mod.rs).
const WHY_KEY = {
  effects: "rec.native.effects",
  "one-input": "rec.native.oneInput",
  "not-set-up": "rec.native.notSetUp",
  "bad-channel": "rec.native.notSetUp",
  "same-device-only": "rec.native.notSetUp",
  "bad-buffer": "rec.native.badBuffer",
  "unknown-device": "rec.native.missing",
  "device-lost": "rec.native.lost",
  "device-busy": "rec.native.busy",
  "no-audio": "rec.native.noAudio",
  sleep: "rec.native.sleep",
  feedback: "rec.native.feedback",
  "driver-timeout": "rec.native.timeout",
  unavailable: "rec.native.unavailable",
};

/** The sentence for a reason, or null when there is nothing to say. */
export function whyKey(why) {
  // The window is closing: nobody is left to read it.
  if (!why || why === "closing") return null;
  return WHY_KEY[why] || "rec.native.failed";
}

/**
 * The status line under Hear myself: {key, vars}, or null for none. `state`
 * is the engine's (nativeMonitor.js): {phase, device, frames, sampleRate,
 * experimental}.
 */
export function monitorStatusView(choice, state) {
  if (choice.use !== "native") {
    const key = whyKey(choice.why);
    return key ? { key, vars: {} } : null;
  }
  if (state.phase === "starting") return { key: "rec.native.starting", vars: {} };
  if (state.phase !== "running") return null;
  return {
    key: state.experimental ? "rec.native.onExperimental" : "rec.native.on",
    vars: { device: state.device, frames: state.frames, rate: state.sampleRate / 1000 },
  };
}

/**
 * The delay the buffers alone make, in milliseconds to a tenth. The converters
 * and the driver add more that only a measurement shows, so it is a minimum:
 * 5.8 ms of buffers measured 15 ms on a real interface.
 */
export function bufferDelayMs({ inputFrames = 0, outputFrames = 0, queuedFrames = 0, sampleRate = 0 }) {
  if (!(sampleRate > 0)) return null;
  return Math.round(((inputFrames + outputFrames + queuedFrames) / sampleRate) * 10000) / 10;
}

/** A driver's name as the app shows it: "low latency driver" is the app's word, not the driver type's. */
export function shownDeviceName(name) {
  return text(name).replace(/\basio\b/gi, " ").replace(/\s+/g, " ").trim();
}

// ── Recording one input while hearing another ──
//
// The browser and the driver name one interface differently ("Analogue 1 + 2
// (Focusrite USB Audio)", "Focusrite USB ASIO"), so names are compared by the
// words that say whose device it is.

// Words that fit any device.
const COMMON = new Set([
  "usb", "audio", "asio", "driver", "device", "interface", "input", "output", "in", "out", "line", "mic", "microphone",
  "analogue", "analog", "digital", "default", "high", "definition", "built", "the", "wdm", "pro", "r", "tm",
]);
// A driver that stands in front of any device: its name says nothing.
const WRAPPER = /asio4all|flexasio|voicemeeter|generic low latency/i;
// A model whose driver carries the maker's name.
const MAKER = [
  [/^(scarlett|clarett|vocaster)$/, "focusrite"],
  [/^(mg-?xu|ag\d+)$/, "yamaha"],
  [/^ur\d+/, "steinberg"],
  [/^umc\d+/, "behringer"],
  [/^(babyface|fireface)$/, "rme"],
];

function words(name) {
  const list = text(name).toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter(Boolean);
  return new Set(list
    .map((w) => MAKER.find(([model]) => model.test(w))?.[1] || w)
    .filter((w) => !COMMON.has(w) && !/^[\d-]+$/.test(w)));
}

/** Whether two names mean the same device: "same", "different" or "unknown". */
export function compareDevices(a, b) {
  if (WRAPPER.test(a) || WRAPPER.test(b)) return "unknown";
  const left = words(a);
  const right = words(b);
  if (!left.size || !right.size) return "unknown";
  return [...left].some((w) => right.has(w)) ? "same" : "different";
}

/** The device's input a browser input starts at: "Analogue 3 + 4" is a stereo input of its own, from the third. */
function firstChannel(label) {
  const m = text(label).match(/(\d+)\s*\+\s*(\d+)/);
  return m && Number(m[2]) === Number(m[1]) + 1 ? Number(m[1]) - 1 : 0;
}

/**
 * True when what is recorded and what is heard look like different inputs.
 * `recording` is {label, channels} of the browser's input, no channels when no
 * track is armed; `monitoring` is {name, channel} of the engine's.
 */
export function inputsDiffer(recording, monitoring) {
  const devices = compareDevices(recording.label, monitoring.name);
  if (devices !== "same") return devices === "different";
  if (recording.channels?.length !== 1) return false;
  return firstChannel(recording.label) + recording.channels[0] !== monitoring.channel;
}
