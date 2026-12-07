// The MIDI chip on every lane and its row (static/js/laneMidiRows.js,
// Advanced mode), and the Export menu's Include MIDI, on the real backend with
// the transcription routes answered here.
//
// A real transcription would run Basic Pitch, so GET /api/transcribe/status,
// the Transcription fields of GET /api/settings, POST .../midi, its cancel and
// DELETE are answered by a small fake that also rewrites what
// GET /api/jobs/<fixture> says (`midi`). Nothing writes to the shared backend.
// The fixture song has Vocals, Drums, Bass and Other: the Bass lane (Basic
// Pitch here) is driven through a whole run, the Drums lane (YourMT3+) for
// its named rows and what it says before its first run; the rules for every
// lane are pinned in tests/js/lane-midi-view.test.mjs.
//
// 1. The chip sits under the Model chip on every lane, and adding it changes
//    no lane row's height and no column's place (measured before and after).
// 2. Transcribe sends the stem, shows the percent and Cancel, then the note
//    count, a Download link with the .mid URL and the song's name, Re-run
//    and Remove; the Export menu then offers Include MIDI.
// 3. Cancel sends the cancel, and the row says no file was made.
// 4. Remove asks for a second press, then deletes the file.
// 5. A failed run says why in words and offers Retry; a refusal is said too.
// 6. Off in Settings hides the chip at once, without a reload.
// 7. An engine that cannot run here: the chip is dimmed, says why, opens nothing.
// 8. Practice has no MIDI chip.
// 9. Include MIDI is hidden without a MIDI file, off by default, and adds
//    midi=1 to the stems zip when ticked.
// 10. The Guide explains the chip and the row's controls (help-mode.spec
//     covers Include MIDI and the Transcription tab).
// 11. The Drums lane's roll names its rows (Kick, Snare, Hi-hat).
// 12. Before YourMT3+'s first run, the row says its download and its speed.
// 13. Stem, MIDI and Both, on the chunked and the full-decode engine, read on
//     the lane's VU taps while playing (tests/js/alt-source.test.mjs checks
//     the timing, which the 6 s fixture cannot show).

import { test, expect } from "@playwright/test";
import { openStudio, exportUi, JOB_ID, fulfillFromServer } from "./helpers.mjs";

test.use({ viewport: { width: 1600, height: 900 } });

const LANES = ["vocals", "drums", "bass", "guitar", "piano", "other"];
const YM = {
  id: "ymt3", label: "YourMT3+", version: "5e66c1e", licence: "Apache-2.0", available: true, model: "downloaded",
  download_bytes: 561_544_628, disk_bytes: 188_412_704, device: "cuda", seconds_per_minute: { cuda: 12, cpu: 69 }, uses_detail: false,
};
const STATUS = {
  available: true, reason: null, stems: LANES, max_seconds: 1200, details: ["balanced", "detailed", "clean"],
  engines: [{ id: "basic_pitch", label: "Basic Pitch", version: "0.4.0", licence: "Apache-2.0", available: true, model: "built_in" }, YM],
  stem_engines: {
    vocals: ["basic_pitch"], drums: ["ymt3"], bass: ["basic_pitch", "ymt3"], guitar: ["basic_pitch", "ymt3"],
    piano: ["basic_pitch", "ymt3"], other: ["basic_pitch", "ymt3"],
  },
  default_engines: { vocals: "basic_pitch", drums: "ymt3", bass: "ymt3", guitar: "basic_pitch", piano: "ymt3", other: "ymt3" },
};
// Every lane on, the Bass lane on Basic Pitch, the others on their defaults.
const SETTINGS = {
  transcribe_detail: "balanced",
  ...Object.fromEntries(LANES.map((l) => [`transcribe_${l}`, "auto"])),
  ...Object.fromEntries(LANES.map((l) => [`transcribe_${l}_engine`, STATUS.default_engines[l]])),
  transcribe_bass_engine: "basic_pitch",
};
const LANE_RE = LANES.join("|");
const DONE = {
  state: "done", pct: 100, notes: 312, engine: "basic_pitch", detail: "balanced", tempo_source: "song",
  at: "2026-11-25T10:00:00Z", error_code: null, has_file: true,
};

/**
 * The fake. `midi` is the song's `midi`; `settings` the Transcription fields;
 * `status` the engine's answer; `refuse` answers POST .../midi with that
 * { status, code } instead of starting a run. `calls` records every request.
 */
