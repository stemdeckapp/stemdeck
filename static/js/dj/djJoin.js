// DJ Mode: the join editor, the one place a transition of the set changes.
//
// A small dialog over DJ Mode: the join's length in bars (4, 8, 16 or 32)
// or Free (the length its overlap's edge is dragged to on the Timeline:
// beats, or ms for a cut), its style (djModel.JOIN_STYLES, each one
// Auto-mix plays, djModel.blendPlan), its fades' curve (the fades
// themselves are the Timeline's two handles; a bass swap and a cut have
// none, and the dialog says why), where it starts in the playing song
// (outAt) and where the next song starts (inFrom), each a bar earlier or
// later or back on its default, what the set's plan makes of it
// (djPlan.planJoin: how long it lasts, the tempo glide, or why it plays as
// a cut), and Audition (djStore.auditionJoin: the set from 8 s before the
// join to 8 s after it, as a run plays it). The Playlist's join button and
// the Timeline's transition both open it. A change is saved with the set
// at once (djStore.setJoinAt, djSet.js); Close, Escape or a press outside
// it closes it and gives the focus back to what opened it. A change of the
// set draws the Playlist and the Timeline again, so what opened it may be
// gone by then: the view says how to find its button for the join again.
//
// It follows the song it brings in: moved, the dialog shows its new join;
// taken out of the set, or now first, the dialog closes.

import { t, plural } from "../i18n.js";
import { el, button, tx, icon } from "./djUi.js";
import { dj, joinAt, setJoinAt, setJoinOut, setJoinIn, layout, onChange, auditionJoin } from "./djStore.js";
import { JOIN_BARS, JOIN_STYLES, JOIN_CURVES, FADE_STYLES, BEATS_PER_BAR, JOIN_BEATS_MAX, JOIN_MS_MAX, isFreeJoin, joinFade, fmtClock, fmtTenths } from "./djModel.js";
import { stepBar, SPEED_RANGE } from "./djPlan.js";

let ui = null;
// The song the open dialog's join brings in, what opened it, and how its
// view finds that button again for the join at index i (null: it cannot).
let inId = null;
let opener = null;
let findOpener = null;

