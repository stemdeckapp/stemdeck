// DJ Mode's filter knob and effect strip, by ear: what the master plays is
// recorded to the frame and measured (static/js/dj/djMixer.js
// createDeckFilter and createDeckEffect, djDeckEngine.js setFxParts).
//
// The fixture's stems are steady tones, one per part: vocals 220 Hz, drums
// 440, bass 660, other 880, so a part can be told from the others by its
// frequency (a Goertzel filter on the recording). The song is 120 BPM, a
// beat every 0.5 s, and 6 s long.
//
//   - the filter: turned left, the low-pass takes the 880 Hz part down
//     against the 220 Hz one; turned right, the high-pass the other way
//   - the echo: after the deck stops, its repeats step down once a beat, and
//     after the speed fader's +4% once a beat at the new tempo
//   - the effect on Vocals only (FX on the Vocals card, off on the others):
//     the echo's tail is all 220 Hz, the drums' 440 Hz stays dry and stops
//     with the deck
//   - Feedback: each echo repeat is the one before times the feedback, so a
//     higher Feedback makes the tail fall more slowly, by its ratio in dB
//   - Decay: the reverb's tail rings longer at a higher Decay
//
// The probe is an AudioWorklet loaded from a blob, which the app's content
// policy refuses: this spec turns the policy off for its own page.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

test.use({ bypassCSP: true });

const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const A = ".dj-deck.dj-side-a";

const PROBE = `
class Rec extends AudioWorkletProcessor {
  constructor() { super(); this.on = false; this.buf = []; this.port.onmessage = (e) => { this.on = e.data === "on"; if (!this.on) { this.port.postMessage(this.buf); this.buf = []; } }; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (this.on) this.buf.push({ f: currentFrame, d: ch ? ch.slice() : new Float32Array(128) });
    return true;
  }
}
registerProcessor("dj-fx-rec", Rec);`;

