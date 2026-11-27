// DJ Mode (preview mockup), Decks: the live view, MixMeister Fusion's Live
// mode as two decks and a mixer, with the library under them.
//
// Top to bottom: both songs' waveforms around one shared playhead, and
// whether their beats line up; deck A, the mixer and deck B; the library,
// its songs rated against what the decks play, and Auto-mix (djCrate.js).
//
// Each deck has a platter (drag it to nudge the song), Play, Cue and Match
// beat, a speed fader, and its parts: StemDeck's own, so a deck can lose its
// vocals or its bass live. Pro adds beat loops, jump points and effects on
// the decks and three EQ knobs per deck on the mixer.
//
// MOCKUP: Play moves the playheads in silence (no audio is decoded or
// played); the level meters follow the waveform under the playhead. Beat
// lines and loops are timed from the song's BPM, not its beat grid.

import { t, plural } from "../i18n.js";
import { el, button, tx, icon, svg } from "./djUi.js";
import { dj, onChange } from "./djStore.js";
import { peaksOf, defaultDecks } from "./djData.js";
import {
  harmonicMatch, harmonicLevel, playingBpm, matchPct, beatStatus,
  eqDb, eqGain, jogSeconds, platterAngle, fmtTenths, fmtClock, fmtPct, barsToSec,
} from "./djModel.js";
import { createCrate } from "./djCrate.js";

const SPEED_RANGE = 8;
const LOOP_BEATS = [1, 2, 4, 8, 16];
const JUMP_SLOTS = 4;
const PARTS = ["vocals", "drums", "bass", "other"];
const EQ_BANDS = ["treble", "mid", "bass"];
const EFFECTS = ["echo", "filter", "reverb"];
const LEDS = 24;
// The waveform rows show this many beats of each song around the playhead,
// in this many bars.
const WINDOW_BEATS = 32;
const WAVE_BARS = 276;
// Which part each EQ band mostly moves, for the meters.
const BAND_OF = { vocals: "mid", drums: "treble", bass: "bass", other: "mid" };
// The platter's tick ring: one tick every 3 degrees.
const TICKS = 120;

function newDeck(letter) {
  return {
    letter,
    track: null,
    pos: 0,
    playing: false,
    pct: 0,
    loop: null,
    points: Array(JUMP_SLOTS).fill(null),
    jump: -1,
    parts: Object.fromEntries(PARTS.map((p) => [p, true])),
    fx: Object.fromEntries(EFFECTS.map((f) => [f, false])),
    eq: Object.fromEntries(EQ_BANDS.map((b) => [b, 0])),
    vol: 0.8,
    phones: false,
    level: 0,
  };
}

const other = (L) => (L === "A" ? "B" : "A");
const lower = (L) => L.toLowerCase();

// One path of short radial strokes round (c, c), every `step` of the ring.
function tickPath(c, r0, r1, count, every = 1, offset = 0) {
  let d = "";
  for (let i = offset; i < count; i += every) {
    const a = (i / count) * 2 * Math.PI;
    const s = Math.sin(a);
    const k = -Math.cos(a);
    d += `M${(c + s * r0).toFixed(2)} ${(c + k * r0).toFixed(2)}L${(c + s * r1).toFixed(2)} ${(c + k * r1).toFixed(2)}`;
  }
  return d;
}

