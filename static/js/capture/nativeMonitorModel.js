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
 * Offers low latency monitoring in the desktop app (nativeMonitor.js
 * pageAudioEngine, nativeMonitorSettings.js). False ships a release without
 * it: no settings, and the engine is never asked for anything.
 */
export const NATIVE_MONITOR_VISIBLE = true;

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

// ── Choosing the devices (nativeMonitorSettings.js) ──
//
// A device is one of the engine's listing: {id, name, inputs, outputs,
// sampleRate, minFrames, maxFrames}. The last two are null when the driver
// does not tell them.

const takes = (device, frames) => (device.minFrames ?? 0) <= frames && frames <= (device.maxFrames ?? Infinity);

/** The buffer sizes every one of these devices takes. */
export function buffersOf(...devices) {
  return NATIVE_BUFFERS.filter((frames) => devices.every((d) => takes(d, frames)));
}

/** The pairs of outputs a device offers, and its last one alone when it has no partner. */
export function outputChoices(count) {
  const out = [];
  for (let i = 0; i < count; i += 2) out.push([i, Math.min(i + 1, count - 1)]);
  return out;
}

/**
 * The choices after another device was picked for one side, "input" or
 * "output". `device` is null for none. On Windows one driver is both sides
 * (`sameDevice`). The input is left open unless the device has only one: a
 * guess could play the wrong one.
 */
export function withDevice(config, side, device, { devices, sameDevice }) {
  const next = { ...config };
  if (side === "input" || sameDevice) {
    next.inputDevice = device?.id ?? "";
    next.inChannel = device?.inputs === 1 ? 0 : null;
  }
  if (side === "output" || sameDevice) {
    next.outputDevice = device?.id ?? "";
    next.outLeft = 0;
    next.outRight = device?.outputs === 1 ? 0 : 1;
  }
  const chosen = [next.inputDevice, next.outputDevice].map((id) => devices.find((d) => d.id === id)).filter(Boolean);
  const sizes = buffersOf(...chosen);
  if (sizes.length && !sizes.includes(next.frames)) {
    next.frames = sizes.find((frames) => frames > next.frames) ?? sizes.at(-1);
  }
  return next;
}

// Core Audio's ids are the same in every language. Older Macs have others,
// and there the names tell. An "Output" of an older Mac is its speakers or its
// headphones, whichever is in use, so it counts as the speakers.
const BUILT_IN = /built-?in|macbook|\bimac\b|studio display/i;
const isBuiltInMic = ({ id, name }) => id === "BuiltInMicrophoneDevice" || (BUILT_IN.test(name) && /\bmic/i.test(name));
const isBuiltInSpeakers = ({ id, name }) => id === "BuiltInSpeakerDevice"
  || (BUILT_IN.test(name) && /speaker|output/i.test(name) && !/headphone/i.test(name));

/**
 * The computer's own microphone into its own speakers: centimetres apart, so
 * it howls. Only Core Audio lists them as such. A Windows driver does not say
 * what is plugged into it, and there the speakers warning and the engine's
 * own feedback guard remain.
 */
export function isBuiltInPair(input, output) {
  return !!input && !!output && isBuiltInMic(input) && isBuiltInSpeakers(output);
}

function framesText({ minFrames, maxFrames }) {
  if (minFrames === maxFrames) return String(minFrames);
  return `${minFrames ?? 1}${maxFrames == null ? "+" : `-${maxFrames}`}`;
}

/** What keeps these choices from working, as {key, vars}, or null. `list` is the engine's listing. */
export function setupProblem(config, { devices }) {
  const find = (id) => devices.find((d) => d.id === id);
  const input = find(config.inputDevice);
  const output = find(config.outputDevice);
  if ((config.inputDevice && !input) || (config.outputDevice && !output)) {
    return { key: "settings.rec.native.gone", vars: {} };
  }
  if (isBuiltInPair(input, output)) return { key: "settings.rec.native.builtIn", vars: {} };
  const unfit = [input, output].find((d) => d && !buffersOf(d).length);
  if (unfit) {
    return {
      key: "settings.rec.native.bufferRange",
      vars: { device: shownDeviceName(unfit.name), frames: framesText(unfit), sizes: NATIVE_BUFFERS.join(", ") },
    };
  }
  if (!input || !output || config.inChannel === null || config.inChannel >= input.inputs
    || Math.max(config.outLeft, config.outRight) >= output.outputs) {
    return { key: "settings.rec.native.choose", vars: {} };
  }
  if (!buffersOf(input, output).includes(config.frames)) {
    return { key: "settings.rec.native.otherBuffer", vars: { frames: config.frames } };
  }
  return null;
}