function build() {
  const host = document.getElementById("djMode");
  if (!host) return null;
  const root = el("div", "dj-join-pop");
  root.setAttribute("role", "dialog");
  tx(root, "dj.join.aria", "aria-label");
  root.hidden = true;

  const head = el("div", "dj-join-head");
  const title = el("h4", "dj-join-title");
  const close = button("dj-icon-btn dj-icon-sm dj-join-close", () => closeJoinEditor());
  close.append(icon("x", 14));
  tx(close, "dj.join.close", "label");
  head.append(title, close);

  const barsGroup = el("div", "dj-join-group");
  barsGroup.setAttribute("role", "group");
  tx(barsGroup, "dj.join.length", "aria-label");
  const bars = new Map();
  for (const n of JOIN_BARS) {
    const b = button("dj-join-opt dj-join-bars", () => chooseBars(n));
    b.dataset.bars = String(n);
    bars.set(n, b);
    barsGroup.append(b);
  }
  // Free: the length the Timeline's overlap edge sets.
  const free = button("dj-join-opt dj-join-free", () => chooseFree());
  barsGroup.append(free);

  const styleGroup = el("div", "dj-join-group dj-join-styles");
  styleGroup.setAttribute("role", "group");
  tx(styleGroup, "dj.join.style", "aria-label");
  const styles = new Map();
  for (const s of JOIN_STYLES) {
    const b = button("dj-join-opt dj-join-style", () => chooseStyle(s));
    b.dataset.style = s;
    styles.set(s, b);
    styleGroup.append(b);
  }

  // Where it starts in the playing song, and where the next song starts:
  // a bar earlier, a bar later, or back on the default.
  const point = (side) => {
    const group = el("div", "dj-join-group dj-join-point");
    group.setAttribute("role", "group");
    group.dataset.point = side;
    tx(group, `dj.join.${side}`, "aria-label");
    const earlier = button(`dj-join-opt dj-join-step dj-join-${side}-earlier`, () => stepPoint(side, -1));
    earlier.append(icon("minus", 13));
    tx(earlier, "dj.join.earlier", "title");
    tx(earlier, `dj.join.${side}EarlierAria`, "aria-label");
    const value = el("span", `dj-join-value dj-join-${side}-value`);
    const later = button(`dj-join-opt dj-join-step dj-join-${side}-later`, () => stepPoint(side, 1));
    later.append(icon("plus", 13));
    tx(later, "dj.join.later", "title");
    tx(later, `dj.join.${side}LaterAria`, "aria-label");
    const reset = button(`dj-join-opt dj-join-${side}-reset`, () => resetPoint(side));
    tx(reset, "dj.join.reset");
    tx(reset, `dj.join.${side}ResetAria`, "aria-label");
    group.append(earlier, value, later, reset);
    return { group, value, reset };
  };
  const outPoint = point("out");
  const inPoint = point("in");

  // The fades' curve, and a word on the handles (or why there are none).
  const curveGroup = el("div", "dj-join-group dj-join-curves");
  curveGroup.setAttribute("role", "group");
  tx(curveGroup, "dj.join.curve", "aria-label");
  const curves = new Map();
  for (const c of JOIN_CURVES) {
    const b = button("dj-join-opt dj-join-curve", () => chooseCurve(c));
    b.dataset.curve = c;
    curves.set(c, b);
    curveGroup.append(b);
  }
  const fadeReset = button("dj-join-opt dj-join-fade-reset", () => resetFades());
  tx(fadeReset, "dj.join.fadeReset");
  curveGroup.append(fadeReset);
  const fadeNote = el("p", "dj-join-note dj-join-fade-note");

  const lasts = el("p", "dj-join-note dj-join-lasts");
  // Audition: the set around this join, as a run plays it; pressed again, it stops.
  const audition = button("dj-btn dj-join-audition", () => { const i = indexNow(); if (i >= 0) auditionJoin(i); });
  const auditionIcon = el("span", "dj-join-audition-icon");
  const auditionText = el("span");
  audition.append(auditionIcon, auditionText);
  root.append(
    head,
    tx(el("p", "dj-join-cap"), "dj.join.length"), barsGroup,
    tx(el("p", "dj-join-cap"), "dj.join.style"), styleGroup,
    tx(el("p", "dj-join-cap"), "dj.join.fades"), curveGroup, fadeNote,
    tx(el("p", "dj-join-cap"), "dj.join.out"), outPoint.group,
    tx(el("p", "dj-join-cap"), "dj.join.in"), inPoint.group,
    lasts,
    audition,
  );
  root.addEventListener("keydown", onKey);
  host.append(root);
  document.addEventListener("pointerdown", onOutside, true);
  onChange((what) => {
    if (root.hidden) return;
    if (what === "set" || what === "library" || what === "grid") follow();
    else if (what === "language" || what === "audition" || what === "run") paint();
  });
  return { root, title, bars, free, styles, curves, curveGroup, fadeReset, fadeNote, lasts, outPoint, inPoint, audition, auditionIcon, auditionText };
}

/** Make the dialog (hidden) now, so the Guide finds its controls before it opens. */
export function ensureJoinEditor() {
  if (!ui) ui = build();
  return ui;
}

// The join's index now: the song it brings in, one place back. -1 when the
// song left the set or is first.
const indexNow = () => dj.set.findIndex((tr) => tr.id === inId) - 1;

function choose(part, drop = []) {
  const i = indexNow();
  if (i < 0) return;
  const j = { ...joinAt(i), ...part };
  for (const k of drop) delete j[k];
  setJoinAt(i, j);
  paint();
}

// A length in bars: the Free length goes.
function chooseBars(n) {
  choose({ bars: n }, ["beats", "ms"]);
}

// Free, from the length the join has now: beats of the playing song for a
// join that glides, ms for a cut. Already Free: nothing changes.
function chooseFree() {
  const i = indexNow();
  const pj = layout().joins[i];
  if (i < 0 || !pj || isFreeJoin(joinAt(i))) return;
  if (pj.style === "cut") choose({ ms: Math.min(JOIN_MS_MAX, Math.round(pj.dur * 1000)) });
  else choose({ beats: Math.min(JOIN_BEATS_MAX, Math.max(1, Math.round(pj.beats))) });
}

// A style. A Free length stays Free, as long as it is now: in ms when the
// join becomes a cut, in beats when it stops being one.
function chooseStyle(style) {
  const i = indexNow();
  const pj = layout().joins[i];
  if (i < 0 || !pj) return;
  const j = joinAt(i);
  const part = { style };
  if (isFreeJoin(j) && (style === "cut") !== (j.style === "cut")) {
    if (style === "cut") part.ms = Math.min(JOIN_MS_MAX, Math.round(pj.dur * 1000));
    else part.beats = Math.min(JOIN_BEATS_MAX, Math.max(1, Math.round(pj.beats)));
  }
  choose(part);
}

