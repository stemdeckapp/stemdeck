// MIDI Learn (#1154): point at a control, move the hardware, done.
import { expect, test } from "@playwright/test";
import { openStudio, stubWebMidi } from "./helpers.mjs";
import {
  DEVICE, DEVICE_ID, button, deviceDoc, lane, resetControllers, seedControllers, send, storedControllers, waitConnected,
} from "./controller-helpers.mjs";

async function learnOn(page, request, bindings = []) {
  await seedControllers(request, deviceDoc(bindings));
  await stubWebMidi(page, { devices: [DEVICE] });
  await openStudio(page);
  await waitConnected(page);
  await page.locator("#ctl-indicator").click();
  await expect(page.locator("body")).toHaveClass(/ctl-learn/);
  await expect(page.locator(".ctl-learn-pill")).toBeVisible();
}

const sweep = async (page, number, values) => {
  for (const v of values) await send(page, [0xb0, number, v]);
};
const bindings = async (request) => (await storedControllers(request)).devices[DEVICE_ID].bindings;
const fader = (page, name = "vocals") => page.locator(`.mx-row[data-stem="${name}"] .lane-knob`);
const muteBtn = (page, name = "vocals") => page.locator(`.mx-row[data-stem="${name}"] .mx-btn.mute`);

test.describe("MIDI Learn", () => {
  test.afterEach(async ({ request }) => {
    await resetControllers(request);
  });

  test("click a fader, move the hardware: bound, with a toast and Undo", async ({ page, request }) => {
    await learnOn(page, request);
    await fader(page).click();
    await expect(page.locator(".ctl-learn-pill")).toContainText("Waiting for your controller");
    await sweep(page, 7, [10, 30, 50, 70, 90]);
    await expect(page.locator(".ctl-toast")).toContainText("Vocals volume now follows nanoKONTROL2, CC 7, channel 1");
    let saved = await bindings(request);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ target: "studio.lane.vocals.volume", takeover: "pickup", source: { type: "cc", number: 7, encoding: "absolute" } });
    expect((await lane(page, "vocals")).volume).toBe(1);
    await expect(page.locator(".ctl-badge")).toContainText("CC 7, channel 1");
    await page.locator(".ctl-toast-undo").click();
    await expect.poll(async () => (await bindings(request)).length).toBe(0);
  });

  test("a button on M: toggle on press with its light; clicks in Learn do not mute", async ({ page, request }) => {
    await learnOn(page, request);
    await muteBtn(page).click();
    expect((await lane(page, "vocals")).muted).toBe(false);
    await send(page, [0x90, 36, 127]);
    await send(page, [0x80, 36, 0]);
    await expect.poll(async () => (await bindings(request)).length).toBe(1);
    const [b] = await bindings(request);
    expect(b).toMatchObject({ target: "studio.lane.vocals.mute", source: { type: "note", number: 36, encoding: "button" }, button: { mode: "toggle-on-press" }, feedback: { type: "note", number: 36, on: 127, off: 0 } });
    expect((await lane(page, "vocals")).muted).toBe(false);
  });

  test("move the hardware first, then click within five seconds", async ({ page, request }) => {
    await learnOn(page, request);
    await send(page, [0x90, 40, 127]);
    await send(page, [0x80, 40, 0]);
    await expect(page.locator(".ctl-learn-pill")).toContainText("Received Note 40, channel 1 from nanoKONTROL2");
    await page.locator("#t-play").click();
    await expect.poll(async () => (await bindings(request))[0]?.target).toBe("studio.transport.play");
    await expect(page.locator("#t-play")).not.toHaveClass(/playing/);
  });

  test("a fader offered to a button says why and keeps waiting", async ({ page, request }) => {
    await learnOn(page, request);
    await muteBtn(page).click();
    await sweep(page, 7, [10, 30, 50, 70]);
    await expect(page.locator(".ctl-learn-pill")).toContainText("needs a button");
    await send(page, [0x90, 36, 127]);
    await send(page, [0x80, 36, 0]);
    await expect.poll(async () => (await bindings(request)).length).toBe(1);
  });

  test("a control already bound: Move it here, Use for both, Cancel", async ({ page, request }) => {
    await learnOn(page, request, [button("studio.lane.drums.mute", 36)]);
    const learnNote = async () => {
      await send(page, [0x90, 36, 127]);
      await send(page, [0x80, 36, 0]);
      await expect(page.locator(".ctl-learn-pill")).toContainText("already moves Drums mute");
    };
    await muteBtn(page).click();
    await learnNote();
    await page.locator(".ctl-conflict-cancel").click();
    expect((await bindings(request)).map((b) => b.target)).toEqual(["studio.lane.drums.mute"]);
    await muteBtn(page).click();
    await learnNote();
    await page.locator(".ctl-conflict-both").click();
    await expect.poll(async () => (await bindings(request)).map((b) => b.target)).toEqual(["studio.lane.drums.mute", "studio.lane.vocals.mute"]);
    await muteBtn(page, "bass").click();
    await learnNote();
    await page.locator(".ctl-conflict-move").click();
    await expect.poll(async () => (await bindings(request)).map((b) => b.target)).toEqual(["studio.lane.bass.mute"]);
  });

  test("an encoder that one direction cannot decide asks for the other way", async ({ page, request }) => {
    await learnOn(page, request);
    await fader(page).click();
    await sweep(page, 16, [1, 1, 2, 1]);
    await expect(page.locator(".ctl-learn-pill")).toContainText("Turn it the other way");
    await sweep(page, 16, [127, 127, 126]);
    await expect.poll(async () => (await bindings(request))[0]?.source.encoding).toBe("relative-twos");
  });

  test("MIDI during Learn changes nothing, and Esc leaves", async ({ page, request }) => {
    await learnOn(page, request, [button("studio.lane.vocals.mute", 36)]);
    await send(page, [0x90, 36, 127]);
    await send(page, [0x80, 36, 0]);
    await page.waitForTimeout(700);
    expect((await lane(page, "vocals")).muted).toBe(false);
    await page.keyboard.press("Escape");
    await expect(page.locator("body")).not.toHaveClass(/ctl-learn/);
    await expect(page.locator(".ctl-learn-pill")).toHaveCount(0);
    await page.waitForTimeout(50);
    await send(page, [0x90, 36, 127]);
    await expect.poll(async () => (await lane(page, "vocals")).muted).toBe(true);
  });

  test("Learn starts from Settings, Controllers too", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([]));
    await stubWebMidi(page, { devices: [DEVICE] });
    await openStudio(page);
    await page.locator("#settingsBtn").click();
    await page.locator('.settings-tab[data-tab="controllers"]').click();
    await page.locator(".ctl-learn-start").click();
    await expect(page.locator(".library-editor")).toHaveCount(0);
    await expect(page.locator("body")).toHaveClass(/ctl-learn/);
  });
});
