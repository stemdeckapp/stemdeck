// Unplugging and plugging a controller back (#1152): no duplicate handlers,
// and a held button is let go when its device vanishes.
import { expect, test } from "@playwright/test";
import { openStudio, stubWebMidi } from "./helpers.mjs";
import { DEVICE, PORT_IN, button, deviceDoc, lane, resetControllers, seedControllers, send, waitConnected } from "./controller-helpers.mjs";

test.describe("controller hot-plug", () => {
  test.afterEach(async ({ request }) => {
    await resetControllers(request);
  });

  test("five reconnects later one press still toggles exactly once", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([button("studio.lane.vocals.mute", 36)]));
    await stubWebMidi(page, { devices: [DEVICE] });
    await openStudio(page);
    await waitConnected(page);
    for (let i = 0; i < 5; i += 1) {
      await page.evaluate((id) => window.__midi.disconnect(id), PORT_IN);
      await page.waitForFunction(async () => {
        const { getHub } = await import("/js/controller/controllerHub.js");
        return getHub().state().devices[0]?.connected === false;
      });
      await page.evaluate((d) => window.__midi.connect(d), DEVICE);
      await waitConnected(page);
    }
    expect(await page.evaluate((id) => window.__midi.handlers(id), PORT_IN)).toBe(1);
    expect(await send(page, [0x90, 36, 127])).toBe(1);
    await send(page, [0x80, 36, 0]);
    await expect.poll(async () => (await lane(page, "vocals")).muted).toBe(true);
  });

  test("a vanished device's held button is released", async ({ page, request }) => {
    await seedControllers(request, deviceDoc([button("studio.lane.vocals.mute", 36, "momentary")]));
    await stubWebMidi(page, { devices: [DEVICE] });
    await openStudio(page);
    await waitConnected(page);
    await send(page, [0x90, 36, 127]);
    await expect.poll(async () => (await lane(page, "vocals")).muted).toBe(true);
    await page.evaluate((id) => window.__midi.disconnect(id), PORT_IN);
    await expect.poll(async () => (await lane(page, "vocals")).muted).toBe(false);
  });
});
