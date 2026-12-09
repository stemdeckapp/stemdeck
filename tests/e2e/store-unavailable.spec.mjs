// A desktop store that cannot be opened stops the page (#1023).
//
// user-data.json can be there but unreadable for a while: a virus scanner or
// a sync client holding it. The page used to take a stand-in (an empty
// library) for every read that failed and could later save it over the real
// file. Now the page opens the store once with store_ready before any read;
// when that fails it reads nothing, says so with Try again, and Try again
// loads the page afresh, which opens the store again.
//
// The message is its own overlay (static/js/storeStop.js), not the shared
// #error box: that box closes on its own button and on Escape, is cleared by
// every import submit and replaced by any later error, and the stopped page
// was then left with no message at all.

import { test, expect } from "@playwright/test";
import { JOB_ID, TRACK_TITLE, fixtureTrack, seedCatalogState, stubTauri, stubUpdateCheck } from "./helpers.mjs";

/** Make the first store_ready fail with `error`; the one after a reload works.
 * sessionStorage survives the reload. */
async function failStoreReadyOnce(page, error) {
  await page.addInitScript((answer) => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "store_ready" && sessionStorage.getItem("e2e-store-ready") !== "ok") {
        sessionStorage.setItem("e2e-store-ready", "ok");
        window.__e2e.calls.push({ cmd: "store_ready", failed: true });
        return Promise.reject(answer);
      }
      return invoke(cmd, args);
    };
  }, error);
}

const counts = (page) =>
  page.evaluate(() => ({
    ready: window.__e2e.callsFor("store_ready").length,
    get: window.__e2e.callsFor("store_get").length,
    set: window.__e2e.callsFor("store_set").length + window.__e2e.callsFor("store_set_many").length,
  }));

test("a store that cannot be opened stops the page, and Try again loads it", async ({ page }) => {
  await stubTauri(page);
  await failStoreReadyOnce(page, "user-data-unavailable: user-data.json could not be read (locked)");

  await page.goto("/");

  const stop = page.locator("#store-stop");
  await expect(stop).toBeVisible();
  await expect(stop).toContainText("cannot open your library list right now");
  await expect(stop).toContainText("virus scanner");
  const retry = stop.locator(".store-retry-btn");
  await expect(retry).toBeVisible();
  await expect(retry).toBeFocused();
  await expect(stop.locator("button")).toHaveCount(1);
  await expect(page.locator("#error #store-stop, #error .store-retry-btn")).toHaveCount(0);

  // Nothing was read, so nothing can be a stand-in, and nothing was written.
  expect(await counts(page)).toEqual({ ready: 1, get: 0, set: 0 });

  // Nothing else on the page hides it: Escape, an import submit (which
  // clears the #error box), or a later error in that box.
  await page.keyboard.press("Escape");
  await page.evaluate(() => document.getElementById("job-form")?.requestSubmit());
  await page.evaluate(() => import("/js/job.js").then((m) => m.showError("a later error", null, { retry: false })));
  await expect(stop).toBeVisible();
  await expect(stop).toContainText("cannot open your library list right now");

  await retry.click();

  // Loaded afresh: the store opens and the page reads it.
  await expect.poll(async () => (await counts(page)).get).toBeGreaterThan(0);
  await expect(stop).toHaveCount(0);
  expect((await counts(page)).ready).toBe(1);
});

test("a store_ready that fails for another reason does not blame a virus scanner", async ({ page }) => {
  await stubTauri(page);
  await failStoreReadyOnce(page, "command store_ready not found");

  await page.goto("/");

  const stop = page.locator("#store-stop");
  await expect(stop).toBeVisible();
  await expect(stop).toContainText("could not open your library list");
  await expect(stop).not.toContainText("virus scanner");
  await expect(stop.locator(".store-retry-btn")).toBeVisible();
});

// The browser build (no desktop shell) keeps the library in localStorage. A
// localStorage that cannot take the deletion record never stopped Empty Trash
// there, because the backend keeps its own deletion record (#521), and it
// still must not (#1023 review). The DELETE is answered here so the shared
// fixture job stays on the server for the other specs.
test("in a browser, Empty Trash still empties when localStorage refuses the deletion record", async ({ page }) => {
  await seedCatalogState(page, {
    folders: [
      { id: "f-unsorted", name: "Unsorted", items: [], color: null },
      { id: "trash", name: "Trash", items: [JOB_ID], color: null },
    ],
    tracks: { [JOB_ID]: fixtureTrack(JOB_ID, TRACK_TITLE) },
  });
  await stubUpdateCheck(page);
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "stemdeck.deleted_jobs") throw new DOMException("full", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  const deleted = [];
  await page.route(`**/api/jobs/${JOB_ID}`, (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    deleted.push(JOB_ID);
    return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });

  await page.goto("/");
  await page.locator(".rail-trash").click();
  await expect(page.locator(`.cat-item[data-id="${JOB_ID}"]`).first()).toBeVisible();
  await page.locator("#clearBinBtn").click();

  await expect.poll(() => deleted.length).toBe(1);
  await expect(page.locator(`.cat-item[data-id="${JOB_ID}"]`)).toHaveCount(0);
  await expect(page.locator("#error")).not.toContainText("The Trash was not emptied");
});
