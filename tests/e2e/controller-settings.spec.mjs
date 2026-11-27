// Settings > Controllers (#1153): why MIDI does not work, devices, bindings,
// export, import and Remove all, through the real pane and a fake Web MIDI.
import { expect, test } from "@playwright/test";
import { seedLibrary, stubUpdateCheck, stubWebMidi } from "./helpers.mjs";
import {
  DEVICE, DEVICE_ID, PORT_IN, binding, button, deviceDoc, resetControllers, seedControllers, storedControllers,
} from "./controller-helpers.mjs";

async function openPane(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator("#settingsBtn").click();
  await page.locator('.settings-tab[data-tab="controllers"]').click();
  await expect(page.locator(".ctl-pane")).toBeVisible();
}

const status = (page) => page.locator(".ctl-status-text");

test.describe("Settings, Controllers", () => {
  test.afterEach(async ({ request }) => {
    await resetControllers(request);
  });

  test("a plain http LAN address says it needs a secure address", async ({ page }) => {
    await stubWebMidi(page, { secure: false });
    await openPane(page);
    await expect(status(page)).toContainText("secure address");
    await expect(page.locator(".ctl-allow")).toBeHidden();
  });

  test("a browser without Web MIDI says so", async ({ page }) => {
    await page.addInitScript(() => { delete Navigator.prototype.requestMIDIAccess; delete navigator.requestMIDIAccess; });
    await openPane(page);
    await expect(status(page)).toContainText("no Web MIDI");
  });

  test("nothing asks for MIDI until Allow is pressed; a new device starts off", async ({ page, request }) => {
    await stubWebMidi(page, { devices: [DEVICE], permission: "prompt" });
    await openPane(page);
    await expect(page.locator(".ctl-allow")).toBeVisible();
    expect(await page.evaluate(() => window.__midi.requests)).toBe(0);
    await page.locator(".ctl-allow").click();
    expect(await page.evaluate(() => window.__midi.requests)).toBe(1);
    const card = page.locator(`.ctl-device[data-port-id="${PORT_IN}"]`);
    await expect(card).toContainText("nanoKONTROL2");
    await expect(card.locator(".ctl-use")).not.toBeChecked();
    expect(await page.evaluate((id) => window.__midi.handlers(id), PORT_IN)).toBe(0);
    await card.locator(".settings-switch").click();
    await expect.poll(async () => Object.values((await storedControllers(request)).devices).filter((d) => d.enabled).length).toBe(1);
    await expect.poll(() => page.evaluate((id) => window.__midi.handlers(id), PORT_IN)).toBe(1);
    await expect(page.locator(".ctl-device").first()).toContainText("Connected");
  });

  test("the bindings list names each binding, and Remove takes one away", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([
      binding("studio.lane.vocals.volume", { type: "cc", channel: 0, number: 7 }, { takeover: "pickup" }),
      button("studio.lane.vocals.mute", 36),
      binding("studio.lane.drums.volume", { type: "cc", channel: 0, number: 7 }, { takeover: "pickup" }),
      binding("dj.deck.A.play", { type: "note", channel: 0, number: 1, encoding: "button" }, { scope: "dj", button: { mode: "trigger" } }),
    ]));
    await stubWebMidi(page, { devices: [DEVICE] });
    await openPane(page);
    await page.locator(".ctl-bindings-toggle").click();
    const rows = page.locator(".ctl-binding");
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(0)).toContainText("CC 7, channel 1");
    await expect(rows.nth(0)).toContainText("Fader or knob");
    await expect(rows.nth(0)).toContainText("Same control as");
    await expect(rows.nth(1)).toContainText("Note 36, channel 1");
    await expect(rows.nth(3)).toContainText("Not available in this version");
    await rows.nth(1).locator(".ctl-binding-remove").click();
    await expect.poll(async () => (await storedControllers(request)).devices[DEVICE_ID].bindings.length).toBe(3);
    await rows.nth(0).locator(".ctl-takeover").selectOption("jump");
    await expect.poll(async () => (await storedControllers(request)).devices[DEVICE_ID].bindings[0].takeover).toBe("jump");
  });

  test("Export downloads every controller's bindings", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([button("studio.lane.vocals.mute", 36)]));
    await stubWebMidi(page, { devices: [DEVICE] });
    await openPane(page);
    const [download] = await Promise.all([page.waitForEvent("download"), page.locator(".ctl-export-all").click()]);
    expect(download.suggestedFilename()).toBe("stemdeck-controller-all.json");
  });

  test("Import with Replace and with Add to it", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([button("studio.lane.vocals.mute", 36)]));
    await stubWebMidi(page, { devices: [DEVICE] });
    await openPane(page);
    const file = {
      schema: "stemdeck.controller-mapping",
      version: 1,
      exportedBy: "StemDeck test",
      devices: [{
        name: "nanoKONTROL2",
        match: { name: "nanoKONTROL2", manufacturer: "KORG INC." },
        output: { mode: "auto", name: null },
        bindings: [
          { scope: "studio", layer: "base", target: "studio.lane.drums.mute", source: { type: "note", channel: 0, number: 37, bits: 7, encoding: "button" }, button: { mode: "toggle-on-press" }, takeover: null, invert: false, range: null, step: null, feedback: null },
          { scope: "studio", layer: "base", target: "studio.lane.bass.mute", source: { type: "note", channel: 0, number: 36, bits: 7, encoding: "button" }, button: { mode: "toggle-on-press" }, takeover: null, invert: false, range: null, step: null, feedback: null },
        ],
      }],
    };
    const payload = { name: "map.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) };
    await page.locator(".ctl-import-file").setInputFiles(payload);
    await expect(page.locator(".ctl-import-choice")).toContainText("already has a profile");
    await page.locator('.ctl-import-choice input[value="add"]').check();
    await page.locator(".ctl-import-apply").click();
    await expect(page.locator(".ctl-msg")).toContainText("Left out");
    let doc = await storedControllers(request);
    expect(doc.devices[DEVICE_ID].bindings.map((b) => b.target).sort()).toEqual(["studio.lane.drums.mute", "studio.lane.vocals.mute"]);

    await page.locator(".ctl-import-file").setInputFiles(payload);
    await page.locator('.ctl-import-choice input[value="replace"]').check();
    await page.locator(".ctl-import-apply").click();
    await expect.poll(async () => (await storedControllers(request)).devices[DEVICE_ID].bindings.length).toBe(2);
    doc = await storedControllers(request);
    expect(doc.devices[DEVICE_ID].bindings.map((b) => b.target).sort()).toEqual(["studio.lane.bass.mute", "studio.lane.drums.mute"]);
    expect(doc.devices[DEVICE_ID].match.seenIds.webmidi).toContain(PORT_IN);
  });

  test("an import that is not a controller file is refused", async ({ page }) => {
    await stubWebMidi(page, { devices: [DEVICE] });
    await openPane(page);
    await page.locator(".ctl-import-file").setInputFiles({ name: "x.json", mimeType: "application/json", buffer: Buffer.from("{nope") });
    await expect(page.locator(".ctl-msg")).toContainText("not a StemDeck controller file");
  });

  test("Remove all asks first, then removes every binding", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([button("studio.lane.vocals.mute", 36), button("studio.lane.drums.mute", 37)]));
    await stubWebMidi(page, { devices: [DEVICE] });
    await openPane(page);
    await page.locator(".ctl-remove-all").click();
    await expect(page.locator(".ctl-remove-confirm")).toBeVisible();
    await page.locator(".ctl-remove-no").click();
    expect((await storedControllers(request)).devices[DEVICE_ID].bindings.length).toBe(2);
    await page.locator(".ctl-remove-all").click();
    await page.locator(".ctl-remove-yes").click();
    await expect.poll(async () => (await storedControllers(request)).devices[DEVICE_ID].bindings.length).toBe(0);
  });

  test("Settings search finds the Controllers pane before it is built", async ({ page }) => {
    await seedLibrary(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.locator("#settingsBtn").click();
    await page.locator(".settings-search-input").fill("MIDI Learn");
    await expect(page.locator("#settingsResults")).toContainText("Start MIDI Learn");
  });
});
