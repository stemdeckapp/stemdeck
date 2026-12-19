// The Lyrics tab's Detect lyrics, and editing a line by double-click.
//
// The server's lyrics endpoints are stood in for: no speech model runs, and no
// lyrics.json is left behind for the specs after. What the server does with
// these requests is covered in tests/test_lyrics_detect_edit_api.py.
import { test, expect } from "@playwright/test";
import {
  JOB_ID,
  fixtureTrack,
  seedCatalogState,
  stubAudioTags,
  stubExportEndpoints,
  stubUpdateCheck,
} from "./helpers.mjs";

const WHISPER = {
  v: 1,
  source: "whisper",
  track: "E2E Fixture Track",
  artist: "",
  album: "",
  duration: 6,
  synced: "[00:00.50]Old one\n[00:02.00]Old two",
  plain: "Old one\nOld two",
  instrumental: false,
  timing: "exact",
  others: [],
  lrclib_id: null,
};

/** Open the fixture track's Lyrics tab with `lyrics` as its lyrics.json.
 * `detect` answers POST .../lyrics/detect, one answer a press. */
async function setUp(page, { lyrics = null, detect = [] } = {}) {
  const kept = { lyrics, run: "idle", posted: [], edits: [] };
  await stubExportEndpoints(page);
  await stubUpdateCheck(page);
  await stubAudioTags(page, null);
  await page.route(`**/api/jobs/${JOB_ID}/lyrics`, (route) => {
    if (!kept.lyrics) return route.fulfill({ status: 404, json: { detail: "no lyrics" } });
    return route.fulfill({ json: kept.lyrics });
  });
  await page.route(`**/api/jobs/${JOB_ID}/lyrics/lookup`, (route) =>
    route.fulfill({ status: 404, json: { detail: "nothing to look up", others: [], nothing_known: true } }));
  await page.route(`**/api/jobs/${JOB_ID}/lyrics/detect`, (route) => {
    const method = route.request().method();
    if (method === "POST") {
      kept.posted.push(route.request().postDataJSON());
      const answer = detect.shift() ?? { status: 202, json: { state: "running", phase: "transcribe", progress: 0.5 } };
      if (answer.status === 202) kept.run = "running";
      return route.fulfill(answer);
    }
    if (method === "DELETE") kept.run = "idle";
    return route.fulfill({ json: { state: kept.run, reason: null, phase: "transcribe", progress: 0.5 } });
  });
  await page.route(`**/api/jobs/${JOB_ID}/lyrics/line`, (route) => {
    const body = route.request().postDataJSON();
    kept.edits.push(body);
    kept.lyrics = {
      ...kept.lyrics,
      synced: kept.lyrics.synced.replace(body.old, body.text),
      plain: kept.lyrics.plain.replace(body.old, body.text),
      edited: true,
    };
    return route.fulfill({ json: kept.lyrics });
  });
  await seedCatalogState(page, {
    folders: [
      { id: "f-unsorted", name: "Unsorted", items: [JOB_ID], color: null },
      { id: "trash", name: "Trash", items: [], color: null },
    ],
    tracks: { [JOB_ID]: fixtureTrack(JOB_ID, "E2E Fixture Track") },
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator(".cat-item").first().waitFor({ timeout: 20000 });
  await page.locator(`.cat-item[data-id="${JOB_ID}"]`).first().click();
  await expect(page.locator(".app")).not.toHaveClass(/no-track/, { timeout: 15000 });
  await page.locator(".rail-lyrics").click();
  return kept;
}

const line = (page, n) => page.locator("#lyricsPanel .lyrics-line").nth(n);
const field = (page) => page.locator("#lyricsPanel .lyrics-edit");

test.describe("detect lyrics for an imported song", () => {
  test("runs with progress, can be cancelled, and shows what was heard", async ({ page }) => {
    const kept = await setUp(page);
    await page.locator(".lyrics-detect").click();
    await expect(page.locator("#lyricsStatus")).toHaveText("Transcribing the vocals… 50%");
    await page.locator(".lyrics-detect-cancel").click();
    await expect(page.locator("#lyricsStatus")).toHaveText("Lyrics detection cancelled.");

    await page.locator(".lyrics-detect").click();
    await expect(page.locator(".lyrics-detect-cancel")).toBeVisible();
    kept.lyrics = WHISPER;
    kept.run = "done";
    await expect(line(page, 0)).toHaveText("Old one");
  });

  test("asks before downloading a speech model", async ({ page }) => {
    const kept = await setUp(page, {
      detect: [{ status: 409, json: { detail: "needs_download", bytes: 483617219 } }],
    });
    await page.locator(".lyrics-detect").click();
    await expect(page.locator(".lyrics-detect")).toHaveClass(/armed/);
    await page.locator(".lyrics-detect").click();
    await expect(page.locator(".lyrics-detect-cancel")).toBeVisible();
    expect(kept.posted).toEqual([{}, { download: true }]);
  });
});

test.describe("editing a line", () => {
  test("double-click edits, Enter saves, and it is there after a reload", async ({ page }) => {
    const kept = await setUp(page, { lyrics: { ...WHISPER } });
    await line(page, 1).dblclick();
    await expect(field(page)).toHaveValue("Old two");
    await field(page).fill("New two");
    await field(page).press("Enter");
    await expect(line(page, 1)).toHaveText("New two");
    expect(kept.edits).toEqual([{ line: 1, old: "Old two", text: "New two" }]);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(`.cat-item[data-id="${JOB_ID}"]`).first().click();
    await page.locator(".rail-lyrics").click();
    await expect(line(page, 1)).toHaveText("New two");
  });

  test("Escape cancels, and typing is not a shortcut", async ({ page }) => {
    const kept = await setUp(page, { lyrics: { ...WHISPER } });
    await line(page, 0).dblclick();
    await field(page).fill("something");
    await field(page).press("Space");
    await field(page).press("Backspace");
    await expect(page.locator(`.cat-item[data-id="${JOB_ID}"]`).first()).toBeAttached();
    await field(page).press("Escape");
    await expect(line(page, 0)).toHaveText("Old one");
    expect(kept.edits).toEqual([]);
  });
});
