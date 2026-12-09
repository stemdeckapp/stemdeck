// DJ Mode: a full-screen workspace for mixing the library's songs live,
// after MixMeister Fusion, with what StemDeck adds of its own: every song is
// already split into stems, so a deck can drop its vocals or its bass.
//
// Entered from the Mode menu (modeUi.js), like Karaoke and Performance, and
// one of them at a time. It covers the studio under the top bar and right of
// the library sidebar (placeLayer), as Karaoke does: the side library is DJ
// Mode's crate (djLibrary.js), with its search, folders, favourites and
// import, and the top bar keeps its link box and online search. Choosing
// another mode in the Mode menu closes it, and so does Escape. Opening it
// pauses the Studio's song; closing it stops the decks.
//
// The tabs:
//   Decks       djDecks.js       two decks playing the library's songs, the
//                                mixer, and the Queue with Auto-mix (djQueue.js)
//   Playlist    djPlaylist.js    the set in order: BPM, key, Camelot, how each
//                                join fits, and each join's transition
//   Timeline    djTimeline.js    the set laid out in time, live as it plays
// All three show one set, the Queue, kept on the server (djSet.js). The
// header's Record mix records what the master plays; its menu also opens
// Export (djExport.js), a preview: its render writes no file yet.

import { t, plural, onLanguageChange } from "../i18n.js";
import { el, button, tx, icon, relabel } from "./djUi.js";
import { dj, VIEWS, LEVEL_DEFAULTS, init, onChange, change, setView, layout, refreshLibrary, undo, redo } from "./djStore.js";
import { bindReset } from "../controlReset.js";
import { loadLibrary, loadPeaks, peaksOf } from "./djData.js";
import { refreshSet } from "./djSet.js";
import { fmtClock, fmtRecClock } from "./djModel.js";
import { getMixer, mixerIfMade, cueOutputs } from "./djMixer.js";
import { transport, togglePlayPause } from "../transport.js";
import { inLibraryList } from "../libraryDeleteKey.js";
import { createPlaylistView } from "./djPlaylist.js";
import { createTimelineView } from "./djTimeline.js";
import { createDecksView } from "./djDecks.js";
import { createExportView } from "./djExport.js";

const VIEW_FACTORY = {
  decks: createDecksView,
  playlist: createPlaylistView,
  timeline: createTimelineView,
};

let root = null;
let open = false;
let built = false;
let ui = null;
let opener = null;
const views = {};
let exportView = null;
const listeners = new Set();
// The elements this view made inert on open, to give back on close.
let madeInert = [];
// Record mix: the master, recorded by the mixer (djMixer.js). `file` is the
// last recording, offered to save until the next one starts.
const rec = { on: false, last: 0, timer: 0, file: null };
// The headphone output select's entry that asks for the outputs' names.
const ASK = "\u0000ask";

// ── Build ──

