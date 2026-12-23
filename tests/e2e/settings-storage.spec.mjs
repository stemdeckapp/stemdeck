// Settings that decide where things go and how much is accepted: the stems
// (StemData) location and its safety messages, the exports folder, the YouTube
// cookies file, the max track length, the playlist import limit, the port, and
// the log viewer.
//
// Moving the library is desktop-only: only the desktop shell can ask for it
// (it sends a per-launch secret), and this suite's backend is a server, so the
// GET is answered here and the shell's move is stubbed (stubShellMove). Their
// server half (validation, the move, rollback of the setting) is covered in
// tests/test_stems_location.py.
// Everything else talks to the real backend, and every value changed is put
// back afterwards: the backend is shared by the whole suite.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";
import { seedLibrary, stubTauri } from "./helpers.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Inside the repository's git-ignored data/ folder, never a system temp dir.
const SCRATCH = path.resolve(HERE, "../../data/e2e-settings-storage");

let original;

test.beforeAll(async ({ request }) => {
  original = await (await request.get("/api/settings")).json();
});

test.afterEach(async ({ request }) => {
  await request.post("/api/settings", {
    data: {
      max_duration_sec: original.max_duration_sec,
      max_upload_mb: original.max_upload_mb,
      playlist_max_items: original.playlist_max_items,
      cookies_file: original.cookies_file || "",
    },
  });
});

async function openSettings(page, tab) {
  await seedLibrary(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator("#settingsBtn").click();
  await expect(page.locator(".library-editor")).toBeVisible();
  if (tab) await page.locator(`.settings-tab[data-tab="${tab}"]`).click();
}

/** Answer the stems location endpoints as a desktop backend would. */
async function stubStemsLocation(page, { get, post }) {
  const posts = [];
  await page.route("**/api/settings/stems-location", async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: typeof get === "function" ? get() : get });
    }
    posts.push(JSON.parse(route.request().postData() || "{}"));
    if (post === "abort") return route.abort("connectionrefused");
    return route.fulfill({ status: post.status || 200, json: post.json });
  });
  return posts;
}

const DESKTOP_GET = {
  path: "/Users/someone/Documents/StemDeck/jobs",
  bytes: 2.5 * 1024 ** 3,
  editable: true,
  is_default: true,
  restart_required: false,
  busy: false,
};

// ── StemData location ────────────────────────────────────────────────────────

test("a server deployment shows no StemData location and no empty Storage card", async ({ page }) => {
  // The real backend: not the desktop app, so the setting is not editable.
  await openSettings(page, "library");
  await expect(page.locator(".set-stems-location")).toHaveCount(0);
  await expect(page.locator(".settings-group-storage")).toHaveCount(0);
});

test("in a browser the StemData location is not offered, even on a desktop backend", async ({ page }) => {
  // #1167 review: only the desktop shell can move the library, so with no
  // shell the row would only ever say no.
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await openSettings(page, "library");
  await expect(page.locator(".set-stems-location")).toHaveCount(0);
});

test("the desktop shows where the stems are and how much is there", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubTauri(page);
  await openSettings(page, "library");
  await expect(page.locator(".stems-location-path")).toHaveAttribute("title", DESKTOP_GET.path);
  await expect(page.locator(".stems-location-size")).toHaveText("2.5 GB");
  await expect(page.locator(".stems-location-msg")).toHaveText("");
});

test("a move whose setting did not save warns that a restart would go back", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: "E:\\Stems",
    moved: {
      status: 200,
      body: { path: "E:\\Stems", moved_entries: 1, bytes_moved: 5, restart_required: true, persisted: false },
      heldError: null,
    },
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toContainText("Moved 1 item, but StemDeck could not save this as your new location");
  await expect(msg).toHaveClass(/\berror\b/);
});

test("cancelling the folder picker moves nothing", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, { picked: null, moved: null });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  await expect(page.locator(".stems-location-msg")).toHaveText("");
  expect(await page.evaluate(() => window.__e2e.callsFor("move_stems_location").length)).toBe(0);
});

test("a backend that cannot be reached is said plainly", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, { picked: "F:\\Stems", refused: "could not reach the backend: refused" });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  await expect(page.locator(".stems-location-msg")).toHaveText("Could not reach the server.");
  await expect(page.locator(".set-stems-location")).toBeEnabled();
});

test("reopening Settings after a move, before the restart, still says to restart", async ({ page }) => {
  await stubStemsLocation(page, {
    get: { ...DESKTOP_GET, path: "D:\\StemDeckData", restart_required: true },
    post: { json: {} },
  });
  await stubTauri(page);
  await openSettings(page, "library");
  await expect(page.locator(".stems-location-msg")).toHaveText("Restart StemDeck to finish switching over.");
});

