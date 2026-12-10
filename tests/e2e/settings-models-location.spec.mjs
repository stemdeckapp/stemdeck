// Settings > Models > Models location (#1252): where the models are kept, and
// Change, which moves them.
//
// Desktop only: the folder picker is the shell's, and the backend takes a move
// only from the desktop app on the computer it runs on. This suite's backend
// is a server, so the GET and the POST are answered here and the shell's
// picker is stubbed. The server half (the checks on the folder, the copy,
// check, save and removal, the refusals, the write door until the restart) is
// covered in tests/test_models_location.py.

import { test, expect } from "@playwright/test";
import { seedLibrary, stubTauri } from "./helpers.mjs";

async function openModels(page) {
  await seedLibrary(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator("#settingsBtn").click();
  await expect(page.locator(".library-editor")).toBeVisible();
  await page.locator('.settings-tab[data-tab="models"]').click();
}

/** Answer the models location endpoints as a desktop backend would. */
async function stubModelsLocation(page, { get, post }) {
  const posts = [];
  await page.route("**/api/settings/models-location", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: typeof get === "function" ? get(posts.length) : get });
    }
    posts.push(JSON.parse(route.request().postData() || "{}"));
    if (post === "abort") return route.abort("connectionrefused");
    return route.fulfill({ status: post.status || 200, json: post.json });
  });
  return posts;
}

/** The shell, with its folder picker answering `picked` (null: cancelled). */
async function stubPicker(page, picked) {
  await stubTauri(page);
  await page.addInitScript((path) => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "pick_models_folder") {
        window.__e2e.calls.push({ cmd, args });
        return path === "throw" ? Promise.reject("dialog failed") : Promise.resolve(path);
      }
      return invoke(cmd, args);
    };
  }, picked);
}

const GET = {
  path: "/Users/someone/Library/Application Support/StemDeck/data/models",
  bytes: 2_400_000_000,
  editable: true,
  is_default: true,
  restart_required: false,
  missing: null,
  moving: false,
  busy: false,
};
const TARGET = "/Volumes/Big/StemDeck Models";
const MOVED = { path: TARGET, files: 14, bytes_moved: 2_400_000_000, kept: 0, old_path: GET.path, restart_required: true };

test("a server deployment shows no Models location", async ({ page }) => {
  // The real backend: not the desktop app, so the row is not editable.
  await openModels(page);
  await expect(page.locator(".set-models-location")).toHaveCount(0);
});

test("in a browser the Models location is not offered, even on a desktop backend", async ({ page }) => {
  // No shell, no folder picker: the row could only say no.
  await stubModelsLocation(page, { get: GET, post: { json: {} } });
  await openModels(page);
  await expect(page.locator(".set-models-location")).toHaveCount(0);
});

test("a desktop backend that may not move them shows no row", async ({ page }) => {
  // STEMDECK_MODELS_DIR set, or TORCH_HOME elsewhere.
  await stubModelsLocation(page, { get: { ...GET, editable: false }, post: { json: {} } });
  await stubPicker(page, TARGET);
  await openModels(page);
  await expect(page.locator(".set-models-location")).toHaveCount(0);
});

test("the desktop shows where the models are and how much is there", async ({ page }) => {
  await stubModelsLocation(page, { get: GET, post: { json: {} } });
  await stubPicker(page, TARGET);
  await openModels(page);
  await expect(page.locator(".models-location-path")).toHaveAttribute("title", GET.path);
  await expect(page.locator(".models-location-size")).toHaveText("2,400 MB");
  await expect(page.locator(".models-location-msg")).toHaveText("");
  await expect(page.locator(".set-models-location")).toBeEnabled();
  // The Library tab's StemData row is untouched by this one.
  await expect(page.locator(".stems-location-path")).toHaveCount(0);
});

test("a move says where the models are, asks for the restart and closes Change", async ({ page }) => {
  const posts = await stubModelsLocation(page, {
    get: (n) => (n ? { ...GET, path: TARGET, is_default: false, restart_required: true } : GET),
    post: { json: MOVED },
  });
  await stubPicker(page, TARGET);
  await openModels(page);
  await page.locator(".set-models-location").click();
  const msg = page.locator(".models-location-msg");
  await expect(msg).toHaveText(
    "The models are in the new folder. Restart StemDeck to use the models from their new folder. Until then, changes are not saved.",
  );
  await expect(msg).toHaveClass(/\bok\b/);
  expect(posts).toEqual([{ path: TARGET }]);
  await expect(page.locator(".models-location-path")).toHaveAttribute("title", TARGET);
  await expect(page.locator(".set-models-location")).toBeDisabled();
});

