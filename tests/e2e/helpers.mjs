// Shared setup for the browser tests.
//
// Two things here are load-bearing and were both learned the hard way:
//
// 1. The sidebar renders from the library store, not from /api/jobs. A job that
//    exists on disk but is absent from the store is invisible in the UI, and a
//    test that clicks nothing passes for the wrong reason. seedLibrary writes
//    that store before any script runs.
//
// 2. The desktop and browser download paths genuinely diverge, which is why
//    #335 was invisible in a browser. stubTauri installs a controllable
//    window.__TAURI__ so the desktop branch runs, and so the test decides when
//    an export finishes rather than racing a real one.

export const JOB_ID = "e2e0deadbeef";
export const TRACK_TITLE = "E2E Fixture Track";

// The second job seed.py writes, a re-extraction of the same source. Its
// source_url is identical to the fixture track's: two jobs sharing a source
// are two library rows (#1273), and a trashed one stays trashed (#542).
export const SIBLING_JOB_ID = "e2e0cafebabe";
export const SIBLING_TITLE = "E2E Fixture Track (again)";
export const SOURCE_URL = "local:e2e-fixture";

const STORAGE_KEY = "stemdeck.folders";
const STORAGE_VERSION = 2;

/** The library store's shape for one finished track. */
export function fixtureTrack(id, title) {
  return {
    id,
    title,
    status: "done",
    stems: ["vocals", "drums", "bass", "other"],
    sourceUrl: SOURCE_URL,
    createdAt: 1700000000,
    favorite: false,
  };
}

/**
 * Write the library store before any of the app's scripts run.
 *
 * Tests that care about which folder a track is in build the state themselves
 * and call this. seedLibrary is the default arrangement on top of it.
 */
export async function seedCatalogState(page, { folders, tracks }, { once = false } = {}) {
  // once: only on the tab's first load, so a test can reload and read back
  // what the page itself saved. An init script otherwise runs on every load.
  await page.addInitScript(
    ([key, value, onlyOnce]) => {
      if (onlyOnce) {
        if (window.sessionStorage.getItem("e2e.catalogSeeded")) return;
        window.sessionStorage.setItem("e2e.catalogSeeded", "1");
      }
      window.localStorage.setItem(key, JSON.stringify(value));
    },
    [STORAGE_KEY, { v: STORAGE_VERSION, folders, tracks }, once],
  );
  // The suite tests the full studio: DAW mode (static/js/mode.js), where
  // Record, the EQ and the master are. Practice is the app's default; a test
  // of it sets the mode before this runs, and a mode already set is kept.
  await page.addInitScript(() => {
    if (!window.localStorage.getItem("stemdeck.mode")) window.localStorage.setItem("stemdeck.mode", "daw");
  });
}

/** Read the library store back, to assert on what was persisted. */
export async function readCatalogState(page) {
  return page.evaluate((key) => JSON.parse(window.localStorage.getItem(key) || "null"), STORAGE_KEY);
}

/**
 * Put both fixture tracks in the library so the sidebar renders them.
 *
 * Both, not just one. syncWithServer imports any server job the store does not
 * already know, so leaving the sibling out would add its row on every page
 * load, and specs that count rows or open the first one would see it.
 */
export async function seedLibrary(page) {
  await seedCatalogState(page, {
    folders: [
      { id: "f-unsorted", name: "Unsorted", items: [JOB_ID, SIBLING_JOB_ID], color: null },
      { id: "trash", name: "Trash", items: [], color: null },
    ],
    tracks: {
      [JOB_ID]: fixtureTrack(JOB_ID, TRACK_TITLE),
      [SIBLING_JOB_ID]: fixtureTrack(SIBLING_JOB_ID, SIBLING_TITLE),
    },
  });
}

/**
 * Install a fake Tauri bridge so the app takes its desktop code path.
 *
 * The export is two commands, and the test controls each independently:
 *
 *   pick_export_destination  the native save dialog
 *   download_to_path         the transfer
 *
 * Holding the dialog open is what makes #338 testable -- the label must still
 * read "Export Mix" while the user is choosing a folder, because nothing is
 * being exported yet. Holding the transfer open is what makes #335 testable.
 * Tests drive both through window.__e2e.
 */
