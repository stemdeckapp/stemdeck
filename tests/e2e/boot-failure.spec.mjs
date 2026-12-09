// A failure while the app wires itself up must be visible and quotable.
//
// Before boot-diagnostics.js existed, both cases below produced an app that
// hovered and accepted typing but whose buttons did nothing, with nothing
// logged anywhere, because main.js registers its own error handlers only after
// the wiring run that failed (#618, reported as #617).
//
// Both tests fail without static/js/boot-diagnostics.js loaded first.
//
// And the banner is for start-up resources only: a song cover that fails to
// load, during start-up or after it, is content with its own fallback and
// must never raise it (#1146), while a real module failure next to one still
// must. The last two tests cover that.

import { test, expect } from "@playwright/test";
import {
  JOB_ID,
  SIBLING_JOB_ID,
  SIBLING_TITLE,
  TRACK_TITLE,
  fixtureTrack,
  fulfillFromServer,
  seedCatalogState,
  stubUpdateCheck,
} from "./helpers.mjs";

const BANNER = "#boot-failure";
const GONE_COVER = "/e2e-cover/gone.png";
const GONE_LATE = "/e2e-cover/gone-late.png";

// Both fixture songs with a cover that 404s, in the library store and in what
// /api/jobs says, so the start-up sync does not replace it. The sidebar renders
// these covers during start-up (initCatalog in main.js), well after
// boot-diagnostics.js has installed its listener.
async function seedBrokenCovers(page) {
  await page.route("**/e2e-cover/*.png", (route) => route.fulfill({ status: 404, body: "" }));
  await page.route(/\/api\/jobs$/, (route) =>
    fulfillFromServer(route, (jobs) => {
      for (const job of jobs) job.thumbnail = GONE_COVER;
      return { json: jobs };
    }),
  );
  await seedCatalogState(page, {
    folders: [
      { id: "f-unsorted", name: "Unsorted", items: [JOB_ID, SIBLING_JOB_ID], color: null },
      { id: "trash", name: "Trash", items: [], color: null },
    ],
    tracks: {
      [JOB_ID]: { ...fixtureTrack(JOB_ID, TRACK_TITLE), thumb: GONE_COVER },
      [SIBLING_JOB_ID]: { ...fixtureTrack(SIBLING_JOB_ID, SIBLING_TITLE), thumb: GONE_COVER },
    },
  });
}

// True once a cover <img> has finished failing: `complete` with no pixels is
// what an image whose error event has already fired looks like.
const aCoverFailed = (page) =>
  page.evaluate(
    (src) =>
      [...document.querySelectorAll(".cat-thumb img")].some(
        (img) => img.getAttribute("src") === src && img.complete && img.naturalWidth === 0,
      ),
    GONE_COVER,
  );

test("a module that fails to load is reported in the UI", async ({ page }) => {
  // The missing-file case: a JS file quarantined by antivirus or lost in a
  // partial unzip. main.js cannot resolve the import and never evaluates, so
  // nothing it would have registered exists.
  await page.route("**/js/catalog.js", (route) => route.fulfill({ status: 404, body: "" }));

  await page.goto("/");

  const banner = page.locator(BANNER);
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("StemDeck did not finish starting up");

  // The banner names main.js, not catalog.js, and that is the honest limit of
  // what the page can know: the module loader fetches dependencies itself, so a
  // dependency that 404s produces no per-file error event. What surfaces is the
  // entry module whose graph failed to resolve.
  //
  // Which file is missing is answerable, just not from here: the 404 is a
  // uvicorn access line in backend.log. That is why the banner points at
  // /api/logs/backend rather than pretending to know.
  await expect(banner).toContainText("Failed to load");
  await expect(banner).toContainText("main.js");
  await expect(banner).toContainText("/api/logs/backend");
});

test("a throw during wiring is reported in the UI", async ({ page }) => {
  // The other cause with the same symptom: every file loads, and one of the
  // wireX() calls throws.
  await page.route("**/js/main.js", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: 'throw new Error("wiring blew up");',
    }),
  );

  await page.goto("/");

  const banner = page.locator(BANNER);
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("wiring blew up");
});

test("the detail can be selected, and the banner can be dismissed", async ({ page }) => {
  // The text exists to be copied into a bug report, and the app sets
  // user-select: none in places, so the banner sets it back explicitly.
  await page.route("**/js/main.js", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: 'throw new Error("selectable please");',
    }),
  );

  await page.goto("/");

  const pre = page.locator(`${BANNER} pre`);
  await expect(pre).toHaveCSS("user-select", "text");

  await page.locator(`${BANNER} button`).click();
  await expect(page.locator(BANNER)).toHaveCount(0);
});

test("a healthy page shows no banner", async ({ page }) => {
  // Guards the obvious regression: a banner that appears when nothing is wrong
  // would be worse than no banner at all.
  await page.goto("/");
  await expect(page.locator("#url")).toBeVisible();
  await expect(page.locator(BANNER)).toHaveCount(0);
});

test("a cover that fails to load is not a start-up failure, during start-up or after it", async ({ page }) => {
  // #1146: the capture-phase listener receives every element's load failure,
  // and it used to report a missing song cover as a start-up failure, at any
  // time. The cover code has its own fallback; the banner must stay away.
  await stubUpdateCheck(page);
  await seedBrokenCovers(page);
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" && msg.text().startsWith("[boot]")) pageErrors.push(msg.text());
  });

  await page.goto("/");

  // During start-up: the sidebar's covers, rendered by main.js's init run.
  await expect(page.locator(".cat-thumb img").first()).toBeAttached({ timeout: 20000 });
  await expect.poll(() => aCoverFailed(page)).toBe(true);
  await expect(page.locator(BANNER)).toHaveCount(0);

  // After start-up: an image added long after the app finished wiring, and
  // waited for until its error event has fired, so the check below cannot
  // pass by running before the failure arrives.
  await page.evaluate(
    (src) =>
      new Promise((resolve) => {
        const img = document.createElement("img");
        img.addEventListener("error", resolve, { once: true });
        img.src = src;
        document.body.append(img);
      }),
    GONE_LATE,
  );
  await expect(page.locator(BANNER)).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("a broken cover does not hide a module that fails to load", async ({ page }) => {
  // The banner shows only the first failure. A broken cover must neither take
  // that place nor stop a real one from being shown. ui-chrome.js is its own
  // module script, so main.js still runs and still renders the broken covers.
  await stubUpdateCheck(page);
  await seedBrokenCovers(page);
  await page.route("**/js/ui-chrome.js", (route) => route.fulfill({ status: 404, body: "" }));

  await page.goto("/");

  const banner = page.locator(BANNER);
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("Failed to load");
  await expect(banner).toContainText("ui-chrome.js");
  await expect(banner).not.toContainText("e2e-cover");
});
