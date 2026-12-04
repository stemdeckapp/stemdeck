// Fixed BPM in the grid editor (#1095): a typed tempo respaces the grid, Lock
// tempo keeps the spacing while a drag or the arrow keys move the whole grid,
// and a song where detection found no grid can get one from a tempo alone.
//
// Every check reads the grid back from the server, not from the canvas: the
// point of each edit is the beats the click, the click export and the MIDI
// export will use, and those come from the saved file.
//
// The fixture (seed.py) is 6 s at 120 BPM: beats every 0.5 s from 0, onsets on
// the beats, one bar mark at beat 0.

import { test, expect } from "@playwright/test";
import { JOB_ID, openStudio, waitForClickTrack, openClickOptions } from "./helpers.mjs";

const DURATION = 6;
const BEATS_URL = `/api/jobs/${JOB_ID}/beats`;
const FIXTURE = Array.from({ length: 12 }, (_, i) => i * 0.5);

const ui = (page) => ({
  toolbar: page.locator("#beatgrid-toolbar"),
  bpm: page.locator("#bg-bpm"),
  lock: page.locator("#bg-lock"),
  snap: page.locator("#bg-snap"),
  status: page.locator("#bg-status"),
  hint: page.locator("#bg-hint"),
  undo: page.locator("#bg-undo"),
  reset: page.locator("#bg-reset"),
  add: page.locator("#bg-tool-insert"),
  del: page.locator("#bg-tool-delete"),
  barTool: page.locator("#bg-tool-bar"),
  grid: page.locator("#t-metro-edit"),
  click: page.locator("#t-metro"),
  note: page.locator("#t-metro-note"),
});

async function openGrid(page) {
  await openStudio(page, { tauri: true });
  await waitForClickTrack(page);
  await ui(page).grid.click();
  await expect(ui(page).toolbar).not.toHaveClass(/hidden/);
}

/** The saved grid's beats, once they satisfy `ok`. */
async function savedBeats(page, ok) {
  let beats = null;
  await expect.poll(async () => {
    const r = await page.request.get(BEATS_URL);
    if (!r.ok()) return `status ${r.status()}`;
    beats = (await r.json()).beats;
    return ok(beats);
  }, { timeout: 10_000 }).toBe(true);
  return beats;
}

const evenlySpaced = (beats, period) =>
  beats.length > 1 && beats.every((t, i) => i === 0 || Math.abs(t - beats[i - 1] - period) < 1e-3);
const same = (a, b) => a.length === b.length && a.every((t, i) => Math.abs(t - b[i]) < 1e-6);

/**
 * A point on the grid canvas at a time, the way the editor maps x back to a
 * time. The canvas is as tall as every lane together and scrolls inside
 * #wave-scroll, so its own middle can be below the window, where a pointer
 * reaches nothing: the point is the middle of the part that is on screen,
 * and the canvas must be what is there.
 */
async function xAt(page, seconds) {
  const box = await page.locator(".waves-column").boundingBox();
  const canvas = await page.locator("#beatgrid-canvas").boundingBox();
  const scroll = await page.locator("#wave-scroll").boundingBox();
  const top = Math.max(canvas.y, scroll.y);
  const bottom = Math.min(canvas.y + canvas.height, scroll.y + scroll.height, page.viewportSize().height);
  const at = { x: box.x + (seconds / DURATION) * box.width, y: (top + bottom) / 2, width: box.width };
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id || "", at);
  expect(hit, "the grid canvas is under the pointer").toBe("beatgrid-canvas");
  return at;
}