export async function stubTauri(page) {
  await page.addInitScript(() => {
    const calls = [];
    let pendingResolve = null;
    let pendingReject = null;
    let pickResolve = null;

    const settle = (fn) => (v) => {
      pendingResolve = null;
      pendingReject = null;
      fn(v);
    };

    window.__e2e = {
      calls,
      // Choose a destination, as if the user hit Save in the dialog.
      choosePath: () => pickResolve && (pickResolve("token-1"), (pickResolve = null)),
      // Dismiss the dialog. No transfer follows.
      cancelPick: () => pickResolve && (pickResolve(null), (pickResolve = null)),
      pickPending: () => Boolean(pickResolve),
      // Settle the transfer that is currently in flight.
      finishSave: (value) => pendingResolve && pendingResolve(value ?? null),
      failSave: (message) => pendingReject && pendingReject(message ?? "save failed"),
      savePending: () => Boolean(pendingResolve),
      callsFor: (cmd) => calls.filter((c) => c.cmd === cmd),
    };

    window.__TAURI__ = {
      core: {
        invoke: (cmd, args) => {
          calls.push({ cmd, args });
          switch (cmd) {
            case "pick_export_destination":
              return new Promise((resolve) => { pickResolve = resolve; });
            case "download_to_path":
            case "save_audio_file":
              return new Promise((resolve, reject) => {
                pendingResolve = settle(resolve);
                pendingReject = settle(reject);
              });
            // The library store lives in the Tauri store on desktop. Back it
            // with localStorage so seedLibrary works in this mode too.
            case "store_get": {
              const raw = window.localStorage.getItem(args?.key);
              return Promise.resolve(raw === null ? null : JSON.parse(raw));
            }
            case "store_set":
              window.localStorage.setItem(args?.key, JSON.stringify(args?.value));
              return Promise.resolve(null);
            case "store_set_many":
              for (const [key, value] of Object.entries(args?.entries || {})) {
                window.localStorage.setItem(key, JSON.stringify(value));
              }
              return Promise.resolve(null);
            case "get_setup_status":
              return Promise.resolve({ ready: true, data_dir: "/tmp/e2e", ffmpeg: "/usr/bin/ffmpeg" });
            default:
              return Promise.resolve(null);
          }
        },
      },
      event: { listen: () => Promise.resolve(() => {}) },
    };
  });
}

/**
 * Keep export requests off the real backend.
 *
 * A browser-mode export is an <a download> pointed at a mixdown endpoint that
 * shells out to ffmpeg. These tests are about the menu's state machine, so the
 * bytes are irrelevant and the render time is not worth paying.
 */
export async function stubExportEndpoints(page) {
  await page.route("**/api/jobs/*/mix**", (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: Buffer.from("RIFF") }));
  await page.route("**/api/jobs/*/stems.zip**", (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", body: Buffer.from("PK") }));
  await page.route("**/api/jobs/*/render**", (route) =>
    route.fulfill({ status: 200, contentType: "audio/wav", body: Buffer.from("RIFF") }));
}

/**
 * Answer the tag read an older track asks for when it is opened (#699), with
 * `answer` as its audio_tags (null: the file had none; a function: called with
 * the job id), and record the job id of each request. `hold`, when given, is
 * awaited before answering, so a test can act while the read is still out.
 * `status` other than 200 answers with that error instead.
 */
export async function stubAudioTags(page, answer = null, { hold = null, status = 200 } = {}) {
  const asked = [];
  await page.route("**/api/jobs/*/audio-tags", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3];
    asked.push(id);
    if (hold) await hold;
    const tags = typeof answer === "function" ? answer(id) : answer;
    try {
      await route.fulfill(status === 200
        ? { status, contentType: "application/json", body: JSON.stringify({ audio_tags: tags }) }
        : { status, contentType: "application/json", body: JSON.stringify({ detail: "stubbed" }) });
    } catch {
      // The page went away while the answer was held.
    }
  });
  return asked;
}

/**
 * Answer the update check locally instead of letting it reach GitHub.
 *
 * Two reasons. It puts an external service in the path of every run, and more
 * subtly it makes the notification centre non-deterministic: when the release
 * on GitHub is newer than the version under test, an update card appears and
 * lights the same badge failure notifications use. That is real behaviour --
 * one badge for the centre -- but a test asserting on the badge has to control
 * it. A non-ok response is the check's own "nothing to see" path.
 *
 * This is why the notification tests passed locally and failed in CI: a dev
 * build reports a version containing "dev", which checkForUpdate skips, so the
 * card never appeared on a developer machine.
 */