export function createDecksView() {
  const root = el("section", "dj-decks");
  const decks = { A: newDeck("A"), B: newDeck("B") };
  const mix = { x: 0 };
  let raf = 0;
  let last = 0;
  let shown = false;
  let seeded = false;
  let colours = null;
  const ui = { A: {}, B: {} };

  // ── Waveforms ──

  const over = el("section", "dj-ov");
  tx(over, "dj.dk.wavesAria", "aria-label");
  const ovRow = (L) => {
    const row = el("div", `dj-ov-row dj-side-${lower(L)}`);
    const cell = el("div", "dj-ov-badge");
    const badge = el("span", "dj-letter", L);
    badge.setAttribute("aria-hidden", "true");
    cell.append(badge);
    const strip = el("div", "dj-ov-strip");
    strip.tabIndex = 0;
    strip.setAttribute("role", "slider");
    const canvas = el("canvas", "dj-ov-canvas");
    canvas.setAttribute("aria-hidden", "true");
    const label = el("span", "dj-ov-label");
    strip.append(canvas, label);
    row.append(cell, strip);
    bindScrub(strip, decks[L]);
    Object.assign(ui[L], { ovStrip: strip, ovCanvas: canvas, ovLabel: label });
    return row;
  };
  const status = el("div", "dj-ov-status");
  status.setAttribute("role", "status");
  const statusMain = el("span", "dj-ov-status-main");
  const statusDot = el("span", "dj-dot");
  const statusText = el("span");
  statusMain.append(statusDot, statusText);
  const statusSub = el("span", "dj-ov-status-sub");
  const statusBox = el("div", "dj-ov-status-box");
  statusBox.append(statusMain, statusSub);
  status.append(el("span", "dj-ov-gap"), statusBox);
  const playhead = el("span", "dj-ov-playhead");
  playhead.setAttribute("aria-hidden", "true");
  over.append(ovRow("A"), status, ovRow("B"), playhead);

  // Drag the waveform under the playhead to move through the song, as on a
  // deck's display; arrows step by a beat, Shift by a bar.
  function bindScrub(strip, d) {
    strip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !d.track) return;
      strip.setPointerCapture(e.pointerId);
      strip.classList.add("is-held");
      let x0 = e.clientX;
      const move = (ev) => {
        const w = strip.clientWidth || 1;
        d.pos = Math.max(0, Math.min(d.track.duration, d.pos - ((ev.clientX - x0) / w) * windowSec(d)));
        x0 = ev.clientX;
        paintMotion(d);
      };
      const up = () => {
        strip.classList.remove("is-held");
        strip.removeEventListener("pointermove", move);
        strip.removeEventListener("pointerup", up);
        strip.removeEventListener("pointercancel", up);
      };
      strip.addEventListener("pointermove", move);
      strip.addEventListener("pointerup", up);
      strip.addEventListener("pointercancel", up);
    });
    strip.addEventListener("keydown", (e) => {
      if (!d.track) return;
      const beat = 60 / (d.track.bpm || 120);
      const step = e.shiftKey ? beat * 4 : beat;
      if (e.key === "ArrowRight") d.pos = Math.min(d.track.duration, d.pos + step);
      else if (e.key === "ArrowLeft") d.pos = Math.max(0, d.pos - step);
      else if (e.key === "Home") d.pos = 0;
      else return;
      e.preventDefault();
      paintMotion(d);
    });
  }

  // ── Decks and mixer ──

  const main = el("div", "dj-dk-main");
  main.append(buildDeck(decks.A), buildMixer(), buildDeck(decks.B));

  const crate = createCrate({
    deck: (L) => {
      const d = decks[L];
      return d.track ? { track: d.track, bpm: playingBpm(d.track.bpm, d.pct), key: d.track.key, pos: d.pos, pct: d.pct, playing: d.playing } : null;
    },
    load: (L, tr) => {
      load(decks[L], tr);
      paintDeck(decks[L]);
      paintDeck(decks[other(L)]);
      paintShared();
    },
  });

  root.append(over, main, crate.el);

  // ── Deck ──

  function buildDeck(d) {
    const L = d.letter;
    const u = ui[L];
    const card = el("section", `dj-deck dj-side-${lower(L)}`);
    tx(card, "dj.deck.aria", "aria-label", { letter: L });

    // Head: letter, title, artist and key fit; the tempo at the right.
    const head = el("div", "dj-deck-head");
    const badge = el("span", "dj-letter dj-letter-lg", L);
    badge.setAttribute("aria-hidden", "true");
    const names = el("div", "dj-deck-names");
    const title = el("span", "dj-deck-title");
    const sub = el("span", "dj-deck-sub");
    const artist = el("span", "dj-deck-artist");
    const fit = el("span", "dj-fit");
    const fitDot = el("span", "dj-dot");
    const fitText = el("span");
    fit.append(fitDot, fitText);
    sub.append(artist, fit);
    names.append(title, sub);
    const tempo = el("div", "dj-deck-tempo");
    const bpm = el("span", "dj-deck-bpm");
    const bpmSub = el("span", "dj-deck-bpm-sub");
    tempo.append(bpm, bpmSub);
    head.append(badge, names, tempo);

    // Platter
    const platter = el("div", "dj-platter");
    platter.tabIndex = 0;
    platter.setAttribute("role", "slider");
    tx(platter, "dj.dk.platter", "aria-label", { letter: L });
    platter.append(el("span", "dj-platter-rim"), el("span", "dj-platter-groove"), el("span", "dj-platter-face"));
    const ps = svg("svg", { class: "dj-platter-svg", viewBox: "0 0 208 208", "aria-hidden": "true" });
    const maskId = `djPlatterMask${L}`;
    const defs = svg("defs");
    const mask = svg("mask", { id: maskId });
    const maskArc = svg("circle", { cx: 104, cy: 104, r: 100.75, fill: "none", stroke: "#fff", "stroke-width": 8, pathLength: 1000, transform: "rotate(-90 104 104)", "stroke-dasharray": "0 1000" });
    mask.append(maskArc);
    defs.append(mask);
    const ticksDim = svg("path", { class: "dj-platter-tick", d: tickPath(104, 99, 102.5, TICKS, 2, 0) });
    const ticksMid = svg("path", { class: "dj-platter-tick is-mid", d: tickPath(104, 99, 102.5, TICKS, 2, 1) });
    const ticksLit = svg("path", { class: "dj-platter-tick is-lit", d: tickPath(104, 99, 102.5, TICKS), mask: `url(#${maskId})` });
    const spin = svg("g", { class: "dj-platter-spin" });
    for (let k = 0; k < 5; k++) spin.append(svg("circle", { cx: 104, cy: 31.5, r: 1, transform: `rotate(${k * 75} 104 104)` }));
    const jumpDots = svg("g", { class: "dj-platter-jumps" });
    const needle = svg("line", { class: "dj-platter-needle", x1: 104, y1: 9, x2: 104, y2: 15 });
    ps.append(defs, ticksDim, ticksMid, ticksLit, spin, jumpDots, needle);
    const centre = el("div", "dj-platter-centre");
    const remLabel = tx(el("span", "dj-platter-label"), "dj.dk.remain");
    const remain = el("span", "dj-platter-time");
    const remMain = el("span");
    const remTenth = el("span", "dj-platter-tenth");
    remain.append(remMain, remTenth);
    const pitch = el("span", "dj-platter-pitch");
    const pitchBpm = el("span", "dj-platter-pitch-bpm");
    const pitchPct = el("span");
    pitch.append(pitchBpm, el("span", "dj-platter-rule"), pitchPct);
    centre.append(remLabel, remain, pitch);
    platter.append(ps, centre);
    bindPlatter(platter, d);

    // Transport, loops and jump points
    const controls = el("div", "dj-deck-controls");
    const tport = el("div", "dj-deck-tport");
    const play = button("dj-pad dj-pad-play", () => {
      if (!d.track) return;
      d.playing = !d.playing;
      paintDeck(d);
      syncLoop();
    });
    tx(play, "dj.dk.playAria", "aria-label", { letter: L });
    const playIcon = el("span", "dj-pad-icon");
    const playText = el("span");
    play.append(playIcon, playText);
    const cue = button("dj-pad dj-pad-cue", () => {
      d.playing = false;
      d.pos = 0;
      d.jump = -1;
      paintDeck(d);
    });
    cue.append(icon("stopFill", 18, 1.5), tx(el("span"), "dj.deck.cue"), tx(el("span", "dj-pad-sub"), "dj.dk.cueSub"));
    tx(cue, "dj.dk.cueAria", "aria-label", { letter: L });
    const sync = button("dj-pad dj-pad-sync", () => {
      const o = decks[other(L)];
      if (!d.track?.bpm || !o.track?.bpm) return;
      d.pct = matchPct(d.track.bpm, playingBpm(o.track.bpm, o.pct), SPEED_RANGE);
      paintDeck(d);
      paintShared();
    });
    sync.append(icon("matchBeat", 18, 1.5), tx(el("span"), "dj.dk.match"));
    tx(sync, "dj.dk.matchAria", "aria-label", { letter: L });
    tport.append(play, cue, sync);

    const loops = el("div", "dj-deck-group dj-pro-only");
    loops.append(tx(el("span", "dj-cap"), "dj.dk.loop"));
    const loopBox = el("div", "dj-chips");
    const loopBtns = LOOP_BEATS.map((n) => {
      const b = button("dj-chip", () => {
        if (!d.track) return;
        if (d.loop?.beats === n) d.loop = null;
        else {
          const len = barsToSec(n, d.track.bpm || 120, 1);
          d.loop = { beats: n, start: d.pos, end: Math.min(d.track.duration, d.pos + len) };
        }
        paintDeck(d);
      });
      b.dataset.beats = String(n);
      b.textContent = String(n);
      tx(b, "dj.dk.loopBeats", "aria-label", () => ({ beats: plural("dj.dk.beats", n) }));
      return b;
    });
    loopBox.append(...loopBtns);
    loops.append(loopBox);

    const jumps = el("div", "dj-deck-group dj-pro-only");
    jumps.append(tx(el("span", "dj-cap"), "dj.dk.jump"));
    const jumpBox = el("div", "dj-chips");
    const jumpBtns = Array.from({ length: JUMP_SLOTS }, (_, k) => {
      const b = button(`dj-chip dj-jump dj-jump-${k + 1}`, (e) => {
        if (!d.track) return;
        const p = d.points[k];
        if (!p) {
          d.points[k] = { n: k + 1, sec: d.pos };
          d.jump = k;
        } else if (e.shiftKey) {
          d.points[k] = null;
          if (d.jump === k) d.jump = -1;
        } else {
          d.pos = p.sec;
          d.jump = k;
        }
        paintDeck(d);
      });
      return b;
    });
    jumpBox.append(...jumpBtns);
    jumps.append(jumpBox);
    controls.append(tport, loops, jumps);

    // Speed fader, on the deck's edge next to the mixer.
    const speedBox = el("div", "dj-speed");
    const speed = el("input", "dj-fader dj-fader-tall");
    speed.type = "range";
    speed.min = String(-SPEED_RANGE);
    speed.max = String(SPEED_RANGE);
    speed.step = "0.1";
    tx(speed, "dj.dk.speedAria", "aria-label", { letter: L });
    speed.addEventListener("input", () => { d.pct = Number(speed.value); paintDeck(d); paintShared(); });
    speed.addEventListener("dblclick", () => { d.pct = 0; paintDeck(d); paintShared(); });
    speedBox.append(tx(el("span", "dj-cap"), "dj.dk.speed"), speed, tx(el("span", "dj-speed-range"), "dj.dk.speedRange", "text", { n: SPEED_RANGE }));

    const stage = el("div", "dj-deck-stage");
    if (L === "A") stage.append(platter, controls, speedBox);
    else stage.append(speedBox, controls, platter);

    // Parts and effects
    const foot = el("div", "dj-deck-foot");
    const parts = el("div", "dj-deck-group dj-deck-parts");
    parts.append(tx(el("span", "dj-cap"), "dj.dk.parts"));
    const partBox = el("div", "dj-chips");
    const partBtns = {};
    for (const p of PARTS) {
      const b = button(`dj-chip dj-part dj-stem-${p}`, () => {
        d.parts[p] = !d.parts[p];
        paintDeck(d);
      });
      b.append(el("span", "dj-part-mark"), tx(el("span"), `stem.${p}`));
      tx(b, "dj.dk.partAria", "aria-label", () => ({ part: t(`stem.${p}`), letter: L }));
      partBox.append(b);
      partBtns[p] = b;
    }
    parts.append(partBox);
    const fx = el("div", "dj-deck-group dj-deck-fx dj-pro-only");
    fx.append(tx(el("span", "dj-cap"), "dj.dk.effects"));
    const fxBox = el("div", "dj-chips");
    for (const f of EFFECTS) {
      const b = button("dj-chip");
      tx(b, `dj.dk.fx.${f}`);
      tx(b, "dj.dk.fxTitle", "title");
      b.setAttribute("aria-pressed", "false");
      bindHold(b, (on) => { d.fx[f] = on; b.setAttribute("aria-pressed", String(on)); });
      fxBox.append(b);
    }
    fx.append(fxBox);
    foot.append(parts, fx);

    card.append(head, stage, foot);
    Object.assign(u, {
      title, artist, fit, fitText, bpm, bpmSub, platter, maskArc, spin, jumpDots, remMain, remTenth, pitchBpm, pitchPct,
      play, playIcon, playText, speed, loopBtns, jumpBtns, partBtns,
    });
    return card;
  }

  // A platter: drag round it to move the song (a full turn is 1.8 s, as on
  // a turntable at 33 RPM); Left and Right nudge it from the keyboard.
  function bindPlatter(p, d) {
    let lastAngle = 0;
    const angleOf = (e) => {
      const r = p.getBoundingClientRect();
      return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
    };
    p.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !d.track) return;
      e.preventDefault();
      p.focus({ preventScroll: true });
      p.setPointerCapture(e.pointerId);
      p.classList.add("is-held");
      lastAngle = angleOf(e);
      const move = (ev) => {
        const a = angleOf(ev);
        let delta = a - lastAngle;
        if (delta > Math.PI) delta -= 2 * Math.PI;
        if (delta < -Math.PI) delta += 2 * Math.PI;
        lastAngle = a;
        d.pos = Math.max(0, Math.min(d.track.duration, d.pos + jogSeconds(delta)));
        paintMotion(d);
      };
      const up = () => {
        p.classList.remove("is-held");
        p.removeEventListener("pointermove", move);
        p.removeEventListener("pointerup", up);
        p.removeEventListener("pointercancel", up);
      };
      p.addEventListener("pointermove", move);
      p.addEventListener("pointerup", up);
      p.addEventListener("pointercancel", up);
    });
    p.addEventListener("keydown", (e) => {
      if (!d.track) return;
      const step = e.shiftKey ? 1 : 0.1;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") d.pos = Math.min(d.track.duration, d.pos + step);
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") d.pos = Math.max(0, d.pos - step);
      else return;
      e.preventDefault();
      paintMotion(d);
    });
  }

  // A button that is on only while held: pointer, Space or Enter.
  function bindHold(b, set) {
    const off = () => set(false);
    b.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      b.setPointerCapture(e.pointerId);
      set(true);
    });
    b.addEventListener("pointerup", off);
    b.addEventListener("pointercancel", off);
    b.addEventListener("keydown", (e) => {
      if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); set(true); }
    });
    b.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") off(); });
    b.addEventListener("blur", off);
  }

  // ── Mixer ──

  function buildMixer() {
    const card = el("section", "dj-mixer");
    tx(card, "dj.mixer.title", "aria-label");
    const cols = el("div", "dj-mx-cols");
    cols.append(buildChannel(decks.A), el("span", "dj-mx-rule"), buildChannel(decks.B));

    const xf = el("div", "dj-xf");
    const xfHead = el("div", "dj-xf-head");
    const endA = el("span", "dj-xf-end dj-side-a", "A");
    const endB = el("span", "dj-xf-end dj-side-b", "B");
    endA.setAttribute("aria-hidden", "true");
    endB.setAttribute("aria-hidden", "true");
    xfHead.append(endA, tx(el("span", "dj-xf-label"), "dj.dk.blend"), endB);
    const xfTrack = el("div", "dj-xf-track");
    const xfInput = el("input", "dj-xf-input");
    xfInput.type = "range";
    xfInput.min = "-100";
    xfInput.max = "100";
    tx(xfInput, "dj.dk.blend", "aria-label");
    xfTrack.append(xfInput);
    const paintXf = () => {
      xfInput.value = String(Math.round(mix.x * 100));
      xfInput.setAttribute("aria-valuetext", Math.abs(mix.x) < 0.005 ? t("dj.mixer.centre") : t(mix.x < 0 ? "dj.mixer.towardA" : "dj.mixer.towardB", { pct: Math.round(Math.abs(mix.x) * 100) }));
    };
    xfInput.addEventListener("input", () => { mix.x = Number(xfInput.value) / 100; paintXf(); });
    xfInput.addEventListener("dblclick", () => { mix.x = 0; paintXf(); });
    xf.append(xfHead, xfTrack);
    ui.paintXf = paintXf;

    card.append(cols, xf);
    return card;
  }

  function buildChannel(d) {
    const L = d.letter;
    const u = ui[L];
    const col = el("div", `dj-mx-col dj-side-${lower(L)}`);
    col.append(tx(el("span", "dj-mx-name"), "dj.deck.aria", "text", { letter: L }));

    const knobs = el("div", "dj-mx-knobs dj-pro-only");
    u.knobs = EQ_BANDS.map((band) => {
      const k = makeKnob({
        labelKey: `dj.dk.eq.${band}`,
        aria: () => t("dj.dk.eqAria", { band: t(`dj.dk.eq.${band}`), letter: L }),
        get: () => d.eq[band],
        set: (v) => { d.eq[band] = v; },
      });
      knobs.append(k.wrap);
      return k;
    });

    const phones = button("dj-phones", () => { d.phones = !d.phones; paintDeck(d); });
    const phonesText = el("span");
    phones.append(icon("phones", 15, 1.6), phonesText);
    tx(phones, "dj.dk.phonesAria", "aria-label", { letter: L });

    const strip = el("div", "dj-mx-strip");
    const meter = el("div", "dj-led");
    meter.setAttribute("aria-hidden", "true");
    const leds = Array.from({ length: LEDS }, () => el("span", "dj-led-seg"));
    // Built top to bottom; lit from the bottom.
    meter.append(...leds.slice().reverse());
    const vol = el("input", "dj-fader");
    vol.type = "range";
    vol.min = "0";
    vol.max = "100";
    tx(vol, "dj.dk.volumeAria", "aria-label", { letter: L });
    vol.addEventListener("input", () => { d.vol = Number(vol.value) / 100; paintDeck(d); });
    strip.append(meter, vol);

    col.append(knobs, phones, strip, tx(el("span", "dj-mx-cap"), "dj.dk.volume"));
    Object.assign(u, { phones, phonesText, vol, leds, lit: -1 });
    return col;
  }

  // A rotary knob: drag up or down, arrows step it, Home kills the band,
  // End is full boost, double-click or 0 sets it flat.
  function makeKnob({ labelKey, aria, get, set }) {
    const wrap = el("div", "dj-eq");
    const k = el("div", "dj-eq-ctl");
    k.tabIndex = 0;
    k.setAttribute("role", "slider");
    k.setAttribute("aria-valuemin", "-1");
    k.setAttribute("aria-valuemax", "1");
    const s = svg("svg", { viewBox: "0 0 40 40", "aria-hidden": "true" });
    const trackArc = svg("path", { class: "dj-eq-track", d: arc(-135, 135) });
    const valArc = svg("path", { class: "dj-eq-val" });
    const cap = svg("circle", { class: "dj-eq-cap", cx: 20, cy: 20, r: 11 });
    const ptr = svg("path", { class: "dj-eq-ptr" });
    s.append(trackArc, valArc, cap, ptr);
    k.append(s);
    wrap.append(k, tx(el("span", "dj-eq-name"), labelKey));
    const clampV = (v) => Math.max(-1, Math.min(1, Math.round(v * 100) / 100));
    const paint = () => {
      const v = get();
      const a = v * 135;
      valArc.setAttribute("d", arc(-135, a));
      const rad = (a * Math.PI) / 180;
      ptr.setAttribute("d", `M20 20L${(20 + 10 * Math.sin(rad)).toFixed(2)} ${(20 - 10 * Math.cos(rad)).toFixed(2)}`);
      k.setAttribute("aria-valuenow", String(v));
      const db = eqDb(v);
      k.setAttribute("aria-valuetext", db === -Infinity ? t("dj.dk.eqKill") : t("dj.ex.db", { db: `${db > 0 ? "+" : db < 0 ? "−" : ""}${Math.abs(db).toFixed(1)}` }));
      k.setAttribute("aria-label", aria());
    };
    const put = (v) => { set(clampV(v)); paint(); };
    k.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      k.focus({ preventScroll: true });
      k.setPointerCapture(e.pointerId);
      const y0 = e.clientY;
      const v0 = get();
      const move = (ev) => put(v0 + (y0 - ev.clientY) / 110);
      const up = () => {
        k.removeEventListener("pointermove", move);
        k.removeEventListener("pointerup", up);
        k.removeEventListener("pointercancel", up);
      };
      k.addEventListener("pointermove", move);
      k.addEventListener("pointerup", up);
      k.addEventListener("pointercancel", up);
    });
    k.addEventListener("dblclick", () => put(0));
    k.addEventListener("keydown", (e) => {
      const v = get();
      const step = e.shiftKey ? 0.2 : 0.05;
      if (e.key === "ArrowUp" || e.key === "ArrowRight") put(v + step);
      else if (e.key === "ArrowDown" || e.key === "ArrowLeft") put(v - step);
      else if (e.key === "PageUp") put(v + 0.2);
      else if (e.key === "PageDown") put(v - 0.2);
      else if (e.key === "Home") put(-1);
      else if (e.key === "End") put(1);
      else if (e.key === "0") put(0);
      else return;
      e.preventDefault();
    });
    paint();
    return { wrap, paint };
  }

  // An arc of the knob's ring from a0 to a1 degrees (0 is straight up).
  function arc(a0, a1) {
    if (a1 - a0 < 0.5) return "";
    const r = 16;
    const pt = (a) => {
      const rad = (a * Math.PI) / 180;
      return `${(20 + r * Math.sin(rad)).toFixed(2)} ${(20 - r * Math.cos(rad)).toFixed(2)}`;
    };
    return `M${pt(a0)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${pt(a1)}`;
  }

  // ── Loading ──

  function load(d, tr, seed = null) {
    d.track = tr;
    d.pos = seed?.pos ?? 0;
    d.playing = false;
    d.pct = 0;
    d.loop = null;
    // FAKE: a song loaded by hand gets one jump point, its start.
    d.points = seed?.points ? seed.points.map((p) => (p ? { ...p } : null)) : [{ key: "dj.dk.point.intro", sec: 0 }, null, null, null];
    d.jump = seed?.jump ?? -1;
    for (const p of PARTS) d.parts[p] = seed?.parts?.[p] ?? true;
    if (seed) {
      for (const b of EQ_BANDS) d.eq[b] = seed.eq?.[b] ?? 0;
      if (seed.vol != null) d.vol = seed.vol;
      if (seed.phones != null) d.phones = seed.phones;
    }
    if (seed?.loopBeats && tr) {
      const len = barsToSec(seed.loopBeats, tr.bpm || 120, 1);
      d.loop = { beats: seed.loopBeats, start: d.pos, end: Math.min(tr.duration, d.pos + len) };
    }
  }

  function seedDecks() {
    if (seeded || !dj.library.length) return;
    seeded = true;
    const s = defaultDecks(dj.library);
    if (s.A) load(decks.A, s.A.track, s.A);
    if (s.B) {
      load(decks.B, s.B.track, s.B);
      // FAKE: deck B was matched to deck A's beat.
      if (s.B.matchTo?.bpm && s.B.track.bpm) decks.B.pct = matchPct(s.B.track.bpm, s.B.matchTo.bpm, SPEED_RANGE);
    }
    mix.x = s.mixer?.x ?? 0;
  }

  // ── Paint ──

  const pointName = (p) => (p.key ? t(p.key) : t("dj.dk.pointN", { n: p.n }));
  const fill = (input, f) => input.style.setProperty("--fill", `${(Math.max(0, Math.min(1, f)) * 100).toFixed(1)}%`);

  /** Everything about a deck that changes on a click, not every frame. */
  function paintDeck(d) {
    const u = ui[d.letter];
    const tr = d.track;
    const o = decks[other(d.letter)];
    u.title.textContent = tr ? tr.title : t("dj.deck.empty");
    u.title.title = tr && !tr.real ? t("dj.fakeTagTitle") : "";
    u.artist.textContent = tr?.artist || "";
    const lvl = tr && o.track ? harmonicLevel(harmonicMatch(tr.key, o.track.key)) : "unknown";
    u.fit.hidden = !tr || !o.track;
    u.fit.className = `dj-fit is-${lvl === "ok" ? "good" : lvl}`;
    u.fitText.textContent = lvl === "bad" ? t("dj.dk.keyClash", { letter: o.letter }) : lvl === "unknown" ? t("dj.dk.keyUnknown") : t("dj.dk.keyFits", { letter: o.letter });
    const play = playingBpm(tr?.bpm, d.pct);
    u.bpm.textContent = play ? play.toFixed(1) : "-";
    u.bpmSub.textContent = tr?.bpm ? t("dj.dk.bpmSub", { bpm: Number(tr.bpm.toFixed(1)) }) : "";
    u.playIcon.replaceChildren(icon(d.playing ? "pauseFill" : "playFill", 18, 1.5));
    u.playText.textContent = t(d.playing ? "dj.deck.pause" : "dj.deck.play");
    u.play.setAttribute("aria-pressed", String(d.playing));
    u.speed.value = String(d.pct);
    fill(u.speed, (d.pct + SPEED_RANGE) / (2 * SPEED_RANGE));
    u.speed.setAttribute("aria-valuetext", t("dj.deck.tempoText", { pct: fmtPct(d.pct), bpm: play ? play.toFixed(1) : "-" }));
    u.pitchBpm.textContent = play ? play.toFixed(1) : "-";
    u.pitchPct.textContent = t("dj.deck.pct", { pct: fmtPct(d.pct) });
    for (const b of u.loopBtns) b.setAttribute("aria-pressed", String(d.loop?.beats === Number(b.dataset.beats)));
    u.jumpBtns.forEach((b, k) => {
      const p = d.points[k];
      b.classList.toggle("is-add", !p);
      if (p) {
        b.textContent = pointName(p);
        b.setAttribute("aria-pressed", String(d.jump === k));
        b.setAttribute("aria-label", t("dj.dk.jumpTo", { name: pointName(p), time: fmtClock(p.sec) }));
        b.title = t("dj.dk.jumpTitle");
      } else {
        b.textContent = t("dj.dk.add");
        b.removeAttribute("aria-pressed");
        b.setAttribute("aria-label", t("dj.dk.addTitle"));
        b.title = t("dj.dk.addTitle");
      }
    });
    u.jumpDots.replaceChildren();
    if (tr) {
      d.points.forEach((p, k) => {
        if (!p) return;
        const dot = svg("circle", { class: `dj-jump-${k + 1}`, cx: 104, cy: 13.5, r: 2.4, transform: `rotate(${((p.sec / tr.duration) * 360).toFixed(2)} 104 104)` });
        u.jumpDots.append(dot);
      });
    }
    for (const p of PARTS) u.partBtns[p].setAttribute("aria-pressed", String(d.parts[p]));
    u.phones.setAttribute("aria-pressed", String(d.phones));
    u.phonesText.textContent = t(d.phones ? "dj.dk.phonesOn" : "dj.dk.phonesOff");
    u.vol.value = String(Math.round(d.vol * 100));
    fill(u.vol, d.vol);
    u.vol.setAttribute("aria-valuetext", `${Math.round(d.vol * 100)}%`);
    for (const k of u.knobs) k.paint();
    u.ovStrip.setAttribute("aria-label", tr ? t("dj.dk.overAria", { letter: d.letter, title: tr.title }) : t("dj.deck.empty"));
    paintMotion(d);
  }

  /** What moves while a deck plays: the waveform, the platter, the times. */
  function paintMotion(d) {
    const u = ui[d.letter];
    const tr = d.track;
    const dur = tr?.duration || 1;
    const f = Math.min(1, d.pos / dur);
    u.maskArc.setAttribute("stroke-dasharray", `${(f * 1000).toFixed(1)} 1000`);
    u.spin.setAttribute("transform", `rotate(${platterAngle(d.pos).toFixed(1)} 104 104)`);
    const rem = fmtTenths(Math.max(0, dur - d.pos));
    const dot = rem.lastIndexOf(".");
    const main = tr ? `−${rem.slice(0, dot)}` : "-";
    const tenth = tr ? rem.slice(dot) : "";
    if (u.remMain.textContent !== main) u.remMain.textContent = main;
    if (u.remTenth.textContent !== tenth) u.remTenth.textContent = tenth;
    u.platter.setAttribute("aria-valuetext", t("dj.dk.platterText", { time: fmtClock(d.pos), left: fmtClock(dur - d.pos) }));
    const label = tr ? t("dj.dk.overLabel", { title: tr.title, time: fmtClock(d.pos) }) : t("dj.deck.empty");
    if (u.ovLabel.textContent !== label) u.ovLabel.textContent = label;
    u.ovStrip.setAttribute("aria-valuemin", "0");
    u.ovStrip.setAttribute("aria-valuemax", String(Math.round(dur)));
    u.ovStrip.setAttribute("aria-valuenow", String(Math.round(d.pos)));
    u.ovStrip.setAttribute("aria-valuetext", fmtClock(d.pos));
    drawWave(d);
  }

  /** The beat status between the waveforms, and the library's ratings. */
  function paintShared() {
    const a = decks.A;
    const b = decks.B;
    const s = beatStatus(playingBpm(a.track?.bpm, a.pct), playingBpm(b.track?.bpm, b.pct));
    status.classList.toggle("is-lined", s.lined);
    statusText.textContent = t(s.lined ? "dj.dk.lined" : "dj.dk.apart");
    statusSub.textContent = s.lined
      ? t("dj.dk.linedSub", { bpm: Number(s.a.toFixed(1)) })
      : t("dj.dk.apartSub", { a: s.a == null ? "-" : s.a.toFixed(1), b: s.b == null ? "-" : s.b.toFixed(1) });
    ui.paintXf();
    crate.paint();
  }

  function paintAll() {
    paintDeck(decks.A);
    paintDeck(decks.B);
    paintShared();
  }

  // ── Waveform drawing ──
  // Each row shows WINDOW_BEATS of its song centred on the playhead, so two
  // decks at the same tempo scroll at the same speed and their beat lines
  // can be seen to meet. Played is grey, still to come the deck's colour.

  const windowSec = (d) => (WINDOW_BEATS * 60) / (d.track?.bpm || 120);

  function readColours() {
    const css = getComputedStyle(root);
    const v = (n) => css.getPropertyValue(n).trim();
    colours = { A: v("--dj-a"), B: v("--dj-b"), played: v("--dj-played"), bar: v("--dj-beat-bar"), beat: v("--dj-beat"), loop: v("--dj-loop-bg") };
  }

  function drawWave(d) {
    const u = ui[d.letter];
    const c = u.ovCanvas;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (!w || !h) return;
    if (!colours) readColours();
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const tr = d.track;
    if (!tr) return;
    const win = windowSec(d);
    const from = d.pos - win / 2;
    const pxPerSec = w / win;
    // Beat lines from the BPM, every fourth stronger.
    const beat = 60 / (tr.bpm || 120);
    for (let k = Math.ceil(from / beat); k * beat <= from + win; k++) {
      if (k < 0) continue;
      ctx.fillStyle = k % 4 === 0 ? colours.bar : colours.beat;
      ctx.fillRect(Math.round((k * beat - from) * pxPerSec), 0, 1, h);
    }
    if (d.loop) {
      ctx.fillStyle = colours.loop;
      ctx.fillRect((d.loop.start - from) * pxPerSec, 0, (d.loop.end - d.loop.start) * pxPerSec, h);
    }
    const pk = peaksOf(tr);
    if (!pk) return;
    const on = PARTS.filter((p) => d.parts[p]);
    const all = on.length === PARTS.length;
    const n = pk.all.length;
    const top = 6;
    const mid = h / 2;
    const half = ((h - top * 2) / 2) * (40 / 48);
    const step = w / WAVE_BARS;
    const bw = Math.max(1, step * 0.6);
    const read = (i) => {
      if (all) return pk.all[i] || 0;
      let v = 0;
      for (const p of on) if (pk[p][i] > v) v = pk[p][i];
      return v;
    };
    for (let k = 0; k < WAVE_BARS; k++) {
      const sec = from + (k + 0.5) * (win / WAVE_BARS);
      if (sec < 0 || sec > tr.duration) continue;
      const fi = Math.min(n - 1.001, (sec / tr.duration) * n);
      const i = Math.floor(fi);
      const v = read(i) * (1 - (fi - i)) + read(i + 1) * (fi - i);
      const hh = Math.max(0.35, v * half);
      ctx.fillStyle = sec < d.pos ? colours.played : colours[d.letter];
      ctx.fillRect(k * step + (step - bw) / 2, mid - hh, bw, hh * 2);
    }
  }

  // ── Meters ──

  function levelOf(d) {
    const tr = d.track;
    const pk = tr && peaksOf(tr);
    if (!pk || !d.playing) return 0;
    const i = Math.min(pk.all.length - 1, Math.floor((d.pos / tr.duration) * pk.all.length));
    let sum = 0;
    for (const p of PARTS) if (d.parts[p]) sum += (pk[p][i] || 0) * eqGain(d.eq[BAND_OF[p]]);
    const filter = d.fx.filter ? 0.6 : 1;
    return Math.min(1, (sum / 2) * d.vol * filter * 1.25);
  }

  function paintMeters() {
    for (const L of ["A", "B"]) {
      const d = decks[L];
      d.level = d.level * 0.55 + levelOf(d) * 0.45;
      const u = ui[L];
      const n = Math.round(d.level * LEDS);
      if (n === u.lit) continue;
      u.lit = n;
      u.leds.forEach((s, i) => s.classList.toggle("is-on", i < n));
    }
  }

  // ── Silent playback ──

  function tick(now) {
    raf = 0;
    if (!shown) return;
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    for (const d of [decks.A, decks.B]) {
      if (!d.playing || !d.track) continue;
      d.pos += dt * (1 + d.pct / 100);
      if (d.loop && d.pos >= d.loop.end) d.pos = d.loop.start + (d.pos - d.loop.end);
      if (d.pos >= d.track.duration) {
        d.pos = d.track.duration;
        d.playing = false;
        paintDeck(d);
      } else paintMotion(d);
    }
    paintMeters();
    crate.tick();
    syncLoop();
  }

  function syncLoop() {
    const any = decks.A.playing || decks.B.playing || decks.A.level > 0.01 || decks.B.level > 0.01;
    if (shown && any && !raf) {
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }
  }

  const resize = () => {
    if (!shown) return;
    drawWave(decks.A);
    drawWave(decks.B);
  };
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;

  const paintLevel = () => root.classList.toggle("is-pro", dj.pro);
  onChange((what) => { if (what === "level") paintLevel(); });
  paintLevel();

  return {
    el: root,
    show() {
      shown = true;
      seedDecks();
      colours = null;
      paintAll();
      ro?.observe(ui.A.ovCanvas);
      ro?.observe(ui.B.ovCanvas);
      syncLoop();
    },
    hide() {
      shown = false;
      // Leaving the view stops the decks: nothing runs where it cannot be seen.
      decks.A.playing = false;
      decks.B.playing = false;
      cancelAnimationFrame(raf);
      raf = 0;
      ro?.disconnect();
    },
    update(what) {
      if (!shown || what === "level") return;
      if (what === "language") colours = null;
      paintAll();
      if (what === "language") crate.relabel();
    },
  };
}
