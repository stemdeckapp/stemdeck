// The DeFormer parts in the Extract row (stemRow.js, stemParts.js).
//
// GET /api/config lists the thirteen leaves when one DeFormer model runs all
// five stems (app/api/config.py PART_STEMS): guitar and other as their parts.
// The e2e backend has no DeFormer weights, so the answer is stubbed here.
//
// While NATIVE_STEMS_SAVED (stemRow.js) is false the parts are not saved, so
// the row folds them back to their parents: the classic row. Once it is true
// the groups list the parts, and an import names the parts picked in `stems`
// as themselves (the server lanes their parents and keeps them as
// selected_parts). The tests for the saved row skip themselves while the
// flag is off.
import { test, expect } from "@playwright/test";
import { allowOnlineSources, seedLibrary, stubExportEndpoints, stubUpdateCheck } from "./helpers.mjs";

const SEL_KEY = "stemdeck:selected-stems";
const LEAVES = [
  "vocals", "bass", "guitar_acoustic", "guitar_electric", "strings", "sitar", "drums",
  "pitched_percussion", "piano", "keys", "wind", "sfx", "rest",
];
const SIX = ["vocals", "drums", "bass", "guitar", "piano", "other"];

async function open(page, selection) {
  await seedLibrary(page);
  await stubExportEndpoints(page);
  await stubUpdateCheck(page);
  await allowOnlineSources(page);
  await page.route("**/api/config", (route) =>
    route.fulfill({
      json: {
        stem_names: SIX,
        extra_stem_names: ["lead_vocals", "backing_vocals"],
        active_stems: LEAVES,
        stem_set: "deformer",
      },
    }));
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, JSON.stringify(value)),
    [SEL_KEY, selection],
  );
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.locator('#stemChips .stem-group-chip[data-group="vocals"]')).toBeVisible();
}

const nativeSaved = (page) => page.evaluate(async () => (await import("/js/stemRow.js")).NATIVE_STEMS_SAVED);
const groups = (page) => page.evaluate(() =>
  [...document.querySelectorAll("#stemChips > *, #stemOverflow > *")]
    .map((b) => b.dataset.group || b.dataset.stem || b.id)
    .filter((id) => id && id !== "stemMoreBtn"));

/** The body of the next POST /api/jobs, answered with a refusal so nothing is queued. */
async function captureImport(page) {
  let body = null;
  await page.route("**/api/jobs", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    body = route.request().postDataJSON();
    await route.fulfill({ status: 503, json: { detail: "stubbed" } });
  });
  return () => body;
}

test.describe("DeFormer parts in the Extract row", () => {
  test("while the parts are not saved, the leaves fold back to the classic row", async ({ page }) => {
    await open(page, ["vocals", "guitar"]);
    test.skip(await nativeSaved(page), "the parts are saved: the row lists them (next test)");
    await expect.poll(() => groups(page)).toEqual(["stemAllBtn", "vocals", "strings", "drums", "piano", "other"]);
    // The selection keeps the parent: nothing to fit.
    const saved = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), SEL_KEY);
    expect(saved).toEqual(["vocals", "guitar"]);
  });

  test("with the parts saved, every group lists them and no parent", async ({ page }) => {
    await open(page, SIX);
    test.skip(!(await nativeSaved(page)), "NATIVE_STEMS_SAVED is still false");
    await expect.poll(() => groups(page)).toEqual(
      ["stemAllBtn", "vocals", "strings", "percussion", "keys", "others"],
    );
    await page.locator('.stem-group-chip[data-group="strings"]').hover();
    const list = page.locator("#stemList-strings");
    await expect(list).toBeVisible();
    await expect(list.locator(".stem-list-item")).toHaveCount(5);
    await expect(list.locator('.stem-list-item[data-stem="guitar"]')).toHaveCount(0);
    // All six were picked: guitar and other became all of their parts.
    await expect.poll(() => page.evaluate((k) => JSON.parse(localStorage.getItem(k)).sort(), SEL_KEY))
      .toEqual([...LEAVES].sort());
  });

  test("an import names the parts picked as themselves", async ({ page }) => {
    await open(page, ["vocals", "guitar_acoustic", "keys"]);
    test.skip(!(await nativeSaved(page)), "NATIVE_STEMS_SAVED is still false");
    const body = await captureImport(page);
    await page.locator("#url").fill("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    await page.locator("#submit").click();
    await expect.poll(body).not.toBeNull();
    // Parts are named as themselves; the server lanes their parents.
    expect(body().stems).toEqual(["vocals", "guitar_acoustic", "keys"]);
  });
});

// A DeFormer is saved for some stem but this computer cannot run it
// (GET /api/config "locked_stems", "locked_reason"): the parts still show,
// greyed, with the reason, and nothing can select them.
test.describe("DeFormer parts that cannot run here", () => {
  const LOCKED = LEAVES.filter((n) => !SIX.includes(n));

  async function openLocked(page, reason) {
    await seedLibrary(page);
    await stubExportEndpoints(page);
    await stubUpdateCheck(page);
    await allowOnlineSources(page);
    await page.route("**/api/config", (route) =>
      route.fulfill({
        json: {
          stem_names: SIX,
          extra_stem_names: ["lead_vocals", "backing_vocals"],
          active_stems: SIX,
          stem_set: "classic",
          locked_stems: LOCKED,
          locked_reason: reason,
        },
      }));
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.locator('#stemChips .stem-group-chip[data-group="vocals"]')).toBeVisible();
  }

  test("the Strings list shows every string part greyed, with the reason", async ({ page }) => {
    await openLocked(page, "no_fit");
    await page.locator('.stem-group-chip[data-group="strings"]').hover();
    const list = page.locator("#stemList-strings");
    await expect(list).toBeVisible();
    for (const id of ["guitar_acoustic", "guitar_electric", "strings", "sitar"]) {
      const item = list.locator(`.stem-list-item[data-stem="${id}"]`);
      await expect(item).toHaveAttribute("aria-disabled", "true");
      await expect(item).toHaveAttribute("aria-checked", "false");
    }
    // Bass and Guitar stay selectable.
    await expect(list.locator('.stem-list-item[data-stem="bass"]')).not.toHaveAttribute("aria-disabled", "true");
    await expect(list.locator(".stem-list-note")).toHaveText(
      "DeFormer cannot run on this computer as it is set.",
    );
  });

  test("a press on a greyed part selects nothing", async ({ page }) => {
    await openLocked(page, "not_set_up");
    await page.locator('.stem-group-chip[data-group="strings"]').hover();
    await page.locator('#stemList-strings .stem-list-item[data-stem="sitar"]').click({ force: true });
    const saved = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || "[]"), SEL_KEY);
    expect(saved).not.toContain("sitar");
    await expect(page.locator("#stemList-strings .stem-list-note")).toContainText("Set up DeFormer");
  });

  test("with no DeFormer chosen, no extra instrument is listed", async ({ page }) => {
    await openLocked(page, null);
    await page.route("**/api/config", (route) =>
      route.fulfill({
        json: { stem_names: SIX, extra_stem_names: [], active_stems: SIX, stem_set: "classic", locked_stems: [], locked_reason: null },
      }));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('.stem-group-chip[data-group="strings"]').hover();
    await expect(page.locator("#stemList-strings .stem-list-item")).toHaveCount(2);
    await expect(page.locator("#stemList-strings .stem-list-note")).toHaveCount(0);
  });
});