export async function stubUpdateCheck(page, { available = false } = {}) {
  if (available) {
    // Force the "an update exists" state: the check skips dev builds, so the
    // version has to look like a release for the card to appear at all.
    await page.route("**/api/health**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          name: "StemDeck",
          status: "ok",
          version: "0.5.0",
          ffmpeg_configured: true,
          demucs_model: "htdemucs_6s",
          demucs_device: "cpu",
        }),
      }));
    // A single object, not an array: the app asks for /releases/latest, which
    // is GitHub's own answer to "which release is the latest one". A release
    // published as a pre-release, or as neither latest nor pre-release, is not
    // returned by that endpoint at all, so it cannot be offered (#666).
    await page.route("https://api.github.com/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          tag_name: "v9.9.9",
          draft: false,
          prerelease: false,
          body: "notes",
          html_url: "https://example.invalid",
          assets: [],
        }),
      }));
    return;
  }
  await page.route("https://api.github.com/**", (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ message: "stubbed by tests" }),
    }));
}

// What Playwright throws at a route handler still running when the test's
// browser context closes. A test ends as soon as its last assertion passes,
// while the page may still have a request out (a background sync, the read a
// reload started), and the handler for it keeps running through teardown.
// BrowserContext.close() disposes the context's request context first and
// closes the pages after, so each step of the handler fails in its own way:
//
//   route.fetch()                  "Test ended." / "Target page, context or browser has been closed"
//   response.json() / .text()      "Response has been disposed" (the body is gone, the page is not yet)
//   route.fulfill()                "Test ended." / "Target page, context or browser has been closed"
//
// A page reload does not dispose anything: a body fetched before it can still
// be read after it. Nothing in this suite disposes a response or a request
// context itself, so here these mean the context is closing, and nothing is
// waiting for the answer any more. Every other error (a body that is not JSON,
// a refused connection, an edit that throws) is a real failure.
const CONTEXT_CLOSING = /Test ended|Target page, context or browser has been closed|Response has been disposed/;

/** Whether `err` is Playwright saying the test's browser context is closing. */
export function contextClosing(err) {
  return CONTEXT_CLOSING.test(String(err?.message ?? err));
}

/**
 * Answer a routed request with the real backend's answer, changed by `edit`.
 *
 * Fetches the real answer, reads its body (`read`: "json" or "text"), and
 * fulfills with what `edit(body, response)` returns: the options route.fulfill
 * takes, so `response` is passed on only when the caller puts it there.
 * `fetch` is how the real answer is got, route.fetch() unless a handler needs
 * another request (a POST answered with what a GET would say).
 *
 * Every route handler that fetches the real answer goes through this rather
 * than reading the body itself. When the test ends while the request is still
 * out, the context closing ends that request here instead of throwing into the
 * finished test (see CONTEXT_CLOSING). Any other error still throws.
 */
export async function fulfillFromServer(route, edit, { read = "json", fetch = () => route.fetch() } = {}) {
  try {
    const response = await fetch();
    const body = read === "text" ? await response.text() : await response.json();
    await route.fulfill(await edit(body, response));
  } catch (err) {
    if (contextClosing(err)) return;
    throw err;
  }
}

/**
 * Serve the real donateLinks.js with these links (and, if given, templates) in
 * place of the ones it holds, so a test decides which Donate ways are set
 * whatever the shipped file says. Only the two frozen objects are replaced.
 */
export async function serveDonateLinks(page, links, templates = null, qr = null, social = null) {
  await page.route("**/js/donateLinks.js", (route) => fulfillFromServer(route, (source, res) => {
    const swap = (text, name, value) => {
      const out = text.replace(new RegExp(`(export const ${name} = Object\\.freeze\\()\\{[^}]*\\}`), (_, head) => head + JSON.stringify(value));
      if (out === text) throw new Error(`donateLinks.js has no ${name} block to fill`);
      return out;
    };
    let body = swap(source, "DONATE_LINKS", links);
    if (templates) body = swap(body, "DONATE_LINK_TEMPLATES", templates);
    if (qr) body = swap(body, "DONATE_QR", qr);
    if (social) body = swap(body, "SOCIAL_LINKS", social);
    return { response: res, body };
  }, { read: "text" }));
}

