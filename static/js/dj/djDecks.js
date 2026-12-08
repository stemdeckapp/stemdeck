// DJ Mode, Decks: two decks and a mixer playing the library's songs, with
// the Queue under them.
//
// Top to bottom: both songs' waveforms around one shared playhead, and
// whether their beats line up; deck A, the mixer and deck B; the Queue and
// Auto-mix (djQueue.js). Songs come from the side library beside DJ Mode
// (djLibrary.js): its A and B buttons, Enter, a drop on a deck; and from the
// Playlist's A and B (djStore.loadOnDeck).
//
// Each deck plays a song's stems (djDeckEngine.js) through the mixer
// (djMixer.js). A deck has a platter (drag it to move the song by hand), Play, Cue
// and Match beat, a speed fader that keeps the key, and its parts:
// StemDeck's own, so a deck can lose its vocals or its bass live. Pro adds
// beat loops and jump points on the song's beat grid, effects held on the
// deck, and three EQ knobs per deck on the mixer.

import { t, plural, getLanguage, hasKey } from "../i18n.js";
import { sectionDisplayName } from "../sections.js";
import { el, button, pressButton, tx, icon, svg } from "./djUi.js";
import { dj, onChange, change, setPro, setNow, setIds, setDeckLoader, setSetPlayer, setRun, setRunLock, layout } from "./djStore.js";
import { peaksOf, loadPeaks, loadGrid, gridOf } from "./djData.js";
import {
  harmonicMatch, harmonicLevel, playingBpm, beatStatus, beatMatch,
  eqDb, jogSeconds, spinStep, fmtTenths, fmtClock, fmtPct, partsHeard, joinFor, BEATS_PER_BAR,
} from "./djModel.js";
import {
  songBeats, planJoin, joinSchedule, joinStateAt, songTimeAt, songAt, joinAt, armDue, SPEED_RANGE,
} from "./djPlan.js";
import {
  beatLoop, beatIndexAt, beatTime, downbeatSet, localBpm, matchRate, alignTarget, nearestBeat,
  beatPhase, beatScale, lockRate, phaseOffset, smoothPhase, phaseState,
} from "./djDeckClock.js";
import { createDeckEngine, PARTS } from "./djDeckEngine.js";
import { getMixer, mixerIfMade, EQ_BANDS } from "./djMixer.js";
import {
  FX_EFFECTS, FX_BEATS, FX_PARTS, FX_DEFAULTS, FX_SECOND, FX_SETTINGS, FX_FEEDBACK_MAX, fxParams, fxSettings, beatLabel, filterSetting, onAfterRelease,
} from "./djFx.js";
import { fetchCues, saveCues, notePlayed } from "./djApi.js";
import { createQueue } from "./djQueue.js";
import { createLibraryLink } from "./djLibrary.js";
import { TRACK_DRAG_TYPE, TRACK_TRASHED_EVENT } from "../catalog.js";
import { bindReset } from "../controlReset.js";
import { partsOf } from "./djWave.js";
import { createStrip } from "./djStrip.js";
import { STEM_COLORS } from "../constants.js";

const LOOP_BEATS = [1, 2, 4, 8, 16];
// The most jump points a deck shows: its sections, then its cue points.
const MAX_POINTS = 8;
const MAX_CUES = 8;
const LEDS = 24;
// The meters show 36 dB, 1.5 dB a segment.
const METER_DB = 36;
// The waveform strips show this many beats of each song around the playhead.
const WINDOW_BEATS = 32;
// The platter's tick ring: one tick every 3 degrees.
const TICKS = 120;
// The disc's strobe ring: this many dots, every STROBE_HI-th one large and
// in the deck's colour, so the turning reads at a glance.
const STROBE_DOTS = 60;
const STROBE_HI = 5;
// A disc at rest, before the first frame of its song.
const SPIN_REST = Object.freeze({ angle: 0, ease: 0, speed: 0, pos: null });
// Reduced motion: the disc stays still and its strobe ring lights while the
// deck plays, instead of turning (dj.css has the same query).
const reducedMotion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
// Auto-mix loads the next song this long before its join starts (where
// and how it goes are the set's plan's, djPlan.js); it arms the join
// djPlan.ARM_LEAD_SEC before.
const AUTO_LOAD_AHEAD_SEC = 20;
// A join whose start is less than this away when Auto-mix first plans it
// (the song was started by hand at or past it) moves on to the next place
// with room. A join further off is played where the set has it: arm()
// starts it on time with well under a second of lead, and a next song
// still loading by then joins it where it is.
const LATE_JOIN_SEC = 1;
// How long the note that a hand took over from Auto-mix stays.
const RUN_NOTE_MS = 6000;

// Where a deck's controls start, and where a double-click or Home puts them
// back (controlReset.js): the speed fader at 0% (1x), the volume fader, an
// EQ knob flat. The crossfader starts, and resets, in the centre.
const DECK_DEFAULTS = Object.freeze({ pct: 0, vol: 0.8, eq: 0, filter: 0 });
const MIX_DEFAULT_X = 0;

