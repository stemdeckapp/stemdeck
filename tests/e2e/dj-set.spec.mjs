// DJ Mode's set (static/js/dj/djSet.js, djPlaylist.js, djTimeline.js,
// djJoin.js): the Playlist and the Timeline show the Queue (GET and PUT
// /api/dj/queue), change it, edit each transition's bars and style with the
// join editor, and Auto-mix plays the join the set holds.
//
// The fixture songs are 6 seconds long at 120 BPM, so every join longer than
// 3 seconds is held to half a song on the Timeline (djModel.blendSec): a
// region's width cannot show its bars here, only that it matches the layout.
// The layout's arithmetic is checked in tests/js/dj-model.test.mjs. Auto-mix
// does not hold its blend to the song, so its length shows the bars.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const ev = (page, fn, arg) => page.evaluate(fn, arg);
const libraryRow = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();
const stored = async (request) => (await (await request.get("/api/dj/queue")).json());
const plRows = (page) => dj(page, ".dj-pl-row").evaluateAll((rs) => rs.map((r) => r.dataset.id));
const queued = (page) => dj(page, ".dj-qbox-table tbody tr").evaluateAll((rs) => rs.map((r) => r.dataset.id));

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(libraryRow(page, JOB_ID)).toBeVisible();
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
  // Quiet: the master low on its fader.
  await ev(page, () => {
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "22";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function view(page, name) {
  await dj(page, `.dj-tab[data-view="${name}"]`).click();
  await expect(dj(page, `.dj-tab[data-view="${name}"]`)).toHaveAttribute("aria-selected", "true");
}

async function loadA(page, id) {
  await libraryRow(page, id).locator('.cat-deck-load[data-deck="A"]').click();
  await page.waitForFunction((job) => {
    const d = window.__dj.decksDebug()?.decks.A;
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, id, { timeout: 20000 });
}

test.describe("DJ Mode's set", () => {
  test.beforeEach(async ({ request }) => {
    await request.put("/api/dj/queue", { data: { songs: [], joins: {} } });
  });
  test.afterEach(async ({ request }) => {
    await request.put("/api/dj/queue", { data: { songs: [], joins: {} } });
    for (const id of [JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID]) await request.delete(`/api/dj/crates/recent/songs/${id}`);
  });

  test("the Playlist is the Queue: the same songs, and a change in either is saved and shown in both", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID] } });
    await openDj(page);
    await view(page, "playlist");
    await expect.poll(() => plRows(page)).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID]);
    // No invented song, no Preview tag.
    await expect(dj(page, ".dj-tab .dj-tab-tag")).toHaveCount(0);

    // Moved down in the Playlist: saved, and the Queue follows.
    await dj(page, `.dj-pl-row[data-id="${JOB_ID}"] .dj-pl-down`).click();
    await expect.poll(async () => (await stored(request)).songs).toEqual([SIBLING_JOB_ID, JOB_ID, MP3_JOB_ID]);
    expect(await queued(page)).toEqual([SIBLING_JOB_ID, JOB_ID, MP3_JOB_ID]);

    // Taken out with Delete on its row: the selection stays in the list.
    await dj(page, `.dj-pl-row[data-id="${JOB_ID}"]`).click();
    await dj(page, `.dj-pl-row[data-id="${JOB_ID}"]`).focus();
    await page.keyboard.press("Delete");
    await expect.poll(async () => (await stored(request)).songs).toEqual([SIBLING_JOB_ID, MP3_JOB_ID]);
    await expect(dj(page, ".dj-pl-row.is-selected")).toHaveCount(1);
    await expect(dj(page, ".dj-pl-row.is-selected")).toHaveAttribute("data-id", MP3_JOB_ID);
    // Still in the library: out of the set only.
    await expect(libraryRow(page, JOB_ID)).toBeVisible();

    // Added from the library with its Queue button while the Playlist shows.
    await libraryRow(page, JOB_ID).locator(".cat-deck-queue").click();
    await expect.poll(() => plRows(page)).toEqual([SIBLING_JOB_ID, MP3_JOB_ID, JOB_ID]);
    await expect.poll(async () => (await stored(request)).songs).toEqual([SIBLING_JOB_ID, MP3_JOB_ID, JOB_ID]);

    // Kept after a reload.
    await page.reload({ waitUntil: "domcontentloaded" });
    await chooseMode(page, "dj");
    await view(page, "playlist");
    await expect.poll(() => plRows(page)).toEqual([SIBLING_JOB_ID, MP3_JOB_ID, JOB_ID]);
  });

  test("an empty set says how to add songs, in the Playlist and the Timeline", async ({ page }) => {
    await openDj(page);
    await view(page, "playlist");
    await expect(dj(page, ".dj-pl-empty")).toBeVisible();
    await expect(dj(page, ".dj-pl-row")).toHaveCount(0);
    await view(page, "timeline");
    await expect(dj(page, ".dj-tl-empty")).toBeVisible();
  });

  test("a Playlist row loads on deck A or B", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID, MP3_JOB_ID] } });
    await openDj(page);
    await view(page, "playlist");
    await dj(page, `.dj-pl-row[data-id="${MP3_JOB_ID}"] .dj-pl-load[data-deck="B"]`).click();
    await page.waitForFunction((id) => { const d = window.__dj.decksDebug()?.decks.B; return d?.track?.id === id && !d.loading; }, MP3_JOB_ID, { timeout: 20000 });
    await dj(page, `.dj-pl-row[data-id="${SIBLING_JOB_ID}"] .dj-pl-load[data-deck="A"]`).click();
    await page.waitForFunction((id) => { const d = window.__dj.decksDebug()?.decks.A; return d?.track?.id === id && !d.loading; }, SIBLING_JOB_ID, { timeout: 20000 });
    // Loading plays nothing by itself, and the set is unchanged.
    expect((await stored(request)).songs).toEqual([SIBLING_JOB_ID, MP3_JOB_ID]);
  });

  test("the join editor sets a transition's bars and style, saved with the set, from the Playlist and the Timeline", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID] } });
    await openDj(page);
    await view(page, "playlist");
    const plan = dj(page, '.dj-pl-join-edit[data-join="0"]');
    await expect(plan).toContainText("16");
    await plan.click();
    const pop = dj(page, ".dj-join-pop");
    await expect(pop).toBeVisible();
    // The default: 16 bars, blend. Every length and style is offered.
    await expect(pop.locator(".dj-join-bars")).toHaveCount(4);
    await expect(pop.locator(".dj-join-style")).toHaveCount(5);
    await expect(pop.locator('.dj-join-bars[data-bars="16"]')).toHaveAttribute("aria-pressed", "true");
    await expect(pop.locator('.dj-join-style[data-style="blend"]')).toHaveAttribute("aria-pressed", "true");
    await pop.locator('.dj-join-bars[data-bars="8"]').click();
    await pop.locator('.dj-join-style[data-style="cut"]').click();
    // Kept by the song it brings in.
    await expect.poll(async () => (await stored(request)).joins).toEqual({ [SIBLING_JOB_ID]: { bars: 8, style: "cut" } });
    await expect(plan).toContainText("8");
    // Escape closes it and gives the focus back.
    await page.keyboard.press("Escape");
    await expect(pop).toBeHidden();
    await expect(plan).toBeFocused();

    // The Timeline shows the same transition and opens the same editor.
    await view(page, "timeline");
    const region = dj(page, '.dj-tl-region[data-join="0"]');
    await expect(region).toHaveAttribute("aria-label", /8/);
    await region.click();
    await expect(pop).toBeVisible();
    await expect(pop.locator('.dj-join-bars[data-bars="8"]')).toHaveAttribute("aria-pressed", "true");
    await expect(pop.locator('.dj-join-style[data-style="cut"]')).toHaveAttribute("aria-pressed", "true");
    await pop.locator('.dj-join-bars[data-bars="32"]').click();
    await expect.poll(async () => (await stored(request)).joins[SIBLING_JOB_ID]).toEqual({ bars: 32, style: "cut" });
    await pop.locator(".dj-join-close").click();
    await expect(pop).toBeHidden();

    // A song moved keeps how it comes in; taken out, its join goes too.
    await view(page, "playlist");
    await dj(page, `.dj-pl-row[data-id="${SIBLING_JOB_ID}"] .dj-pl-down`).click();
    await expect.poll(async () => (await stored(request)).songs).toEqual([JOB_ID, MP3_JOB_ID, SIBLING_JOB_ID]);
    await expect(dj(page, '.dj-pl-join-edit[data-join="1"]')).toContainText("32");
    await dj(page, `.dj-pl-row[data-id="${SIBLING_JOB_ID}"] .dj-pl-remove`).click();
    await expect.poll(async () => (await stored(request)).joins).toEqual({});
  });

  test("the Timeline lays out each song at its own length, a region as wide as the layout's overlap", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, MP3_JOB_ID], joins: { [MP3_JOB_ID]: { bars: 4, style: "blend" } } } });
    await openDj(page);
    await view(page, "timeline");
    await expect(dj(page, ".dj-tl-block")).toHaveCount(2);
    const geo = await ev(page, async () => {
      const { dj: state, layout } = await import("/js/dj/djStore.js");
      const lay = layout();
      const blocks = [...document.querySelectorAll("#djMode .dj-tl-block")].map((b) => b.getBoundingClientRect().width);
      const region = document.querySelector('#djMode .dj-tl-region[data-join="0"]').getBoundingClientRect().width;
      return { pps: state.pps, lay: lay.items.map((it) => [it.start, it.end, it.overlapOut]), durations: state.set.map((tr) => tr.duration), blocks, region };
    });
    // Each block is its song's own length (no tempo stretches it).
    geo.blocks.forEach((w, i) => expect(Math.abs(w - geo.durations[i] * geo.pps)).toBeLessThan(2));
    expect(Math.abs(geo.region - Math.max(6, geo.lay[0][2] * geo.pps))).toBeLessThan(2);
    // The ruler moves the playhead from the keyboard: End goes to the set's end.
    await dj(page, ".dj-tl-ruler").focus();
    await page.keyboard.press("End");
    await expect(dj(page, ".dj-tl-ruler")).toHaveAttribute("aria-valuenow", String(Math.round(geo.lay[1][1])));
    await page.keyboard.press("Home");
    await expect(dj(page, ".dj-tl-ruler")).toHaveAttribute("aria-valuenow", "0");
  });

  test("Auto-mix plays the set's join: 4 bars of bass swap, its blend 8 s at 120 BPM with the incoming bass silent first", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID], joins: { [SIBLING_JOB_ID]: { bars: 4, style: "bassSwap" } } } });
    await openDj(page);
    await loadA(page, JOB_ID);
    await dj(page, ".dj-auto-switch").click();
    await expect(dj(page, ".dj-qbox-next")).toContainText("4");
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForFunction(() => window.__dj.decksDebug().mix.auto?.phase === "blend", null, { timeout: 15000 });
    const blend = await ev(page, () => {
      const { mix, decks } = window.__dj.decksDebug();
      return { bars: mix.auto.join.bars, style: mix.auto.join.style, fadeSec: mix.auto.fadeSec, into: decks.B.track?.id, bBass: decks.B.parts.bass, aBass: decks.A.parts.bass };
    });
    expect(blend.into).toBe(SIBLING_JOB_ID);
    expect(blend.bars).toBe(4);
    expect(blend.style).toBe("bassSwap");
    expect(Math.abs(blend.fadeSec - 8)).toBeLessThan(0.02);
    // The first half of a bass swap: the incoming bass is silent, the outgoing one plays.
    expect(blend.bBass).toBe(false);
    expect(blend.aBass).toBe(true);
    // While A plays, the Playlist and the Timeline mark the song heard.
    await view(page, "playlist");
    await expect(dj(page, ".dj-pl-row.is-playing")).toHaveCount(1);
    // The song stays in the set.
    expect((await stored(request)).songs).toEqual([JOB_ID, SIBLING_JOB_ID]);
  });

  test("Auto-mix without a join set plays the default: 16 bars of blend", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID] } });
    await openDj(page);
    await loadA(page, JOB_ID);
    await dj(page, ".dj-auto-switch").click();
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForFunction(() => window.__dj.decksDebug().mix.auto?.phase === "blend", null, { timeout: 15000 });
    const blend = await ev(page, () => {
      const { mix, decks } = window.__dj.decksDebug();
      return { bars: mix.auto.join.bars, style: mix.auto.join.style, fadeSec: mix.auto.fadeSec, bBass: decks.B.parts.bass };
    });
    expect({ bars: blend.bars, style: blend.style, bBass: blend.bBass }).toEqual({ bars: 16, style: "blend", bBass: true });
    expect(Math.abs(blend.fadeSec - 32)).toBeLessThan(0.05);
  });
});
