// DJ Mode searches through the app's own search, not one of its own: the
// side library's search box filters the songs DJ Mode loads from, and the
// top bar's link box keeps Practice's online search (#1089), only while
// online search is on. DJ Mode's own search and online search are gone.
//
// The online service is never called: POST /api/search is answered here, and
// the page is told online search is on by its GET /api/settings answer.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`);

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, JOB_ID).first()).toBeVisible();
}

/** Every request the page makes from now on. */
function recordRequests(page) {
  const seen = [];
  page.on("request", (r) => seen.push({ url: r.url(), method: r.method() }));
  return seen;
}

test.describe("DJ Mode search", () => {
  test("DJ Mode has no search of its own; the side library's search filters what it loads from", async ({ page, baseURL }) => {
    await openDj(page);
    await expect(dj(page, ".dj-search-input, .dj-songs-online, .dj-import-btn")).toHaveCount(0);
    const seen = recordRequests(page);
    await page.locator("#catalogSearch").fill("again");
    await expect(row(page, SIBLING_JOB_ID)).toHaveCount(1);
    await expect(row(page, JOB_ID)).toHaveCount(0);
    // A row the search leaves still loads on a deck.
    await expect(row(page, SIBLING_JOB_ID).locator(".cat-deck-load")).toHaveCount(2);
    await page.waitForTimeout(800);
    // The library's search is local: nothing online, nothing off this host.
    const origin = new URL(baseURL).origin;
    expect(seen.filter((r) => r.url.includes("/api/search"))).toEqual([]);
    expect(seen.filter((r) => /^https?:/.test(r.url) && !r.url.startsWith(origin))).toEqual([]);
    await page.locator("#catalogSearch").fill("");
    await expect(row(page, JOB_ID)).toHaveCount(1);
  });

  test("with online search on, the top bar's search still asks while DJ Mode is open", async ({ page }) => {
    await page.route(/\/api\/settings$/, async (r) => {
      if (r.request().method() !== "GET") return r.continue();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), online_sources: true } });
    });
    const searches = [];
    await page.route("**/api/search", (r) => {
      searches.push(r.request().postDataJSON());
      return r.fulfill({ json: { items: [{ url: "https://www.youtube.com/watch?v=e2eOnline01", title: "E2E Online Song", uploader: "E2E", duration: 201, thumbnail: null }], max_duration_sec: 1200 } });
    });
    await openDj(page);
    // The top bar is not covered or inert: its link box takes typing.
    const box = page.locator("#url");
    await expect(box).toBeEditable();
    await box.fill("Fixture ");
    await expect.poll(() => searches.length).toBeGreaterThan(0);
    expect(searches.at(-1)).toMatchObject({ query: "Fixture" });
    await expect(page.locator("#search-panel")).toBeVisible();
    // Typing there never reached DJ Mode's keys or the studio's.
    await expect(page.locator("#djMode")).toBeVisible();
  });

  test("with online search off, the top bar's search asks nothing", async ({ page }) => {
    await openDj(page);
    const seen = recordRequests(page);
    await page.locator("#url").fill("Fixture Track ");
    await page.waitForTimeout(1200);
    expect(seen.filter((r) => r.url.includes("/api/search"))).toEqual([]);
  });
});