/**
 * Which monitor should play now: {use: "off" | "browser" | "native", why,
 * request, heard}. `why` is set when low latency monitoring was chosen and
 * something else plays, or nothing does: "effects", "one-input", "not-set-up"
 * or the engine's reason. `heard` is true when the browser's monitor is.
 *
 *   enabled    this page can use the engine (the desktop app)
 *   wanted     Hear myself is on
 *   inputOpen  an input is open, or about to be: closing it ends monitoring.
 *              Unplugging an interface closes it too, so the reason is kept
 *   inputLive  that input is there now, so the browser's monitor can be heard
 *   config     normalizeNativeMonitor's
 *   effectsOn  an armed track's live effects change the sound
 *   channels   the input channels the armed tracks record
 *   held       the latency test is running: it times the browser's path
 *   silent     the engine's own delay is being measured: a monitor would play
 *              the clicks back into the cable
 *   blocked    why the engine last failed or stopped, until Hear myself is
 *              turned on again. It is not started again on its own.
 */
export function chooseMonitor({
  enabled = false, wanted = false, inputOpen = false, inputLive = inputOpen, config, effectsOn = false, channels = [], held = false,
  silent = false, blocked = null,
}) {
  const off = (why = null) => ({ use: "off", why, request: null, heard: false });
  const browser = (why = null) => ({ use: "browser", why, request: null, heard: inputLive });
  // Any monitor would howl again.
  if (blocked === "feedback") return off("feedback");
  if (!wanted || silent) return off();
  const lowLatency = enabled && config?.mode === "native";
  if (!inputOpen) return off(lowLatency ? blocked : null);
  if (!lowLatency || held) return browser();
  // The engine has no effects.
  if (effectsOn) return browser("effects");
  // It plays one input, and the other armed one would go silent unnoticed.
  if (new Set(channels).size > 1) return browser("one-input");
  const request = nativeRequest(config);
  if (!request) return browser("not-set-up");
  if (blocked) return browser(blocked);
  return { use: "native", why: null, request, heard: false };
}

// Every code the engine can answer or stop with (audioengine/mod.rs), and the
// page's own: the choices above and "built-in" (nativeMonitor.js).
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
  "built-in": "rec.native.builtIn",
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

// These two sentences name the browser monitor themselves.
const NAMES_BROWSER = ["effects", "one-input"];

/**
 * Everything the status says, one {key, vars} for each sentence: what plays or
 * why it does not, then that the browser monitor is heard, only when it is, or
 * that the sound crackles.
 */
export function monitorStatusLines(choice, state) {
  const view = monitorStatusView(choice, state);
  if (!view) return [];
  if (choice.heard && !NAMES_BROWSER.includes(choice.why)) {
    return [view, { key: "rec.native.browserHeard", vars: {} }];
  }
  if (state.phase !== "running" || !state.crackles) return [view];
  return [view, state.largerBuffer
    ? { key: "rec.native.crackling", vars: { frames: state.largerBuffer } }
    : { key: "rec.native.cracklingLargest", vars: {} }];
}

// ── Crackling ──

/** This many seconds with a dropout among the last ten are crackling. */
const ROUGH_SECONDS = 3;
const WATCHED_SECONDS = 10;

/**
 * Counts the seconds with a dropout. `watch` is what this returned for the
 * message before, null at the start of a run; `status` is the engine's message,
 * one a second, with counts since the start. `crackles` stays true for the rest
 * of the run: a sentence that comes and goes cannot be read.
 */
export function countDropouts(watch, { underruns = 0, glitches = 0 }) {
  const total = underruns + glitches;
  const recent = [...(watch?.recent ?? []), total > (watch?.total ?? 0)].slice(-WATCHED_SECONDS);
  return { total, recent, crackles: !!watch?.crackles || recent.filter(Boolean).length >= ROUGH_SECONDS };
}

