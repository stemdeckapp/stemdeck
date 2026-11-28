// Two StemDeck tabs in one browser both hear the controller; only the one
// focused last acts (#1152, risk S10).
import { expect, test } from "@playwright/test";
import { openStudio, stubWebMidi } from "./helpers.mjs";
import { DEVICE, button, deviceDoc, lane, resetControllers, seedControllers, send, waitConnected } from "./controller-helpers.mjs";

test.describe("controller in two tabs", () => {
  test.afterEach(async ({ request }) => {
    await resetControllers(request);
  });

  test("only the focused tab acts", async ({ context, request }) => {
    await seedControllers(request, deviceDoc([button("studio.lane.vocals.mute", 36)]));
    const a = await context.newPage();
    const b = await context.newPage();
    for (const p of [a, b]) {
      await stubWebMidi(p, { devices: [DEVICE] });
      await openStudio(p);
      await waitConnected(p);
    }
    await a.bringToFront();
    await a.evaluate(() => window.dispatchEvent(new Event("focus")));
    await a.waitForTimeout(100);
    // One press reaches both pages, as one device would.
    await send(a, [0x90, 36, 127]);
    await send(b, [0x90, 36, 127]);
    await expect.poll(async () => (await lane(a, "vocals")).muted).toBe(true);
    expect((await lane(b, "vocals")).muted).toBe(false);
    const owners = await Promise.all([a, b].map((p) => p.evaluate(async () =>
      (await import("/js/controller/controllerHub.js")).getHub().state().owner)));
    expect(owners).toEqual([true, false]);
  });
});