/** Open the fixture track in the studio and wait until the transport is live. */
/**
 * Keep favourites off the shared e2e backend (#734).
 *
 * A heart now writes to the server, and every spec shares one server, so a
 * favourite set by one test would come back through GET /api/jobs into the
 * next one's library. Writes are answered here instead, and the server's
 * value stays null, which the desktop reads as "never said". A test about the
 * sync itself passes `serverFavorites` to stand in for what the server knows.
 */
export async function stubFavorites(page, serverFavorites = {}) {
  const writes = [];
  await page.route("**/api/jobs/*/favorite", async (route) => {
    const id = new URL(route.request().url()).pathname.split("/")[3];
    const { favorite } = JSON.parse(route.request().postData() || "{}");
    writes.push({ id, favorite });
    serverFavorites[id] = favorite;
    await route.fulfill({ json: { job_id: id, favorite } });
  });
  await page.route(/\/api\/jobs(\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return fulfillFromServer(route, (jobs, res) => {
      for (const j of jobs) j.favorite = serverFavorites[j.job_id] ?? null;
      return { response: res, json: jobs };
    });
  });
  return writes;
}

/**
 * Online search and link import are off until the user accepts the text in
 * Settings, Experimental (#1089), and the page offers them only once
 * GET /api/settings says online_sources is true. A spec that drives the search
 * box or a link import, with those endpoints stubbed, calls this before the
 * page loads: the page then reads the setting as on.
 *
 * Only the page's view of it changes. The backend's setting is left as it is,
 * because the backend is shared by the whole suite and a spec that turned it
 * on for real would leave it on for every spec after it. A request that does
 * reach the real backend with a link still gets the 403 (covered by pytest,
 * tests/test_online_sources.py).
 */
export async function allowOnlineSources(page) {
  await page.route("**/api/settings", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return fulfillFromServer(route, (json, response) => ({ response, json: { ...json, online_sources: true } }));
  });
}

export async function openStudio(page, { tauri = false, updateAvailable = false, serverFavorites = {} } = {}) {
  await seedLibrary(page);
  const favoriteWrites = await stubFavorites(page, serverFavorites);
  if (tauri) await stubTauri(page);
  await stubExportEndpoints(page);
  await stubUpdateCheck(page, { available: updateAvailable });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator(`.cat-item[data-id="${JOB_ID}"]`).first().click();
  // The transport total only leaves 00:00 once an engine has reported a
  // duration, so it doubles as "the studio is actually ready".
  await page.waitForFunction(
    () => !/\/\s*00:00\s*$/.test(document.querySelector("#t-time")?.textContent || "00:00 / 00:00"),
    null,
    { timeout: 20000 },
  );
  return { favoriteWrites };
}

/**
 * Wait until the click track is live.
 *
 * openStudio returns once the transport reports a duration, but the metronome
 * is built later still -- after the audio engine is up and the beat grid has
 * been fetched. Acting before then hits a null metronome, where the rate and
 * accent controls silently no-op: the click looks present and does nothing.
 */
export async function waitForClickTrack(page, { revealOptions = true } = {}) {
  await page.waitForFunction(
    () => document.querySelector("#t-metro") && !document.querySelector("#t-metro").disabled,
    null,
    { timeout: 20000 },
  );
  if (revealOptions) await openClickOptions(page);
}

/**
 * Put the click-track options where a test can click them.
 *
 * Below a width footerFit measures for itself, the options move into a popover
 * behind a disclosure beside the on/off pill, instead of sitting inline. A spec that goes straight for
 * #t-metro-bar then finds a control that exists, is enabled, and cannot be
 * clicked -- and times out saying nothing about why. Opening it here keeps
 * those specs about the click track rather than about the footer's width, and
 * it is a no-op at any width that still has room for the options.
 *
 * Pass revealOptions: false to waitForClickTrack when the popover itself is
 * what is under test.
 */
