// The timeline ruler in bars, and the grid lines behind the lanes (#1427).
//
// The fixture (seed.py) is 6 s at 120 BPM with one bar mark at beat 0: a bar
// every 2 s. Its twelve beats run 0 to 5.5 s, so the bar lines are at 0, 2 and
// 4 s. The mm:ss / Bars switch is in the footer's Position header and drives
// both the ruler and the position readout. The sibling job is a second song with the same grid; a route stub takes its grid
// away, or its bar marks away.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, openClickOptions, openStudio, waitForClickTrack } from "./helpers.mjs";

const BEATS_URL = `/api/jobs/${JOB_ID}/beats`;

const ui = (page) => ({
  bars: page.locator("#t-ruler-bars"),
  time: page.locator("#t-ruler-time"),
  elapsed: page.locator("#footer-time-elapsed"),
  total: page.locator("#footer-time-total"),
  labels: page.locator("#ruler-time .tick-label"),
  barLines: page.locator("#waves-grid .grid-line.bar-line"),
  timeLines: page.locator("#waves-grid"),
  grid: page.locator("#t-metro-edit"),
  done: page.locator("#bg-done"),
  canvas: page.locator("#beatgrid-canvas"),
  bpm: page.locator("#bg-bpm"),
  toolbar: page.locator("#beatgrid-toolbar"),
});

// The click track's options are left closed. At this window size they sit in a
// popover that waitForClickTrack opens by default, and an open popover covers
// the Position header, so a click on the Bars switch would land on its select.
// A spec that needs the Grid button calls openClickOptions first.
async function open(page, { tauri = false } = {}) {
  await openStudio(page, { tauri });
  await waitForClickTrack(page, { revealOptions: false });
}

const beatTimes = Array.from({ length: 12 }, (_, i) => i * 0.5);

/** Song B's grid, answered by a stub: gone (404), or beats with no bar marks. */
async function stubSiblingGrid(page, mode) {
  await page.route(`**/api/jobs/${SIBLING_JOB_ID}/beats`, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    if (mode === "none") return route.fulfill({ status: 404, json: { detail: "No beat grid" } });
    return route.fulfill({
      json: { version: 1, beats: beatTimes, bars: [], onsets: [], edited: false, bpm: 120 },
    });
  });
}

async function openSibling(page) {
  await page.locator(`.cat-item[data-id="${SIBLING_JOB_ID}"]`).first().click();
}

test("the Grid editor shows one grid: the time lines step aside while it is open", async ({ page }) => {
  await open(page, { tauri: true });
  const u = ui(page);
  await expect(u.timeLines).toBeVisible();
  await expect(u.canvas).toHaveClass(/hidden/);

  await openClickOptions(page);
  await u.grid.click();
  await expect(u.canvas).not.toHaveClass(/hidden/);
  await expect(u.timeLines).toBeHidden();

  await u.done.click();
  await expect(u.canvas).toHaveClass(/hidden/);
  await expect(u.timeLines).toBeVisible();
});

test("mm:ss is the default; the switch is a radio pair in the Position header and the zoom group is untouched", async ({ page }) => {
  await open(page);
  const u = ui(page);
  await expect(u.bars).toBeEnabled();
  await expect(u.bars).toHaveAttribute("role", "radio");
  await expect(u.bars).toHaveAttribute("aria-checked", "false");
  await expect(u.time).toHaveAttribute("aria-checked", "true");
  await expect(u.labels.first()).toHaveText("0:00");
  await expect(u.elapsed).toHaveText(/^0?0:00$/);
  await expect(u.bars).toHaveText("Bars");
  await expect(page.locator(".footer-group-position .footer-group-label #t-ruler-unit")).toHaveAttribute("role", "radiogroup");
  await expect(page.locator("#waveZoom > button")).toHaveCount(3);
});

