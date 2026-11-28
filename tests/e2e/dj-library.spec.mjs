// The side library as DJ Mode's crate (static/js/catalog.js, dj/djLibrary.js):
// A and B on each row, Enter, a click that never opens the studio, a drop on
// a deck, the same song on both decks, the Fits tag and its sort, and
// nothing of it left in the other modes.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode, leaveModeView } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, JOB_ID)).toBeVisible();
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
  await page.evaluate(() => {
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "22";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const loaded = (page, L, id) => page.waitForFunction(([deck, job]) => {
  const d = window.__dj.decksDebug()?.decks[deck];
  return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
}, [L, id], { timeout: 20000 });

const studioSong = (page) => page.evaluate(async () => (await import("/js/catalog.js")).getCurrentTrackInfo()?.id ?? null);

test.describe("DJ Mode's side library", () => {
  test("A and B load a row on that deck, and are in sight without a hover", async ({ page }) => {
    await openDj(page);
    const a = row(page, JOB_ID).locator('.cat-deck-load[data-deck="A"]');
    await expect(a).toBeVisible();
    expect(Number(await a.evaluate((n) => getComputedStyle(n.closest(".cat-actions")).opacity))).toBe(1);
    await a.click();
    await loaded(page, "A", JOB_ID);
    await row(page, MP3_JOB_ID).locator('.cat-deck-load[data-deck="B"]').click();
    await loaded(page, "B", MP3_JOB_ID);
    await expect(row(page, JOB_ID).locator(".cat-ondeck")).toHaveText("On A");
    await expect(row(page, MP3_JOB_ID).locator(".cat-ondeck")).toHaveText("On B");
    expect(await studioSong(page)).toBeNull();
  });

  test("a click on a row never opens the studio; Enter loads it on the deck used last, A at first", async ({ page }) => {
    await openDj(page);
    await row(page, SIBLING_JOB_ID).click();
    await expect(row(page, SIBLING_JOB_ID)).toBeFocused();
    await page.waitForTimeout(500);
    expect(await studioSong(page)).toBeNull();
    await page.keyboard.press("Enter");
    await loaded(page, "A", SIBLING_JOB_ID);
    // A click on deck B makes it the deck used last.
    await dj(page, ".dj-deck.dj-side-b .dj-deck-head").click();
    await row(page, JOB_ID).click();
    await page.keyboard.press("Enter");
    await loaded(page, "B", JOB_ID);
    expect(await studioSong(page)).toBeNull();
    // Space on a row does not play the studio's song under DJ Mode.
    await row(page, JOB_ID).focus();
    await page.keyboard.press("Space");
    expect(await page.evaluate(async () => (await import("/js/transport.js")).transport()?.isPlaying?.() ?? false)).toBe(false);
  });

  test("a row dropped on a deck loads there, and the deck lights while it is held over it", async ({ page }) => {
    await openDj(page);
    const deckB = dj(page, ".dj-deck.dj-side-b");
    await row(page, MP3_JOB_ID).dragTo(deckB);
    await loaded(page, "B", MP3_JOB_ID);
    await expect(deckB).not.toHaveClass(/is-drop/);
    expect(await page.evaluate(() => window.__dj.decksDebug().lastDeck())).toBe("B");
    await row(page, JOB_ID).dragTo(dj(page, ".dj-deck.dj-side-a"));
    await loaded(page, "A", JOB_ID);
  });

  test("the same song on both decks: On A and B, one decoded copy, and each deck its own place", async ({ page }) => {
    await openDj(page);
    for (const L of ["A", "B"]) {
      await row(page, MP3_JOB_ID).locator(`.cat-deck-load[data-deck="${L}"]`).click();
      await loaded(page, L, MP3_JOB_ID);
    }
    await expect(row(page, MP3_JOB_ID).locator(".cat-ondeck")).toHaveText("On A and B");
    const mem = await page.evaluate(() => {
      const { decks } = window.__dj.decksDebug();
      return { a: decks.A.engine.memoryBytes(), b: decks.B.engine.memoryBytes(), kept: decks.A.engine.sharedAudio().bytes };
    });
    expect(mem.a).toBeGreaterThan(0);
    // One copy kept for both.
    expect(mem.kept).toBe(mem.a);
    expect(mem.b).toBe(mem.a);
    // Both play, apart; then B takes another song and A plays on.
    await page.evaluate(() => {
      const { decks } = window.__dj.decksDebug();
      decks.A.engine.seek(0.2);
      decks.B.engine.seek(1.4);
      decks.A.engine.play();
      decks.B.engine.play();
    });
    await page.waitForTimeout(500);
    const apart = await page.evaluate(() => {
      const { decks } = window.__dj.decksDebug();
      return decks.B.engine.getPosition() - decks.A.engine.getPosition();
    });
    expect(apart).toBeGreaterThan(1);
    const before = await page.evaluate(() => window.__dj.decksDebug().decks.A.engine.getPosition());
    await row(page, JOB_ID).locator('.cat-deck-load[data-deck="B"]').click();
    await loaded(page, "B", JOB_ID);
    await page.waitForTimeout(300);
    const a = await page.evaluate(() => {
      const e = window.__dj.decksDebug().decks.A.engine;
      return { playing: e.isPlaying(), pos: e.getPosition(), bytes: e.memoryBytes(), queued: e.debug().queued };
    });
    expect(a.playing).toBe(true);
    expect(a.pos).toBeGreaterThan(before);
    expect(a.bytes).toBe(mem.a);
    expect(a.queued).toBeGreaterThan(0);
  });

  test("Fits the decks sorts the library by fit, and the sort is gone outside DJ Mode", async ({ page }) => {
    await openDj(page);
    const sort = page.locator("#catalogDeckSortSelect");
    await expect(sort).toBeVisible();
    await row(page, JOB_ID).locator('.cat-deck-load[data-deck="A"]').click();
    await loaded(page, "A", JOB_ID);
    await sort.selectOption("fits");
    // The song on a deck goes last.
    const ids = await page.locator('#catalogList .folder[data-id="f-unsorted"] .cat-item.deck-row').evaluateAll((rs) => rs.map((r) => r.dataset.id));
    expect(ids.at(-1)).toBe(JOB_ID);
    // A tag only where the rule says so.
    const tags = await page.locator('#catalogList .folder[data-id="f-unsorted"] .cat-item.deck-row').evaluateAll((rs) => rs.map((r) => [r.dataset.id, !r.querySelector(".cat-fits").hidden]));
    const want = await page.evaluate(async (list) => {
      const { decks } = window.__dj.decksDebug();
      const { fitOf } = await import("/js/dj/djFit.js");
      const { dj: store } = await import("/js/dj/djStore.js");
      const A = { track: decks.A.track, bpm: decks.A.grid?.bpm || decks.A.track.bpm, key: decks.A.track.key };
      return list.map(([id]) => [id, !!fitOf(store.library.find((t) => t.id === id), A, null, id === decks.A.track.id)?.fits]);
    }, tags);
    expect(tags).toEqual(want);
    await leaveModeView(page);
    await expect(page.locator("#catalogDeckSort")).toBeHidden();
    await expect(page.locator("#catalogList .cat-deck-load, #catalogList .cat-fits, #catalogList .cat-ondeck")).toHaveCount(0);
    // Practice again: a click opens the song in the studio, as it always has.
    await page.locator(`#catalogList .cat-item[data-id="${JOB_ID}"]`).first().click();
    await expect.poll(() => studioSong(page)).toBe(JOB_ID);
  });
});