async function stubServer(page, { midi = {}, settings = {}, status = STATUS, refuse = null } = {}) {
  const state = {
    midi: { ...midi },
    settings: { ...SETTINGS, ...settings },
    calls: [],
    // Inside the 6 s fixture song: three bass notes.
    notes: [[1, 1.5, 40, 127], [2, 3, 45, 64], [4, 4.5, 52, 100]],
    // And the drums: kicks, a snare and a hi-hat, General MIDI percussion.
    drumNotes: [[0.5, 0.51, 36, 120], [1, 1.01, 42, 80], [1.5, 1.51, 38, 110], [2, 2.01, 36, 120]],
  };
  await page.route("**/api/transcribe/status", (route) => route.fulfill({ json: status }));
  await page.route("**/api/settings", async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const body = JSON.parse(req.postData() || "{}");
      const mine = Object.keys(body).filter((k) => k.startsWith("transcribe_") && k !== "transcribe_lyrics");
      if (!mine.length) return route.continue();
      state.calls.push({ method: "POST", path: "/api/settings", body });
      Object.assign(state.settings, body);
      return fulfillFromServer(route, (json) => ({ json: { ...json, ...state.settings } }),
        { fetch: () => page.request.get("/api/settings") });
    }
    return fulfillFromServer(route, (json, res) => ({ response: res, json: { ...json, ...state.settings } }));
  });
  await page.route(new RegExp(`/api/jobs/${JOB_ID}$`), async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    return fulfillFromServer(route, (json, res) => ({ response: res, json: { ...json, midi: state.midi } }));
  });
  await page.route(new RegExp(`/api/jobs/${JOB_ID}/midi(/(${LANE_RE})(/cancel)?)?$`), async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() ? JSON.parse(req.postData()) : null;
    state.calls.push({ method: req.method(), path, body });
    if (req.method() === "DELETE") {
      const stem = path.split("/")[5];
      delete state.midi[stem];
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/cancel")) {
      const stem = path.split("/")[5];
      if (state.midi[stem]) state.midi[stem] = { ...state.midi[stem], state: "cancelled" };
      return route.fulfill({ json: { state: "cancelled" } });
    }
    if (refuse) return route.fulfill({ status: refuse.status, json: { detail: "refused", code: refuse.code } });
    const prev = state.midi[body.stem] || {};
    state.midi[body.stem] = { ...DONE, ...prev, state: "running", pct: 42, notes: null, has_file: prev.has_file === true, error_code: null };
    return route.fulfill({ status: 202, json: { state: "running" } });
  });
  await page.route(new RegExp(`/api/jobs/${JOB_ID}/stems/(${LANE_RE})\\.mid`), (route) =>
    route.fulfill({ status: 200, contentType: "audio/midi", body: Buffer.from("MThd") }));
  // The notes of the file, for the piano roll and the MIDI sound.
  await page.route(new RegExp(`/api/jobs/${JOB_ID}/midi/(${LANE_RE})/notes`), (route) => {
    const stem = new URL(route.request().url()).pathname.split("/")[5];
    if (!state.midi[stem]?.has_file) return route.fulfill({ status: 404, json: { detail: "no", code: "no_midi" } });
    const notes = stem === "drums" ? state.drumNotes : state.notes;
    return route.fulfill({ json: { notes, bpm: 120, tempo_source: "song", stem_rms: STEM_RMS } });
  });
  return state;
}

// The stem's level the notes answer carries (the server measures the stem
// file, app/pipeline/stem_level.py): the MIDI sound is matched to it on both
// engines. Not the fixture's own level, so a match to anything else shows.
const STEM_RMS = 0.03;

const header = (page, lane) => page.locator(`.mixer-column .lane-header[data-stem="${lane}"]`);
const chip = (page, lane) => header(page, lane).locator(":scope > .mx-model-slot > .midi-tab");
const waveRow = (page, lane) => page.locator(`.stem-waveform-row.midi-panel-lane[data-midi-lane="${lane}"]`);
const mixRow = (page, lane) => page.locator(`.mixer-column .midi-panel-row[data-midi-lane="${lane}"]`);

async function openMidiRow(page, lane = "bass") {
  await chip(page, lane).click();
  await expect(waveRow(page, lane)).toBeVisible();
}

/** Every lane header's box and the bass header's columns, to compare. */
function measure(page) {
  return page.evaluate(() => {
    const box = (e) => { const b = e.getBoundingClientRect(); return { t: Math.round(b.top * 10) / 10, h: Math.round(b.height * 10) / 10, l: Math.round(b.left * 10) / 10, w: Math.round(b.width * 10) / 10 }; };
    const rows = [...document.querySelectorAll(".mixer-column .lane-header[data-stem]")].map((e) => ({ stem: e.dataset.stem, ...box(e) }));
    const waves = [...document.querySelectorAll(".stem-waveform-layer > .stem-waveform-row[data-stem]")].map((e) => ({ stem: e.dataset.stem, ...box(e) }));
    const bass = document.querySelector('.mixer-column .lane-header[data-stem="bass"]');
    const cols = [...bass.querySelectorAll(":scope > *")].filter((e) => e.getBoundingClientRect().width > 0).map((e) => ({ cls: e.className.split(" ")[0], ...box(e) }));
    return { rows, waves, cols };
  });
}

/** Every visible row of both columns, top to bottom (as lane-model.spec reads them). */
async function expectAligned(page, label) {
  const s = await page.evaluate(() => {
    const id = (e) => (e.dataset.midiLane ? `midi:${e.dataset.midiLane}` : e.dataset.modelLane ? `model:${e.dataset.modelLane}` : e.dataset.eqLane ? `eq:${e.dataset.eqLane}` : e.dataset.stem || e.dataset.take || "?");
    const read = (sel) => [...document.querySelectorAll(sel)]
      .filter((e) => !e.classList.contains("hidden") && e.getBoundingClientRect().height > 0)
      .map((e) => { const b = e.getBoundingClientRect(); return { id: id(e), top: b.top, h: b.height }; })
      .sort((a, b) => a.top - b.top);
    return { mix: read(".mixer-column .lane-header"), wave: read(".stem-waveform-layer > .stem-waveform-row") };
  });
  expect(s.wave.map((r) => r.id), `${label}: rows`).toEqual(s.mix.map((r) => r.id));
  const worst = Math.max(0, ...s.mix.map((r, i) => Math.max(Math.abs(r.top - s.wave[i].top), Math.abs(r.h - s.wave[i].h))));
  expect(worst, `${label}: worst drift ${worst.toFixed(2)} px`).toBeLessThanOrEqual(1);
}

