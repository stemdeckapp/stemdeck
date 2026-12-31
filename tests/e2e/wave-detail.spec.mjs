// Settings, General: Waveform detail. The slider redraws the studio's lanes with
// narrower bars (more of them across the same lane), keeps its value across a
// reload, and starts at Standard, the picture the app drew before the setting.
//
// The fixture is 6 seconds long and its lanes are drawn from the stored
// peaks.json (400 points), so this proves the bar count, the persistence and the
// labels. It cannot prove the finer re-scan from decoded audio, whose effect
// shows on a song of minutes; tests/js/wave-bars.test.mjs holds that maths.

import { test, expect } from "@playwright/test";
import { openStudio } from "./helpers.mjs";

test.use({ viewport: { width: 1600, height: 900 } });

const barTotal = (page) =>
  page.evaluate(() => document.querySelector(".stem-waveform-row[data-stem] .stem-waveform-svg").viewBox.baseVal.width);

async function openGeneral(page) {
  await page.locator("#settingsBtn").click();
  await expect(page.locator(".library-editor")).toBeVisible();
  await page.locator('.settings-tab[data-tab="general"]').click();
}

test("Standard is the default and the slider has a named step", async ({ page }) => {
  await openStudio(page);
  await openGeneral(page);
  const slider = page.locator(".set-wave-detail");
  await expect(slider).toBeVisible();
  await expect(slider).toHaveValue("0");
  await expect(slider).toHaveAttribute("aria-valuetext", "Standard");
  await expect(page.locator(".set-wave-detail-value")).toHaveText("Standard");
});

test("a finer step draws more, narrower bars, and it is remembered", async ({ page }) => {
  await openStudio(page);
  const base = await barTotal(page);
  await openGeneral(page);
  const slider = page.locator(".set-wave-detail");
  await slider.focus();
  // The keyboard moves it a step at a time, the way a person without a mouse would.
  await page.keyboard.press("End");
  await expect(slider).toHaveValue("3");
  await expect(slider).toHaveAttribute("aria-valuetext", "Finest");
  await expect.poll(() => barTotal(page)).toBeGreaterThan(base * 2);
  expect(await page.evaluate(() => localStorage.getItem("stemdeck.waveDetail"))).toBe("3");

  await page.reload({ waitUntil: "domcontentloaded" });
  await expect.poll(() => page.evaluate(() => localStorage.getItem("stemdeck.waveDetail"))).toBe("3");
});

test("a value stored by hand that is not a step opens as Standard", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("stemdeck.waveDetail", "banana"));
  await openStudio(page);
  await openGeneral(page);
  await expect(page.locator(".set-wave-detail")).toHaveValue("0");
});
