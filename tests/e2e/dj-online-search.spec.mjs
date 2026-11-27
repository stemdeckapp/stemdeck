// DJ Mode's song search and online search (#1089): the same client and the
// same import as Practice, only while online search is on.
//
// The online service is never called: POST /api/search, POST /api/jobs, the
// queue and a job's state are answered here. The server's own setting stays
// as it is; the page is told it is on by its GET /api/settings answer.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const IMPORT_ID = "e2e0import01";

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(dj(page, ".dj-songs-table tbody tr").first()).toBeVisible();
  await dj(page, ".dj-show-all").click();
}

/** Every request the page makes from now on. */
function recordRequests(page) {
  const seen = [];
  page.on("request", (r) => seen.push({ url: r.url(), method: r.method() }));
  return seen;
}

test.describe("DJ Mode song search", () => {
  test("with online search off it searches the library only and asks nothing online", async ({ page, baseURL }) => {
    await openDj(page);
    const seen = recordRequests(page);
    const box = dj(page, ".dj-search-input");
    await box.fill("Fixture");
    await box.press("Space");
    await box.pressSequentially("Track");
    await page.waitForTimeout(1500);
    // The library's songs that match, and no online group.
    await expect(dj(page, `.dj-songs-table tbody tr[data-id="${JOB_ID}"]`)).toBeVisible();
    await expect(dj(page, ".dj-songs-online, .dj-songs-group, .dj-songs-online-status")).toHaveCount(0);
    // No request at all: not to /api/search, not to any other host.
    const origin = new URL(baseURL).origin;
    expect(seen.filter((r) => r.url.includes("/api/search"))).toEqual([]);
    expect(seen.filter((r) => /^https?:/.test(r.url) && !r.url.startsWith(origin))).toEqual([]);
  });

  test("with online search on, online results follow the library under their own heading, and Import starts Practice's import", async ({ page, request }) => {
    const jobs = await (await request.get("/api/jobs")).json();
    const libSource = jobs.find((j) => j.job_id === JOB_ID)?.source_url;
    expect(libSource).toBeTruthy();
    await page.route(/\/api\/settings$/, async (r) => {
      if (r.request().method() !== "GET") return r.continue();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), online_sources: true } });
    });
    const searches = [];
    await page.route("**/api/search", (r) => {
      searches.push(r.request().postDataJSON());
      return r.fulfill({
        json: {
          items: [
            { url: "https://www.youtube.com/watch?v=e2eOnline01", title: "E2E Online Song", uploader: "E2E Uploader", duration: 201, thumbnail: null },
            // The library has this one already: it is not offered again.
            { url: libSource, title: "E2E Fixture Track online", uploader: "E2E", duration: 6, thumbnail: null },
          ],
          max_duration_sec: 1200,
        },
      });
    });
    const posted = [];
    await page.route(/\/api\/jobs$/, (r) => {
      if (r.request().method() !== "POST") return r.continue();
      posted.push(r.request().postDataJSON());
      return r.fulfill({ json: { job_id: IMPORT_ID, source_url: "https://www.youtube.com/watch?v=e2eOnline01" } });
    });
    let queueRunning = true;
    await page.route(/\/api\/queue$/, (r) => r.fulfill({
      json: queueRunning
        ? { running: { job_id: IMPORT_ID, stage: "Separating 42%", progress: 0.42 }, queued: [], max_pending: 20, capacity_left: 19 }
        : { running: null, queued: [], max_pending: 20, capacity_left: 20 },
    }));
    // Its turn came while online sources were off: it waits as stopped.
    await page.route(`**/api/jobs/${IMPORT_ID}`, (r) => r.fulfill({
      json: { job_id: IMPORT_ID, status: "stopped", error_detail: "online-sources-off - not fetched", source_url: "https://www.youtube.com/watch?v=e2eOnline01" },
    }));

    await openDj(page);
    const box = dj(page, ".dj-search-input");
    await box.fill("Fixture ");
    // The library first, then the online group with Practice's label for it.
    await expect(dj(page, ".dj-songs-online")).toHaveCount(1);
    const order = await page.evaluate(() => [...document.querySelectorAll("#djMode .dj-songs-table tbody tr")].map((r) => (r.classList.contains("dj-songs-group") ? `# ${r.textContent}` : r.classList.contains("dj-songs-online") ? "online" : "library")));
    const head = await page.evaluate(async () => {
      const { t } = await import("/js/i18n.js");
      return { lib: t("dj.lib.groupLibrary"), online: t("search.tab.ytSongs") };
    });
    expect(order[0]).toBe(`# ${head.lib}`);
    const onlineAt = order.indexOf(`# ${head.online}`);
    expect(onlineAt).toBeGreaterThan(1);
    expect(order.slice(1, onlineAt).every((x) => x === "library")).toBe(true);
    expect(order.slice(onlineAt + 1)).toEqual(["online"]);
    expect(searches.at(-1)).toMatchObject({ query: "Fixture", source: "youtube", kind: "track" });

    // It cannot go on a deck: no A or B, only Import, which the Guide covers.
    const row = dj(page, ".dj-songs-online");
    await expect(row.locator(".dj-load-btn[data-deck]")).toHaveCount(0);
    const helpSrc = await (await request.get("/js/helpMode.js")).text();
    expect(helpSrc).toContain("['#djMode .dj-import-btn', \"help.djImport\"]");
    await row.locator(".dj-import-btn").click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0].url).toBe("https://www.youtube.com/watch?v=e2eOnline01");
    expect(Array.isArray(posted[0].stems)).toBe(true);

    // The row follows the shared queue: its stage and percentage.
    await page.evaluate(async () => (await import("/js/queue.js")).refreshQueue());
    await expect(row.locator(".dj-import")).toContainText("42%");
    // It left the queue stopped (online sources off when its turn came): the
    // row says so in Practice's words, and Import is offered again.
    queueRunning = false;
    await page.evaluate(async () => (await import("/js/queue.js")).refreshQueue());
    const stopped = await page.evaluate(async () => (await import("/js/i18n.js")).t("job.cause.onlineSourcesOff"));
    await expect(dj(page, ".dj-songs-online .dj-import.is-failed")).toHaveText(stopped);
    await expect(dj(page, ".dj-songs-online .dj-import-btn")).toBeVisible();
  });

  test("turned off while DJ Mode is open, the online results go at once and nothing more is asked", async ({ page }) => {
    await page.route(/\/api\/settings$/, async (r) => {
      if (r.request().method() !== "GET") return r.continue();
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), online_sources: true } });
    });
    let asked = 0;
    await page.route("**/api/search", (r) => {
      asked++;
      return r.fulfill({ json: { items: [{ url: "https://www.youtube.com/watch?v=e2eOnline02", title: "E2E Online Two", uploader: "E2E", duration: 100, thumbnail: null }] } });
    });
    await openDj(page);
    const box = dj(page, ".dj-search-input");
    await box.fill("Online ");
    await expect(dj(page, ".dj-songs-online")).toHaveCount(1);
    await page.evaluate(async () => (await import("/js/onlineSources.js")).setOnlineSourcesState(false));
    await expect(dj(page, ".dj-songs-online, .dj-songs-group, .dj-songs-online-status")).toHaveCount(0);
    const before = asked;
    await box.fill("Online again ");
    await page.waitForTimeout(1200);
    expect(asked).toBe(before);
    // On again: it asks for what the box holds, without a reload.
    await page.evaluate(async () => (await import("/js/onlineSources.js")).setOnlineSourcesState(true));
    await expect(dj(page, ".dj-songs-online")).toHaveCount(1);
    expect(asked).toBe(before + 1);
  });
});