export async function openClickOptions(page) {
  const more = page.locator("#t-metro-more");
  if (!(await more.isVisible())) return;
  if ((await more.getAttribute("aria-expanded")) === "true") return;
  await more.click();
  await page.locator("#t-metro-panel.open").waitFor({ timeout: 5000 });
}

/**
 * Answer /api/health with the real body but a chosen `export_formats`, the
 * capability the export menu reads to disable OGG on an ffmpeg without
 * libvorbis (#824). The real answer depends on the ffmpeg of whichever machine
 * runs the suite, so a spec that cares must fix it. Call before page.goto.
 */
export async function stubExportFormats(page, formats) {
  await page.route("**/api/health", (route) =>
    fulfillFromServer(route, (body, response) => ({ response, json: { ...body, export_formats: formats } })));
}

/**
 * Answer /api/health with the real body but a chosen `transpose_export`:
 * whether the backend's ffmpeg has the rubberband filter a transposed export
 * needs (#858). The real answer depends on the ffmpeg of whichever machine
 * runs the suite, so a spec that cares must fix it. Call before page.goto.
 */
export async function stubTransposeExport(page, value) {
  await page.route("**/api/health", (route) =>
    fulfillFromServer(route, (body, response) => ({ response, json: { ...body, transpose_export: value } })));
}

/**
 * Answer /api/health's vocal_split field ({ available, reason }) for this
 * page: whether Lead + Backing can be made on this install (#832). The real
 * answer depends on what setup and earlier splits recorded on the machine
 * running the suite. Call before page.goto.
 */
export async function stubVocalSplitHealth(page, capability) {
  await page.route("**/api/health", (route) =>
    fulfillFromServer(route, (body, response) => ({ response, json: { ...body, vocal_split: capability } })));
}

/**
 * Open the list of an Extract row chip (stemRowView.js: "vocals", "strings")
 * the way a mouse does, by pointing at it, and wait until it shows. Returns
 * the list. A chip folded behind "..." is reached by opening that panel first.
 */
export async function openStemList(page, group) {
  const chip = page.locator(`.stem-group-chip[data-group="${group}"]`);
  if (await page.locator(`#stemOverflow .stem-group-chip[data-group="${group}"]`).count()) {
    await page.locator("#stemMoreBtn").click();
  }
  await chip.hover();
  const list = page.locator(`#stemList-${group}`);
  await list.waitFor({ state: "visible", timeout: 5000 });
  return list;
}

/**
 * What the Extract row shows selected, per stem: a plain chip's or the Vocals
 * chip's aria-pressed, and a tick's aria-checked in a list (Bass and Guitar
 * are in the Strings list). Read from the DOM, whether a list is open or not.
 */
export function extractRowStems(page) {
  return page.evaluate(() => {
    const out = {};
    for (const b of document.querySelectorAll(".stem-choice[data-stem]")) {
      out[b.dataset.stem] = b.getAttribute("aria-pressed") === "true";
    }
    for (const i of document.querySelectorAll(".stem-list-item[data-stem]")) {
      out[i.dataset.stem] = i.getAttribute("aria-checked") === "true";
    }
    return out;
  });
}

export const exportUi = (page) => ({
  button: page.locator("#t-export-btn"),
  panel: page.locator("#t-export-panel"),
  label: page.locator("#t-export-label"),
  mix: page.locator("#t-export-mix"),
  stems: page.locator("#t-export-stems"),
  region: page.locator("#t-export-region"),
  fmt: (name) => page.locator(`#t-fmt-${name}`),
  error: page.locator("#error:not(.hidden)"),
  open: async () => {
    await page.locator("#t-export-btn").click();
    await page.locator("#t-export-panel:not(.hidden)").waitFor({ timeout: 5000 });
  },
});

/** The server's lyrics lookup, which the Lyrics tab asks rather than LRCLIB (#719). */
export const LYRICS_LOOKUP = /\/api\/jobs\/[a-f0-9]{12}\/lyrics\/lookup$/;

/**
 * Stand in for the server's lyrics lookup, so the lyrics specs run offline and
 * never reach LRCLIB through the shared backend.
 *
 * `rows` are LRCLIB rows. Like the server, it keeps only versions of `song` by
 * `artist` (brackets and a " - ..." tail aside), keeps the first within 3 s of
 * the track's `duration` and offers the others with it, or offers them all
 * when none is that length. What it kept or offered is then what GET
 * .../lyrics answers, as the server's lyrics.json would. The rule itself is
 * tested against the real server in tests/test_lyrics_lookup.py; this only
 * has to answer the way it does. Resolves to the requests the page made:
 * [{ id, body }].
 */
