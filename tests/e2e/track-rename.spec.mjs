// Renaming a track in the library: the pencil on a finished song's row opens
// a dialog, and the name is kept on the server (PATCH /api/jobs/{id}/title),
// with the name it was imported with kept beside it to put back.
//
// The rename endpoint is answered here, with the server's own rules (revert
// on null or on the original name), and GET /api/jobs and GET /api/jobs/{id}
// carry what it answered. Every spec shares one backend, so a real rename of
// the fixture would show up in every spec after this one. The endpoint itself
// is covered by tests/test_track_title_api.py, the name rules by
// tests/js/track-name.test.mjs.

import { test, expect } from "@playwright/test";
import {
  JOB_ID,
  SIBLING_JOB_ID,
  SIBLING_TITLE,
  TRACK_TITLE,
  fixtureTrack,
  fulfillFromServer,
  readCatalogState,
  seedCatalogState,
  seedLibrary,
  stubExportEndpoints,
  stubUpdateCheck,
} from "./helpers.mjs";
import { TRANSLATIONS } from "../../static/js/i18n.js";

const en = TRANSLATIONS.en;
const NEW_NAME = "Hollow Veins (live take)";

const row = (page, id) => page.locator(`#catalogList .cat-item[data-id="${id}"]`).first();
const pencil = (page, id) => row(page, id).locator(".cat-rename");
// A row's actions only take the pointer on hover (#724), so move onto the row
// first; a bare click on the pencil lands on the row and never reaches it.
const clickPencil = async (page, id) => {
  await row(page, id).hover();
  await pencil(page, id).click();
};
const dialog = (page) => page.locator(".track-rename");
const nameBox = (page) => page.locator(".track-rename .track-rename-name");

/**
 * Stand in for the server's names. `names[id]` is { title, original_title }
 * once a track was renamed here. `refuse`, when set, is the { status, json }
 * the next PATCH gets. Resolves to the bodies sent.
 */
async function stubRenames(page) {
  const names = {};
  const writes = [];
  const control = { names, writes, refuse: null };
  await page.route("**/api/jobs/*/title", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const id = new URL(route.request().url()).pathname.split("/")[3];
    const { title } = JSON.parse(route.request().postData() || "{}");
    writes.push({ id, title });
    if (control.refuse) {
      const { status, json } = control.refuse;
      control.refuse = null;
      return route.fulfill({ status, json });
    }
    const imported = names[id]?.original_title || (id === JOB_ID ? TRACK_TITLE : SIBLING_TITLE);
    names[id] = title === null || title === imported
      ? { title: imported, original_title: null }
      : { title, original_title: imported };
    return route.fulfill({ json: { job_id: id, ...names[id] } });
  });
  const named = (job) => (names[job.job_id] ? { ...job, ...names[job.job_id] } : job);
  await page.route(/\/api\/jobs(\?.*)?$/, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return fulfillFromServer(route, (jobs, response) => ({
      response,
      json: jobs.map((j) => ({ ...named(j), favorite: null })),
    }));
  });
  for (const id of [JOB_ID, SIBLING_JOB_ID]) {
    await page.route(`**/api/jobs/${id}`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      return fulfillFromServer(route, (job, response) => ({ response, json: named(job) }));
    });
  }
  return control;
}

