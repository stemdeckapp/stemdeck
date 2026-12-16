// Performance's Recorded tracks (static/js/streamer/backingTracksModel.js,
// streamer.js paintBackingTracks), against the real backend:
//
// 1. A song with a track recorded in Advanced ("Track 2") shows a Recorded
//    tracks button on the Backing lane's label; a song without one does not.
// 2. The button opens a list of the recorded tracks only (no stem, not
//    Performance's own track), each a mute toggle (aria-pressed).
// 3. A row's press mutes the track's lane in Performance's own mix
//    (mixerState[track].muted): the export's render request leaves it out,
//    and a second press brings it back.
// 4. The mute survives a reload; Advanced keeps its own mix (the track
//    plays there), and Performance's mute is there again on the way back.
// 5. Keyboard: Enter opens the list on its first row, Space toggles and the
//    focus stays on the row, Escape closes it and gives the button the focus.
//    A press outside closes it.
// 6. The Guide explains the button and a row.
//
// What this cannot check: that a muted track is silent to the ear, while
// playing or while a take records (holdLaneSilent and applyMix set the
// engine's gains, which a human hears; the 6 s fixture does not measure it).
// The lock while a take records is the model's (tests/js/streamer-backing-
// tracks.test.mjs): a take here would need the camera recording path.
import { test, expect } from "@playwright/test";
import { openStudio, chooseMode, JOB_ID } from "./helpers.mjs";
import { removeTracks, waitForEngine } from "./recording-helpers.mjs";
import { TRANSLATIONS } from "../../static/js/i18n.js";

test.use({
  launchOptions: {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--mute-audio"],
  },
  permissions: ["microphone", "camera"],
});

const RATE = 48000;
const en = TRANSLATIONS.en;
const sm = (page, sel) => page.locator(`#streamer ${sel}`);
const tracksBtn = (page) => sm(page, ".sm-tl-tracks");
const list = (page) => page.locator("#streamerBackingTracks");
const rows = (page) => list(page).locator(".sm-bt-row");

function tone(seconds, amp) {
  const n = Math.round(RATE * seconds);
  const buf = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) buf.writeFloatLE(amp * Math.sin((2 * Math.PI * 330 * i) / RATE), i * 4);
  return buf;
}

/** An audio track named `name` with one finished take, as Advanced records one. */
async function makeRecordedTrack(request, name) {
  const tr = await request.post(`/api/jobs/${JOB_ID}/tracks`, { data: { kind: "audio", name } });
  expect(tr.status()).toBe(201);
  const trackId = (await tr.json()).id;
  const r = await request.post(`/api/jobs/${JOB_ID}/takes`, { data: { track_id: trackId } });
  expect(r.status()).toBe(201);
  const takeId = (await r.json()).take_id;
  const part = await request.put(`/api/jobs/${JOB_ID}/takes/${takeId}/parts/audio?seq=0`, {
    data: tone(3, 0.4),
    headers: { "content-type": "application/octet-stream" },
  });
  expect(part.status()).toBe(200);
  const fin = await request.post(`/api/jobs/${JOB_ID}/takes/${takeId}/finish`, {
    data: {
      v: 1,
      timeline: { first_sample_song_sec: 0.5, tempo: 1.0 },
      latency: { round_trip_ms: 0, source: "estimated", user_nudge_ms: 0 },
      capture: { rate: RATE, channels: 1, device_label: "E2E tone" },
    },
  });
  expect(fin.status(), await fin.text()).toBe(200);
  return trackId;
}

async function openPerformance(page) {
  await chooseMode(page, "streamer");
  await expect(page.locator("#streamer")).toBeVisible();
  await waitForEngine(page);
}

/** The track's mute in the mix in force (null when it is no lane). */
const mutedNow = (page, id) => page.evaluate(async (name) => {
  const st = await import("/js/state.js");
  return st.trackIndex[name] === undefined ? null : Boolean(st.mixerState[name]?.muted);
}, id);

/** The lanes the MP4 export would mix under the take now. */
const exportStems = (page) => page.evaluate(async () => {
  const ex = await import("/js/streamer/streamerExport.js");
  return ex.renderRequest({ trackId: null, settings: { recordMixedAudio: true, resolution: "1080", fps: 30 }, aspect: "16:9", range: null }).stems;
});

async function reopen(page) {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator(`.cat-item[data-id="${JOB_ID}"]`).first().click();
  await page.waitForFunction(
    () => !/\/\s*00:00\s*$/.test(document.querySelector("#t-time")?.textContent || "00:00 / 00:00"),
    null,
    { timeout: 20000 },
  );
  if (!(await page.locator("#streamer").isVisible())) await chooseMode(page, "streamer");
  await expect(page.locator("#streamer")).toBeVisible();
  await waitForEngine(page);
}

test.afterEach(async ({ request }) => removeTracks(request));

test("no recorded track: no Recorded tracks button", async ({ page }) => {
  await page.setViewportSize({ width: 1240, height: 1010 });
  await openStudio(page);
  await waitForEngine(page);
  await openPerformance(page);
  await expect(sm(page, ".sm-tl-vol-backing")).toBeVisible({ timeout: 20000 });
  await expect(tracksBtn(page)).toBeHidden();
  await expect(list(page)).toBeHidden();
});

