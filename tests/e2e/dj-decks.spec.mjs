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
import { JOB_ID, SIBLING_JOB_ID, seedLibrary, stubUpdateCheck, chooseMode, leaveModeView } from "./helpers.mjs";

const MP3_JOB_ID = "e2e0f00dface";
// seed.py's song stored as Opus (#1178): finished, so a deck takes it too.
const OPUS_JOB_ID = "e2e0f00dc0de";
const ev = (page, fn, arg) => page.evaluate(fn, arg);
const dj = (page, sel) => page.locator(`#djMode ${sel}`);

async function openDj(page) {
  await seedLibrary(page);
  await stubUpdateCheck(page);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await chooseMode(page, "dj");
  // The side library is DJ Mode's crate: its rows carry A and B.
  await expect(libraryRow(page, JOB_ID)).toBeVisible();
  await exposeDj(page);
  // Quiet: the master at 0.22 on its fader is a gain of 0.048.
  await ev(page, () => {
    const input = document.querySelector('#djMode .dj-hslider[data-vol="master"]');
    input.value = "22";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** A song's row in the side library, as DJ Mode shows it (the open folder's, not a closed one's). */
const libraryRow = (page, id) => page.locator(`#catalogList .cat-item.deck-row[data-id="${id}"] >> visible=true`).first();

// The DJ module on window, so a wait can read it synchronously:
// waitForFunction does not await a predicate's promise, and a promise is
// truthy, so an async predicate passes at once.
async function exposeDj(page) {
  await page.evaluate(async () => { window.__dj = await import("/js/dj/dj.js"); });
}

async function load(page, L, id) {
  await libraryRow(page, id).locator(`.cat-deck-load[data-deck="${L}"]`).click();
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
  test("opens on Decks; no view is tagged Preview, only Export in the Record mix menu", async ({ page }) => {
    await openDj(page);
    // Playlist and Timeline show the real set (the Queue); Export still
    // writes no file, and says so on its menu item.
    const tabs = await dj(page, ".dj-tab").evaluateAll((bs) => bs.map((b) => [b.dataset.view, !!b.querySelector(".dj-tab-tag")]));
    expect(tabs).toEqual([["decks", false], ["playlist", false], ["timeline", false]]);
    await expect(dj(page, ".dj-rec-export .dj-tab-tag")).toHaveCount(1);
    await expect(dj(page, ".dj-mock-note, .dj-tag")).toHaveCount(0);
    await expect(dj(page, '.dj-tab[data-view="decks"]')).toHaveAttribute("aria-selected", "true");
    // The songs come from the side library, every finished one with A and
    // B; DJ Mode has no library, search or list of its own any more.
    const ids = await page.locator('#catalogList .folder[data-id="f-unsorted"] .cat-item.deck-row').evaluateAll((rs) => rs.map((r) => r.dataset.id).sort());
    expect(ids).toEqual([JOB_ID, SIBLING_JOB_ID, MP3_JOB_ID, OPUS_JOB_ID].sort());
    for (const id of ids) await expect(libraryRow(page, id).locator(".cat-deck-load")).toHaveCount(2);
    await expect(dj(page, ".dj-search-input, .dj-crates, .dj-crate-btn, .dj-show-fits, .dj-show-all, .dj-add-btn")).toHaveCount(0);
    // DJ Mode sits right of the library, which stays usable.
    const geo = await ev(page, () => ({
      dj: document.querySelector("#djMode").getBoundingClientRect().left,
      side: document.querySelector("#catalogPanel").getBoundingClientRect().right,
      inert: document.querySelector("#catalogPanel").closest("[inert]") !== null || [...document.querySelectorAll("#catalogPanel > *")].some((n) => n.hasAttribute("inert")),
    }));
    expect(Math.abs(geo.dj - geo.side)).toBeLessThanOrEqual(1);
    expect(geo.inert).toBe(false);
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
    // All the way down (PageDown is 0.2 a press; Home resets it flat, controlReset.js).
    for (let i = 0; i < 5; i++) await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="mid"]').press("PageDown");
    await expect(dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="mid"]')).toHaveAttribute("aria-valuetext", "Off");
    await seekDeck(page, "A", 0.5);
    const [, , b1, o1] = await levelsAt(page, [220, 440, 660, 880]);
    expect(b0 - b1).toBeGreaterThan(25);
    expect(o0 - o1).toBeGreaterThan(25);
    await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="mid"]').press("0");
    // Bass all the way down: the 220 Hz tone, just under the 250 Hz
    // crossover, drops; the 880 Hz tone does not move.
    for (let i = 0; i < 5; i++) await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="bass"]').press("PageDown");
    await seekDeck(page, "A", 0.5);
    const [v2, , , o2] = await levelsAt(page, [220, 440, 660, 880]);
    expect(v0 - v2).toBeGreaterThan(5);
    expect(Math.abs(o0 - o2)).toBeLessThan(1);
    await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="bass"]').press("0");
    // Drums muted (M on their stem card): their 440 Hz tone goes.
    await dj(page, '.dj-deck.dj-side-a .dj-stem-mute[data-part="drums"]').click();
    await expect(dj(page, '.dj-deck.dj-side-a .dj-stem-mute[data-part="drums"]')).toHaveAttribute("aria-pressed", "true");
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

  test("S solos stems on its own deck: only soloed stems play, a muted one stays silent, and clearing the solos brings the mutes back", async ({ page }) => {
    // The rule (djModel.partsHeard): while any stem of a deck is soloed, that
    // deck plays only its soloed stems; a muted stem stays silent even when
    // soloed; the other deck is not touched.
    const PARTS = ["vocals", "drums", "bass", "other"];
    const HZ = [220, 440, 660, 880];
    const card = (sel, p) => dj(page, `.dj-deck.dj-side-a .${sel}[data-part="${p}"]`);
    const partOn = (L) => ev(page, ([deck, parts]) => {
      const d = window.__dj.decksDebug().decks[deck];
      return parts.map((p) => d.engine.partOn(p));
    }, [L, PARTS]);
    const levels = async () => {
      await seekDeck(page, "A", 0.5);
      return levelsAt(page, HZ);
    };
    await openDj(page);
    await load(page, "A", JOB_ID);
    await load(page, "B", JOB_ID);
    await dj(page, ".dj-level-pro").click();
    await ev(page, () => {
      const x = document.querySelector("#djMode .dj-xf-input");
      x.value = "-100";
      x.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    const all = await levels();

    // Drums soloed: the 440 Hz tone alone.
    await card("dj-stem-solo", "drums").click();
    await expect(card("dj-stem-solo", "drums")).toHaveAttribute("aria-pressed", "true");
    expect(await partOn("A")).toEqual([false, true, false, false]);
    expect(await partOn("B")).toEqual([true, true, true, true]);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-stem-card.is-silent")).toHaveCount(3);
    let now = await levels();
    expect(Math.abs(now[1] - all[1])).toBeLessThan(1);
    for (const i of [0, 2, 3]) expect(all[i] - now[i]).toBeGreaterThan(30);

    // Drums soloed and muted: nothing of deck A plays.
    await card("dj-stem-mute", "drums").click();
    expect(await partOn("A")).toEqual([false, false, false, false]);
    now = await levels();
    for (const i of [0, 1, 2, 3]) expect(all[i] - now[i]).toBeGreaterThan(30);

    // Bass soloed as well: the bass plays, the muted drums still do not.
    await card("dj-stem-solo", "bass").click();
    expect(await partOn("A")).toEqual([false, false, true, false]);
    now = await levels();
    expect(Math.abs(now[2] - all[2])).toBeLessThan(1);
    for (const i of [0, 1, 3]) expect(all[i] - now[i]).toBeGreaterThan(30);

    // Both solos cleared: every stem but the muted drums is back.
    await card("dj-stem-solo", "drums").click();
    await card("dj-stem-solo", "bass").click();
    expect(await partOn("A")).toEqual([true, false, true, true]);
    expect(await partOn("B")).toEqual([true, true, true, true]);
    now = await levels();
    for (const i of [0, 2, 3]) expect(Math.abs(now[i] - all[i])).toBeLessThan(1);
    expect(all[1] - now[1]).toBeGreaterThan(30);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-stem-card.is-silent")).toHaveCount(1);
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
          // A beat line drawn over the waveform: its light core or dark edge.
          const hi = Math.max(px[i], px[i + 1], px[i + 2]);
          const lo = Math.min(px[i], px[i + 1], px[i + 2]);
          if (hi < 60 || lo > 200) continue;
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

  test("the disc turns while the deck plays, faster at 1.08x, and holds when paused", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    const angle = () => ev(page, () => {
      const m = getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter-disc")).transform;
      if (!m || m === "none") return 0;
      const [a, b] = m.slice(7, -1).split(",").map(Number);
      return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
    });
    // Degrees turned over `ms`, sampled every frame so no full turn is missed.
    const turned = (ms) => ev(page, (wait) => new Promise((resolve) => {
      const el = document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter-disc");
      const read = () => {
        const m = getComputedStyle(el).transform;
        if (!m || m === "none") return 0;
        const [a, b] = m.slice(7, -1).split(",").map(Number);
        return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
      };
      let last = read();
      let sum = 0;
      const t0 = performance.now();
      const step = () => {
        const now = read();
        sum += ((now - last) + 360) % 360;
        last = now;
        if (performance.now() - t0 < wait) requestAnimationFrame(step);
        else resolve({ sum, seconds: (performance.now() - t0) / 1000 });
      };
      requestAnimationFrame(step);
    }), ms);
    await seekDeck(page, "A", 0.2);
    await setSpeed(page, "A", 8);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForTimeout(700);
    const spin = await turned(1500);
    // 33 1/3 rpm is 200 degrees a second; at 1.08x, 216.
    expect(spin.sum / spin.seconds).toBeGreaterThan(216 * 0.9);
    expect(spin.sum / spin.seconds).toBeLessThan(216 * 1.1);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-platter")).toHaveClass(/is-playing/);
    // The times over it do not turn.
    const upright = await ev(page, () => getComputedStyle(document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter-centre")).transform);
    expect(upright).toBe("none");
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForTimeout(1000);
    const a1 = await angle();
    await page.waitForTimeout(800);
    expect(await angle()).toBe(a1);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-platter")).not.toHaveClass(/is-playing/);
  });

  test("the disc shows the song's cover, and the StemDeck logo when there is none or it fails to load", async ({ page }) => {
    // A 1x1 PNG for the song with a cover, a 404 for the one whose cover is gone.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    await page.route("**/e2e-cover/ok.png", (r) => r.fulfill({ status: 200, contentType: "image/png", body: png }));
    await page.route("**/e2e-cover/gone.png", (r) => r.fulfill({ status: 404, body: "" }));
    await page.route(/\/api\/jobs$/, async (r) => {
      const res = await r.fetch();
      const jobs = await res.json();
      for (const job of jobs) {
        if (job.job_id === JOB_ID) job.thumbnail = "/e2e-cover/ok.png";
        if (job.job_id === SIBLING_JOB_ID) job.thumbnail = "/e2e-cover/gone.png";
        if (job.job_id === MP3_JOB_ID) job.thumbnail = null;
      }
      await r.fulfill({ response: res, json: jobs });
    });
    await openDj(page);
    const art = (L) => ev(page, (deck) => {
      const a = document.querySelector(`#djMode .dj-deck.dj-side-${deck} .dj-platter-art`);
      const cover = a.querySelector(".dj-platter-cover");
      const logo = a.querySelector(".dj-platter-logo");
      return { isLogo: a.classList.contains("is-logo"), cover: !cover.hidden && getComputedStyle(cover).display !== "none", logo: getComputedStyle(logo).display !== "none" && logo.naturalWidth > 0, inDisc: !!a.closest(".dj-platter-disc") };
    }, L);

    await load(page, "A", JOB_ID);
    await expect.poll(async () => (await art("a")).cover).toBe(true);
    expect(await art("a")).toEqual({ isLogo: false, cover: true, logo: false, inDisc: true });

    // No thumbnail at all.
    await load(page, "B", MP3_JOB_ID);
    await expect.poll(async () => (await art("b")).logo).toBe(true);
    expect(await art("b")).toEqual({ isLogo: true, cover: false, logo: true, inDisc: true });

    // A thumbnail that fails to load.
    await load(page, "B", SIBLING_JOB_ID);
    await page.waitForTimeout(300);
    expect(await art("b")).toEqual({ isLogo: true, cover: false, logo: true, inDisc: true });
    // The failed cover is handled by the logo, and it is not a start-up
    // failure: the start-up banner must not appear for it (#1146).
    await expect(page.locator("#boot-failure")).toHaveCount(0);

    // And back to a song with a cover: the logo goes.
    await load(page, "B", JOB_ID);
    await expect.poll(async () => (await art("b")).cover).toBe(true);
    expect((await art("b")).logo).toBe(false);
  });

  test("a drag on the disc moves the waveform with the hand, both ways, stopped and playing", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-platter").scrollIntoViewIfNeeded();
    const box = await dj(page, ".dj-deck.dj-side-a .dj-platter").boundingBox();
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const R = box.width * 0.38;
    // Clockwise from 12 o'clock: clockwise moves the song ahead, a full turn
    // is 1.8 s, so a quarter turn is 0.45 s.
    const at = (a) => [cx + R * Math.sin(a), cy - R * Math.cos(a)];
    let hand = 0;
    const turn = async (to, steps) => {
      for (let i = 1; i <= steps; i++) {
        const [x, y] = at(hand + ((to - hand) * i) / steps);
        await page.mouse.move(x, y);
      }
      hand = to;
    };
    // What the strip drew on the last frame, and the deck's own place.
    const shown = () => ev(page, () => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const dbg = window.__dj.decksDebug();
        const e = dbg.decks.A.engine;
        resolve({ drawn: dbg.drawnAt("A"), pos: e.getPosition(), held: e.isHeld(), playing: e.isPlaying() });
      }));
    }));
    const grab = async () => {
      hand = 0;
      const [x, y] = at(0);
      await page.mouse.move(x, y);
      await page.mouse.down();
    };

    // Stopped.
    await seekDeck(page, "A", 2.5);
    await grab();
    await turn(Math.PI / 2, 15);
    let s = await shown();
    expect(s.drawn).toBeCloseTo(2.95, 2);
    expect(s.pos).toBeCloseTo(s.drawn, 3);
    await turn(-Math.PI / 2, 30);
    s = await shown();
    expect(s.drawn).toBeCloseTo(2.05, 2);
    expect(s.pos).toBeCloseTo(s.drawn, 3);
    await page.mouse.up();

    // Playing: the hand holds the song, moves it, and lets it play on.
    await seekDeck(page, "A", 1.5);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForTimeout(600);
    await grab();
    const p0 = (await shown()).drawn;
    s = await shown();
    expect(s.held).toBe(true);
    expect(s.playing).toBe(true);
    // Held still, it does not run on.
    expect(s.drawn).toBeCloseTo(p0, 3);
    await turn(Math.PI / 2, 15);
    s = await shown();
    expect(s.drawn).toBeCloseTo(p0 + 0.45, 2);
    expect(s.pos).toBeCloseTo(s.drawn, 3);
    await turn(-Math.PI / 2, 30);
    s = await shown();
    expect(s.drawn).toBeCloseTo(p0 - 0.45, 2);
    expect(s.pos).toBeCloseTo(s.drawn, 3);
    await page.mouse.up();
    await page.waitForTimeout(700);
    const after = await ev(page, () => new Promise((resolve) => {
      requestAnimationFrame((t) => {
        const dbg = window.__dj.decksDebug();
        const e = dbg.decks.A.engine;
        const o = dbg.mixer.ctx.getOutputTimestamp();
        const raw = e.heardAt(o.contextTime + Math.max(0, t - o.performanceTime) / 1000);
        resolve({ drawn: dbg.drawnAt("A"), raw, held: e.isHeld(), playing: e.isPlaying() });
      });
    }));
    expect(after.held).toBe(false);
    expect(after.playing).toBe(true);
    // It plays on from where the hand let go (0.7 s on, less the latency).
    expect(after.drawn).toBeGreaterThan(p0 - 0.45 + 0.2);
    expect(after.drawn).toBeLessThan(p0 - 0.45 + 0.75);
    // The waveform and the speakers in step again.
    expect(Math.abs(after.drawn - after.raw) * 1000).toBeLessThan(15);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
  });

  test("beat lines line up across the decks, and the phase meter reads 0 ms in step and names the deck ahead", async ({ page }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await load(page, "B", JOB_ID);
    const meter = dj(page, ".dj-phase");
    await expect(meter).toBeHidden();

    // The same song at the same place on both decks: the light cores of the
    // beat lines on the same pixel columns of both strips.
    await seekDeck(page, "A", 1.0);
    await seekDeck(page, "B", 1.0);
    // The grids arrive after the songs: read once both strips draw them.
    const readCols = () => ev(page, () => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const out = [...document.querySelectorAll("#djMode .dj-ov-canvas")].map((c) => {
          const g = c.getContext("2d");
          const row = g.getImageData(0, 1, c.width, 1).data;
          const xs = [];
          for (let x = 0; x < c.width; x++) if (row[x * 4] > 200 && row[x * 4 + 1] > 200 && row[x * 4 + 2] > 200) xs.push(x);
          // The whole row, beats and beat edges included, to compare.
          let sum = 0;
          for (let i = 0; i < row.length; i++) sum = (sum * 31 + row[i]) >>> 0;
          return { w: c.width, xs, sum };
        });
        resolve(out);
      }));
    }));
    // The 6 s fixture has 12 beats, all in the window, 3 of them downbeats:
    // each downbeat's core is the brightest column at least.
    await expect.poll(async () => Math.min(...(await readCols()).map((c) => c.xs.length))).toBeGreaterThanOrEqual(3);
    const cols = await readCols();
    expect(cols.length).toBe(2);
    expect(cols[0].w).toBe(cols[1].w);
    expect(cols[1].xs).toEqual(cols[0].xs);
    expect(cols[1].sum).toBe(cols[0].sum);

    // Started on the same context time from the same place: in step.
    await ev(page, () => {
      const d = window.__dj.decksDebug().decks;
      const at = d.A.engine.earliest() + 0.1;
      d.A.engine.play({ from: 1.0, at });
      d.B.engine.play({ from: 1.0, at });
    });
    await expect(meter).toBeVisible();
    await page.waitForTimeout(1000);
    const msOf = (text) => (/\b(\d+) ms/.exec(text) ? Number(/\b(\d+) ms/.exec(text)[1]) : NaN);
    let text = await meter.textContent();
    expect(msOf(text)).toBeLessThanOrEqual(2);
    await expect(meter).toHaveClass(/is-lined/);

    // B moved 20 ms ahead in its beat, on the source clock it is read at.
    const nudge = (L, sec) => ev(page, ([deck, s]) => {
      const e = window.__dj.decksDebug().decks[deck].engine;
      const c = e.earliest() + 0.05;
      e.seek(e.heardAt(c + e.getLatency()) + s, { at: c });
    }, [L, sec]);
    await nudge("B", 0.02);
    await page.waitForTimeout(1000);
    text = await meter.textContent();
    expect(text).toContain("B");
    expect(msOf(text)).toBeGreaterThanOrEqual(17);
    expect(msOf(text)).toBeLessThanOrEqual(23);
    await expect(meter).toHaveClass(/is-close/);

    // A moved 60 ms ahead: now A leads B by 40 ms, past "close".
    await nudge("A", 0.06);
    await page.waitForTimeout(1000);
    text = await meter.textContent();
    expect(text).toContain("A");
    expect(msOf(text)).toBeGreaterThanOrEqual(37);
    expect(msOf(text)).toBeLessThanOrEqual(43);
    await expect(meter).toHaveClass(/is-off/);

    // A deck without a beat grid is named instead of a number.
    await ev(page, () => { window.__dj.decksDebug().decks.B.grid = null; });
    await expect(meter).toHaveClass(/is-nogrid/);
    expect(await meter.textContent()).not.toMatch(/\d+ ms/);
    expect(await meter.textContent()).toContain("B");
    await ev(page, () => { const d = window.__dj.decksDebug().decks; d.A.engine.pause(); d.B.engine.pause(); });
    await expect(meter).toBeHidden();
  });

  test("with reduced motion the disc stays still and lights its strobe ring while playing", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await page.waitForTimeout(800);
    const state = await ev(page, () => {
      const p = document.querySelector("#djMode .dj-deck.dj-side-a .dj-platter");
      const disc = p.querySelector(".dj-platter-disc");
      const dot = p.querySelector(".dj-strobe circle:not(.is-hi)");
      return { transform: getComputedStyle(disc).transform, playing: p.classList.contains("is-playing"), dot: getComputedStyle(dot).fill };
    });
    expect(state.transform).toBe("none");
    expect(state.playing).toBe(true);
    // Lit in deck A's amber (#e8b848), not the grey of a still deck.
    expect(state.dot.replace(/ /g, "")).toBe("rgb(232,184,72)");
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

  test("the last song asked for on a deck is the one it loads", async ({ page }) => {
    // A song DJ Mode has not read yet (an import that finished while it
    // was open) is read from the server first. A song asked for after it,
    // already read, loaded at once and was then replaced by the earlier one.
    await openDj(page);
    await ev(page, async (id) => {
      const { dj } = await import("/js/dj/djStore.js");
      const i = dj.library.findIndex((tr) => tr.id === id);
      dj.library.splice(i, 1);
    }, MP3_JOB_ID);
    await page.route(/\/api\/jobs$/, async (r) => {
      await new Promise((res) => setTimeout(res, 1200));
      return r.continue();
    });
    await ev(page, (id) => document.querySelector(`#catalogList .cat-item.deck-row[data-id="${id}"] .cat-deck-load[data-deck="B"]`).click(), MP3_JOB_ID);
    await load(page, "B", JOB_ID);
    await page.waitForTimeout(2000);
    const b = await ev(page, () => window.__dj.decksDebug().decks.B);
    expect(b.track?.id).toBe(JOB_ID);
    expect(b.loading).toBe(false);
  });

  test("a song loaded on one deck shows on the other at once: its Match beat and its key tag", async ({ page }) => {
    // Each deck was painted alone: after B loaded, A's Match beat stayed
    // disabled and A had no key tag until A itself was touched.
    await openDj(page);
    await load(page, "A", JOB_ID);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-pad-sync")).toBeDisabled();
    await expect(dj(page, ".dj-deck.dj-side-a .dj-fit")).toBeHidden();
    await load(page, "B", SIBLING_JOB_ID);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-pad-sync")).toBeEnabled();
    await expect(dj(page, ".dj-deck.dj-side-a .dj-fit")).toBeVisible();
    await expect(dj(page, ".dj-deck.dj-side-b .dj-pad-sync")).toBeEnabled();
  });

  test("Match beat at half time locks the decks one beat on every other, at 1x", async ({ page }) => {
    // The MP3 song's grid as a 60 BPM song: a beat every second. Matched to
    // the 120 BPM song it plays at 1x, one of its beats on every other one
    // of A's. The lock compared raw beat phases, so it fed B a rate of 2,
    // held to the fader's 8%, and B ran away from A.
    await page.route(`**/api/jobs/${MP3_JOB_ID}/beats`, (r) => r.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ beats: [0, 1, 2, 3, 4, 5], bars: [{ beat: 0, beats_per_bar: 4 }], bpm: 60 }),
    }));
    await openDj(page);
    await load(page, "A", JOB_ID);
    await load(page, "B", MP3_JOB_ID);
    await seekDeck(page, "A", 0.2);
    await seekDeck(page, "B", 0.7);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-deck.dj-side-b .dj-pad-play").click();
    await page.waitForTimeout(300);
    await dj(page, ".dj-deck.dj-side-b .dj-pad-sync").click();
    expect((await deckState(page, "B")).lock?.leader).toBe("A");
    const seen = await ev(page, async () => {
      const { decks, mixer } = (await import("/js/dj/dj.js")).decksDebug();
      const { phaseOffset } = await import("/js/dj/djDeckClock.js");
      const out = [];
      await new Promise((r) => setTimeout(r, 500));
      for (let i = 0; i < 10; i++) {
        const T = mixer.ctx.currentTime;
        const r = phaseOffset({
          aBeats: decks.A.grid.beats, aPos: decks.A.engine.heardAt(T), aRate: decks.A.engine.getRate(),
          bBeats: decks.B.grid.beats, bPos: decks.B.engine.heardAt(T), bRate: decks.B.engine.getRate(),
        });
        out.push({ rate: decks.B.engine.getRate(), ms: r.ms, locked: !!decks.B.lock });
        await new Promise((res) => setTimeout(res, 150));
      }
      return out;
    });
    for (const s of seen) {
      expect(s.locked).toBe(true);
      expect(Math.abs(s.rate - 1)).toBeLessThan(0.005);
      expect(Math.abs(s.ms)).toBeLessThan(10);
    }
  });

  // The fixture's WAV stems are read in 5 s chunks by Range request; a
  // range from past 0.5 MB is the second chunk (5 s x 44100 x 4 bytes).
  const SECOND_CHUNK = (route) => Number((/bytes=(\d+)/.exec(route.request().headers().range || "") || [])[1] || 0) > 500000;

  test("a chunk the server no longer has stops the deck and says so, and is not asked for again", async ({ page }) => {
    // As when the song is deleted while it plays. A failed chunk was asked
    // for again the moment it failed (measured: 1536 requests in 3 s) and
    // the deck stayed shown playing, silent, at the chunk's start.
    let asked = 0;
    await page.route(/\/stems\/[a-z_]+\.wav/, (r) => {
      if (!SECOND_CHUNK(r)) return r.continue();
      asked++;
      return r.fulfill({ status: 404, body: "" });
    });
    await openDj(page);
    await load(page, "A", JOB_ID);
    await seekDeck(page, "A", 4.6);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await expect.poll(async () => (await deckState(page, "A")).playing, { timeout: 5000 }).toBe(false);
    await page.waitForTimeout(1500);
    // One read per stem, at load; never again.
    expect(asked).toBeLessThanOrEqual(4);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-deck-note")).toHaveText("This song's audio could not be read.");
    await expect(dj(page, ".dj-deck.dj-side-a .dj-pad-play")).toBeDisabled();
    // Another song loads on it as before.
    await load(page, "A", SIBLING_JOB_ID);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-pad-play")).toBeEnabled();
  });

  test("a chunk that fails for a moment is read again after a wait, and the song plays on", async ({ page }) => {
    let asked = 0;
    await page.route(/\/stems\/[a-z_]+\.wav/, (r) => {
      if (!SECOND_CHUNK(r)) return r.continue();
      asked++;
      // The first two reads of every stem fail, as a server restarting does.
      return asked <= 8 ? r.fulfill({ status: 503, body: "" }) : r.continue();
    });
    await openDj(page);
    await load(page, "A", JOB_ID);
    await seekDeck(page, "A", 4.6);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    // Past the chunk's start (5 s), and so on to the song's end at 6 s, with
    // no error: the read that came back was played.
    await expect.poll(async () => (await deckState(page, "A")).pos, { timeout: 6000, intervals: [50] }).toBeGreaterThan(5.4);
    expect(await ev(page, () => window.__dj.decksDebug().decks.A.error)).toBeNull();
    expect(asked).toBeLessThanOrEqual(16);
    await expect(dj(page, ".dj-deck.dj-side-a .dj-deck-note")).toBeHidden();
  });

  test("a stem whose file is gone: the song plays without it, and the deck names it", async ({ page }) => {
    // It played without the stem and said nothing.
    await page.route(new RegExp(`/api/jobs/${JOB_ID}/stems/bass\\.wav`), (r) => r.fulfill({ status: 404, body: "" }));
    await openDj(page);
    await load(page, "A", JOB_ID);
    const missing = dj(page, ".dj-deck.dj-side-a .dj-deck-missing");
    await expect(missing).toBeVisible();
    await expect(missing).toHaveText("Missing stem, playing without it: Bass");
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    // The bass tone (660 Hz) is not there; the vocals' (220 Hz) is.
    const [vocals, bass] = await levelsAt(page, [220, 660]);
    expect(vocals - bass).toBeGreaterThan(25);
    expect(await ev(page, () => window.__dj.decksDebug().decks.A.error)).toBeNull();
    // A song with every stem says nothing.
    await load(page, "A", SIBLING_JOB_ID);
    await expect(missing).toBeHidden();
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

  test("Recently played is a DJ Mode folder in the side library, newest first", async ({ page, request }) => {
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await expect.poll(async () => (await (await request.get("/api/dj/crates")).json()).crates.find((c) => c.kind === "recent").songs[0]).toBe(JOB_ID);
    const recent = page.locator('#catalogList .deck-collection[data-collection="recent"]');
    await expect(recent).toBeVisible();
    await expect(recent).toHaveClass(/collapsed/);
    await recent.locator(".folder-head").click();
    await expect(recent.locator(`.cat-item.deck-row[data-id="${JOB_ID}"]`)).toBeVisible();
    // Only while DJ Mode shows its decks: the library is the library again after.
    await leaveModeView(page);
    await expect(page.locator("#catalogList .deck-collection, #catalogList .cat-deck-load, #catalogDeckSort:visible")).toHaveCount(0);
    await request.delete(`/api/dj/crates/recent/songs/${JOB_ID}`);
  });

  test("the same song on both decks keeps one list of cue points, saved whole", async ({ page, request }) => {
    // Each deck kept its own copy and saved it: a cue added on A was lost
    // on the server when one was added on B (B's list did not have it).
    await openDj(page);
    await load(page, "A", JOB_ID);
    await load(page, "B", JOB_ID);
    await dj(page, ".dj-level-pro").click();
    try {
      await seekDeck(page, "A", 2.1);
      await dj(page, ".dj-deck.dj-side-a .dj-jump.is-add").click();
      await seekDeck(page, "B", 4.1);
      await dj(page, ".dj-deck.dj-side-b .dj-jump.is-add").click();
      await expect.poll(async () => (await (await request.get(`/api/dj/cues/${JOB_ID}`)).json()).cues).toEqual([2, 4]);
      expect((await deckState(page, "A")).cues).toEqual([2, 4]);
      expect((await deckState(page, "B")).cues).toEqual([2, 4]);
      await expect(dj(page, ".dj-deck.dj-side-a .dj-jumps .dj-jump-cue")).toHaveCount(2);
      // Taken off on B: gone from A too.
      await dj(page, ".dj-deck.dj-side-b .dj-jumps .dj-jump-cue").first().click({ modifiers: ["Shift"] });
      await expect(dj(page, ".dj-deck.dj-side-a .dj-jumps .dj-jump-cue")).toHaveCount(1);
      await expect.poll(async () => (await (await request.get(`/api/dj/cues/${JOB_ID}`)).json()).cues).toEqual([4]);
    } finally {
      await request.put(`/api/dj/cues/${JOB_ID}`, { data: { cues: [] } });
    }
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

  test("Auto-mix blends in the Queue's first song on the idle deck, and it stays in the Queue", async ({ page, request }) => {
    await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID] } });
    await openDj(page);
    await expect(dj(page, `.dj-qbox-table tbody tr[data-id="${SIBLING_JOB_ID}"]`)).toBeVisible();
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-auto-switch").click();
    await expect(dj(page, ".dj-qbox-next")).toContainText("E2E Fixture Track (again)");
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    // On the 6 s song the join cannot start at once (Play was pressed where
    // it would start), so it moves to the next bar with room: the Queue's
    // song (the 2 s sibling, so it may end soon after) plays on B and the
    // crossfader leaves A.
    await page.waitForFunction((id) => {
      const { decks, mix } = window.__dj.decksDebug();
      return !!decks.B.engine?.isPlaying() && decks.B.track?.id === id && decks.B.played && mix.x > -0.99 && mix.auto?.phase === "blend";
    }, SIBLING_JOB_ID, { timeout: 15000 });
    // The Queue is the set: a song played stays in it, marked as heard now.
    await expect(dj(page, ".dj-qbox-table tbody tr")).toHaveCount(1);
    expect((await (await request.get("/api/dj/queue")).json()).songs).toEqual([SIBLING_JOB_ID]);
    await request.put("/api/dj/queue", { data: { songs: [] } });
    await request.delete(`/api/dj/crates/recent/songs/${JOB_ID}`);
    await request.delete(`/api/dj/crates/recent/songs/${SIBLING_JOB_ID}`);
  });

  test("Auto-mix waits while a hand holds the playing disc, then blends in on its beat", async ({ page, request }) => {
    // Held, a deck has no anchors, and heardAt read the place it was last
    // paused at: Auto-mix started the blend during the hold, on a beat of a
    // place long gone, and locked deck B to a deck standing still, which
    // pulled B's speed to the correction's limit.
    await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID] } });
    await openDj(page);
    await load(page, "A", JOB_ID);
    await seekDeck(page, "A", 0.3);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-deck.dj-side-a .dj-platter").scrollIntoViewIfNeeded();
    const box = await dj(page, ".dj-deck.dj-side-a .dj-platter").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.15);
    await page.mouse.down();
    try {
      expect(await ev(page, () => window.__dj.decksDebug().decks.A.engine.isHeld())).toBe(true);
      // Switched on without moving the mouse that holds the disc.
      await ev(page, () => document.querySelector("#djMode .dj-auto-switch").click());
      // Loaded and ready on B, but not started while A is held.
      await page.waitForFunction(() => window.__dj.decksDebug().mix.auto?.phase === "ready", null, { timeout: 15000 });
      await page.waitForTimeout(800);
      const during = await ev(page, () => {
        const { decks, mix } = window.__dj.decksDebug();
        return { phase: mix.auto?.phase, bPlaying: decks.B.engine.isPlaying(), lock: decks.B.lock };
      });
      expect(during).toEqual({ phase: "ready", bPlaying: false, lock: null });
    } finally {
      await page.mouse.up();
    }
    await page.waitForFunction(() => window.__dj.decksDebug().mix.auto?.phase === "blend", null, { timeout: 5000 });
    // B starts on the downbeat the join is planned on: measured once it is
    // heard, while the join still plays both.
    await page.waitForFunction(() => {
      const { mixer, mix } = window.__dj.decksDebug();
      return !!mix.auto?.sch && mixer.ctx.currentTime > mix.auto.sch.inStart + 0.3;
    }, null, { timeout: 5000 });
    // In step with A, at A's tempo: the same song at 1x, beats within 10 ms.
    const after = await ev(page, async () => {
      const { decks, mixer } = window.__dj.decksDebug();
      const { phaseOffset } = await import("/js/dj/djDeckClock.js");
      const T = mixer.ctx.currentTime;
      const r = phaseOffset({
        aBeats: decks.A.grid.beats, aPos: decks.A.engine.heardAt(T), aRate: decks.A.engine.getRate(),
        bBeats: decks.B.grid.beats, bPos: decks.B.engine.heardAt(T), bRate: decks.B.engine.getRate(),
      });
      return { rate: decks.B.engine.getRate(), ms: r.ms };
    });
    expect(Math.abs(after.rate - 1)).toBeLessThan(0.005);
    expect(Math.abs(after.ms)).toBeLessThan(10);
    await request.put("/api/dj/queue", { data: { songs: [] } });
    await request.delete(`/api/dj/crates/recent/songs/${JOB_ID}`);
    await request.delete(`/api/dj/crates/recent/songs/${SIBLING_JOB_ID}`);
  });

  test("a song put by hand on the deck Auto-mix waits on is blended in, at its own matched speed", async ({ page, request }) => {
    // Auto-mix kept the speed it matched for the Queue's song and blended
    // the hand-loaded song in at it. The MP3 here is given a 125 BPM grid,
    // so against deck A's 120 its own match is about 0.96x, not the Queue
    // song's 1x. The deck waits at the speed the join's tempo glide starts
    // it at (djPlan.planJoin, the first step's speed: the mean of a curve
    // over its first beat, already gliding towards its own tempo), so the
    // exact speed is the plan's, read in the page.
    await page.route(`**/api/jobs/${MP3_JOB_ID}/beats`, (r) => {
      const beats = Array.from({ length: 12 }, (_, i) => Math.round(i * 0.48 * 1000) / 1000);
      return r.fulfill({ json: { beats, bars: [{ beat: 0, beats_per_bar: 4 }], bpm: 125 } });
    });
    await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID] } });
    await openDj(page);
    await load(page, "A", JOB_ID);
    await seekDeck(page, "A", 0.3);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, ".dj-deck.dj-side-a .dj-platter").scrollIntoViewIfNeeded();
    const box = await dj(page, ".dj-deck.dj-side-a .dj-platter").boundingBox();
    // A hand on A's disc keeps Auto-mix in its ready phase (it waits for the hand).
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.15);
    await page.mouse.down();
    try {
      await ev(page, () => document.querySelector("#djMode .dj-auto-switch").click());
      await page.waitForFunction((id) => {
        const { mix, decks } = window.__dj.decksDebug();
        return mix.auto?.phase === "ready" && decks.B.track?.id === id;
      }, SIBLING_JOB_ID, { timeout: 15000 });
      expect(Math.abs((await deckState(page, "B")).rate - 1)).toBeLessThan(0.005);
      // The MP3 by hand on B, without moving the mouse that holds the disc.
      await ev(page, (id) => document.querySelector(`#catalogList .cat-item.deck-row[data-id="${id}"] .cat-deck-load[data-deck="B"]`).click(), MP3_JOB_ID);
      await page.waitForFunction((id) => {
        const { mix, decks } = window.__dj.decksDebug();
        return mix.auto?.phase === "ready" && mix.auto.track.id === id && decks.B.track?.id === id && !decks.B.loading;
      }, MP3_JOB_ID, { timeout: 15000 });
      // The join Auto-mix plans from A into the MP3, as it plans it: the
      // default join (the MP3 is not in the set), from where it may start
      // in A, at A's speed.
      const waiting = () => ev(page, async () => {
        const { decks, mix } = window.__dj.decksDebug();
        const { planJoin, songBeats } = await import("/js/dj/djPlan.js");
        const side = (d) => ({ id: d.track.id, g: songBeats({ duration: d.track.duration, bpm: d.track.bpm, grid: d.grid }), sections: d.track.sections });
        const pj = planJoin(side(decks.A), side(decks.B), { bars: 16, style: "blend" }, { outMin: mix.auto.outMin, outRate: 1 + decks.A.pct / 100 });
        return { rate: decks.B.engine.getRate(), pct: decks.B.pct, glide: pj.glide, start: pj.steps[0]?.inRate };
      });
      // Auto-mix sets the waiting speed on its next tick after the load.
      await expect.poll(async () => { const w = await waiting(); return Math.abs(w.rate - w.start); }).toBeLessThan(1e-4);
      const b = await waiting();
      expect(b.glide).toBe(true);
      expect(Math.abs(b.pct - (b.start - 1) * 100)).toBeLessThan(0.01);
      // Its own match: the MP3's 125 BPM brought to A's 120, within the
      // glide's first beat, and not the Queue song's 1x (125 BPM, 4 percent off).
      expect(Math.abs((b.start * 125) / 120 - 1)).toBeLessThan(0.01);
      await expect(dj(page, ".dj-qbox-next")).toContainText("E2E MP3 Track");
    } finally {
      await page.mouse.up();
    }
    await page.waitForFunction((id) => {
      const { mix, decks } = window.__dj.decksDebug();
      return mix.auto?.phase === "blend" && mix.auto.track.id === id && decks.B.engine.isPlaying();
    }, MP3_JOB_ID, { timeout: 5000 });
    // The Queue's song was not played: it is still in the Queue, next.
    await expect(dj(page, `.dj-qbox-table tbody tr[data-id="${SIBLING_JOB_ID}"]`)).toBeVisible();
    expect((await (await request.get("/api/dj/queue")).json()).songs).toEqual([SIBLING_JOB_ID]);
    await request.put("/api/dj/queue", { data: { songs: [] } });
    for (const id of [JOB_ID, MP3_JOB_ID]) await request.delete(`/api/dj/crates/recent/songs/${id}`);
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

  test("leaving DJ Mode from the Mode menu, or with Escape, stops both decks", async ({ page }) => {
    await openDj(page);
    // No Close button of its own: the Mode button stays beside it.
    await expect(dj(page, ".dj-head .dj-icon-btn")).toHaveCount(0);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await leaveModeView(page);
    await expect(page.locator("#djMode")).toBeHidden();
    expect((await deckState(page, "A")).playing).toBe(false);

    await chooseMode(page, "dj");
    await expect(page.locator("#djMode")).toBeVisible();
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    expect((await deckState(page, "A")).playing).toBe(true);
    // Focus is on Play, inside DJ Mode.
    await page.keyboard.press("Escape");
    await expect(page.locator("#djMode")).toBeHidden();
    expect((await deckState(page, "A")).playing).toBe(false);
  });

  test("leaving DJ Mode suspends its mixer, and coming back plays again", async ({ page }) => {
    // The mixer's context kept rendering silence through four stretch
    // worklets, the EQs and the meters after DJ Mode closed, for as long
    // as the Studio stayed open: measured, 0.9 s of CPU every 15 s, against
    // 0.05 s suspended.
    const ctxState = () => ev(page, () => window.__dj.decksDebug().mixer.ctx.state);
    await openDj(page);
    await load(page, "A", JOB_ID);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await expect.poll(ctxState).toBe("running");
    await leaveModeView(page);
    await expect.poll(ctxState).toBe("suspended");
    await chooseMode(page, "dj");
    await expect.poll(ctxState).toBe("running");
    await seekDeck(page, "A", 1);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await expect.poll(async () => (await deckState(page, "A")).pos).toBeGreaterThan(1.5);
  });

  test("Simple or Pro sits centred under the crossfader and works from the keyboard", async ({ page }) => {
    await openDj(page);
    await expect(dj(page, ".dj-head .dj-level")).toHaveCount(0);
    const geo = await ev(page, () => {
      const xf = document.querySelector("#djMode .dj-mixer .dj-xf");
      const level = xf.querySelector(":scope > .dj-level");
      const r = (n) => n.getBoundingClientRect();
      const track = r(xf.querySelector(".dj-xf-track"));
      const lv = r(level);
      return { inXf: !!level, gap: lv.top - track.bottom, centre: (lv.left + lv.right) / 2 - (track.left + track.right) / 2, fits: lv.width <= track.width };
    });
    expect(geo.inXf).toBe(true);
    expect(geo.gap).toBeGreaterThanOrEqual(0);
    expect(Math.abs(geo.centre)).toBeLessThan(1);
    expect(geo.fits).toBe(true);
    const simple = dj(page, ".dj-mixer .dj-level-simple");
    const pro = dj(page, ".dj-mixer .dj-level-pro");
    await expect(simple).toHaveAttribute("aria-pressed", "true");
    await expect(dj(page, ".dj-decks")).not.toHaveClass(/is-pro/);
    await simple.focus();
    await page.keyboard.press("Tab");
    await expect(pro).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(pro).toHaveAttribute("aria-pressed", "true");
    await expect(simple).toHaveAttribute("aria-pressed", "false");
    await expect(dj(page, ".dj-decks")).toHaveClass(/is-pro/);
    await expect(pro).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Space");
    await expect(simple).toHaveAttribute("aria-pressed", "true");
    await expect(dj(page, ".dj-decks")).not.toHaveClass(/is-pro/);
    // Still DJ Mode's own keys: Space on the switch did not reach the studio.
    await expect(page.locator("#djMode")).toBeVisible();
  });

  test("Simple keeps a loop, an effect, a solo and an EQ kill set in Pro, says Pro active, and the badge stops them all", async ({ page }) => {
    // Switching to Simple hid Pro's controls while what they had set went on
    // playing, with nothing on screen to say so or to stop it.
    const proState = () => ev(page, () => {
      const { decks } = window.__dj.decksDebug();
      const a = decks.A;
      const solo = Object.keys(a.solo).filter((p) => a.solo[p]);
      return { loop: !!a.loop, engineLoop: !!a.engine.getLoop(), fxOn: a.fx.on, solo, drumsOn: a.engine.partOn("drums"), eq: { ...a.eq }, filter: a.filter };
    });
    const badge = dj(page, ".dj-mixer .dj-pro-badge");
    await openDj(page);
    await load(page, "A", JOB_ID);
    await expect(badge).toBeHidden();
    await dj(page, ".dj-level-pro").click();
    await seekDeck(page, "A", 1.2);
    await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
    await dj(page, '.dj-deck.dj-side-a .dj-chip[data-beats="4"]').click();
    await dj(page, ".dj-deck.dj-side-a .dj-fx-on").click();
    await dj(page, '.dj-deck.dj-side-a .dj-stem-solo[data-part="vocals"]').click();
    for (let i = 0; i < 5; i++) await dj(page, '.dj-mx-col.dj-side-a .dj-eq-ctl[data-band="bass"]').press("PageDown");
    // In Pro its own controls show it: no badge.
    await expect(badge).toBeHidden();
    await dj(page, ".dj-level-simple").click();
    await expect(dj(page, ".dj-decks")).not.toHaveClass(/is-pro/);
    // The switch changed nothing that is heard.
    expect(await proState()).toEqual({ loop: true, engineLoop: true, fxOn: true, solo: ["vocals"], drumsOn: false, eq: { bass: -1, mid: 0, treble: 0 }, filter: 0 });
    await expect(badge).toBeVisible();
    await expect(badge).toHaveText("Pro active");
    const [killed, soloedOut] = await levelsAt(page, [220, 440]);
    await badge.click();
    expect(await proState()).toEqual({ loop: false, engineLoop: false, fxOn: false, solo: [], drumsOn: true, eq: { bass: 0, mid: 0, treble: 0 }, filter: 0 });
    await expect(badge).toBeHidden();
    await expect(dj(page, ".dj-level-simple")).toBeFocused();
    // The bass kill is gone from the sound: the 220 Hz tone is back; and the
    // solo: the drums' 440 Hz tone is back.
    await seekDeck(page, "A", 0.5);
    const [back, drumsBack] = await levelsAt(page, [220, 440]);
    expect(back - killed).toBeGreaterThan(5);
    expect(drumsBack - soloedOut).toBeGreaterThan(30);
    // Pro and back to Simple with nothing set: still no badge.
    await dj(page, ".dj-level-pro").click();
    await dj(page, ".dj-level-simple").click();
    await expect(badge).toBeHidden();
  });
});

