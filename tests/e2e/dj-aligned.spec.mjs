// The golden ring on both platters, and the bar's "Beats lined up", while the
// two decks' beats are really matched (static/js/dj/djDecks.js paintAligned,
// djModel.beatMatch): both decks playing, both with a beat grid, the tempos
// within 0.1 BPM (off only past 0.2, half and double time counting) and the
// phase meter's reading within 10 ms (off only past 15). A paused deck never
// counts: the bar then compares the tempos only. The ring fades its opacity
// only, and not at all with reduced motion.
//
// Both fixture songs are 120 BPM on their grids, a beat every 0.5 s; the
// speed faders move them.

import { test, expect } from "@playwright/test";
import { JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const dj = (page, sel) => page.locator(`#djMode ${sel}`);
const row = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();
const ev = (page, fn, arg) => page.evaluate(fn, arg);

async function openWithBoth(page, ids = [JOB_ID, MP3_JOB_ID]) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(row(page, JOB_ID)).toBeVisible();
  await page.evaluate(async () => {
    window.__dj = await import("/js/dj/dj.js");
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "15";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  for (const [L, id] of [["A", ids[0]], ["B", ids[1]]]) {
    await row(page, id).locator(`.cat-deck-load[data-deck="${L}"]`).click();
    await page.waitForFunction(([deck, job]) => {
      const d = window.__dj.decksDebug()?.decks[deck];
      return !!d && d.track?.id === job && !d.loading && !d.error && !!d.grid;
    }, [L, id], { timeout: 20000 });
  }
}

const setSpeed = (page, L, pct) => ev(page, ([deck, v]) => {
  const s = document.querySelector(`#djMode .dj-deck.dj-side-${deck} .dj-fader-tall`);
  s.value = String(v);
  s.dispatchEvent(new Event("input", { bubbles: true }));
}, [L.toLowerCase(), pct]);

/** Put a deck at an exact speed (a tenth of a percent is the fader's step), as the lock does. */
const setPct = (page, L, pct) => ev(page, ([deck, v]) => {
  const dbg = window.__dj.decksDebug();
  dbg.decks[deck].pct = v;
  dbg.decks[deck].engine.setRate(1 + v / 100);
  dbg.change("volume");
}, [L, pct]);

/** Both decks started on the same context time: A from `a`, B from `b` (song seconds). */
const playBoth = (page, a, b) => ev(page, ([fa, fb]) => {
  const d = window.__dj.decksDebug().decks;
  for (const x of [d.A, d.B]) if (x.engine.isPlaying()) x.engine.pause();
  const at = d.A.engine.earliest() + 0.1;
  d.A.engine.play({ from: fa, at });
  d.B.engine.play({ from: fb, at });
}, [a, b]);

const rings = (page) => ev(page, () => [...document.querySelectorAll("#djMode .dj-platter")].map((p) => p.classList.contains("is-aligned")));
const bar = (page) => ev(page, () => document.querySelector("#djMode .dj-ov-status").textContent.trim());
const shown = (page) => ev(page, () => [...document.querySelectorAll("#djMode .dj-deck-bpm")].map((n) => n.textContent));

test.describe("DJ Mode's golden ring", () => {
  test("the same song on both decks, one paused seconds away: no ring and no Beats lined up", async ({ page }) => {
    // The maintainer's screenshot: one song on both decks at the same tempo,
    // A playing, B paused 6 s from it. The ring and "Beats lined up" showed.
    await openWithBoth(page, [JOB_ID, JOB_ID]);
    await ev(page, () => {
      const d = window.__dj.decksDebug().decks;
      d.B.engine.seek(4.3);
      d.A.engine.play({ from: 0.2 });
    });
    await page.waitForTimeout(800);
    expect(await rings(page)).toEqual([false, false]);
    expect(await ev(page, () => window.__dj.decksDebug().aligned())).toBe(false);
    // The tempos only: no word on the beats while a deck is paused.
    expect(await bar(page)).toContain("Same tempo, 120 BPM");
    expect(await bar(page)).not.toContain("lined up");
    // The phase meter is not shown with a deck paused.
    await expect(dj(page, ".dj-phase")).toBeHidden();
    // Played in step, both from the same place: the ring and Beats lined up.
    await playBoth(page, 1.0, 1.0);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    await expect.poll(() => bar(page)).toContain("Beats lined up");
    // B paused again: off at once, and the bar back to the tempos.
    await ev(page, () => window.__dj.decksDebug().decks.B.engine.pause());
    await expect.poll(() => rings(page)).toEqual([false, false]);
    await expect.poll(() => bar(page)).toContain("Same tempo, 120 BPM");
  });

  test("the tempos matched but the beats apart: no ring until Match beat puts them in step", async ({ page }) => {
    await openWithBoth(page);
    // Stopped: no ring, the tempos compared.
    await page.waitForTimeout(300);
    expect(await rings(page)).toEqual([false, false]);
    expect(await bar(page)).toContain("Same tempo, 120 BPM");
    // Both playing 0.2 s apart in a 0.5 s beat: 200 ms out of phase.
    await playBoth(page, 1.0, 1.2);
    await page.waitForTimeout(800);
    expect(await rings(page)).toEqual([false, false]);
    expect(await bar(page)).toContain("Beats not lined up");
    expect(await bar(page)).toContain("Both decks at 120 BPM");
    // Match beat on B, both playing: B jumps onto A's beat, and both rings come on.
    await dj(page, ".dj-deck.dj-side-b .dj-pad-sync").click();
    await expect.poll(() => rings(page)).toEqual([true, true]);
    await expect.poll(() => bar(page)).toContain("Beats lined up");
    // It fades: opacity only, over 300 ms, on its own layer.
    const style = await ev(page, () => {
      const r = getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter-ring"));
      return { property: r.transitionProperty, duration: r.transitionDuration, willChange: r.willChange };
    });
    expect(style).toEqual({ property: "opacity", duration: "0.3s", willChange: "opacity" });
    await expect.poll(() => ev(page, () => getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-b .dj-platter-ring")).opacity)).toBe("1");
  });

  test("Match beat leaves B following A, and B's own fader takes it back until Match beat again", async ({ page }) => {
    // Its own test, started near the song's start: the fixture songs are 6 s
    // long, a deck that reaches the end stops playing, and a stopped deck
    // never wears the ring. This was the second half of the test above,
    // started from 1.0 s with 5 s of song left, and the whole sequence took
    // 3 to 5 s, so on a slow runner A (at +4%) ended before the last Match
    // beat and the ring could not come back (#1269).
    await openWithBoth(page);
    await playBoth(page, 0.2, 0.4);
    await dj(page, ".dj-deck.dj-side-b .dj-pad-sync").click();
    await expect.poll(() => rings(page)).toEqual([true, true]);
    // Match beat leaves B following A (djDecks.js setSpeed: "a deck following
    // it keeps following"): A at +4% takes B with it, still in step.
    await setSpeed(page, "A", 4);
    await expect.poll(() => shown(page)).toEqual(["124.8", "124.8"]);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    // B's own fader takes B back from A: the tempos apart, off; Match beat on
    // B: in tempo and in step again.
    await setSpeed(page, "B", -4);
    await expect.poll(() => rings(page)).toEqual([false, false]);
    expect(await shown(page)).toEqual(["124.8", "115.2"]);
    // Both still playing with song left, or the ring is off for a reason
    // that is not the one under test.
    expect(await ev(page, () => {
      const d = window.__dj.decksDebug().decks;
      return [d.A, d.B].map((x) => x.engine.isPlaying() && x.engine.getDuration() - x.engine.getPosition() > 1);
    })).toEqual([true, true]);
    await dj(page, ".dj-deck.dj-side-b .dj-pad-sync").click();
    await expect.poll(() => rings(page)).toEqual([true, true]);
    await expect.poll(() => shown(page)).toEqual(["124.8", "124.8"]);
  });

  test("the tempo keeps its 0.1 on and 0.2 off while in step, and the speed fader dragged through never makes it blink", async ({ page }) => {
    await openWithBoth(page);
    await playBoth(page, 1.0, 1.0);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    // A tenth of a percent is 0.12 BPM. The beats drift apart by the speed
    // difference times the time, 1.5 ms a second at 0.125%: well inside 10 ms.
    // The first change usually lands before the start playBoth planned 0.1 s
    // ahead; the start keeps its time (the test below), or B was ahead by
    // what was left of that 0.1 s and the ring stayed off (#1210).
    await setPct(page, "B", 0.3);
    await expect.poll(() => rings(page)).toEqual([false, false]);
    // 120.15: 0.15 apart after being off, so it stays off.
    await setPct(page, "B", 0.125);
    await page.waitForTimeout(400);
    expect(await rings(page)).toEqual([false, false]);
    // And 0.1 apart turns it on; 0.15 then keeps it on; past 0.2: off.
    await setPct(page, "B", 0.08);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    await setPct(page, "B", 0.125);
    await page.waitForTimeout(300);
    expect(await rings(page)).toEqual([true, true]);
    await setPct(page, "B", 0.2);
    await expect.poll(() => rings(page)).toEqual([false, false]);
    await setPct(page, "B", 0);
    await playBoth(page, 1.0, 1.0);
    await expect.poll(() => rings(page)).toEqual([true, true]);

    // A drag through the match, a tenth of a percent at a time, both ways, in
    // one go (the phase does not move under it): the ring changes as often
    // as the tempo rule says, never more.
    const flips = await ev(page, () => {
      const s = document.querySelector("#djMode .dj-deck.dj-side-a .dj-fader-tall");
      const p = document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter");
      let last = p.classList.contains("is-aligned");
      const n = [];
      const steps = [];
      for (let v = -1; v <= 1.0001; v += 0.1) steps.push(v);
      for (let v = 1; v >= -1.0001; v -= 0.1) steps.push(v);
      for (const v of steps) {
        s.value = v.toFixed(1);
        s.dispatchEvent(new Event("input", { bubbles: true }));
        const now = p.classList.contains("is-aligned");
        if (now !== last) n.push(`${now ? "on" : "off"}@${(Math.abs(v) < 1e-9 ? 0 : v).toFixed(1)}`);
        last = now;
      }
      return n;
    });
    // From aligned at 0%: off at -1.0% (the first step), on only at 0.0%
    // (0.12 away is not close enough), off only at 0.2% (0.24 away; 0.12
    // keeps it), and the same on the way back.
    expect(flips).toEqual(["off@-1.0", "on@0.0", "off@0.2", "on@0.0", "off@-0.2"]);
  });

  test("a speed change or a loop before a planned start keeps the start where it was planned", async ({ page }) => {
    // #1210: a start planned ahead (Auto-mix waits up to a bar for the
    // other deck's downbeat) took a speed change or a loop made before it
    // as a start of its own, at the change: early, by the time left to the
    // start. Both changes here land 0.6 s before B's start, so the old code
    // started B that much early (less the pre-feed on the Signalsmith
    // stage), on every run: a beat and 60 to 100 ms off A's, which it left
    // to start on time.
    await openWithBoth(page);
    const r = await ev(page, () => {
      const dbg = window.__dj.decksDebug();
      const d = dbg.decks;
      for (const x of [d.A, d.B]) if (x.engine.isPlaying()) x.engine.pause();
      const at = d.A.engine.earliest() + 0.6;
      d.A.engine.play({ from: 1.0, at });
      d.B.engine.play({ from: 1.0, at });
      // Where B is heard at a context time after the start is heard, as planned.
      const C = at + 0.6;
      const planned = d.B.engine.heardAt(C);
      // B 0.08% faster (0.096 BPM, inside the ring's 0.1)...
      d.B.pct = 0.08;
      d.B.engine.setRate(1.0008);
      dbg.change("volume");
      const afterSpeed = d.B.engine.heardAt(C);
      // ...and a loop of four beats round its start.
      d.B.engine.setLoop({ start: 1.0, end: 3.0 });
      return { C, ahead: at - d.B.engine.earliest(), planned, afterSpeed, afterLoop: d.B.engine.heardAt(C) };
    });
    // The changes came before the start, with room to spare.
    expect(r.ahead).toBeGreaterThan(0.3);
    // B gains 0.08% of the time it has played by C: under 0.5 ms of song.
    expect(Math.abs(r.afterSpeed - r.planned)).toBeLessThan(0.001);
    // The loop starts where B does, so at C it changes nothing.
    expect(Math.abs(r.afterLoop - r.afterSpeed)).toBeLessThan(1e-6);
    // Once both are heard (before that both read their start, 1.0, and
    // agree whatever happened): started with A, 0.096 BPM apart, in step,
    // so the ring comes on. B started early stayed off.
    await page.waitForFunction((C) => window.__dj.decksDebug().decks.B.engine.earliest() > C, r.C);
    await expect.poll(() => rings(page)).toEqual([true, true]);
  });

  test("double time counts: 120 against the same grid at half speed, in step", async ({ page }) => {
    await openWithBoth(page);
    // 120 against 60: B at -50% cannot be reached by its fader, so set as the lock would.
    await setPct(page, "B", -50);
    await playBoth(page, 1.0, 1.0);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    // It holds through a whole beat of B's (both of A's beats in it), not
    // only on every other one of A's.
    const seen = await ev(page, async () => {
      const p = document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter");
      const out = [];
      for (let i = 0; i < 12; i++) { out.push(p.classList.contains("is-aligned")); await new Promise((r) => setTimeout(r, 100)); }
      return out;
    });
    expect(seen.every(Boolean)).toBe(true);
  });

  test("with reduced motion the ring still shows, without the fade", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openWithBoth(page);
    await playBoth(page, 1.0, 1.0);
    await expect.poll(() => rings(page)).toEqual([true, true]);
    const r = await ev(page, () => {
      const s = getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter-ring"));
      return { opacity: s.opacity, duration: s.transitionDuration };
    });
    expect(r.opacity).toBe("1");
    // variables.css takes every transition to 0.001 ms under reduced motion.
    expect(parseFloat(r.duration)).toBeLessThan(0.001);
  });
});
