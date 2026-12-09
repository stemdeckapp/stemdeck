// A MIDI controller drives the Studio mixer and transport (#1152), through the
// real Web MIDI source against a fake Web MIDI (stubWebMidi).
import { expect, test } from "@playwright/test";
import { chooseMode, leaveModeView, openStudio, stubWebMidi } from "./helpers.mjs";
import {
  DEVICE, PORT_OUT, binding, button, deviceDoc, lane, resetControllers, seedControllers, send, waitConnected,
} from "./controller-helpers.mjs";

const vocalsVolume = (extra = {}) =>
  binding("studio.lane.vocals.volume", { type: "cc", channel: 0, number: 7 }, { takeover: "jump", ...extra });

async function open(page, request, bindings) {
  await seedControllers(request, deviceDoc(bindings));
  await stubWebMidi(page, { devices: [DEVICE] });
  await openStudio(page);
  await waitConnected(page);
}

test.describe("controller in the Studio", () => {
  test.afterEach(async ({ request }) => {
    await resetControllers(request);
  });

  test("a fader moves the lane volume and its dB readout, CC 64 is 0 dB", async ({ page, request }) => {
    await open(page, request, [vocalsVolume()]);
    const readout = page.locator('.mx-row[data-stem="vocals"] .mx-val-num');
    await send(page, [0xb0, 7, 127]);
    await expect(readout).toHaveText("+6.0");
    await send(page, [0xb0, 7, 64]);
    await expect(readout).toHaveText("0.0");
    expect((await lane(page, "vocals")).volume).toBe(1);
    await send(page, [0xb0, 7, 0]);
    await expect(readout).toHaveText("-∞");
  });

  test("pickup: a far fader is ignored until it crosses the lane's level", async ({ page, request }) => {
    await open(page, request, [vocalsVolume({ takeover: "pickup" })]);
    await send(page, [0xb0, 7, 127]);
    await page.waitForTimeout(150);
    expect((await lane(page, "vocals")).volume).toBe(1);
    await expect(page.locator('.mx-row[data-stem="vocals"] .lane-knob')).toHaveClass(/ctl-ghost/);
    await send(page, [0xb0, 7, 100]);
    await send(page, [0xb0, 7, 50]);
    await expect.poll(async () => (await lane(page, "vocals")).volume).toBeLessThan(1);
    await expect(page.locator('.mx-row[data-stem="vocals"] .lane-knob')).not.toHaveClass(/ctl-ghost/);
  });

  test("Note On then Note On velocity 0 toggles mute once", async ({ page, request }) => {
    await open(page, request, [button("studio.lane.vocals.mute", 36)]);
    await send(page, [0x90, 36, 127]);
    await send(page, [0x90, 36, 0]);
    await expect(page.locator('.mx-row[data-stem="vocals"]')).toHaveClass(/muted/);
    expect((await lane(page, "vocals")).muted).toBe(true);
    await page.waitForTimeout(50);
    await send(page, [0x90, 36, 127]);
    await send(page, [0x80, 36, 0]);
    await expect(page.locator('.mx-row[data-stem="vocals"]')).not.toHaveClass(/muted/);
  });

  test("the mute light follows the lane, after a mouse change too (lit when muted)", async ({ page, request }) => {
    const fb = { type: "cc", channel: 0, number: 48, on: 127, off: 0 };
    await open(page, request, [binding("studio.lane.vocals.mute", { type: "cc", channel: 0, number: 48, encoding: "button" }, { button: { mode: "toggle-on-press" }, feedback: fb })]);
    const sent = () => page.evaluate((id) => window.__midi.sent(id).map((b) => b.join()), PORT_OUT);
    await expect.poll(sent).toContain("176,48,0");
    await send(page, [0xb0, 48, 127]);
    await expect.poll(async () => (await sent()).at(-1)).toBe("176,48,127");
    await page.locator('.mx-row[data-stem="vocals"] .mx-btn.mute').click();
    await expect.poll(async () => (await sent()).at(-1)).toBe("176,48,0");
  });

  test("Karaoke open: the controller is ignored and Karaoke's saved mix is unchanged", async ({ page, request }) => {
    await open(page, request, [vocalsVolume(), button("studio.lane.vocals.mute", 36)]);
    await chooseMode(page, "karaoke");
    await expect(page.locator("#karaoke")).toBeVisible();
    await page.waitForTimeout(400);
    const before = await page.evaluate(() => JSON.stringify(Object.entries(localStorage).sort()));
    await send(page, [0xb0, 7, 0]);
    await send(page, [0x90, 36, 127]);
    await page.waitForTimeout(600);
    const after = await page.evaluate(() => JSON.stringify(Object.entries(localStorage).sort()));
    expect(after).toBe(before);
    await leaveModeView(page);
    expect((await lane(page, "vocals")).volume).toBe(1);
    expect((await lane(page, "vocals")).muted).toBe(false);
  });

  test("DJ Mode open: the controller leaves the Studio's song under it alone", async ({ page, request }) => {
    await open(page, request, [
      button("studio.transport.play", 40, "trigger"),
      button("studio.transport.forward", 43, "trigger"),
      button("studio.lane.vocals.mute", 36),
    ]);
    const studioTime = () => page.evaluate(async () => (await import("/js/transport.js")).transport().getCurrentTime());
    const before = await studioTime();
    await chooseMode(page, "dj");
    await expect(page.locator("#djMode")).toBeVisible();
    // The forward jump has no element of its own, so only the focus rule
    // (controller/appFocus.js) can keep it off the covered song.
    await send(page, [0x90, 43, 127]);
    await send(page, [0x90, 40, 127]);
    await send(page, [0x90, 36, 127]);
    await page.waitForTimeout(400);
    expect(await studioTime()).toBe(before);
    await expect(page.locator("#t-play")).not.toHaveClass(/playing/);
    expect((await lane(page, "vocals")).muted).toBe(false);
  });

  test("a modal dialog open: the controller is ignored (D7)", async ({ page, request }) => {
    await open(page, request, [button("studio.lane.vocals.mute", 36)]);
    await page.locator("#settingsBtn").click();
    await expect(page.locator('.library-editor[role=dialog][aria-modal="true"]')).toBeVisible();
    await send(page, [0x90, 36, 127]);
    await page.waitForTimeout(200);
    expect((await lane(page, "vocals")).muted).toBe(false);
  });

  test("play, stop, loop and jumps", async ({ page, request }) => {
    await open(page, request, [
      button("studio.transport.play", 40, "trigger"),
      button("studio.transport.stop", 41, "trigger"),
      button("studio.transport.loop", 42),
      button("studio.transport.forward", 43, "trigger"),
    ]);
    await page.locator("body").click({ position: { x: 5, y: 5 } });
    await send(page, [0x90, 42, 127]);
    await expect(page.locator("#t-loop")).toHaveClass(/active/);
    await send(page, [0x90, 42, 0]);
    await page.waitForTimeout(40);
    await send(page, [0x90, 42, 127]);
    await expect(page.locator("#t-loop")).not.toHaveClass(/active/);
    await send(page, [0x90, 43, 127]);
    await expect.poll(() => page.evaluate(async () => (await import("/js/transport.js")).transport().getCurrentTime())).toBeGreaterThan(4);
    await send(page, [0x90, 40, 127]);
    await expect(page.locator("#t-play")).toHaveClass(/playing/);
    await send(page, [0x90, 41, 127]);
    await expect(page.locator("#t-play")).not.toHaveClass(/playing/);
  });
});
