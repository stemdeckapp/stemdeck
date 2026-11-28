// DJ Mode's knobs, faders and sliders go back to their default on a
// double-click, or on Home with focus (static/js/controlReset.js): the EQ
// knobs flat, the speed fader at 0% (1x), the volume faders, the crossfader
// centred, the headphone and master sliders. A reset does what moving the
// control there by hand does: the state, the sound and what follows it.
//
// The defaults are read from the page's own state after the reset, not
// copied here: djDecks.js DECK_DEFAULTS, djStore.js LEVEL_DEFAULTS.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const ev = (page, fn, arg) => page.evaluate(fn, arg);

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(page.locator(`#catalogList .cat-item.deck-row[data-id="${JOB_ID}"] >> visible=true`).first()).toBeVisible();
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
  // Quiet: the master low.
  await setRange(page, '.dj-hslider[data-vol="master"]', 22);
}

async function loadA(page) {
  // The row in the open folder: the same song can also be in Recently
  // played, a closed folder that comes first.
  await page.locator(`#catalogList .cat-item.deck-row[data-id="${JOB_ID}"] >> visible=true`).first().locator('.cat-deck-load[data-deck="A"]').click();
  await page.waitForFunction((job) => {
    const d = window.__dj.decksDebug()?.decks.A;
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, JOB_ID, { timeout: 20000 });
}

/** Move a range input as a hand does: its value, then its input event. */
const setRange = (page, sel, v) => ev(page, ([s, value]) => {
  const n = document.querySelector(`#djMode ${s}`);
  n.value = String(value);
  n.dispatchEvent(new Event("input", { bubbles: true }));
}, [sel, v]);

const deck = (page, L) => ev(page, (letter) => {
  const { decks, mix } = window.__dj.decksDebug();
  const d = decks[letter];
  return { pct: d.pct, rate: d.engine?.getRate() ?? null, vol: d.vol, eq: { ...d.eq }, x: mix.x };
}, L);

test.describe("DJ Mode resets", () => {
  test("the speed fader: double-click and Home go back to 0%, the tempo and the rate with it", async ({ page }) => {
    await openDj(page);
    await loadA(page);
    const speed = dj(page, ".dj-deck.dj-side-a .dj-fader-tall");
    const bpm = dj(page, ".dj-deck.dj-side-a .dj-deck-bpm");
    const atRest = await bpm.textContent();
    await setRange(page, ".dj-deck.dj-side-a .dj-fader-tall", 6);
    expect((await deck(page, "A")).rate).toBeCloseTo(1.06, 5);
    await expect(bpm).not.toHaveText(atRest);
    // A real double-click on the fader: the first click moves the thumb to
    // where it lands; the reset still leaves it at 0, not half-moved.
    await speed.dblclick();
    let a = await deck(page, "A");
    expect(a.pct).toBe(0);
    expect(a.rate).toBeCloseTo(1, 6);
    await expect(speed).toHaveValue("0");
    await expect(bpm).toHaveText(atRest);
    // Home, with focus.
    await setRange(page, ".dj-deck.dj-side-a .dj-fader-tall", -4);
    await speed.focus();
    await page.keyboard.press("Home");
    a = await deck(page, "A");
    expect(a.pct).toBe(0);
    // Not the range input's own Home (its minimum, -8).
    await expect(speed).toHaveValue("0");
    await expect(page.locator("#djMode")).toBeVisible();
  });

  test("the volume faders, the crossfader and the header sliders go back to where they start", async ({ page }) => {
    await openDj(page);
    await loadA(page);
    const start = await deck(page, "A");
    const levels = await ev(page, async () => {
      const { LEVEL_DEFAULTS } = await import("/js/dj/djStore.js");
      return { ...LEVEL_DEFAULTS };
    });

    await setRange(page, ".dj-mx-col.dj-side-a .dj-mx-strip .dj-fader", 25);
    expect((await deck(page, "A")).vol).toBeCloseTo(0.25, 6);
    await dj(page, ".dj-mx-col.dj-side-a .dj-mx-strip .dj-fader").dblclick();
    expect((await deck(page, "A")).vol).toBe(start.vol);
    await expect(dj(page, ".dj-mx-col.dj-side-a .dj-mx-strip .dj-fader")).toHaveValue(String(Math.round(start.vol * 100)));

    await setRange(page, ".dj-xf-input", -100);
    expect((await deck(page, "A")).x).toBe(-1);
    await dj(page, ".dj-xf-input").dblclick();
    expect((await deck(page, "A")).x).toBe(start.x);
    await setRange(page, ".dj-xf-input", 60);
    await dj(page, ".dj-xf-input").focus();
    await page.keyboard.press("Home");
    expect((await deck(page, "A")).x).toBe(start.x);
    const gain = await ev(page, () => window.__dj.decksDebug().mixer.crossfaderValue?.() ?? null);
    if (gain !== null) expect(gain).toBe(start.x);

    for (const prop of ["phones", "master"]) {
      const sel = `.dj-hslider[data-vol="${prop}"]`;
      await setRange(page, sel, 5);
      await dj(page, sel).dblclick();
      const now = await ev(page, async (p) => (await import("/js/dj/djStore.js")).dj[p], prop);
      expect(now).toBe(levels[prop]);
      await expect(dj(page, sel)).toHaveValue(String(Math.round(levels[prop] * 100)));
    }
  });

  test("an EQ knob: double-click and Home set it flat, and the band sounds again", async ({ page }) => {
    await openDj(page);
    await loadA(page);
    await dj(page, ".dj-level-pro").click();
    const knob = dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="mid"]');
    await knob.focus();
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowDown");
    expect((await deck(page, "A")).eq.mid).toBeLessThan(0);
    await knob.dblclick();
    expect((await deck(page, "A")).eq.mid).toBe(0);
    await expect(knob).toHaveAttribute("aria-valuenow", "0");
    for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Home");
    expect((await deck(page, "A")).eq.mid).toBe(0);
    // Home no longer kills the band: all the way down is still the arrows'.
    await expect(knob).not.toHaveAttribute("aria-valuetext", "Off");
  });
});
