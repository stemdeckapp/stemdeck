// The golden ring on both platters while the decks' tempos are aligned
// (static/js/dj/djDecks.js paintAligned, djModel.tempoAligned): on within
// 0.1 BPM, off only past 0.2, half and double time counting; a fade of its
// opacity only, none with reduced motion.
//
// Both fixture songs are 120 BPM on their grids; the speed faders move them.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();
const ev = (page, fn, arg) => page.evaluate(fn, arg);

async function openWithBoth(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, JOB_ID)).toBeVisible();
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
  for (const [L, id] of [["A", JOB_ID], ["B", MP3_JOB_ID]]) {
    await row(page, id).locator(`.cat-deck-load[data-deck="${L}"]`).click();
    await page.waitForFunction(([deck, job]) => {
      const d = window.__dj.decksDebug()?.decks[deck];
      return !!d && d.track?.id === job && !d.loading && !d.error && !!d.grid;
    }, [L, id], { timeout: 20000 });
  }
}

const setSpeed = (page, L, pct) => ev(page, ([deck, v]) => {
  const s = document.querySelector(`#djMode .dj-deck.dj-side-${deck} .dj-fader-tall`);
  s.value = String(v);
  s.dispatchEvent(new Event("input", { bubbles: true }));
}, [L.toLowerCase(), pct]);

/** Put a deck at an exact speed (a tenth of a percent is the fader's step), as the lock does. */
const setPct = (page, L, pct) => ev(page, ([deck, v]) => {
  const dbg = window.__dj.decksDebug();
  dbg.decks[deck].pct = v;
  dbg.decks[deck].engine.setRate(1 + v / 100);
  dbg.change("volume");
}, [L, pct]);

const rings = (page) => ev(page, () => [...document.querySelectorAll("#djMode .dj-platter")].map((p) => p.classList.contains("is-aligned")));
const shown = (page) => ev(page, () => [...document.querySelectorAll("#djMode .dj-deck-bpm")].map((n) => n.textContent));

test.describe("DJ Mode's golden ring", () => {
  test("off at different tempos, on after Match beat, and kept off at 0.15 apart once off", async ({ page }) => {
    await openWithBoth(page);
    // Both 120 at 0%: aligned from the start.
    await expect.poll(() => rings(page)).toEqual([true, true]);
    await setSpeed(page, "A", 4);
    await expect.poll(() => rings(page)).toEqual([false, false]);
    expect(await shown(page)).toEqual(["124.8", "120.0"]);

    // Match beat on B: B's speed takes A's tempo, and both rings come on.
    await dj(page, ".dj-deck.dj-side-b .dj-pad-sync").click();
    await expect.poll(() => rings(page)).toEqual([true, true]);
    expect(await shown(page)).toEqual(["124.8", "124.8"]);
    // It fades: opacity only, over 300 ms, on its own layer.
    const style = await ev(page, () => {
      const r = getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter-ring"));
      return { property: r.transitionProperty, duration: r.transitionDuration, willChange: r.willChange };
    });
    expect(style).toEqual({ property: "opacity", duration: "0.3s", willChange: "opacity" });
    await expect.poll(() => ev(page, () => getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-b .dj-platter-ring")).opacity)).toBe("1");

    // A back at 0% (120 against 124.8): off. Then B at +0.125%, 120.15:
    // 0.15 apart after being off, so it stays off.
    await setPct(page, "A", 0);
    await expect.poll(() => rings(page)).toEqual([false, false]);
    await setPct(page, "B", 0.125);
    // 120.15: shown as 120.1 (120.149... rounded), 0.15 from 120.0.
    await page.waitForTimeout(400);
    expect(await rings(page)).toEqual([false, false]);
    expect(await ev(page, () => window.__dj.decksDebug().aligned())).toBe(false);
    // And 0.1 apart turns it on; 0.15 then keeps it on.
    await setPct(page, "B", 0.08);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    await setPct(page, "B", 0.125);
    await page.waitForTimeout(300);
    expect(await rings(page)).toEqual([true, true]);
    // Past 0.2: off.
    await setPct(page, "B", 0.2);
    await expect.poll(() => rings(page)).toEqual([false, false]);
  });

  test("double time counts, a reset updates it, and the speed fader dragged through never makes it blink", async ({ page }) => {
    await openWithBoth(page);
    // 120 against 60: B at -50% cannot be reached by its fader, so set as the lock would.
    await setPct(page, "B", -50);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    await setPct(page, "B", 0);
    await setSpeed(page, "A", 5);
    await expect.poll(() => rings(page)).toEqual([false, false]);
    // A double-click on A's speed fader resets it to 0%: aligned again.
    await dj(page, ".dj-deck.dj-side-a .dj-fader-tall").dblclick();
    await expect.poll(() => rings(page)).toEqual([true, true]);

    // A drag through the match, a tenth of a percent at a time, both ways:
    // the ring changes as often as the rule says, never more.
    const flips = await ev(page, () => {
      const s = document.querySelector("#djMode .dj-deck.dj-side-a .dj-fader-tall");
      const p = document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter");
      let last = p.classList.contains("is-aligned");
      const n = [];
      const steps = [];
      for (let v = -1; v <= 1.0001; v += 0.1) steps.push(v);
      for (let v = 1; v >= -1.0001; v -= 0.1) steps.push(v);
      for (const v of steps) {
        s.value = v.toFixed(1);
        s.dispatchEvent(new Event("input", { bubbles: true }));
        const now = p.classList.contains("is-aligned");
        if (now !== last) n.push(`${now ? "on" : "off"}@${(Math.abs(v) < 1e-9 ? 0 : v).toFixed(1)}`);
        last = now;
      }
      return n;
    });
    // 0.1% of 120 is 0.12 BPM a step. From aligned at 0%: off at -1.0% (the
    // first step), on only at 0.0% (0.12 away is not close enough), off only
    // at 0.2% (0.24 away; 0.12 keeps it), and the same on the way back.
    expect(flips).toEqual(["off@-1.0", "on@0.0", "off@0.2", "on@0.0", "off@-0.2"]);
  });

  test("with reduced motion the ring still shows, without the fade", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWithBoth(page);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    const r = await ev(page, () => {
      const s = getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter-ring"));
      return { opacity: s.opacity, duration: s.transitionDuration };
    });
    expect(r.opacity).toBe("1");
    // variables.css takes every transition to 0.001 ms under reduced motion.
    expect(parseFloat(r.duration)).toBeLessThan(0.001);
  });
});