test("Bars labels bar numbers from the grid, and off returns mm:ss", async ({ page }) => {
  await open(page);
  const u = ui(page);
  await u.bars.click();
  await expect(u.bars).toHaveAttribute("aria-checked", "true");
  await expect(u.labels).toHaveText(["1", "2", "3"]);
  // The lanes get bar lines of their own, not the clock lines.
  await expect(u.barLines).toHaveCount(3);
  // The readout follows: bar and beat over the total number of bars.
  await expect(u.elapsed).toHaveText("Bar 1 · 1");
  await expect(u.total).toHaveText("3");

  // A seek updates it. Half way along is 3 s: bar 2, beat 2 or 3.
  const ruler = page.locator("#ruler-time");
  const box = await ruler.boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2);
  await expect(u.elapsed).toHaveText(/^Bar 2 · [23]$/);

  await u.time.click();
  await expect(u.bars).toHaveAttribute("aria-checked", "false");
  await expect(u.elapsed).toHaveText(/^\d+:\d\d$/);
  await expect(u.total).toHaveText(/^0?0:06$/);
  await expect(u.labels.first()).toHaveText("0:00");
  await expect(u.barLines).toHaveCount(0);
});

test("the choice survives a reload", async ({ page }) => {
  await open(page);
  const u = ui(page);
  await u.bars.click();
  await expect(u.labels.first()).toHaveText("1");
  await page.reload();
  await open(page);
  await expect(u.bars).toHaveAttribute("aria-checked", "true");
  await expect(u.labels.first()).toHaveText("1");
});

test("a song with no grid: Bars is disabled with the reason, and the ruler is mm:ss", async ({ page }) => {
  await stubSiblingGrid(page, "none");
  await open(page);
  const u = ui(page);
  await u.bars.click();
  await expect(u.labels.first()).toHaveText("1");

  // Song A in Bars, then song B with no grid: nothing of A's bars may remain.
  await openSibling(page);
  await expect(u.bars).toBeDisabled();
  await expect(u.bars).toHaveAttribute("title", /beat grid/i);
  // The choice is kept; only what is drawn falls back.
  await expect(u.bars).toHaveAttribute("aria-checked", "true");
  await expect(u.labels.first()).toHaveText("0:00");
  await expect(u.barLines).toHaveCount(0);
  // The readout stays in mm:ss too.
  await expect(u.elapsed).toHaveText(/^\d+:\d\d$/);
});

test("a grid with no bar marks: Bars is disabled and never guesses 4/4", async ({ page }) => {
  await stubSiblingGrid(page, "no-bars");
  await open(page);
  const u = ui(page);
  await u.bars.click();
  await openSibling(page);
  await expect(u.bars).toBeDisabled();
  await expect(u.bars).toHaveAttribute("title", /bar mark/i);
  await expect(u.labels.first()).toHaveText("0:00");
  await expect(u.barLines).toHaveCount(0);
});

test.describe("an edited grid", () => {
  // The edit saves a user grid on the shared fixture; this puts the detected
  // one back so no other spec sees it.
  test.afterEach(async ({ request }) => {
    await request.delete(BEATS_URL);
  });

  test("the ruler follows a grid edited while Bars is on", async ({ page }) => {
    await open(page, { tauri: true });
    const u = ui(page);
    await u.bars.click();
    await expect(u.labels).toHaveText(["1", "2", "3"]);

    // The second bar line is at 2 s of 6: a third of the way along.
    const second = () => u.barLines.nth(1).evaluate((el) => parseFloat(el.style.left));
    expect(await second()).toBeCloseTo(100 / 3, 2);

    // 100 BPM respaces the grid to a beat every 0.6 s: bars at 0, 2.4 and
    // 4.8 s, so the second bar line moves to 40%. Same number of bars, so only
    // a ruler that is rebuilt from the edited grid shows it.
    await openClickOptions(page);
    await u.grid.click();
    await expect(u.toolbar).not.toHaveClass(/hidden/);
    await u.bpm.fill("100");
    await u.bpm.press("Enter");
    await expect.poll(second).toBeCloseTo(40, 2);
    await expect(u.labels).toHaveText(["1", "2", "3"]);
  });
});