/** What the Settings dialog announces after a save, as a change in Settings would. */
const announce = (page, detail) => page.evaluate((d) => {
  document.dispatchEvent(new CustomEvent("stemdeck:settings-applied", { detail: d }));
}, detail);

test("the chip sits under the Model chip on every lane, and moves nothing", async ({ page }) => {
  const off = Object.fromEntries(LANES.map((l) => [`transcribe_${l}`, "off"]));
  await stubServer(page, { settings: off });
  await openStudio(page);
  await expect(page.locator(".midi-tab")).toHaveCount(0);
  const before = await measure(page);
  await announce(page, Object.fromEntries(LANES.map((l) => [`transcribe_${l}`, "auto"])));
  await expect(chip(page, "bass")).toBeVisible();
  const after = await measure(page);
  expect(after.rows, "lane header rows").toEqual(before.rows);
  expect(after.waves, "waveform rows").toEqual(before.waves);
  expect(after.cols, "the bass header's columns").toEqual(before.cols);
  // Every lane the fixture song has: Vocals, Drums, Bass and Other.
  for (const lane of ["vocals", "drums", "other"]) await expect(chip(page, lane)).toHaveCount(1);
  // Two notes, drawn in the rail's line style, not a word.
  await expect(chip(page, "bass").locator(".midi-tab-face svg")).toHaveCount(1);
  await expect(chip(page, "bass")).toHaveAttribute("aria-label", "MIDI from Bass");
  await expect(chip(page, "bass")).toHaveAttribute("title", "MIDI from Bass");
  // Under the Model chip, the two cells filling the column.
  const slot = await header(page, "bass").locator(":scope > .mx-model-slot").boundingBox();
  const model = await header(page, "bass").locator(":scope > .mx-model-slot > .model-tab").boundingBox();
  const midi = await chip(page, "bass").boundingBox();
  expect(midi.y).toBeGreaterThanOrEqual(model.y + model.height - 0.5);
  expect(Math.abs(model.height + midi.height - slot.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(midi.width - slot.width)).toBeLessThanOrEqual(1);
});

test("Transcribe shows the percent and Cancel, then the notes, Download, Re-run and Remove", async ({ page }) => {
  const server = await stubServer(page);
  await openStudio(page);
  await openMidiRow(page);
  await expect(chip(page, "bass")).toHaveAttribute("aria-expanded", "true");
  await expect(mixRow(page, "bass").locator(".eq-side-lane")).toHaveText("Bass");
  await expectAligned(page, "MIDI row open");
  const row = waveRow(page, "bass");
  await expect(row.locator(".midi-status")).toHaveText("Turns Bass into MIDI notes that a music program can open.");
  await expect(row.locator(".midi-transcribe")).toBeVisible();
  await expect(row.locator(".midi-download, .midi-rerun, .midi-remove, .midi-cancel")).toHaveCount(4);
  await expect(row.locator(".midi-download")).toBeHidden();
  await expect(exportUi(page).panel.locator("#t-export-midi-wrap")).toBeHidden();

  await row.locator(".midi-transcribe").click();
  await expect.poll(() => server.calls.find((c) => c.method === "POST" && c.path.endsWith("/midi"))?.body).toEqual({ stem: "bass" });
  await expect(row.locator(".midi-pct")).toHaveText("42%");
  await expect(row.locator(".midi-cancel")).toBeVisible();
  await expect(row.locator(".midi-transcribe")).toBeHidden();
  await expect(row.locator(".midi-status")).toHaveText("Transcribing Bass on this computer...");
  await expect(chip(page, "bass").locator(".midi-tab-mark")).toHaveText("42%");

  server.midi.bass = { ...DONE };
  await expect(row.locator(".midi-status")).toHaveText("312 notes from Bass.");
  await expect(row.locator(".midi-hint")).toHaveText("Detail: Balanced. Timed to the song's tempo.");
  const dl = row.locator(".midi-download");
  await expect(dl).toBeVisible();
  await expect(dl).toHaveText("Download .mid");
  await expect(dl).toHaveAttribute("href", `/api/jobs/${JOB_ID}/stems/bass.mid?v=2026-11-25T10%3A00%3A00Z`);
  await expect(dl).toHaveAttribute("download", "E2E_Fixture_Track_bass.mid");
  await expect(row.locator(".midi-rerun")).toBeVisible();
  await expect(row.locator(".midi-remove")).toBeVisible();
  await expect(row.locator(".midi-cancel")).toBeHidden();
  await expect(chip(page, "bass")).toHaveAttribute("data-mark", "done");
  await expect(chip(page, "bass")).toHaveAttribute("aria-label", "MIDI from Bass: a file is ready");

  // A re-run keeps the earlier file's Download while it runs.
  await row.locator(".midi-rerun").click();
  await expect(row.locator(".midi-cancel")).toBeVisible();
  await expect(dl).toBeVisible();
  await expect(row.locator(".midi-status")).toContainText("The earlier MIDI file stays until the new one is done.");
  await expectAligned(page, "MIDI row while it runs");
  // Closing the row takes it out of both columns.
  await chip(page, "bass").click();
  await expect(waveRow(page, "bass")).toHaveCount(0);
  await expect(mixRow(page, "bass")).toHaveCount(0);
  await expectAligned(page, "MIDI row closed");
});

test("Cancel sends the cancel, and the row says no file was made", async ({ page }) => {
  const server = await stubServer(page, { midi: { bass: { ...DONE, state: "running", pct: 10, notes: null, has_file: false } } });
  await openStudio(page);
  await openMidiRow(page);
  const row = waveRow(page, "bass");
  await expect(row.locator(".midi-pct")).toHaveText("10%");
  await row.locator(".midi-cancel").click();
  await expect.poll(() => server.calls.some((c) => c.method === "POST" && c.path.endsWith("/midi/bass/cancel"))).toBe(true);
  await expect(row.locator(".midi-status")).toHaveText("Stopped. No MIDI file was made.");
  await expect(row.locator(".midi-transcribe")).toBeVisible();
});

test("Remove asks for a second press, then deletes the file", async ({ page }) => {
  const server = await stubServer(page, { midi: { bass: { ...DONE } } });
  await openStudio(page);
  await openMidiRow(page);
  const row = waveRow(page, "bass");
  const remove = row.locator(".midi-remove");
  await remove.click();
  await expect(remove).toHaveText("Press again to delete the MIDI file");
  await expect(remove).toHaveClass(/armed/);
  expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
  await remove.click();
  await expect.poll(() => server.calls.find((c) => c.method === "DELETE")?.path).toBe(`/api/jobs/${JOB_ID}/midi/bass`);
  await expect(row.locator(".midi-status")).toHaveText("The MIDI file was deleted.");
  await expect(row.locator(".midi-transcribe")).toBeVisible();
  await expect(row.locator(".midi-download")).toBeHidden();
});

test("a failed run says why and offers Retry; a refusal is said in words", async ({ page }) => {
  const server = await stubServer(page, {
    midi: { bass: { ...DONE, state: "error", error_code: "worker_failed", has_file: false, notes: null } },
    refuse: { status: 409, code: "busy" },
  });
  await openStudio(page);
  await expect(chip(page, "bass")).toHaveAttribute("data-mark", "error");
  await openMidiRow(page);
  const row = waveRow(page, "bass");
  await expect(row.locator(".midi-status")).toHaveText("The transcription engine stopped with an error. Try again.");
  await expect(row.locator(".midi-status")).toHaveAttribute("data-kind", "error");
  await row.locator(".midi-retry").click();
  await expect.poll(() => server.calls.filter((c) => c.method === "POST" && c.path.endsWith("/midi")).length).toBe(1);
  await expect(row.locator(".midi-status")).toHaveText("Another job is running on this song. Try again when it finishes.");
});

test("Off in Settings hides the chip at once", async ({ page }) => {
  const server = await stubServer(page);
  await openStudio(page);
  await expect(chip(page, "bass")).toBeVisible();
  await page.locator("#settingsBtn").click();
  await page.locator('.settings-tab[data-tab="transcription"]').click();
  await page.locator('select[data-field="transcribe_bass"]').selectOption("off");
  await expect.poll(() => server.calls.find((c) => c.path === "/api/settings")?.body).toEqual({ transcribe_bass: "off" });
  await expect(chip(page, "bass")).toHaveCount(0);
  await page.locator('select[data-field="transcribe_bass"]').selectOption("auto");
  await expect(chip(page, "bass")).toHaveCount(1);
});

test("an engine that cannot run here: the chip is dimmed, says why, and opens nothing", async ({ page }) => {
  await stubServer(page, { status: { ...STATUS, available: false, reason: "unsupported_platform" } });
  await openStudio(page);
  await expect(chip(page, "bass")).toBeVisible();
  await expect(chip(page, "bass")).toHaveClass(/off/);
  await expect(chip(page, "bass")).toHaveAttribute("title", "Transcription is not available on this computer (Intel Mac).");
  await expect(chip(page, "bass")).toHaveAttribute("aria-disabled", "true");
  // Playwright waits for an aria-disabled control to become enabled before it
  // clicks, which this one never does. A person can still press it, so the
  // press is made anyway, and it must open nothing.
  await chip(page, "bass").click({ force: true });
  await expect(waveRow(page, "bass")).toHaveCount(0);
});

test("Practice has no MIDI chip", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("stemdeck.mode", "practice"));
  await stubServer(page, { midi: { bass: { ...DONE } } });
  await openStudio(page);
  await expect(page.locator(".midi-tab")).toHaveCount(0);
});