function chooseCurve(curve) {
  choose({ curve });
}

// The fades back on the even crossfade (the curve too).
function resetFades() {
  choose({}, ["fadeOut", "fadeIn", "curve"]);
}

/** The text of a join's length: its bars, or its Free length (beats, or seconds for a cut). */
export function lengthText(pj) {
  if (pj.free && pj.style === "cut") return t("dj.join.secN", { sec: (Math.round(pj.dur * 100) / 100).toFixed(2) });
  if (pj.free) return plural("dj.join.beatsN", Math.round(pj.beats));
  return plural("dj.join.barsN", Math.round((pj.beats / BEATS_PER_BAR) * 10) / 10);
}

// A bar earlier or later (`dir` -1 or 1): the transition's start along the
// playing song, or the next song's start along it, on each song's own bars.
function stepPoint(side, dir) {
  const i = indexNow();
  if (i < 0) return;
  const plan = layout();
  const pj = plan.joins[i];
  if (!pj) return;
  if (side === "out") {
    const it = plan.items[i];
    const to = Math.max(it.solo, Math.min(dj.set[i].duration || it.to, stepBar(it.g, pj.outAt, dir)));
    if (Math.abs(to - pj.outAt) > 1e-3) setJoinOut(i, to);
  } else {
    const g = plan.items[i + 1].g;
    const to = Math.max(0, Math.min(dj.set[i + 1].duration || g.duration, stepBar(g, pj.inFrom, dir)));
    if (Math.abs(to - pj.inFrom) > 1e-3) setJoinIn(i, to);
  }
  paint();
}

function resetPoint(side) {
  const i = indexNow();
  if (i < 0) return;
  if (side === "out") setJoinOut(i, null);
  else setJoinIn(i, null);
  paint();
}

function paint() {
  const i = indexNow();
  if (i < 0) return;
  const from = dj.set[i];
  const to = dj.set[i + 1];
  const join = joinAt(i);
  const pj = layout().joins[i];
  ui.title.textContent = t("dj.join.title", { from: from.title, to: to.title });
  const free = isFreeJoin(join);
  for (const [n, b] of ui.bars) {
    b.textContent = plural("dj.join.barsN", n);
    b.setAttribute("aria-pressed", String(!free && n === join.bars));
  }
  ui.free.textContent = free && pj ? t("dj.join.freeOn", { len: lengthText(pj) }) : t("dj.join.free");
  ui.free.setAttribute("aria-pressed", String(free));
  ui.free.title = t("dj.join.freeTitle");
  for (const [s, b] of ui.styles) {
    b.textContent = t(`dj.preset.${s}`);
    b.setAttribute("aria-pressed", String(s === join.style));
  }
  // The fades: their curve for a style that has them; else why there are none.
  const fade = joinFade(join);
  ui.curveGroup.hidden = !fade;
  for (const [c, b] of ui.curves) {
    b.textContent = t(`dj.curve.${c}`);
    b.setAttribute("aria-pressed", String(!!fade && fade.curve === c));
  }
  ui.fadeReset.disabled = !fade || (fade.fadeOut === 0 && fade.fadeIn === 1 && fade.curve === "power");
  const pctOf = (f) => `${Math.round(f * 100)}%`;
  if (!FADE_STYLES.includes(join.style)) ui.fadeNote.textContent = t(join.style === "cut" ? "dj.join.fadeNoneCut" : "dj.join.fadeNoneBassSwap");
  else if (pj && !pj.glide) ui.fadeNote.textContent = t("dj.join.fadeUnused");
  else ui.fadeNote.textContent = t("dj.join.fadeNote", { out: pctOf(fade.fadeOut), in: pctOf(fade.fadeIn) });
  // Audition: this join's, or Stop while it plays.
  const on = dj.audition?.i === i;
  ui.auditionIcon.replaceChildren(icon(on ? "stopFill" : "playFill", 13, 1.5));
  ui.auditionText.textContent = t(on ? "dj.join.auditionStop" : "dj.join.audition");
  ui.audition.setAttribute("aria-pressed", String(on));
  ui.audition.title = t(dj.run && !dj.audition ? "dj.audition.busy" : "dj.join.auditionTitle");
  if (!pj) return;
  const own = { out: join.outAt !== undefined && join.outFor === from.id, in: join.inFrom !== undefined };
  ui.outPoint.value.textContent = fmtTenths(pj.outAt);
  ui.inPoint.value.textContent = fmtTenths(pj.inFrom);
  ui.outPoint.reset.disabled = !own.out;
  ui.inPoint.reset.disabled = !own.in;
  // What the plan makes of it: the glide, or a cut and why.
  const time = fmtClock(pj.dur);
  let note;
  if (pj.glide) {
    const a = Math.round(pj.bpmOut * 10) / 10;
    const b = Math.round(pj.bpmIn * 10) / 10;
    note = Math.abs(a - b) < 0.05 ? t("dj.join.lastsSame", { time, bpm: a }) : t("dj.join.lastsGlide", { time, from: a, to: b });
  } else if (pj.why === "far") note = t("dj.join.cutFar", { time, n: SPEED_RANGE });
  else if (pj.why === "noTempo") note = t("dj.join.cutNoTempo", { time });
  else if (pj.why === "grid") note = t("dj.join.cutGrid", { time });
  else if (pj.free) note = t("dj.join.cutFree", { time: fmtTenths(pj.dur) });
  else note = t("dj.join.cutStyle", { time });
  ui.lasts.textContent = note;
}