/** The next buffer size up that these devices take, or null. */
export function largerBuffer(frames, ...devices) {
  return buffersOf(...devices).find((size) => size > frames) ?? null;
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

// ── The measured delay (nativeMonitorSettings.js) ──
//
// The engine plays clicks through a cable and times them. Its figure holds
// both buffers, what the driver keeps on top of them and the converters
// (audioengine/measure.rs). It describes the monitor only: takes are placed
// with the calibration (latencyCalibration.js), which nothing here touches.

/** Of ten clicks, how many have to come back for a figure. */
const ENOUGH_HEARD = 0.8;
/** Times further apart than this are noise or a struggling driver, not one delay. */
const MAX_SPREAD_MS = 10;

const tenth = (ms) => Math.round(ms * 10) / 10;
const positive = (v) => Number.isFinite(v) && v > 0;

/** What the engine's answer to a measure is worth: null for a usable figure, else {key, vars}. */
export function measureProblem({ clicks, heard, medianMs, minMs, maxMs }) {
  if (!heard || !positive(medianMs)) return { key: "settings.rec.native.measure.nothing", vars: {} };
  if (heard < clicks * ENOUGH_HEARD) return { key: "settings.rec.native.measure.some", vars: { found: heard, total: clicks } };
  if (maxMs - minMs > MAX_SPREAD_MS) {
    return { key: "settings.rec.native.measure.uneven", vars: { min: tenth(minMs), max: tenth(maxMs) } };
  }
  return null;
}

// One figure per devices and buffer asked for. Not per channel: the channels
// of a device share its buffers, and the cable often has to go into another
// input than the instrument.
const setupKey = ({ inputDevice, outputDevice, frames }) => JSON.stringify([inputDevice, outputDevice, frames]);

/** The stored figures made safe: an object of setup key to figure. */
export function normalizeMeasured(raw) {
  const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? Object.entries(raw) : [];
  return Object.fromEntries(entries.filter(([, m]) => m
    && [m.medianMs, m.minMs, m.maxMs, m.sampleRate, m.inputFrames, m.outputFrames].every(positive)));
}

/** The stored figures with the engine's answer for this setup (a config or a request). */
export function withMeasured(store, setup, { medianMs, minMs, maxMs, sampleRate, inputFrames, outputFrames }) {
  return { ...store, [setupKey(setup)]: { medianMs, minMs, maxMs, sampleRate, inputFrames, outputFrames } };
}

/** The stored figure for a setup, or null. */
export function measuredFor(store, setup) {
  return store[setupKey(setup)] ?? null;
}

/** The sentence for a stored figure: {key, vars}. */
export function measuredView(measured) {
  return {
    key: "settings.rec.native.measure.result",
    vars: {
      ms: tenth(measured.medianMs), min: tenth(measured.minMs), max: tenth(measured.maxMs),
      frames: Math.max(measured.inputFrames, measured.outputFrames), rate: measured.sampleRate / 1000,
      buffers: bufferDelayMs(measured),
    },
  };
}

/**
 * The delay of a run: {ms, measured}. The measured figure, plus what waits
 * between the two sides now, as long as the device runs as it did then.
 * Otherwise what the buffers make, which is a minimum.
 */
export function runDelay(run, measured) {
  const fits = !!measured && ["sampleRate", "inputFrames", "outputFrames"].every((k) => measured[k] === run[k]);
  if (!fits) return { ms: bufferDelayMs(run), measured: false };
  return { ms: tenth(measured.medianMs + ((run.queuedFrames || 0) / run.sampleRate) * 1000), measured: true };
}

/**
 * A driver's name as the app shows it: "low latency driver" is the app's word,
 * and the driver type is never named, not even inside a name ("ASIO4ALL v2"
 * reads "4ALL v2"). Casio's keyboards keep theirs.
 */
export function shownDeviceName(name) {
  return text(name).replace(/\bcasio|asio/gi, (found) => (found.length > 4 ? found : " ")).replace(/\s+/g, " ").trim();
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
