// The notice for a desktop library list that did not open whole (#1169).
//
// On start the shell sets a damaged user-data.json aside as
// user-data.json.corrupt-<n> and restores the list from its backup, or starts
// it empty when the backup cannot be read either. Only logs/setup.log said so.
// Now store_ready hands the page a notice naming every file set aside; the
// page shows it in the interface language until OK, which tells the shell
// (store_notice_seen), and the Guide explains it. The shell half is in
// desktop/src-tauri/src/store_file.rs
// (an_open_from_the_backup_or_to_an_empty_store_leaves_a_notice,
// ready_hands_the_notice_over_until_it_is_seen).

import { test, expect } from "@playwright/test";
import { seedLibrary, stubTauri, stubUpdateCheck } from "./helpers.mjs";

const KEPT = [
  "D:\\Stems\\user-data.json.corrupt-3",
  "D:\\Stems\\user-data.json.corrupt-4",
];

/** Answer store_ready with `notice` until store_notice_seen, as the shell
 * does; sessionStorage carries "seen" across a reload. */
async function shellNotice(page, notice) {
  await page.addInitScript((given) => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "store_ready") {
        window.__e2e.calls.push({ cmd });
        return Promise.resolve(sessionStorage.getItem("e2e-notice-seen") ? null : given);
      }
      if (cmd === "store_notice_seen") {
        window.__e2e.calls.push({ cmd });
        sessionStorage.setItem("e2e-notice-seen", "1");
        return Promise.resolve(null);
      }
      return invoke(cmd, args);
    };
  }, notice);
}

test("a library list that started empty says so, names the kept files, and goes on OK", async ({ page }) => {
  await stubTauri(page);
  await stubUpdateCheck(page);
  await seedLibrary(page);
  await shellNotice(page, { kind: "empty", kept: KEPT });
  await page.goto("/");

  const notice = page.locator("#store-notice");
  await expect(notice).toBeVisible();
  await expect(notice.locator(".store-notice-title")).toHaveText("Library list started empty");
  await expect(notice).toContainText("could not read your library list or its backup");
  await expect(notice.locator(".store-notice-files code")).toHaveText(KEPT);
  // The page works on beneath it.
  await expect(page.locator("#app")).not.toHaveAttribute("inert", "");

  // The Guide explains the notice and its OK.
  await page.locator("#helpModeBtn").click();
  await notice.locator(".store-notice-ok").hover();
  await expect(page.locator("#helpTip")).toContainText("It comes back only if the library list cannot be read again.");
  await notice.locator(".store-notice-msg").hover();
  await expect(page.locator("#helpTip")).toContainText("The files it could not read are kept where it shows");
  await expect(page.locator("#helpTip b")).toHaveText("Library list started empty");
  await page.keyboard.press("Escape");

  await notice.locator(".store-notice-ok").click();
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(() => window.__e2e.callsFor("store_notice_seen").length)).toBe(1);

  // Seen: a page that loads again does not show it again.
  await page.reload();
  await expect.poll(() => page.evaluate(() => window.__e2e.callsFor("store_ready").length)).toBe(1);
  await expect(page.locator("#store-notice")).toHaveCount(0);
});

test("a library list restored from its backup says so, in the interface language", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("stemdeck.language", JSON.stringify("de")));
  await stubTauri(page);
  await stubUpdateCheck(page);
  await seedLibrary(page);
  await shellNotice(page, { kind: "restored", kept: [] });
  await page.goto("/");

  const notice = page.locator("#store-notice");
  await expect(notice.locator(".store-notice-title")).toHaveText("Bibliotheksliste aus der Sicherung wiederhergestellt");
  await expect(notice).toContainText("Deine letzte Änderung fehlt möglicherweise.");
  await expect(notice.locator(".store-notice-files")).toHaveCount(0);
});

test("the notice and the error box never cover each other, on a narrow window too", async ({ page }) => {
  // #1169 review: the notice was centred and 520 px wide, and covered the
  // #error box (top right, 440 px) on windows narrower than about 1432 px.
  await page.setViewportSize({ width: 900, height: 800 });
  await stubTauri(page);
  await stubUpdateCheck(page);
  await seedLibrary(page);
  await shellNotice(page, { kind: "empty", kept: KEPT });
  await page.goto("/");
  const notice = page.locator("#store-notice");
  await expect(notice).toBeVisible();
  await page.evaluate(() => import("/js/job.js").then((m) => m.showError("Something else went wrong.", null, { retry: false })));
  const error = page.locator("#error");
  await expect(error).toBeVisible();
  const a = await notice.boundingBox();
  const b = await error.boundingBox();
  const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  expect(overlap, JSON.stringify({ notice: a, error: b })).toBe(false);

  // Closed, the box goes back to the top.
  await notice.locator(".store-notice-ok").click();
  await expect.poll(async () => (await error.boundingBox()).y).toBe(16);
});

test("an open that lost nothing shows no notice", async ({ page }) => {
  await stubTauri(page);
  await stubUpdateCheck(page);
  await seedLibrary(page);
  await page.goto("/");
  await expect.poll(() => page.evaluate(() => window.__e2e.callsFor("store_ready").length)).toBeGreaterThan(0);
  await expect(page.locator("#store-notice")).toHaveCount(0);
});