async function openLibrary(page, { trashed = [] } = {}) {
  if (trashed.length) {
    const all = [JOB_ID, SIBLING_JOB_ID];
    await seedCatalogState(page, {
      folders: [
        { id: "f-unsorted", name: "Unsorted", items: all.filter((id) => !trashed.includes(id)), color: null },
        { id: "trash", name: "Trash", items: trashed, color: null },
      ],
      tracks: { [JOB_ID]: fixtureTrack(JOB_ID, TRACK_TITLE), [SIBLING_JOB_ID]: fixtureTrack(SIBLING_JOB_ID, SIBLING_TITLE) },
    });
  } else {
    await seedLibrary(page);
  }
  const server = await stubRenames(page);
  await stubExportEndpoints(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await row(page, JOB_ID).waitFor({ timeout: 20000 });
  return server;
}

async function rename(page, id, name) {
  await clickPencil(page, id);
  await expect(dialog(page)).toBeVisible();
  await nameBox(page).fill(name);
  await nameBox(page).press("Enter");
  await expect(dialog(page)).toHaveCount(0);
}

test.describe("renaming a track", () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test("the pencil opens the dialog with the name selected, and does not open the song", async ({ page }) => {
    await openLibrary(page);
    await expect(pencil(page, JOB_ID)).toHaveAttribute("aria-label", en["track.rename.buttonOf"].replace("{title}", TRACK_TITLE));
    await clickPencil(page, JOB_ID);
    await expect(dialog(page)).toBeVisible();
    await expect(nameBox(page)).toBeFocused();
    await expect(nameBox(page)).toHaveValue(TRACK_TITLE);
    // Nothing original to put back yet.
    await expect(page.locator(".track-rename-original")).toBeHidden();
    // The song did not open behind the dialog.
    await expect(page.locator("#title")).not.toHaveText(TRACK_TITLE);
  });

  test("Enter saves the name the server kept, and focus goes back to the pencil", async ({ page }) => {
    const server = await openLibrary(page);
    await rename(page, JOB_ID, `  ${NEW_NAME}  `);

    expect(server.writes).toEqual([{ id: JOB_ID, title: NEW_NAME }]);
    await expect(row(page, JOB_ID).locator(".cat-title")).toHaveText(NEW_NAME);
    await expect(pencil(page, JOB_ID)).toBeFocused();
    const stored = (await readCatalogState(page)).tracks[JOB_ID];
    expect(stored.title).toBe(NEW_NAME);
    expect(stored.originalTitle).toBe(TRACK_TITLE);
  });

  test("the new name survives a reload, and search still finds the original name", async ({ page }) => {
    await openLibrary(page);
    await rename(page, JOB_ID, NEW_NAME);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(row(page, JOB_ID).locator(".cat-title")).toHaveText(NEW_NAME);

    await page.locator("#catalogSearch").fill("Fixture Track");
    await expect(row(page, JOB_ID)).toBeVisible();
    await page.locator("#catalogSearch").fill("live take");
    await expect(row(page, JOB_ID)).toBeVisible();
    await expect(row(page, SIBLING_JOB_ID)).toBeHidden();
  });

  test("Use original name puts the imported name back", async ({ page }) => {
    const server = await openLibrary(page);
    await rename(page, JOB_ID, NEW_NAME);
    await clickPencil(page, JOB_ID);
    await expect(page.locator(".track-rename-original-text")).toHaveText(
      en["track.rename.originalName"].replace("{name}", TRACK_TITLE),
    );
    await page.locator(".track-rename-revert").click();
    await expect(dialog(page)).toHaveCount(0);

    expect(server.writes.at(-1)).toEqual({ id: JOB_ID, title: null });
    await expect(row(page, JOB_ID).locator(".cat-title")).toHaveText(TRACK_TITLE);
    expect((await readCatalogState(page)).tracks[JOB_ID].originalTitle ?? null).toBeNull();
  });

  test("Escape and Cancel change nothing", async ({ page }) => {
    const server = await openLibrary(page);
    await clickPencil(page, JOB_ID);
    await nameBox(page).fill("Not kept");
    await nameBox(page).press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(pencil(page, JOB_ID)).toBeFocused();

    await clickPencil(page, JOB_ID);
    await nameBox(page).fill("Not kept either");
    await page.locator(".track-rename-cancel").click();
    await expect(dialog(page)).toHaveCount(0);

    expect(server.writes).toEqual([]);
    await expect(row(page, JOB_ID).locator(".cat-title")).toHaveText(TRACK_TITLE);
  });

  test("an empty name is refused in the dialog, and nothing is sent", async ({ page }) => {
    const server = await openLibrary(page);
    await clickPencil(page, JOB_ID);
    await nameBox(page).fill("   \u200b ");
    await nameBox(page).press("Enter");
    await expect(page.locator(".track-rename-msg")).toHaveText(en["track.rename.empty"]);
    await expect(dialog(page)).toBeVisible();
    expect(server.writes).toEqual([]);
  });

  test("a name already over the limit is shown in full, kept by Save, and must be shortened to change", async ({ page }) => {
    // An upload's name is cut at 120 characters, a new name at 100.
    const long = "Long ".repeat(23) + "Song!";
    const server = await openLibrary(page);
    server.names[JOB_ID] = { title: long, original_title: TRACK_TITLE };
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(row(page, JOB_ID).locator(".cat-title")).toHaveText(long);

    await clickPencil(page, JOB_ID);
    await expect(nameBox(page)).toHaveValue(long);
    const msg = page.locator(".track-rename-msg");
    await expect(msg).toHaveText(en["track.rename.tooLong"].replace("{max}", "100"));
    // Unchanged, Save keeps the name: nothing to send.
    await nameBox(page).press("Enter");
    await expect(dialog(page)).toHaveCount(0);
    expect(server.writes).toEqual([]);

    await clickPencil(page, JOB_ID);
    await nameBox(page).press("End");
    await nameBox(page).press("x");
    await expect(page.locator(".track-rename-save")).toBeDisabled();
    await nameBox(page).press("Enter");
    expect(server.writes).toEqual([]);
    await nameBox(page).fill(long.slice(0, 100));
    await expect(msg).toHaveText("");
    await expect(page.locator(".track-rename-save")).toBeEnabled();
    await nameBox(page).press("Enter");
    await expect(dialog(page)).toHaveCount(0);
    expect(server.writes).toEqual([{ id: JOB_ID, title: long.slice(0, 100).trim() }]);
  });

  test("right-to-left, emoji and markup-like names are kept as typed and shown as text", async ({ page }) => {
    const server = await openLibrary(page);
    for (const name of [
      "\u0623\u0646\u0627 \u0644\u062D\u0628\u064A\u0628\u064A (Live)",
      "Family \u{1f468}\u200D\u{1f469}\u200D\u{1f467} \u591C\u306B\u99C6\u3051\u308B",
      "<img src=x onerror=alert(1)> {title} $&",
    ]) {
      await rename(page, JOB_ID, name);
      expect(server.writes.at(-1)).toEqual({ id: JOB_ID, title: name });
      await expect(row(page, JOB_ID).locator(".cat-title")).toHaveText(name);
      await expect(row(page, JOB_ID).locator("img[src='x']")).toHaveCount(0);
    }
    await clickPencil(page, JOB_ID);
    await expect(nameBox(page)).toHaveAttribute("dir", "auto");
    await expect(page.locator(".track-rename-original-text bdi")).toHaveText(TRACK_TITLE);
  });

  test("a rename refused before the restart after a move says so, and the dialog stays", async ({ page }) => {
    const server = await openLibrary(page);
    server.refuse = { status: 409, json: { detail: "server words", code: "restart_required" } };
    await clickPencil(page, JOB_ID);
    await nameBox(page).fill(NEW_NAME);
    await nameBox(page).press("Enter");
    const msg = page.locator(".track-rename-msg");
    await expect(msg).toContainText("Restart StemDeck to finish moving your stems folder.");
    await expect(msg).not.toContainText("server words");
    await expect(dialog(page)).toBeVisible();
    await expect(nameBox(page)).toBeEnabled();
    await expect(row(page, JOB_ID).locator(".cat-title")).toHaveText(TRACK_TITLE);
  });

  test("a song not finished yet says so", async ({ page }) => {
    const server = await openLibrary(page);
    server.refuse = { status: 409, json: { detail: "the song is not ready" } };
    await clickPencil(page, JOB_ID);
    await nameBox(page).fill(NEW_NAME);
    await nameBox(page).press("Enter");
    await expect(page.locator(".track-rename-msg")).toHaveText(en["track.rename.notReady"]);
  });

  test("the open song's name in the header follows the rename", async ({ page }) => {
    await openLibrary(page);
    await row(page, JOB_ID).click();
    await page.waitForFunction(
      () => !/\/\s*00:00\s*$/.test(document.querySelector("#t-time")?.textContent || "00:00 / 00:00"),
      null,
      { timeout: 20000 },
    );
    await rename(page, JOB_ID, NEW_NAME);
    await expect(page.locator("#title")).toHaveText(NEW_NAME);
  });

  test("a song in the Trash has no pencil", async ({ page }) => {
    await openLibrary(page, { trashed: [SIBLING_JOB_ID] });
    await page.locator(".rail-trash").click();
    await expect(page.locator("#catalogPanel")).toHaveClass(/trash-view/);
    const trashed = page.locator(`#catalogList .cat-item.in-trash[data-id="${SIBLING_JOB_ID}"]`);
    await expect(trashed).toBeVisible();
    await expect(trashed.locator(".cat-rename")).toHaveCount(0);
  });
});

