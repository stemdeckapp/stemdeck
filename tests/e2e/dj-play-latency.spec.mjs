// A DJ deck answers at once: Play acts on the press, its sources start one
// render callback later, and the first sound reaches the master after the
// deck's own pipeline only (static/js/dj/djUi.js pressButton,
// djDeckEngine.js leadOf, soundtouch-processor.js _primeFrames).
//
// Measured in Chromium on the e2e fixture, an 80 ms press (headless, 44.1 kHz,
// baseLatency 10 ms):
//
//                          before    after
//   press to handler        ~95 ms    ~2 ms   (it waited for the release)
//   handler to clock         30 ms    15.8 ms (baseLatency + 2 quanta)
//   clock to the master     197 ms    51.6 ms (the deck's pipeline)
//
// The bounds below are the measured values plus 10 ms, a ScriptProcessor
// block (5.8 ms) and a quantum of slack for a loaded CI machine, and they
// are read from the context itself (its baseLatency) and the deck's own
// latency, so a device with a longer callback is judged against itself. The
// device's output latency (74 to 82 ms here) is after the master and not
// the code's: it is not part of these bounds.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();

async function openAndLoad(page, id) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, id)).toBeVisible();
  await page.evaluate(async () => {
    window.__dj = await import("/js/dj/dj.js");
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "22";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await row(page, id).locator('.cat-deck-load[data-deck="A"]').click();
  await page.waitForFunction((job) => {
    const d = window.__dj.decksDebug()?.decks.A;
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, id, { timeout: 20000 });
  // The first non-silent sample on the master, to a ScriptProcessor block.
  await page.evaluate(() => {
    const { mixer, decks } = window.__dj.decksDebug();
    const c = mixer.ctx;
    const sp = c.createScriptProcessor(256, 2, 1);
    const out = {};
    window.__lat = out;
    let armed = true;
    sp.onaudioprocess = (e) => {
      if (!armed) return;
      const ch = e.inputBuffer.getChannelData(0);
      for (let i = 0; i < ch.length; i++) {
        if (Math.abs(ch[i]) > 1e-4) { armed = false; out.master = e.playbackTime - (ch.length - i) / c.sampleRate; break; }
      }
    };
    mixer.masterNode().connect(sp);
    const sink = c.createGain();
    sink.gain.value = 0;
    sp.connect(sink).connect(c.destination);
    const btn = document.querySelector("#djMode .dj-deck.dj-side-a .dj-pad-play");
    btn.addEventListener("pointerdown", (e) => { out.press = e.timeStamp; out.ctxAtPress = c.currentTime; }, { capture: true, once: true });
    const eng = decks.A.engine;
    const play = eng.play;
    eng.play = function (...args) { out.handler = performance.now(); eng.play = play; return play.apply(this, args); };
    out.lead = Math.max(2 * 128 / c.sampleRate, c.baseLatency || 0) + 2 * 128 / c.sampleRate;
  });
}

async function pressPlay(page) {
  const box = await page.locator("#djMode .dj-deck.dj-side-a .dj-pad-play").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // The button says Pause while the pointer is still down: same press.
  await expect(page.locator("#djMode .dj-deck.dj-side-a .dj-pad-play")).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(80);
  await page.mouse.up();
  await page.waitForFunction(() => window.__lat.master !== undefined, null, { timeout: 5000 });
  return page.evaluate(() => {
    const o = window.__lat;
    const e = window.__dj.decksDebug().decks.A.engine;
    const a = e.debug().anchors[0];
    return { handler: o.handler - o.press, clock: (a.c - o.ctxAtPress) * 1000, pipe: (o.master - a.c) * 1000, lead: o.lead * 1000, deck: e.getLatency() * 1000, playing: e.isPlaying() };
  });
}

for (const [fmt, id] of [["WAV", JOB_ID], ["MP3", MP3_JOB_ID]]) {
  test(`Play on a ${fmt} song: on the press, the clock one callback later, sound after the deck's pipeline only`, async ({ page }) => {
    await openAndLoad(page, id);
    const r = await pressPlay(page);
    expect(r.playing).toBe(true);
    // Acted on the press, not the release 80 ms later.
    expect(r.handler).toBeLessThan(20);
    // The deck's clock starts within its lead (one render callback and two quanta), plus slack.
    expect(r.clock).toBeLessThan(r.lead + 10);
    // The first sound reaches the master after the deck's pipeline, plus slack.
    expect(r.pipe).toBeLessThan(r.deck + 10);
    // The pipeline is the stretch core's 40 ms and two quanta: never the 134 ms
    // of silence it was primed with before.
    expect(r.deck).toBeLessThan(60);
  });
}

test("Cue, Match beat, a loop and a jump act on the press too", async ({ page }) => {
  await openAndLoad(page, JOB_ID);
  await page.locator(`#catalogList .cat-item.deck-row[data-id="${JOB_ID}"] >> visible=true`).first().locator('.cat-deck-load[data-deck="B"]').click();
  await page.waitForFunction(() => { const d = window.__dj.decksDebug().decks.B; return !!d.track && !d.loading && !!d.grid; });
  await page.locator("#djMode .dj-level-pro").click();
  await page.evaluate(() => { const { decks } = window.__dj.decksDebug(); decks.A.engine.seek(2.2); decks.A.engine.play(); });
  const pressOnly = async (sel, check) => {
    // In view first: a press at a point off the screen reaches nothing.
    await page.locator(sel).scrollIntoViewIfNeeded();
    const box = await page.locator(sel).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    // Done before the release.
    expect(await page.evaluate(check)).toBe(true);
    await page.mouse.up();
  };
  await pressOnly('#djMode .dj-deck.dj-side-a .dj-chip[data-beats="4"]', () => !!window.__dj.decksDebug().decks.A.loop);
  await pressOnly('#djMode .dj-deck.dj-side-a .dj-chip[data-beats="4"]', () => window.__dj.decksDebug().decks.A.loop === null);
  await pressOnly("#djMode .dj-deck.dj-side-a .dj-jump.is-add", () => window.__dj.decksDebug().decks.A.cues.length === 1);
  await pressOnly("#djMode .dj-deck.dj-side-b .dj-pad-sync", () => Math.abs(window.__dj.decksDebug().decks.B.pct - window.__dj.decksDebug().decks.A.pct) < 1e-6);
  await pressOnly("#djMode .dj-deck.dj-side-a .dj-pad-cue", () => !window.__dj.decksDebug().decks.A.engine.isPlaying() && window.__dj.decksDebug().decks.A.engine.getPosition() === 0);
  // A release after the press does not act twice: Cue's deck is still stopped at 0, the cue still one.
  expect(await page.evaluate(() => window.__dj.decksDebug().decks.A.cues.length)).toBe(1);
  await page.evaluate(async (job) => { await fetch(`/api/dj/cues/${job}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cues: [] }) }); }, JOB_ID);
});
