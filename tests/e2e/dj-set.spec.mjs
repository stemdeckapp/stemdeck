// DJ Mode's set (static/js/dj/djSet.js, djPlaylist.js, djTimeline.js,
// djJoin.js, djPlan.js): the Playlist and the Timeline show the Queue (GET
// and PUT /api/dj/queue), change it, edit each transition's bars, style,
// start in the playing song (outAt) and the next song's start (inFrom) with
// the join editor or the Timeline, and Auto-mix plays the set's plan: the
// same plan the Timeline draws. The Timeline's Play runs the set from the
// playhead, hands-free; a hand on a deck takes over.
//
// The fixture songs are 6 seconds long at 120 BPM (12 beats), so every join
// is held to the whole bars both songs have room for: the plan's own
// numbers are read in the page and held against what the Timeline draws
// and what Auto-mix plays. The plan's arithmetic (defaults, the tempo
// glide, cuts, the schedule) is checked in tests/js/dj-plan.test.mjs.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const ev = (page, fn, arg) => page.evaluate(fn, arg);
const libraryRow = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();
const stored = async (request) => (await (await request.get("/api/dj/queue")).json());
const plRows = (page) => dj(page, ".dj-pl-row").evaluateAll((rs) => rs.map((r) => r.dataset.id));
const plan = (page) => ev(page, async () => {
  const { layout } = await import("/js/dj/djStore.js");
  const p = layout();
  return { total: p.total, items: p.items.map((it) => ({ start: it.start, end: it.end })), joins: p.joins.map((j) => ({ start: j.start, dur: j.dur, beats: j.beats, outAt: j.outAt, inFrom: j.inFrom, glide: j.glide, playStyle: j.playStyle })) };
});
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

  test("the Timeline draws the set's plan: each block and region where the plan has them", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, MP3_JOB_ID], joins: { [MP3_JOB_ID]: { bars: 4, style: "blend" } } } });
    await openDj(page);
    await view(page, "timeline");
    await expect(dj(page, ".dj-tl-block")).toHaveCount(2);
    const geo = await ev(page, async () => {
      const { dj: state, layout } = await import("/js/dj/djStore.js");
      const { planBoxes } = await import("/js/dj/djPlan.js");
      const boxes = planBoxes(layout());
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, width: r.width }; };
      const blocks = [...document.querySelectorAll("#djMode .dj-tl-block")].map(box);
      const region = box(document.querySelector('#djMode .dj-tl-region[data-join="0"]'));
      return { pps: state.pps, boxes, blocks, region, total: layout().total };
    });
    // Widths and offsets in pixels are the plan's seconds at the zoom.
    geo.blocks.forEach((b, i) => expect(Math.abs(b.width - geo.boxes.blocks[i].width * geo.pps)).toBeLessThan(2));
    expect(Math.abs((geo.blocks[1].left - geo.blocks[0].left) - geo.boxes.blocks[1].left * geo.pps)).toBeLessThan(2);
    expect(Math.abs(geo.region.width - Math.max(6, geo.boxes.regions[0].width * geo.pps))).toBeLessThan(2);
    // The ruler moves the playhead from the keyboard: End goes to the set's end.
    await dj(page, ".dj-tl-ruler").focus();
    await page.keyboard.press("End");
    await expect(dj(page, ".dj-tl-ruler")).toHaveAttribute("aria-valuenow", String(Math.round(geo.total)));
    await page.keyboard.press("Home");
    await expect(dj(page, ".dj-tl-ruler")).toHaveAttribute("aria-valuenow", "0");
  });

  test("a transition's start moves with the arrow keys on it, and is saved for the song it was set in", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID], joins: { [SIBLING_JOB_ID]: { bars: 4, style: "blend" } } } });
    await openDj(page);
    await view(page, "timeline");
    const region = dj(page, '.dj-tl-region[data-join="0"]');
    await expect(region).toBeVisible();
    const before = (await plan(page)).joins[0].outAt;
    await region.focus();
    await page.keyboard.press("ArrowRight");
    // A bar (2 s at 120 BPM) later, kept with the song it was set in.
    await expect.poll(async () => (await stored(request)).joins[SIBLING_JOB_ID]?.outFor).toBe(JOB_ID);
    const saved = (await stored(request)).joins[SIBLING_JOB_ID];
    expect(Math.abs(saved.outAt - (before + 2))).toBeLessThan(0.01);
    expect({ bars: saved.bars, style: saved.style }).toEqual({ bars: 4, style: "blend" });
    await expect.poll(async () => (await plan(page)).joins[0].outAt).toBeCloseTo(saved.outAt, 2);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await stored(request)).joins[SIBLING_JOB_ID]?.outAt).toBeCloseTo(before, 2);
  });

  test("the join editor moves where the transition starts and where the next song starts, and puts each back", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID], joins: { [SIBLING_JOB_ID]: { bars: 4, style: "blend" } } } });
    await openDj(page);
    await view(page, "playlist");
    await dj(page, '.dj-pl-join-edit[data-join="0"]').click();
    const pop = dj(page, ".dj-join-pop");
    await expect(pop).toBeVisible();
    // Nothing prepared: both on their defaults, Default greyed out.
    await expect(pop.locator(".dj-join-out-reset")).toBeDisabled();
    await expect(pop.locator(".dj-join-in-reset")).toBeDisabled();
    const before = (await plan(page)).joins[0];
    await pop.locator(".dj-join-in-later").click();
    await expect.poll(async () => (await stored(request)).joins[SIBLING_JOB_ID]?.inFrom).toBeCloseTo(before.inFrom + 2, 1);
    await expect(pop.locator(".dj-join-in-reset")).toBeEnabled();
    await pop.locator(".dj-join-out-later").click();
    await expect.poll(async () => (await stored(request)).joins[SIBLING_JOB_ID]?.outFor).toBe(JOB_ID);
    // The note says how the join plays: two songs at one tempo, at 120 BPM.
    await expect(pop.locator(".dj-join-note")).toContainText("120");
    // From the keyboard: the focus is on the button, Enter presses it.
    await pop.locator(".dj-join-in-reset").focus();
    await page.keyboard.press("Enter");
    await expect.poll(async () => "inFrom" in ((await stored(request)).joins[SIBLING_JOB_ID] || {})).toBe(false);
    await pop.locator(".dj-join-out-reset").click();
    // Back on the default 4 bars of blend with nothing prepared: the join is kept as {bars, style}.
    await expect.poll(async () => (await stored(request)).joins[SIBLING_JOB_ID]).toEqual({ bars: 4, style: "blend" });
  });

  test("Auto-mix plays the set's join: bass swap on the plan's bars, the incoming bass silent first", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID], joins: { [SIBLING_JOB_ID]: { bars: 4, style: "bassSwap" } } } });
    await openDj(page);
    await loadA(page, JOB_ID);
    await dj(page, ".dj-auto-switch").click();
    await expect(dj(page, ".dj-qbox-next")).toContainText(/bass swap/i);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForFunction(() => window.__dj.decksDebug().mix.auto?.phase === "blend", null, { timeout: 15000 });
    const blend = await ev(page, () => {
      const { mix, decks } = window.__dj.decksDebug();
      const a = mix.auto;
      return {
        bars: a.join.bars, style: a.join.style, fadeSec: a.fadeSec, beats: a.pj.beats, dur: a.pj.dur, glide: a.pj.glide,
        into: decks.B.track?.id, bOff: decks.B.engine.styleOff(), aOff: decks.A.engine.styleOff(), bHand: decks.B.parts.bass,
      };
    });
    expect(blend.into).toBe(SIBLING_JOB_ID);
    expect(blend.bars).toBe(4);
    expect(blend.style).toBe("bassSwap");
    // Two songs at 120 BPM: a glide at rate 1, whole bars that fit the 6 s songs, 0.5 s a beat.
    expect(blend.glide).toBe(true);
    expect(blend.beats % 4).toBe(0);
    expect(blend.beats).toBeLessThanOrEqual(16);
    expect(Math.abs(blend.fadeSec - blend.beats * 0.5)).toBeLessThan(0.02);
    expect(Math.abs(blend.dur - blend.fadeSec)).toBeLessThan(1e-6);
    // The first half of a bass swap: the incoming bass is silenced by the
    // style (not by a hand: its own mute stays on), the outgoing one plays.
    expect(blend.bOff).toEqual(["bass"]);
    expect(blend.aOff).toEqual([]);
    expect(blend.bHand).toBe(true);
    // While A plays, the Playlist and the Timeline mark the song heard.
    await view(page, "playlist");
    await expect(dj(page, ".dj-pl-row.is-playing")).toHaveCount(1);
    // The song stays in the set.
    expect((await stored(request)).songs).toEqual([JOB_ID, SIBLING_JOB_ID]);
  });

  test("Auto-mix without a join set plays the default: blend, as long as the songs have room for", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID] } });
    await openDj(page);
    await loadA(page, JOB_ID);
    await dj(page, ".dj-auto-switch").click();
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForFunction(() => window.__dj.decksDebug().mix.auto?.phase === "blend", null, { timeout: 15000 });
    const blend = await ev(page, () => {
      const { mix, decks } = window.__dj.decksDebug();
      return { bars: mix.auto.join.bars, style: mix.auto.join.style, fadeSec: mix.auto.fadeSec, beats: mix.auto.pj.beats, bOff: decks.B.engine.styleOff() };
    });
    expect({ bars: blend.bars, style: blend.style, bOff: blend.bOff }).toEqual({ bars: 16, style: "blend", bOff: [] });
    expect(Math.abs(blend.fadeSec - blend.beats * 0.5)).toBeLessThan(0.02);
  });

  test("the Timeline's Play runs the set hands-free from the playhead, and Stop stops both decks and Auto-mix", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID] } });
    await openDj(page);
    await view(page, "timeline");
    const play = dj(page, ".dj-tl-play");
    await expect(play).toHaveAttribute("aria-pressed", "false");
    await play.click();
    // The first song on a deck, the next on the other, Auto-mix on.
    await page.waitForFunction(() => {
      const { decks } = window.__dj.decksDebug();
      return decks.A.engine?.isPlaying() && decks.B.track && !decks.B.loading;
    }, null, { timeout: 20000 });
    await expect(play).toHaveAttribute("aria-pressed", "true");
    await expect(dj(page, ".dj-auto-switch")).toHaveAttribute("aria-checked", "true");
    expect(await ev(page, () => { const { decks } = window.__dj.decksDebug(); return [decks.A.track.id, decks.B.track.id]; })).toEqual([JOB_ID, SIBLING_JOB_ID]);
    await play.click();
    await expect(play).toHaveAttribute("aria-pressed", "false");
    await expect(dj(page, ".dj-auto-switch")).toHaveAttribute("aria-checked", "false");
    expect(await ev(page, () => { const { decks } = window.__dj.decksDebug(); return [decks.A, decks.B].some((d) => d.engine?.isPlaying()); })).toBe(false);
  });

  test("Play from inside a transition starts both songs where the plan has them, part way through", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID], joins: { [SIBLING_JOB_ID]: { bars: 2, style: "blend" } } } });
    await openDj(page);
    await view(page, "timeline");
    const p = await plan(page);
    expect(p.joins[0].glide).toBe(true);
    const mid = p.joins[0].start + p.joins[0].dur / 2;
    // The playhead into the middle of the transition, then Play (the button
    // plays from the playhead; the store's playSet is what it calls).
    await ev(page, async (sec) => { const { playSet } = await import("/js/dj/djStore.js"); await playSet(sec); }, mid);
    await page.waitForFunction(() => {
      const { decks, mix } = window.__dj.decksDebug();
      return decks.A.engine?.isPlaying() && decks.B.engine?.isPlaying() && mix.auto?.phase === "blend";
    }, null, { timeout: 20000 });
    const st = await ev(page, () => {
      const { mix } = window.__dj.decksDebug();
      return { x: mix.x, phase: mix.auto.phase };
    });
    // The crossfader part way across, not at either end.
    expect(st.x).toBeGreaterThan(-1);
    expect(st.x).toBeLessThan(1);
    await dj(page, ".dj-tl-play").click();
  });

  test("a hand on a deck takes over from the run: Auto-mix goes off and says so; a volume fader does not", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID] } });
    await openDj(page);
    await view(page, "timeline");
    await dj(page, ".dj-tl-play").click();
    await page.waitForFunction(() => window.__dj.decksDebug().decks.A.engine?.isPlaying(), null, { timeout: 20000 });
    // A channel's volume leaves the run alone.
    await ev(page, () => {
      const input = document.querySelector("#djMode .dj-mx-strip .dj-fader");
      input.value = String(Number(input.value) - 5);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await expect(dj(page, ".dj-auto-switch")).toHaveAttribute("aria-checked", "true");
    await expect(dj(page, ".dj-run-note")).toHaveText("");
    // Cue on the playing deck is a hand on it.
    await dj(page, ".dj-deck.dj-side-a .dj-pad-cue").click();
    await expect(dj(page, ".dj-auto-switch")).toHaveAttribute("aria-checked", "false");
    await expect(dj(page, ".dj-run-note")).toContainText("Auto-mix is off");
    await expect(dj(page, ".dj-tl-play")).toHaveAttribute("aria-pressed", "false");
  });
});
