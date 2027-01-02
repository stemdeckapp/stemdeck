// Settings > Recording, the Low latency monitoring section (#1452): which
// monitor plays Hear myself through StemDeck, and for the engine's the device,
// the input, the outputs and the buffer. Only in the desktop app, and only
// when its audio engine answers that it is there.
//
// The browser monitor is the default and no device is ever preselected. What
// is chosen is stored by captureSettings.js and read by the recording panel
// (recordUi.js), which plays it and reports back (nativeMonitor.js
// monitorReport). Nothing here opens a device.

import { t, applyTranslations } from "../i18n.js";
import { announce, getNativeMonitor, setNativeMonitor } from "./captureSettings.js";
import { speakersWarning } from "./liveFxShared.js";
import { MONITOR_REPORT_EVENT, monitorReport, pageAudioEngine } from "./nativeMonitor.js";
import {
  NATIVE_BUFFERS, buffersOf, monitorStatusView, outputChoices, setupProblem, shownDeviceName, whyKey, withDevice,
} from "./nativeMonitorModel.js";
import { channelText } from "./trackInputs.js";

const K = "settings.rec.native";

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
 * Returns {element, enter, leave}, or null in a page without the engine.
 */
export function buildNativeMonitorSection({ el, row, section }) {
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

  const byId = (id) => list?.devices.find((d) => d.id === id) ?? null;

  function save(next) {
    config = next;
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

    device.disabled = listing || !devices.length;
    output.disabled = device.disabled;
    input.disabled = listing || !inDevice;
    channels.disabled = listing || !outDevice;
    buffer.disabled = listing || !inDevice || !outDevice;
    exclusive.hidden = !list || !sameDevice;
  }

  function renderStatus() {
    const { choice, state } = monitorReport();
    // The engine keeps its last listing while it plays.
    refresh.disabled = listing || state.phase !== "idle";
    if (config.mode !== "native") { show(problem, ""); show(status, ""); return; }
    if (listing) { show(problem, ""); show(status, t(`${K}.looking`)); return; }
    const wrong = failed ? { key: whyKey(failed), vars: {} }
      : !list?.devices.length ? { key: `${K}.none`, vars: {} } : setupProblem(config, list);
    show(problem, wrong ? t(wrong.key, wrong.vars) : "");
    if (wrong) { show(status, ""); return; }
    const view = monitorStatusView(choice, state) ?? { key: `${K}.ready`, vars: {} };
    const delay = state.phase === "running" && state.delayMs ? ` ${t("rec.monitorDelay.native", { ms: state.delayMs })}` : "";
    show(status, t(view.key, view.vars) + delay);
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

  return {
    element,
    async enter() {
      if (active) return;
      active = true;
      document.addEventListener(MONITOR_REPORT_EVENT, renderStatus);
      const trouble = await engine.trouble();
      if (!active) return;
      element.hidden = trouble === "unavailable";
      if (element.hidden) return;
      config = getNativeMonitor();
      render();
      if (config.mode === "native") look();
    },
    leave() {
      active = false;
      document.removeEventListener(MONITOR_REPORT_EVENT, renderStatus);
    },
  };
}