test("Include MIDI shows only with a MIDI file, is off by default, and adds midi=1", async ({ page }) => {
  await page.route(/\/api\/jobs\/[^/]+\/stems\/all\.zip/, (route) =>
    route.fulfill({ status: 200, contentType: "application/zip", headers: { "Content-Disposition": "attachment" }, body: Buffer.from("PK") }));
  const server = await stubServer(page, { midi: { bass: { ...DONE } } });
  await openStudio(page);
  const ui = exportUi(page);
  const wrap = page.locator("#t-export-midi-wrap");
  const box = page.locator("#t-export-midi");
  await ui.open();
  await expect(wrap).toBeVisible();
  await expect(wrap).toContainText("Include MIDI");
  await expect(box).not.toBeChecked();
  // The zip is an <a download>: Chromium hands it to its download manager,
  // which Playwright reports as a download, not as a request of the page.
  let dl = page.waitForEvent("download");
  await ui.stems.click();
  let url = new URL((await dl).url());
  expect(url.pathname).toBe(`/api/jobs/${JOB_ID}/stems/all.zip`);
  expect(url.searchParams.get("midi")).toBeNull();

  // An export holds the menu shut while the button shows it is busy
  // (main.js EXPORT_FLASH_MS in a browser): the menu opens again after.
  await expect(ui.button).not.toHaveClass(/is-busy/);
  await ui.open();
  await box.check();
  dl = page.waitForEvent("download");
  await ui.stems.click();
  url = new URL((await dl).url());
  expect(url.pathname).toBe(`/api/jobs/${JOB_ID}/stems/all.zip`);
  expect(url.searchParams.get("midi")).toBe("1");
  // Kept for the next visit.
  expect(await page.evaluate(() => localStorage.getItem("stemdeck.exportMidi"))).toBe("1");
  // The fixture song has no video, so the MP4 case (the switch hides with
  // the stems rows, daw.css #t-export-panel.fmt-mp4) is not driven here.
  expect(server.calls.filter((c) => c.method !== "GET")).toEqual([]);
});