export async function stubLyricsLookup(page, { rows = [], artist = "", song = "", duration = 6, offline = false, nothingKnown = false } = {}) {
  const asked = [];
  const kept = {};
  const offered = {};
  const jobOf = (route) => new URL(route.request().url()).pathname.split("/")[3];
  const version = (r) => ({
    source: "lrclib",
    lrclib_id: r.id,
    track: r.trackName,
    artist: r.artistName,
    album: r.albumName || "",
    duration: r.duration,
    instrumental: Boolean(r.instrumental),
    synced: r.syncedLyrics || "",
    plain: r.plainLyrics || "",
  });
  const songKey = (s) => String(s || "").replace(/[([{][^)\]}]*[)\]}]/g, "").replace(/\s+-\s+.*$/, "").trim().toLowerCase();
  await page.route(/\/api\/jobs\/[a-f0-9]{12}\/lyrics$/, (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const id = jobOf(route);
    if (kept[id]) return route.fulfill({ json: kept[id], headers: { "cache-control": "no-cache" } });
    if (offered[id]?.length) return route.fulfill({ status: 404, json: { detail: "no lyrics", others: offered[id] } });
    return route.fallback();
  });
  await page.route(LYRICS_LOOKUP, (route) => {
    const id = jobOf(route);
    asked.push({ id, body: JSON.parse(route.request().postData() || "{}") });
    if (offline) return route.fulfill({ status: 502, json: { detail: "lyrics service unreachable" } });
    if (nothingKnown) return route.fulfill({ status: 404, json: { detail: "nothing to look up", others: [], nothing_known: true } });
    const mine = rows.filter((r) => r.artistName === artist && songKey(r.trackName) === songKey(song)).map(version);
    const best = mine.find((v) => Math.abs(v.duration - duration) <= 3);
    if (best) {
      kept[id] = { v: 1, ...best, timing: "exact", others: mine.filter((v) => v !== best) };
      return route.fulfill({ json: kept[id] });
    }
    offered[id] = mine;
    return route.fulfill({ status: 404, json: { detail: "no lyrics", others: mine } });
  });
  return asked;
}

/**
 * Stand in for the import queue, for a test that has to watch an import while
 * it runs. The e2e backend never separates anything, so a job that stays
 * "running" long enough to look at cannot be produced for real.
 *
 * `run()` reports the job as running and `settle()` as gone, each followed by a
 * queue read so the page sees it at once. The queue stream is held off, or its
 * own empty frames would override the stub.
 */
export async function stubImportQueue(page, jobId, title = "Importing") {
  let running = false;
  await page.route("**/api/queue", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        running: running
          ? { job_id: jobId, status: "separating", stage: "Separating 40%", progress: 0.4, title }
          : null,
        queued: [],
        paused: false,
        max_pending_uploads: 5,
        max_pending_urls: 50,
        capacity_left_uploads: 5,
        capacity_left_urls: 50,
      }),
    }));
  await page.route("**/api/queue/events", (route) => route.abort());
  const read = () => page.evaluate(async () => (await import("/js/queue.js")).refreshQueue());
  return {
    run: async () => { running = true; await read(); },
    settle: async () => { running = false; await read(); },
  };
}

/**
 * Choose a mode from the Mode menu (the Mode button at the top of the rail),
 * the only way into Karaoke ("karaoke") and Performance ("streamer"), as a
 * person does: the button, then the item.
 */
export async function chooseMode(page, mode) {
  await page.locator("#modeBtn").click();
  await page.locator(`#modeMenu .mode-item[data-mode="${mode}"]`).click();
}

/** Leave Karaoke or Performance through the Mode menu: the studio's own mode
 * (Practice or Advanced, whichever is in force) chosen again. */
export async function leaveModeView(page) {
  const mode = await page.evaluate(async () => (await import("/js/mode.js")).getMode());
  await chooseMode(page, mode);
}

