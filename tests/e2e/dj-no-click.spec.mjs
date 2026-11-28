// DJ Mode: a deck that stops while it is heard fades out, and does not
// click (static/js/dj/djDeckEngine.js fadeOut and openGates): Pause, a Play
// pressed during Pause's fade, and a song put in the Trash while it plays.
//
// Every sample of the master is recorded on the audio thread (an
// AudioWorklet probe, as dj-effects.spec.mjs does), each block with its
// context frame, so the recording is known to have no gap. A recorder on the
// main thread (a ScriptProcessor) dropped blocks while the page was busy,
// as a Trash makes it (the library is drawn again), and the gap read as a
// click that was never played.
//
// A click is measured as a bend: the second difference between samples. A
// cut leaves the wave's value and its slope at zero at once, and they are
// never both near zero together, so wherever it lands it bends the wave far
// more sharply than the fixture's tones (at most 880 Hz) ever do. The step
// alone (the first difference) missed a cut near a zero crossing: it passed
// a Pause cut in 1 run of 2.
//
// The probe is loaded from a blob, which the app's content policy refuses:
// this spec turns the policy off for its own page.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

test.use({ bypassCSP: true });

const ev = (page, fn, arg) => page.evaluate(fn, arg);
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const libraryRow = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();

// The probe keeps up to 8 s in buffers made once: it allocates nothing on
// the audio thread while it records. A copy of every block (as
// dj-effects.spec.mjs's probe makes) left garbage to collect there, and the
// thread then missed blocks now and then, which this spec reads as gaps.
const PROBE = `
const MAX_BLOCKS = Math.ceil((8 * sampleRate) / 128);
class Rec extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.n = 0;
    this.x = new Float32Array(MAX_BLOCKS * 128);
    this.f = new Float64Array(MAX_BLOCKS);
    this.port.onmessage = (e) => {
      this.on = e.data === "on";
      if (this.on) { this.n = 0; return; }
      this.port.postMessage({ f: this.f.slice(0, this.n), x: this.x.slice(0, this.n * 128) });
    };
  }
  process(inputs) {
    if (!this.on || this.n >= MAX_BLOCKS) return true;
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.x.set(ch, this.n * 128);
    else this.x.fill(0, this.n * 128, this.n * 128 + 128);
    this.f[this.n++] = currentFrame;
    return true;
  }
}
registerProcessor("dj-click-rec", Rec);`;

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(libraryRow(page, JOB_ID)).toBeVisible();
  await ev(page, async () => { window.__dj = await import("/js/dj/dj.js"); });
  // Quiet: the master at 0.22 on its fader is a gain of 0.048.
  await ev(page, () => {
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "22";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function load(page, L, id) {
  await libraryRow(page, id).locator(`.cat-deck-load[data-deck="${L}"]`).click();
  await page.waitForFunction(([deck, job]) => {
    const d = window.__dj.decksDebug()?.decks[deck];
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, [L, id], { timeout: 20000 });
}

/** Deck A's position, read again on every poll. */
const posA = (page) => () => ev(page, () => window.__dj.decksDebug().decks.A.engine.getPosition());

/** The probe on the master; made once the mixer is (the first song loaded). */
const addProbe = (page) => ev(page, async (src) => {
  const { mixer } = window.__dj.decksDebug();
  const c = mixer.ctx;
  await c.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
  const rec = new AudioWorkletNode(c, "dj-click-rec", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  mixer.masterNode().connect(rec);
  const sink = c.createGain();
  sink.gain.value = 0;
  rec.connect(sink).connect(c.destination);
  window.__clickRec = { rec, mark: null };
  // The context frame a stop was asked at: what came before is the song
  // playing, a cut can only come after.
  window.__clickRec.markNow = () => { window.__clickRec.mark = Math.floor(c.currentTime * c.sampleRate); };
}, PROBE);

const startRec = (page) => ev(page, () => { window.__clickRec.mark = null; window.__clickRec.rec.port.postMessage("on"); });

/**
 * The recording since startRec, measured: `playing` and `stop` the sharpest
 * bend before the mark and after it, `level` the loudest sample before it,
 * `last` the loudest of the last 2048, `gaps` blocks missing between the
 * first and the last, `before` and `after` the seconds recorded either side.
 */
const stopRec = (page) => ev(page, () => new Promise((res) => {
  const { rec, mark } = window.__clickRec;
  rec.port.onmessage = (e) => {
    const x = e.data.x;
    const blocks = Array.from(e.data.f, (f) => ({ f }));
    const sr = window.__dj.decksDebug().mixer.ctx.sampleRate;
    // A block that does not follow the one before (the audio thread ran
    // late while the page was busy): samples on either side of it are not
    // neighbours, so nothing is measured across it.
    const broken = new Set();
    let missing = 0;
    for (let i = 1; i < blocks.length; i++) {
      if (blocks[i].f === blocks[i - 1].f + 128) continue;
      broken.add(i * 128);
      missing += Math.max(0, blocks[i].f - blocks[i - 1].f - 128);
    }
    const whole = (from, to) => { for (let k = from + 1; k <= to; k++) if (broken.has(k)) return false; return true; };
    // The mark, as a sample of the recording: the context frame, past any
    // frames missing before it.
    const markBlock = blocks.findIndex((b) => b.f + 128 > mark);
    const m = Math.max(2, markBlock < 0 ? x.length : markBlock * 128 + Math.max(0, mark - blocks[markBlock].f));
    // The stop happens within its fade (30 ms) of the mark: that stretch,
    // and a little either side, has to be whole to be judged at all.
    const stopWhole = whole(Math.max(0, m - 256), Math.min(x.length - 1, m + Math.round(0.03 * sr) + 256));
    const sharpest = (from, to) => {
      let v = 0;
      for (let i = Math.max(2, from); i < to; i++) {
        if (broken.has(i) || broken.has(i - 1)) continue;
        v = Math.max(v, Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]));
      }
      return v;
    };
    const loudest = (from, to) => {
      let v = 0;
      for (let i = Math.max(0, from); i < to; i++) v = Math.max(v, Math.abs(x[i]));
      return v;
    };
    const level = loudest(0, m);
    // Where the deck goes silent after the mark (64 samples or more under a
    // thousandth of its level), how loud it was in the 64 samples before:
    // near that thousandth at the end of a fade, near its level at a cut,
    // wherever on the wave the cut lands.
    let edge = 0;
    let silences = 0;
    for (let i = m; i < x.length; ) {
      if (Math.abs(x[i]) >= level / 1000) { i++; continue; }
      let j = i;
      while (j < x.length && Math.abs(x[j]) < level / 1000) j++;
      if (j - i >= 64 && whole(i - 64, i)) {
        silences++;
        edge = Math.max(edge, loudest(i - 64, i) / level);
      }
      i = j;
    }
    res({
      playing: sharpest(2, m), stop: sharpest(m, x.length), level, last: loudest(x.length - 2048, x.length), edge, silences,
      gaps: broken.size, missing: missing / (x.length + missing), stopWhole, before: m / sr, after: (x.length - m) / sr,
    });
  };
  rec.port.postMessage("off");
}));

/** Records about `ms` past the mark, the stop's fade and what follows it. */
const recordPast = (page, ms) => page.waitForTimeout(ms);

const expectClean = (r) => {
  // The recording can judge the stop: no block missing round it, and
  // almost none anywhere.
  expect(r.stopWhole).toBe(true);
  expect(r.missing).toBeLessThan(0.01);
  expect(r.before).toBeGreaterThan(0.4);
  expect(r.after).toBeGreaterThan(0.3);
  expect(r.playing).toBeGreaterThan(0);
  // The sharpest bend once the stop was asked for is no sharper than the
  // song's own: a cut is many times sharper, unless it lands where the wave
  // is near zero (measured: once in 6).
  expect(r.stop).toBeLessThan(r.playing * 2.5);
  // Gone silent from almost nothing: faded, not cut.
  expect(r.edge).toBeLessThan(0.05);
};

test.describe("DJ Mode stops with no click", () => {
  // Pause, then a Play 10 ms into a Pause's fade, on deck A playing on the
  // stretch stage `stage` ("signalsmith", or "wsola" where its core could
  // not load).
  async function pauseCase(page, stage) {
    // Pause reset the worklet at once, which cut the song mid-wave: a click.
    const engineNow = () => ev(page, () => {
      const e = window.__dj.decksDebug().decks.A.engine;
      return { pos: e.getPosition(), shown: e.positionAt(), playing: e.isPlaying(), from: e.debug().anchors[0]?.p ?? null };
    });
    await openDj(page);
    await load(page, "A", JOB_ID);
    expect(await ev(page, () => window.__dj.decksDebug().decks.A.engine.debug().stage)).toBe(stage);
    await addProbe(page);
    await ev(page, () => window.__dj.decksDebug().decks.A.engine.seek(1));
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await expect.poll(posA(page)).toBeGreaterThan(1.2);
    await startRec(page);
    await page.waitForTimeout(500);
    const at = await ev(page, () => {
      const e = window.__dj.decksDebug().decks.A.engine;
      window.__clickRec.markNow();
      e.pause();
      return e.getPosition();
    });
    await recordPast(page, 400);
    const r = await stopRec(page);
    expectClean(r);
    // And silent at the end.
    expect(r.silences).toBeGreaterThan(0);
    expect(r.last).toBeLessThan(r.level * 0.01);
    // Where it stopped, shown and kept: the fade after it moved neither.
    const paused = await engineNow();
    expect({ pos: paused.pos, shown: paused.shown, playing: paused.playing }).toEqual({ pos: at, shown: at, playing: false });
    // Play goes on from exactly there.
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    expect((await engineNow()).from).toBe(at);

    // A Play 10 ms into Pause's fade: no click either way, and the deck
    // plays on, heard, from where the Pause stopped it.
    await expect.poll(posA(page)).toBeGreaterThan(at + 0.2);
    await startRec(page);
    await page.waitForTimeout(500);
    const again = await ev(page, async () => {
      const e = window.__dj.decksDebug().decks.A.engine;
      window.__clickRec.markNow();
      e.pause();
      const p = e.getPosition();
      await new Promise((res) => setTimeout(res, 10));
      e.play();
      return p;
    });
    await recordPast(page, 400);
    const r2 = await stopRec(page);
    expectClean(r2);
    expect(r2.last).toBeGreaterThan(r2.level * 0.3);
    const now = await engineNow();
    expect(now.playing).toBe(true);
    expect(now.from).toBe(again);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
  }

  test("Pause fades out, stops exactly where it was heard, and a Play during the fade takes over", async ({ page }) => {
    await pauseCase(page, "signalsmith");
  });

  test.describe("on the fallback stretch stage (WSOLA)", () => {
    // The page's own content policy, enforced, so it can choose the stage.
    test.use({ bypassCSP: false });

    test("Pause, and a Play during its fade, with no click", async ({ page }) => {
      // WSOLA is the stage a deck plays on when the Signalsmith core cannot
      // run (tempoStage.js loadStretchWorklet): a browser without
      // WebAssembly in worklets, or a content policy without
      // 'wasm-unsafe-eval'. The page is served here with the app's own
      // policy less that one word, blob: in its place for the probe. (A
      // worklet's module requests are not seen by page.route, so the core
      // cannot be refused that way.) There, a Play during Pause's fade sent
      // the worklet a reset at once, which cut the old audio while the fade
      // still had it a few percent loud (measured: 6 to 89 times the song's
      // own bend, 4 runs of 4), and the new song stepped into the worklet
      // mid-wave, a kink in 2 starts of 6.
      let policy = "";
      await page.route((url) => url.pathname === "/", async (route) => {
        const res = await route.fetch();
        const headers = res.headers();
        policy = headers["content-security-policy"] || "";
        headers["content-security-policy"] = policy.replace("'wasm-unsafe-eval'", "blob:");
        await route.fulfill({ response: res, headers });
      });
      await pauseCase(page, "wsola");
      expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval'");
    });
  });

  test("a song put in the Trash leaves both decks, stops with no click, and leaves the Queue", async ({ page, request }) => {
    // It played on until the Trash was emptied, and stayed in the Queue to
    // come back if it was restored.
    await request.put("/api/dj/queue", { data: { songs: [JOB_ID, SIBLING_JOB_ID] } });
    await openDj(page);
    await expect(dj(page, `.dj-qbox-table tbody tr[data-id="${JOB_ID}"]`)).toBeVisible();
    await load(page, "A", JOB_ID);
    await load(page, "B", JOB_ID);
    await addProbe(page);
    await ev(page, () => window.__dj.decksDebug().decks.A.engine.seek(1));
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await expect.poll(posA(page)).toBeGreaterThan(1.2);
    // Marked as Delete is pressed, before anything handles it. Marked on the
    // Trash event instead, the mark came after the decks and the library
    // were drawn again, by then past the stop, and a cut went unseen.
    await ev(page, () => window.addEventListener("keydown", (e) => { if (e.key === "Delete") window.__clickRec.markNow(); }, { capture: true, once: true }));
    try {
      await startRec(page);
      await page.waitForTimeout(500);
      await libraryRow(page, JOB_ID).focus();
      await page.keyboard.press("Delete");
      await recordPast(page, 400);
      const r = await stopRec(page);
      expectClean(r);
      expect(r.silences).toBeGreaterThan(0);
      expect(r.last).toBeLessThan(r.level * 0.01);
      for (const L of ["A", "B"]) {
        await expect.poll(() => ev(page, (deck) => {
          const d = window.__dj.decksDebug().decks[deck];
          return { track: d.track, playing: d.engine.isPlaying(), duration: d.engine.getDuration() };
        }, L)).toEqual({ track: null, playing: false, duration: 0 });
        await expect(dj(page, `.dj-deck.dj-side-${L.toLowerCase()} .dj-deck-title`)).toHaveText(await ev(page, async () => (await import("/js/i18n.js")).t("dj.deck.empty")));
      }
      await expect(dj(page, ".dj-qbox-table tbody tr")).toHaveCount(1);
      // Out of the saved Queue, not only hidden (the server's answer leaves
      // out a song in the Trash): once the Trash has reached the server, a
      // restore does not bring it back.
      await expect.poll(async () => (await (await request.get("/api/jobs?trashed=include")).json()).find((j) => j.job_id === JOB_ID)?.trashed_at ?? null).not.toBeNull();
      expect((await request.post(`/api/jobs/${JOB_ID}/restore`)).ok()).toBe(true);
      await expect.poll(async () => (await (await request.get("/api/dj/queue")).json()).songs).toEqual([SIBLING_JOB_ID]);
    } finally {
      await request.post(`/api/jobs/${JOB_ID}/restore`);
      await request.put("/api/dj/queue", { data: { songs: [] } });
      await request.delete(`/api/dj/crates/recent/songs/${JOB_ID}`);
    }
  });
});
