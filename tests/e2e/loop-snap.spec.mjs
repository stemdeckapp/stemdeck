// Snap-to-grid for loop selection (#1384): the Snap button, a drag that lands
// on the beat grid, Shift flipping it for one drag, and an unsnapped drag left
// exactly where the pointer put it.
//
// The seeded song has a 120 BPM grid (a beat every 0.5 s, 4 beats to a bar), so
// what a snapped drag lands on follows from how wide the ruler is. The spec
// asks the app which step it is using at the drag point instead of assuming one.
import { test, expect } from "@playwright/test";
import { openStudio, waitForClickTrack } from "./helpers.mjs";

test.use({ launchOptions: { args: ["--mute-audio", "--autoplay-policy=no-user-gesture-required"] } });

const DRAG_TOL_SEC = 0.05;

async function setUp(page) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await openStudio(page);
  await waitForClickTrack(page, { revealOptions: false });
  await expect(page.locator("#waveLoadingOverlay")).toBeHidden();
  await page.evaluate(() => document.activeElement?.blur());
}

async function loopBounds(page) {
  return page.evaluate(async () => {
    const s = await import("/js/state.js");
    return { start: s.loopStart, end: s.loopEnd };
  });
}

// A press inside an existing loop region moves that region (wireLoopRegionAdjust),
// it does not start a new selection. A test that drags the same span twice has
// to clear the first loop, or the second drag slides it.
async function clearLoop(page) {
  await page.evaluate(async () => (await import("/js/transport.js")).clearLoop());
}

async function xAt(page, sec) {
  const box = await page.locator("#ruler-time").boundingBox();
  const duration = await page.evaluate(async () => (await import("/js/state.js")).totalDuration);
  return box.x + (sec / duration) * box.width;
}

async function dragLanes(page, fromSec, toSec, { shift = false } = {}) {
  const box = await page.locator(".waves-column").boundingBox();
  const y = box.y + Math.min(box.height / 2, 40);
  const x0 = await xAt(page, fromSec);
  const x1 = await xAt(page, toSec);
  if (shift) await page.keyboard.down("Shift");
  await page.mouse.move(x0, y);
  await page.mouse.down();
  await page.mouse.move(x1, y, { steps: 12 });
  await page.mouse.up();
  if (shift) await page.keyboard.up("Shift");
}

/** Whether `sec` sits on a step of the grid the app is snapping to there. */
async function onGrid(page, sec) {
  return page.evaluate(async (t) => {
    const snap = await import("/js/loopSnap.js");
    const grid = await import("/js/beatgrid.js");
    const s = await import("/js/state.js");
    const width = document.getElementById("ruler-time").getBoundingClientRect().width;
    const g = { beats: grid.getBeats(), bars: grid.getBars(), pxPerSec: width / s.totalDuration };
    return Math.abs(snap.snapTime(t, g) - t) < 1e-6;
  }, sec);
}

test("Snap is available on a track with a beat grid and toggles", async ({ page }) => {
  await setUp(page);
  const btn = page.locator("#t-loop-snap");
  await expect(btn).toBeEnabled();
  await expect(btn).toHaveAttribute("aria-pressed", "false");
  await btn.click();
  await expect(btn).toHaveAttribute("aria-pressed", "true");
  await btn.click();
  await expect(btn).toHaveAttribute("aria-pressed", "false");
});

test("with Snap on, a dragged loop lands on the grid", async ({ page }) => {
  await setUp(page);
  await page.locator("#t-loop-snap").click();
  await dragLanes(page, 0.83, 3.37);
  const { start, end } = await loopBounds(page);
  expect(await onGrid(page, start)).toBe(true);
  expect(await onGrid(page, end)).toBe(true);
  expect(Math.abs(start - 0.83)).toBeLessThan(1);
  expect(Math.abs(end - 3.37)).toBeLessThan(1);
});

test("with Snap off, a drag is left where the pointer put it", async ({ page }) => {
  await setUp(page);
  await dragLanes(page, 0.83, 3.37);
  const { start, end } = await loopBounds(page);
  expect(Math.abs(start - 0.83)).toBeLessThan(DRAG_TOL_SEC);
  expect(Math.abs(end - 3.37)).toBeLessThan(DRAG_TOL_SEC);
});

test("Shift flips Snap for one drag, in either direction", async ({ page }) => {
  await setUp(page);
  // Off: Shift snaps this drag.
  await dragLanes(page, 0.83, 3.37, { shift: true });
  let b = await loopBounds(page);
  expect(await onGrid(page, b.start)).toBe(true);
  expect(await onGrid(page, b.end)).toBe(true);
  // The next drag, without Shift, is back to unsnapped.
  await clearLoop(page);
  await dragLanes(page, 0.83, 3.37);
  b = await loopBounds(page);
  expect(Math.abs(b.start - 0.83)).toBeLessThan(DRAG_TOL_SEC);
  // On: Shift leaves this drag unsnapped.
  await clearLoop(page);
  await page.locator("#t-loop-snap").click();
  await dragLanes(page, 0.83, 3.37, { shift: true });
  b = await loopBounds(page);
  expect(Math.abs(b.start - 0.83)).toBeLessThan(DRAG_TOL_SEC);
  expect(Math.abs(b.end - 3.37)).toBeLessThan(DRAG_TOL_SEC);
});

test("dragging an edge of an existing loop snaps too", async ({ page }) => {
  await setUp(page);
  await dragLanes(page, 1, 4);
  await page.locator("#t-loop-snap").click();
  const handle = page.locator('#loop-region [data-loop-handle="end"]');
  const hb = await handle.boundingBox();
  const y = hb.y + hb.height / 2;
  await page.mouse.move(hb.x + hb.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(await xAt(page, 3.37), y, { steps: 10 });
  await page.mouse.up();
  const { start, end } = await loopBounds(page);
  expect(await onGrid(page, end)).toBe(true);
  expect(Math.abs(start - 1)).toBeLessThan(DRAG_TOL_SEC);
});
