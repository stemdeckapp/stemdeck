// Settings > Recording, the Low latency monitoring section (#1452): which
// monitor plays Hear myself through StemDeck, and for the engine's the device,
// the input, the outputs and the buffer. Only in the desktop app, and only
// when its audio engine answers that it is there.
//
// The browser monitor is the default and no device is ever preselected. What
// is chosen is stored by captureSettings.js and read by the recording panel
// (recordUi.js), which plays it and reports back (nativeMonitor.js
// monitorReport).
//
// Measure monitor latency (#1453) is the one thing here that opens a device: the
// engine plays clicks through a cable from output to input and times them. The
// figure has a key of its own and never becomes the calibration that places
// takes.

import { t, applyTranslations } from "../i18n.js";
import { audioEngine } from "../state.js";
import { announce, getMonitorMeasured, getNativeMonitor, setMonitorMeasured, setNativeMonitor } from "./captureSettings.js";
import { speakersWarning } from "./liveFxShared.js";
import { MONITOR_REPORT_EVENT, monitorIdle, monitorReport, pageAudioEngine } from "./nativeMonitor.js";
import {
  NATIVE_BUFFERS, buffersOf, measureProblem, measuredFor, measuredView, monitorStatusLines, nativeRequest, outputChoices,
  setupProblem, shownDeviceName, whyKey, withDevice, withMeasured,
} from "./nativeMonitorModel.js";
import { channelText } from "./trackInputs.js";

const K = "settings.rec.native";

// Why nothing was measured, for the two codes with words of their own.
const MEASURE_WHY = { "device-busy": `${K}.measure.busy`, "driver-timeout": whyKey("driver-timeout") };

/** Fill a select. `options` are [value, text, disabled]. */
function fill(select, options, value) {
  select.replaceChildren(...options.map(([v, text, disabled]) => {
    const o = document.createElement("option");
    o.value = v;
    o.textContent = text;
    o.disabled = !!disabled;
    return o;
  }));
  select.value = value;
}

/**
 * Build the section with the pane's own helpers (recordingSettings.js).
 * `onMeasuring(on)` runs as a measurement starts and ends. Returns {element,
 * enter, leave, hold}, or null in a page without the engine. hold(true) keeps a
 * measurement from starting.
 */