test.describe("grid editor tempo", () => {
  // Every test saves a user grid on the shared fixture; this puts the detected
  // one back so no other spec sees it.
  test.afterEach(async ({ request }) => {
    await request.delete(BEATS_URL);
  });

  test("a typed BPM respaces the grid, locks it, and survives a reload", async ({ page }) => {
    await openGrid(page);
    const u = ui(page);
    // Prefilled with the tempo the grid already has, and not locked: the
    // fixture has a detected grid to edit beat by beat.
    await expect(u.bpm).toHaveValue("120");
    await expect(u.lock).not.toBeChecked();

    await u.bpm.fill("100");
    await u.bpm.press("Enter");
    await expect(u.status).toContainText("100 BPM");
    await expect(u.lock).toBeChecked();
    // Locked: one beat cannot be added or removed without breaking the spacing.
    await expect(u.add).toBeDisabled();
    await expect(u.del).toBeDisabled();

    const beats = await savedBeats(page, (b) => b.length === 10 && evenlySpaced(b, 0.6));
    expect(beats[0]).toBe(0);
    const grid = await (await page.request.get(BEATS_URL)).json();
    expect(grid.edited).toBe(true);
    expect(grid.bpm).toBeCloseTo(100, 3);
    expect(grid.bars).toEqual([{ beat: 0, beats_per_bar: 4 }]);

    await openGrid(page);
    await expect(ui(page).bpm).toHaveValue("100");
  });

  test("a tempo over hand-placed bar marks asks first", async ({ page }) => {
    await openGrid(page);
    const u = ui(page);
    await u.barTool.click();
    const at = await xAt(page, 2);
    await page.mouse.click(at.x, at.y);
    await expect.poll(async () => (await (await page.request.get(BEATS_URL)).json()).bars.length).toBe(2);

    await u.bpm.fill("90");
    await u.bpm.press("Enter");
    await expect(u.status).toContainText("Press Enter in the BPM box again");
    await expect(u.bpm).toHaveClass(/armed/);
    // Nothing changed yet.
    expect(same((await (await page.request.get(BEATS_URL)).json()).beats, FIXTURE)).toBe(true);

    await u.bpm.press("Enter");
    await expect(u.status).toContainText("90 BPM");
    await savedBeats(page, (b) => evenlySpaced(b, 60 / 90));
  });

  test("Esc on an armed tempo puts the box back and changes nothing", async ({ page }) => {
    await openGrid(page);
    const u = ui(page);
    await u.barTool.click();
    const at = await xAt(page, 2);
    await page.mouse.click(at.x, at.y);
    await expect.poll(async () => (await (await page.request.get(BEATS_URL)).json()).bars.length).toBe(2);

    await u.bpm.fill("90");
    await u.bpm.press("Enter");
    await expect(u.bpm).toHaveClass(/armed/);
    await u.bpm.press("Escape");
    await expect(u.bpm).toHaveValue("120");
    await expect(u.bpm).not.toHaveClass(/armed/);
    // Esc in the box is the box's own: the editor stays open.
    await expect(u.toolbar).not.toHaveClass(/hidden/);
    expect(same((await (await page.request.get(BEATS_URL)).json()).beats, FIXTURE)).toBe(true);
  });

  test("a locked drag moves the whole grid, and Undo puts it back", async ({ page }) => {
    await openGrid(page);
    const u = ui(page);
    // Snap would pull the grabbed beat back onto an onset; the fixture's
    // onsets are its beats, so a short drag would land where it started.
    await u.snap.uncheck();
    await u.lock.check();

    const from = await xAt(page, 2);
    const by = (0.2 / DURATION) * from.width;
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + by / 2, from.y, { steps: 4 });
    await page.mouse.move(from.x + by, from.y, { steps: 4 });
    await page.mouse.up();

    const moved = await savedBeats(page, (b) => b[0] > 0.1 && evenlySpaced(b, 0.5));
    // Every beat by the same amount, the grabbed one included.
    expect(moved[0]).toBeCloseTo(0.2, 1);
    expect(moved[4]).toBeCloseTo(2.2, 1);

    await u.undo.click();
    await savedBeats(page, (b) => same(b, FIXTURE));
  });

  test("arrow keys nudge the locked grid, and a burst is one Undo step", async ({ page }) => {
    await openGrid(page);
    const u = ui(page);
    // Ticking Lock tempo leaves the focus on it, and a checkbox has no use for
    // the arrows: they nudge from there.
    await u.lock.check();
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Shift+ArrowRight");

    const nudged = await savedBeats(page, (b) => Math.abs(b[0] - 0.015) < 1e-6);
    expect(evenlySpaced(nudged, 0.5)).toBe(true);
    // The arrows moved the grid, not the playhead.
    await expect(page.locator("#t-time")).toHaveText(/^00:00\s*\//);

    // Six presses inside the burst window: one step back undoes all of them.
    await u.undo.click();
    await savedBeats(page, (b) => same(b, FIXTURE));
  });

  test("a song with no detected grid gets one from a typed tempo", async ({ page }) => {
    // Detection found nothing: the server has no grid until the first save.
    let saved = false;
    await page.route(`**${BEATS_URL}`, async (route) => {
      const method = route.request().method();
      if (method === "PATCH") saved = true;
      if (method === "DELETE") saved = false;
      if (method === "GET" && !saved) {
        await route.fulfill({ status: 404, contentType: "application/json", body: '{"detail":"No beat grid"}' });
        return;
      }
      await route.continue();
    });
    await openStudio(page, { tauri: true });
    const u = ui(page);
    // No grid: the click cannot play, but Grid stays usable to make one.
    await expect(u.grid).toBeEnabled({ timeout: 20_000 });
    await expect(u.click).toBeDisabled();
    await expect(u.note).toContainText("Press Grid to create one");
    await openClickOptions(page);
    await u.grid.click();
    await expect(u.toolbar).not.toHaveClass(/hidden/);
    await expect(u.lock).toBeChecked();
    await expect(u.bpm).toBeFocused();
    await expect(u.hint).toContainText("No beat grid yet");

    await u.bpm.fill("90");
    await u.bpm.press("Enter");
    await expect(u.status).toContainText("90 BPM");
    // The click picks the new grid up straight away.
    await expect(u.click).toBeEnabled();

    const beats = await savedBeats(page, (b) => b.length === 9 && evenlySpaced(b, 60 / 90));
    expect(beats[0]).toBe(0);
    const grid = await (await page.request.get(BEATS_URL)).json();
    expect(grid.bars).toEqual([{ beat: 0, beats_per_bar: 4 }]);

    // Reset goes back to what detection found: nothing.
    await u.reset.click();
    await expect(u.hint).toContainText("No beat grid yet");
    await expect(u.click).toBeDisabled();
    await expect(u.bpm).toHaveValue("");
  });
});
