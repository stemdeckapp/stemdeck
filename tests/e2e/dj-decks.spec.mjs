// DJ Mode's Decks (static/js/dj/): two decks playing real songs through one
// mixer, against the fixture songs. The fixture is 6 seconds long, 120 BPM on
// its grid, and each stem is one steady tone (vocals 220 Hz, drums 440, bass
// 660, other 880), which is what lets these measure rather than look: the key
// at 1.08x is a frequency, an EQ kill is a level, a loop is positions.
//
// What the 6 second fixture cannot show, and so is not claimed here: chunks
// streamed across minutes, the memory of two long songs, and a phase lock
// holding against a drummer's tempo. Those were measured by hand on real
// songs (see the commit that made the decks real).
//
// Every spec leaves the server's lists and cue points as it found them.

import { test, expect } from "@playwright/test";
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
const ev = (page, fn, arg) => page.evaluate(fn, arg);
const dj = (page, sel) => page.locator(`#djMode ${sel}`);

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  await expect(dj(page, ".dj-songs-table tbody tr").first()).toBeVisible();
  await exposeDj(page);
  // Quiet: the master at 0.22 on its fader is a gain of 0.048.
  await ev(page, () => {
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "22";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Every song, the ones on a deck included.
  await dj(page, ".dj-show-all").click();
}

// The DJ module on window, so a wait can read it synchronously:
// waitForFunction does not await a predicate's promise, and a promise is
// truthy, so an async predicate passes at once.
async function exposeDj(page) {
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
}

async function load(page, L, id) {
  await dj(page, `.dj-songs-table tbody tr[data-id="${id}"] .dj-load-btn[data-deck="${L}"]`).click();
  await page.waitForFunction(([deck, job]) => {
    const d = window.__dj.decksDebug()?.decks[deck];
    return !!d && d.track?.id === job && !d.loading && !d.error && d.engine.getDuration() > 0;
  }, [L, id], { timeout: 20000 });
}

const deckState = (page, L) => ev(page, async (deck) => {
  const d = (await import("/js/dj/dj.js")).decksDebug().decks[deck];
  return { pos: d.engine.getPosition(), rate: d.engine.getRate(), playing: d.engine.isPlaying(), loop: d.loop, lock: d.lock, pct: d.pct, cues: d.cues };
}, L);

const masterGain = (page) => ev(page, async () => (await import("/js/dj/dj.js")).decksDebug().mixer.masterNode().gain.value);

/** Average magnitudes (linear) at `freqs` on the master over `ms`. */
const levelsAt = (page, freqs, ms = 900) => ev(page, async ([fs, dur]) => {
  const { mixer } = (await import("/js/dj/dj.js")).decksDebug();
  const ctx = mixer.ctx;
  const an = ctx.createAnalyser();
  an.fftSize = 16384;
  an.smoothingTimeConstant = 0;
  mixer.masterNode().connect(an);
  const buf = new Float32Array(an.frequencyBinCount);
  const acc = fs.map(() => 0);
  let n = 0;
  // The analyser's window (16384 samples, 371 ms at 44.1 kHz) and the
  // deck's latency (about 190 ms) still hold what played before the change
  // being measured: start reading after both have passed.
  await new Promise((r) => setTimeout(r, 700));
  const t0 = performance.now();
  while (performance.now() - t0 < dur) {
    an.getFloatFrequencyData(buf);
    fs.forEach((f, k) => {
      const i = Math.round(f / (ctx.sampleRate / an.fftSize));
      acc[k] += Math.max(...[buf[i - 1], buf[i], buf[i + 1]].map((db) => 10 ** (db / 20)));
    });
    n++;
    await new Promise((r) => setTimeout(r, 50));
  }
  mixer.masterNode().disconnect(an);
  return acc.map((a) => 20 * Math.log10(a / n + 1e-12));
}, [freqs, ms]);

/** The strongest frequency on the master between lo and hi Hz, refined between bins. */
const peakHz = (page, lo, hi) => ev(page, async ([a, b]) => {
  const { mixer } = (await import("/js/dj/dj.js")).decksDebug();
  const ctx = mixer.ctx;
  const an = ctx.createAnalyser();
  an.fftSize = 32768;
  an.smoothingTimeConstant = 0;
  mixer.masterNode().connect(an);
  await new Promise((r) => setTimeout(r, 900));
  const buf = new Float32Array(an.frequencyBinCount);
  an.getFloatFrequencyData(buf);
  mixer.masterNode().disconnect(an);
  const bin = ctx.sampleRate / an.fftSize;
  let best = -Infinity;
  let at = 0;
  for (let i = Math.floor(a / bin); i <= Math.ceil(b / bin); i++) if (buf[i] > best) { best = buf[i]; at = i; }
  const [l, c, r] = [buf[at - 1], buf[at], buf[at + 1]];
  return (at + (l - r) / (2 * (l - 2 * c + r))) * bin;
}, [lo, hi]);

const setSpeed = (page, L, pct) => ev(page, ([deck, v]) => {
  const s = document.querySelector(`#djMode .dj-deck.dj-side-${deck} .dj-fader-tall`);
  s.value = String(v);
  s.dispatchEvent(new Event("input", { bubbles: true }));
}, [L.toLowerCase(), pct]);

const seekDeck = (page, L, sec) => ev(page, async ([deck, s]) => {
  (await import("/js/dj/dj.js")).decksDebug().decks[deck].engine.seek(s);
}, [L, sec]);

test.describe("DJ Mode decks", () => {
  test("opens on Decks; Playlist and Timeline are tagged Preview, and the transition editor is gone", async ({ page }) => {
    await openDj(page);
    const tabs = await dj(page, ".dj-tab").evaluateAll((bs) => bs.map((b) => [b.dataset.view, !!b.querySelector(".dj-tab-tag")]));
    expect(tabs).toEqual([["decks", false], ["playlist", true], ["timeline", true]]);
    await expect(dj(page, '.dj-tab[data-view="decks"]')).toHaveAttribute("aria-selected", "true");
    // The Decks list the library's real songs only.
    const ids = await dj(page, ".dj-songs-table tbody tr").evaluateAll((rs) => rs.map((r) => r.dataset.id).sort());
    expect(ids).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID].sort());
  });

  test("a WAV song and an MP3 song load and play; Cue goes back to the start", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await load(page, "B", MP3_JOB_ID);
    expect(await masterGain(page)).toBeLessThanOrEqual(0.05);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-deck.dj-side-b .dj-pad-play").click();
    await page.waitForTimeout(1200);
    const a = await deckState(page, "A");
    const b = await deckState(page, "B");
    expect(a.playing && b.playing).toBe(true);
    expect(a.pos).toBeGreaterThan(0.5);
    expect(b.pos).toBeGreaterThan(0.5);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-pad-play")).toHaveAttribute("aria-pressed", "true");
    await dj(page, ".dj-deck.dj-side-a .dj-pad-cue").click();
    const after = await deckState(page, "A");
    expect(after.playing).toBe(false);
    expect(after.pos).toBe(0);
  });

  test("the speed fader keeps the key: a 220 Hz tone stays at 220 Hz at 1.08x", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await ev(page, () => {
      const x = document.querySelector("#djMode .dj-xf-input");
      x.value = "-100";
      x.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // Only the vocals' 220 Hz tone.
    for (const p of ["drums", "bass", "other"]) await dj(page, `.dj-deck.dj-side-a .dj-stem-${p}`).click();
    await setSpeed(page, "A", 8);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForTimeout(400);
    const fast = await peakHz(page, 150, 300);
    expect((await deckState(page, "A")).rate).toBeCloseTo(1.08, 5);
    // Read at 1.08x without the key kept, it would be 237.6 Hz.
    expect(Math.abs(fast - 220)).toBeLessThan(2);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-deck-bpm")).toHaveText("129.6");
  });

  test("EQ kills a band, parts mute, and the crossfader blends", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-level-pro").click();
    await ev(page, () => {
      const x = document.querySelector("#djMode .dj-xf-input");
      x.value = "-100";
      x.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    const [v0, d0, b0, o0] = await levelsAt(page, [220, 440, 660, 880]);
    // Middle all the way down: the 660 and 880 Hz tones go (the crossovers
    // are 250 Hz and 4 kHz).
    await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="mid"]').press("Home");
    await expect(dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="mid"]')).toHaveAttribute("aria-valuetext", "Off");
    await seekDeck(page, "A", 0.5);
    const [, , b1, o1] = await levelsAt(page, [220, 440, 660, 880]);
    expect(b0 - b1).toBeGreaterThan(25);
    expect(o0 - o1).toBeGreaterThan(25);
    await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="mid"]').press("0");
    // Bass all the way down: the 220 Hz tone, just under the 250 Hz
    // crossover, drops; the 880 Hz tone does not move.
    await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="bass"]').press("Home");
    await seekDeck(page, "A", 0.5);
    const [v2, , , o2] = await levelsAt(page, [220, 440, 660, 880]);
    expect(v0 - v2).toBeGreaterThan(5);
    expect(Math.abs(o0 - o2)).toBeLessThan(1);
    await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="bass"]').press("0");
    // Drums off: their 440 Hz tone goes.
    await dj(page, ".dj-deck.dj-side-a .dj-stem-drums").click();
    await seekDeck(page, "A", 0.5);
    const [, d2] = await levelsAt(page, [220, 440]);
    expect(d0 - d2).toBeGreaterThan(30);
    // The crossfader all the way to B: deck A is not heard.
    await ev(page, () => {
      const x = document.querySelector("#djMode .dj-xf-input");
      x.value = "100";
      x.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await seekDeck(page, "A", 0.5);
    const [v3] = await levelsAt(page, [220]);
    expect(v0 - v3).toBeGreaterThan(40);
  });

  test("each deck strip draws one waveform per part in its Studio colour, and a part switched off faint", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    // The peaks arrive after the song: wait for the strip to have drawn them.
    const read = () => ev(page, async () => {
      const { waveRows, partsOf } = await import("/js/dj/djWave.js");
      const { STEM_COLORS } = await import("/js/constants.js");
      const { decks } = (await import("/js/dj/dj.js")).decksDebug();
      const d = decks.A;
      const c = document.querySelector("#djMode .dj-ov-row.dj-side-a .dj-ov-canvas");
      const dpr = c.width / c.clientWidth;
      const rows = waveRows(["vocals", "drums", "bass", "other"], partsOf(d.track.files.map((f) => f.name)), d.parts, c.clientHeight, 4);
      const g = c.getContext("2d");
      const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
      return rows.map((r) => {
        // Right of the playhead (the middle): still to come, so in colour.
        const y = Math.round(r.mid * dpr);
        const x0 = Math.round(c.width * 0.55);
        const px = g.getImageData(x0, y, Math.round(c.width * 0.4), 1).data;
        let best = null;
        for (let i = 0; i < px.length; i += 4) {
          if (px[i + 3] === 0) continue;
          if (!best || px[i + 3] > best[3]) best = [px[i], px[i + 1], px[i + 2], px[i + 3]];
        }
        const want = hex(STEM_COLORS[r.part]);
        const dist = best ? Math.max(...want.map((v, k) => Math.abs(v - best[k]))) : 999;
        return { part: r.part, alpha: best ? best[3] : 0, dist };
      });
    });
    await expect.poll(async () => (await read()).length).toBe(4);
    await expect.poll(async () => (await read()).every((r) => r.alpha > 200 && r.dist < 40)).toBe(true);
    const before = await read();
    expect(before.map((r) => r.part)).toEqual(["vocals", "drums", "bass", "other"]);
    // Vocals off: their row stays, faint; the others do not change.
    await dj(page, ".dj-deck.dj-side-a .dj-stem-vocals").click();
    const after = await read();
    expect(after.map((r) => r.part)).toEqual(["vocals", "drums", "bass", "other"]);
    expect(after[0].alpha).toBeLessThan(90);
    expect(after[0].alpha).toBeGreaterThan(0);
    for (const r of after.slice(1)) expect(r.alpha).toBeGreaterThan(200);
    // The beat status between the strips is untouched.
    await expect(dj(page, ".dj-ov-status")).toBeVisible();
  });

  test("the strips scroll by exactly the time between frames, on what the speakers play", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await setSpeed(page, "A", 8);
    await seekDeck(page, "A", 0.3);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForTimeout(600);
    const run = await ev(page, () => new Promise((resolve) => {
      const d = window.__dj.decksDebug().decks.A;
      const ctx = window.__dj.decksDebug().mixer.ctx;
      const rows = [];
      const step = (t) => {
        const o = ctx.getOutputTimestamp();
        const raw = o.contextTime > 0 ? d.engine.heardAt(o.contextTime + Math.max(0, t - o.performanceTime) / 1000) : null;
        rows.push({ t, pos: d.engine.positionAt(t), raw });
        if (rows.length < 90) requestAnimationFrame(step);
        else resolve({ rows, rate: d.engine.getRate() });
      };
      requestAnimationFrame(step);
    }));
    const errs = [];
    let still = 0;
    for (let i = 1; i < run.rows.length; i++) {
      const dp = run.rows[i].pos - run.rows[i - 1].pos;
      if (dp === 0) still++;
      errs.push(Math.abs(dp / run.rate - (run.rows[i].t - run.rows[i - 1].t) / 1000) * 1000);
    }
    errs.sort((a, b) => a - b);
    // Measured before the fix: 3.6 ms median, 8 ms at the 95th percentile.
    expect(still).toBe(0);
    expect(errs[Math.floor(errs.length * 0.95)]).toBeLessThan(0.5);
    // On the output clock: within 15 ms of the raw output timestamp, whose
    // own jitter the tracking smooths (measured up to 14 ms).
    for (const r of run.rows.filter((x) => x.raw !== null).slice(10)) {
      expect(Math.abs(r.pos - r.raw) / run.rate * 1000).toBeLessThan(15);
    }
  });

  test("a 4 beat loop holds the deck between two beats of its grid", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-level-pro").click();
    await seekDeck(page, "A", 1.2);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForTimeout(400);
    await dj(page, '.dj-deck.dj-side-a .dj-chip[data-beats="4"]').click();
    const { loop } = await deckState(page, "A");
    // The fixture's beats are every 0.5 s from 0: four of them are 2 s.
    expect(loop.end - loop.start).toBeCloseTo(2, 6);
    expect((loop.start * 2) % 1).toBeCloseTo(0, 6);
    // Played well past the loop's end: still inside it.
    await page.waitForTimeout(500);
    const seen = [];
    for (let i = 0; i < 16; i++) {
      seen.push((await deckState(page, "A")).pos);
      await page.waitForTimeout(250);
    }
    expect(Math.min(...seen)).toBeGreaterThanOrEqual(loop.start - 1e-6);
    expect(Math.max(...seen)).toBeLessThanOrEqual(loop.end + 1e-6);
    // The same size again lets it go.
    await dj(page, '.dj-deck.dj-side-a .dj-chip[data-beats="4"]').click();
    expect((await deckState(page, "A")).loop).toBeNull();
  });

  test("Match beat sets the speed from the grids, lands on the downbeat and keeps it", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await load(page, "B", JOB_ID);
    await setSpeed(page, "A", 4);
    await seekDeck(page, "A", 0.3);
    await seekDeck(page, "B", 2.9);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-deck.dj-side-b .dj-pad-play").click();
    await page.waitForTimeout(300);
    await dj(page, ".dj-deck.dj-side-b .dj-pad-sync").click();
    const b = await deckState(page, "B");
    expect(b.rate).toBeCloseTo(1.04, 4);
    expect(b.lock?.leader).toBe("A");
    await expect(dj(page, ".dj-deck.dj-side-b .dj-deck-note")).toContainText("deck A");
    await page.waitForTimeout(400);
    // Both heard at the same instant: the same place in the bar, within 5 ms.
    const off = await ev(page, async () => {
      const { decks, mixer } = (await import("/js/dj/dj.js")).decksDebug();
      const { beatPhase } = await import("/js/dj/djDeckClock.js");
      const out = [];
      for (let i = 0; i < 8; i++) {
        const T = mixer.ctx.currentTime;
        const pa = beatPhase(decks.A.grid.beats, decks.A.engine.heardAt(T));
        const pb = beatPhase(decks.B.grid.beats, decks.B.engine.heardAt(T));
        const bars = (pb - pa) / 4;
        out.push((bars - Math.round(bars)) * 4 * 0.5 / decks.A.engine.getRate());
        await new Promise((r) => setTimeout(r, 150));
      }
      return out;
    });
    for (const s of off) expect(Math.abs(s) * 1000).toBeLessThan(5);
  });

  test("Record mix records the master and offers the file", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-rec").click();
    await dj(page, ".dj-rec-toggle").click();
    await page.waitForTimeout(2000);
    await dj(page, ".dj-rec").click();
    await expect(dj(page, ".dj-rec-toggle")).toHaveText(/Stop recording/);
    await dj(page, ".dj-rec-toggle").click();
    await page.waitForFunction(() => !!window.__dj.lastRecording());
    const rec = await ev(page, async () => {
      const file = (await import("/js/dj/dj.js")).lastRecording();
      const bytes = await (await fetch(file.url)).arrayBuffer();
      const decoded = await new OfflineAudioContext(2, 44100, 44100).decodeAudioData(bytes);
      return { seconds: file.seconds, decoded: decoded.duration, name: file.name };
    });
    expect(rec.seconds).toBeGreaterThan(1.8);
    expect(rec.seconds).toBeLessThan(2.6);
    expect(Math.abs(rec.decoded - rec.seconds)).toBeLessThan(0.25);
    await dj(page, ".dj-rec").click();
    await expect(dj(page, ".dj-rec-save")).toBeVisible();
    await expect(dj(page, ".dj-rec-save")).toHaveAttribute("download", rec.name);
  });

  test("lists: a new list, a song added with its + button, and Recently played", async ({ page, request }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-crate-new").click();
    await dj(page, ".dj-crate-input").fill("E2E warm-up");
    await dj(page, ".dj-crate-input").press("Enter");
    await expect(dj(page, ".dj-crate-row .dj-crate-btn").filter({ hasText: "E2E warm-up" })).toHaveAttribute("aria-current", "true");
    await dj(page, '.dj-crate-btn[data-crate="all"]').click();
    await dj(page, `.dj-songs-table tbody tr[data-id="${SIBLING_JOB_ID}"] .dj-add-btn`).click();
    await dj(page, '.dj-song-menu [role="menuitemcheckbox"]').filter({ hasText: "E2E warm-up" }).click();
    await dj(page, ".dj-crate-row .dj-crate-btn").filter({ hasText: "E2E warm-up" }).click();
    await expect(dj(page, ".dj-songs-table tbody tr")).toHaveCount(1);
    await expect(dj(page, `.dj-songs-table tbody tr[data-id="${SIBLING_JOB_ID}"]`)).toBeVisible();
    const crates = (await (await request.get("/api/dj/crates")).json()).crates;
    const mine = crates.find((c) => c.name === "E2E warm-up");
    expect(mine.songs).toEqual([SIBLING_JOB_ID]);
    expect(crates.find((c) => c.kind === "recent").songs[0]).toBe(JOB_ID);
    // Leave the server as it was.
    await request.delete(`/api/dj/crates/${mine.id}`);
    await request.delete(`/api/dj/crates/recent/songs/${JOB_ID}`);
  });

  test("+ Add keeps a cue point on the nearest beat with the song", async ({ page, request }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-level-pro").click();
    await seekDeck(page, "A", 2.1);
    await dj(page, ".dj-deck.dj-side-a .dj-jump.is-add").click();
    await expect(dj(page, ".dj-deck.dj-side-a .dj-jumps .dj-jump-cue")).toHaveCount(1);
    expect((await deckState(page, "A")).cues).toEqual([2]);
    await expect.poll(async () => (await (await request.get(`/api/dj/cues/${JOB_ID}`)).json()).cues).toEqual([2]);
    // Shift and click removes it.
    await dj(page, ".dj-deck.dj-side-a .dj-jumps .dj-jump-cue").click({ modifiers: ["Shift"] });
    await expect(dj(page, ".dj-deck.dj-side-a .dj-jumps .dj-jump-cue")).toHaveCount(0);
    await expect.poll(async () => (await (await request.get(`/api/dj/cues/${JOB_ID}`)).json()).cues).toEqual([]);
  });

  test("Auto-mix loads the next song on the idle deck and blends it in", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-auto-switch").click();
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    // The 6 s song is inside the 16 bar blend from its start: the next song
    // (the 2 s sibling, so it may end soon after) plays on B and the
    // crossfader leaves A.
    await page.waitForFunction(() => {
      const { decks, mix } = window.__dj.decksDebug();
      return !!decks.B.engine?.isPlaying() && decks.B.played && mix.x > -0.99 && mix.auto?.phase === "blend";
    }, null, { timeout: 15000 });
  });

  test("the headphone Cue says why it cannot be used yet", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    const phones = dj(page, ".dj-mx-col.dj-side-a .dj-phones");
    await expect(phones).toBeDisabled();
    const why = await phones.getAttribute("title");
    expect(why).toBeTruthy();
    await expect(dj(page, ".dj-head-select")).toHaveAttribute("title", why);
  });

  test("leaving DJ Mode stops both decks", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-close").click();
    await expect(page.locator("#djMode")).toBeHidden();
    expect((await deckState(page, "A")).playing).toBe(false);
  });
});