async function open(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, JOB_ID)).toBeVisible();
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
  await row(page, JOB_ID).locator('.cat-deck-load[data-deck="A"]').click();
  await page.waitForFunction((job) => {
    const d = window.__dj.decksDebug()?.decks.A;
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, JOB_ID, { timeout: 20000 });
  await dj(page, ".dj-level-pro").click();
  await page.evaluate(async (src) => {
    const { mixer } = window.__dj.decksDebug();
    const c = mixer.ctx;
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "30";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await c.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
    const rec = new AudioWorkletNode(c, "dj-fx-rec", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
    mixer.masterNode().connect(rec);
    const sink = c.createGain();
    sink.gain.value = 0;
    rec.connect(sink).connect(c.destination);
    window.__rec = rec;
  }, PROBE);
}

/** Every stem's FX switch on: a new deck starts with every stem dry. */
async function fxOnEveryStem(page) {
  for (const p of ["vocals", "drums", "bass", "other"]) {
    const fx = dj(page, `${A} .dj-stem-fx[data-part="${p}"]`);
    await expect(fx).toHaveAttribute("aria-pressed", "false");
    await fx.click();
    await expect(fx).toHaveAttribute("aria-pressed", "true");
  }
}

const startRec = (page) => page.evaluate(() => window.__rec.port.postMessage("on"));
/** The recording since startRec: {t0 (context s), sr, x: number[]}. */
const stopRec = (page) => page.evaluate(() => new Promise((res) => {
  const c = window.__dj.decksDebug().mixer.ctx;
  window.__rec.port.onmessage = (e) => {
    const blocks = e.data;
    const x = new Float32Array(blocks.length * 128);
    blocks.forEach((b, i) => x.set(b.d, i * 128));
    res({ t0: blocks[0].f / c.sampleRate, sr: c.sampleRate, x: Array.from(x) });
  };
  window.__rec.port.postMessage("off");
}));

/** Power of `hz` in x[from, from + n) (Goertzel), as dB. */
function powerDb(x, sr, hz, from, n) {
  const w = (2 * Math.PI * hz) / sr;
  const k = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = from; i < from + n; i++) {
    const s0 = x[i] + k * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const p = (s1 * s1 + s2 * s2 - k * s1 * s2) / (n * n);
  return 10 * Math.log10(p + 1e-20);
}

/** RMS over consecutive 10 ms windows. */
function envelope(x, sr) {
  const n = Math.round(sr * 0.01);
  const out = [];
  for (let i = 0; i + n <= x.length; i += n) {
    let s = 0;
    for (let j = i; j < i + n; j++) s += x[j] * x[j];
    out.push(Math.sqrt(s / n));
  }
  return out;
}

const playA = (page) => page.evaluate(() => window.__dj.decksDebug().decks.A.engine.play({ from: 0.2 }));
const pauseA = (page) => page.evaluate(() => {
  const e = window.__dj.decksDebug().decks.A.engine;
  const c = window.__dj.decksDebug().mixer.ctx;
  e.pause();
  return c.currentTime;
});

test("the filter knob: left takes the highs down, right the lows, the middle is off", async ({ page }) => {
  await open(page);
  await playA(page);
  await page.waitForTimeout(400);
  const knob = dj(page, ".dj-mx-col.dj-side-a .dj-eq-ctl[data-filter]");
  const measure = async () => {
    await page.waitForTimeout(250);
    await startRec(page);
    await page.waitForTimeout(400);
    const r = await stopRec(page);
    const n = Math.round(r.sr * 0.3);
    return { low: powerDb(r.x, r.sr, 220, 0, n), high: powerDb(r.x, r.sr, 880, 0, n) };
  };
  const flat = await measure();
  // 16 steps left: -0.8, the low-pass near 400 Hz.
  await knob.focus();
  for (let i = 0; i < 16; i++) await knob.press("ArrowLeft");
  expect(await knob.getAttribute("aria-valuetext")).toMatch(/Low-pass at \d+ Hz/);
  const lp = await measure();
  // Double-click: back to the middle, off.
  await knob.dblclick();
  expect(await knob.getAttribute("aria-valuetext")).toBe("Off");
  const back = await measure();
  // 16 steps right: +0.8, the high-pass near 1.8 kHz.
  for (let i = 0; i < 16; i++) await knob.press("ArrowRight");
  expect(await knob.getAttribute("aria-valuetext")).toMatch(/High-pass at [\d.]+ kHz/);
  const hp = await measure();
  const note = (d) => test.info().annotations.push({ type: "measured", description: d });
  note(`880 Hz against 220 Hz: flat ${(flat.high - flat.low).toFixed(1)} dB, low-pass ${(lp.high - lp.low).toFixed(1)} dB, high-pass ${(hp.high - hp.low).toFixed(1)} dB, off again ${(back.high - back.low).toFixed(1)} dB`);
  // The low-pass: 880 Hz down against 220 Hz by more than 10 dB.
  expect((lp.high - lp.low) - (flat.high - flat.low)).toBeLessThan(-10);
  // Off again: as flat as before, within a decibel.
  expect(Math.abs(back.high - flat.high)).toBeLessThan(1);
  expect(Math.abs(back.low - flat.low)).toBeLessThan(1);
  // The high-pass: 220 Hz down against 880 Hz by more than 10 dB.
  expect((hp.low - hp.high) - (flat.low - flat.high)).toBeLessThan(-10);
  await pauseA(page);
});

// After the deck stops, the echo plays out: its level steps down by the
// feedback once a repeat. Where the steps fall is the repeat time.
async function echoSteps(page) {
  await playA(page);
  await page.waitForTimeout(1500);
  await startRec(page);
  await page.waitForTimeout(200);
  const stoppedAt = await pauseA(page);
  await page.waitForTimeout(1900);
  const r = await stopRec(page);
  const env = envelope(r.x, r.sr);
  // The steps: windows whose level is under 0.8 of the window before, past
  // the stop (the dry part going is the first big one).
  const from = Math.max(0, Math.floor((stoppedAt - r.t0) / 0.01));
  const steps = [];
  for (let i = from + 1; i < env.length; i++) {
    if (env[i - 1] > 1e-5 && env[i] < 0.8 * env[i - 1] && (!steps.length || i - steps.at(-1) > 10)) steps.push(i);
  }
  return steps.map((i) => i * 10);
}

test("the echo repeats on the beat, and follows the tempo when the speed fader moves", async ({ page }) => {
  await open(page);
  await dj(page, `${A} .dj-fx-pick[data-fx="echo"]`).click();
  await dj(page, `${A} .dj-fx-beat[data-fx-beats="1"]`).click();
  await fxOnEveryStem(page);
  await expect(dj(page, `${A} .dj-fx-summary`)).toHaveText("Echo on every stem");
  await dj(page, `${A} .dj-fx-on`).click();
  await expect(dj(page, `${A} .dj-fx-on`)).toHaveAttribute("aria-pressed", "true");
  let steps = await echoSteps(page);
  // The dry part stops, then a step every 500 ms (120 BPM, one beat).
  let gaps = steps.slice(1).map((s, i) => s - steps[i]);
  test.info().annotations.push({ type: "measured", description: `steps at 0%: ${gaps.join(", ")} ms` });
  expect(gaps.length).toBeGreaterThanOrEqual(2);
  for (const g of gaps.slice(0, 2)) expect(Math.abs(g - 500)).toBeLessThanOrEqual(20);

  // +4% on the speed fader: 124.8 BPM, a beat is 480.8 ms.
  await page.evaluate(() => {
    const s = document.querySelector("#djMode .dj-deck.dj-side-a .dj-fader-tall");
    s.value = "4";
    s.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(300);
  steps = await echoSteps(page);
  gaps = steps.slice(1).map((s, i) => s - steps[i]);
  test.info().annotations.push({ type: "measured", description: `steps at +4%: ${gaps.join(", ")} ms` });
  expect(gaps.length).toBeGreaterThanOrEqual(2);
  for (const g of gaps.slice(0, 2)) expect(Math.abs(g - 480.8)).toBeLessThanOrEqual(20);
});

test("the effect on Vocals only: the echo's tail is the vocals, the drums stay dry", async ({ page }) => {
  await open(page);
  await dj(page, `${A} .dj-fx-beat[data-fx-beats="1"]`).click();
  await dj(page, `${A} .dj-fx-on`).click();
  // Every stem starts dry; FX on for the vocals only.
  await expect(dj(page, `${A} .dj-fx-summary`)).toHaveText("Echo on no stem");
  expect(await page.evaluate(() => window.__dj.decksDebug().decks.A.engine.fxParts())).toEqual({ vocals: "dry", drums: "dry", bass: "dry", other: "dry" });
  for (const p of ["vocals", "drums", "bass", "other"]) {
    await expect(dj(page, `${A} .dj-stem-fx[data-part="${p}"]`)).toHaveAttribute("aria-pressed", "false");
  }
  await dj(page, `${A} .dj-stem-fx[data-part="vocals"]`).click();
  await expect(dj(page, `${A} .dj-stem-fx[data-part="vocals"]`)).toHaveAttribute("aria-pressed", "true");
  await expect(dj(page, `${A} .dj-fx-summary`)).toHaveText("Echo on Vocals");
  expect(await page.evaluate(() => window.__dj.decksDebug().decks.A.engine.fxParts())).toEqual({ vocals: "fx", drums: "dry", bass: "dry", other: "dry" });
  await playA(page);
  await page.waitForTimeout(1200);
  await startRec(page);
  await page.waitForTimeout(300);
  const stoppedAt = await pauseA(page);
  await page.waitForTimeout(900);
  const r = await stopRec(page);
  const at = (sec) => Math.round((sec - r.t0) * r.sr);
  const n = Math.round(r.sr * 0.2);
  // Playing: all four parts.
  const playing = { vocals: powerDb(r.x, r.sr, 220, 0, n), drums: powerDb(r.x, r.sr, 440, 0, n) };
  expect(playing.drums - playing.vocals).toBeGreaterThan(-10);
  // The tail, 100 ms after the stop: the echo of the vocals only.
  const s = at(stoppedAt + 0.1);
  const tail = { vocals: powerDb(r.x, r.sr, 220, s, n), drums: powerDb(r.x, r.sr, 440, s, n), bass: powerDb(r.x, r.sr, 660, s, n) };
  test.info().annotations.push({ type: "measured", description: `playing: drums ${(playing.drums - playing.vocals).toFixed(1)} dB against vocals; tail: vocals ${(tail.vocals - playing.vocals).toFixed(1)} dB from playing, drums ${(tail.drums - tail.vocals).toFixed(1)} dB and bass ${(tail.bass - tail.vocals).toFixed(1)} dB against the vocals` });
  expect(tail.vocals).toBeGreaterThan(playing.vocals - 20);
  expect(tail.drums - tail.vocals).toBeLessThan(-35);
  expect(tail.bass - tail.vocals).toBeLessThan(-35);
});

test("On: a click leaves the effect on, a hold uses it only while held", async ({ page }) => {
  await open(page);
  const on = dj(page, `${A} .dj-fx-on`);
  const state = () => page.evaluate(() => window.__dj.decksDebug().mixer.fxState("A").on);
  // A click: on, and on after the release.
  await on.click();
  await expect(on).toHaveAttribute("aria-pressed", "true");
  expect(await state()).toBe(true);
  // Another click: off.
  await on.click();
  await expect(on).toHaveAttribute("aria-pressed", "false");
  expect(await state()).toBe(false);
  // A hold of 600 ms: on while held, off when let go.
  const box = await on.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(on).toHaveAttribute("aria-pressed", "true");
  expect(await state()).toBe(true);
  await page.waitForTimeout(600);
  await page.mouse.up();
  await expect(on).toHaveAttribute("aria-pressed", "false");
  expect(await state()).toBe(false);
  // Dry/wet goes back to the echo's own default (0.425) on a double-click.
  const fxWet = () => page.evaluate(() => window.__dj.decksDebug().mixer.fxState("A").settings.echo.wet);
  const wet = dj(page, `${A} .dj-eq-ctl[data-fx-wet]`);
  await wet.focus();
  await wet.press("End");
  expect(await wet.getAttribute("aria-valuetext")).toBe("100%");
  expect(await fxWet()).toBe(1);
  await wet.dblclick();
  expect(await wet.getAttribute("aria-valuetext")).toBe("43%");
  expect(await fxWet()).toBe(0.425);
});

/** Set the effect's second control (Feedback or Decay) as a drag does, and let it go. */
const setSecond = (page, v) => page.evaluate((x) => {
  const s = document.querySelector("#djMode .dj-deck.dj-side-a .dj-fx-second");
  s.value = String(x);
  s.dispatchEvent(new Event("input", { bubbles: true }));
  s.dispatchEvent(new Event("change", { bubbles: true }));
}, v);

/** RMS of x[from, from + n) as dB. */
function rmsDb(x, from, n) {
  let s = 0;
  for (let i = from; i < from + n; i++) s += x[i] * x[i];
  return 10 * Math.log10(s / n + 1e-20);
}

// After the deck stops, the echo's line holds the last beat and each pass
// round it is the one before times the feedback: the second beat after the
// stop is the first times the feedback. Echo on 1 beat, 500 ms at 120 BPM.
async function echoFall(page) {
  await playA(page);
  await page.waitForTimeout(1500);
  await startRec(page);
  await page.waitForTimeout(200);
  const stoppedAt = await pauseA(page);
  await page.waitForTimeout(1300);
  const r = await stopRec(page);
  const at = (sec) => Math.round((sec - r.t0) * r.sr);
  const n = Math.round(r.sr * 0.3);
  return rmsDb(r.x, at(stoppedAt + 0.6), n) - rmsDb(r.x, at(stoppedAt + 0.1), n);
}

test("Feedback: the echo's repeats fall by the feedback, so more Feedback rings longer", async ({ page }) => {
  await open(page);
  const second = dj(page, `${A} .dj-fx-second`);
  await dj(page, `${A} .dj-fx-beat[data-fx-beats="1"]`).click();
  await expect(second).toHaveAttribute("data-second", "fb");
  await expect(dj(page, `${A} .dj-fx-second-cap`)).toHaveText("Feedback");
  // The slider stops at 0.8, short of a runaway (djFx.FX_FEEDBACK_MAX).
  await expect(second).toHaveAttribute("max", "0.8");
  await setSecond(page, 0.2);
  await expect(second).toHaveAttribute("aria-valuetext", "20%");
  await fxOnEveryStem(page);
  await dj(page, `${A} .dj-fx-on`).click();
  const low = await echoFall(page);
  await setSecond(page, 0.7);
  await expect(second).toHaveAttribute("aria-valuetext", "70%");
  expect(await page.evaluate(() => window.__dj.decksDebug().mixer.fxState("A").settings.echo.fb)).toBe(0.7);
  const high = await echoFall(page);
  test.info().annotations.push({ type: "measured", description: `one repeat to the next: ${low.toFixed(1)} dB at 20%, ${high.toFixed(1)} dB at 70% (the ratios are -14.0 and -3.1 dB)` });
  // 0.7 against 0.2 is 10.9 dB a repeat.
  expect(high - low).toBeGreaterThan(7);
  expect(high).toBeLessThan(0);
});

test("Decay: the reverb rings longer at a higher Decay, and the second control says so", async ({ page }) => {
  await open(page);
  const second = dj(page, `${A} .dj-fx-second`);
  const on = dj(page, `${A} .dj-fx-on`);
  await dj(page, `${A} .dj-fx-pick[data-fx="reverb"]`).click();
  await dj(page, `${A} .dj-fx-beat[data-fx-beats="1"]`).click();
  await expect(second).toHaveAttribute("data-second", "decay");
  await expect(dj(page, `${A} .dj-fx-second-cap`)).toHaveText("Decay");
  await fxOnEveryStem(page);
  // The tail 600 ms after the stop, against the tail 100 ms after it.
  const tail = async () => {
    await on.click();
    await expect(on).toHaveAttribute("aria-pressed", "true");
    await playA(page);
    await page.waitForTimeout(1500);
    await startRec(page);
    await page.waitForTimeout(200);
    const stoppedAt = await pauseA(page);
    await page.waitForTimeout(1000);
    const r = await stopRec(page);
    await on.click();
    await expect(on).toHaveAttribute("aria-pressed", "false");
    // The old tail goes before the next one is measured.
    await page.waitForTimeout(1500);
    const at = (sec) => Math.round((sec - r.t0) * r.sr);
    const n = Math.round(r.sr * 0.1);
    return rmsDb(r.x, at(stoppedAt + 0.6), n) - rmsDb(r.x, at(stoppedAt + 0.1), n);
  };
  // Decay 0: one beat of ring (0.5 s at 1 beat); 0.75: eight beats (4 s).
  await setSecond(page, 0);
  await expect(second).toHaveAttribute("aria-valuetext", /0[.,]5/);
  const short = await tail();
  await setSecond(page, 0.75);
  await expect(second).toHaveAttribute("aria-valuetext", /4[.,]0/);
  const long = await tail();
  test.info().annotations.push({ type: "measured", description: `tail from 100 to 600 ms after the stop: ${short.toFixed(1)} dB at Decay 0, ${long.toFixed(1)} dB at 0.75` });
  // An RT60 of 0.5 s falls 60 dB in 500 ms; one of 4 s about 7.5 dB.
  expect(long - short).toBeGreaterThan(20);
});
