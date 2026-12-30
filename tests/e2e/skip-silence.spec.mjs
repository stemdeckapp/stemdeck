// "Skip silence at the start" (#1422): Play at the very start of a song begins
// at its first sound, so a count-in leads into the music and not into the
// silence before it.
//
// The server's answer is stubbed, because what is under test is the player's
// use of it: where the playhead is after Play, with the option off and on, and
// that a spot the person chose in the silence is played from as it is. Where
// the first sound is found is covered by tests/test_start_offset_api.py.
//
// Not run locally (the project rule is that CI runs Playwright).
import { test, expect } from "@playwright/test";
import { JOB_ID, openStudio } from "./helpers.mjs";

const START = 2;

async function stubStart(page) {
  await page.route(`**/api/jobs/${JOB_ID}/start-offset`, (route) =>
    route.fulfill({ json: { start_sec: START } }));
}

async function setOption(page, on) {
  await page.locator("#settingsBtn").click();
  const box = page.locator(".set-skip-silence");
  await expect(box).toBeVisible();
  if ((await box.isChecked()) !== on) await box.setChecked(on, { force: true });
  await page.keyboard.press("Escape");
}

const time = (page) => page.evaluate(async () => (await import("/js/state.js")).audioEngine.getCurrentTime());

test("Play starts at the first sound when the option is on", async ({ page }) => {
  await stubStart(page);
  await openStudio(page, { tauri: true });
  await setOption(page, true);
  await expect.poll(() => page.evaluate(async () => (await import("/js/state.js")).songStartSec)).toBe(START);

  await page.keyboard.press("Space");
  await expect.poll(() => time(page)).toBeGreaterThanOrEqual(START);
});

test("Play starts at 0 when the option is off", async ({ page }) => {
  await stubStart(page);
  await openStudio(page, { tauri: true });
  await setOption(page, false);

  await page.keyboard.press("Space");
  await page.waitForTimeout(500);
  expect(await time(page)).toBeLessThan(START);
});

test("a spot chosen inside the silence is played from as it is", async ({ page }) => {
  await stubStart(page);
  await openStudio(page, { tauri: true });
  await setOption(page, true);
  await expect.poll(() => page.evaluate(async () => (await import("/js/state.js")).songStartSec)).toBe(START);

  await page.evaluate(async () => (await import("/js/state.js")).audioEngine.setTime(1));
  await page.keyboard.press("Space");
  await page.waitForTimeout(400);
  const t = await time(page);
  expect(t).toBeGreaterThanOrEqual(1);
  expect(t).toBeLessThan(START);
});
