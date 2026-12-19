// The Extract row's list chips (stemRowView.js over stemRow.js).
//
// With the classic models the row reads All, Vocals, Strings, Drums, Piano,
// Other. Vocals (Combined, Lead + Backing) and Strings (Bass, Guitar) are list
// chips: pointing at one opens its list at once, leaving closes it 250 ms
// later, a press switches the whole group, and a badge says "1/2" while a
// group is part on or "L+B" while the vocals come out as Lead + Backing.
// Drums, Piano and Other are groups with one stem left, so they are plain
// chips named after that stem, with no list at all.
import { test, expect } from "@playwright/test";
import { extractRowStems, openStemList, seedLibrary, stubExportEndpoints, stubUpdateCheck } from "./helpers.mjs";

const SEL_KEY = "stemdeck:selected-stems";

const tr = (page, key, vars) =>
  page.evaluate(async ([k, v]) => (await import("/js/i18n.js")).t(k, v), [key, vars]);

async function open(page, stems) {
  await seedLibrary(page);
  await stubExportEndpoints(page);
  await stubUpdateCheck(page);
  await page.addInitScript(
    ([key, value]) => localStorage.setItem(key, JSON.stringify(value)),
    [SEL_KEY, stems],
  );
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect.poll(async () => (await extractRowStems(page)).other).toBe(stems.includes("other"));
}

const strings = (page) => page.locator('.stem-group-chip[data-group="strings"]');
const vocals = (page) => page.locator('.stem-group-chip[data-group="vocals"]');