/**
 * Open the library again by hand while Performance is open. Performance
 * folds an open library in a window under about 1140 px wide
 * (streamer/libraryFold.js) and leaves it open once a person opens it
 * again, so a spec that needs the narrower timeline beside the library
 * (room for the 6 s fixture to zoom) calls this after the fold.
 */
export async function reopenLibraryInPerformance(page) {
  await page.waitForFunction(() => document.querySelector(".app")?.classList.contains("cat-collapsed"));
  await page.locator("#sidebarCollapseBtn").click();
  await page.waitForFunction(() => Math.round(document.getElementById("catalogPanel").getBoundingClientRect().width) === 390);
}

/**
 * Put the fixture back to its one version (#804). Versions live on the
 * server, which every spec shares, so a spec that makes one (Extract on the
 * open song, Save as new version) leaves it behind for the next spec unless
 * it calls this. `request` is Playwright's APIRequestContext.
 */
export async function resetVersions(request, jobId = JOB_ID) {
  const res = await request.get(`/api/jobs/${jobId}/versions`);
  if (!res.ok()) return;
  const { versions } = await res.json();
  if (versions.some((v) => v.id === "main")) await request.post(`/api/jobs/${jobId}/versions/main/select`);
  for (const v of versions) {
    if (v.id !== "main") await request.delete(`/api/jobs/${jobId}/versions/${v.id}`);
  }
}

/**
 * A fake Web MIDI for MIDI controller specs (#1152). Replaces
 * navigator.requestMIDIAccess and the "midi" permission, so the real
 * static/js/controller/sources/webMidiSource.js runs against it with no test
 * hook in shipped code.
 *
 * `devices`: [{ id, name, manufacturer?, output? }] connected at load, where
 * `output` is the id of a paired output port of the same name.
 * `permission`: "granted" (default), "prompt" or "denied".
 * `secure`: false to fake a plain http LAN address.
 *
 * In the page, window.__midi:
 *   send(id, bytes)     the device sends a message; returns how many handlers got it
 *   connect(dev) / disconnect(id)   hot-plug, with statechange
 *   sent(outId)         bytes the app sent to an output
 *   requests            requestMIDIAccess calls
 *   handlers(id)        handlers on an input (onmidimessage plus listeners)
 */
export async function stubWebMidi(page, { devices = [], permission = "granted", secure = true } = {}) {
  await page.addInitScript(({ devices, permission, secure }) => {
    if (!secure) Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    const inputs = new Map();
    const outputs = new Map();
    let access = null;
    const state = { requests: 0, permission };
    function makePort(id, name, manufacturer, type) {
      const listeners = new Set();
      const port = {
        id, name, manufacturer: manufacturer || "", type, version: "1",
        state: "connected", connection: "closed", onmidimessage: null, onstatechange: null,
        sent: [],
        addEventListener(t, fn) { if (t === "midimessage") listeners.add(fn); },
        removeEventListener(t, fn) { listeners.delete(fn); },
        async open() { this.connection = "open"; return this; },
        async close() { this.connection = "closed"; return this; },
        send(bytes) { this.sent.push(Array.from(bytes)); },
        deliver(bytes) {
          const ev = { data: Uint8Array.from(bytes), timeStamp: performance.now(), target: port };
          let n = 0;
          if (typeof this.onmidimessage === "function") { this.onmidimessage(ev); n += 1; }
          for (const fn of listeners) { fn(ev); n += 1; }
          return n;
        },
        handlerCount() { return (typeof this.onmidimessage === "function" ? 1 : 0) + listeners.size; },
      };
      return port;
    }
    function add(dev) {
      inputs.set(dev.id, inputs.get(dev.id) || makePort(dev.id, dev.name, dev.manufacturer, "input"));
      inputs.get(dev.id).state = "connected";
      if (dev.output) {
        outputs.set(dev.output, outputs.get(dev.output) || makePort(dev.output, dev.name, dev.manufacturer, "output"));
        outputs.get(dev.output).state = "connected";
      }
    }
    for (const d of devices) add(d);
    const changed = (port) => { access?.onstatechange?.({ port }); };
    window.__midi = {
      get requests() { return state.requests; },
      send: (id, bytes) => (inputs.get(id)?.state === "connected" ? inputs.get(id).deliver(bytes) : 0),
      connect(dev) { add(dev); changed(inputs.get(dev.id)); if (dev.output) changed(outputs.get(dev.output)); },
      disconnect(id) {
        const p = inputs.get(id) || outputs.get(id);
        if (!p) return;
        p.state = "disconnected";
        changed(p);
      },
      sent: (id) => (outputs.get(id)?.sent || []).map((b) => b.slice()),
      clearSent: (id) => { if (outputs.get(id)) outputs.get(id).sent = []; },
      handlers: (id) => inputs.get(id)?.handlerCount() ?? 0,
      grant() { state.permission = "granted"; },
    };
    navigator.requestMIDIAccess = async (opts = {}) => {
      state.requests += 1;
      if (state.permission === "denied") throw new DOMException("denied", "NotAllowedError");
      state.permission = "granted";
      access = access || { inputs, outputs, onstatechange: null, sysexEnabled: Boolean(opts.sysex) };
      return access;
    };
    const query = navigator.permissions?.query?.bind(navigator.permissions);
    if (navigator.permissions) {
      navigator.permissions.query = async (desc) => {
        if (desc?.name === "midi") return { state: state.permission, onchange: null };
        return query(desc);
      };
    }
  }, { devices, permission, secure });
}

