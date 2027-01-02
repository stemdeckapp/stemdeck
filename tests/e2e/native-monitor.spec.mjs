// Low latency monitoring in the recording panel (static/js/capture/recordUi.js
// with nativeMonitor.js, #1451): the browser's monitor and the desktop app's
// audio engine, one heard at a time.
//
// The engine is a stub that answers the commands of
// desktop/src-tauri/src/audioengine/mod.rs; no Rust runs and nothing plays.
// The browser's side is real: its monitor gain is read from the capture graph.
//
// The feature is hidden until Settings has its controls (#1452), so every test
// but the first serves nativeMonitorModel.js with its switch on.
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

/** The desktop app with an engine, low latency monitoring chosen. */
async function desktop(page, { visible = true } = {}) {
  await stubTauri(page);
  await page.addInitScript(() => {
    localStorage.setItem("stemdeck.mode", "daw");
    localStorage.setItem("stemdeck:capture:nativeMonitor", JSON.stringify({
      mode: "native", inputDevice: "f", outputDevice: "f", inChannel: 0, outLeft: 0, outRight: 1, frames: 128,
    }));
    const engine = {
      calls: [], run: 0, runs: 0, channel: null,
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
          return { available: true, backend: "asio", error: null, running: false, buffers: [64, 128, 256, 512] };
        case "audio_engine_subscribe":
          engine.channel = args.channel;
          return 1;
        case "audio_engine_list":
          return { sameDevice: true, devices: [{ id: "f", name: "Focusrite USB ASIO", inputs: 2, outputs: 2, sampleRate: 44100 }] };
        case "audio_engine_start":
          engine.run = ++engine.runs;
          return { run: engine.run, sampleRate: 44100, inputFrames: 128, outputFrames: 128 };
        default:
          engine.end("requested");
          return null;
      }
    };
  });
  if (visible) {
    await page.route("**/js/capture/nativeMonitorModel.js*", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      const on = body.replace("NATIVE_MONITOR_VISIBLE = false", "NATIVE_MONITOR_VISIBLE = true");
      await route.fulfill({ response, body: on });
    });
  }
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

test("hidden: the browser's monitor plays and the engine is not asked for anything", async ({ page }) => {
  await desktop(page, { visible: false });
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
  await expect(status).toHaveText(en("rec.native.lost"));
  await box.uncheck();
  await box.check();
  await heard(page).toBe("engine");
  await page.evaluate(() => window.__engine.end("feedback"));
  await heard(page).toBe("");
  await expect(box).not.toBeChecked();
  await expect(status).toHaveText(en("rec.native.feedback"));
});

test("closing the panel with nothing armed stops the engine", async ({ page }) => {
  const id = await desktop(page);
  await page.locator("#recMonitor").check();
  await heard(page).toBe("engine");
  await page.keyboard.press("Escape");
  await page.locator(`.track-arm[data-track="${id}"]`).click();
  await expect.poll(() => page.evaluate(() => window.__engine.run)).toBe(0);
});