function build() {
  root = document.getElementById("djMode");
  if (!root) return false;
  root.replaceChildren();
  tx(root, "dj.regionAria", "aria-label");
  root.tabIndex = -1;

  const head = el("header", "dj-head");

  // Left: the mark, the title, Record mix.
  const left = el("div", "dj-head-left");
  const mark = el("span", "dj-head-mark");
  mark.append(icon("logo", 16, 1.5));
  const titles = el("div", "dj-head-titles");
  const title = tx(el("h2", "dj-head-title"), "dj.title");
  const summary = el("p", "dj-head-sub");
  titles.append(title, summary);

  const recWrap = el("div", "dj-rec-wrap");
  const recBtn = button("dj-rec", () => toggleRecMenu());
  recBtn.setAttribute("aria-haspopup", "menu");
  recBtn.setAttribute("aria-expanded", "false");
  recBtn.setAttribute("aria-controls", "djRecMenu");
  const recDot = el("span", "dj-rec-dot");
  recDot.append(icon("recDot", 12, 1.5));
  const recTime = el("span", "dj-rec-time", fmtRecClock(0));
  recBtn.append(recDot, tx(el("span"), "dj.head.record"), recTime);
  tx(recBtn, "dj.head.recordTitle", "title");
  const recMenu = el("div", "dj-menu");
  recMenu.id = "djRecMenu";
  recMenu.setAttribute("role", "menu");
  recMenu.hidden = true;
  const recToggle = button("dj-menu-item dj-rec-toggle", () => { closeRecMenu(true); setRecording(!rec.on); });
  recToggle.setAttribute("role", "menuitem");
  const recToggleText = el("span");
  const recToggleDot = el("span", "dj-rec-dot");
  recToggleDot.append(icon("recDot", 12, 1.5));
  recToggle.append(recToggleDot, recToggleText);
  // The last recording, as a file to save.
  const recSave = el("a", "dj-menu-item dj-rec-save");
  recSave.setAttribute("role", "menuitem");
  recSave.hidden = true;
  const recSaveText = el("span");
  recSave.append(icon("file", 14, 1.5), recSaveText);
  recSave.addEventListener("click", () => closeRecMenu(true));
  const recNote = el("p", "dj-menu-note");
  recNote.hidden = true;
  const exportItem = button("dj-menu-item dj-rec-export", () => { closeRecMenu(); openExport(); });
  exportItem.setAttribute("role", "menuitem");
  // Export is still a preview: its tag says so, and its title why.
  exportItem.append(icon("export", 14, 1.5), tx(el("span"), "dj.head.export"), tx(el("span", "dj-tab-tag"), "dj.view.previewTag"));
  tx(exportItem, "dj.view.previewTitle", "title");
  recMenu.append(recToggle, recSave, recNote, exportItem);
  recMenu.addEventListener("keydown", onMenuKey);
  recWrap.append(recBtn, recMenu);
  left.append(mark, titles, recWrap);

  // Centre: the tabs.
  const tabs = el("div", "dj-tabs");
  tabs.setAttribute("role", "tablist");
  tx(tabs, "dj.tabsAria", "aria-label");
  const tabBtns = {};
  for (const v of VIEWS) {
    const b = button("dj-tab", () => setView(v));
    b.id = `djTab-${v}`;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-controls", `djView-${v}`);
    b.dataset.view = v;
    b.append(tx(el("span"), `dj.view.${v}`));
    tabs.append(b);
    tabBtns[v] = b;
  }
  tabs.addEventListener("keydown", onTabsKey);

  // Right: headphone and master volume. Simple or Pro is on the Decks
  // mixer, under the crossfader (djDecks.js), the one view it changes.
  const right = el("div", "dj-head-right");
  const vol = (key, ariaKey, prop) => {
    const wrap = el("label", "dj-head-vol");
    const input = el("input", "dj-hslider");
    input.dataset.vol = prop;
    input.type = "range";
    input.min = "0";
    input.max = "100";
    tx(input, ariaKey, "aria-label");
    const paint = () => {
      const pct = Math.round(dj[prop] * 100);
      input.value = String(pct);
      input.style.setProperty("--fill", `${pct}%`);
      input.setAttribute("aria-valuetext", `${pct}%`);
    };
    const apply = (v) => {
      dj[prop] = v;
      const mixer = mixerIfMade();
      if (prop === "master") mixer?.setMaster(dj.master);
      else mixer?.setPhones(dj.phones);
      paint();
    };
    input.addEventListener("input", () => apply(Number(input.value) / 100));
    // Double-click or Home: back to where DJ Mode opens it.
    bindReset(input, () => apply(LEVEL_DEFAULTS[prop]));
    paint();
    wrap.append(tx(el("span", "dj-head-vol-label"), key), input);
    return wrap;
  };
  // Where the headphone cue plays: an output of its own (djMixer.cueOutputs).
  const cueWrap = el("label", "dj-head-vol dj-head-cueout");
  const cueSel = el("select", "dj-head-select");
  tx(cueSel, "dj.cue.outputAria", "aria-label");
  cueSel.addEventListener("change", async () => {
    const v = cueSel.value;
    if (v === ASK) {
      cueSel.value = "";
      await refreshCue(true);
      return;
    }
    if (await getMixer().setCueOutput(v)) dj.cue.device = v;
    else {
      dj.cue.device = "";
      cueSel.value = "";
    }
    change("cue");
  });
  cueWrap.append(tx(el("span", "dj-head-vol-label"), "dj.cue.output"), cueSel);
  right.append(vol("dj.head.phones", "dj.head.phonesAria", "phones"), cueWrap, vol("dj.head.master", "dj.head.masterAria", "master"));

  head.append(left, tabs, right);

  const body = el("div", "dj-body");
  const loading = tx(el("p", "dj-loading"), "dj.loading");
  body.append(loading);

  // Export, as a dialog over the views.
  const dialog = el("dialog", "dj-dialog");
  tx(dialog, "dj.head.export", "aria-label");
  const dHead = el("div", "dj-dialog-head");
  const dClose = button("dj-icon-btn", () => dialog.close());
  dClose.append(icon("x", 16, 1.5));
  tx(dClose, "dj.ex.close", "label");
  dHead.append(tx(el("h3", "dj-dialog-title"), "dj.head.export"), dClose);
  const dBody = el("div", "dj-dialog-body");
  dialog.append(dHead, dBody);
  dialog.addEventListener("close", () => {
    exportView?.hide();
    ui.recBtn.focus({ preventScroll: true });
  });

  root.append(head, body, dialog);
  root.addEventListener("keydown", onRootKey);
  document.addEventListener("pointerdown", onOutside, true);
  ui = { head, summary, tabBtns, body, loading, recBtn, recTime, recMenu, recToggle, recToggleText, recSave, recSaveText, recNote, cueSel, dialog, dBody };
  paintRec();
  built = true;
  return true;
}

