// DJ Mode: the join editor, the one place a transition of the set changes.
//
// A small dialog over DJ Mode: the join's length in bars (4, 8, 16 or 32)
// and its style (djModel.JOIN_STYLES, each one Auto-mix plays,
// djModel.blendPlan). The Playlist's join button and the Timeline's
// transition both open it. A change is saved with the set at once
// (djStore.setJoinAt, djSet.js); Close, Escape or a press outside it closes
// it and gives the focus back to what opened it.
//
// It follows the song it brings in: moved, the dialog shows its new join;
// taken out of the set, or now first, the dialog closes.

import { t, plural } from "../i18n.js";
import { el, button, tx, icon } from "./djUi.js";
import { dj, joinAt, setJoinAt, onChange } from "./djStore.js";
import { JOIN_BARS, JOIN_STYLES, barsToSec, fmtClock, FALLBACK_BPM } from "./djModel.js";

let ui = null;
// The song the open dialog's join brings in, and what opened it.
let inId = null;
let opener = null;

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
    const b = button("dj-join-opt dj-join-bars", () => choose({ bars: n }));
    b.dataset.bars = String(n);
    bars.set(n, b);
    barsGroup.append(b);
  }

  const styleGroup = el("div", "dj-join-group dj-join-styles");
  styleGroup.setAttribute("role", "group");
  tx(styleGroup, "dj.join.style", "aria-label");
  const styles = new Map();
  for (const s of JOIN_STYLES) {
    const b = button("dj-join-opt dj-join-style", () => choose({ style: s }));
    b.dataset.style = s;
    styles.set(s, b);
    styleGroup.append(b);
  }

  const lasts = el("p", "dj-join-note");
  root.append(
    head,
    tx(el("p", "dj-join-cap"), "dj.join.length"), barsGroup,
    tx(el("p", "dj-join-cap"), "dj.join.style"), styleGroup,
    lasts,
  );
  root.addEventListener("keydown", onKey);
  host.append(root);
  document.addEventListener("pointerdown", onOutside, true);
  onChange((what) => {
    if (root.hidden) return;
    if (what === "set" || what === "library") follow();
    else if (what === "language") paint();
  });
  return { root, title, bars, styles, lasts };
}

/** Make the dialog (hidden) now, so the Guide finds its controls before it opens. */
export function ensureJoinEditor() {
  if (!ui) ui = build();
  return ui;
}

// The join's index now: the song it brings in, one place back. -1 when the
// song left the set or is first.
const indexNow = () => dj.set.findIndex((tr) => tr.id === inId) - 1;

function choose(part) {
  const i = indexNow();
  if (i < 0) return;
  setJoinAt(i, { ...joinAt(i), ...part });
  paint();
}

function paint() {
  const i = indexNow();
  if (i < 0) return;
  const from = dj.set[i];
  const to = dj.set[i + 1];
  const join = joinAt(i);
  ui.title.textContent = t("dj.join.title", { from: from.title, to: to.title });
  for (const [n, b] of ui.bars) {
    b.textContent = plural("dj.join.barsN", n);
    b.setAttribute("aria-pressed", String(n === join.bars));
  }
  for (const [s, b] of ui.styles) {
    b.textContent = t(`dj.preset.${s}`);
    b.setAttribute("aria-pressed", String(s === join.style));
  }
  const bpm = from.bpm > 0 ? from.bpm : FALLBACK_BPM;
  ui.lasts.textContent = t(from.bpm > 0 ? "dj.join.lasts" : "dj.join.lastsNoBpm", {
    time: fmtClock(barsToSec(join.bars, bpm)),
    bpm: Math.round(bpm),
  });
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

/** Open the editor for the join between song i and song i + 1, beside `anchor`. */
export function openJoinEditor(i, anchor) {
  if (!ensureJoinEditor() || !dj.set[i] || !dj.set[i + 1]) return;
  inId = dj.set[i + 1].id;
  opener = anchor || null;
  paint();
  ui.root.hidden = false;
  if (anchor) place(anchor);
  const pressed = ui.root.querySelector(".dj-join-bars[aria-pressed=true]");
  (pressed || ui.root.querySelector("button"))?.focus({ preventScroll: true });
}

/** Close the editor; the focus goes back to what opened it unless `refocus` is false. */
export function closeJoinEditor(refocus = true) {
  if (!ui || ui.root.hidden) return;
  ui.root.hidden = true;
  inId = null;
  const back = opener;
  opener = null;
  if (refocus && back?.isConnected) back.focus({ preventScroll: true });
}

/** A join button's press: open the editor on join i, or close it when it shows that join. */
export function toggleJoinEditor(i, anchor) {
  if (joinEditorOpen() === i) closeJoinEditor();
  else openJoinEditor(i, anchor);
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
    const items = [...ui.root.querySelectorAll("button")];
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
  if (opener && opener.contains(e.target)) return;
  closeJoinEditor(false);
}