test("Include MIDI is not offered for a song without a MIDI file", async ({ page }) => {
  await stubServer(page, { midi: { bass: { ...DONE, state: "running", pct: 5, notes: null, has_file: false } } });
  await openStudio(page);
  await exportUi(page).open();
  await expect(page.locator("#t-export-midi-wrap")).toBeHidden();
});

test("the Guide explains the chip and the row's controls", async ({ page }) => {
  await stubServer(page, { midi: { bass: { ...DONE } } });
  await openStudio(page);
  await openMidiRow(page);
  await page.locator("#helpModeBtn").click();
  await expect(page.locator("body")).toHaveClass(/help-mode/);
  const tip = page.locator("#helpTip");
  const row = waveRow(page, "bass");
  for (const [loc, words] of [
    [chip(page, "bass"), "the notes icon under the microchip"],
    [row.locator(".midi-download"), "as a .mid file"],
    [row.locator(".midi-rerun"), "Transcribes the lane again"],
    [row.locator(".midi-remove"), "Deletes the lane's MIDI file"],
  ]) {
    await loc.hover();
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(words);
  }
});

/** The heard playhead's x and a roll note's left edge, after a seek to `t`. */
async function noteAndPlayhead(page, index, t) {
  return page.evaluate(async ([i, at]) => {
    const st = await import("/js/state.js");
    st.audioEngine.seek(at);
    await new Promise((r) => setTimeout(r, 300));
    const rect = document.querySelectorAll('.midi-roll[data-midi-lane="bass"] rect')[i].getBoundingClientRect();
    const line = document.querySelector(".lane-playhead-line").getBoundingClientRect();
    return { note: rect.left, playhead: line.left + line.width / 2 };
  }, [index, t]);
}

test("the notes icon opens the row and draws the notes over the waveform, on its timeline", async ({ page }) => {
  await stubServer(page, { midi: { bass: { ...DONE } } });
  await openStudio(page);
  await openMidiRow(page);
  await expect(chip(page, "bass")).toHaveClass(/viewing/);
  const row = page.locator('.stem-waveform-layer > .stem-waveform-row[data-stem="bass"]');
  const roll = row.locator(':scope > svg.midi-roll[data-midi-lane="bass"]');
  await expect(roll).toHaveCount(1);
  await expect(row).toHaveClass(/midi-view/);
  await expect(roll.locator("rect")).toHaveCount(3);
  // Highest note at the top, a harder note stronger.
  const ys = await roll.locator("rect").evaluateAll((els) => els.map((e) => Number(e.getAttribute("y"))));
  expect(ys[2]).toBeLessThan(ys[1]);
  expect(ys[1]).toBeLessThan(ys[0]);
  await expect(roll.locator("rect").first()).toHaveAttribute("fill-opacity", "1");
  // The waveform is still there, and the Sound is Stem: the waveform in front.
  await expect(row.locator(":scope > .stem-waveform-svg")).toHaveCount(1);
  await expect(row).toHaveAttribute("data-midi-source", "stem");
  await expect.poll(() => picture(page, "bass")).toMatchObject({ front: "waveform", waveStronger: true });
  for (const [i, t] of [[0, 1], [1, 2], [2, 4]]) {
    const at = await noteAndPlayhead(page, i, t);
    expect(Math.abs(at.note - at.playhead), `note ${i} at zoom 1`).toBeLessThanOrEqual(1.5);
  }
  // Zoomed in, the lanes are redrawn and the roll comes back, still in line.
  await page.evaluate(async () => (await import("/js/transport.js")).setWaveZoomLevel(4));
  await expect(roll).toHaveCount(1);
  const at = await noteAndPlayhead(page, 1, 2);
  expect(Math.abs(at.note - at.playhead), "note 1 at zoom 4").toBeLessThanOrEqual(1.5);
  // Closing the row takes the roll away.
  await chip(page, "bass").click();
  await expect(roll).toHaveCount(0);
  await expect(chip(page, "bass")).not.toHaveClass(/viewing/);
  await expect(row).not.toHaveAttribute("data-midi-source", /.+/);
});