test("a move left unfinished, before the last quit too, asks for the same folder again", async ({ page }) => {
  // #1167 review: the backend keeps the move on from its pending record.
  await stubStemsLocation(page, {
    get: { ...DESKTOP_GET, unfinished: "D:\\StemDeckData" },
    post: { json: {} },
  });
  await stubTauri(page);
  await openSettings(page, "library");
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText(
    "Moving the stems folder to D:\\StemDeckData has not finished. Press Change and pick that folder again to finish it.",
  );
  await expect(msg).toHaveClass(/\berror\b/);
  await expect(page.locator(".cancel-stems-move")).toBeVisible();
});

test("with no move waiting there is nothing to cancel", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubTauri(page);
  await openSettings(page, "library");
  await expect(page.locator(".stems-location-path")).toHaveAttribute("title", DESKTOP_GET.path);
  await expect(page.locator(".cancel-stems-move")).toBeHidden();
});

test("a move that fails and waits offers its cancel at once", async ({ page }) => {
  let gets = 0;
  await stubStemsLocation(page, {
    // The first GET opens Settings; the next one follows the failed move.
    get: () => ({ ...DESKTOP_GET, unfinished: gets++ ? "E:\\Stems" : null }),
    post: { json: {} },
  });
  await stubShellMove(page, {
    picked: "E:\\Stems",
    moved: { status: 500, body: { detail: "server words", code: "move_unfinished" }, heldError: null },
  });
  await openSettings(page, "library");
  await expect(page.locator(".cancel-stems-move")).toBeHidden();
  await page.locator(".set-stems-location").click();
  await expect(page.locator(".stems-location-msg")).toHaveText(
    "Moving the stems folder has not finished. Finish it first in Settings, StemData location.",
  );
  await expect(page.locator(".cancel-stems-move")).toBeVisible();
});

/** Answer the cancel as the backend would; returns how often it was asked. */
async function stubCancel(page, { status, json }) {
  const asked = [];
  await page.route("**/api/settings/stems-location/cancel", (route) => {
    asked.push(route.request().method());
    return route.fulfill({ status, json });
  });
  return asked;
}

test("a waiting move with nothing out of the old folder is cancelled from Settings", async ({ page }) => {
  // #1167 review: the backend reads the disk, removes the copies the old
  // folder holds whole, and opens writes again.
  let waiting = true;
  await stubStemsLocation(page, {
    get: () => ({ ...DESKTOP_GET, unfinished: waiting ? "E:\\Stems" : null }),
    post: { json: {} },
  });
  const asked = await stubCancel(page, { status: 200, json: { cancelled: true, path: DESKTOP_GET.path } });
  page.on("request", (r) => {
    if (r.url().endsWith("/api/settings/stems-location/cancel")) waiting = false;
  });
  await stubTauri(page);
  await openSettings(page, "library");
  await page.locator(".cancel-stems-move").click();
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText(`The move is cancelled. The library stays in ${DESKTOP_GET.path}.`);
  await expect(msg).toHaveClass(/\bok\b/);
  expect(asked).toEqual(["POST"]);
  await expect(page.locator(".cancel-stems-move")).toBeHidden();
  await expect(page.locator(".set-stems-location")).toBeEnabled();
});

test("a waiting move whose songs left the old folder says which folder holds what", async ({ page }) => {
  await stubStemsLocation(page, {
    get: { ...DESKTOP_GET, unfinished: "E:\\Stems" },
    post: { json: {} },
  });
  await stubCancel(page, {
    status: 409,
    json: { detail: "server words", code: "move_split", source: "C:\\Old", target: "E:\\Stems" },
  });
  await stubTauri(page);
  await openSettings(page, "library");
  await page.locator(".cancel-stems-move").click();
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText(
    "The move cannot be cancelled: some songs are already in E:\\Stems, and the other songs and the library list are in C:\\Old. Press Change and pick E:\\Stems again to finish the move.",
  );
  await expect(msg).toHaveClass(/\berror\b/);
  await expect(page.locator(".cancel-stems-move")).toBeEnabled();
});

// The desktop app asks the shell for the move (#1167): the shell holds the
// library list's saves while the backend moves user-data.json, then writes
// them where the library went. A save in that time used to land in the old
// folder. The shell half is in desktop/src-tauri
// (saves_during_a_stems_move_are_held_and_written_where_the_library_went,
// the_stems_move_is_posted_to_the_backend_and_its_answer_handed_back).

