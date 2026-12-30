// Quantize to grid (#1423): the Quantize button in the grid editor, the plan
// dialog, a refusal said in words, and the copy appearing under its song.
//
// The server's plan and request answers are stubbed: the render itself is
// covered by tests/test_quantize_render.py and tests/test_quantize_api.py, and
// the 6 second fixture is too short to be a meaningful render. What this spec
// checks is the page: what it asks for, what it shows, what it sends.

import { test, expect } from "@playwright/test";
import { JOB_ID, openStudio, waitForClickTrack } from "./helpers.mjs";

const PLAN_URL = `**/api/jobs/${JOB_ID}/quantize/plan**`;
const START_URL = `**/api/jobs/${JOB_ID}/quantize`;
const COPY_ID = "abcabcabcabc";

const PLAN = {
  ok: true,
  target_bpm: 120,
  default_bpm: 120,
  beats: 12,
  sections: 3,
  min_ratio: 0.9604,
  max_ratio: 1.0482,
  max_move_ms: 42.4,
  max_residual_ms: 1.484,
  tolerance_ms: 1.5,
  duration: 6,
  new_duration: 6,
  stems: ["vocals", "drums", "bass"],
  stem_format: "wav",
  lossy: false,
  bytes_needed: 5 * 1024 * 1024,
  bytes_free: 80 * 1024 ** 3,
  disk_ok: true,
  seconds_estimate: 4.2,
  tail_ignored: null,
};

const ui = (page) => ({
  toolbar: page.locator("#beatgrid-toolbar"),
  grid: page.locator("#t-metro-edit"),
  button: page.locator("#bg-quantize"),
  dialog: page.locator("#quantizeDialog"),
  tempo: page.locator("#quantizeTempo"),
  message: page.locator("#quantizeMessage"),
  plan: page.locator("#quantizePlan"),
  tail: page.locator("#quantizeTail"),
  start: page.locator("#quantizeStart"),
  cancel: page.locator("#quantizeCancel"),
});

async function openGrid(page) {
  await openStudio(page, { tauri: true });
  await waitForClickTrack(page);
  await ui(page).grid.click();
  await expect(ui(page).toolbar).not.toHaveClass(/hidden/);
}

const json = (status, body) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

test("a song with a grid offers Quantize, and the dialog shows the plan", async ({ page }) => {
  await page.route(PLAN_URL, (route) => route.fulfill(json(200, PLAN)));
  await openGrid(page);
  const q = ui(page);
  await expect(q.button).toBeVisible();
  await q.button.click();
  await expect(q.dialog).not.toHaveClass(/hidden/);
  await expect(q.tempo).toHaveValue("120");
  await expect(q.plan.locator("li")).toHaveCount(5);
  await expect(q.plan).toContainText("96.0%");
  await expect(q.plan).toContainText("104.8%");
  await expect(q.tail).toBeEmpty();
  await expect(q.start).toBeEnabled();
  await q.cancel.click();
  await expect(q.dialog).toHaveClass(/hidden/);
});

test("beats left alone at the end of the song are said in plain words", async ({ page }) => {
  const tail = { from_beat: 413, from_seconds: 252.347, beats: 5, bar: 104 };
  await page.route(PLAN_URL, (route) => route.fulfill(json(200, { ...PLAN, tail_ignored: tail })));
  await openGrid(page);
  await ui(page).button.click();
  await expect(ui(page).tail).toContainText("The last 5 beats were not aligned");
});

test("a refused plan says why and cannot be started", async ({ page }) => {
  await page.route(PLAN_URL, (route) => route.fulfill(json(422, {
    detail: { code: "ratio", message: "At 98 BPM, bar 103 ...", details: { regions: [{ bar: 103 }], min_ratio: 0.9, max_ratio: 1.1 } },
  })));
  await openGrid(page);
  await ui(page).button.click();
  await expect(ui(page).message).toContainText("bar 103");
  await expect(ui(page).message).toHaveClass(/error/);
  await expect(ui(page).start).toBeDisabled();
});

test("a typed tempo asks the server for that tempo", async ({ page }) => {
  const asked = [];
  await page.route(PLAN_URL, (route) => {
    asked.push(new URL(route.request().url()).searchParams.get("bpm"));
    return route.fulfill(json(200, PLAN));
  });
  await openGrid(page);
  await ui(page).button.click();
  await expect(ui(page).start).toBeEnabled();
  await ui(page).tempo.fill("118.5");
  await expect.poll(() => asked.at(-1)).toBe("118.5");
});

test("Make copy sends the tempo and the copy appears under its song", async ({ page }) => {
  await page.route(PLAN_URL, (route) => route.fulfill(json(200, PLAN)));
  let sent = null;
  await page.route(START_URL, async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill(json(202, {
      job_id: COPY_ID,
      status: "processing",
      title: "E2E Fixture Track (quantized 120 BPM)",
      derived_from: { job_id: JOB_ID, kind: "quantize", tempo_bpm: 120, made_at: 1 },
      plan: PLAN,
    }));
  });
  await openGrid(page);
  await ui(page).button.click();
  await expect(ui(page).start).toBeEnabled();
  await ui(page).start.click();
  await expect(ui(page).dialog).toHaveClass(/hidden/);
  expect(sent).toEqual({ bpm: 120 });
  const row = page.locator(`#catalogList .cat-version-copy[data-id="${COPY_ID}"]`);
  await expect(row).toBeVisible();
  await expect(row).toContainText("quantized 120 BPM");
});

test("a refused start keeps the dialog open with the reason", async ({ page }) => {
  await page.route(PLAN_URL, (route) => route.fulfill(json(200, PLAN)));
  await page.route(START_URL, (route) => route.fulfill(json(409, { detail: { code: "render_busy", message: "x", details: {} } })));
  await openGrid(page);
  await ui(page).button.click();
  await expect(ui(page).start).toBeEnabled();
  await ui(page).start.click();
  await expect(ui(page).message).toContainText("Another copy is being made");
  await expect(ui(page).dialog).not.toHaveClass(/hidden/);
});

test("Escape closes the dialog and leaves the grid editor open", async ({ page }) => {
  await page.route(PLAN_URL, (route) => route.fulfill(json(200, PLAN)));
  await openGrid(page);
  await ui(page).button.click();
  await expect(ui(page).dialog).not.toHaveClass(/hidden/);
  await page.keyboard.press("Escape");
  await expect(ui(page).dialog).toHaveClass(/hidden/);
  await expect(ui(page).toolbar).not.toHaveClass(/hidden/);
});