/**
 * Which of the lane's two pictures is in front and stronger, as drawn: the
 * computed opacity of the waveform's SVG and of the roll, and their order in
 * the row (the roll behind is z-index -1, in front it follows the waveform).
 */
function picture(page, lane) {
  return page.evaluate((l) => {
    const row = document.querySelector(`.stem-waveform-layer > .stem-waveform-row[data-stem="${l}"]`);
    const wave = Number(getComputedStyle(row.querySelector(":scope > .stem-waveform-svg")).opacity);
    const rollStyle = getComputedStyle(row.querySelector(":scope > svg.midi-roll"));
    const notes = Number(rollStyle.opacity);
    return {
      source: row.dataset.midiSource,
      front: rollStyle.zIndex === "-1" ? "waveform" : "notes",
      wave,
      notes,
      waveStronger: wave > notes,
      notesStronger: notes > wave,
      even: wave === notes,
    };
  }, lane);
}

/**
 * How the lane's notes are drawn: the weakest computed fill-opacity of a note
 * and the narrowest note on screen, px. The stub's drum hits last 10 ms,
 * about 1.5 px at zoom 1 over the 6 s fixture, so the minimum width shows.
 */
function noteLook(page, lane) {
  return page.evaluate((l) => {
    const rects = [...document.querySelectorAll(`.midi-roll[data-midi-lane="${l}"] rect`)];
    return {
      opacity: Math.min(...rects.map((r) => Number(getComputedStyle(r).fillOpacity))),
      width: Math.min(...rects.map((r) => r.getBoundingClientRect().width)),
    };
  }, lane);
}

// The picture follows the Sound on the click, before the MIDI sound is ready,
// and on the Drums lane as on a pitched one.
for (const lane of ["bass", "drums"]) {
  test(`the ${lane} lane's picture follows its Sound: Stem, MIDI, Both`, async ({ page }) => {
    await stubServer(page, { midi: { [lane]: { ...DONE, ...(lane === "drums" ? { engine: "ymt3", notes: 4 } : {}) } } });
    await openStudio(page);
    await openMidiRow(page, lane);
    const row = page.locator(`.stem-waveform-layer > .stem-waveform-row[data-stem="${lane}"]`);
    await expect(row.locator(":scope > svg.midi-roll")).toHaveCount(1);
    const source = waveRow(page, lane).locator(".midi-source");
    await expect(row).toHaveAttribute("data-midi-source", "stem");
    await expect.poll(() => picture(page, lane)).toMatchObject({ front: "waveform", waveStronger: true });

    await source.locator('[data-source="midi"]').click();
    await expect(row).toHaveAttribute("data-midi-source", "midi");
    await expect.poll(() => picture(page, lane)).toMatchObject({ front: "notes", notesStronger: true, notes: 1 });
    // What plays is drawn as bright as the waveform in Stem: every note at
    // full strength whatever its velocity, and none a hairline.
    await expect.poll(() => noteLook(page, lane)).toMatchObject({ opacity: 1 });
    expect((await noteLook(page, lane)).width).toBeGreaterThanOrEqual(1.8);

    // A redraw of the lanes (a zoom) keeps it.
    await page.evaluate(async () => (await import("/js/transport.js")).setWaveZoomLevel(3));
    await expect(row.locator(":scope > svg.midi-roll")).toHaveCount(1);
    await expect(row).toHaveAttribute("data-midi-source", "midi");
    await expect.poll(async () => (await noteLook(page, lane)).width).toBeGreaterThanOrEqual(1.8);

    // Both waits for the MIDI sound to be ready (the switch is off meanwhile).
    await expect(source.locator('[data-source="both"]')).toBeEnabled();
    await source.locator('[data-source="both"]').click();
    await expect(row).toHaveAttribute("data-midi-source", "both");
    await expect.poll(() => picture(page, lane)).toMatchObject({ front: "notes", even: true });

    // Closing and opening the row again keeps the lane's Sound and its picture.
    await chip(page, lane).click();
    await expect(row).not.toHaveAttribute("data-midi-source", /.+/);
    await openMidiRow(page, lane);
    await expect(row).toHaveAttribute("data-midi-source", "both");

    await source.locator('[data-source="stem"]').click();
    await expect(row).toHaveAttribute("data-midi-source", "stem");
    await expect.poll(() => picture(page, lane)).toMatchObject({ front: "waveform", waveStronger: true });
    // Behind the waveform a soft note stays fainter: velocity is the cue there.
    if (lane === "bass") await expect.poll(async () => (await noteLook(page, lane)).opacity).toBeLessThan(1);
  });
}