// ── Record mix ──

function paintRec() {
  ui.recBtn.classList.toggle("is-on", rec.on);
  ui.recToggleText.textContent = t(rec.on ? "dj.head.recordStop" : "dj.head.recordStart");
  const sec = rec.on ? mixerIfMade()?.recordingSeconds() || 0 : rec.last;
  ui.recTime.textContent = fmtRecClock(sec);
  ui.recSave.hidden = !rec.file;
  if (rec.file) {
    ui.recSave.href = rec.file.url;
    ui.recSave.download = rec.file.name;
    ui.recSaveText.textContent = t("dj.head.recordSave", { time: fmtRecClock(rec.file.seconds) });
  }
}

function recordName(type) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const ext = /ogg/.test(type) ? "ogg" : /mp4/.test(type) ? "m4a" : "webm";
  return `StemDeck mix ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${ext}`;
}

async function setRecording(on) {
  if (rec.on === on) return;
  clearInterval(rec.timer);
  rec.timer = 0;
  ui.recNote.hidden = true;
  if (on) {
    const mixer = getMixer();
    if (!mixer.canRecord() || !mixer.startRecording()) {
      ui.recNote.textContent = t("dj.head.recordNo");
      ui.recNote.hidden = false;
      openRecMenu();
      return;
    }
    rec.on = true;
    if (rec.file) URL.revokeObjectURL(rec.file.url);
    rec.file = null;
    rec.timer = setInterval(paintRec, 250);
  } else {
    rec.on = false;
    const out = await mixerIfMade()?.stopRecording();
    if (out?.blob?.size) {
      rec.last = out.seconds;
      rec.file = { url: URL.createObjectURL(out.blob), seconds: out.seconds, name: recordName(out.type), size: out.blob.size };
    }
  }
  paintRec();
}

/** The decks and the mixer, for the tests and measurements (djDecks.js _debug). */
export function decksDebug() {
  return views.decks?._debug?.() ?? null;
}

/** The last recording, for the tests: {seconds, size, name, url} or null. */
export function lastRecording() {
  return rec.file ? { ...rec.file } : null;
}

// ── Headphone output ──