test("old files the move could not remove are counted", async ({ page }) => {
  await stubModelsLocation(page, {
    get: (n) => (n ? { ...GET, path: TARGET, restart_required: true } : GET),
    post: { json: { ...MOVED, kept: 2 } },
  });
  await stubPicker(page, TARGET);
  await openModels(page);
  await page.locator(".set-models-location").click();
  await expect(page.locator(".models-location-msg")).toContainText(
    "Files that could not be removed from the old folder: 2.",
  );
});

test("cancelling the folder picker moves nothing", async ({ page }) => {
  const posts = await stubModelsLocation(page, { get: GET, post: { json: MOVED } });
  await stubPicker(page, null);
  await openModels(page);
  await page.locator(".set-models-location").click();
  await expect.poll(() => page.evaluate(() => window.__e2e.callsFor("pick_models_folder").length)).toBe(1);
  await expect(page.locator(".models-location-msg")).toHaveText("");
  expect(posts).toEqual([]);
});

test("a picker that fails to open is said", async ({ page }) => {
  await stubModelsLocation(page, { get: GET, post: { json: MOVED } });
  await stubPicker(page, "throw");
  await openModels(page);
  await page.locator(".set-models-location").click();
  await expect(page.locator(".models-location-msg")).toHaveText("Could not open the folder picker.");
});

test("a folder with files in it is refused in words, and Change opens again", async ({ page }) => {
  await stubModelsLocation(page, {
    get: GET,
    post: { status: 422, json: { detail: "That folder has files in it.", code: "models_not_empty" } },
  });
  await stubPicker(page, "/Users/someone/Desktop");
  await openModels(page);
  await page.locator(".set-models-location").click();
  const msg = page.locator(".models-location-msg");
  await expect(msg).toHaveText("That folder has files in it. Pick an empty folder, or create a new one.");
  await expect(msg).toHaveClass(/\berror\b/);
  await expect(page.locator(".set-models-location")).toBeEnabled();
});

test("not enough space names both sizes", async ({ page }) => {
  await stubModelsLocation(page, {
    get: GET,
    post: {
      status: 422,
      json: { detail: "x", code: "models_no_space", needed_bytes: 2_600_000_000, free_bytes: 900_000_000 },
    },
  });
  await stubPicker(page, TARGET);
  await openModels(page);
  await page.locator(".set-models-location").click();
  await expect(page.locator(".models-location-msg")).toHaveText(
    "Not enough free space there: the models need 2,600 MB, and 900 MB is free.",
  );
});

test("a busy backend says to wait", async ({ page }) => {
  await stubModelsLocation(page, {
    get: GET,
    post: { status: 409, json: { detail: "x", code: "models_busy" } },
  });
  await stubPicker(page, TARGET);
  await openModels(page);
  await page.locator(".set-models-location").click();
  await expect(page.locator(".models-location-msg")).toHaveText(
    "Wait until no song is separating and no model is downloading, then try again.",
  );
});

test("a backend that cannot be reached is said plainly", async ({ page }) => {
  await stubModelsLocation(page, { get: GET, post: "abort" });
  await stubPicker(page, TARGET);
  await openModels(page);
  await page.locator(".set-models-location").click();
  await expect(page.locator(".models-location-msg")).toHaveText("Could not reach the server.");
  await expect(page.locator(".set-models-location")).toBeEnabled();
});

test("reopening Settings after a move, before the restart, still says to restart", async ({ page }) => {
  await stubModelsLocation(page, {
    get: { ...GET, path: TARGET, is_default: false, restart_required: true },
    post: { json: {} },
  });
  await stubPicker(page, TARGET);
  await openModels(page);
  await expect(page.locator(".models-location-msg")).toHaveText(
    "Restart StemDeck to use the models from their new folder. Until then, changes are not saved.",
  );
  await expect(page.locator(".set-models-location")).toBeDisabled();
});

test("a chosen folder that is not there is named", async ({ page }) => {
  await stubModelsLocation(page, {
    get: { ...GET, missing: "/Volumes/Gone/Models" },
    post: { json: {} },
  });
  await stubPicker(page, TARGET);
  await openModels(page);
  await expect(page.locator(".models-location-msg")).toContainText("/Volumes/Gone/Models");
  await expect(page.locator(".models-location-msg")).toHaveClass(/\berror\b/);
});
