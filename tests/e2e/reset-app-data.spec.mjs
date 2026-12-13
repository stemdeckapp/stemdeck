// Reset app data on the desktop when the library list cannot be cleared
// (#1168).
//
// The reset has two halves: the server deletes the songs (POST /api/reset),
// then the shell clears user-data.json (reset_user_data). When the second
// half failed (the file held by another program, a full disk) the page only
// logged it, loaded again and looked reset, and the old list came back on the
// next start. Now it says the reset is not finished and keeps it on offer.
//
// /api/reset is answered here: the real one would delete the fixture the
// whole suite shares. The shell half is covered in desktop/src-tauri
// (a_reset_that_cannot_remove_a_copy_fails_and_clears_nothing,
// a_reset_withdraws_the_consent_first_and_a_failed_one_says_so).

import { test, expect } from "@playwright/test";
import { readCatalogState, seedLibrary, stubTauri } from "./helpers.mjs";

/** Answer reset_user_data with `answer`: "fail" rejects, anything else works. */
async function answerReset(page, answer) {
  await page.addInitScript((how) => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "reset_user_data") {
        window.__e2e.calls.push({ cmd });
        return how === "fail"
          ? Promise.reject("could not reset user-data.json: could not remove user-data.json.bak (in use)")
          : Promise.resolve(null);
      }
      return invoke(cmd, args);
    };
  }, answer);
}

async function startReset(page) {
  const resets = [];
  await page.route("**/api/reset", (route) => {
    resets.push(route.request().method());
    return route.fulfill({ json: { ok: true, removed: 0, failed: [] } });
  });
  await seedLibrary(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  // Gone if the page loads again.
  await page.evaluate(() => { window.__e2eNotReloaded = true; });
  await page.locator("#settingsBtn").click();
  await page.locator('.settings-tab[data-tab="library"]').click();
  await page.locator(".settings-reset-btn").click();
  await page.locator(".reset-confirm-input").fill("RESET");
  await page.locator(".reset-confirm-go").click();
  return resets;
}

// The hint showed literal <strong>RESET</strong> tags, and an empty message
// line left a gap above the buttons (#1289).
test("the dialog shows RESET in bold, no tags, and no empty message line", async ({ page }) => {
  await seedLibrary(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator("#settingsBtn").click();
  await page.locator('.settings-tab[data-tab="library"]').click();
  await page.locator(".settings-reset-btn").click();

  const hint = page.locator(".reset-confirm-hint");
  await expect(hint).toHaveText("Type RESET to confirm.");
  await expect(hint.locator("strong")).toHaveText("RESET");
  await expect(page.locator(".reset-confirm-msg")).toBeHidden();
  await expect(page.locator(".reset-confirm-body")).toContainText("do not delete files you exported");
  await expect(page.locator(".reset-confirm-go")).toBeDisabled();
  await page.locator(".reset-confirm-input").fill("RESET");
  await expect(page.locator(".reset-confirm-go")).toBeEnabled();
});

test("a library list the shell could not clear says the reset is not finished", async ({ page }) => {
  await stubTauri(page);
  await answerReset(page, "fail");
  const resets = await startReset(page);

  await expect(page.locator(".reset-confirm-msg")).toHaveText(
    "The songs were deleted, but the library list could not be cleared, so the reset is not finished. Another program may be using it. Try the reset again.",
  );
  expect(resets).toEqual(["POST"]);
  expect(await page.evaluate(() => window.__e2eNotReloaded)).toBe(true);
  // Nothing else was cleared, and the reset is on offer again.
  expect(await readCatalogState(page)).not.toBeNull();
  await expect(page.locator(".reset-confirm-go")).toBeEnabled();
  await expect(page.locator(".reset-confirm-input")).toBeEnabled();
});

test("a reset the shell finished loads the page again", async ({ page }) => {
  await stubTauri(page);
  await answerReset(page, "ok");
  await startReset(page);
  // The page loading again is what this waits for, and it can destroy the
  // context a poll is reading from. That error is the reload itself, so it
  // counts as "gone"; any other error is a real failure.
  await expect
    .poll(async () => {
      try {
        return await page.evaluate(() => window.__e2eNotReloaded ?? false);
      } catch (err) {
        if (String(err?.message).includes("Execution context was destroyed")) return false;
        throw err;
      }
    })
    .toBe(false);
});
