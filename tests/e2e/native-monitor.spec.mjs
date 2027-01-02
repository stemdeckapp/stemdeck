// Low latency monitoring in the recording panel (static/js/capture/recordUi.js
// with nativeMonitor.js, #1451): the browser's monitor and the desktop app's
// audio engine, one heard at a time. And its settings in Settings > Recording
// (nativeMonitorSettings.js, #1452), with the measuring of its delay (#1453).
//
// The engine is a stub that answers the commands of
// desktop/src-tauri/src/audioengine/mod.rs; no Rust runs and nothing plays.
// The browser's side is real: its monitor gain is read from the capture graph.
import { test, expect } from "@playwright/test";
import { openStudio, stubTauri } from "./helpers.mjs";
import { removeTracks, addTrack, waitForEngine } from "./recording-helpers.mjs";
import { pedalDefaults } from "../../static/js/fx/pedalSpecs.js";
import { TRANSLATIONS } from "../../static/js/i18n.js";

test.use({
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--mute-audio", "--autoplay-policy=no-user-gesture-required"],
  },
  permissions: ["microphone"],
  viewport: { width: 1600, height: 900 },
});

test.beforeEach(async ({ request }) => removeTracks(request));
test.afterEach(async ({ request }) => removeTracks(request));

const en = (key) => TRANSLATIONS.en[key];
/** What the status says while the browser's monitor stands in. */
const standIn = (key) => `${en(key)} ${en("rec.native.browserHeard")}`;

