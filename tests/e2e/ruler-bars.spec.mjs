// The timeline ruler and the grid lines behind the lanes (#1427).
//
// The fixture (seed.py) is 6 s at 120 BPM with one bar mark at beat 0.

import { test, expect } from "@playwright/test";
import { openStudio, waitForClickTrack } from "./helpers.mjs";

const ui = (page) => ({
  grid: page.locator("#t-metro-edit"),
  done: page.locator("#bg-done"),
  canvas: page.locator("#beatgrid-canvas"),
  timeLines: page.locator("#waves-grid"),
});

async function open(page) {
  await openStudio(page, { tauri: true });
  await waitForClickTrack(page);
}

test("the Grid editor shows one grid: the time lines step aside while it is open", async ({ page }) => {
  await open(page);
  const u = ui(page);
  await expect(u.timeLines).toBeVisible();
  await expect(u.canvas).toHaveClass(/hidden/);

  await u.grid.click();
  await expect(u.canvas).not.toHaveClass(/hidden/);
  await expect(u.timeLines).toBeHidden();

  await u.done.click();
  await expect(u.canvas).toHaveClass(/hidden/);
  await expect(u.timeLines).toBeVisible();
});