function newDeck(letter) {
  return {
    letter,
    track: null,
    engine: null,
    grid: null, // {beats, bars, bpm, down: Set}
    pct: DECK_DEFAULTS.pct,
    loop: null, // {beats, start, end}
    points: [], // {kind: "section"|"cue", sec, name}
    cues: [], // song seconds, saved per song
    // Each part's mute switch the other way round (true: not muted), its
    // solo, and which parts are heard from the two (applyParts).
    parts: Object.fromEntries(PARTS.map((p) => [p, true])),
    solo: Object.fromEntries(PARTS.map((p) => [p, false])),
    heard: Object.fromEntries(PARTS.map((p) => [p, true])),
    eq: Object.fromEntries(EQ_BANDS.map((b) => [b, DECK_DEFAULTS.eq])),
    vol: DECK_DEFAULTS.vol,
    // The filter knob, -1 to 1, and the effect strip (djFx.js): each
    // effect's own Dry/wet and second control in `settings`.
    filter: DECK_DEFAULTS.filter,
    fx: {
      effect: FX_DEFAULTS.effect, beats: FX_DEFAULTS.beats, on: FX_DEFAULTS.on,
      parts: Object.fromEntries(FX_PARTS.map((p) => [p, false])), settings: fxSettings(),
    },
    fxBpm: 0,
    phones: false,
    // The stems a transition's style silences now (djDeckEngine styleOff),
    // shown dimmed on the stem cards as a mute is.
    styleOff: [],
    level: 0,
    loading: false,
    error: null,
    loadSeq: 0,
    spin: SPIN_REST,
    shownPlaying: null,
    played: false,
    syncOnPlay: false,
    // In step with the other deck after Match beat: {leader, offset}, see lockTick.
    lock: null,
    note: "",
    // The song's stems that could not be read when it loaded (djDeckEngine
    // missingStems): it plays without them, and the deck names them.
    missing: [],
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
  // The crossfader; Auto-mix's join (armed or under way, or the song it
  // waits on); and when and how the next join goes, for the Queue's line.
  const mix = { x: MIX_DEFAULT_X, auto: null, next: null };
  let shown = false;
  let colours = null;
  const ui = { A: {}, B: {} };

  // ── Deck state ──

  const rateOf = (d) => 1 + d.pct / 100;
  const posOf = (d) => (d.engine ? d.engine.getPosition() : 0);
  const isPlaying = (d) => !!d.engine?.isPlaying();
  const songBpm = (d) => d.grid?.bpm || d.track?.bpm || null;
  const durOf = (d) => d.engine?.getDuration() || d.track?.duration || 0;
  const ready = (d) => !!(d.track && d.engine && !d.loading && !d.error);

  // A jump, a loop, Cue, a pause or a new song on deck L ends any lock it is
  // part of: the beats it was following, or that followed it, are elsewhere.
  function unlockFrom(L) {
    for (const d of [decks.A, decks.B]) {
      if (d.lock && (d.letter === L || d.lock.leader === L)) d.lock = null;
    }
  }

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
    Object.assign(ui[L], { ovStrip: strip, ovCanvas: canvas, ovLabel: label, strip: createStrip(canvas) });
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
  // The phase meter: how far apart the two decks' beats are, while both
  // play (paintPhase). It changes every frame, so it is kept out of the
  // status's announcements.
  const phase = el("span", "dj-phase");
  phase.hidden = true;
  phase.setAttribute("aria-live", "off");
  tx(phase, "dj.phase.title", "title");
  // A hand took over from Auto-mix (takeOver): said for a moment. The
  // live region stays in the page and only its text changes, so a screen
  // reader announces it.
  const runNote = el("span", "dj-run-note");
  runNote.setAttribute("role", "status");
  let runNoteTimer = 0;
  function showRunNote(text) {
    runNote.textContent = text;
    clearTimeout(runNoteTimer);
    runNoteTimer = setTimeout(() => { runNote.textContent = ""; }, RUN_NOTE_MS);
  }
  statusBox.append(statusMain, statusSub, phase, runNote);
  status.append(el("span", "dj-ov-gap"), statusBox);
  const playhead = el("span", "dj-ov-playhead");
  playhead.setAttribute("aria-hidden", "true");
  over.append(ovRow("A"), status, ovRow("B"), playhead);

  // Drag the waveform under the playhead to move through the song, as on a
  // deck's display; arrows step by a beat, Shift by a bar.
  function bindScrub(strip, d) {
    strip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !ready(d)) return;
      takeOver();
      strip.setPointerCapture(e.pointerId);
      strip.classList.add("is-held");
      let x0 = e.clientX;
      let at = posOf(d);
      const move = (ev) => {
        const w = strip.clientWidth || 1;
        at = Math.max(0, Math.min(durOf(d), at - ((ev.clientX - x0) / w) * windowSec(d)));
        x0 = ev.clientX;
        unlockFrom(d.letter);
        d.engine.seek(at);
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
      if (!ready(d)) return;
      const step = e.shiftKey ? 4 : 1;
      const beats = d.grid?.beats;
      const pos = posOf(d);
      let to = null;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const dir = e.key === "ArrowRight" ? 1 : -1;
        if (beats?.length) to = beatTime(beats, Math.max(0, beatIndexAt(beats, pos + 1e-3) + dir * step));
        else to = pos + (dir * step * 60) / (songBpm(d) || 120);
      } else if (e.key === "Home") to = 0;
      else return;
      e.preventDefault();
      takeOver();
      unlockFrom(d.letter);
      d.engine.seek(Math.max(0, Math.min(durOf(d), to)));
      paintMotion(d);
    });
  }

  // ── Decks and mixer ──

  const main = el("div", "dj-dk-main");
  main.append(buildDeck(decks.A), buildMixer(), buildDeck(decks.B));

  // What a deck plays, for the library's fits and Auto-mix: null when empty.
  const deckNow = (L) => {
    const d = decks[L];
    if (!d.track) return null;
    return { track: d.track, bpm: playingBpm(songBpm(d), d.pct), key: d.track.key, pos: posOf(d), pct: d.pct, playing: isPlaying(d), rate: rateOf(d) };
  };

  // The side library is the decks' crate while they show (djLibrary.js).
  const link = createLibraryLink({
    decks: () => ({ A: deckNow("A"), B: deckNow("B") }),
    load: (L, id) => loadFromLibrary(decks[L], id),
    queue: (id) => queue.add(id),
    onSong: () => queue.invalidate(),
  });

  // The Queue under the decks, which Auto-mix plays (djQueue.js).
  const queue = createQueue({
    deck: deckNow,
    load: (L, id) => loadFromLibrary(decks[L], id),
    lastDeck: () => link.lastDeck(),
    autoState: () => mix.auto,
    nextJoin: () => mix.next,
    onAuto: (on) => { if (!on) cancelAuto(); },
  });
  // The Playlist's A and B load here too.
  setDeckLoader((L, id) => loadFromLibrary(decks[L], id));

  root.append(over, main, queue.el);

  // ── Deck ──

  function buildDeck(d) {
    const L = d.letter;
    const u = ui[L];
    const card = el("section", `dj-deck dj-side-${lower(L)}`);
    tx(card, "dj.deck.aria", "aria-label", { letter: L });
    // The deck last used is the one Enter on a library row loads on.
    card.addEventListener("pointerdown", () => link.useDeck(L), true);
    card.addEventListener("focusin", () => link.useDeck(L));
    bindDrop(card, d);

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
    const note = el("span", "dj-deck-note");
    note.setAttribute("role", "status");
    // The stems the song plays without, because they could not be read:
    // a line of its own, so the notes above (Match beat, the lock) never
    // take its place.
    const missing = el("span", "dj-deck-missing");
    missing.setAttribute("role", "status");
    missing.hidden = true;
    names.append(title, sub, note, missing);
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
    // The golden ring round the rim while the two decks' tempos are aligned
    // (paintAligned): a layer of its own whose opacity alone changes.
    const ring = el("span", "dj-platter-ring");
    platter.append(ring, el("span", "dj-platter-rim"), el("span", "dj-platter-groove"), el("span", "dj-platter-face"));
    // The disc that turns: the song's cover, or the StemDeck logo when the
    // song has none (no picture, or one that fails to load or is empty), and
    // a strobe ring, on a layer of its own that the frame loop only rotates
    // (spinDisc, below). The times over it do not turn, and the shade under
    // them keeps them readable on any cover. It turns inside a round well
    // that does not turn and clips it (dj.css .dj-platter-well): a square
    // box turned 45 degrees is 1.41 times as wide, and without the clip
    // its corners made the decks scroll sideways four times a turn.
    const well = el("div", "dj-platter-well");
    const disc = el("div", "dj-platter-disc");
    const art = el("span", "dj-platter-art is-logo");
    const artImg = el("img", "dj-platter-cover");
    artImg.alt = "";
    artImg.decoding = "async";
    artImg.referrerPolicy = "no-referrer";
    artImg.hidden = true;
    const showLogo = () => {
      artImg.hidden = true;
      art.classList.add("is-logo");
    };
    artImg.addEventListener("error", showLogo);
    artImg.addEventListener("load", () => {
      if (!artImg.naturalWidth || !artImg.naturalHeight) { showLogo(); return; }
      artImg.hidden = false;
      art.classList.remove("is-logo");
    });
    const logo = el("img", "dj-platter-logo");
    logo.alt = "";
    logo.src = "/img/stemdeck-waveform-symbol.svg";
    art.append(artImg, logo);
    const ds = svg("svg", { class: "dj-platter-disc-svg", viewBox: "0 0 208 208", "aria-hidden": "true" });
    const strobe = svg("g", { class: "dj-strobe" });
    for (let k = 0; k < STROBE_DOTS; k++) {
      const hi = k % STROBE_HI === 0;
      strobe.append(svg("circle", { class: hi ? "is-hi" : "", cx: 104, cy: hi ? 25 : 26, r: hi ? 2.2 : 1.1, transform: `rotate(${(k * 360) / STROBE_DOTS} 104 104)` }));
    }
    ds.append(strobe);
    disc.append(art, ds);
    well.append(disc);
    platter.append(well, el("span", "dj-platter-shade"));
    // The rim: a fixed tick ring, and a dot for each jump point at its place
    // in the song. The song's progress is the REMAIN time in the centre and
    // the waveform strip above; the rim no longer draws it.
    const ps = svg("svg", { class: "dj-platter-svg", viewBox: "0 0 208 208", "aria-hidden": "true" });
    const ticksDim = svg("path", { class: "dj-platter-tick", d: tickPath(104, 99, 102.5, TICKS, 2, 0) });
    const ticksMid = svg("path", { class: "dj-platter-tick is-mid", d: tickPath(104, 99, 102.5, TICKS, 2, 1) });
    const jumpDots = svg("g", { class: "dj-platter-jumps" });
    ps.append(ticksDim, ticksMid, jumpDots);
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
    const play = pressButton("dj-pad dj-pad-play", () => togglePlay(d));
    tx(play, "dj.dk.playAria", "aria-label", { letter: L });
    const playIcon = el("span", "dj-pad-icon");
    const playText = el("span");
    play.append(playIcon, playText);
    const cue = pressButton("dj-pad dj-pad-cue", () => cueDeck(d));
    cue.append(icon("stopFill", 18, 1.5), tx(el("span"), "dj.deck.cue"), tx(el("span", "dj-pad-sub"), "dj.dk.cueSub"));
    tx(cue, "dj.dk.cueAria", "aria-label", { letter: L });
    const sync = pressButton("dj-pad dj-pad-sync", () => matchBeat(d));
    sync.append(icon("matchBeat", 18, 1.5), tx(el("span"), "dj.dk.match"));
    tx(sync, "dj.dk.matchAria", "aria-label", { letter: L });
    tport.append(play, cue, sync);

    const loops = el("div", "dj-deck-group dj-pro-only");
    loops.append(tx(el("span", "dj-cap"), "dj.dk.loop"));
    const loopBox = el("div", "dj-chips");
    const loopBtns = LOOP_BEATS.map((n) => {
      const b = pressButton("dj-chip", () => toggleLoop(d, n));
      b.dataset.beats = String(n);
      b.textContent = String(n);
      tx(b, "dj.dk.loopBeats", "aria-label", () => ({ beats: plural("dj.dk.beats", n) }));
      return b;
    });
    loopBox.append(...loopBtns);
    loops.append(loopBox);

    const jumps = el("div", "dj-deck-group dj-pro-only");
    jumps.append(tx(el("span", "dj-cap"), "dj.dk.jump"));
    const jumpBox = el("div", "dj-chips dj-jumps");
    const addBtn = pressButton("dj-chip dj-jump is-add", () => addCue(d));
    tx(addBtn, "dj.dk.add");
    tx(addBtn, "dj.dk.addTitle", "title");
    tx(addBtn, "dj.dk.addTitle", "aria-label");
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
    speed.addEventListener("input", () => setSpeed(d, Number(speed.value)));
    bindReset(speed, () => setSpeed(d, DECK_DEFAULTS.pct));
    speedBox.append(tx(el("span", "dj-cap"), "dj.dk.speed"), speed, tx(el("span", "dj-speed-range"), "dj.dk.speedRange", "text", { n: SPEED_RANGE }));

    const stage = el("div", "dj-deck-stage");
    if (L === "A") stage.append(platter, controls, speedBox);
    else stage.append(speedBox, controls, platter);

    // Simple's Parts: which parts play. Pro shows the same switches as the
    // stem cards' M (below), so this row is Simple's only.
    const foot = el("div", "dj-deck-foot dj-simple-only");
    const parts = el("div", "dj-deck-group dj-deck-parts");
    parts.append(tx(el("span", "dj-cap"), "dj.dk.parts"));
    const partBox = el("div", "dj-chips");
    const partBtns = {};
    for (const p of PARTS) {
      const b = button(`dj-chip dj-part dj-stem-${p}`, () => toggleMute(d, p));
      b.append(el("span", "dj-part-mark"), tx(el("span"), `stem.${p}`));
      tx(b, "dj.dk.partAria", "aria-label", () => ({ part: t(`stem.${p}`), letter: L }));
      partBox.append(b);
      partBtns[p] = b;
    }
    parts.append(partBox);
    foot.append(parts);

    // Pro's stems: a card per part with its M (mute: the Parts switch), its
    // S (solo, on this deck only) and whether the effect is on it (FX). A
    // part that is not heard, muted or left out by a solo, is drawn dimmed.
    const stems = el("div", "dj-deck-group dj-deck-stems dj-pro-only");
    const stemsHead = el("div", "dj-sec-head");
    stemsHead.append(tx(el("span", "dj-cap"), "dj.dk.stems"), tx(el("span", "dj-sec-hint"), "dj.dk.stemsHint"));
    const cardsBox = el("div", "dj-stem-cards");
    cardsBox.setAttribute("role", "group");
    tx(cardsBox, "dj.dk.stemsAria", "aria-label", { letter: L });
    const stemCards = {};
    for (const p of PARTS) {
      const c = el("div", "dj-stem-card");
      c.dataset.part = p;
      const top = el("div", "dj-stem-card-top");
      const name = el("span", "dj-stem-card-name");
      name.append(el("span", "dj-stem-card-dot"), tx(el("span", "dj-stem-card-label"), `stem.${p}`));
      const mute = pressButton("dj-stem-btn dj-stem-mute", () => toggleMute(d, p));
      mute.dataset.part = p;
      tx(mute, "dj.dk.muteLetter");
      tx(mute, "dj.dk.muteAria", "aria-label", () => ({ part: t(`stem.${p}`), letter: L }));
      const solo = pressButton("dj-stem-btn dj-stem-solo", () => toggleSolo(d, p));
      solo.dataset.part = p;
      tx(solo, "dj.dk.soloLetter");
      tx(solo, "dj.dk.soloAria", "aria-label", () => ({ part: t(`stem.${p}`), letter: L }));
      top.append(name, mute, solo);
      const send = pressButton("dj-stem-fx", () => toggleFxPart(d, p));
      send.dataset.part = p;
      const sendText = el("span", "dj-stem-fx-text");
      send.append(el("span", "dj-stem-fx-dot"), sendText);
      tx(send, "dj.dk.stemFxAria", "aria-label", () => ({ part: t(`stem.${p}`), letter: L }));
      c.append(top, send);
      cardsBox.append(c);
      stemCards[p] = { card: c, mute, solo, send, sendText };
    }
    stems.append(stemsHead, cardsBox);

    // Pro's effect: which effect, its Dry/wet, its timing in beats, its
    // second control (the echo's and the flanger's Feedback, the reverb's
    // Decay) and On, a press or a hold (djFx.js). The caption's summary
    // says which effect is on which parts.
    const fx = el("div", "dj-deck-group dj-deck-fx dj-pro-only");
    const fxHead = el("div", "dj-sec-head");
    const fxSummary = el("span", "dj-fx-summary");
    fxHead.append(tx(el("span", "dj-cap"), "dj.dk.effect"), fxSummary);
    const panel = el("div", "dj-fx-panel");
    const pickBox = el("div", "dj-fx-picks");
    tx(pickBox, "dj.dk.fxPickAria", "aria-label", { letter: L });
    pickBox.setAttribute("role", "group");
    const fxPicks = {};
    for (const f of FX_EFFECTS) {
      const b = button("dj-fx-pick", () => { d.fx.effect = f; applyFx(d); });
      b.dataset.fx = f;
      tx(b, `dj.dk.fx.${f}`);
      pickBox.append(b);
      fxPicks[f] = b;
    }
    // Dry/wet and the second control are the chosen effect's own (djFx
    // FX_SETTINGS): picking another effect shows that one's.
    const wet = makeKnob({
      labelKey: "dj.dk.fxWet",
      cls: "dj-fx-wet",
      data: { fxWet: "" },
      aria: () => t("dj.dk.fxWetAria", { letter: L }),
      get: () => d.fx.settings[d.fx.effect].wet,
      set: (v) => { d.fx.settings[d.fx.effect].wet = v; applyFx(d); },
      min: 0,
      def: () => FX_SETTINGS[d.fx.effect].wet,
      valueText: (v) => `${Math.round(v * 100)}%`,
      showValue: true,
    });
    const timing = el("div", "dj-fx-timing");
    const beatBox = el("div", "dj-fx-beats");
    tx(beatBox, "dj.dk.fxBeatsAria", "aria-label", { letter: L });
    beatBox.setAttribute("role", "group");
    const fxBeats = new Map();
    for (const n of FX_BEATS) {
      const b = button("dj-fx-beat", () => { d.fx.beats = n; applyFx(d); });
      b.dataset.fxBeats = String(n);
      b.textContent = beatLabel(n);
      tx(b, "dj.dk.fxBeatAria", "aria-label", { n: beatLabel(n) });
      beatBox.append(b);
      fxBeats.set(n, b);
    }
    const second = makeSecond(d);
    timing.append(tx(el("span", "dj-cap"), "dj.dk.fxBeats"), beatBox, second.cap, second.row);
    const fxOn = button("dj-fx-on");
    fxOn.append(tx(el("span", "dj-fx-on-word"), "dj.dk.fxOn"), tx(el("span", "dj-fx-on-sub"), "dj.dk.fxOnSub"));
    tx(fxOn, "dj.dk.fxOnAria", "aria-label", { letter: L });
    tx(fxOn, "dj.dk.fxOnTitle", "title");
    bindPressOrHold(fxOn, () => d.fx.on, (on) => { d.fx.on = on; applyFx(d); });
    const rule = el("span", "dj-fx-rule");
    rule.setAttribute("aria-hidden", "true");
    panel.append(pickBox, wet.wrap, rule, timing, fxOn);
    fx.append(fxHead, panel);

    card.append(head, stage, foot, stems, fx);
    Object.assign(u, {
      card, title, artist, fit, fitText, note, missing, bpm, bpmSub, platter, disc, art, artImg, jumpDots, remMain, remTenth, pitchBpm, pitchPct,
      play, playIcon, playText, cue, sync, speed, loopBtns, jumpBox, addBtn, partBtns, stemCards, fxSummary, fxPicks, fxBeats, fxOn, fxWet: wet, fxSecond: second,
    });
    return card;
  }

  // A platter, held like a record. Dragging round it moves the song by the
  // hand (a full turn is 1.8 s, as on a turntable at 33 RPM), forward or
  // back, stopped or playing: a playing deck is held silent under the hand
  // (djDeckEngine hold) and plays on from where the hand lets go. The frame
  // loop draws the place the hand has put the song, so the waveform, the
  // times and the disc move with it in the same frame. Left and Right, while
  // playing, push the song ahead or hold it back for a moment instead.
  function bindPlatter(p, d) {
    let lastAngle = 0;
    let settle = 0;
    const angleOf = (e) => {
      const r = p.getBoundingClientRect();
      return Math.atan2(e.clientY - (r.top + r.height / 2), e.clientX - (r.left + r.width / 2));
    };
    p.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !ready(d)) return;
      e.preventDefault();
      takeOver();
      p.focus({ preventScroll: true });
      p.setPointerCapture(e.pointerId);
      p.classList.add("is-held");
      lastAngle = angleOf(e);
      unlockFrom(d.letter);
      clearTimeout(settle);
      if (isPlaying(d)) {
        d.engine.setRate(rateOf(d));
        d.engine.hold(true);
      }
      const engine = d.engine;
      const move = (ev) => {
        const a = angleOf(ev);
        let delta = a - lastAngle;
        if (delta > Math.PI) delta -= 2 * Math.PI;
        if (delta < -Math.PI) delta += 2 * Math.PI;
        lastAngle = a;
        if (d.engine !== engine) return;
        engine.seek(Math.max(0, Math.min(durOf(d), posOf(d) + jogSeconds(delta))));
      };
      const up = () => {
        p.classList.remove("is-held");
        p.removeEventListener("pointermove", move);
        p.removeEventListener("pointerup", up);
        p.removeEventListener("pointercancel", up);
        if (d.engine === engine && engine.isHeld()) engine.hold(false);
      };
      p.addEventListener("pointermove", move);
      p.addEventListener("pointerup", up);
      p.addEventListener("pointercancel", up);
    });
    p.addEventListener("keydown", (e) => {
      if (!ready(d)) return;
      const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
      if (!dir) return;
      e.preventDefault();
      takeOver();
      if (isPlaying(d)) {
        d.lock = null;
        // 4% for a moment, 16% with Shift.
        d.engine.setRate(rateOf(d) * (1 + dir * (e.shiftKey ? 0.16 : 0.04)));
        clearTimeout(settle);
        settle = setTimeout(() => d.engine?.setRate(rateOf(d)), 250);
      } else {
        unlockFrom(d.letter);
        d.engine.seek(Math.max(0, Math.min(durOf(d), posOf(d) + dir * (e.shiftKey ? 1 : 0.1))));
      }
    });
  }

  // A library row dropped on a deck loads it there, as Karaoke's queue takes
  // one (karaokeQueue.js): the row carries its track id as TRACK_DRAG_TYPE
  // (catalog.js). The deck says it will take the song while one is held
  // over it, and the drop makes it the deck used last.
  function bindDrop(card, d) {
    const takes = (e) => [...(e.dataTransfer?.types || [])].includes(TRACK_DRAG_TYPE);
    // A drag let go elsewhere, or cancelled with Escape, leaves no mark.
    document.addEventListener("dragend", () => card.classList.remove("is-drop"));
    card.addEventListener("dragover", (e) => {
      if (!takes(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      card.classList.add("is-drop");
    });
    card.addEventListener("dragleave", (e) => {
      if (!card.contains(e.relatedTarget)) card.classList.remove("is-drop");
    });
    card.addEventListener("drop", (e) => {
      if (!takes(e)) return;
      e.preventDefault();
      card.classList.remove("is-drop");
      const id = e.dataTransfer.getData(TRACK_DRAG_TYPE);
      if (!id) return;
      link.useDeck(d.letter);
      loadFromLibrary(d, id);
    });
  }

  // The effect's On: a press switches it on, or off, and leaves it so; a
  // press held past djFx.HOLD_MS is a hold, on until it is let go
  // (djFx.onAfterRelease). Pointer, Space or Enter.
  function bindPressOrHold(b, get, set) {
    let down = null; // {wasOn, at}
    const press = () => {
      if (down) return;
      down = { wasOn: get(), at: performance.now() };
      set(!down.wasOn);
    };
    const release = () => {
      if (!down) return;
      const next = onAfterRelease(down.wasOn, performance.now() - down.at);
      down = null;
      if (next !== get()) set(next);
    };
    b.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      b.setPointerCapture(e.pointerId);
      press();
    });
    b.addEventListener("pointerup", release);
    b.addEventListener("pointercancel", release);
    b.addEventListener("keydown", (e) => {
      if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); press(); }
    });
    b.addEventListener("keyup", (e) => { if (e.key === " " || e.key === "Enter") release(); });
    b.addEventListener("blur", release);
  }

  // The strip's settings to the mixer, with the deck's playing tempo.
  function applyFx(d) {
    const mixer = mixerIfMade();
    if (mixer) {
      d.fxBpm = playingBpm(songBpm(d), d.pct) || 120;
      mixer.setFx(d.letter, { effect: d.fx.effect, settings: d.fx.settings, beats: d.fx.beats, on: d.fx.on, bpm: d.fxBpm });
    }
    paintDeck(d);
  }

  // Which parts the deck plays, from its mutes and solos (djModel
  // partsHeard), to the engine: what the stem cards show dimmed is what is
  // not heard. Every change to d.parts or d.solo comes through here.
  function applyParts(d) {
    d.heard = partsHeard(PARTS, d.parts, d.solo);
    if (d.engine) for (const p of PARTS) d.engine.setPart(p, d.heard[p]);
  }

  // M on a stem card, and Simple's Parts chip: the same switch.
  function toggleMute(d, p) {
    d.parts[p] = !d.parts[p];
    applyParts(d);
    paintDeck(d);
  }

  // S on a stem card: solo on this deck only. Several can be soloed at once.
  function toggleSolo(d, p) {
    d.solo[p] = !d.solo[p];
    applyParts(d);
    paintDeck(d);
  }

  // The effect caption's summary: the effect and the parts it is on, as the
  // FX switches on the stem cards say ("Echo on Vocals and Drums").
  function fxSummary(d) {
    const effect = t(`dj.dk.fx.${d.fx.effect}`);
    const on = FX_PARTS.filter((p) => d.fx.parts[p] === true);
    if (on.length === FX_PARTS.length) return t("dj.dk.fxSummaryAll", { effect });
    if (!on.length) return t("dj.dk.fxSummaryNone", { effect });
    const parts = new Intl.ListFormat(getLanguage(), { type: "conjunction" }).format(on.map((p) => t(`stem.${p}`)));
    return t("dj.dk.fxSummary", { effect, parts });
  }

  // FX on a stem card: whether that part goes through the deck's effect.
  function toggleFxPart(d, p) {
    d.fx.parts[p] = d.fx.parts[p] !== true;
    d.engine?.setFxParts(d.fx.parts);
    paintDeck(d);
  }

  // The echo follows the deck's playing tempo as it moves (the speed fader,
  // Match beat, the lock, Auto-mix): every tick, a change of more than a
  // hundredth of a BPM goes to the mixer.
  function fxTempoTick() {
    const mixer = mixerIfMade();
    if (!mixer) return;
    for (const d of [decks.A, decks.B]) {
      if (!d.engine) continue;
      const bpm = playingBpm(songBpm(d), d.pct) || 120;
      if (Math.abs(bpm - d.fxBpm) < 0.01) continue;
      d.fxBpm = bpm;
      mixer.setFx(d.letter, { bpm });
    }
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
    const setX = (x) => {
      // A hand on the crossfader takes over from Auto-mix.
      takeOver();
      mix.x = x;
      mixerIfMade()?.setCrossfader(x);
      paintXf();
    };
    xfInput.addEventListener("input", () => setX(Number(xfInput.value) / 100));
    bindReset(xfInput, () => setX(MIX_DEFAULT_X));
    // Simple or Pro, centred under the crossfader: Pro adds the EQ knobs,
    // loops, jump points and effects to the decks (dj.pro, kept with the
    // rest of the layout in djStore).
    const level = el("div", "dj-seg-group dj-level");
    level.setAttribute("role", "group");
    tx(level, "dj.head.levelAria", "aria-label");
    const simple = button("dj-seg-btn dj-seg-sm dj-level-simple", () => setPro(false));
    tx(simple, "dj.head.simple");
    tx(simple, "dj.head.simpleTitle", "title");
    const pro = button("dj-seg-btn dj-seg-sm dj-level-pro", () => setPro(true));
    tx(pro, "dj.head.pro");
    tx(pro, "dj.head.proTitle", "title");
    level.append(simple, pro);
    // In Simple, while something of Pro still changes the sound (proActive):
    // its controls are hidden, so this says so, and a press stops them all.
    const proBadge = button("dj-pro-badge", () => stopPro());
    tx(proBadge, "dj.head.proActive");
    tx(proBadge, "dj.head.proActiveTitle", "label");
    proBadge.hidden = true;
    xf.append(xfHead, xfTrack, level, proBadge);
    ui.paintXf = paintXf;
    ui.level = { simple, pro, proBadge };

    card.append(cols, xf);
    return card;
  }

  function buildChannel(d) {
    const L = d.letter;
    const u = ui[L];
    const col = el("div", `dj-mx-col dj-side-${lower(L)}`);
    col.append(tx(el("span", "dj-mx-name"), "dj.deck.aria", "text", { letter: L }));
    col.addEventListener("pointerdown", () => link.useDeck(L), true);
    col.addEventListener("focusin", () => link.useDeck(L));

    const knobs = el("div", "dj-mx-knobs dj-pro-only");
    u.knobs = EQ_BANDS.map((band) => {
      const k = makeKnob({
        labelKey: `dj.dk.eq.${band}`,
        data: { band },
        aria: () => t("dj.dk.eqAria", { band: t(`dj.dk.eq.${band}`), letter: L }),
        get: () => d.eq[band],
        set: (v) => { d.eq[band] = v; mixerIfMade()?.setEq(L, band, v); },
        def: DECK_DEFAULTS.eq,
        valueText: (v) => {
          const db = eqDb(v);
          return db === -Infinity ? t("dj.dk.eqKill") : t("dj.ex.db", { db: `${db > 0 ? "+" : db < 0 ? "\u2212" : ""}${Math.abs(db).toFixed(1)}` });
        },
      });
      knobs.append(k.wrap);
      return k;
    });
    // The filter: the whole deck, a low-pass to the left, a high-pass to the
    // right, off in the middle (djFx.filterSetting).
    const filter = makeKnob({
      labelKey: "dj.dk.filter",
      cls: "dj-filter",
      data: { filter: "" },
      aria: () => t("dj.dk.filterAria", { letter: L }),
      get: () => d.filter,
      set: (v) => { d.filter = v; mixerIfMade()?.setFilter(L, v); },
      def: DECK_DEFAULTS.filter,
      centred: true,
      valueText: (v) => {
        const f = filterSetting(v);
        if (f.type === "off") return t("dj.dk.filterOff");
        const hz = f.hz >= 1000 ? `${(f.hz / 1000).toFixed(1)} kHz` : `${Math.round(f.hz)} Hz`;
        return t(f.type === "lowpass" ? "dj.dk.filterLow" : "dj.dk.filterHigh", { hz });
      },
    });
    knobs.append(filter.wrap);
    u.knobs.push(filter);

    const phones = button("dj-phones", () => {
      if (!dj.cue.ok || !dj.cue.device) return;
      d.phones = !d.phones;
      mixerIfMade()?.setCue(L, d.phones);
      paintDeck(d);
    });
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
    const setVol = (v) => {
      d.vol = v;
      mixerIfMade()?.setVolume(L, d.vol);
      paintDeck(d);
    };
    vol.addEventListener("input", () => setVol(Number(vol.value) / 100));
    bindReset(vol, () => setVol(DECK_DEFAULTS.vol));
    strip.append(meter, vol);

    col.append(knobs, phones, strip, tx(el("span", "dj-mx-cap"), "dj.dk.volume"));
    Object.assign(u, { phones, phonesText, vol, leds, lit: -1 });
    return col;
  }

  // A rotary knob: drag up or down, arrows step it, End is its maximum,
  // double-click, Home or 0 puts it at its default (controlReset.js).
  // `min` to 1 over 270 degrees; its arc is drawn from the bottom of the
  // travel, or from the top (`centred`) for a knob whose middle is off.
  // `valueText(v)` says the value to a screen reader.
  // `def` is the default, or a function giving it when it depends on
  // something else (Dry/wet's, on the chosen effect). With `showValue` the
  // knob writes its value text in its middle as well.
  function makeKnob({ labelKey, cls = "", data = {}, aria, get, set, min = -1, def = 0, centred = false, valueText, showValue = false }) {
    const wrap = el("div", `dj-eq ${cls}`.trim());
    const k = el("div", "dj-eq-ctl");
    const defOf = typeof def === "function" ? def : () => def;
    k.tabIndex = 0;
    for (const [key, v] of Object.entries(data)) k.dataset[key] = v;
    k.setAttribute("role", "slider");
    k.setAttribute("aria-valuemin", String(min));
    k.setAttribute("aria-valuemax", "1");
    const s = svg("svg", { viewBox: "0 0 40 40", "aria-hidden": "true" });
    const trackArc = svg("path", { class: "dj-eq-track", d: arc(-135, 135) });
    const valArc = svg("path", { class: "dj-eq-val" });
    const cap = svg("circle", { class: "dj-eq-cap", cx: 20, cy: 20, r: 11 });
    const ptr = svg("path", { class: "dj-eq-ptr" });
    s.append(trackArc, valArc, cap, ptr);
    k.append(s);
    // The value in the middle, for the eye: the slider's aria-valuetext
    // already says it to a screen reader.
    const shown = showValue ? el("span", "dj-eq-num") : null;
    if (shown) {
      shown.setAttribute("aria-hidden", "true");
      k.append(shown);
      ptr.remove();
    }
    wrap.append(k, tx(el("span", "dj-eq-name"), labelKey));
    const span = 1 - min;
    const clampV = (v) => Math.max(min, Math.min(1, Math.round(v * 100) / 100));
    const paint = () => {
      const v = get();
      const a = ((v - min) / span) * 270 - 135;
      valArc.setAttribute("d", centred ? arc(Math.min(0, a), Math.max(0, a)) : arc(-135, a));
      const rad = (a * Math.PI) / 180;
      ptr.setAttribute("d", `M20 20L${(20 + 10 * Math.sin(rad)).toFixed(2)} ${(20 - 10 * Math.cos(rad)).toFixed(2)}`);
      const text = valueText(v);
      k.setAttribute("aria-valuenow", String(v));
      k.setAttribute("aria-valuetext", text);
      k.setAttribute("aria-label", aria());
      if (shown && shown.textContent !== text) shown.textContent = text;
    };
    const put = (v) => { set(clampV(v)); paint(); };
    // A full drag of 110 px moves an EQ knob from the middle to an end: the
    // same feel on every knob, whatever its range.
    const perPx = span / 220;
    k.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      k.focus({ preventScroll: true });
      k.setPointerCapture(e.pointerId);
      const y0 = e.clientY;
      const v0 = get();
      const move = (ev) => put(v0 + (y0 - ev.clientY) * perPx);
      const up = () => {
        k.removeEventListener("pointermove", move);
        k.removeEventListener("pointerup", up);
        k.removeEventListener("pointercancel", up);
      };
      k.addEventListener("pointermove", move);
      k.addEventListener("pointerup", up);
      k.addEventListener("pointercancel", up);
    });
    // The default exactly, not on the drag's 0.01 grid: Dry/wet's defaults
    // (0.425 for the echo) are the old Amount's, to the last digit.
    const reset = () => { set(defOf()); paint(); };
    bindReset(k, reset);
    k.addEventListener("keydown", (e) => {
      const v = get();
      const step = (e.shiftKey ? 0.1 : 0.025) * span;
      if (e.key === "ArrowUp" || e.key === "ArrowRight") put(v + step);
      else if (e.key === "ArrowDown" || e.key === "ArrowLeft") put(v - step);
      else if (e.key === "PageUp") put(v + 0.1 * span);
      else if (e.key === "PageDown") put(v - 0.1 * span);
      else if (e.key === "End") put(1);
      else if (e.key === "0") reset();
      else return;
      e.preventDefault();
    });
    paint();
    return { wrap, paint, el: k };
  }

  // The effect's second control, a slider under its beats: Feedback for the
  // echo and the flanger (0 to djFx.FX_FEEDBACK_MAX), Decay for the reverb
  // (0 to 1: its tail, djFx.reverbTimes of the beats, shown in seconds at
  // the deck's playing tempo). Its caption, range and value follow the
  // chosen effect. The reverb's Decay goes to the mixer when the slider is
  // let go (its change event, which a key press also fires), not on every
  // step of a drag: each new tail is a new impulse response and a new pedal
  // (djMixer createSlot), and a drag would build dozens.
  function makeSecond(d) {
    const id = `dj-fx-second-${lower(d.letter)}`;
    const cap = el("label", "dj-cap dj-fx-second-cap");
    cap.htmlFor = id;
    const row = el("div", "dj-fx-second-row");
    const input = el("input", "dj-fx-slider dj-fx-second");
    input.type = "range";
    input.id = id;
    input.min = "0";
    input.step = "0.01";
    const val = el("span", "dj-fx-second-val");
    val.setAttribute("aria-hidden", "true");
    row.append(input, val);
    const kind = () => FX_SECOND[d.fx.effect];
    const own = () => d.fx.settings[d.fx.effect];
    const decayText = (v) => {
      const bpm = playingBpm(songBpm(d), d.pct) || 120;
      const sec = fxParams({ effect: "reverb", decay: v, beats: d.fx.beats, bpm }).decay;
      return t("dj.dk.fxDecayValue", { sec: new Intl.NumberFormat(getLanguage(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(sec) });
    };
    const paint = () => {
      const k = kind();
      const top = k === "fb" ? FX_FEEDBACK_MAX : 1;
      const v = own()[k];
      const text = k === "fb" ? `${Math.round(v * 100)}%` : decayText(v);
      cap.textContent = t(k === "fb" ? "dj.dk.fxFeedback" : "dj.dk.fxDecay");
      // Which control it is now, for the Guide (helpMode.js) and the tests.
      input.dataset.second = k;
      if (input.max !== String(top)) input.max = String(top);
      if (Number(input.value) !== v) input.value = String(v);
      fill(input, v / top);
      input.setAttribute("aria-label", t(k === "fb" ? "dj.dk.fxFeedbackAria" : "dj.dk.fxDecayAria", { letter: d.letter }));
      input.setAttribute("aria-valuetext", text);
      val.textContent = text;
    };
    input.addEventListener("input", () => {
      own()[kind()] = Number(input.value);
      if (kind() === "decay") paint();
      else applyFx(d);
    });
    input.addEventListener("change", () => applyFx(d));
    bindReset(input, () => {
      own()[kind()] = FX_SETTINGS[d.fx.effect][kind()];
      applyFx(d);
    });
    // First painted with the rest of the deck (paintDeck), when the view shows.
    return { cap, row, input, paint };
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

  function engineFor(d) {
    if (d.engine) return d.engine;
    const mixer = getMixer();
    d.engine = createDeckEngine(mixer.ctx, {
      output: mixer.deckOutput(d.letter),
      fxOutput: mixer.deckFxOutput(d.letter),
      onEnded: () => { paintDeck(d); paintShared(); },
      // Its audio could not be read while it played (the song was deleted,
      // the server went away): stopped, and the deck says so.
      onError: (key) => {
        d.error = key;
        unlockFrom(d.letter);
        if (mix.auto && (mix.auto.into === d.letter || mix.auto.from === d.letter)) cancelAuto();
        paintDeck(d);
        paintShared();
      },
    });
    d.engine.setFxParts(d.fx.parts);
    applyParts(d);
    mixer.setVolume(d.letter, d.vol);
    for (const b of EQ_BANDS) mixer.setEq(d.letter, b, d.eq[b]);
    mixer.setFilter(d.letter, d.filter);
    d.fxBpm = 0;
    applyFx(d);
    mixer.setCrossfader(mix.x);
    mixer.setMaster(dj.master);
    mixer.setPhones(dj.phones);
    return d.engine;
  }

  /**
   * Put the library song `id` on a deck, from its row's A or B, Enter or a
   * drop. One that cannot play yet (still importing, failed, unreadable)
   * says so on the deck, and the deck keeps what it had.
   */
  async function loadFromLibrary(d, id) {
    // A song put by hand on a deck that plays, or that an armed join
    // uses, is the hand taking over; on the idle deck while Auto-mix waits
    // it is the next song instead (loadTrack).
    const a = mix.auto;
    if (isPlaying(d) || ((a?.phase === "armed" || a?.phase === "blend") && (a.into === d.letter || a.from === d.letter))) takeOver();
    // The last song asked for wins: a song DJ Mode has not read yet is read
    // from the server first, and one asked for after it (already read) used
    // to load at once and then be replaced by the slower, earlier one.
    const seq = ++d.loadSeq;
    const tr = await link.resolve(id);
    if (seq !== d.loadSeq) return false;
    if (!tr?.files?.length) {
      d.note = t("dj.dk.notReady");
      paintDeck(d);
      return false;
    }
    return loadTrack(d, tr);
  }

  /** Put a library song on a deck. A deck that is playing stops first. */
  async function loadTrack(d, tr) {
    if (!tr?.files?.length) return false;
    const engine = engineFor(d);
    const seq = ++d.loadSeq;
    // Auto-mix waits on this deck for its next song (loading it, or loaded
    // and not armed yet): a song put here now is the next one, played with
    // the join from the playing song into it. A new song on this deck once
    // its join is armed, or on the deck Auto-mix mixes out of, ends
    // Auto-mix's join, or its wait for one.
    const a = mix.auto;
    if (a?.into === d.letter && (a.phase === "loading" || a.phase === "ready")) Object.assign(a, { phase: "loading", track: tr });
    else if (a?.into === d.letter || a?.from === d.letter) cancelAuto();
    d.track = tr;
    d.loading = true;
    d.error = null;
    d.grid = null;
    d.loop = null;
    d.points = [];
    d.cues = [];
    d.played = false;
    d.spin = SPIN_REST;
    d.syncOnPlay = false;
    unlockFrom(d.letter);
    d.note = "";
    d.missing = [];
    // A new song: every part on and none soloed, as a new deck starts.
    for (const p of PARTS) { d.parts[p] = true; d.solo[p] = false; }
    applyParts(d);
    engine.setRate(rateOf(d));
    paintDeck(d);
    paintShared();
    loadPeaks(tr).then(() => { if (d.track === tr) paintMotion(d); });
    // The grid the set's plan reads too (djData.loadGrid), so Auto-mix plays
    // the beats the Timeline lays out.
    const [ok, grid, cues] = await Promise.all([engine.load(tr.files), loadGrid(tr.id), fetchCues(tr.id)]);
    if (seq !== d.loadSeq) return false;
    d.loading = false;
    const waiting = mix.auto?.into === d.letter && mix.auto.track === tr && mix.auto.phase === "loading";
    if (!ok) {
      if (waiting) cancelAuto();
      d.error = engine.getLoadError() || "dj.err.unreadable";
      paintDeck(d);
      paintShared();
      return false;
    }
    if (grid?.beats?.length) d.grid = { ...grid, down: downbeatSet(grid.beats, grid.bars) };
    // A stem file that is gone: the song still plays, without it, and says so.
    d.missing = engine.missingStems();
    // The song already on the other deck: its list there is the one in use
    // (a cue added a moment ago may still be on its way to the server).
    const twin = decks[other(d.letter)];
    d.cues = twin.track?.id === tr.id && !twin.loading ? twin.cues : cues;
    buildPoints(d);
    if (waiting) mix.auto.phase = "ready";
    paintDeck(d);
    paintShared();
    return true;
  }

  /**
   * Take the song off a deck, which is then empty, as before its first
   * song. A deck that was playing fades out and stops with no click
   * (djDeckEngine eject); a load still under way is given up. Auto-mix lets
   * go of a blend this deck was part of.
   */
  function unloadDeck(d) {
    d.loadSeq++;
    if (mix.auto && (mix.auto.into === d.letter || mix.auto.from === d.letter)) cancelAuto();
    unlockFrom(d.letter);
    d.engine?.eject();
    d.track = null;
    d.loading = false;
    d.error = null;
    d.grid = null;
    d.loop = null;
    d.points = [];
    d.cues = [];
    d.played = false;
    d.spin = SPIN_REST;
    d.syncOnPlay = false;
    d.note = "";
    d.missing = [];
    paintDeck(d);
    paintShared();
  }

  // A song put in the Trash (catalog.js, the moment the studio empties for
  // it) leaves both decks. It played on until the Trash was emptied. The
  // store takes it out of the set (djStore.js).
  document.addEventListener(TRACK_TRASHED_EVENT, (e) => {
    const id = e.detail?.id;
    if (!id) return;
    for (const d of [decks.A, decks.B]) if (d.track?.id === id) unloadDeck(d);
  });

  function buildPoints(d) {
    const sections = (d.track?.sections || []).slice().sort((a, b) => a.start - b.start);
    const fromSections = sections.map((s) => ({ kind: "section", sec: s.start, name: sectionDisplayName(s, sections) || t("dj.dk.point.section") }));
    const fromCues = d.cues.map((sec, i) => ({ kind: "cue", sec, name: t("dj.dk.pointN", { n: i + 1 }), i }));
    d.points = [...fromSections, ...fromCues].slice(0, MAX_POINTS + MAX_CUES);
    d.engine?.pin([0, ...d.points.map((p) => p.sec)]);
  }

  // ── Transport ──

  function togglePlay(d) {
    if (!ready(d)) return;
    takeOver();
    if (isPlaying(d)) {
      unlockFrom(d.letter);
      d.engine.pause();
    } else {
      const o = decks[other(d.letter)];
      if (d.syncOnPlay && isPlaying(o) && d.grid && o.grid) startInStep(d, o);
      else d.engine.play();
      d.syncOnPlay = false;
      if (!d.played) {
        d.played = true;
        notePlayed(d.track.id).then((ok) => { if (ok) link.refreshLists(); });
      }
    }
    paintDeck(d);
    paintShared();
  }

  // Cue: back to the start, stopped.
  function cueDeck(d) {
    if (!ready(d)) return;
    takeOver();
    unlockFrom(d.letter);
    d.engine.pause();
    d.engine.seek(0);
    paintDeck(d);
  }

  function setSpeed(d, pct) {
    // The person takes the speed back; a deck following it keeps following.
    takeOver();
    d.lock = null;
    d.pct = Math.max(-SPEED_RANGE, Math.min(SPEED_RANGE, Number(pct) || 0));
    d.engine?.setRate(rateOf(d));
    paintDeck(d);
    paintShared();
  }

  // Match beat: this deck's speed so its tempo where it plays is the other
  // deck's, then its next downbeat on the other deck's. Stopped, it starts
  // in step on Play.
  function matchBeat(d) {
    const o = decks[other(d.letter)];
    if (!ready(d) || !ready(o)) return;
    takeOver();
    const mine = localBpm(d.grid?.beats, posOf(d), songBpm(d));
    const theirs = localBpm(o.grid?.beats, posOf(o), songBpm(o));
    if (!(mine > 0) || !(theirs > 0)) {
      d.note = t("dj.dk.noGrid");
      paintDeck(d);
      return;
    }
    const m = matchRate(mine, theirs * rateOf(o), SPEED_RANGE);
    d.pct = (m.rate - 1) * 100;
    d.engine.setRate(m.rate);
    d.note = m.ok ? "" : t("dj.dk.matchFar", { n: SPEED_RANGE });
    if (m.ok && d.grid && o.grid) {
      if (isPlaying(d) && isPlaying(o)) alignNow(d, o);
      else if (!isPlaying(d) && isPlaying(o)) {
        d.syncOnPlay = true;
        d.note = t("dj.dk.syncArmed", { letter: o.letter });
      }
    }
    paintDeck(d);
    paintShared();
  }

  // Where `d` must be heard at context time T for its downbeats to land on
  // `o`'s, from `heard` (where it would be heard otherwise).
  function stepTarget(d, o, T, heard) {
    return alignTarget({
      aHeard: o.engine.heardAt(T), aRate: rateOf(o), aBeats: o.grid.beats, aDownbeats: o.grid.down,
      bHeard: heard, bRate: rateOf(d), bBeats: d.grid.beats, bDownbeats: d.grid.down,
    });
  }

  function alignNow(d, o) {
    const at = d.engine.earliest();
    const T = at + d.engine.getLatency();
    const target = stepTarget(d, o, T, d.engine.heardAt(T));
    if (target !== null) {
      d.engine.seek(target, { at });
      lockTo(d, o, T, target);
    }
  }

  function startInStep(d, o) {
    const at = d.engine.earliest() + 0.02;
    // A Play is heard from `at` itself on the Signalsmith stage (pre-fed).
    const T = at + d.engine.playDelay();
    const target = stepTarget(d, o, T, posOf(d));
    d.engine.play(target !== null ? { from: target, at } : {});
    if (target !== null) lockTo(d, o, T, target);
  }

  // From now on `d` follows `o`: `heard` is where d is heard at context time
  // T, when the two are on the beat together.
  function lockTo(d, o, T, heard) {
    if (o.lock?.leader === d.letter) o.lock = null;
    const oHeard = o.engine.heardAt(T);
    // Half or double time is counted as the phase meter counts it
    // (djDeckClock.beatScale): 70 BPM against 140 is one beat on every other
    // one, not a deck a beat behind every beat. Fixed for the lock's life,
    // so its offset and every tick's error are in the same counted beats.
    const scale = beatScale(
      60 / (localBpm(o.grid.beats, oHeard) || 120) / o.engine.getRate(),
      60 / (localBpm(d.grid.beats, heard) || 120) / d.engine.getRate(),
    );
    const offset = Math.round(scale.b * beatPhase(d.grid.beats, heard) - scale.a * beatPhase(o.grid.beats, oHeard));
    // Until T the deck is still heard where it was before the jump: no
    // correction from that, or the lock would chase a phase that is already
    // fixed (measured: it ran to its 3% limit).
    d.lock = { leader: o.letter, offset, from: T, scale };
  }

  // Every tick: each deck in step with the other takes the rate lockRate
  // gives, a glide that keeps the key, and its fader shows it.
  function lockTick() {
    const mixer = mixerIfMade();
    if (!mixer) return;
    for (const d of [decks.A, decks.B]) {
      if (!d.lock) continue;
      const o = decks[d.lock.leader];
      // A hand on either disc moves that song where it likes: its beats are
      // not a clock to follow, nor to be held to (a lock made during a hold,
      // by Auto-mix, ran its follower to the correction's limit).
      const handOn = d.engine.isHeld() || o.engine.isHeld();
      if (!isPlaying(d) || !isPlaying(o) || handOn || !d.grid || !o.grid) { d.lock = null; continue; }
      const T = mixer.ctx.currentTime;
      if (T < d.lock.from) continue;
      const hA = o.engine.heardAt(T);
      const hB = d.engine.heardAt(T);
      const r = lockRate({
        aPhase: beatPhase(o.grid.beats, hA),
        bPhase: beatPhase(d.grid.beats, hB),
        offset: d.lock.offset,
        aRate: o.engine.getRate(),
        aIbi: 60 / (localBpm(o.grid.beats, hA) || 120),
        bIbi: 60 / (localBpm(d.grid.beats, hB) || 120),
        aScale: d.lock.scale.a,
        bScale: d.lock.scale.b,
        range: SPEED_RANGE,
      });
      if (r === null || Math.abs(r - d.engine.getRate()) < 2e-4) continue;
      d.engine.setRate(r);
      d.pct = (r - 1) * 100;
      if (shown) paintDeck(d);
    }
  }

  // A loop of n beats from the beat at or before the playhead; the same size
  // again takes it off, another size changes it from the same start.
  function toggleLoop(d, n) {
    if (!ready(d)) return;
    takeOver();
    unlockFrom(d.letter);
    const beats = d.grid?.beats;
    if (!beats?.length) { d.note = t("dj.dk.noGrid"); paintDeck(d); return; }
    if (d.loop?.beats === n) {
      d.loop = null;
    } else if (d.loop) {
      const i = Math.max(0, beatIndexAt(beats, d.loop.start + 1e-6));
      d.loop = { beats: n, start: d.loop.start, end: beatTime(beats, i + n) };
    } else {
      d.loop = beatLoop(beats, posOf(d), n);
    }
    d.engine.setLoop(d.loop);
    paintDeck(d);
  }

  function jumpTo(d, point, e) {
    if (!ready(d)) return;
    if (!(point.kind === "cue" && e?.shiftKey)) unlockFrom(d.letter);
    if (point.kind === "cue" && e?.shiftKey) {
      setCues(d, d.cues.filter((_, i) => i !== point.i));
      return;
    }
    takeOver();
    // Jumping out of a loop ends it.
    if (d.loop && (point.sec < d.loop.start || point.sec >= d.loop.end)) {
      d.loop = null;
      d.engine.setLoop(null);
    }
    d.engine.seek(point.sec);
    paintDeck(d);
  }

  // + Add: a cue point at the playhead, on its nearest beat, kept with the song.
  function addCue(d) {
    if (!ready(d) || d.cues.length >= MAX_CUES) return;
    const pos = posOf(d);
    const sec = d.grid?.beats?.length ? nearestBeat(d.grid.beats, pos) : pos;
    if (d.cues.some((c) => Math.abs(c - sec) < 0.05)) return;
    setCues(d, [...d.cues, Math.round(sec * 1000) / 1000].sort((a, b) => a - b));
  }

  // A song's cue points are the song's, not a deck's: the same song on both
  // decks shows one list, changed on either, and the whole list is saved.
  // Each deck kept its own copy, so a cue added on one deck was lost on the
  // server at the next one added on the other (each saved its own list).
  function setCues(d, cues) {
    for (const x of [decks.A, decks.B]) {
      if (x !== d && x.track?.id !== d.track.id) continue;
      x.cues = cues;
      buildPoints(x);
      paintDeck(x);
    }
    saveCues(d.track.id, cues);
  }

  // ── Auto-mix ──
  // With Auto-mix on and one deck playing, the set's plan (djPlan.js) is
  // played hands-free: the song after the playing one goes on the other
  // deck in good time, and each join is armed ARM_LEAD_SEC before it
  // starts (a cut, before its jump). Arming puts the whole join on the
  // AudioContext's clock at once (djPlan.joinSchedule): the incoming song's start (from the join's
  // inFrom, when the outgoing song reaches its outAt), both songs' speed
  // steps of the tempo glide (djDeckEngine.scheduleRates), the crossfade
  // (djMixer.scheduleCrossfade) and the stems the style silences
  // (djDeckEngine.setStyleParts). The 50 ms timer below only decides when
  // to arm, shows the join as it goes, and tidies up after it (the
  // outgoing deck stops): a hidden tab, whose timers run once a second,
  // plays the join exactly as a tab in front does. The songs stay in the
  // set.
  //
  // A hand on the run (Play, Cue, a jump or a scrub, the platter, a loop,
  // the speed fader, Match beat, the crossfader, a song loaded on a deck
  // that plays) ends it: Auto-mix goes off, each deck keeps the speed and
  // the stems it has, and a note says so (takeOver). EQ, effects, mute,
  // solo and volume leave it running.

  // How far ahead of the earliest a deck can start the incoming song is
  // started, so both decks' starts are planned in the same frame.
  const START_MARGIN = 0.12;
  const sideOfDeck = (d) => ({
    id: d.track.id,
    g: songBeats({ duration: d.track.duration || durOf(d), bpm: d.track.bpm, grid: d.grid }),
    sections: d.track.sections,
  });
  const sideOfTrack = (tr) => ({ id: tr.id, g: songBeats({ ...tr, grid: gridOf(tr.id) ?? null }), sections: tr.sections });

  // Where in the playing song its outgoing join may start: where its own
  // incoming join ends, as the set's plan has it (0 for a song not in it).
  function planMin(id) {
    const plan = layout();
    const i = plan.items.findIndex((it) => it.id === id);
    return i >= 0 ? plan.items[i].solo : 0;
  }

  // The join Auto-mix plays from the playing deck into `a.track`: the
  // set's own between the two (joinFor), read now, so a change made while
  // it waits is the one played.
  function planFor(a) {
    const out = decks[a.from];
    const into = decks[a.into];
    const join = joinFor(setIds(), dj.joins, out.track.id, a.track.id);
    const onDeck = into.track?.id === a.track.id && !into.loading && !into.error;
    return planJoin(sideOfDeck(out), onDeck ? sideOfDeck(into) : sideOfTrack(a.track), join, { outMin: a.outMin, outRate: rateOf(out), range: SPEED_RANGE });
  }

  // Seconds (real time) until the playing deck reaches `sec` of its song.
  const untilPos = (d, sec) => (sec - posOf(d)) / rateOf(d);
  // Seconds until a join needs the next song: a glide at its start, a cut
  // at its jump (the playing song's bars before it need nothing armed, so
  // a cut is armed ARM_LEAD_SEC before the jump, as a glide before its start).
  const dueIn = (pj, until) => until + (pj.glide ? 0 : pj.dur);

  /**
   * Put a join on the audio clock: `h0` is the context time its start is
   * heard (the outgoing song at outAt), `fromT` how far into it to start
   * (a run started inside it). A start that can no longer be made on time
   * (a timer far behind) starts where the join is by then.
   */
  function arm(a, pj, h0, fromT = 0) {
    const mixer = getMixer();
    const out = decks[a.from];
    const into = decks[a.into];
    const now = mixer.ctx.currentTime;
    const soonest = into.engine.earliest() + START_MARGIN + into.engine.playDelay();
    const t1 = Math.min(pj.dur, Math.max(0, fromT, pj.glide ? soonest - h0 : 0));
    const sch = joinSchedule(pj, h0, t1);
    // The incoming song: at its first speed, from where the join has it (a
    // cut's jump already gone by: from where its song is by now).
    const inAt = h0 + pj.inStartsAt;
    const inHeard = pj.glide ? sch.inStart : Math.max(inAt, soonest);
    const inPos = pj.glide ? sch.start.inPos : pj.inFrom + (inHeard - inAt);
    into.lock = null;
    into.pct = ((pj.glide ? sch.start.inRate : 1) - 1) * 100;
    into.engine.setRate(1 + into.pct / 100);
    into.engine.play({ from: inPos, at: inHeard - into.engine.playDelay() });
    into.played = true;
    notePlayed(into.track.id).then((ok) => { if (ok) link.refreshLists(); });
    // The glide's steps on both decks.
    out.lock = null;
    if (sch.outRates.length) out.engine.scheduleRates(sch.outRates);
    if (sch.inRates.length) into.engine.scheduleRates(sch.inRates);
    // The style's stems: the incoming song's first ones before a sound of
    // it is heard (a bass swap's incoming bass is silent from its start).
    for (const e of sch.parts) {
      const d = e.side === "out" ? out : into;
      const at = e.side === "in" && e.at <= sch.inStart + 1e-6 ? now : e.at;
      d.engine.setStyleParts([{ at, part: e.part, on: e.on }]);
    }
    // The crossfade, from where the crossfader is to the incoming deck's
    // side: each deck on its own song's travel (the join's fades; both the
    // same travel with the default ones, the even crossfade).
    const x0 = mix.x;
    const x1 = into.letter === "A" ? -1 : 1;
    const place = (v) => x0 + (x1 - x0) * v;
    const own = into.letter === "A" ? ["xa", "xb"] : ["xb", "xa"];
    mixer.scheduleCrossfade(sch.xf.map((p) => ({ at: p.at, x: place(p.x), [own[0]]: place(p.xIn), [own[1]]: place(p.xOut) })));
    Object.assign(a, { phase: "armed", pj, sch, h0, x0, x1, join: { bars: pj.bars, style: pj.style }, fadeSec: pj.dur });
    paintDeck(into);
    paintShared();
  }

  // An armed join taken back before it starts (its join changed meanwhile):
  // the incoming deck waits at its start again, unarmed.
  function disarm(a) {
    const out = decks[a.from];
    const into = decks[a.into];
    out.engine.cancelRates();
    into.engine.pause();
    into.engine.seek(a.pj.inFrom);
    for (const d of [out, into]) d.engine.clearStyle();
    getMixer().setCrossfader(mix.x);
    Object.assign(a, { phase: "ready", pj: null, sch: null });
  }

  // The song of the set a hands-free run holds in place (the Timeline lets
  // nothing move up to it, djPlan.runLocked): the song heard; once the next
  // song's join is under way, or armed too close to its start to be taken
  // back (REARM_MARGIN_SEC), that next song.
  function runLockId() {
    if (!dj.run) return null;
    const a = mix.auto;
    const ctx = mixerIfMade()?.ctx;
    if (a?.track && (a.phase === "blend" || (a.phase === "armed" && ctx && ctx.currentTime >= a.sch.inStart - REARM_MARGIN_SEC))) return a.track.id;
    return dj.now?.id ?? null;
  }

  // How long before an armed join's next song starts a change to the join
  // is still taken: later than that, the join plays as armed (both decks'
  // first steps may already be on their way to the audio thread).
  const REARM_MARGIN_SEC = 0.25;
  const SAME_PLAN = ["outAt", "inFrom", "beats", "playStyle", "glide", "factor", "bpmIn"];

  // The set or a song's grid changed while a join is armed: the join is
  // read again and, when it is no longer the one armed, taken back, so the
  // next tick arms the new one (or the next song, when the set's order
  // moved another one after the playing song). Not armed yet (the next song
  // loading on the other deck, or waiting there): when the set now has
  // another song after the playing one, the wait is dropped and the next
  // tick loads that song instead. A song put on that deck by hand is kept
  // (it is not the one the set planned).
  function rethinkArmed() {
    const a = mix.auto;
    if (a && (a.phase === "loading" || a.phase === "ready")) {
      const from = decks[a.from].track;
      const next = from ? queue.next(from.id) : null;
      if (a.planned && a.track.id === a.planned && next?.id !== a.planned) mix.auto = null;
      return;
    }
    const mixer = mixerIfMade();
    if (a?.phase !== "armed" || !mixer) return;
    if (mixer.ctx.currentTime >= a.sch.inStart - REARM_MARGIN_SEC) return;
    const out = decks[a.from];
    const next = out.track ? queue.next(out.track.id) : null;
    if (next?.id !== a.track.id) {
      disarm(a);
      mix.auto = null;
      return;
    }
    const pj = planFor(a);
    if (SAME_PLAN.every((k) => Math.abs((pj[k] ?? 0) - (a.pj[k] ?? 0)) < 1e-6 || pj[k] === a.pj[k])) return;
    disarm(a);
  }

  /**
   * The hand takes over a join that is armed or under way: each deck keeps
   * the speed it has now (the steps not played are dropped), a stem the
   * style silences now stays silent as a mute the hand can undo, the
   * crossfader stays where it is, and an incoming song not started yet
   * waits at its start.
   */
  function letGo(a) {
    const mixer = mixerIfMade();
    if (!mixer || !a.sch) return;
    const now = mixer.ctx.currentTime;
    const started = now >= a.sch.inStart - 0.01;
    for (const d of [decks[a.from], decks[a.into]]) {
      if (!d.engine) continue;
      d.engine.cancelRates();
      if (d === decks[a.into] && !started) {
        d.engine.pause();
        d.engine.clearStyle();
        d.pct = 0;
        d.engine.setRate(1);
      } else {
        d.pct = (d.engine.getRate() - 1) * 100;
        const off = d.engine.styleOff();
        for (const p of off) d.parts[p] = false;
        if (off.length) applyParts(d);
        d.engine.clearStyle(now + 0.05);
      }
      d.styleOff = [];
      paintDeck(d);
    }
    if (now >= a.sch.start.at) mix.x = a.x0 + (a.x1 - a.x0) * joinStateAt(a.pj, now - a.h0).x;
    mixer.setCrossfader(mix.x);
    ui.paintXf();
  }

  function cancelAuto() {
    const a = mix.auto;
    mix.auto = null;
    if (a && (a.phase === "armed" || a.phase === "blend")) letGo(a);
  }

  // A hand on a deck or the crossfader while Auto-mix plays the set:
  // Auto-mix lets go, and says so for a moment. Before anything plays, a
  // hand starting a deck starts the run instead.
  function takeOver() {
    if (!queue.autoOn() || !(isPlaying(decks.A) || isPlaying(decks.B) || mix.auto?.phase === "armed")) return;
    runSeq++;
    cancelAuto();
    queue.setAuto(false);
    showRunNote(t("dj.run.tookOver"));
  }

  // Where the join under way is, every tick: the crossfader and the
  // speeds and stems the decks show (the audio is already scheduled); and
  // at its end the outgoing deck stops and goes back to its own speed.
  function followBlend(a) {
    const mixer = mixerIfMade();
    const now = mixer.ctx.currentTime;
    if (now < a.sch.start.at) return;
    if (a.phase !== "blend") {
      a.phase = "blend";
      paintShared();
    }
    const out = decks[a.from];
    const into = decks[a.into];
    if (now >= a.sch.end) {
      out.engine.pause();
      out.engine.clearStyle();
      out.pct = 0;
      out.engine.setRate(1);
      into.engine.clearStyle();
      for (const d of [out, into]) d.styleOff = [];
      into.pct = (into.engine.getRate() - 1) * 100;
      mix.x = a.x1;
      mixer.setCrossfader(mix.x);
      ui.paintXf();
      mix.auto = null;
      paintDeck(out);
      paintDeck(into);
      paintShared();
      return;
    }
    mix.x = a.x0 + (a.x1 - a.x0) * joinStateAt(a.pj, now - a.h0).x;
    ui.paintXf();
    for (const d of [out, into]) {
      const pct = (d.engine.getRate() - 1) * 100;
      const off = d.engine.styleOff();
      const changed = Math.abs(pct - d.pct) > 0.02 || off.join() !== (d.styleOff || []).join();
      d.pct = pct;
      d.styleOff = off;
      if (changed) paintDeck(d);
    }
  }

  function autoTick() {
    if (!queue.autoOn()) { if (mix.auto) cancelAuto(); mix.next = null; return; }
    const a = mix.auto;
    if (a?.phase === "armed" || a?.phase === "blend") {
      followBlend(a);
      mix.next = a.pj ? { until: Math.max(0, a.h0 - mixerIfMade().ctx.currentTime), style: a.pj.playStyle, bars: a.pj.beats / BEATS_PER_BAR } : null;
      return;
    }
    const playingDecks = [decks.A, decks.B].filter(isPlaying);
    if (playingDecks.length !== 1) { mix.next = null; return; }
    const out = playingDecks[0];
    const into = decks[other(out.letter)];
    // The next song goes on the idle deck in good time. Already there (put
    // by hand), it is played where it is.
    if (!a || a.from !== out.letter) {
      const next = queue.next(out.track.id);
      if (!next) { mix.next = null; return; }
      const probe = { from: out.letter, into: into.letter, track: next, outMin: planMin(out.track.id) };
      let pj = planFor(probe);
      // Started at or past where its join would have started (by hand, or
      // Auto-mix switched on late): the join moves on to the next place
      // there is room for it. A cut counts from its jump: inside its bars
      // (the Timeline's Play there) the cut still comes on time.
      if (dueIn(pj, untilPos(out, pj.outAt)) < LATE_JOIN_SEC) {
        probe.outMin = Math.max(probe.outMin, posOf(out) + LATE_JOIN_SEC * rateOf(out));
        pj = planFor(probe);
      }
      const until = untilPos(out, pj.outAt);
      mix.next = { until, style: pj.playStyle, bars: pj.beats / BEATS_PER_BAR };
      if (until > AUTO_LOAD_AHEAD_SEC) return;
      mix.auto = { phase: "loading", ...probe, planned: next.id };
      if (into.track?.id === next.id && !into.loading && !into.error && into.engine) mix.auto.phase = "ready";
      else loadTrack(into, next);
      paintShared();
      return;
    }
    const pj = planFor(a);
    const until = untilPos(out, pj.outAt);
    mix.next = { until, style: pj.playStyle, bars: pj.beats / BEATS_PER_BAR };
    if (a.phase !== "ready") return;
    // The next song waits at the speed it starts at: the playing song's
    // tempo for a glide, its own for a cut.
    const pct = ((pj.glide ? pj.steps[0].inRate : 1) - 1) * 100;
    if (!isPlaying(into) && Math.abs(pct - into.pct) > 0.01) {
      into.lock = null;
      into.pct = pct;
      into.engine.setRate(1 + pct / 100);
      paintDeck(into);
    }
    if (!armDue(dueIn(pj, until))) return;
    // The playing deck under a hand has no clock to plan on: the join
    // waits until the hand lets go.
    if (out.engine.isHeld()) return;
    arm(a, pj, mixerIfMade().ctx.currentTime + until);
  }

  /**
   * The song of the decks that is heard, for the Playlist and the Timeline:
   * during a blend the one going out (its song is still the set's place);
   * otherwise the one deck playing, or with both playing the one the
   * crossfader leans to. {id, deck, pos}, or null when neither plays.
   */
  function heard() {
    const playing = [decks.A, decks.B].filter((d) => d.track && isPlaying(d));
    if (!playing.length) return null;
    let d = playing[0];
    if (mix.auto?.phase === "blend" && isPlaying(decks[mix.auto.from])) d = decks[mix.auto.from];
    else if (playing.length === 2) d = mix.x > 0 ? decks.B : decks.A;
    return { id: d.track.id, deck: d.letter, pos: posOf(d) };
  }

  // ── Playing the set from a point (the Timeline's Play) ──

  // Moved by every Play, Stop and takeover: a Play still loading its songs
  // when another comes gives way.
  let runSeq = 0;

  /**
   * Play the set hands-free from set second `sec`: the song there on a
   * deck at that point of it and at its planned speed, the next song on
   * the other deck, Auto-mix on, and the set runs to its end.
   *
   * Inside a transition the run starts in it, as planned: both songs at
   * their places and speeds of the glide, the crossfader part way and the
   * style's stems as they are there, and the rest of the join scheduled
   * from there. Inside a cut (the outgoing song's last bars before the
   * jump) the outgoing song plays from there and the cut comes when it
   * should.
   */
  async function playFrom(sec) {
    const seq = ++runSeq;
    let plan = layout();
    if (!plan.items.length) return false;
    const at = Math.max(0, Math.min(plan.total - 0.05, Number(sec) || 0));
    const j = joinAt(plan, at);
    const inGlide = j >= 0 && plan.joins[j].glide;
    const first = inGlide ? j : Math.max(0, songAt(plan, at));
    const outTr = dj.set[first];
    const nextTr = dj.set[first + 1] || null;
    cancelAuto();
    queue.setAuto(false);
    for (const d of [decks.A, decks.B]) {
      unlockFrom(d.letter);
      d.engine?.pause();
      if (d.loop) { d.loop = null; d.engine?.setLoop(null); }
    }
    // The song already on a deck stays there; else deck A.
    const has = (d, tr) => d.track?.id === tr.id && ready(d);
    const O = has(decks.B, outTr) && !has(decks.A, outTr) ? decks.B : decks.A;
    const I = decks[other(O.letter)];
    const loads = [];
    if (!has(O, outTr)) loads.push(loadTrack(O, outTr));
    if (nextTr && !has(I, nextTr)) loads.push(loadTrack(I, nextTr));
    await Promise.all(loads);
    if (seq !== runSeq || !ready(O)) return false;
    // The grids the decks loaded are the plan's: read it again.
    plan = layout();
    const mixer = getMixer();
    mix.x = O.letter === "A" ? -1 : 1;
    mixer.setCrossfader(mix.x);
    ui.paintXf();
    for (const d of [O, I]) { d.styleOff = []; d.engine?.clearStyle(); }
    queue.setAuto(true);
    if (inGlide && nextTr && ready(I)) {
      const pj = plan.joins[j];
      const t0 = Math.max(0, at - pj.start);
      const st = joinStateAt(pj, t0);
      // Both decks heard from one context time, the later of their soonest.
      const hs = Math.max(O.engine.earliest() + O.engine.playDelay(), I.engine.earliest() + I.engine.playDelay()) + START_MARGIN;
      O.pct = (st.outRate - 1) * 100;
      O.engine.setRate(st.outRate);
      O.engine.play({ from: st.outPos, at: hs - O.engine.playDelay() });
      mix.auto = { phase: "ready", from: O.letter, into: I.letter, track: nextTr, outMin: plan.items[j].solo };
      arm(mix.auto, pj, hs - t0, t0);
    } else {
      const st = songTimeAt(plan, first, at);
      O.pct = 0;
      O.engine.setRate(1);
      O.engine.play({ from: st ? st.pos : 0 });
    }
    if (!O.played) {
      O.played = true;
      notePlayed(O.track.id).then((ok) => { if (ok) link.refreshLists(); });
    }
    paintAll();
    return true;
  }

  /** Stop the set: both decks and Auto-mix. */
  function stopRun() {
    runSeq++;
    cancelAuto();
    queue.setAuto(false);
    for (const d of [decks.A, decks.B]) { unlockFrom(d.letter); d.engine?.pause(); }
    paintAll();
  }
  setSetPlayer({ play: playFrom, stop: stopRun });

  // ── Paint ──

  const fill = (input, f) => input.style.setProperty("--fill", `${(Math.max(0, Math.min(1, f)) * 100).toFixed(1)}%`);

  /** Everything about a deck that changes on a click, not every frame. */
  function paintDeck(d) {
    const u = ui[d.letter];
    const tr = d.track;
    const playing = isPlaying(d);
    u.card.classList.toggle("is-loading", d.loading);
    u.title.textContent = tr ? tr.title : t("dj.deck.empty");
    // The disc's cover: the song's own picture once it has loaded, the
    // StemDeck logo until then and whenever there is none.
    const thumb = tr?.thumb || "";
    if (u.artImg.dataset.src !== thumb) {
      u.artImg.dataset.src = thumb;
      u.artImg.hidden = true;
      u.art.classList.add("is-logo");
      if (thumb) u.artImg.src = thumb;
      else u.artImg.removeAttribute("src");
    }
    u.artist.textContent = tr?.artist || "";
    let note = d.note;
    if (d.loading) note = t("dj.dk.loadingSong", { title: tr?.title || "" });
    else if (d.error) note = t(d.error);
    else if (d.engine && tr && !d.engine.keepsKey()) note = note || t("dj.dk.keyLockOff");
    else if (d.lock) note = t("dj.dk.locked", { letter: d.lock.leader });
    u.note.textContent = note;
    u.note.hidden = !note;
    const lost = tr && !d.loading && !d.error ? d.missing : [];
    const lostText = lost.length
      ? plural("dj.dk.missingStems", lost.length, { stems: new Intl.ListFormat(getLanguage(), { type: "conjunction" }).format(lost.map((n) => (hasKey(`stem.${n}`) ? t(`stem.${n}`) : n))) })
      : "";
    if (u.missing.textContent !== lostText) u.missing.textContent = lostText;
    u.missing.hidden = !lostText;
    const songTempo = songBpm(d);
    const play = playingBpm(songTempo, d.pct);
    u.bpm.textContent = play ? play.toFixed(1) : "-";
    u.bpmSub.textContent = songTempo ? t("dj.dk.bpmSub", { bpm: Number(songTempo.toFixed(1)) }) : "";
    u.playIcon.replaceChildren(icon(playing ? "pauseFill" : "playFill", 18, 1.5));
    u.playText.textContent = t(playing ? "dj.deck.pause" : "dj.deck.play");
    u.play.setAttribute("aria-pressed", String(playing));
    const can = ready(d);
    for (const b of [u.play, u.cue]) b.disabled = !can;
    u.speed.value = String(Math.round(d.pct * 10) / 10);
    fill(u.speed, (d.pct + SPEED_RANGE) / (2 * SPEED_RANGE));
    u.speed.setAttribute("aria-valuetext", t("dj.deck.tempoText", { pct: fmtPct(d.pct), bpm: play ? play.toFixed(1) : "-" }));
    u.pitchBpm.textContent = play ? play.toFixed(1) : "-";
    u.pitchPct.textContent = t("dj.deck.pct", { pct: fmtPct(d.pct) });
    for (const b of u.loopBtns) {
      b.setAttribute("aria-pressed", String(d.loop?.beats === Number(b.dataset.beats)));
      b.disabled = !can || !d.grid;
    }
    paintPoints(d);
    for (const p of PARTS) u.partBtns[p].setAttribute("aria-pressed", String(d.parts[p]));
    for (const p of PARTS) {
      const s = u.stemCards[p];
      const fxOn = d.fx.parts[p] === true;
      s.card.classList.toggle("is-silent", !d.heard[p] || (d.styleOff || []).includes(p));
      s.mute.setAttribute("aria-pressed", String(!d.parts[p]));
      s.solo.setAttribute("aria-pressed", String(d.solo[p]));
      s.send.setAttribute("aria-pressed", String(fxOn));
      s.sendText.textContent = t(fxOn ? "dj.dk.stemFxOn" : "dj.dk.stemFxOff");
    }
    for (const f of FX_EFFECTS) u.fxPicks[f].setAttribute("aria-pressed", String(d.fx.effect === f));
    for (const [n, b] of u.fxBeats) b.setAttribute("aria-pressed", String(d.fx.beats === n));
    u.fxOn.setAttribute("aria-pressed", String(d.fx.on));
    u.fxSummary.textContent = fxSummary(d);
    u.fxWet.paint();
    u.fxSecond.paint();
    const cueReady = dj.cue.ok && !!dj.cue.device;
    if (!cueReady && d.phones) { d.phones = false; mixerIfMade()?.setCue(d.letter, false); }
    u.phones.disabled = !cueReady;
    u.phones.title = cueReady ? "" : t(dj.cue.ok ? "dj.cue.pick" : dj.cue.reason || "dj.cue.ask");
    u.phones.setAttribute("aria-pressed", String(d.phones));
    u.phonesText.textContent = t(d.phones ? "dj.dk.phonesOn" : "dj.dk.phonesOff");
    u.vol.value = String(Math.round(d.vol * 100));
    fill(u.vol, d.vol);
    u.vol.setAttribute("aria-valuetext", `${Math.round(d.vol * 100)}%`);
    for (const k of u.knobs) k.paint();
    u.ovStrip.setAttribute("aria-label", tr ? t("dj.dk.overAria", { letter: d.letter, title: tr.title }) : t("dj.deck.empty"));
    paintMotion(d);
    paintPair();
    paintAligned();
    paintProBadge();
  }

  // What each deck shows of the other: its key fit tag ("Key fits B") and
  // whether Match beat can be pressed (both decks ready). Painted for both
  // decks whenever either is, so a song loaded, failed or taken off one
  // deck shows on the other at once: it was painted with the deck alone,
  // and deck A's Match beat stayed disabled after B loaded until A itself
  // was touched.
  function paintPair() {
    for (const d of [decks.A, decks.B]) {
      const u = ui[d.letter];
      const o = decks[other(d.letter)];
      const tr = d.track;
      const lvl = tr && o.track ? harmonicLevel(harmonicMatch(tr.key, o.track.key)) : "unknown";
      u.fit.hidden = !tr || !o.track;
      u.fit.className = `dj-fit is-${lvl === "ok" ? "good" : lvl}`;
      u.fitText.textContent = lvl === "bad" ? t("dj.dk.keyClash", { letter: o.letter }) : lvl === "unknown" ? t("dj.dk.keyUnknown") : t("dj.dk.keyFits", { letter: o.letter });
      u.sync.disabled = !ready(d) || !ready(o);
    }
  }

  // The golden ring on both platters, and the bar's "Beats lined up", while
  // the beats are really matched (djModel.beatMatch): both decks playing,
  // both with a beat grid, their playing tempos aligned and the phase
  // meter's smoothed reading within 10 ms, until it is past 15 ms. It used
  // to be the tempo alone, so the same song on both decks, one of them
  // paused seconds away, wore the ring. paintDeck runs it on every change
  // of tempo and of playing, the frame loop on every new phase reading; the
  // classes and the bar change only when the answer does, and dj.css fades
  // the ring's opacity, nothing else.
  let match = { tempo: false, comparable: false, phase: false, lined: false };
  let aligned = false;
  // The phase meter's last smoothed reading in ms, null while it has none.
  let phaseMs = null;
  function paintAligned() {
    const a = decks.A;
    const b = decks.B;
    const next = beatMatch({
      bpmA: ready(a) ? playingBpm(songBpm(a), a.pct) : null,
      bpmB: ready(b) ? playingBpm(songBpm(b), b.pct) : null,
      playingA: isPlaying(a),
      playingB: isPlaying(b),
      gridA: a.grid?.beats?.length > 1,
      gridB: b.grid?.beats?.length > 1,
      phaseMs,
      was: match,
    });
    const changed = next.tempo !== match.tempo || next.comparable !== match.comparable || next.lined !== match.lined;
    match = next;
    if (next.lined !== aligned) {
      aligned = next.lined;
      ui.A.platter?.classList.toggle("is-aligned", aligned);
      ui.B.platter?.classList.toggle("is-aligned", aligned);
    }
    if (changed) paintStatus();
  }

  function paintPoints(d) {
    const u = ui[d.letter];
    const can = ready(d);
    const chips = d.points.map((p) => {
      const b = pressButton(`dj-chip dj-jump dj-jump-${p.kind}`, (e) => jumpTo(d, p, e));
      b.textContent = p.name;
      b.disabled = !can;
      b.setAttribute("aria-label", t("dj.dk.jumpTo", { name: p.name, time: fmtClock(p.sec) }));
      b.title = t(p.kind === "cue" ? "dj.dk.jumpTitle" : "dj.dk.jumpSectionTitle");
      return b;
    });
    u.addBtn.disabled = !can || d.cues.length >= MAX_CUES;
    u.jumpBox.replaceChildren(...chips, u.addBtn);
    u.jumpDots.replaceChildren();
    const dur = durOf(d);
    if (d.track && dur > 0) {
      d.points.forEach((p) => {
        u.jumpDots.append(svg("circle", { class: `dj-jump-dot is-${p.kind}`, cx: 104, cy: 13.5, r: 2.4, transform: `rotate(${((p.sec / dur) * 360).toFixed(2)} 104 104)` }));
      });
    }
  }

  // An attribute or text written only when it changes: most of these change
  // once a second, and the rest of the frame only moves pixels.
  const setAttr = (node, name, value) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value); };

  /**
   * What moves while a deck plays: the waveform, the platter, the times.
   * `pos` is the song second to show; the animation frame passes the one
   * the speakers play at its timestamp (djDeckEngine.positionAt).
   */
  function paintMotion(d, pos = d.engine ? d.engine.positionAt() : 0) {
    const u = ui[d.letter];
    const tr = d.track;
    const dur = durOf(d) || 1;
    // What is left at the deck's speed, in real seconds.
    const left = Math.max(0, dur - pos) / rateOf(d);
    const rem = fmtTenths(left);
    const dot = rem.lastIndexOf(".");
    const mainText = tr ? `−${rem.slice(0, dot)}` : "-";
    const tenth = tr ? rem.slice(dot) : "";
    if (u.remMain.textContent !== mainText) u.remMain.textContent = mainText;
    if (u.remTenth.textContent !== tenth) u.remTenth.textContent = tenth;
    setAttr(u.platter, "aria-valuetext", t("dj.dk.platterText", { time: fmtClock(pos), left: fmtClock(left) }));
    const label = tr ? t("dj.dk.overLabel", { title: tr.title, time: fmtClock(pos) }) : t("dj.deck.empty");
    if (u.ovLabel.textContent !== label) u.ovLabel.textContent = label;
    setAttr(u.ovStrip, "aria-valuemin", "0");
    setAttr(u.ovStrip, "aria-valuemax", String(Math.round(dur)));
    setAttr(u.ovStrip, "aria-valuenow", String(Math.round(pos)));
    setAttr(u.ovStrip, "aria-valuetext", fmtClock(pos));
    drawWave(d, pos);
  }

  // The bar between the waveforms (djModel.beatStatus): a verdict on the
  // beats only while the phase meter has a reading; with a deck paused, the
  // tempos alone.
  function paintStatus() {
    const a = decks.A;
    const b = decks.B;
    const s = beatStatus(match, playingBpm(songBpm(a), a.pct), playingBpm(songBpm(b), b.pct));
    status.classList.toggle("is-lined", s.lined);
    statusText.textContent = t(s.text, s.textArgs);
    statusSub.textContent = t(s.sub, s.subArgs);
  }

  /** The beat status between the waveforms, and the library's ratings. */
  function paintShared() {
    paintAligned();
    paintStatus();
    ui.paintXf();
    queue.paint();
    link.refresh();
  }

  function paintAll() {
    paintDeck(decks.A);
    paintDeck(decks.B);
    paintShared();
  }

  // ── Waveform drawing ──
  // Each strip shows WINDOW_BEATS of its song centred on the playhead, so two
  // decks at the same tempo scroll at the same speed and their beat lines,
  // drawn from each song's beat grid, can be seen to meet. Inside it, one
  // waveform per part the song has (djWave.js), in the Studio's colour for
  // that part, a part switched off dimmed. Played is grey, still to come in
  // colour.

  const windowSec = (d) => (WINDOW_BEATS * 60) / (songBpm(d) || 120);

  function readColours() {
    const css = getComputedStyle(root);
    const v = (n) => css.getPropertyValue(n).trim();
    colours = { A: v("--dj-a"), B: v("--dj-b"), played: v("--dj-played"), bar: v("--dj-beat-bar"), beat: v("--dj-beat"), edge: v("--dj-beat-edge"), edgeSoft: v("--dj-beat-edge-soft"), loop: v("--dj-loop-bg") };
    ui.A.strip?.reset();
    ui.B.strip?.reset();
  }

  function drawWave(d, pos) {
    if (!colours) readColours();
    const tr = d.track;
    ui[d.letter].strip.draw({
      id: tr?.id || null,
      pos,
      win: windowSec(d),
      duration: durOf(d),
      beats: d.grid?.beats || null,
      down: d.grid?.down || null,
      peaks: tr ? peaksOf(tr) : null,
      order: PARTS,
      has: partsOf((tr?.files || []).map((f) => f.name)),
      on: d.heard,
      loop: d.loop,
      colours,
      stemColour: (part) => STEM_COLORS[part] || colours[d.letter],
    });
  }

  // ── Meters ──

  function paintMeters() {
    const mixer = mixerIfMade();
    const lv = mixer ? mixer.levels() : { A: 0, B: 0 };
    for (const L of ["A", "B"]) {
      const d = decks[L];
      const peak = lv[L] || 0;
      // Falls back at about 20 dB a second; jumps up at once.
      const db = peak > 0 ? Math.max(-METER_DB, 20 * Math.log10(peak)) : -METER_DB;
      const target = (db + METER_DB) / METER_DB;
      d.level = target > d.level ? target : Math.max(target, d.level - 0.02);
      const u = ui[L];
      const n = Math.round(d.level * LEDS);
      if (n === u.lit) continue;
      u.lit = n;
      u.leds.forEach((s, i) => s.classList.toggle("is-on", i < n));
    }
  }

  // ── The loop ──
  // Painting runs on animation frames while the view shows; Auto-mix and the
  // end of a song are watched on a timer as well, so a set carries on with
  // DJ Mode open on another tab.

  let raf = 0;
  // Every frame reads where each deck is heard at the frame's own timestamp,
  // so the strips scroll by exactly the time between frames.
  let lastFrame = 0;
  function frame(now) {
    raf = 0;
    if (!shown) return;
    const dt = lastFrame ? (now - lastFrame) / 1000 : 0;
    lastFrame = now;
    const at = { A: 0, B: 0 };
    for (const d of [decks.A, decks.B]) {
      if (!d.track) continue;
      const pos = d.engine ? d.engine.positionAt(now) : 0;
      at[d.letter] = pos;
      paintMotion(d, pos);
      spinDisc(d, pos, dt);
    }
    paintPhase(at, dt);
    paintMeters();
    queue.tick();
    raf = requestAnimationFrame(frame);
  }

  // The phase meter, every frame while both decks play: the two decks'
  // beats apart in real ms and which is ahead, from their grids at the
  // places the strips are drawn at (djDeckClock.phaseOffset), smoothed on
  // the circle of a beat so it can be read (smoothPhase). Its colour says
  // lined up, close or off (PHASE_LINED_MS, PHASE_CLOSE_MS). A deck with no
  // beat grid is named instead of a number. Text is written only when it
  // changes.
  let phaseSmooth = null;
  let phaseShown = "";
  function paintPhase(at, dt) {
    const a = decks.A;
    const b = decks.B;
    const both = isPlaying(a) && isPlaying(b);
    let state = "";
    let text = "";
    let reading = null;
    if (both) {
      const ga = a.grid?.beats?.length > 1;
      const gb = b.grid?.beats?.length > 1;
      if (!ga || !gb) {
        phaseSmooth = null;
        state = "nogrid";
        text = !ga && !gb ? t("dj.phase.noGrids") : t("dj.phase.noGrid", { deck: ga ? "B" : "A" });
      } else {
        const r = phaseOffset({ aBeats: a.grid.beats, aPos: at.A, aRate: a.engine.getRate(), bBeats: b.grid.beats, bPos: at.B, bRate: b.engine.getRate() });
        phaseSmooth = smoothPhase(phaseSmooth, r.beats, dt);
        const ms = Math.round(phaseSmooth.beats * r.beatMs);
        reading = phaseSmooth.beats * r.beatMs;
        state = phaseState(ms);
        text = ms === 0 ? t("dj.phase.even") : t("dj.phase.ahead", { deck: ms > 0 ? "A" : "B", ms: Math.abs(ms) });
      }
    } else phaseSmooth = null;
    // The ring and the bar go by the same reading the meter shows.
    if (reading !== phaseMs) {
      phaseMs = reading;
      paintAligned();
    }
    const sig = `${both}|${state}|${text}`;
    if (sig === phaseShown) return;
    phaseShown = sig;
    phase.hidden = !both;
    phase.className = `dj-phase is-${state || "off"}`;
    phase.textContent = text;
  }

  // Turn a deck's disc: only its transform changes, on a layer of its own
  // (dj.css .dj-platter-disc), so a frame redraws nothing. With reduced
  // motion it stays still and the platter says it is playing instead.
  function spinDisc(d, pos, dt) {
    const u = ui[d.letter];
    const playing = isPlaying(d);
    if (playing !== d.shownPlaying) {
      d.shownPlaying = playing;
      u.platter.classList.toggle("is-playing", playing);
    }
    if (reducedMotion?.matches) return;
    const before = d.spin.angle;
    d.spin = spinStep(d.spin, { dt, pos, playing, rate: rateOf(d) });
    if (d.spin.angle !== before) u.disc.style.transform = `rotate(${d.spin.angle.toFixed(2)}deg)`;
  }
  let playState = "";
  const timer = setInterval(() => {
    lockTick();
    autoTick();
    fxTempoTick();
    setNow(heard());
    setRun(queue.autoOn() && (isPlaying(decks.A) || isPlaying(decks.B) || mix.auto?.phase === "armed"));
    setRunLock(runLockId());
    // A deck that stopped by itself (its song ended): repaint its button.
    const now = `${isPlaying(decks.A)}|${isPlaying(decks.B)}`;
    if (now !== playState) {
      playState = now;
      if (shown) paintAll();
    }
  }, 50);
  void timer;

  const resize = () => {
    if (!shown) return;
    paintMotion(decks.A);
    paintMotion(decks.B);
  };
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
  // Back on this tab: the Queue again, as another tab may have changed it.
  document.addEventListener("visibilitychange", () => {
    if (shown && document.visibilityState === "visible") queue.refresh();
  });

  // Switching to Simple hides Pro's controls and leaves the sound as it is:
  // a loop, an effect, a solo, an EQ band or the filter set in Pro goes on,
  // with no control on screen. The badge under Simple and Pro says so while
  // any of them does (proActive), and a press on it stops them all (stopPro).
  function proActive(d) {
    return !!d.loop || d.fx.on || PARTS.some((p) => d.solo[p]) || d.filter !== DECK_DEFAULTS.filter || EQ_BANDS.some((b) => d.eq[b] !== DECK_DEFAULTS.eq);
  }

  function paintProBadge() {
    const b = ui.level.proBadge;
    const show = !dj.pro && (proActive(decks.A) || proActive(decks.B));
    if (b.hidden === !show) return;
    // Pressed, it goes: the focus goes to Simple, not to the page.
    if (!show && document.activeElement === b) ui.level.simple.focus();
    b.hidden = !show;
  }

  // The badge's press: on both decks the loop off, the effect off, every
  // solo off (the mutes stay as Simple's Parts show them), the EQ flat and
  // the filter off, as their own controls would put them.
  function stopPro() {
    const mixer = mixerIfMade();
    for (const d of [decks.A, decks.B]) {
      if (d.loop) {
        d.loop = null;
        d.engine?.setLoop(null);
      }
      if (d.fx.on) {
        d.fx.on = false;
        applyFx(d);
      }
      if (PARTS.some((p) => d.solo[p])) {
        for (const p of PARTS) d.solo[p] = false;
        applyParts(d);
      }
      for (const band of EQ_BANDS) {
        if (d.eq[band] === DECK_DEFAULTS.eq) continue;
        d.eq[band] = DECK_DEFAULTS.eq;
        mixer?.setEq(d.letter, band, d.eq[band]);
      }
      if (d.filter !== DECK_DEFAULTS.filter) {
        d.filter = DECK_DEFAULTS.filter;
        mixer?.setFilter(d.letter, d.filter);
      }
      paintDeck(d);
    }
  }

  const paintLevel = () => {
    root.classList.toggle("is-pro", dj.pro);
    ui.level.simple.setAttribute("aria-pressed", String(!dj.pro));
    ui.level.pro.setAttribute("aria-pressed", String(dj.pro));
    paintProBadge();
  };
  onChange((what) => {
    if (what === "level") paintLevel();
    if (what === "cue" || what === "volume") paintAll();
    if (what === "set" || what === "grid") rethinkArmed();
  });
  paintLevel();

  return {
    el: root,
    /** DJ Mode opened: the side library is its crate, in every view. */
    enter() {
      link.open();
    },
    /** DJ Mode closed: the library is the library again. */
    leave() {
      link.close();
    },
    show() {
      shown = true;
      colours = null;
      // Another tab may have changed the Queue while this one was away.
      queue.refresh();
      paintAll();
      ro?.observe(ui.A.ovCanvas);
      ro?.observe(ui.B.ovCanvas);
      if (!raf) raf = requestAnimationFrame(frame);
    },
    hide() {
      shown = false;
      cancelAnimationFrame(raf);
      raf = 0;
      lastFrame = 0;
      ro?.disconnect();
    },
    /** Leaving DJ Mode: both decks stop and Auto-mix lets go. */
    stopAll() {
      cancelAuto();
      for (const d of [decks.A, decks.B]) { d.engine?.pause(); }
      if (shown) paintAll();
    },
    update(what) {
      if (!shown || what === "level") return;
      if (what === "language") {
        colours = null;
        for (const d of [decks.A, decks.B]) buildPoints(d);
      }
      paintAll();
      if (what === "language") queue.relabel();
    },
    /** For the tests and measurements: the decks and the mixer. */
    _debug: () => ({ decks, mix, mixer: mixerIfMade(), change, drawnAt: (L) => ui[L].strip.drawnAt(), lastDeck: link.lastDeck, aligned: () => aligned }),
  };
}