test("the Guide marks only what DJ Mode shows, not the studio it covers", async ({ page }) => {
  await openDj(page);
  // DJ Mode makes the studio under it inert. Those controls keep a box, so a
  // check on size alone marked them: empty rings all over the decks.
  await expect(page.locator(".daw-main-col[inert]")).toBeAttached();
  await page.locator("#helpModeBtn").click();
  await expect(page.locator("body")).toHaveClass(/help-mode/);
  await expect(dj(page, ".help-target").first()).toBeAttached();
  await expect(page.locator("[inert] .help-target")).toHaveCount(0);
  await page.locator("#helpModeBtn").click();
  await expect(page.locator("body")).not.toHaveClass(/help-mode/);
});

test("every DJ Mode Guide entry points at a control that is there", async ({ page, request }) => {
  await request.put(`/api/dj/cues/${JOB_ID}`, { data: { cues: [] } });
  // The states some controls appear in: two songs in the Queue (so the
  // Playlist and the Timeline show a transition, and the join editor is
  // built), a list made in DJ Mode (shown as a folder of the side library),
  // a cue point.
  await request.put("/api/dj/queue", { data: { songs: [SIBLING_JOB_ID, MP3_JOB_ID] } });
  const made = await (await request.post("/api/dj/crates", { data: { name: "E2E guide" } })).json();
  await request.post(`/api/dj/crates/${made.id}/songs`, { data: { job_id: JOB_ID } });
  await openDj(page);
  await load(page, "A", JOB_ID);
  await load(page, "B", MP3_JOB_ID);
  await dj(page, ".dj-level-pro").click();
  // The second effect control is Feedback or Decay by the effect chosen:
  // deck A keeps the echo (Feedback), deck B takes the reverb (Decay).
  await dj(page, '.dj-deck.dj-side-b .dj-fx-pick[data-fx="reverb"]').click();
  await expect(dj(page, ".dj-deck.dj-side-b .dj-fx-second")).toHaveAttribute("data-second", "decay");
  await dj(page, ".dj-deck.dj-side-a .dj-pad-play").click();
  await dj(page, ".dj-deck.dj-side-a .dj-jump.is-add").click();
  await expect.poll(async () => (await (await request.get(`/api/dj/cues/${JOB_ID}`)).json()).cues.length).toBe(1);
  await expect(page.locator('#catalogList .deck-collection[data-collection="list"]')).toBeVisible();
  // The golden ring shows only while both decks play in step: both started
  // from the same place on the same context time.
  await ev(page, () => {
    const d = window.__dj.decksDebug().decks;
    d.A.engine.pause();
    const at = d.A.engine.earliest() + 0.05;
    d.A.engine.play({ from: 0.5, at });
    d.B.engine.play({ from: 0.5, at });
  });
  await expect(dj(page, ".dj-platter.is-aligned").first()).toBeAttached();
  const missing = await ev(page, async () => {
    const src = await (await fetch("/js/helpMode.js")).text();
    // DJ Mode's own entries, and the ones on the side library while it is DJ Mode's crate.
    const sels = [
      ...[...src.matchAll(/\['(#djMode [^']+)'/g)].map((m) => m[1]),
      // Closed by the quote that opened it: a selector may hold the other kind.
      ...[...src.matchAll(/\[(["'])(#catalog(?:DeckSort|List \.(?:cat-deck|cat-fits|cat-ondeck|deck-collection|cat-item\.deck-row))(?:(?!\1).)*)\1/g)].map((m) => m[2]),
    ];
    const out = [];
    const visit = async (view) => {
      document.querySelector(`#djMode .dj-tab[data-view="${view}"]`).click();
      await new Promise((r) => setTimeout(r, 300));
    };
    const seen = new Set();
    // The side library's entries exist while the decks show.
    for (const s of sels) if (document.querySelector(s)) seen.add(s);
    for (const view of ["decks", "playlist", "timeline"]) {
      await visit(view);
      for (const s of sels) if (document.querySelector(s)) seen.add(s);
    }
    // Export opens from the Record mix menu.
    document.querySelector("#djMode .dj-rec").click();
    document.querySelector("#djMode .dj-rec-export").click();
    await new Promise((r) => setTimeout(r, 300));
    for (const s of sels) if (document.querySelector(s)) seen.add(s);
    for (const s of sels) if (!seen.has(s)) out.push(s);
    return { out, count: sels.length };
  });
  expect(missing.count).toBeGreaterThan(60);
  // The fixture songs have no sections, and the saved recording is checked
  // by the Record mix test; nothing else may be missing.
  expect(missing.out.filter((s) => !s.includes("dj-jump-section") && !s.includes("dj-rec-save"))).toEqual([]);
  await request.delete(`/api/dj/crates/${made.id}`);
  await request.put("/api/dj/queue", { data: { songs: [] } });
  await request.put(`/api/dj/cues/${JOB_ID}`, { data: { cues: [] } });
  await request.delete(`/api/dj/crates/recent/songs/${JOB_ID}`);
});