test("every DJ Mode Guide entry points at a control that is there", async ({ page, request }) => {
  await request.put(`/api/dj/cues/${JOB_ID}`, { data: { cues: [] } });
  await openDj(page);
  await load(page, "A", JOB_ID);
  await load(page, "B", MP3_JOB_ID);
  await dj(page, ".dj-level-pro").click();
  await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
  // The states some controls appear in: a list of one's own, a cue point.
  const made = await (await request.post("/api/dj/crates", { data: { name: "E2E guide" } })).json();
  await dj(page, ".dj-deck.dj-side-a .dj-jump.is-add").click();
  await expect.poll(async () => (await (await request.get(`/api/dj/cues/${JOB_ID}`)).json()).cues.length).toBe(1);
  // The lists come from the server when DJ Mode is built: build it again.
  await page.reload({ waitUntil: "domcontentloaded" });
  await openDjAgain(page);
  const missing = await ev(page, async () => {
    const src = await (await fetch("/js/helpMode.js")).text();
    const sels = [...src.matchAll(/\['(#djMode [^']+)'/g)].map((m) => m[1]);
    const out = [];
    const visit = async (view) => {
      document.querySelector(`#djMode .dj-tab[data-view="${view}"]`).click();
      await new Promise((r) => setTimeout(r, 300));
    };
    const seen = new Set();
    for (const view of ["decks", "playlist", "timeline"]) {
      await visit(view);
      for (const s of sels) if (document.querySelector(s)) seen.add(s);
    }
    // Export opens from the Record mix menu.
    document.querySelector("#djMode .dj-rec").click();
    document.querySelector("#djMode .dj-rec-export").click();
    await new Promise((r) => setTimeout(r, 300));
    for (const s of sels) if (document.querySelector(s)) seen.add(s);
    // A new list's name, while it is typed; a list's menu.
    document.querySelector("#djMode dialog")?.close();
    await visit("decks");
    document.querySelector("#djMode .dj-crate-new").click();
    await new Promise((r) => setTimeout(r, 100));
    for (const s of sels) if (document.querySelector(s)) seen.add(s);
    for (const s of sels) if (!seen.has(s)) out.push(s);
    return out;
  });
  // The fixture songs have no sections, and the saved recording is checked
  // by the Record mix test; nothing else may be missing.
  expect(missing.filter((s) => !s.includes("dj-jump-section") && !s.includes("dj-rec-save"))).toEqual([]);
  await request.delete(`/api/dj/crates/${made.id}`);
  await request.put(`/api/dj/cues/${JOB_ID}`, { data: { cues: [] } });
});

async function openDjAgain(page) {
  await chooseMode(page, "dj");
  await expect(dj(page, ".dj-songs-table tbody tr").first()).toBeVisible();
  await exposeDj(page);
  await dj(page, ".dj-show-all").click();
  await load(page, "A", JOB_ID);
  await dj(page, ".dj-level-pro").click();
}
