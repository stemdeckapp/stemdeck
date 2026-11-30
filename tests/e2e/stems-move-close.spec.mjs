// A close during a stems move (#1167 review).
//
// The desktop shell keeps the window open until the move has ended, and tells
// the page: the first close with "stems-move-close-waiting", a later one with
// "stems-move-close-confirm". The page shows the move's progress, then asks
// whether to close now; Close now asks the shell to stop the move safely and
// close (stems_move_close_now). The events are delivered here by hand: the
// stub's listen keeps the handlers. The shell half is in desktop/src-tauri
// (a_second_close_during_a_move_is_asked_whether_to_close_now).

import { test, expect } from "@playwright/test";
import { seedLibrary, stubTauri, stubUpdateCheck } from "./helpers.mjs";

async function withEvents(page) {
  await stubTauri(page);
  await page.addInitScript(() => {
    const handlers = {};
    window.__e2eEvents = handlers;
    window.__TAURI__.event.listen = (name, fn) => {
      handlers[name] = fn;
      return Promise.resolve(() => {});
    };
  });
  await page.route("**/api/settings/stems-location/progress", (route) =>
    route.fulfill({ json: { moving: true, target: "D:\\StemDeckData", done: 3, total: 10 } }));
}

test("the first close is told it waits, with the move's progress", async ({ page }) => {
  await withEvents(page);
  await stubUpdateCheck(page);
  await seedLibrary(page);
  await page.goto("/");
  await page.waitForFunction(() => Boolean(window.__e2eEvents?.["stems-move-close-waiting"]));
  await page.evaluate(() => window.__e2eEvents["stems-move-close-waiting"]({}));

  const wait = page.locator("#stems-move-wait");
  await expect(wait).toContainText("StemDeck closes as soon as the stems folder has finished moving.");
  await expect(wait.locator(".stems-move-wait-progress")).toHaveText("Moving item 3 of 10.");
});

test("a second close asks whether to close now, and Close now asks the shell", async ({ page }) => {
  await withEvents(page);
  await stubUpdateCheck(page);
  await seedLibrary(page);
  await page.goto("/");
  await page.waitForFunction(() => Boolean(window.__e2eEvents?.["stems-move-close-confirm"]));
  await page.evaluate(() => window.__e2eEvents["stems-move-close-confirm"]({}));

  const ask = page.locator("#stems-move-close-confirm");
  await expect(ask.locator(".stems-move-close-title")).toHaveText(
    "Close StemDeck while the stems folder is moving?",
  );
  await expect(ask).toContainText("nothing is lost");
  await expect(ask.locator(".stems-keep-moving")).toBeFocused();
  await ask.locator(".stems-close-now").click();
  await expect.poll(() => page.evaluate(() => window.__e2e.callsFor("stems_move_close_now").length)).toBe(1);
  await expect(ask.locator(".stems-close-now")).toBeDisabled();
});

test("Keep moving takes the question away and closes nothing", async ({ page }) => {
  await withEvents(page);
  await stubUpdateCheck(page);
  await seedLibrary(page);
  await page.goto("/");
  await page.waitForFunction(() => Boolean(window.__e2eEvents?.["stems-move-close-confirm"]));
  await page.evaluate(() => window.__e2eEvents["stems-move-close-confirm"]({}));
  await page.locator("#stems-move-close-confirm .stems-keep-moving").click();
  await expect(page.locator("#stems-move-close-confirm")).toHaveCount(0);
  expect(await page.evaluate(() => window.__e2e.callsFor("stems_move_close_now").length)).toBe(0);
});
