// A DJ deck answers at once: Play acts on the press, the deck starts on the
// render quantum one callback later, and that quantum is already the song at
// the play position: nothing waits for the stretch core (static/js/dj/djUi.js
// pressButton, djDeckEngine.js leadOf and startHeard, soundtouch-processor.js
// _restartDeck).
//
// Measured in Chromium on the e2e fixture, an 80 ms press (headless,
// 44.1 kHz, baseLatency 10 ms), each a median of WAV and MP3, first Play, a
// fresh deck and a paused deck:
//
//                          first     then    now
//   press to handler        ~95 ms    ~2 ms   ~2 ms   (it waited for the release)
//   handler to the start     30 ms    15.8    17.4 ms (baseLatency + 2 quanta,
//                                                      then the next quantum)
//   start to the master     197 ms    42.9    0.1 to 0.3 ms
//
// The middle column's 42.9 ms was the stretch core filling up: about 20 ms
// of input before its first output and 20 ms more inside it. A deck now
// starts its sources that far into the song and hands the worklet what they
// would have read before (the restart), so the core is already full.
//
// The bounds, read from the context itself so a device with a longer
// callback is judged against itself:
//   - press to handler: 20 ms, a frame at 60 Hz and slack.
//   - press to the start: the lead (one callback and two quanta), the one
//     quantum the start is rounded up to, and 10 ms of slack for a loaded
//     CI machine.
//   - the start to the first sound at the master: one render quantum (2.9 ms
//     at 44.1 kHz) and 1 ms. The first quantum fades in over 2 ms, so its
//     first samples are quiet but not silent; the 40 ms of the old start
//     would fail this by 37 ms.
// The device's output latency (58 to 82 ms here) comes after the master and
// is not the code's: it is not part of these bounds.
//
// The probe is an AudioWorklet that stamps every sample with the context
// frame. A ScriptProcessor, used before, reads a block late (5.8 ms at 256
// frames) and moves by a quantum from one run to the next. The app's content
// policy refuses a module from a blob, so this spec turns the policy off for
// its own page (bypassCSP): it measures the audio, not the policy.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

test.use({ bypassCSP: true });

const MP3_JOB_ID = "e2e0f00dface";
const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();

const PROBE = `
class FirstSound extends AudioWorkletProcessor {
  constructor() { super(); this.armed = false; this.port.onmessage = (e) => { this.armed = e.data === "arm"; }; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (this.armed && ch) {
      for (let i = 0; i < ch.length; i++) {
        if (Math.abs(ch[i]) > 1e-4) { this.armed = false; this.port.postMessage((currentFrame + i) / sampleRate); break; }
      }
    }
    return true;
  }
}
registerProcessor("dj-first-sound", FirstSound);`;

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
  // The first non-silent sample on the master, to the frame.
  await page.evaluate(async (src) => {
    const { mixer } = window.__dj.decksDebug();
    const c = mixer.ctx;
    await c.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    const probe = new AudioWorkletNode(c, "dj-first-sound", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    mixer.masterNode().connect(probe);
    const sink = c.createGain();
    sink.gain.value = 0;
    probe.connect(sink).connect(c.destination);
    window.__probe = probe;
  }, PROBE);
}

// Arm the probe and note the press, then press `sel` for 80 ms.
async function press(page, sel, { arm = true } = {}) {
  await page.evaluate(([s, armed]) => {
    const { decks, mixer } = window.__dj.decksDebug();
    const c = mixer.ctx;
    const out = {};
    window.__lat = out;
    window.__probe.port.onmessage = (e) => { out.master = e.data; };
    if (armed) window.__probe.port.postMessage("arm");
    const btn = document.querySelector(s);
    btn.addEventListener("pointerdown", (e) => { out.press = e.timeStamp; out.ctxAtPress = c.currentTime; }, { capture: true, once: true });
    const eng = decks.A.engine;
    const play = eng.play;
    eng.play = function (...args) { out.handler = performance.now(); eng.play = play; return play.apply(this, args); };
    out.lead = Math.max(2 * 128 / c.sampleRate, c.baseLatency || 0) + 2 * 128 / c.sampleRate;
    out.quantum = 128 / c.sampleRate;
  }, [sel, arm]);
  const box = await page.locator(sel).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  // The button says Pause while the pointer is still down: same press.
  if (sel.endsWith(".dj-pad-play")) await expect(page.locator(sel)).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(80);
  await page.mouse.up();
}

async function result(page) {
  await page.waitForFunction(() => window.__lat.master !== undefined, null, { timeout: 5000 });
  return page.evaluate(() => {
    const o = window.__lat;
    const e = window.__dj.decksDebug().decks.A.engine;
    const d = e.debug();
    return {
      handler: o.handler - o.press,
      start: (d.restartAt - o.ctxAtPress) * 1000,
      pipe: (o.master - d.restartAt) * 1000,
      lead: o.lead * 1000,
      quantum: o.quantum * 1000,
      deck: e.getLatency() * 1000,
      prefed: d.prefed,
      late: d.lateRestarts,
      playing: e.isPlaying(),
    };
  });
}

for (const [fmt, id] of [["WAV", JOB_ID], ["MP3", MP3_JOB_ID]]) {
  test(`Play on a ${fmt} song: on the press, the start one callback later, and the song is heard on that quantum`, async ({ page }) => {
    await openAndLoad(page, id);
    const sel = "#djMode .dj-deck.dj-side-a .dj-pad-play";
    for (const when of ["first Play", "paused mid-song"]) {
      if (when === "paused mid-song") {
        await page.waitForTimeout(600);
        await page.locator(sel).click();
        await page.waitForTimeout(200);
      }
      await press(page, sel);
      const r = await result(page);
      expect(r.playing, when).toBe(true);
      expect(r.prefed, when).toBe(true);
      expect(r.late, when).toBe(0);
      // Acted on the press, not the release 80 ms later.
      expect(r.handler, when).toBeLessThan(20);
      // The deck starts within its lead and the quantum it rounds up to, plus slack.
      expect(r.start, when).toBeLessThan(r.lead + r.quantum + 10);
      // And it is heard on that quantum: nothing waits for the stretch core.
      expect(r.pipe, when).toBeGreaterThanOrEqual(0);
      expect(r.pipe, when).toBeLessThan(r.quantum + 1);
    }
    // What the pipeline holds while it plays (a jump is heard this much
    // later): the stretch core's 40 ms and a cushion of 16 frames.
    expect((await result(page)).deck).toBeLessThan(45);
  });
}

test("A hand letting go of the disc is heard on the quantum it lets go on", async ({ page }) => {
  await openAndLoad(page, JOB_ID);
  await page.evaluate(() => window.__dj.decksDebug().decks.A.engine.play());
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const e = window.__dj.decksDebug().decks.A.engine;
    e.hold(true);
    e.seek(2);
  });
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const e = window.__dj.decksDebug().decks.A.engine;
    const c = window.__dj.decksDebug().mixer.ctx;
    const master = new Promise((res) => { window.__probe.port.onmessage = (ev) => res(ev.data); });
    window.__probe.port.postMessage("arm");
    const asked = c.currentTime;
    e.hold(false);
    const start = e.debug().restartAt;
    return { start: (start - asked) * 1000, pipe: ((await master) - start) * 1000, quantum: 128000 / c.sampleRate, position: e.heardAt(start) };
  });
  expect(r.pipe).toBeGreaterThanOrEqual(0);
  expect(r.pipe).toBeLessThan(r.quantum + 1);
  // Heard from where the hand left it, to the millisecond.
  expect(Math.abs(r.position - 2)).toBeLessThan(0.001);
});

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
