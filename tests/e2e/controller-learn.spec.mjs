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

  test("a chip in the pill (no button on screen) is picked like a control", async ({ page, request }) => {
    await learnOn(page, request);
    const chip = page.locator(".ctl-learn-chip", { hasText: "Jump back 5 s" });
    await chip.click();
    await expect(chip).toHaveClass(/ctl-learn-selected/);
    await expect(page.locator(".ctl-learn-pill")).toContainText("Waiting for your controller");
    await send(page, [0x90, 41, 127]);
    await send(page, [0x80, 41, 0]);
    await expect.poll(async () => (await bindings(request))[0]?.target).toBe("studio.transport.back");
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

// #1251: in a short window the pill covered the Transport row, so Play and
// Stop could not be picked. The pill now sits in a dock the Studio is made
// shorter for; the library fold and the panel toggles work during Learn; and
// the wheel scrolls the lanes without ever reaching a fader.
test.describe("MIDI Learn in a small window", () => {
  test.afterEach(async ({ request }) => {
    await resetControllers(request);
  });

  /**
   * Every outlined control whose visible part (clipped by the boxes that
   * scroll or hide it) meets the dock, the pill or the toast. Also how many
   * controls are visible at all, so an empty screen cannot pass.
   */
  const coverage = (page) => page.evaluate(() => {
    const clipped = (n) => {
      const r = n.getBoundingClientRect();
      let a = { l: r.left, t: r.top, r: r.right, b: r.bottom };
      for (let p = n.parentElement; p; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
        const q = p.getBoundingClientRect();
        a = { l: Math.max(a.l, q.left), t: Math.max(a.t, q.top), r: Math.min(a.r, q.right), b: Math.min(a.b, q.bottom) };
      }
      a = { l: Math.max(a.l, 0), t: Math.max(a.t, 0), r: Math.min(a.r, innerWidth), b: Math.min(a.b, innerHeight) };
      return a.r - a.l >= 1 && a.b - a.t >= 1 ? a : null;
    };
    const overlays = [".ctl-learn-dock", ".ctl-learn-pill", ".ctl-toast"]
      .flatMap((sel) => [...document.querySelectorAll(sel)])
      .map((n) => n.getBoundingClientRect());
    const visible = [...document.querySelectorAll(".ctl-learn-target")]
      .map((n) => ({ id: n.dataset.ctlTarget, box: clipped(n) }))
      .filter((x) => x.box);
    const covered = visible
      .filter(({ box }) => overlays.some((o) => box.l < o.right && box.r > o.left && box.t < o.bottom && box.b > o.top))
      .map((x) => x.id);
    const dock = document.querySelector(".ctl-learn-dock")?.getBoundingClientRect();
    const studio = document.querySelector(".daw").getBoundingClientRect();
    return { covered, visible: visible.length, studioClearsDock: Boolean(dock) && studio.bottom <= dock.top + 0.5 };
  });

  const expectNothingCovered = async (page) => {
    await expect.poll(async () => (await coverage(page)).covered).toEqual([]);
    const c = await coverage(page);
    expect(c.visible).toBeGreaterThan(0);
    expect(c.studioClearsDock).toBe(true);
  };

  test("the pill covers no control, whatever it says and however wide the window", async ({ page, request }) => {
    // Wide: the footer is one short row, and a floating pill sat right on the
    // Transport row (measured: Stop, Play, the position and Loop all under it).
    await page.setViewportSize({ width: 1600, height: 800 });
    await learnOn(page, request);
    await expectNothingCovered(page);
    // The reporter's window.
    await page.setViewportSize({ width: 904, height: 407 });
    await expectNothingCovered(page);
    // The reporter's buttons, by name, on top of the generic check.
    await expect(page.locator("#t-play")).toHaveClass(/ctl-learn-target/);
    await expect(page.locator("#t-stop")).toHaveClass(/ctl-learn-target/);

    // Picking a control makes the pill say more, onto a second line.
    const before = (await page.locator(".ctl-learn-dock").boundingBox()).height;
    await page.locator("#t-play").click();
    await expect(page.locator(".ctl-learn-pill")).toContainText("Waiting for your controller");
    await expectNothingCovered(page);

    // The binding's toast joins the dock above the pill.
    await send(page, [0x90, 42, 127]);
    await send(page, [0x80, 42, 0]);
    await expect(page.locator(".ctl-toast")).toBeVisible();
    await expect.poll(async () => (await page.locator(".ctl-learn-dock").boundingBox()).height).toBeGreaterThan(before);
    await expectNothingCovered(page);

    // A narrower window wraps the pill further.
    await page.setViewportSize({ width: 640, height: 407 });
    await expectNothingCovered(page);

    // Done gives the Studio its full height back.
    await page.locator(".ctl-learn-done").click();
    await expect(page.locator(".ctl-learn-dock")).toHaveCount(0);
    const studio = await page.locator(".daw").boundingBox();
    expect(studio.height).toBe(407);
    expect(await page.evaluate(() => document.documentElement.style.getPropertyValue("--ctl-learn-h"))).toBe("");
  });

  test("the library fold and the panel toggles work during Learn; Mode does not", async ({ page, request }) => {
    await page.setViewportSize({ width: 904, height: 407 });
    await learnOn(page, request);
    const fold = page.locator("#sidebarCollapseBtn");
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("body")).toHaveClass(/ctl-learn/);
    await expectNothingCovered(page);
    await fold.click();
    await expect(fold).toHaveAttribute("aria-expanded", "true");

    const analysis = page.locator('.daw-panel-toggle[data-panel="analysis"]');
    await expect(analysis).toHaveAttribute("aria-pressed", "true");
    await analysis.click();
    await expect(analysis).toHaveAttribute("aria-pressed", "false");
    await analysis.click();
    await expect(analysis).toHaveAttribute("aria-pressed", "true");

    // Not view chrome: still taken while Learn is on.
    await page.locator("#modeBtn").click();
    await expect(page.locator("#modeBtn")).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("body")).toHaveClass(/ctl-learn/);
  });

  test("the wheel scrolls the lanes, and never moves a fader", async ({ page, request }) => {
    // Short enough that the four fixture lanes do not fit.
    await page.setViewportSize({ width: 1024, height: 560 });
    await learnOn(page, request);
    const mixer = page.locator("#mixer");
    const sizes = await mixer.evaluate((m) => ({ sh: m.scrollHeight, ch: m.clientHeight }));
    expect(sizes.sh, "the lanes must overflow for this test to mean anything").toBeGreaterThan(sizes.ch);

    // Over a lane's name, which is no control: the lanes scroll.
    await mixer.evaluate((m) => { m.scrollTop = 0; });
    const head = page.locator(".mx-row .mx-head").first();
    const hb = await head.boundingBox();
    const hx = hb.x + hb.width / 2;
    const hy = hb.y + Math.min(hb.height / 2, 8);
    expect(await page.evaluate(([x, y]) => !document.elementFromPoint(x, y)?.closest(".ctl-learn-target"), [hx, hy])).toBe(true);
    await page.mouse.move(hx, hy);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => mixer.evaluate((m) => m.scrollTop)).toBeGreaterThan(0);

    // Over a fader: no volume change and no scroll.
    const knob = fader(page, "drums");
    await knob.evaluate((k) => k.scrollIntoView({ block: "nearest" }));
    const kb = await knob.boundingBox();
    const kx = kb.x + kb.width / 2;
    const ky = kb.y + kb.height / 2;
    expect(await page.evaluate(([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest(".lane-knob")), [kx, ky])).toBe(true);
    const top = await mixer.evaluate((m) => m.scrollTop);
    await page.mouse.move(kx, ky);
    await page.mouse.wheel(0, -240);
    await page.waitForTimeout(400);
    expect((await lane(page, "drums")).volume).toBe(1);
    expect(await mixer.evaluate((m) => m.scrollTop)).toBe(top);

    // The same wheel after Learn does reach the fader, so the check above can fail.
    await page.keyboard.press("Escape");
    await expect(page.locator("body")).not.toHaveClass(/ctl-learn/);
    const kb2 = await knob.boundingBox();
    await page.mouse.move(kb2.x + kb2.width / 2, kb2.y + kb2.height / 2);
    await page.mouse.wheel(0, 240);
    await expect.poll(async () => (await lane(page, "drums")).volume).toBeLessThan(1);
  });
});
