// Show grid (#1426): the beat grid stays drawn with the editor closed, and the
// standard tools keep working under it.
//
// The fixture (seed.py) is 6 s at 120 BPM with a grid, so the toggle is
// available. The canvas is a picture outside the editor: it must not take the
// pointer, and the clock-based time lines step aside while it is on screen.

import { test, expect } from "@playwright/test";
import { openStudio, waitForClickTrack } from "./helpers.mjs";

const ui = (page) => ({
  show: page.locator("#t-metro-showgrid"),
  grid: page.locator("#t-metro-edit"),
  done: page.locator("#bg-done"),
  canvas: page.locator("#beatgrid-canvas"),
  timeLines: page.locator("#waves-grid"),
});

async function open(page) {
  await openStudio(page, { tauri: true });
  await waitForClickTrack(page);
}

test("Show grid draws the grid outside the editor and is off by default", async ({ page }) => {
  await open(page);
  const u = ui(page);
  await expect(u.show).toBeEnabled();
  await expect(u.show).toHaveAttribute("aria-pressed", "false");
  await expect(u.canvas).toHaveClass(/hidden/);

  await u.show.click();
  await expect(u.show).toHaveAttribute("aria-pressed", "true");
  await expect(u.canvas).not.toHaveClass(/hidden/);
  // Not the editor: the canvas lets the pointer through.
  await expect(u.canvas).toHaveCSS("pointer-events", "none");
  // One grid at a time: the time lines are hidden while the beat grid shows.
  await expect(u.timeLines).toBeHidden();

  await u.show.click();
  await expect(u.canvas).toHaveClass(/hidden/);
  await expect(u.timeLines).toBeVisible();
});

test("a click on the ruler still seeks with the grid shown", async ({ page }) => {
  await open(page);
  await ui(page).show.click();
  const ruler = page.locator("#ruler-time");
  const box = await ruler.boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2);
  await expect.poll(async () => page.evaluate(
    () => document.getElementById("footer-time-elapsed")?.textContent || "",
  )).toMatch(/0:0[1-5]/);
});

test("the choice survives a reload, and the editor gives the canvas back its pointer", async ({ page }) => {
  await open(page);
  const u = ui(page);
  await u.show.click();
  await page.reload();
  await open(page);
  await expect(u.show).toHaveAttribute("aria-pressed", "true");
  await expect(u.canvas).not.toHaveClass(/hidden/);

  await u.grid.click();
  await expect(u.canvas).toHaveCSS("pointer-events", "auto");
  await u.done.click();
  await expect(u.canvas).toHaveCSS("pointer-events", "none");
  await expect(u.canvas).not.toHaveClass(/hidden/);
});