const STORE = "stemdeck:capture:nativeMonitor";
const CHOSEN = { mode: "native", inputDevice: "f", outputDevice: "f", inChannel: 0, outLeft: 0, outRight: 1, frames: 128 };
const WINDOWS = {
  status: { available: true, backend: "asio", error: null, running: false, buffers: [64, 128, 256, 512] },
  list: {
    sameDevice: true,
    devices: [
      { id: "f", name: "Focusrite USB ASIO", inputs: 2, outputs: 4, sampleRate: 44100, minFrames: 16, maxFrames: 256 },
      { id: "r", name: "Realtek ASIO", inputs: 2, outputs: 2, sampleRate: 48000, minFrames: 1024, maxFrames: 1024 },
    ],
  },
};
const MAC = {
  status: { available: true, backend: "coreaudio", error: null, running: false, buffers: [64, 128, 256, 512] },
  list: {
    sameDevice: false,
    devices: [
      { id: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", inputs: 1, outputs: 0, sampleRate: 48000, minFrames: 15, maxFrames: 4096 },
      { id: "BuiltInSpeakerDevice", name: "MacBook Pro Speakers", inputs: 0, outputs: 2, sampleRate: 48000, minFrames: 15, maxFrames: 4096 },
      { id: "BuiltInHeadphoneOutputDevice", name: "External Headphones", inputs: 0, outputs: 2, sampleRate: 48000, minFrames: 15, maxFrames: 4096 },
    ],
  },
};

/** The desktop app with an engine. `chosen` is what is stored before the page opens, or null. */
async function stubEngine(page, { chosen = CHOSEN, computer = WINDOWS } = {}) {
  await stubTauri(page);
  await page.addInitScript(({ key, chosen, computer }) => {
    localStorage.setItem("stemdeck.mode", "daw");
    if (chosen && !localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(chosen));
    const engine = {
      calls: [], run: 0, runs: 0, channel: null,
      // What a measure answers, or null to leave it open until a stop.
      measured: { sampleRate: 44100, inputFrames: 128, outputFrames: 128, clicks: 10, heard: 10, medianMs: 17.04, minMs: 16.9, maxMs: 17.26, inputPeak: 0.4, glitches: 0 },
      measuring: null,
      // The code a start is refused with, or null.
      refuse: null,
      /** The engine's message of one second, with counts since the start. */
      second(counts) {
        this.channel.onmessage({ k: "status", run: this.run, inputFrames: 128, outputFrames: 128, queuedFrames: 0, ...counts });
      },
      end(reason) {
        const run = this.run;
        this.run = 0;
        if (run) this.channel.onmessage({ k: "stopped", run, reason });
      },
    };
    window.__engine = engine;
    const base = window.__TAURI__.core.invoke;
    window.__TAURI__.core.Channel = class { onmessage = null; };
    window.__TAURI__.core.invoke = async (cmd, args) => {
      if (!cmd.startsWith("audio_engine_")) return base(cmd, args);
      engine.calls.push(cmd);
      switch (cmd) {
        case "audio_engine_status":
          return computer.status;
        case "audio_engine_subscribe":
          engine.channel = args.channel;
          return 1;
        case "audio_engine_list":
          return computer.list;
        case "audio_engine_start":
          if (engine.refuse) throw engine.refuse;
          engine.run = ++engine.runs;
          return { run: engine.run, sampleRate: 44100, inputFrames: 128, outputFrames: 128 };
        case "audio_engine_measure":
          if (engine.run) throw "already-running";
          if (engine.measured) return engine.measured;
          return new Promise((_, reject) => { engine.measuring = reject; });
        default:
          engine.end("requested");
          engine.measuring?.("requested");
          engine.measuring = null;
          return null;
      }
    };
  }, { key: STORE, chosen, computer });
}

/** The same, with a song open, a track armed and the recording panel showing. */
async function desktop(page, options) {
  await stubEngine(page, options);
  // stubTauri is called above, not through openStudio, so the engine's stub
  // wraps it.
  await openStudio(page);
  const id = await addTrack(page);
  await waitForEngine(page);
  await page.locator(`.track-arm[data-track="${id}"]`).click();
  await expect.poll(() => page.evaluate(async () => !!(await import("/js/capture/inputFx.js")).inputCapture()), { timeout: 15000 }).toBe(true);
  await page.locator("#t-rec-opts").click();
  await expect(page.locator("#recPanel")).toBeVisible();
  return id;
}

/** What is heard: the browser's monitor gain (settled to 0 or 1) and whether the engine runs. */
const heard = (page) => expect.poll(() => page.evaluate(async () => {
  const gain = (await import("/js/capture/inputFx.js")).inputCapture()?.monitorNode.gain.value;
  return [gain > 0.99 ? "browser" : gain < 0.01 ? "" : "fading", window.__engine.run ? "engine" : ""].join("");
}), { timeout: 10000 });

test("nothing chosen: the browser's monitor plays and the engine is not asked for anything", async ({ page }) => {
  await desktop(page, { chosen: null });
  await page.locator("#recMonitor").check();
  await heard(page).toBe("browser");
  expect(await page.evaluate(() => window.__engine.calls)).toEqual([]);
  await expect(page.locator("#recMonitorStatus")).toBeHidden();
  await expect(page.locator("#recMonitorDelay")).not.toHaveAttribute("data-source", "native");
});

test("the engine plays alone, and the browser's monitor returns for a pedal", async ({ page }) => {
  const id = await desktop(page);
  const status = page.locator("#recMonitorStatus");
  await expect(status).toBeHidden();
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
  await expect(status).toHaveText("Low latency monitoring: Focusrite USB, 128 frames at 44.1 kHz.");
  await expect(page.locator("#recMonitorDelay")).toContainText("at least 5.8 ms late");

  const setChain = (desc) => page.evaluate(async ({ id, desc }) => {
    (await import("/js/capture/inputFx.js")).setInputChain(id, desc);
  }, { id, desc });
  await setChain({ pedals: [{ iid: "dddd", type: "delay", on: true, preset: null, p: pedalDefaults("delay", "guitar") }] });
  await heard(page).toBe("browser");
  await expect(status).toHaveText(en("rec.native.effects"));
  await setChain({ pedals: [] });
  await heard(page).toBe("engine");

  await page.locator("#recMonitor").uncheck();
  await heard(page).toBe("");
  await expect(status).toBeHidden();
});

test("a lost device brings the browser's monitor back, feedback turns Hear myself off", async ({ page }) => {
  await desktop(page);
  const status = page.locator("#recMonitorStatus");
  const box = page.locator("#recMonitor");
  await box.check();
  await heard(page).toBe("engine");
  await page.evaluate(() => window.__engine.end("device-lost"));
  await heard(page).toBe("browser");
  await expect(status).toHaveText(standIn("rec.native.lost"));
  await box.uncheck();
  await box.check();
  await heard(page).toBe("engine");
  await page.evaluate(() => window.__engine.end("feedback"));
  await heard(page).toBe("");
  await expect(box).not.toBeChecked();
  await expect(status).toHaveText(en("rec.native.feedback"));
});

test("a busy device and a sleep say what to do, and the browser's monitor stands in", async ({ page }) => {
  await desktop(page);
  const status = page.locator("#recMonitorStatus");
  const box = page.locator("#recMonitor");
  await page.evaluate(() => { window.__engine.refuse = "device-busy"; });
  await box.check();
  await expect(status).toHaveText(standIn("rec.native.busy"));
  await heard(page).toBe("browser");
  await page.evaluate(() => { window.__engine.refuse = null; });
  await box.uncheck();
  await box.check();
  await heard(page).toBe("engine");
  const starts = await count(page, "audio_engine_start");
  await page.evaluate(() => window.__engine.end("sleep"));
  await expect(status).toHaveText(standIn("rec.native.sleep"));
  await heard(page).toBe("browser");
  // It never starts again by itself.
  expect(await count(page, "audio_engine_start")).toBe(starts);
});

test("an interface that takes the browser's input with it still says why", async ({ page }) => {
  await desktop(page);
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
  await page.evaluate(async () => {
    const { inputCapture } = await import("/js/capture/inputFx.js");
    // The input cannot be opened again while the interface is away.
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__asked = 0;
    window.__replug = () => { navigator.mediaDevices.getUserMedia = real; };
    navigator.mediaDevices.getUserMedia = async () => { window.__asked += 1; throw new DOMException("gone", "NotFoundError"); };
    window.__engine.end("device-lost");
    inputCapture().track.dispatchEvent(new Event("ended"));
  });
  // No browser monitor either, so the line does not claim one.
  await expect(page.locator("#recMonitorStatus")).toHaveText(en("rec.native.lost"));
  await expect(page.locator("#recMonitor")).toBeChecked();
  // The meters run on every frame, and do not ask for the input on each.
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.__asked)).toBeLessThan(5);
  // Plugged in again: off and on brings low latency monitoring back.
  await page.evaluate(() => window.__replug());
  await page.locator("#recMonitor").uncheck();
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
});