test("a recorded track is listed, muted in Performance only, left out of the export, and kept after a reload", async ({ page, request }) => {
  await page.setViewportSize({ width: 1240, height: 1010 });
  const trackId = await makeRecordedTrack(request, "Track 2");
  await openStudio(page);
  await waitForEngine(page);
  await openPerformance(page);

  // 1. The button, on the Backing lane's label.
  await expect(tracksBtn(page)).toBeVisible({ timeout: 20000 });
  await expect(sm(page, ".sm-tl-label-stem .sm-tl-tracks")).toHaveCount(1);
  await expect(tracksBtn(page)).toHaveAttribute("aria-label", en["streamer.lane.tracks"]);
  await expect(tracksBtn(page)).toHaveAttribute("aria-expanded", "false");
  await expect(tracksBtn(page)).not.toHaveClass(/\bmuted\b/);

  // 2. The list: Track 2 only, playing.
  await tracksBtn(page).click();
  await expect(list(page)).toBeVisible();
  await expect(tracksBtn(page)).toHaveAttribute("aria-expanded", "true");
  await expect(rows(page)).toHaveCount(1);
  const row = rows(page).first();
  await expect(row).toHaveAttribute("data-track", trackId);
  await expect(row.locator(".sm-bt-name")).toHaveText("Track 2");
  await expect(row).toHaveAttribute("aria-label", en["streamer.lane.trackMute"].replace("{track}", "Track 2"));
  await expect(row).toHaveAttribute("aria-pressed", "false");
  await expect(row).toBeEnabled();
  expect(await mutedNow(page, trackId)).toBe(false);
  expect(await exportStems(page)).toContain(trackId);
  // The list sits inside the view.
  const inside = await page.evaluate(() => {
    const p = document.querySelector("#streamerBackingTracks").getBoundingClientRect();
    const v = document.querySelector("#streamer").getBoundingClientRect();
    return p.left >= v.left - 0.5 && p.right <= v.right + 0.5 && p.top >= v.top - 0.5 && p.bottom <= v.bottom + 0.5;
  });
  expect(inside).toBe(true);

  // 3. Mute: Performance's mix, the export, the button's mark.
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(row.locator(".sm-bt-state")).toHaveText(en["streamer.lane.trackMuted"]);
  await expect(tracksBtn(page)).toHaveClass(/\bmuted\b/);
  expect(await mutedNow(page, trackId)).toBe(true);
  expect(await exportStems(page)).not.toContain(trackId);
  // A second press brings it back, a third mutes it again.
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "false");
  expect(await exportStems(page)).toContain(trackId);
  await row.click();
  await expect(row).toHaveAttribute("aria-pressed", "true");

  // 4. A reload keeps it.
  await page.waitForTimeout(800);
  await reopen(page);
  await expect(tracksBtn(page)).toBeVisible({ timeout: 20000 });
  await expect(tracksBtn(page)).toHaveClass(/\bmuted\b/);
  await expect.poll(() => mutedNow(page, trackId)).toBe(true);
  await tracksBtn(page).click();
  await expect(rows(page).first()).toHaveAttribute("aria-pressed", "true");

  // Advanced keeps its own mix: the track plays there.
  await chooseMode(page, "daw");
  await expect(page.locator("#streamer")).toBeHidden();
  await waitForEngine(page);
  await expect.poll(() => mutedNow(page, trackId)).toBe(false);
  // And back in Performance, its mute is there again.
  await openPerformance(page);
  await expect.poll(() => mutedNow(page, trackId)).toBe(true);
  await expect(tracksBtn(page)).toHaveClass(/\bmuted\b/, { timeout: 20000 });
});

test("the list from the keyboard, a press outside, and the Guide", async ({ page, request }) => {
  await page.setViewportSize({ width: 1240, height: 1010 });
  const trackId = await makeRecordedTrack(request, "Track 2");
  await openStudio(page);
  await waitForEngine(page);
  await openPerformance(page);
  await expect(tracksBtn(page)).toBeVisible({ timeout: 20000 });

  // 5. Enter opens it on its first row; Space toggles and keeps the focus there.
  await tracksBtn(page).focus();
  await page.keyboard.press("Enter");
  await expect(list(page)).toBeVisible();
  const row = rows(page).first();
  await expect(row).toBeFocused();
  await page.keyboard.press("Space");
  await expect(row).toHaveAttribute("aria-pressed", "true");
  await expect(row).toBeFocused();
  expect(await mutedNow(page, trackId)).toBe(true);
  await page.keyboard.press("Space");
  await expect(row).toHaveAttribute("aria-pressed", "false");
  // Escape closes it; the button has the focus.
  await page.keyboard.press("Escape");
  await expect(list(page)).toBeHidden();
  await expect(tracksBtn(page)).toBeFocused();
  await expect(tracksBtn(page)).toHaveAttribute("aria-expanded", "false");
  // A press outside closes it.
  await tracksBtn(page).click();
  await expect(list(page)).toBeVisible();
  await sm(page, ".sm-strip-title").click();
  await expect(list(page)).toBeHidden();

  // 6. The Guide: the button explains itself and still opens the list, whose
  // rows explain themselves.
  await page.evaluate(async () => (await import("/js/helpMode.js")).setHelpMode(true));
  const tip = page.locator("#helpTip");
  await tracksBtn(page).hover();
  await expect(tip).toContainText(en["help.smBackingTracks"]);
  await tracksBtn(page).click();
  await expect(list(page)).toBeVisible();
  await rows(page).first().hover();
  await expect(tip).toContainText(en["help.smBackingTrackMute"]);
  // A press on the row in the Guide explains it and changes nothing.
  await rows(page).first().click();
  expect(await mutedNow(page, trackId)).toBe(false);
  await page.evaluate(async () => (await import("/js/helpMode.js")).setHelpMode(false));
  for (const key of ["streamer.lane.tracks", "streamer.lane.trackMute", "streamer.lane.trackMuted", "help.smBackingTracks", "help.smBackingTrackMute"]) {
    for (const lang of ["en", "pl", "ja", "ko", "zh-Hans", "de", "fr", "es", "pt", "id"]) expect(TRANSLATIONS[lang][key], `${lang} ${key}`).toBeTruthy();
  }
});
