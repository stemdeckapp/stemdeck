// The desktop app's MIDI bridge as the page sees it (#1151, #1152), through
// stubTauriMidi. No Rust runs here: the bridge's own tests are cargo tests.
import { expect, test } from "@playwright/test";
import { openStudio, stubTauri, stubTauriMidi } from "./helpers.mjs";
import { button, deviceDoc, lane, resetControllers, seedControllers, storedControllers } from "./controller-helpers.mjs";

const PORT = "\\\\?\\usb#vid_0944&pid_0117#midi";

async function open(page, request, bindings) {
  await seedControllers(request, deviceDoc(bindings, { seenIds: { winmm: [PORT] } }));
  await stubTauri(page);
  await stubTauriMidi(page);
  await page.addInitScript((p) => {
    window.__tmidi.lastPorts = { k: "ports", inputs: [{ id: p, name: "nanoKONTROL2" }], outputs: [{ id: "out-1", name: "nanoKONTROL2" }] };
  }, PORT);
  // stubTauri is called here, not through openStudio, so stubTauriMidi's
  // script runs after it and extends the same window.__TAURI__.
  await openStudio(page);
  await page.waitForFunction((p) => window.__tmidi.opened.has(p), PORT);
}

test.describe("controller in the desktop app", () => {
  test.afterEach(async ({ request }) => {
    await resetControllers(request);
  });

  test("the same core flow through the bridge", async ({ page, request }) => {
    await open(page, request, [button("studio.lane.vocals.mute", 36)]);
    const calls = await page.evaluate(() => window.__tmidi.calls.map((c) => c.cmd));
    expect(calls).toContain("midi_io_subscribe");
    expect(calls.some((c) => c.startsWith("request"))).toBe(false);
    await page.evaluate((p) => window.__tmidi.message(p, [0x90, 36, 127]), PORT);
    await page.evaluate((p) => window.__tmidi.message(p, [0x90, 36, 0]), PORT);
    await expect.poll(async () => (await lane(page, "vocals")).muted).toBe(true);
  });

  test("a reload starts a new session", async ({ page, request }) => {
    await open(page, request, [button("studio.lane.vocals.mute", 36)]);
    const first = await page.evaluate(() => window.__tmidi.session);
    expect(first).toBe(1);
    await page.reload();
    await page.waitForFunction((p) => window.__tmidi?.opened?.has(p), PORT);
    // stubTauriMidi lives in the page, so a reload starts its count again:
    // what matters is that the new page subscribed before it opened anything.
    const order = await page.evaluate(() => window.__tmidi.calls.map((c) => c.cmd));
    expect(order.indexOf("midi_io_subscribe")).toBeLessThan(order.indexOf("midi_io_open_input"));
    const doc = await storedControllers(request);
    expect(doc.devices.d_e2e000.match.seenIds.winmm).toContain(PORT);
  });

  test("a dropped notice releases a held button", async ({ page, request }) => {
    await open(page, request, [button("studio.lane.vocals.mute", 36, "momentary")]);
    await page.evaluate((p) => window.__tmidi.message(p, [0x90, 36, 127]), PORT);
    await expect.poll(async () => (await lane(page, "vocals")).muted).toBe(true);
    await page.evaluate(() => window.__tmidi.push({ k: "dropped", n: 40 }));
    await expect.poll(async () => (await lane(page, "vocals")).muted).toBe(false);
  });

  test("Linux while MIDI is off there: nothing is subscribed", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([button("studio.lane.vocals.mute", 36)]));
    await stubTauri(page);
    await stubTauriMidi(page, { status: { available: false, backend: "alsa", error: "linux-disabled" } });
    await openStudio(page);
    await page.waitForFunction(async () => {
      const { getHub } = await import("/js/controller/controllerHub.js");
      return getHub().state().status.reason === "linux-disabled";
    });
    expect(await page.evaluate(() => window.__tmidi.calls.some((c) => c.cmd === "midi_io_subscribe"))).toBe(false);
  });
});