test.describe("extract row lists", () => {
  test("the classic row: two list chips, and plain chips with no list", async ({ page }) => {
    await open(page, ["vocals", "drums"]);
    const order = await page.evaluate(() =>
      [...document.querySelectorAll("#stemChips > *")].map((b) => b.dataset.group || b.dataset.stem || b.id));
    expect(order).toEqual(["stemAllBtn", "vocals", "strings", "drums", "piano", "other"]);

    for (const stem of ["drums", "piano", "other"]) {
      const chip = page.locator(`#stemChips .stem-choice[data-stem="${stem}"]`);
      await expect(chip).not.toHaveAttribute("aria-haspopup", /./);
      await expect(chip).not.toHaveClass(/stem-group-chip/);
      await expect(page.locator(`#stemList-${stem}`)).toHaveCount(0);
      // Pointing at a plain chip opens nothing.
      await chip.hover();
      await expect(page.locator(".stem-choice-list.open")).toHaveCount(0);
    }
    // A plain chip carries the stem's own name, in the interface language.
    await expect(page.locator('#stemChips .stem-choice[data-stem="drums"]')).toHaveText(await tr(page, "stem.drums"));
    await expect(strings(page)).toHaveText(await tr(page, "extract.group.strings"));
  });

  test("pointing opens the list at once, and leaving closes it", async ({ page }) => {
    await open(page, ["vocals", "drums", "bass", "guitar"]);
    await strings(page).hover();
    const list = page.locator("#stemList-strings");
    await expect(list).toBeVisible();
    await expect(strings(page)).toHaveAttribute("aria-expanded", "true");
    await expect(list.locator(".stem-list-item")).toHaveText([await tr(page, "stem.bass"), await tr(page, "stem.guitar")]);
    // Low end and Guitars each hold one row, so neither heading is drawn.
    await expect(list.locator(".stem-list-sub")).toHaveCount(0);
    await expect(list.locator(".stem-list-head")).toHaveText(
      await tr(page, "extract.list.count", { group: await tr(page, "extract.group.strings"), on: 2, total: 2 }),
    );

    // Crossing from the chip into the list keeps it open.
    await list.locator('.stem-list-item[data-stem="bass"]').hover();
    await page.waitForTimeout(400);
    await expect(list).toBeVisible();

    await page.locator("#stemAllBtn").hover();
    await expect(list).toBeHidden();
    await expect(strings(page)).toHaveAttribute("aria-expanded", "false");
  });

  test("a press on a list chip switches the whole group", async ({ page }) => {
    await open(page, ["vocals", "drums"]);
    await expect(strings(page)).toHaveAttribute("aria-pressed", "false");

    await strings(page).click();
    let s = await extractRowStems(page);
    expect([s.bass, s.guitar, s.drums, s.vocals]).toEqual([true, true, true, true]);
    await expect(strings(page)).toHaveAttribute("aria-pressed", "true");

    await strings(page).click();
    s = await extractRowStems(page);
    expect([s.bass, s.guitar, s.drums]).toEqual([false, false, true]);
  });

  test("from every stem on, a list chip narrows to its group", async ({ page }) => {
    // The plain chips' rule (main.js handleStemChoiceClick), for a group.
    await open(page, ["vocals", "drums", "bass", "guitar", "piano", "other"]);
    await strings(page).click();
    const s = await extractRowStems(page);
    expect(Object.keys(s).filter((k) => s[k]).sort()).toEqual(["bass", "guitar"]);
  });

  test("a tick in the list switches one stem, and the chip shows the count", async ({ page }) => {
    await open(page, ["vocals", "drums", "bass", "guitar"]);
    const list = await openStemList(page, "strings");
    await list.locator('.stem-list-item[data-stem="guitar"]').click();

    await expect(list.locator('.stem-list-item[data-stem="guitar"]')).toHaveAttribute("aria-checked", "false");
    await expect(list.locator('.stem-list-item[data-stem="bass"]')).toHaveAttribute("aria-checked", "true");
    await expect(strings(page)).toHaveAttribute("aria-pressed", "mixed");
    await expect(strings(page)).toHaveAttribute("data-badge", "1/2");
    await expect(list.locator(".stem-list-head")).toHaveText(
      await tr(page, "extract.list.count", { group: await tr(page, "extract.group.strings"), on: 1, total: 2 }),
    );
    // The badge is drawn by CSS: the chip's own text stays its name.
    await expect(strings(page)).toHaveText(await tr(page, "extract.group.strings"));

    // A press on the part-lit chip fills the group.
    await strings(page).click();
    await expect(strings(page)).toHaveAttribute("aria-pressed", "true");
    await expect(strings(page)).toHaveAttribute("data-badge", "");
  });

  test("Vocals shows L+B while it comes out as Lead + Backing", async ({ page }) => {
    await open(page, ["vocals", "drums"]);
    await expect(vocals(page)).toHaveAttribute("data-badge", "");

    const list = await openStemList(page, "vocals");
    await expect(list.locator(".stem-list-item")).toHaveCount(2);
    await list.locator('.stem-list-item[data-mode="split"]').click();
    await expect(vocals(page)).toHaveAttribute("data-badge", await tr(page, "vocalMode.splitBadge"));
    await expect(list.locator(".stem-list-head")).toHaveText(
      await tr(page, "extract.list.mode", { group: await tr(page, "stem.vocals"), mode: await tr(page, "vocalMode.split") }),
    );

    await list.locator('.stem-list-item[data-mode="all"]').click();
    await expect(vocals(page)).toHaveAttribute("data-badge", "");

    // Off: no badge, whatever the mode.
    await list.locator('.stem-list-item[data-mode="split"]').click();
    await vocals(page).click();
    await expect(vocals(page)).toHaveAttribute("aria-pressed", "false");
    await expect(vocals(page)).toHaveAttribute("data-badge", "");
  });

  test("the keyboard opens, walks and closes a list; Space still switches", async ({ page }) => {
    await open(page, ["vocals", "drums"]);
    await strings(page).focus();

    await page.keyboard.press("ArrowDown");
    const list = page.locator("#stemList-strings");
    await expect(list).toBeVisible();
    await expect(list.locator('.stem-list-item[data-stem="bass"]')).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(list.locator('.stem-list-item[data-stem="guitar"]')).toBeFocused();
    await page.keyboard.press("Enter");
    expect((await extractRowStems(page)).guitar).toBe(true);

    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    await expect(strings(page)).toBeFocused();

    await page.keyboard.press("Space");
    // Guitar was on and Bass off: part on, so Space fills the group.
    const s = await extractRowStems(page);
    expect([s.bass, s.guitar]).toEqual([true, true]);
  });

  test("a long press on a touch screen opens the list instead of switching", async ({ browser }) => {
    const context = await browser.newContext({ hasTouch: true, viewport: { width: 1600, height: 900 } });
    const page = await context.newPage();
    try {
      await open(page, ["vocals", "drums"]);
      const box = await strings(page).boundingBox();
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      // A held touch: pointerdown, a wait past LONG_PRESS_MS, then the lift.
      const cdp = await context.newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      await page.waitForTimeout(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

      await expect(page.locator("#stemList-strings")).toBeVisible();
      const s = await extractRowStems(page);
      expect([s.bass, s.guitar]).toEqual([false, false]);
    } finally {
      await context.close();
    }
  });

  test("the Guide explains the list chips and what is in their lists", async ({ page }) => {
    await open(page, ["vocals", "drums"]);
    await page.locator("#helpModeBtn").click();
    await expect(page.locator("body")).toHaveClass(/help-mode/);
    const tip = page.locator("#helpTip");

    const group = await tr(page, "extract.group.strings");
    await strings(page).hover();
    await expect(tip).toContainText(await tr(page, "help.stemGroup", { name: group }));
    // Pointing still opens the list, so what is in it can be pointed at too.
    await page.locator('#stemList-strings .stem-list-item[data-stem="bass"]').hover();
    await expect(tip).toContainText(await tr(page, "help.stemChip", { name: await tr(page, "stem.bass") }));

    await vocals(page).hover();
    await expect(tip).toContainText(await tr(page, "help.stemVocals"));
    await page.locator('#stemList-vocals .stem-list-item[data-mode="split"]').hover();
    await expect(tip).toContainText(await tr(page, "help.vocalSplit"));
  });
});