function follow() {
  if (indexNow() < 0) closeJoinEditor(false);
  else paint();
}

function place(anchor) {
  const r = anchor.getBoundingClientRect();
  const box = ui.root.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = Math.min(vw - box.width - 8, Math.max(8, r.left + r.width / 2 - box.width / 2));
  let top = r.bottom + 6;
  if (top + box.height > vh - 8) top = Math.max(8, r.top - box.height - 6);
  if (!Number.isFinite(left)) left = 8;
  ui.root.style.left = `${Math.round(left)}px`;
  ui.root.style.top = `${Math.round(top)}px`;
}

// What opened the dialog, now: the same element, or the one its view drew
// in its place for this join (where the join is now). Null when there is none.
function openerNow() {
  if (opener?.isConnected) return opener;
  const i = indexNow();
  const again = i >= 0 ? findOpener?.(i) ?? null : null;
  opener = again;
  return again;
}

/**
 * Open the editor for the join between song i and song i + 1, beside
 * `anchor`. `find(i)` gives the view's button for join i once the view has
 * drawn it again (the focus goes back to it on close).
 */
export function openJoinEditor(i, anchor, find = null) {
  if (!ensureJoinEditor() || !dj.set[i] || !dj.set[i + 1]) return;
  inId = dj.set[i + 1].id;
  opener = anchor || null;
  findOpener = find;
  paint();
  ui.root.hidden = false;
  if (anchor) place(anchor);
  const pressed = ui.root.querySelector(".dj-join-bars[aria-pressed=true]");
  (pressed || ui.root.querySelector("button"))?.focus({ preventScroll: true });
}

/** Close the editor; the focus goes back to what opened it unless `refocus` is false. */
export function closeJoinEditor(refocus = true) {
  if (!ui || ui.root.hidden) return;
  const back = openerNow();
  ui.root.hidden = true;
  inId = null;
  opener = null;
  findOpener = null;
  if (refocus && back) back.focus({ preventScroll: true });
}

/** A join button's press: open the editor on join i, or close it when it shows that join. */
export function toggleJoinEditor(i, anchor, find = null) {
  if (joinEditorOpen() === i) closeJoinEditor();
  else openJoinEditor(i, anchor, find);
}

/** Whether the editor is open, and on which join (for the views and tests). */
export function joinEditorOpen() {
  return ui && !ui.root.hidden ? indexNow() : -1;
}

function onKey(e) {
  if (e.key === "Escape") {
    // DJ Mode closes on Escape too: this one closes the editor only.
    e.preventDefault();
    e.stopPropagation();
    closeJoinEditor();
  } else if (e.key === "Tab") {
    // The focus stays in the dialog while it is open.
    const items = [...ui.root.querySelectorAll("button:not(:disabled)")].filter((b) => b.offsetParent !== null);
    const i = items.indexOf(document.activeElement);
    const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : (i + 1) % items.length;
    e.preventDefault();
    items[next]?.focus();
  }
}

function onOutside(e) {
  if (!ui || ui.root.hidden) return;
  if (!(e.target instanceof Element) || ui.root.contains(e.target)) return;
  // A press on what opened it is left to it (it opens and closes the
  // editor); a press anywhere else closes it.
  if (openerNow()?.contains(e.target)) return;
  closeJoinEditor(false);
}