async function refreshCue(ask = false) {
  const r = await cueOutputs({ ask });
  dj.cue.ok = r.ok;
  dj.cue.reason = r.reason;
  dj.cue.devices = r.devices;
  if (!r.ok || !r.devices.some((d) => d.id === dj.cue.device)) {
    dj.cue.device = "";
    mixerIfMade()?.setCueOutput("");
  }
  paintCue();
  change("cue");
}

function paintCue() {
  const sel = ui.cueSel;
  const opts = [new Option(t(dj.cue.ok ? "dj.cue.none" : "dj.cue.unavailable"), "")];
  if (dj.cue.ok) for (const d of dj.cue.devices) opts.push(new Option(d.label || t("dj.cue.outputN", { n: opts.length }), d.id));
  if (!dj.cue.ok && dj.cue.reason === "dj.cue.ask") opts.push(new Option(t("dj.cue.find"), ASK));
  sel.replaceChildren(...opts);
  sel.value = dj.cue.device || "";
  sel.title = dj.cue.ok ? t("dj.cue.pickTitle") : t(dj.cue.reason || "dj.cue.ask");
}

function toggleRecMenu() {
  if (ui.recMenu.hidden) openRecMenu();
  else closeRecMenu(true);
}

function openRecMenu() {
  paintRec();
  ui.recMenu.hidden = false;
  ui.recBtn.setAttribute("aria-expanded", "true");
  ui.recToggle.focus();
}

function closeRecMenu(refocus = false) {
  if (!ui || ui.recMenu.hidden) return;
  ui.recMenu.hidden = true;
  ui.recBtn.setAttribute("aria-expanded", "false");
  ui.recNote.hidden = true;
  if (refocus) ui.recBtn.focus();
}

function onMenuKey(e) {
  const items = [...ui.recMenu.querySelectorAll("[role=menuitem]")];
  const i = items.indexOf(document.activeElement);
  if (e.key === "ArrowDown") items[(i + 1) % items.length].focus();
  else if (e.key === "ArrowUp") items[(i - 1 + items.length) % items.length].focus();
  else if (e.key === "Escape") closeRecMenu(true);
  else if (e.key === "Tab") { closeRecMenu(); return; }
  else return;
  e.preventDefault();
  e.stopPropagation();
}

function onOutside(e) {
  if (!ui || ui.recMenu.hidden) return;
  if (!(e.target instanceof Element) || !e.target.closest(".dj-rec-wrap")) closeRecMenu();
}

function openExport() {
  if (!dj.ready) return;
  if (!exportView) {
    exportView = createExportView();
    ui.dBody.append(exportView.el);
  } else exportView.update("all");
  ui.dialog.showModal();
}

async function fill() {
  const library = await loadLibrary();
  init(library || []);
  ui.loading.remove();
  for (const v of VIEWS) {
    const view = VIEW_FACTORY[v]();
    view.el.id = `djView-${v}`;
    view.el.setAttribute("role", "tabpanel");
    view.el.setAttribute("aria-labelledby", `djTab-${v}`);
    view.el.classList.add("dj-view", `dj-view-${v}`);
    view.el.hidden = true;
    ui.body.append(view.el);
    views[v] = view;
  }
  onChange(onStoreChange);
  if (open) views.decks.enter?.();
  paintHead();
  showView();
  loadSetPeaks();
}

// The waveforms of the set's songs, one song at a time; every view redraws
// as each lands. Again whenever the set changes (a song added).
let peaksRunning = false;
async function loadSetPeaks() {
  if (peaksRunning) return;
  peaksRunning = true;
  try {
    for (let tr = dj.set.find((x) => !peaksOf(x)); tr; tr = dj.set.find((x) => !peaksOf(x))) {
      await loadPeaks(tr);
      if (open) change("peaks");
    }
  } finally {
    peaksRunning = false;
  }
}