/** The shell's folder picker picks `picked`; its move answers `moved`, or
 * rejects with `refused`. */
async function stubShellMove(page, { picked, moved, refused }) {
  await stubTauri(page);
  await page.addInitScript(([path, answer, error]) => {
    const invoke = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "pick_stems_folder") return Promise.resolve(path);
      if (cmd === "move_stems_location") {
        window.__e2e.calls.push({ cmd, args });
        return error ? Promise.reject(error) : Promise.resolve(answer);
      }
      return invoke(cmd, args);
    };
  }, [picked, moved ?? null, refused ?? null]);
}

test("a move whose last part could not reach the backend still says the held changes were lost", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: "D:\\StemDeckData",
    moved: { status: 0, body: null, heldError: "could not save user-data.json: disk full" },
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText(
    "Could not reach the server. Changes made to the library while the stems moved could not be saved.",
  );
  await expect(msg).toHaveClass(/\berror\b/);
});

test("a move whose library list could not follow the songs says to pick the same folder again", async ({ page }) => {
  // #1167 review: the backend keeps that move on, and the same folder
  // finishes it.
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: "D:\\StemDeckData",
    moved: {
      status: 500,
      body: { detail: "Could not move user-data.json.bak: Access is denied.", code: "store_not_moved" },
      heldError: null,
    },
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText(
    "The songs are in the new folder, but the library list could not be moved with them. Press Change and pick the same folder again to finish the move.",
  );
  await expect(msg).toHaveClass(/\berror\b/);
});

test("a move already running, started before the page loaded, says so", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: "D:\\StemDeckData",
    refused: "stems-move-running: the stems folder is already moving",
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  await expect(page.locator(".stems-location-msg")).toHaveText(
    "The stems folder is already moving. Wait until it has finished.",
  );
});

test("a move refused because the library list cannot be reached stops the page", async ({ page }) => {
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: "D:\\StemDeckData",
    refused: "user-data-unavailable: user-data.json could not be read (locked)",
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  await expect(page.locator("#store-stop")).toBeVisible();
  await expect(page.locator(".stems-location-msg")).toHaveText("");
});

test("on the desktop the shell makes the move, not the page", async ({ page }) => {
  const target = "D:\\StemDeckData";
  const posts = await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: target,
    moved: {
      status: 200,
      body: { path: target, moved_entries: 3, bytes_moved: 1024, restart_required: true, persisted: true },
      heldError: null,
    },
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();

  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText("Moved 3 items. Restart StemDeck to finish switching over.");
  await expect(msg).toHaveClass(/\bok\b/);
  expect(posts).toEqual([]);
  const calls = await page.evaluate(() => window.__e2e.callsFor("move_stems_location"));
  expect(calls).toEqual([{ cmd: "move_stems_location", args: { path: target } }]);
  await expect(page.locator(".set-stems-location")).toBeEnabled();
});

test("on the desktop a refused move shows the server's reason", async ({ page }) => {
  const reason = "Pick an empty folder, or one StemDeck already uses.";
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: "C:\\Users\\someone\\Desktop",
    moved: { status: 422, body: { detail: reason }, heldError: null },
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText(reason);
  await expect(msg).toHaveClass(/\berror\b/);
});

test("changes held during the move that could not be saved are said, after the move", async ({ page }) => {
  const target = "D:\\StemDeckData";
  await stubStemsLocation(page, { get: DESKTOP_GET, post: { json: {} } });
  await stubShellMove(page, {
    picked: target,
    moved: {
      status: 200,
      body: { path: target, moved_entries: 1, bytes_moved: 5, restart_required: true, persisted: true },
      heldError: "could not save user-data.json: disk full",
    },
  });
  await openSettings(page, "library");
  await page.locator(".set-stems-location").click();
  const msg = page.locator(".stems-location-msg");
  await expect(msg).toHaveText(
    "Moved 1 item. Restart StemDeck to finish switching over. Changes made to the library while the stems moved could not be saved.",
  );
  await expect(msg).toHaveClass(/\berror\b/);
});

// ── Exports folder (desktop only) ───────────────────────────────────────────

async function stubExportsFolder(page, { current, picked }) {
  await stubTauri(page);
  await page.addInitScript(([cur, pick]) => {
    const base = window.__TAURI__.core.invoke;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (cmd === "current_exports_dir") return Promise.resolve(cur);
      if (cmd === "pick_exports_folder") {
        return pick === "fail" ? Promise.reject(new Error("no dialog")) : Promise.resolve(pick);
      }
      return base(cmd, args);
    };
  }, [current, picked]);
}

