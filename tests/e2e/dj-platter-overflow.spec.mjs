// DJ Mode's turning disc must never widen the decks (#1214). The disc is a square box
// turned every frame (djDecks.js spinDisc), and a turned box counts in its
// parent's scrollable overflow by its bounding box: up to 1.41 times its width
// at 45 degrees. Measured before the fix, at 1024 x 768 with a song playing
// on deck B: #djView-decks grew 2 to 9 px wider than its box about twice a
// second, so a horizontal scrollbar came and went under the decks, and the
// deck B card reached 25 px past its own width at 45 degrees. The disc
// now turns inside a round well that clips it (dj.css .dj-platter-well).
//
// Two checks: every frame over more than a full turn while the deck plays,
// and each disc held at 45 degrees, its widest, once the deck has stopped.
// Each deck card is checked as well as the view: its padding is narrower
// than the turned corners, so the card shows the overflow at any window size.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

test.use({ viewport: { width: 1024, height: 768 } });

const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();
const dj = (page, sel) => page.locator(`#djMode ${sel}`);

async function openWithB(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, JOB_ID)).toBeVisible();
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
  // Quiet: the master low on its fader.
  await page.evaluate(() => {
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "22";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await row(page, JOB_ID).locator('.cat-deck-load[data-deck="B"]').click();
  await page.waitForFunction((job) => {
    const d = window.__dj.decksDebug()?.decks.B;
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, JOB_ID, { timeout: 20000 });
}

/** How far the decks view and each deck card reach past their own width, in px. */
const overflow = (page) => page.evaluate(() => {
  const over = (el) => el.scrollWidth - el.clientWidth;
  return {
    decks: over(document.getElementById("djView-decks")),
    a: over(document.querySelector("#djMode .dj-deck.dj-side-a")),
    b: over(document.querySelector("#djMode .dj-deck.dj-side-b")),
  };
});

test("the turning disc never widens the decks, at any angle", async ({ page }) => {
  await openWithB(page);
  expect(await overflow(page)).toEqual({ decks: 0, a: 0, b: 0 });

  await dj(page, ".dj-deck.dj-side-b .dj-pad-play").click();
  await expect(dj(page, ".dj-deck.dj-side-b .dj-platter")).toHaveClass(/is-playing/);
  // Every frame for 2.2 s: more than a full turn at 33 1/3 rpm (1.8 s), so
  // the disc passes 45 degrees and its three twins.
  const run = await page.evaluate(() => new Promise((resolve) => {
    const view = document.getElementById("djView-decks");
    const card = document.querySelector("#djMode .dj-deck.dj-side-b");
    const disc = card.querySelector(".dj-platter-disc");
    const angles = new Set();
    let decks = 0;
    let deck = 0;
    const t0 = performance.now();
    const step = () => {
      decks = Math.max(decks, view.scrollWidth - view.clientWidth);
      deck = Math.max(deck, card.scrollWidth - card.clientWidth);
      angles.add(disc.style.transform);
      if (performance.now() - t0 < 2200) requestAnimationFrame(step);
      else resolve({ decks, deck, angles: angles.size });
    };
    requestAnimationFrame(step);
  }));
  test.info().annotations.push({ type: "measured", description: `while playing: decks ${run.decks} px, deck B ${run.deck} px past their width, ${run.angles} angles drawn` });
  // It did turn: a new angle nearly every frame.
  expect(run.angles).toBeGreaterThan(20);
  expect(run.decks).toBe(0);
  expect(run.deck).toBe(0);

  // Stopped, and once the disc has run down it is no longer written to:
  // hold both discs at 45 degrees, where a turned square is widest.
  await dj(page, ".dj-deck.dj-side-b .dj-pad-play").click();
  await expect(dj(page, ".dj-deck.dj-side-b .dj-platter")).not.toHaveClass(/is-playing/);
  await page.waitForTimeout(1200);
  await page.evaluate(() => {
    for (const disc of document.querySelectorAll("#djMode .dj-platter-disc")) disc.style.transform = "rotate(45deg)";
  });
  const held = await overflow(page);
  test.info().annotations.push({ type: "measured", description: `at 45 degrees: ${JSON.stringify(held)}` });
  expect(held).toEqual({ decks: 0, a: 0, b: 0 });
  // The golden ring stays outside the clip, so its glow is not cut.
  expect(await page.evaluate(() => !!document.querySelector("#djMode .dj-deck.dj-side-b .dj-platter > .dj-platter-ring"))).toBe(true);
});

// Pro's stem cards and effect panel (#1218, #1219, #1220) at the narrowest
// window the desktop app allows (1024, one deck a row, about 590 px wide),
// at 1300 (two decks a row, the narrowest a deck gets: about 426 px, where
// the cards go two a row and the panel wraps), and at 1920.
test("Pro's stem cards and effect panel fit inside the deck at every width", async ({ page }) => {
  await openWithB(page);
  await row(page, JOB_ID).locator('.cat-deck-load[data-deck="A"]').click();
  await page.waitForFunction((job) => {
    const d = window.__dj.decksDebug()?.decks.A;
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, JOB_ID, { timeout: 20000 });
  await dj(page, ".dj-level-pro").click();
  // The longest state: a muted card, a solo, and an effect on two stems.
  await dj(page, '.dj-deck.dj-side-a .dj-stem-mute[data-part="other"]').click();
  await dj(page, '.dj-deck.dj-side-a .dj-stem-solo[data-part="bass"]').click();
  await dj(page, '.dj-deck.dj-side-a .dj-stem-fx[data-part="vocals"]').click();
  await dj(page, '.dj-deck.dj-side-a .dj-stem-fx[data-part="drums"]').click();
  await expect(dj(page, ".dj-deck.dj-side-a .dj-fx-summary")).toHaveText("Echo on Vocals and Drums");
  for (const size of [{ width: 1024, height: 768 }, { width: 1300, height: 800 }, { width: 1920, height: 1080 }]) {
    await page.setViewportSize(size);
    await page.waitForTimeout(200);
    const fit = await page.evaluate(() => {
      const out = { outside: [], clipped: [], widths: [] };
      for (const deck of document.querySelectorAll("#djMode .dj-deck")) {
        const r = deck.getBoundingClientRect();
        out.widths.push(Math.round(r.width));
        for (const c of deck.querySelectorAll(".dj-deck-stems *, .dj-deck-fx *")) {
          const q = c.getBoundingClientRect();
          if (q.width && (q.left < r.left - 0.5 || q.right > r.right + 0.5)) out.outside.push(c.className);
        }
        // No label cut short inside its own box either.
        for (const b of deck.querySelectorAll(".dj-stem-btn, .dj-stem-fx, .dj-stem-card-name, .dj-fx-pick, .dj-fx-beat, .dj-fx-on, .dj-fx-summary, .dj-sec-hint")) {
          if (b.scrollWidth > b.clientWidth + 0.5) out.clipped.push(b.className);
        }
      }
      return out;
    });
    test.info().annotations.push({ type: "measured", description: `${size.width} x ${size.height}: decks ${fit.widths.join(" and ")} px wide` });
    expect(await overflow(page)).toEqual({ decks: 0, a: 0, b: 0 });
    expect(fit.outside).toEqual([]);
    expect(fit.clipped).toEqual([]);
  }
});