test.describe("the Guide", () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  test("explains the pencil and every control of the dialog", async ({ page }) => {
    await openLibrary(page);
    const tip = page.locator("#helpTip");

    await page.locator("#helpModeBtn").click();
    await expect(page.locator("body")).toHaveClass(/help-mode/);
    await pencil(page, JOB_ID).hover();
    await expect(tip).toContainText(en["help.songRename"]);
    // A click while the Guide is on explains instead of opening the dialog.
    await clickPencil(page, JOB_ID);
    await expect(dialog(page)).toHaveCount(0);
    await page.locator("#helpModeBtn").click();

    await rename(page, JOB_ID, NEW_NAME);
    await clickPencil(page, JOB_ID);
    await page.evaluate(async () => (await import("/js/helpMode.js")).setHelpMode(true));
    for (const [selector, key] of [
      [".track-rename-name", "help.trackRenameName"],
      [".track-rename-revert", "help.trackRenameOriginal"],
      [".track-rename-save", "help.trackRenameSave"],
      [".track-rename-cancel", "help.trackRenameCancel"],
      [".track-rename-close", "help.trackRenameClose"],
    ]) {
      await page.locator(`.track-rename ${selector}`).hover();
      await expect(tip, key).toContainText(en[key]);
    }
  });
});