function onStoreChange(what) {
  // Where the decks are, every 50 ms while one plays: the views shown only.
  if (what === "now") {
    for (const v of VIEWS) {
      const view = views[v];
      if (view && !view.el.hidden) view.update?.("now");
    }
    return;
  }
  if (what === "view") showView();
  if (what === "set") loadSetPeaks();
  paintHead();
  if (ui.dialog.open && what !== "peaks") exportView?.update(what);
  for (const v of VIEWS) {
    const view = views[v];
    if (!view) continue;
    // A hidden view catches up when it is shown.
    if (view.el.hidden) view.stale = true;
    else view.update?.(what);
  }
}

function showView() {
  for (const v of VIEWS) {
    const on = v === dj.view;
    const b = ui.tabBtns[v];
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    const view = views[v];
    if (!view) continue;
    if (on) {
      view.el.hidden = false;
      if (view.stale) {
        view.stale = false;
        view.update?.("all");
      }
      view.show?.();
    } else if (!view.el.hidden) {
      view.el.hidden = true;
      view.hide?.();
    }
  }
}

function paintHead() {
  if (!ui) return;
  if (!dj.ready) {
    ui.summary.textContent = "";
    return;
  }
  if (dj.view === "decks") {
    ui.summary.textContent = t("dj.head.live");
    return;
  }
  const lay = layout();
  ui.summary.textContent = t("dj.head.summary", {
    name: t("karaoke.tabQueue"),
    tracks: plural("dj.head.tracks", dj.set.length),
    length: fmtClock(lay.total),
  });
}

// ── Keys ──

function onTabsKey(e) {
  const i = VIEWS.indexOf(dj.view);
  let next = null;
  if (e.key === "ArrowRight") next = VIEWS[(i + 1) % VIEWS.length];
  else if (e.key === "ArrowLeft") next = VIEWS[(i - 1 + VIEWS.length) % VIEWS.length];
  else if (e.key === "Home") next = VIEWS[0];
  else if (e.key === "End") next = VIEWS[VIEWS.length - 1];
  if (!next) return;
  e.preventDefault();
  setView(next);
  ui.tabBtns[next].focus();
}

const isTyping = (n) => n instanceof Element && !!n.closest("input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable=true]");

// Keys pressed inside DJ Mode are DJ Mode's: none of them reaches the
// studio's shortcuts (Space plays the song under it, Delete trashes it).
function onRootKey(e) {
  // The Export dialog closes itself on Escape; DJ Mode stays open.
  if (e.target instanceof Element && e.target.closest("dialog[open]")) {
    e.stopPropagation();
    return;
  }
  if (e.key === "Escape" && !e.defaultPrevented && !isTyping(e.target)) {
    e.preventDefault();
    closeDj();
  }
  // Undo and redo the set's edits (djStore.undo, redo): Ctrl+Z, and
  // Ctrl+Shift+Z or Ctrl+Y (Cmd on a Mac). A text field keeps its own.
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === "z" || k === "y") && !e.defaultPrevented && !isTyping(e.target)) {
    e.preventDefault();
    if (k === "y" || e.shiftKey) redo();
    else undo();
  }
  e.stopPropagation();
}

// Delete and Backspace from anywhere else (the rail, the Mode menu, the page)
// never reach the studio's "trash the open song" while DJ Mode covers it. On
// a library row they still move that row's own song to the Trash, as they do
// in every mode (libraryDeleteKey.js).
function onWindowKey(e) {
  if (!open || !(e.key === "Delete" || e.key === "Backspace")) return;
  if (root.contains(e.target) || isTyping(e.target) || inLibraryList(e.target)) return;
  e.preventDefault();
  e.stopPropagation();
}

// ── Open / close ──

// Only what DJ Mode covers: the studio's column and the master drawer. The
// library sidebar and the top bar stay usable beside it.
function setInert() {
  const targets = [...document.querySelectorAll(".daw-main-col, #master-drawer")];
  madeInert = targets.filter((n) => !n.hasAttribute("inert"));
  for (const n of madeInert) n.setAttribute("inert", "");
}

function clearInert() {
  for (const n of madeInert) n.removeAttribute("inert");
  madeInert = [];
}