test("the exports folder is not offered in a browser", async ({ page }) => {
  await openSettings(page, "library");
  await expect(page.locator(".exports-location-row")).toHaveCount(0);
});

test("the desktop shows the exports folder and takes a new one", async ({ page }) => {
  await stubExportsFolder(page, { current: "C:\\Users\\me\\Music\\StemDeck", picked: "E:\\Drag" });
  await openSettings(page, "library");
  const pathEl = page.locator(".exports-location-path");
  await expect(pathEl).toHaveText("C:\\Users\\me\\Music\\StemDeck");
  await page.locator(".set-exports-location").click();
  await expect(pathEl).toHaveText("E:\\Drag");
  await expect(pathEl).toHaveAttribute("title", "E:\\Drag");
});

test("a picker that fails says so and keeps the folder", async ({ page }) => {
  await stubExportsFolder(page, { current: "C:\\Exports", picked: "fail" });
  await openSettings(page, "library");
  await page.locator(".set-exports-location").click();
  const msg = page.locator(".exports-location-msg");
  await expect(msg).toHaveText("The folder picker could not be opened.");
  await expect(msg).toHaveClass(/\berror\b/);
  await expect(page.locator(".exports-location-path")).toHaveText("C:\\Exports");
});

test("a shell too old to know the exports folder hides the row", async ({ page }) => {
  await stubExportsFolder(page, { current: null, picked: null });
  await openSettings(page, "library");
  await expect(page.locator(".exports-location-row")).toHaveCount(0);
});

// ── Experimental: cookies (#1089). General: max track length, playlist limit ──

test("a cookies file that does not exist is refused with a message", async ({ page, request }) => {
  await openSettings(page, "experimental");
  const input = page.locator(".set-cookies-file");
  await input.fill(path.join(SCRATCH, "missing", "cookies.txt"));
  await input.press("Tab");
  await expect(page.locator(".cookies-file-msg")).toHaveText(
    "File not found, not readable, or not in the StemDeck data folder.",
  );
  expect((await (await request.get("/api/settings")).json()).cookies_file || "").toBe(
    original.cookies_file || "",
  );
});

test("a cookies file outside the data folder is refused like a missing one", async ({ page, request }) => {
  fs.mkdirSync(SCRATCH, { recursive: true });
  const outside = path.join(SCRATCH, "cookies.txt");
  fs.writeFileSync(outside, "# Netscape HTTP Cookie File\n");
  await openSettings(page, "experimental");
  const input = page.locator(".set-cookies-file");
  await input.fill(outside);
  await input.press("Tab");
  await expect(page.locator(".cookies-file-msg")).toHaveText(
    "File not found, not readable, or not in the StemDeck data folder.",
  );
  expect((await (await request.get("/api/settings")).json()).cookies_file || "").toBe(
    original.cookies_file || "",
  );
});

test("a cookies file that exists is kept, and clearing it clears it", async ({ page, request }) => {
  // The backend's data folder: serve.sh puts the logs folder directly in it.
  const dataDir = path.dirname((await (await request.get("/api/logs")).json()).dir);
  const cookies = path.join(dataDir, "cookies.txt");
  fs.writeFileSync(cookies, "# Netscape HTTP Cookie File\n");
  await openSettings(page, "experimental");
  const input = page.locator(".set-cookies-file");

  await input.fill(cookies);
  await input.press("Tab");
  await expect.poll(async () => (await (await request.get("/api/settings")).json()).cookies_file)
    .toBe(cookies);
  await expect(page.locator(".cookies-file-msg")).toHaveText("");

  await input.fill("");
  await input.press("Tab");
  await expect.poll(async () => (await (await request.get("/api/settings")).json()).cookies_file || "")
    .toBe("");
  await expect(input).toHaveValue("");
});

test("max track length takes digits only and shows the server's ceiling", async ({ page, request }) => {
  await openSettings(page, "general");
  const input = page.locator(".set-max-duration");
  const max = Math.round(original.max_duration_max_sec / 60);
  await expect(page.locator(".set-max-duration-desc")).toHaveText(
    `Longest track accepted for processing, in minutes (max ${max}).`,
  );

  await input.fill("");
  await input.pressSequentially("9a9");
  await expect(input).toHaveValue("99");
  await input.press("Tab");
  // The server clamps and the field shows what it kept.
  await expect(input).toHaveValue(String(max));
  expect((await (await request.get("/api/settings")).json()).max_duration_sec).toBe(max * 60);
});

