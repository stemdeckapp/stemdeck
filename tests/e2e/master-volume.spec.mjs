// The master volume (#1392): one playback level for Practice, Advanced and
// Performance. The footer carries the slider in the first two, Performance has
// its own in its transport; they show one level, 50% is today's loudness (a
// gain of 0.5 on every stem), the level is saved in settings and restored at
// start, and it is not reset when a song changes.
//
// The scale and the controller are tested in Node (tests/js/master-volume.test.mjs)
// and the setting in pytest (tests/test_master_volume_setting.py); this covers
// the wiring in the real page. It does not play audio, so the loudness itself
// is checked by ear, not here.

import { test, expect } from "@playwright/test";
import { openStudio, chooseMode } from "./helpers.mjs";

const footer = (page) => page.locator("#t-master-vol");
const perf = (page) => page.locator("#streamerMasterVolumeInput");
const gain = (page) => page.evaluate(async () => (await import("/js/state.js")).masterVolume);
const saved = async (page) => (await (await page.request.get("/api/settings")).json()).master_volume;

// The settings file is shared by the whole run: leave it at today's level.
test.afterEach(async ({ request }) => {
  await request.post("/api/settings", { data: { master_volume: 50 } });
});

test.beforeEach(async ({ request }) => {
  await request.post("/api/settings", { data: { master_volume: 50 } });
});

test("it opens at 50%, today's level, and is named for a screen reader", async ({ page }) => {
  await openStudio(page);
  await expect(footer(page)).toHaveValue("50");
  await expect(footer(page)).toHaveAttribute("aria-label", "Master volume");
  await expect(footer(page)).toHaveAttribute("aria-valuetext", "50%");
  await expect(page.locator("#t-master-vol-text")).toHaveText("50%");
  expect(await gain(page)).toBe(0.5);
});

test("moving it sets the gain, shows the percentage and is saved in settings", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  for (let i = 0; i < 20; i++) await page.keyboard.press("ArrowRight");
  await expect(page.locator("#t-master-vol-text")).toHaveText("70%");
  expect(await gain(page)).toBe(0.7);
  await expect.poll(() => saved(page)).toBe(70);
});

test("it stops at 0 and 100, and a double-click or Home goes back to 50%", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  await page.keyboard.press("End");
  await expect(footer(page)).toHaveValue("100");
  expect(await gain(page)).toBe(1);
  await page.keyboard.press("Home");
  await expect(footer(page)).toHaveValue("50");
  expect(await gain(page)).toBe(0.5);
  for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowLeft");
  await expect(footer(page)).toHaveValue("0");
  expect(await gain(page)).toBe(0);
  await footer(page).dblclick();
  await expect(footer(page)).toHaveValue("50");
});

test("the level is restored after a reload", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowLeft");
  await expect.poll(() => saved(page)).toBe(40);
  await page.reload();
  await expect(footer(page)).toHaveValue("40");
  await expect.poll(() => gain(page)).toBe(0.4);
});

test("Advanced keeps the level, and Performance shows and changes the same one", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await expect(footer(page)).toHaveValue("60");

  await chooseMode(page, "daw");
  await expect(footer(page)).toBeVisible();
  await expect(footer(page)).toHaveValue("60");

  await chooseMode(page, "streamer");
  await expect(page.locator("#streamer")).toBeVisible();
  await expect(perf(page)).toBeVisible();
  await expect(perf(page)).toHaveValue("60");
  await expect(perf(page)).toHaveAttribute("aria-label", "Master volume");

  await perf(page).focus();
  for (let i = 0; i < 25; i++) await page.keyboard.press("ArrowLeft");
  await expect(perf(page)).toHaveValue("35");
  expect(await gain(page)).toBe(0.35);
  await expect.poll(() => saved(page)).toBe(35);

  await chooseMode(page, "practice");
  await expect(footer(page)).toHaveValue("35");
});

test("the Guide explains it in the footer and in Performance", async ({ page }) => {
  await openStudio(page);
  await page.locator("#helpModeBtn").click();
  await page.locator("#t-master-vol").hover();
  await expect(page.locator("#helpTip")).toBeVisible();
  await expect(page.locator("#helpTip b")).toHaveText("Master volume");
  await expect(page.locator("#helpTip")).toContainText("Sets how loud everything plays");
});
