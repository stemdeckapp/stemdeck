// Faster than 1x, the Studio feeds its stretch worklet what it consumes (#1141).
//
// A worklet is handed 128 frames a quantum. The Studio read its sources at
// 1x, so above 1x the tempo stage ran dry: measured in Chromium at 1.08x,
// 7.4% of the output was zeros, and offline a third at 1.5x, with the song
// itself moving at 1x under the playhead. Above 1x the sources are now read
// at the rate and the worklet's `feed` is set to it; at 1x and below nothing
// changes. tests/js/studio-feed.test.mjs measures the processor offline;
// this checks the engine wires it so in a real browser, and counts the
// zeros the worklet puts out while the fixture's tone plays.

import { test, expect } from "@playwright/test";
import { openStudio } from "./helpers.mjs";

async function watchStretch(page) {
  await page.addInitScript(() => {
    window.__stretch = { nodes: [], taps: [], sourceRates: [] };
    const Native = window.AudioWorkletNode;
    window.AudioWorkletNode = class extends Native {
      constructor(ctx, name, ...rest) {
        super(ctx, name, ...rest);
        if (name !== "soundtouch-processor") return;
        window.__stretch.nodes.push(this);
        // A tap on the worklet's own output, ahead of every master stage.
        const tap = ctx.createAnalyser();
        tap.fftSize = 32768;
        super.connect(tap);
        window.__stretch.taps.push(tap);
      }
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      // Stems are long; a click voice is a few milliseconds.
      if (this.buffer && this.buffer.duration > 1) window.__stretch.sourceRates.push(this.playbackRate.value);
      return start.apply(this, args);
    };
  });
}

async function playAt(page, speed) {
  await page.locator("#t-speed-input").fill(speed);
  await page.locator("#t-speed-input").press("Enter");
  await page.locator("#t-play").click();
}

// Exact zeros in the last 32768 frames the worklet put out (about 0.7 s).
const zeroShare = (page) => page.evaluate(() => {
  const tap = window.__stretch.taps.at(-1);
  const buf = new Float32Array(tap.fftSize);
  tap.getFloatTimeDomainData(buf);
  let z = 0;
  for (const v of buf) if (v === 0) z++;
  return z / buf.length;
});

test("at 1.5x the sources are read at 1.5x and the worklet is fed at 1.5x, with no gaps", async ({ page }) => {
  await watchStretch(page);
  await openStudio(page);
  await playAt(page, "1.50");

  await expect.poll(() => page.evaluate(() => window.__stretch.sourceRates.length), { timeout: 10000 }).toBeGreaterThan(0);
  const rates = await page.evaluate(() => window.__stretch.sourceRates);
  expect(rates.every((r) => Math.abs(r - 1.5) < 1e-6)).toBe(true);
  expect(await page.evaluate(() => window.__stretch.nodes.at(-1).parameters.get("feed").value)).toBeCloseTo(1.5, 5);

  // Past the priming (under 0.3 s), well inside the six second fixture.
  await page.waitForTimeout(1500);
  // Before the fix a third of these were zeros.
  expect(await zeroShare(page)).toBeLessThan(0.001);
});

test("at 0.75x nothing changed: the sources at 1x and the feed at exactly 1", async ({ page }) => {
  await watchStretch(page);
  await openStudio(page);
  await playAt(page, "0.75");

  await expect.poll(() => page.evaluate(() => window.__stretch.sourceRates.length), { timeout: 10000 }).toBeGreaterThan(0);
  const rates = await page.evaluate(() => window.__stretch.sourceRates);
  expect(rates.every((r) => r === 1)).toBe(true);
  expect(await page.evaluate(() => window.__stretch.nodes.at(-1).parameters.get("feed").value)).toBe(1);
});
