// Opus in the export menu (#1178): offered in Practice and in Advanced mode,
// and following what the backend's ffmpeg can encode, like OGG (#824).
//
// libopus is optional: /api/health reports export_formats, and without
// libopus the Opus button stays visible but disabled, with its reason in the
// menu. The real answer depends on this machine's ffmpeg, so every test here
// fixes it.

import { test, expect } from "@playwright/test";
import { openStudio, exportUi, stubExportFormats, chooseMode } from "./helpers.mjs";

const NO_OPUS = { wav: true, mp3: true, flac: true, ogg: true, opus: false };
const WITH_OPUS = { wav: true, mp3: true, flac: true, ogg: true, opus: true };
const REASON = "Opus export is unavailable: it needs an FFmpeg with Opus support.";

test("without libopus Opus is disabled, says why, and cannot be chosen", async ({ page }) => {
  await stubExportFormats(page, NO_OPUS);
  await openStudio(page);
  const ui = exportUi(page);
  await ui.open();

  const opus = ui.fmt("opus");
  await expect(opus).toBeVisible();
  await expect(opus).toBeDisabled();
  await expect(opus).toHaveAttribute("title", REASON);
  await expect(ui.panel.locator(".export-opus-unavailable")).toBeVisible();
  await expect(ui.panel.locator(".export-opus-unavailable")).toHaveText(REASON);
  // OGG is unaffected by libopus.
  await expect(ui.fmt("ogg")).toBeEnabled();

  await opus.click({ force: true });
  await expect(opus).toHaveAttribute("aria-checked", "false");
  await expect(ui.fmt("wav")).toHaveAttribute("aria-checked", "true");
});

test("with libopus Opus is offered in Practice and in Advanced mode", async ({ page }) => {
  await stubExportFormats(page, WITH_OPUS);
  await openStudio(page);
  let ui = exportUi(page);
  await ui.open();
  await expect(ui.fmt("opus")).toBeEnabled();
  await expect(ui.panel.locator(".export-opus-unavailable")).toBeHidden();
  await ui.fmt("opus").click();
  await expect(ui.fmt("opus")).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");

  await chooseMode(page, "daw");
  ui = exportUi(page);
  await ui.open();
  await expect(ui.fmt("opus")).toBeVisible();
  await expect(ui.fmt("opus")).toBeEnabled();
});

test("an unknown capability leaves Opus offered", async ({ page }) => {
  await stubExportFormats(page, null);
  await openStudio(page);
  const ui = exportUi(page);
  await ui.open();
  await expect(ui.fmt("opus")).toBeEnabled();
  await expect(ui.panel.locator(".export-opus-unavailable")).toBeHidden();
});

test("the Opus mix, region and stems export from the server", async ({ page, request }) => {
  await openStudio(page);
  const health = await (await request.get("/api/health")).json();
  test.skip(health.export_formats?.opus !== true, "this ffmpeg has no libopus");
  const job = await page.evaluate(async () => (await import("/js/state.js")).currentJobId);
  const mix = await request.get(`/api/jobs/${job}/mixdown.opus?stems=vocals,drums&gains=1,1`);
  expect(mix.status()).toBe(200);
  expect(mix.headers()["content-type"]).toContain("audio/ogg");
  expect((await mix.body()).subarray(0, 4).toString()).toBe("OggS");
  const region = await request.get(`/api/jobs/${job}/mixdown.opus?stems=vocals&gains=1&start=1&end=2`);
  expect(region.status()).toBe(200);
  const zip = await request.get(`/api/jobs/${job}/stems/all.zip?format=opus`);
  expect(zip.status()).toBe(200);
  expect(zip.headers()["content-type"]).toBe("application/zip");
});