test("crackling suggests the next buffer size", async ({ page }) => {
  await desktop(page);
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
  const status = page.locator("#recMonitorStatus");
  const hint = en("rec.native.crackling").replace("{frames}", "256");
  await page.evaluate(() => { for (const underruns of [1, 2]) window.__engine.second({ underruns }); });
  await expect(status).not.toContainText(hint);
  await page.evaluate(() => window.__engine.second({ underruns: 3 }));
  await expect(status).toContainText(hint);
  await heard(page).toBe("engine");
});

test("closing the panel with nothing armed stops the engine", async ({ page }) => {
  const id = await desktop(page);
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
  await page.keyboard.press("Escape");
  await page.locator(`.track-arm[data-track="${id}"]`).click();
  await expect.poll(() => page.evaluate(() => window.__engine.run)).toBe(0);
});

// ── Settings > Recording ──

/** Settings on the Recording tab. */
async function openRecordingTab(page) {
  await page.evaluate(async () => (await import("/js/capture/recordingSettings.js")).openRecordingSettings());
  await expect(page.locator("#setRecMic")).toBeVisible();
}
const stored = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), STORE);
const count = (page, cmd) => page.evaluate((c) => window.__engine.calls.filter((x) => x === c).length, cmd);
const label = (page, id) => page.locator(`${id} option:checked`);

test("Settings: nothing is preselected, and the choices are stored", async ({ page }) => {
  await stubEngine(page, { chosen: null });
  await openStudio(page);
  await openRecordingTab(page);
  const mode = page.locator("#setRecMonitorMode");
  const device = page.locator("#setRecMonitorDevice");
  await expect(mode).toHaveValue("browser");
  await expect(device).toBeHidden();
  // Listing loads every driver: not before it is asked for.
  expect(await count(page, "audio_engine_list")).toBe(0);

  await mode.selectOption("native");
  await expect(label(page, "#setRecMonitorMode")).toHaveText(en("settings.rec.native.mode.native"));
  await expect(device).toBeEnabled();
  await expect(device).toHaveValue("");
  await expect(device.locator("option")).toHaveText([en("settings.rec.native.pickDevice"), "Focusrite USB", "Realtek"]);
  await expect(page.locator("#setRecMonitorOutput")).toBeHidden();
  await expect(page.locator("#setRecMonitorExclusive")).toBeVisible();
  const problem = page.locator("#setRecMonitorProblem");
  await expect(problem).toHaveText(en("settings.rec.native.choose"));

  await device.selectOption("f");
  await expect(page.locator("#setRecMonitorInput")).toHaveValue("");
  await page.locator("#setRecMonitorInput").selectOption({ label: "Input 2" });
  await page.locator("#setRecMonitorChannels").selectOption({ label: "Output 3+4" });
  // This device stops at 256 frames.
  await expect(page.locator('#setRecMonitorBuffer option[value="512"]')).toBeDisabled();
  await page.locator("#setRecMonitorBuffer").selectOption("64");
  await expect(problem).toBeHidden();
  await expect(page.locator("#setRecMonitorStatus")).toHaveText(en("settings.rec.native.ready"));
  expect(await stored(page)).toEqual({
    mode: "native", inputDevice: "f", outputDevice: "f", inChannel: 1, outLeft: 2, outRight: 3, frames: 64,
  });
  // Choosing opens no device.
  expect(await count(page, "audio_engine_start")).toBe(0);
});

test("Settings: a device that only takes 1024 frames says so", async ({ page }) => {
  await stubEngine(page, { chosen: null });
  await openStudio(page);
  await openRecordingTab(page);
  await page.locator("#setRecMonitorMode").selectOption("native");
  await page.locator("#setRecMonitorDevice").selectOption("r");
  await expect(page.locator("#setRecMonitorProblem")).toContainText("Realtek only takes a buffer of 1024 frames.");
});