test("max file size takes digits only, shows the server's ceiling and is clamped by the server", async ({ page, request }) => {
  await openSettings(page, "general");
  const input = page.locator(".set-max-upload");
  const max = original.max_upload_max_mb;
  await expect(page.locator(".set-max-upload-desc")).toHaveText(
    `Largest file accepted for import, in MB (max ${max}).`,
  );

  await input.fill("");
  await input.pressSequentially("9a9");
  await expect(input).toHaveValue("99");
  await input.press("Tab");
  await expect(input).toHaveValue("99");
  expect((await (await request.get("/api/settings")).json()).max_upload_mb).toBe(99);

  // Past the ceiling the server keeps its own bound and the field shows it.
  await input.fill("");
  await input.pressSequentially("9999");
  await input.press("Tab");
  await expect(input).toHaveValue(String(max));
  expect((await (await request.get("/api/settings")).json()).max_upload_mb).toBe(max);
});

test("the playlist limit is capped at 200 before it is sent", async ({ page, request }) => {
  const sent = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/settings") {
      sent.push(JSON.parse(req.postData() || "{}"));
    }
  });
  await openSettings(page, "general");
  const input = page.locator(".set-playlist-max");
  await input.fill("750");
  await input.press("Tab");
  await expect.poll(() => sent).toContainEqual({ playlist_max_items: 200 });
  await expect(input).toHaveValue("200");
  await expect.poll(async () => (await (await request.get("/api/settings")).json()).playlist_max_items)
    .toBe(200);
});

// ── Network: port ───────────────────────────────────────────────────────────

test("in a browser the port is read-only and the panel says why", async ({ page }) => {
  await openSettings(page, "network");
  const port = page.locator(".set-port");
  await expect(port).toBeDisabled();
  await expect(port).toHaveValue(String(original.port));
  // The Network pane's own note: Privacy has server notes of its own (#1112).
  await expect(page.locator('.settings-pane[data-pane="network"] > .settings-server-note')).toContainText("read-only in server mode");
});

test("on the desktop a port below 1024 is raised to 1024 before it is saved", async ({ page }) => {
  // Answered here: GET reports the port this server runs on, not the stored
  // preference, so the stored value is only visible in what is sent.
  const sent = [];
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = JSON.parse(route.request().postData() || "{}");
    sent.push(body);
    return route.fulfill({ json: { ...original, ...body } });
  });
  await stubTauri(page);
  await openSettings(page, "network");
  const port = page.locator(".set-port");
  await expect(port).toBeEnabled();
  await port.fill("80");
  await port.press("Tab");
  await expect(port).toHaveValue("1024");
  expect(sent).toContainEqual({ port: 1024 });
});

// ── Logs ────────────────────────────────────────────────────────────────────

test("the log location lists where the logs are", async ({ page, request }) => {
  const info = await (await request.get("/api/logs")).json();
  await openSettings(page, "logs");
  await expect(page.locator(".settings-logs-path")).toHaveText(info.dir);
});

test("the application log shows the last hour, newest at the bottom", async ({ page }) => {
  const lines = Array.from({ length: 200 }, (_, i) => `2026-10-12 10:${String(i % 60).padStart(2, "0")} line ${i}`);
  const asked = [];
  await page.route("**/api/logs/application**", (route) => {
    asked.push(new URL(route.request().url()).search);
    return route.fulfill({ status: 200, contentType: "text/plain", body: lines.join("\n") });
  });
  await openSettings(page, "logs");
  await page.locator('.settings-subtab[data-sub="application"]').click();

  const view = page.locator('.settings-logtail-view[data-view="application"]');
  await expect(view).toHaveValue(/line 199$/);
  expect(asked).toEqual(["?minutes=60"]);
  const atBottom = await view.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 2);
  expect(atBottom).toBe(true);
});

test("a log that cannot be read says so with its status, and Refresh tries again", async ({ page }) => {
  let status = 500;
  await page.route("**/api/logs/backend**", (route) =>
    status === 200
      ? route.fulfill({ status: 200, contentType: "text/plain", body: "backend ok" })
      : route.fulfill({ status, body: "" }));
  await openSettings(page, "logs");
  await page.locator('.settings-subtab[data-sub="backend"]').click();
  const view = page.locator('.settings-logtail-view[data-view="backend"]');
  await expect(view).toHaveValue("Failed to load the log (status 500).");

  status = 200;
  await page.locator('.settings-logtail-refresh[data-view="backend"]').click();
  await expect(view).toHaveValue("backend ok");
});