/** The RMS of each of the bass lane's VU taps now: [stem, MIDI] once the MIDI is in. */
function laneLevels(page) {
  return page.evaluate(async () => (await import("/js/state.js")).audioEngine.getAnalysers("bass").map((a) => {
    const d = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(d);
    let sum = 0;
    for (const v of d) sum += v * v;
    return Math.sqrt(sum / d.length);
  }));
}

// Both engines: the chunked one is the default for every song with peaks (the
// fixture has them); "fulldecode" is the flag's other engine. The switch used
// to be off on the chunked one, so it was unusable in normal use.
for (const engine of ["chunked", "fulldecode"]) {
  test(`Stem, MIDI and Both switch what the lane plays (${engine} engine)`, async ({ page }) => {
    if (engine === "fulldecode") await page.addInitScript(() => localStorage.setItem("stemdeck.audioEngine", "fulldecode"));
    await stubServer(page, { midi: { bass: { ...DONE } } });
    await openStudio(page);
    // The engine the song is on: only the full decode hands the visuals its buffers.
    const buffers = () => page.evaluate(async () => [...(await import("/js/state.js")).audioEngine.getBuffers().keys()]);
    if (engine === "chunked") expect(await buffers()).toEqual([]);
    else expect(await buffers()).toContain("bass");
    await openMidiRow(page);
    const source = waveRow(page, "bass").locator(".midi-source");
    await expect(source).toBeVisible();
    await expect(source.locator(".midi-source-btn")).toHaveText(["Stem", "MIDI", "Both"]);
    for (const b of await source.locator(".midi-source-btn").all()) await expect(b).toBeEnabled();
    await expect(source.locator('[data-source="stem"]')).toHaveAttribute("aria-pressed", "true");
    const tracks = () => page.evaluate(async () => (await import("/js/state.js")).audioEngine.getAnalysers("bass").length);
    expect(await tracks()).toBe(1);
    // The RMS of the sound handed to the engine.
    await page.evaluate(async () => {
      const eng = (await import("/js/state.js")).audioEngine;
      const add = eng.addAltSource;
      window.__altRms = null;
      eng.addAltSource = (lane, buffer) => {
        const d = buffer.getChannelData(0);
        let sum = 0;
        for (const v of d) sum += v * v;
        window.__altRms = Math.sqrt(sum / d.length);
        return add(lane, buffer);
      };
    });
    await source.locator('[data-source="midi"]').click();
    await expect(source.locator('[data-source="midi"]')).toHaveAttribute("aria-pressed", "true");
    // The MIDI sound is added to the lane, in the engine, beside the stem.
    await expect.poll(tracks).toBe(2);
    // At the stem's loudness, on either engine: the chunked one used to
    // match it to nothing, about 16 dB over the stem.
    const altRms = await page.evaluate(() => window.__altRms);
    expect(Math.abs(20 * Math.log10(altRms / STEM_RMS)), `MIDI sound RMS ${altRms}`).toBeLessThan(0.5);

    // Playing, quietly, looped inside the second bass note (2 s to 3 s): the
    // lane taps are before the master, so the master can be near silent.
    await page.evaluate(async () => {
      const eng = (await import("/js/state.js")).audioEngine;
      eng.setMasterGain(0.02);
      eng.setLoop(true, 2.05, 2.9);
      eng.seek(2.05);
      await eng.play();
    });
    const QUIET = 1e-4;
    const SOUNDING = 1e-3;
    // MIDI: the MIDI sounds, the stem does not.
    await expect.poll(async () => (await laneLevels(page))[1], { timeout: 5000 }).toBeGreaterThan(SOUNDING);
    await expect.poll(async () => (await laneLevels(page))[0], { timeout: 5000 }).toBeLessThan(QUIET);
    // Both: both sound.
    await source.locator('[data-source="both"]').click();
    await expect(source.locator('[data-source="both"]')).toHaveAttribute("aria-pressed", "true");
    await expect.poll(async () => Math.min(...(await laneLevels(page))), { timeout: 5000 }).toBeGreaterThan(SOUNDING);
    // Stem: the stem sounds, the MIDI does not.
    await source.locator('[data-source="stem"]').click();
    await expect(source.locator('[data-source="stem"]')).toHaveAttribute("aria-pressed", "true");
    await expect.poll(async () => (await laneLevels(page))[1], { timeout: 5000 }).toBeLessThan(QUIET);
    await expect.poll(async () => (await laneLevels(page))[0], { timeout: 5000 }).toBeGreaterThan(SOUNDING);
    await page.evaluate(async () => {
      const eng = (await import("/js/state.js")).audioEngine;
      eng.pause();
      eng.setLoop(false, 0, 0);
    });
    // The visuals never read the MIDI sound as a stem.
    expect((await buffers()).some((k) => k.includes("::alt"))).toBe(false);
  });
}

test("without a MIDI file the row has no source switch", async ({ page }) => {
  await stubServer(page);
  await openStudio(page);
  await openMidiRow(page);
  await expect(waveRow(page, "bass").locator(".midi-source")).toBeHidden();
});

