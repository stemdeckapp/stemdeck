// The master volume (#1392): one playback level for Practice, Advanced and
// Performance, a DAW fader in dB. The footer carries the slider in the first two,
// Performance has its own in its transport; they show one level, 0 dB is today's
// loudness (a gain of 0.5 on every stem), +6 dB is the top (a gain of 1), the
// bottom is -60 dB, the level is saved in settings (master_volume_db) and
// restored at start, and it is not reset when a song changes.
//
// The slider holds a position from 0 to 1000 (0 dB is 750). Page Up and Page
// Down move it 6 dB, so these specs use them: 6 dB steps land on whole readouts.
//
// The taper and the controller are tested in Node (tests/js/master-volume.test.mjs)
// and the setting in pytest (tests/test_master_volume_setting.py); this covers
// the wiring in the real page. It does not play audio, so the loudness itself
// is checked by ear, not here.

import { test, expect } from "@playwright/test";
import { openStudio, chooseMode } from "./helpers.mjs";

const footer = (page) => page.locator("#t-master-vol");
const perf = (page) => page.locator("#streamerMasterVolumeInput");
const gain = (page) => page.evaluate(async () => (await import("/js/state.js")).masterVolume);
const saved = async (page) => (await (await page.request.get("/api/settings")).json()).master_volume_db;

// The settings file is shared by the whole run: leave it at today's level.
test.afterEach(async ({ request }) => {
  await request.post("/api/settings", { data: { master_volume_db: 0 } });
});

test.beforeEach(async ({ request }) => {
  await request.post("/api/settings", { data: { master_volume_db: 0 } });
});

test("it opens at 0 dB, today's level, and is named for a screen reader", async ({ page }) => {
  await openStudio(page);
  await expect(footer(page)).toHaveValue("750");
  await expect(footer(page)).toHaveAttribute("aria-label", "Master volume");
  await expect(footer(page)).toHaveAttribute("aria-valuetext", "0 dB");
  await expect(page.locator("#t-master-vol-text")).toHaveText("0 dB");
  expect(await gain(page)).toBe(0.5);
});

test("moving it sets the gain, shows the level in dB and is saved in settings", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  await page.keyboard.press("PageDown");
  await page.keyboard.press("PageDown");
  await expect(page.locator("#t-master-vol-text")).toHaveText("-12 dB");
  await expect(footer(page)).toHaveAttribute("aria-valuetext", "-12 dB");
  expect(await gain(page)).toBeCloseTo(0.5 * 10 ** (-12 / 20), 6);
  await expect.poll(() => saved(page)).toBe(-12);
});

test("it tops out at +6 dB, bottoms out at -60 dB, and a double-click or Home goes back to 0 dB", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  await page.keyboard.press("End");
  await expect(page.locator("#t-master-vol-text")).toHaveText("+6 dB");
  expect(await gain(page)).toBe(1);
  await page.keyboard.press("Home");
  await expect(footer(page)).toHaveValue("750");
  await expect(page.locator("#t-master-vol-text")).toHaveText("0 dB");
  expect(await gain(page)).toBe(0.5);
  for (let i = 0; i < 20; i++) await page.keyboard.press("PageDown");
  await expect(page.locator("#t-master-vol-text")).toHaveText("-60 dB");
  await expect(footer(page)).toHaveValue("0");
  expect(await gain(page)).toBeCloseTo(0.0005, 6);
  await expect.poll(() => saved(page)).toBe(-60);
  await footer(page).dblclick();
  await expect(footer(page)).toHaveValue("750");
  await expect(page.locator("#t-master-vol-text")).toHaveText("0 dB");
});

test("the arrow keys move it by 1 dB", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("#t-master-vol-text")).toHaveText("-1 dB");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(page.locator("#t-master-vol-text")).toHaveText("+1 dB");
});

test("the level is restored after a reload", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  await page.keyboard.press("PageDown");
  await expect.poll(() => saved(page)).toBe(-6);
  await page.reload();
  await expect(footer(page)).toHaveValue("575");
  await expect(page.locator("#t-master-vol-text")).toHaveText("-6 dB");
  await expect.poll(() => gain(page)).toBeCloseTo(0.5 * 10 ** (-6 / 20), 6);
});

test("Advanced keeps the level, and Performance shows and changes the same one", async ({ page }) => {
  await openStudio(page);
  await footer(page).focus();
  await page.keyboard.press("PageDown");
  await expect(footer(page)).toHaveValue("575");

  await chooseMode(page, "daw");
  await expect(footer(page)).toBeVisible();
  await expect(footer(page)).toHaveValue("575");

  await chooseMode(page, "streamer");
  await expect(page.locator("#streamer")).toBeVisible();
  await expect(perf(page)).toBeVisible();
  await expect(perf(page)).toHaveValue("575");
  await expect(perf(page)).toHaveAttribute("aria-label", "Master volume");
  await expect(page.locator(".sm-master-vol-value")).toHaveText("-6 dB");

  await perf(page).focus();
  await page.keyboard.press("PageDown");
  await expect(perf(page)).toHaveValue("400");
  expect(await gain(page)).toBeCloseTo(0.5 * 10 ** (-12 / 20), 6);
  await expect.poll(() => saved(page)).toBe(-12);

  await chooseMode(page, "practice");
  await expect(footer(page)).toHaveValue("400");
});

test("the Guide explains it in the footer and in Performance", async ({ page }) => {
  await openStudio(page);
  await page.locator("#helpModeBtn").click();
  await page.locator("#t-master-vol").hover();
  await expect(page.locator("#helpTip")).toBeVisible();
  await expect(page.locator("#helpTip b")).toHaveText("Master volume");
  await expect(page.locator("#helpTip")).toContainText("Sets how loud everything plays");
  await expect(page.locator("#helpTip")).toContainText("+6 dB");
});