// The layer covers the studio body: from the bottom of the top bar to the
// bottom of the window, from the library sidebar's right edge to the right
// of the window. Both edges move (the sidebar folds to its rail, a long
// translation wraps the top bar), so they are measured, as Karaoke measures
// its own (karaoke.js placeLayer), and measured again when either resizes.
const layerObserver = typeof ResizeObserver === "function" ? new ResizeObserver(() => placeLayer()) : null;

function placeLayer() {
  if (!open || !root) return;
  const side = document.getElementById("catalogPanel");
  const body = side?.closest(".daw-body");
  if (!side || !body) return;
  root.style.left = `${Math.round(side.getBoundingClientRect().right)}px`;
  root.style.top = `${Math.round(body.getBoundingClientRect().top)}px`;
}

function watchLayer(on) {
  if (on) {
    window.addEventListener("resize", placeLayer);
    for (const sel of ["#catalogPanel", ".daw-topbar"]) {
      const n = document.querySelector(sel);
      if (n) layerObserver?.observe(n);
    }
  } else {
    window.removeEventListener("resize", placeLayer);
    layerObserver?.disconnect();
  }
}

/** Open DJ Mode. The Mode menu closes Karaoke and Performance first. */
export function openDj() {
  if (open) return true;
  if (!built && !build()) return false;
  open = true;
  root.hidden = false;
  document.documentElement.classList.add("dj-open");
  setInert();
  placeLayer();
  watchLayer(true);
  window.addEventListener("keydown", onWindowKey, true);
  opener = document.activeElement instanceof HTMLElement && !root.contains(document.activeElement) ? document.activeElement : null;
  root.focus({ preventScroll: true });
  // One song at a time: the Studio's song pauses where it is.
  if (transport()?.isPlaying?.()) togglePlayPause();
  // The mixer closing DJ Mode suspended renders again, from this click.
  mixerIfMade()?.wake();
  refreshCue(false);
  if (!dj.ready && !ui.filling) {
    ui.filling = true;
    fill().catch((err) => {
      console.warn("[dj] building DJ Mode failed:", err);
      ui.loading.textContent = t("dj.loadFailed");
    });
  } else if (dj.ready) {
    // Read again: a song finished, deleted or put in the Trash while DJ
    // Mode was closed, and the set another tab changed.
    refreshLibrary();
    refreshSet();
    views.decks?.enter?.();
    showView();
  }
  notify();
  return true;
}

export function closeDj() {
  if (!open) return;
  open = false;
  for (const v of VIEWS) views[v]?.hide?.();
  if (ui.dialog.open) ui.dialog.close();
  closeRecMenu();
  // Leaving DJ Mode ends a recording and stops the decks: nothing runs where
  // it cannot be seen.
  setRecording(false);
  views.decks?.stopAll?.();
  views.decks?.leave?.();
  // And the mixer stops rendering (its recorder was stopped just above, so
  // the last of a recording is already handed over).
  mixerIfMade()?.sleep();
  root.hidden = true;
  document.documentElement.classList.remove("dj-open");
  clearInert();
  watchLayer(false);
  window.removeEventListener("keydown", onWindowKey, true);
  notify();
  // Back to what opened it, or the Mode button when that was the menu (its
  // item hides with it) or nothing in particular.
  const usable = opener && opener !== document.body && opener.isConnected && !opener.closest(".mode-menu");
  const back = usable ? opener : document.getElementById("modeBtn");
  back?.focus({ preventScroll: true });
  opener = null;
}

export function isDjOpen() {
  return open;
}

/** Called with the new open state whenever it changes (the Mode menu). */
export function onDjChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function notify() {
  document.dispatchEvent(new CustomEvent("stemdeck:dj-changed", { detail: { open } }));
  for (const cb of listeners) {
    try { cb(open); } catch (err) { console.warn("[dj] change listener failed:", err); }
  }
}

onLanguageChange(() => {
  if (!built) return;
  relabel();
  paintHead();
  paintRec();
  for (const v of VIEWS) views[v]?.update?.("language");
  exportView?.update("language");
});