/** Every download link click, recorded and not followed. */
async function recordDownloads(page) {
  await page.evaluate(() => {
    window.__dl = [];
    HTMLAnchorElement.prototype.click = function click() {
      window.__dl.push({ href: this.getAttribute("href"), download: this.download });
    };
  });
  return () => page.evaluate(() => window.__dl);
}

test("the lane's download button offers Audio, MIDI, or Audio and MIDI", async ({ page }) => {
  await stubServer(page, { midi: { bass: { ...DONE } } });
  await openStudio(page);
  const dl = header(page, "bass").locator("a.lane-dl");
  await expect(dl).toHaveAttribute("aria-haspopup", "menu");
  await expect(header(page, "vocals").locator("a.lane-dl")).not.toHaveAttribute("aria-haspopup", /.+/);
  const downloads = await recordDownloads(page);
  await dl.click();
  const menu = page.locator(".lane-dl-menu");
  await expect(menu).toBeVisible();
  await expect(menu.locator(".lane-dl-opt")).toHaveText(["Audio", "MIDI", "Audio and MIDI"]);
  await expect(menu.locator('.lane-dl-opt[data-choice="audio"]')).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.locator('.lane-dl-opt[data-choice="midi"]')).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(dl).toBeFocused();
  for (const choice of ["audio", "midi", "both"]) {
    await dl.click();
    await menu.locator(`.lane-dl-opt[data-choice="${choice}"]`).click();
  }
  const got = await downloads();
  expect(got.map((d) => d.href)).toEqual([
    await dl.getAttribute("href"),
    `/api/jobs/${JOB_ID}/stems/bass.mid?v=2026-11-25T10%3A00%3A00Z`,
    `/api/jobs/${JOB_ID}/stems/all.zip?format=wav&stems=bass&midi=1`,
  ]);
  expect(got[1].download).toBe("E2E_Fixture_Track_bass.mid");
  expect(got[2].download).toBe("E2E_Fixture_Track_bass_audio_midi.zip");
});

test("without a MIDI file the download button is the plain download", async ({ page }) => {
  await stubServer(page);
  await openStudio(page);
  const dl = header(page, "bass").locator("a.lane-dl");
  await expect(dl).not.toHaveAttribute("aria-haspopup", /.+/);
  // The button's own <a download>, followed by the browser: a download of
  // the stem the link names, and no menu. recordDownloads sees only a link
  // the page clicks from script, so it cannot see this one.
  const download = page.waitForEvent("download");
  await dl.click();
  const got = await download;
  await expect(page.locator(".lane-dl-menu")).toHaveCount(0);
  expect(new URL(got.url()).pathname).toBe(new URL(await dl.getAttribute("href"), page.url()).pathname);
});

test("the Guide explains the icon, the source switch, the roll and the download choice", async ({ page }) => {
  await stubServer(page, { midi: { bass: { ...DONE } } });
  await openStudio(page);
  await openMidiRow(page);
  await expect(page.locator(".midi-roll")).toHaveCount(1);
  await page.locator("#helpModeBtn").click();
  await expect(page.locator("body")).toHaveClass(/help-mode/);
  const tip = page.locator("#helpTip");
  for (const [loc, words] of [
    [chip(page, "bass"), "the notes icon under the microchip"],
    [waveRow(page, "bass").locator('.midi-source-btn[data-source="midi"]'), "What the lane plays"],
    [page.locator('.midi-roll[data-midi-lane="bass"]'), "on the same timeline"],
    [header(page, "bass").locator("a.lane-dl"), "asks what to save"],
  ]) {
    await loc.hover({ force: true });
    await expect(tip).toBeVisible();
    await expect(tip).toContainText(words);
  }
});

test("the Drums lane's roll names its rows", async ({ page }) => {
  await stubServer(page, { midi: { drums: { ...DONE, engine: "ymt3", notes: 4 } } });
  await openStudio(page);
  await chip(page, "drums").click();
  await expect(mixRow(page, "drums")).toBeVisible();
  const wave = page.locator('.stem-waveform-layer > .stem-waveform-row[data-stem="drums"]');
  await expect(wave.locator("svg.midi-roll")).toHaveCount(1);
  await expect(wave.locator("svg.midi-roll")).toHaveAttribute("aria-label", "Drum hits of Drums");
  // A row per kind of drum the file has, top to bottom: hi-hat, snare, kick.
  await expect(wave.locator(".midi-roll-label")).toHaveText(["Hi-hat", "Snare", "Kick"]);
  // A YourMT3+ file has no Detail: the hint says the tempo only.
  await expect(waveRow(page, "drums").locator(".midi-hint")).toHaveText("Timed to the song's tempo.");
});

test("before YourMT3+'s first run the row says its download and its speed here", async ({ page }) => {
  const firstRun = { ...STATUS, engines: [STATUS.engines[0], { ...YM, model: "not_downloaded", device: "cpu" }] };
  await stubServer(page, { status: firstRun });
  await openStudio(page);
  await openMidiRow(page, "drums");
  const status = waveRow(page, "drums").locator(".midi-status");
  await expect(status).toContainText("Turns Drums into MIDI notes that a music program can open.");
  await expect(status).toContainText("The first time, YourMT3+ downloads its model (562 MB) and then keeps it on this computer.");
  await expect(status).toContainText("On this computer it runs on the processor, which is slow");
});