test("Settings on macOS: experimental, off, and the built-in microphone never plays through the built-in speakers", async ({ page }) => {
  await stubEngine(page, { chosen: null, computer: MAC });
  await openStudio(page);
  await openRecordingTab(page);
  const mode = page.locator("#setRecMonitorMode");
  await expect(mode).toHaveValue("browser");
  await expect(mode.locator("option")).toHaveText([en("settings.rec.native.mode.browser"), en("settings.rec.native.mode.experimental")]);
  await mode.selectOption("native");
  await expect(page.locator("#setRecMonitorExclusive")).toBeHidden();
  await page.locator("#setRecMonitorDevice").selectOption("BuiltInMicrophoneDevice");
  await page.locator("#setRecMonitorOutput").selectOption("BuiltInSpeakerDevice");
  const problem = page.locator("#setRecMonitorProblem");
  await expect(problem).toHaveText(en("settings.rec.native.builtIn"));
  await page.locator("#setRecMonitorOutput").selectOption("BuiltInHeadphoneOutputDevice");
  await expect(problem).toBeHidden();
});

test("Settings shows what is heard, and a change there is heard at once", async ({ page }) => {
  await desktop(page);
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
  await openRecordingTab(page);
  await expect(page.locator("#setRecMonitorStatus")).toContainText("Focusrite USB, 128 frames at 44.1 kHz.");
  await expect(page.locator("#setRecMonitorRefresh")).toBeDisabled();
  await page.locator("#setRecMonitorMode").selectOption("browser");
  await heard(page).toBe("browser");
  await expect(page.locator("#setRecMonitorStatus")).toBeHidden();
});

test("measuring silences the monitor, and the figure shows where the delay is", async ({ page }) => {
  await desktop(page);
  const delay = page.locator("#recMonitorDelay");
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
  await expect(delay).toContainText("at least 5.8 ms late");
  const calibration = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => /latency|calibration/i.test(key)));
  const before = await calibration();

  await openRecordingTab(page);
  const measure = page.locator("#setRecMonitorMeasure");
  const result = page.locator("#setRecMonitorMeasured");
  await expect(measure).toBeEnabled();
  await expect(result).toBeHidden();
  // Left open first: nothing may play into the cable while it runs.
  await page.evaluate(() => { window.__engine.held = window.__engine.measured; window.__engine.measured = null; });
  await measure.click();
  await expect(result).toHaveText(en("settings.rec.native.measure.running"));
  await heard(page).toBe("");
  await expect(measure).toBeDisabled();
  await expect(page.locator("#setRecMonitorBuffer")).toBeDisabled();
  await expect(page.locator("#setRecCalibrate")).toBeDisabled();
  // Another tab ends it, and the monitor is back.
  await page.locator('.settings-tab[data-tab="export"]').click();
  await heard(page).toBe("engine");
  await page.locator('.settings-tab[data-tab="recording"]').click();
  await expect(result).toBeHidden();

  await page.evaluate(() => { window.__engine.measured = window.__engine.held; });
  await expect(measure).toBeEnabled();
  await measure.click();
  await expect(result).toContainText("Measured: 17 ms at 128 frames and 44.1 kHz (from 16.9 to 17.3 ms).");
  await heard(page).toBe("engine");
  await expect(page.locator("#setRecMonitorStatus")).toContainText("about 17 ms late");
  await expect(delay).toContainText("about 17 ms late");
  // The latency takes are placed with is another figure.
  expect(await calibration()).toEqual(before);
});

test("a measure without a cable says so and stores nothing", async ({ page }) => {
  await stubEngine(page);
  await openStudio(page);
  await openRecordingTab(page);
  await page.evaluate(() => Object.assign(window.__engine.measured, { heard: 0, medianMs: null, minMs: null, maxMs: null }));
  const measure = page.locator("#setRecMonitorMeasure");
  await expect(measure).toBeEnabled();
  await measure.click();
  await expect(page.locator("#setRecMonitorMeasured")).toHaveText(en("settings.rec.native.measure.nothing"));
  expect(await page.evaluate(() => localStorage.getItem("stemdeck:capture:nativeMonitorMeasured"))).toBeNull();
  // Without an input there is nothing to measure.
  await page.locator("#setRecMonitorInput").selectOption("");
  await expect(measure).toBeDisabled();
});

test("a build without the engine, and a browser, have no such settings", async ({ page }) => {
  await stubEngine(page, { chosen: null, computer: { status: { available: false, backend: null, error: "no-backend" }, list: null } });
  await openStudio(page);
  await openRecordingTab(page);
  await expect.poll(() => count(page, "audio_engine_status")).toBe(1);
  await expect(page.locator("#setRecMonitorMode")).toBeHidden();
});
