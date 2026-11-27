// DJ Mode's Queue under the decks (static/js/dj/djQueue.js): songs come from
// the side library by a drag or its Queue button, move by a drag or Alt and
// the arrows, leave by X or Delete, are each in once, and the Queue is kept
// on the server (GET and PUT /api/dj/queue).

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();
const queued = (page) => dj(page, ".dj-qbox-table tbody tr").evaluateAll((rs) => rs.map((r) => r.dataset.id));
const stored = async (request) => (await (await request.get("/api/dj/queue")).json()).songs;

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, JOB_ID)).toBeVisible();
}

test.describe("DJ Mode's Queue", () => {
  test.beforeEach(async ({ request }) => {
    await request.put("/api/dj/queue", { data: { songs: [] } });
  });
  test.afterEach(async ({ request }) => {
    await request.put("/api/dj/queue", { data: { songs: [] } });
  });

  test("songs come in by the Queue button and by a drag, in place, each once", async ({ page, request }) => {
    await openDj(page);
    await expect(dj(page, ".dj-qbox-empty")).toBeVisible();
    await row(page, JOB_ID).locator(".cat-deck-queue").click();
    await row(page, SIBLING_JOB_ID).locator(".cat-deck-queue").click();
    expect(await queued(page)).toEqual([JOB_ID, SIBLING_JOB_ID]);
    // Dropped above the first row: it goes first.
    await row(page, MP3_JOB_ID).dragTo(dj(page, `.dj-qbox-table tbody tr[data-id="${JOB_ID}"]`), { targetPosition: { x: 20, y: 4 } });
    expect(await queued(page)).toEqual([MP3_JOB_ID, JOB_ID, SIBLING_JOB_ID]);
    // Added again: moved, not doubled (as Karaoke's queue does).
    await row(page, MP3_JOB_ID).locator(".cat-deck-queue").click();
    expect(await queued(page)).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID]);
    await expect.poll(() => stored(request)).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID]);
    await expect(dj(page, ".dj-qbox-count")).toHaveText("3");
  });

  test("rows move by a drag and by Alt and the arrows, leave by X and Delete, and the Queue survives a reload", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID] } });
    await openDj(page);
    await expect.poll(() => queued(page)).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID]);
    const r = (id) => dj(page, `.dj-qbox-table tbody tr[data-id="${id}"]`);
    await r(MP3_JOB_ID).focus();
    await page.keyboard.press("Alt+ArrowUp");
    expect(await queued(page)).toEqual([JOB_ID, MP3_JOB_ID, SIBLING_JOB_ID]);
    await expect(r(MP3_JOB_ID)).toBeFocused();
    await r(SIBLING_JOB_ID).dragTo(r(JOB_ID), { targetPosition: { x: 20, y: 4 } });
    expect(await queued(page)).toEqual([SIBLING_JOB_ID, JOB_ID, MP3_JOB_ID]);
    await r(JOB_ID).locator(".dj-qbox-remove").click();
    expect(await queued(page)).toEqual([SIBLING_JOB_ID, MP3_JOB_ID]);
    await r(MP3_JOB_ID).focus();
    await page.keyboard.press("Delete");
    expect(await queued(page)).toEqual([SIBLING_JOB_ID]);
    // Delete took it out of the Queue, not the song to the Trash.
    await expect(row(page, MP3_JOB_ID)).toBeVisible();
    await expect.poll(() => stored(request)).toEqual([SIBLING_JOB_ID]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await chooseMode(page, "dj");
    await expect.poll(() => queued(page)).toEqual([SIBLING_JOB_ID]);
  });

  test("each row has its cover, title, BPM, Goes with and A and B; A loads it, and it stays queued", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID] } });
    await openDj(page);
    await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
    const r = dj(page, `.dj-qbox-table tbody tr[data-id="${SIBLING_JOB_ID}"]`);
    await expect(r.locator(".dj-cover")).toHaveCount(1);
    await expect(r.locator(".dj-songs-title")).toHaveText("E2E Fixture Track (again)");
    await expect(r.locator(".is-bpm")).not.toHaveText("");
    await expect(r.locator(".dj-goes")).toHaveCount(1);
    await r.locator('.dj-load-btn[data-deck="A"]').click();
    await page.waitForFunction((id) => window.__dj.decksDebug()?.decks.A.track?.id === id && !window.__dj.decksDebug().decks.A.loading, SIBLING_JOB_ID);
    await expect(r.locator(".dj-goes")).toHaveText("On A");
    await r.locator('.dj-load-btn[data-deck="B"]').click();
    await expect(r.locator(".dj-goes")).toHaveText("On A and B");
    expect(await queued(page)).toEqual([SIBLING_JOB_ID]);
    // Every song in the Queue is on a deck: Auto-mix says it has none to blend in.
    await expect(dj(page, ".dj-qbox-next")).not.toHaveText("");
  });

  test("a song put in the Trash from the library leaves the Queue, and Auto-mix does not offer it", async ({ page, request }) => {
    // DJ Mode reads its own copy of the library when it opens, and the
    // Queue read its songs from that copy: a song put in the Trash stayed in
    // the Queue, and Auto-mix named it next and would play it.
    await request.put("/api/dj/queue", { data: { songs: [MP3_JOB_ID, SIBLING_JOB_ID] } });
    await openDj(page);
    await expect.poll(() => queued(page)).toEqual([MP3_JOB_ID, SIBLING_JOB_ID]);
    await dj(page, ".dj-auto-switch").click();
    await expect(dj(page, ".dj-qbox-next")).toContainText("E2E MP3 Track");
    try {
      await row(page, MP3_JOB_ID).focus();
      await page.keyboard.press("Delete");
      await expect(row(page, MP3_JOB_ID)).toHaveCount(0);
      await expect.poll(() => queued(page)).toEqual([SIBLING_JOB_ID]);
      await expect(dj(page, ".dj-qbox-next")).toContainText("E2E Fixture Track (again)");
    } finally {
      await request.post(`/api/jobs/${MP3_JOB_ID}/restore`);
    }
  });

  test("a Queue row keeps the focus when a deck's tempo changes its rows", async ({ page, request }) => {
    // The rows show how each song goes with the decks, so they are made
    // again when a deck's tempo moves (a fader, the lock, Auto-mix): the
    // row in focus went with them, and the keys stopped working there.
    await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID, MP3_JOB_ID] } });
    await openDj(page);
    await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
    await row(page, JOB_ID).locator('.cat-deck-load[data-deck="A"]').click();
    await page.waitForFunction(() => { const d = window.__dj.decksDebug()?.decks.A; return !!d?.track && !d.loading; });
    await expect.poll(() => queued(page)).toEqual([SIBLING_JOB_ID, MP3_JOB_ID]);
    const first = dj(page, `.dj-qbox-table tbody tr[data-id="${SIBLING_JOB_ID}"]`);
    await first.focus();
    await page.evaluate(() => {
      const s = document.querySelector("#djMode .dj-deck.dj-side-a .dj-fader-tall");
      s.value = "3";
      s.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect(dj(page, `.dj-qbox-table tbody tr[data-id="${SIBLING_JOB_ID}"]`)).toBeFocused();
    await page.keyboard.press("Alt+ArrowDown");
    expect(await queued(page)).toEqual([MP3_JOB_ID, SIBLING_JOB_ID]);
  });

  test("two tabs adding to the Queue keep both songs", async ({ page, context, request }) => {
    // Each tab saved its whole list: the tab that saved last put back a
    // Queue without the other tab's song.
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID] } });
    const other = await context.newPage();
    for (const p of [page, other]) {
      await openDj(p);
      await expect.poll(() => queued(p)).toEqual([JOB_ID]);
    }
    await row(page, SIBLING_JOB_ID).locator(".cat-deck-queue").click();
    await expect.poll(() => stored(request)).toEqual([JOB_ID, SIBLING_JOB_ID]);
    // The other tab still shows the Queue it read, and adds its own song.
    expect(await queued(other)).toEqual([JOB_ID]);
    await row(other, MP3_JOB_ID).locator(".cat-deck-queue").click();
    await expect.poll(() => stored(request)).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID]);
    // It shows what was saved: both songs.
    await expect.poll(() => queued(other)).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID]);
    // And a removal in the first tab, which has not seen the MP3, keeps it.
    await dj(page, `.dj-qbox-table tbody tr[data-id="${JOB_ID}"] .dj-qbox-remove`).click();
    await expect.poll(() => stored(request)).toEqual([SIBLING_JOB_ID, MP3_JOB_ID]);
    await other.close();
  });

  test("a song put in the Trash elsewhere does not stop the Queue being saved", async ({ page, request }) => {
    // The page holds a song another tab (or the phone) has since put in the
    // Trash. Every save naming it was refused whole, so the server kept the
    // old Queue and the rest of the visit's changes were lost.
    await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID, MP3_JOB_ID, JOB_ID] } });
    await openDj(page);
    await expect.poll(() => queued(page)).toEqual([SIBLING_JOB_ID, MP3_JOB_ID, JOB_ID]);
    try {
      expect((await request.post(`/api/jobs/${MP3_JOB_ID}/trash`)).ok()).toBe(true);
      await dj(page, `.dj-qbox-table tbody tr[data-id="${SIBLING_JOB_ID}"] .dj-qbox-remove`).click();
      await expect.poll(() => stored(request)).toEqual([JOB_ID]);
      // And the next save no longer names it.
      await row(page, SIBLING_JOB_ID).locator(".cat-deck-queue").click();
      await expect.poll(() => stored(request)).toEqual([JOB_ID, SIBLING_JOB_ID]);
    } finally {
      await request.post(`/api/jobs/${MP3_JOB_ID}/restore`);
    }
  });
});