export function buildNativeMonitorSection({ el, row, section, onMeasuring = () => {} }) {
  const engine = pageAudioEngine();
  if (!engine) return null;

  const pick = (id, name) => {
    const s = el("select", "settings-select rec-settings-select");
    s.id = id;
    s.dataset.i18nAriaLabel = `${K}.${name}.title`;
    return s;
  };
  const line = (id, cls) => {
    const p = el("p", cls);
    p.id = id;
    p.hidden = true;
    return p;
  };
  const withRow = (name, control) => row(`${K}.${name}.title`, `${K}.${name}.desc`, control);

  const mode = pick("setRecMonitorMode", "mode");
  const device = pick("setRecMonitorDevice", "device");
  const input = pick("setRecMonitorInput", "input");
  const output = pick("setRecMonitorOutput", "output");
  const channels = pick("setRecMonitorChannels", "channels");
  const buffer = pick("setRecMonitorBuffer", "buffer");
  const refresh = el("button", "rec-small-btn");
  refresh.type = "button";
  refresh.id = "setRecMonitorRefresh";
  refresh.dataset.i18n = `${K}.refresh.button`;

  const measure = el("button", "rec-small-btn primary");
  measure.type = "button";
  measure.id = "setRecMonitorMeasure";
  measure.dataset.i18n = `${K}.measure.button`;
  const cable = el("p", "rec-note");
  cable.dataset.i18n = `${K}.measure.cable`;
  const result = line("setRecMonitorMeasured", "rec-note");
  result.setAttribute("role", "status");
  result.setAttribute("aria-live", "polite");

  const status = line("setRecMonitorStatus", "rec-note");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const problem = line("setRecMonitorProblem", "rec-warn");
  problem.setAttribute("role", "alert");
  const speakers = line("setRecMonitorSpeakers", "rec-warn");
  const exclusive = line("setRecMonitorExclusive", "rec-note");
  exclusive.dataset.i18n = `${K}.exclusive`;

  // Only Core Audio can hear one device and play another.
  const outputRow = withRow("output", output);
  const details = el("div", "rec-native-details");
  details.append(
    withRow("device", device), withRow("input", input), outputRow, withRow("channels", channels),
    withRow("buffer", buffer), withRow("refresh", refresh), exclusive, speakers,
    withRow("measure", measure), cable, result,
  );
  const element = section(withRow("mode", mode), problem, status, details);
  element.id = "setRecMonitorSection";
  element.hidden = true;
  applyTranslations(element);

  let active = false;
  let config = getNativeMonitor();
  // The engine's listing, or null before one arrived.
  let list = null;
  // A code when the last listing failed.
  let failed = null;
  let listing = false;
  let speakersToken = 0;
  // The measurement that runs, {cancelled}, or null.
  let measuring = null;
  // What the last one ended with when it gave no figure: {key, vars}, or null.
  let noFigure = null;
  // The latency test runs.
  let held = false;

  const byId = (id) => list?.devices.find((d) => d.id === id) ?? null;

  function save(next) {
    config = next;
    noFigure = null;
    setNativeMonitor(config);
    render();
  }

  // ── Showing ──

  function show(p, text) {
    // Live regions: the same words again would be read out again.
    if (p.textContent !== text) p.textContent = text;
    p.hidden = !text;
  }

  function deviceOptions(devices, chosen) {
    const options = [["", t(`${K}.pickDevice`)], ...devices.map((d) => [d.id, shownDeviceName(d.name)])];
    if (chosen && !devices.some((d) => d.id === chosen)) options.push([chosen, t(`${K}.missing`), true]);
    return options;
  }

  function renderChoices() {
    fill(mode, [
      ["browser", t(`${K}.mode.browser`)],
      ["native", t(engine.experimental() ? `${K}.mode.experimental` : `${K}.mode.native`)],
    ], config.mode);
    details.hidden = config.mode !== "native";
    const { devices = [], sameDevice = true } = list ?? {};
    const inDevice = byId(config.inputDevice);
    const outDevice = byId(config.outputDevice);

    fill(device, deviceOptions(devices.filter((d) => d.inputs && (d.outputs || !sameDevice)), config.inputDevice), config.inputDevice);
    fill(output, deviceOptions(devices.filter((d) => d.outputs), config.outputDevice), config.outputDevice);
    outputRow.hidden = sameDevice;

    const inputs = Array.from({ length: inDevice?.inputs ?? 0 }, (_, i) => [String(i), channelText([i])]);
    const inChannel = config.inChannel !== null && config.inChannel < inputs.length ? String(config.inChannel) : "";
    fill(input, [["", t(`${K}.pickInput`)], ...inputs], inChannel);

    fill(channels, outputChoices(outDevice?.outputs ?? 0).map(([a, b]) => [
      `${a},${b}`, a === b ? t(`${K}.outputMono`, { n: a + 1 }) : t(`${K}.outputPair`, { a: a + 1, b: b + 1 }),
    ]), `${config.outLeft},${config.outRight}`);

    const offered = buffersOf(...[inDevice, outDevice].filter(Boolean));
    fill(buffer, NATIVE_BUFFERS.map((n) => [String(n), t(`${K}.frames`, { frames: n }), !offered.includes(n)]), String(config.frames));

    const busy = listing || !!measuring;
    mode.disabled = !!measuring;
    device.disabled = busy || !devices.length;
    output.disabled = device.disabled;
    input.disabled = busy || !inDevice;
    channels.disabled = busy || !outDevice;
    buffer.disabled = busy || !inDevice || !outDevice;
    exclusive.hidden = !list || !sameDevice;
  }

  function renderStatus() {
    const { choice, state } = monitorReport();
    // The engine keeps its last listing while it plays.
    refresh.disabled = listing || !!measuring || state.phase !== "idle";
    if (config.mode !== "native") { show(problem, ""); show(status, ""); return; }
    if (listing) { show(problem, ""); show(status, t(`${K}.looking`)); return; }
    const wrong = failed ? { key: whyKey(failed), vars: {} }
      : !list?.devices.length ? { key: `${K}.none`, vars: {} } : setupProblem(config, list);
    show(problem, wrong ? t(wrong.key, wrong.vars) : "");
    if (wrong) { show(status, ""); return; }
    const said = monitorStatusLines(choice, state);
    const lines = said.length ? said : [{ key: `${K}.ready`, vars: {} }];
    const delayKey = state.measured ? "rec.monitorDelay.nativeMeasured" : "rec.monitorDelay.native";
    if (state.phase === "running" && state.delayMs) lines.push({ key: delayKey, vars: { ms: state.delayMs } });
    show(status, lines.map((line) => t(line.key, line.vars)).join(" "));
  }

  function renderMeasure() {
    measure.disabled = listing || !!measuring || held || !list || !!setupProblem(config, list);
    const known = measuredFor(getMonitorMeasured(), config);
    const view = measuring ? { key: `${K}.measure.running`, vars: {} } : noFigure ?? (known && measuredView(known));
    show(result, view ? t(view.key, view.vars) : "");
  }

  async function renderSpeakers() {
    const token = ++speakersToken;
    const name = config.mode === "native" ? shownDeviceName(byId(config.outputDevice)?.name) : "";
    const text = name ? await speakersWarning(name) : "";
    if (token === speakersToken) show(speakers, text);
  }

  function render() {
    renderChoices();
    renderStatus();
    renderMeasure();
    renderSpeakers();
  }

  // ── Asking the engine ──

  /** List the devices. On Windows this loads every driver in turn, so only once low latency is chosen. */
  async function look() {
    if (listing) return;
    listing = true;
    failed = null;
    render();
    try {
      list = await engine.devices();
    } catch (err) {
      console.warn("[monitor] listing the audio devices failed:", err);
      failed = err.code;
    }
    listing = false;
    if (active) render();
  }

  mode.addEventListener("change", () => {
    save({ ...config, mode: mode.value });
    if (config.mode === "native" && !list) look();
  });
  device.addEventListener("change", () => save(withDevice(config, "input", byId(device.value), list)));
  output.addEventListener("change", () => save(withDevice(config, "output", byId(output.value), list)));
  input.addEventListener("change", () => save({ ...config, inChannel: input.value === "" ? null : Number(input.value) }));
  channels.addEventListener("change", () => {
    const [outLeft, outRight] = channels.value.split(",").map(Number);
    save({ ...config, outLeft, outRight });
  });
  buffer.addEventListener("change", () => save({ ...config, frames: Number(buffer.value) }));
  refresh.addEventListener("click", async () => {
    await look();
    // What stopped it may be fixed now: a device plugged in, another buffer.
    if (!failed) announce("monitor");
  });

  // ── Measuring the delay ──

  measure.addEventListener("click", async () => {
    if (measuring || held) return;
    if (audioEngine?.isPlaying?.()) {
      noFigure = { key: "settings.rec.stopFirst", vars: {} };
      renderMeasure();
      return;
    }
    const mine = { cancelled: false };
    const setup = config;
    measuring = mine;
    noFigure = null;
    onMeasuring(true);
    render();
    // Both monitors go silent: either would play the clicks back into the cable.
    announce("measure-start");
    try {
      await monitorIdle();
      const answer = await engine.measure(nativeRequest(setup), () => !mine.cancelled);
      noFigure = measureProblem(answer);
      if (!noFigure) setMonitorMeasured(withMeasured(getMonitorMeasured(), setup, answer));
    } catch (err) {
      if (!mine.cancelled) {
        console.warn("[monitor] measuring the delay failed:", err);
        noFigure = { key: MEASURE_WHY[err.code] ?? `${K}.measure.failed`, vars: {} };
      }
    } finally {
      measuring = null;
      onMeasuring(false);
      announce("measure-end");
      if (active) render();
    }
  });

  return {
    element,
    hold(on) {
      held = on;
      renderMeasure();
    },
    async enter() {
      if (active) return;
      active = true;
      document.addEventListener(MONITOR_REPORT_EVENT, renderStatus);
      const trouble = await engine.trouble();
      if (!active) return;
      element.hidden = trouble === "unavailable";
      if (element.hidden) return;
      config = getNativeMonitor();
      noFigure = null;
      render();
      if (config.mode === "native") look();
    },
    leave() {
      active = false;
      document.removeEventListener(MONITOR_REPORT_EVENT, renderStatus);
      // No clicks behind a closed dialog.
      if (measuring && !measuring.cancelled) {
        measuring.cancelled = true;
        engine.stop().catch((err) => console.warn("[monitor] ending the measurement failed:", err));
      }
    },
  };
}
