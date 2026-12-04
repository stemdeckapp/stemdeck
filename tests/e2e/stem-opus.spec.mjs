// A song stored as Opus (#1178), a storage choice in Settings (MP3 is the
// default; the seeded song does not depend on the setting): it plays, lines up with
// its WAV to the sample in Chromium, downloads as .opus, and on a browser
// whose decoder fails the probe (static/js/stemDecode.js) it plays from the
// server's WAV renditions instead.
//
// The Opus song is seed.py's e2e0f00dc0de: the fixture track's stems stored
// the way the storage stage stores them, its WAVs gone. Its vocals are the
// same samples as the fixture track's vocals.wav.

import { test, expect } from "@playwright/test";
import {
  JOB_ID,
  SIBLING_JOB_ID,
  TRACK_TITLE,
  SIBLING_TITLE,
  fixtureTrack,
  seedCatalogState,
  stubExportEndpoints,
  stubUpdateCheck,
} from "./helpers.mjs";

const OPUS_JOB_ID = "e2e0f00dc0de";
const OPUS_TITLE = "E2E Opus Track";

async function openOpusSong(page) {
  await seedCatalogState(page, {
    folders: [
      { id: "f-unsorted", name: "Unsorted", items: [JOB_ID, SIBLING_JOB_ID, OPUS_JOB_ID], color: null },
      { id: "trash", name: "Trash", items: [], color: null },
    ],
    tracks: {
      [JOB_ID]: fixtureTrack(JOB_ID, TRACK_TITLE),
      [SIBLING_JOB_ID]: fixtureTrack(SIBLING_JOB_ID, SIBLING_TITLE),
      [OPUS_JOB_ID]: { ...fixtureTrack(OPUS_JOB_ID, OPUS_TITLE), sourceUrl: "local:e2e-opus-fixture" },
    },
  });
  await stubExportEndpoints(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.locator(`.cat-item[data-id="${OPUS_JOB_ID}"]`).first().click();
  await page.waitForFunction(
    () => !/\/\s*00:00\s*$/.test(document.querySelector("#t-time")?.textContent || "00:00 / 00:00"),
    null,
    { timeout: 20000 },
  );
}

const now = (page) => page.evaluate(async () => (await import("/js/transport.js")).transport().getCurrentTime());

async function playsFor(page, seconds = 0.6) {
  const before = await now(page);
  await page.locator("#t-play").click();
  await page.waitForTimeout(seconds * 1000);
  const after = await now(page);
  await page.locator("#t-play").click();
  return after - before;
}

test("Chromium decodes an Opus stem to the WAV's samples: same length, lag 0", async ({ page }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const result = await page.evaluate(async ([wavUrl, opusUrl]) => {
    const decode = async (url) => {
      const bytes = await (await fetch(url)).arrayBuffer();
      return new OfflineAudioContext(2, 1, 44100).decodeAudioData(bytes);
    };
    const [wav, opus] = await Promise.all([decode(wavUrl), decode(opusUrl)]);
    const a = wav.getChannelData(0);
    const b = opus.getChannelData(0);
    const from = 4096;
    const to = Math.min(a.length, b.length, 2 * 44100) - 4096;
    const msd = (lag) => {
      let s = 0;
      for (let i = from; i < to; i++) {
        const d = a[i] - b[i + lag];
        s += d * d;
      }
      return s / (to - from);
    };
    // The vocals are a 220 Hz sine (seed.py), so the difference is as small
    // one period away (44100 / 220 = 200.45 samples) as at the true lag, and
    // the codec's noise decided which of 0, 200, -200 and so on came out
    // lowest. Within half a period the lowest is the true lag: a whole
    // pre-skip (312) or a decoder delay (22) left in would still show, as
    // 312 - 2 periods = -89 and as 22.
    const half = Math.floor(44100 / 220 / 2);
    let best = 0;
    let bestV = Infinity;
    for (let lag = -half; lag <= half; lag++) {
      const v = msd(lag);
      if (v < bestV) { bestV = v; best = lag; }
    }
    return { wavLength: wav.length, opusLength: opus.length, lag: best, atZero: msd(0), at312: msd(312), at22: msd(22) };
  }, [`/api/jobs/${JOB_ID}/stems/vocals.wav`, `/api/jobs/${OPUS_JOB_ID}/stems/vocals.opus`]);
  console.log("[stem-opus] chromium decode:", JSON.stringify(result));
  expect(Math.abs(result.opusLength - result.wavLength)).toBeLessThanOrEqual(1);
  expect(result.lag).toBe(0);
  expect(result.atZero).toBeLessThan(result.at312 / 100);
});

test("the probe passes in Chromium and an Opus song plays its stored stems", async ({ page }) => {
  const asked = [];
  page.on("request", (r) => { if (r.url().includes(`/jobs/${OPUS_JOB_ID}/stems/`)) asked.push(r.url()); });
  await openOpusSong(page);
  expect(await page.evaluate(async () => (await import("/js/stemDecode.js")).opusDecodable())).toBe(true);
  const engine = await page.evaluate(async () => {
    const { audioEngine } = await import("/js/state.js");
    return { up: Boolean(audioEngine), fullDecode: audioEngine?.supportsCountIn === true };
  });
  expect(engine).toEqual({ up: true, fullDecode: true });
  expect(asked.some((u) => /vocals\.opus$/.test(u))).toBe(true);
  expect(asked.some((u) => u.includes("as=wav"))).toBe(false);
  expect(await playsFor(page)).toBeGreaterThan(0.2);
  await expect(page.locator('[data-kind="playback"]:visible')).toHaveCount(0);
});

test("a browser whose decoder fails the probe plays the WAV renditions", async ({ page }) => {
  // The probe decodes in an OfflineAudioContext; the engine in an
  // AudioContext. Failing only the first is a browser without Opus.
  await page.addInitScript(() => {
    OfflineAudioContext.prototype.decodeAudioData = function () {
      return Promise.reject(new DOMException("Unable to decode audio data", "EncodingError"));
    };
  });
  const asked = [];
  page.on("request", (r) => { if (r.url().includes(`/jobs/${OPUS_JOB_ID}/stems/`)) asked.push(r.url()); });
  await openOpusSong(page);
  expect(asked.filter((u) => u.includes(".opus?as=wav")).length).toBeGreaterThanOrEqual(4);
  expect(await playsFor(page)).toBeGreaterThan(0.2);
  await expect(page.locator('[data-kind="playback"]:visible')).toHaveCount(0);
});

test("an Opus song's lane download is named .opus and serves audio/ogg", async ({ page, request }) => {
  await openOpusSong(page);
  const dl = page.locator('.lane-header[data-stem="vocals"] .lane-dl');
  await expect(dl).toHaveAttribute("download", /_vocals\.opus$/);
  const res = await request.get(await dl.getAttribute("href"));
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toBe("audio/ogg");
  const ranged = await request.get(await dl.getAttribute("href"), { headers: { Range: "bytes=0-3" } });
  expect(ranged.status()).toBe(206);
  expect((await ranged.body()).toString()).toBe("OggS");
});

test("an Opus song exports a mix, a region and zips", async ({ request }) => {
  const mix = await request.get(`/api/jobs/${OPUS_JOB_ID}/mixdown.wav?stems=vocals,drums&gains=1,1`);
  expect(mix.status()).toBe(200);
  const region = await request.get(`/api/jobs/${OPUS_JOB_ID}/stems/vocals.wav?start=1&end=2`);
  expect(region.status()).toBe(200);
  const zip = await request.get(`/api/jobs/${OPUS_JOB_ID}/stems/all.zip?format=wav`);
  expect(zip.status()).toBe(200);
  const wav = await request.get(`/api/jobs/${OPUS_JOB_ID}/stems/vocals.opus?as=wav`);
  expect(wav.status()).toBe(200);
  expect(wav.headers()["content-type"]).toBe("audio/wav");
});