/**
 * The desktop bridge for MIDI controller specs (#1151, #1152), on top of
 * stubTauri: a fake core.Channel and the midi_io_* commands, so the real
 * tauriMidiSource.js runs and the spec pushes batches. Call after stubTauri.
 *
 * In the page, window.__tmidi:
 *   push(batch)           a batch from Rust ({k:"ports"|"m"|"closed"|"dropped", ...})
 *   ports(inputs, outputs) shorthand for a ports batch
 *   message(port, bytes)  shorthand for one message
 *   sessions              midi_io_subscribe calls so far
 *   opened, sent          what the page asked the bridge to do
 *   status                what midi_io_status answers (settable)
 */
export async function stubTauriMidi(page, { status = { available: true, backend: "winmm", error: null } } = {}) {
  await page.addInitScript((initial) => {
    let channel = null;
    let seq = 0;
    const tm = {
      status: initial,
      sessions: 0,
      session: 0,
      opened: new Set(),
      sent: [],
      calls: [],
      push(batch) { channel?.onmessage?.(batch); },
      ports(inputs, outputs = []) {
        this.lastPorts = { k: "ports", inputs, outputs };
        this.push(this.lastPorts);
      },
      message(p, bytes, t = performance.now()) {
        const b = bytes.length === 2 ? [...bytes, -1] : bytes;
        this.push({ k: "m", p, d: [t, ...b] });
      },
      lastPorts: { k: "ports", inputs: [], outputs: [] },
    };
    window.__tmidi = tm;
    class Channel {
      constructor() { seq += 1; this.id = seq; this.onmessage = null; }
      toJSON() { return `__CHANNEL__:${this.id}`; }
    }
    const base = window.__TAURI__.core.invoke;
    window.__TAURI__.core.Channel = Channel;
    window.__TAURI__.core.invoke = (cmd, args) => {
      if (!cmd.startsWith("midi_io_")) return base(cmd, args);
      tm.calls.push({ cmd, args });
      const stale = () => args?.session !== tm.session;
      switch (cmd) {
        case "midi_io_status":
          return Promise.resolve(tm.status);
        case "midi_io_subscribe":
          tm.sessions += 1;
          tm.session = tm.sessions;
          tm.opened.clear();
          channel = args.channel;
          setTimeout(() => tm.push(tm.lastPorts), 0);
          return Promise.resolve(tm.session);
        case "midi_io_open_input":
        case "midi_io_open_output":
          if (stale()) return Promise.reject("stale-session");
          tm.opened.add(args.portId);
          return Promise.resolve(null);
        case "midi_io_close_input":
        case "midi_io_close_output":
          if (stale()) return Promise.reject("stale-session");
          tm.opened.delete(args.portId);
          return Promise.resolve(null);
        case "midi_io_send":
          if (stale()) return Promise.reject("stale-session");
          for (const m of args.messages) tm.sent.push({ port: args.portId, bytes: m });
          return Promise.resolve(null);
        default:
          return Promise.reject(`unknown ${cmd}`);
      }
    };
  }, status);
}
