// DJ Mode: the one state every view reads, and the one way to change it.
//
// The views never keep their own copy of the set: they read `dj` and call
// the edits here, and `change()` tells every listener what changed ("set",
// "select", "now", "view", "zoom", "level", "cue", "library", "peaks",
// "grid": a song's beat grid was read and the plan moved with it; "run":
// a hands-free run started or ended, or the song it holds in place moved
// on; "history": what Undo and Redo can do changed; "note": a short note
// for the person (dj.note); "audition": a transition's audition started
// or ended; dj.js also calls a view's update with
// "all" when it is shown after it went stale, and "language").
//
// The set's plan (djPlan.planSet: when each song and each join is heard,
// and how fast each song plays) is computed here, once per change, from
// the set, its joins and the songs' beat grids (djData.loadGrid, the same
// grids the decks play on). The Timeline draws it and Auto-mix plays it.
//
// The set is the Queue on the server (djSet.js). `dj.set` is its songs that
// can play now, in order, as the library's songs (djData.js); `dj.joins` how
// each comes in. `dj.now` is where the decks are in it (djDecks.js tells it
// every 50 ms).

import { getTrackSummary, TRACK_TRASHED_EVENT } from "../catalog.js";
import { joinsOf, joinInto, keepSelection, DEFAULT_JOIN } from "./djModel.js";
import { planSet, setTimeOf, runLocked, placeInGap, editAllowed } from "./djPlan.js";
import { loadLibrary, loadSong, loadGrid, gridOf } from "./djData.js";
import { getSet, onSetChange, refreshSet, addToSet, removeFromSet, setJoinOf, stepSet, previewStep } from "./djSet.js";
import { createHistory, keepsLock } from "./djHistory.js";

// The tabs, in order. Export is not a tab: it opens from the header's
// Record mix control (dj.js).
export const VIEWS = Object.freeze(["decks", "playlist", "timeline"]);

// The header's headphone and master volumes as DJ Mode opens, 0 to 1
// (djMixer.faderGain): where they start, and where a reset puts them.
export const LEVEL_DEFAULTS = Object.freeze({ phones: 0.6, master: 0.78 });

export const dj = {
  ready: false,
  // The library's finished songs, as the decks play them (djData.js).
  library: [],
  // The set: its songs that can play now, in play order, and how each
  // comes in, by song id.
  set: [],
  joins: {},
  // The selected song: its place in `set` and its id.
  selected: 0,
  selectedId: null,
  // Where the decks are in the set: {id, index, deck, pos (song seconds),
  // at (set seconds)}, or null when no deck plays a song of the set.
  now: null,
  // A hands-free run: Auto-mix on and a deck playing (djDecks.js), the
  // Timeline's Play turned to Stop.
  run: false,
  // During a run, the last song that stays in place (djPlan.runLocked):
  // the one playing, or the next once its join is too close to plan again.
  lockId: null,
  view: "decks",
  // Simple shows the controls a set needs; Pro adds the EQ knobs, loop
  // sizes, jump points and effects.
  pro: false,
  // The header's headphone and master volumes, 0 to 1 (djMixer.faderGain).
  phones: LEVEL_DEFAULTS.phones,
  master: LEVEL_DEFAULTS.master,
  // The headphone cue's output (djMixer.cueOutputs): whether one can be
  // used, why not (an i18n key), the outputs, and the one chosen.
  cue: { ok: false, reason: "dj.cue.ask", devices: [], device: "" },
  // The timeline's zoom, in pixels per second of the set.
  pps: 1.2,
  // A short note for the person ({key, vars, at}: an i18n key), shown by
  // the Timeline and the Playlist for NOTE_MS: an undo step skipped, an
  // audition refused.
  note: null,
  // A transition played on its own (auditionJoin): {i, stopAt, started}
  // (the join's place, the set second the audition stops at, and whether
  // its run has started yet), or null.
  audition: null,
};

// How long a note (dj.note) stays on screen.
export const NOTE_MS = 5000;

const listeners = new Set();
let layoutCache = null;
let index = new Map();
const asked = new Set();
let deckLoader = null;

export function onChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Tell every view what changed. */
export function change(what) {
  if (what === "set") layoutCache = null;
  for (const cb of listeners) {
    try { cb(what); } catch (err) { console.warn("[dj] a view failed to update:", err); }
  }
}

/**
 * The set's plan (djPlan.planSet), computed once per change: each song with
 * its beat grid when it has been read (until then at its BPM).
 */
export function layout() {
  if (!layoutCache) {
    const songs = dj.set.map((tr) => ({ ...tr, grid: gridOf(tr.id) ?? null }));
    layoutCache = planSet(songs, joinsOf(dj.set.map((tr) => tr.id), dj.joins));
  }
  return layoutCache;
}

// The set's songs' grids, read once each; the plan is computed again when
// they land (one "grid" change for those that land together).
let gridChange = 0;
function readGrids() {
  for (const tr of dj.set) {
    if (gridOf(tr.id) !== undefined) continue;
    loadGrid(tr.id).then(() => {
      if (gridChange) return;
      gridChange = setTimeout(() => {
        gridChange = 0;
        layoutCache = null;
        placeNow();
        change("grid");
      }, 50);
    });
  }
}

// ── The library's songs ──

function reindex() {
  index = new Map(dj.library.map((tr) => [tr.id, tr]));
}

/**
 * The deck copy of a library song, or null until there is one. Null too for
 * a song the library does not offer now (catalog.getTrackSummary, as
 * Karaoke's queue asks): put in the Trash, deleted, or not finished. A song
 * not read yet (an import that finished while DJ Mode was open) is read
 * once, in the background, and then the views are told ("library").
 */
export function songOf(id) {
  if (!id || !getTrackSummary(id)) return null;
  const tr = index.get(id);
  if (tr || asked.has(id)) return tr || null;
  asked.add(id);
  loadSong(id).then((song) => {
    if (song) addSong(song);
  });
  return null;
}

/** A song new to the library (read now): the set and the views look again. */
export function addSong(tr) {
  if (!tr || index.has(tr.id)) return;
  dj.library.unshift(tr);
  index.set(tr.id, tr);
  rebuildSet();
  change("library");
}

/** Read the library again: a song finished, deleted or put in the Trash since. */
export async function refreshLibrary() {
  const library = await loadLibrary();
  if (!library) return;
  dj.library = library;
  reindex();
  asked.clear();
  rebuildSet();
  change("library");
}

// A song put in the Trash (catalog.js) leaves the library here and the set,
// saved as any removal is. DJ Mode read the library once and kept such a
// song in Suggestions and the set until it was opened again.
document.addEventListener(TRACK_TRASHED_EVENT, (e) => {
  const id = e.detail?.id;
  if (!id) return;
  if (index.has(id)) {
    dj.library = dj.library.filter((tr) => tr.id !== id);
    reindex();
  }
  asked.delete(id);
  removeFromSet(id);
  rebuildSet();
  change("library");
});

/** Songs of the library offered now that are not in the set. */
export function suggestable() {
  const ids = new Set(getSet().songs);
  return dj.library.filter((tr) => !ids.has(tr.id) && getTrackSummary(tr.id));
}

// ── The set ──

// `dj.set` from the server's set: the songs that can play now. The
// selection stays on its song wherever it went; when it left, on the song
// now in its place. It stayed on the old index, which after a removal above
// it was another song.
function rebuildSet() {
  const s = getSet();
  const before = dj.set.map((tr) => tr.id);
  dj.set = s.songs.map(songOf).filter(Boolean);
  dj.joins = s.joins;
  const ids = dj.set.map((tr) => tr.id);
  const oldIndex = dj.selectedId && !ids.includes(dj.selectedId) ? before.indexOf(dj.selectedId) : dj.selected;
  const sel = keepSelection(ids, dj.selectedId, oldIndex < 0 ? dj.selected : oldIndex);
  dj.selected = sel.index;
  dj.selectedId = sel.id;
  layoutCache = null;
  placeNow();
  readGrids();
}

/** Fill the state from the library and the server's set (once). */
export function init(library) {
  dj.library = library || [];
  reindex();
  onSetChange(() => {
    rebuildSet();
    change("set");
  });
  rebuildSet();
  dj.ready = true;
  refreshSet();
}

/** The set's song ids shown now, in order. */
export const setIds = () => dj.set.map((tr) => tr.id);

// Every change of the set's songs from a view goes through the three
// edits below, and each keeps the run's lock (lockedIndex): during a
// hands-free run the song playing and those before it do not move or
// leave, and nothing lands before or between them. An edit the lock
// refuses changes nothing and says so (false).

/**
 * Put library song `id` into gap `gap` among the songs shown (gap k is
 * before song k; the end when omitted); one already there moves there
 * (djPlan.placeInGap: its own place counted out). A song the library does
 * not offer now (not finished, in the Trash, gone) is not put in: the
 * server would leave it out of the set anyway. True when the set changed.
 */
export function addTrack(id, gap) {
  if (!getTrackSummary(id)) return false;
  const ids = setIds();
  const { from, to } = placeInGap(ids, id, gap);
  if (from === to || !editAllowed(lockedIndex(), from, to)) return false;
  record(() => addToSet(id, to, ids));
  return true;
}

/** Move the song at `from` to place `to` among the songs shown. True when it moved. */
export function moveTrack(from, to) {
  const tr = dj.set[from];
  if (!tr || from === to || !dj.set[to] || !editAllowed(lockedIndex(), from, to)) return false;
  record(() => addToSet(tr.id, to, setIds()));
  return true;
}

/** Take the song at `index` out of the set. True when it left. */
export function removeTrack(index) {
  const tr = dj.set[index];
  if (!tr || !editAllowed(lockedIndex(), index, null)) return false;
  record(() => removeFromSet(tr.id));
  return true;
}

// ── Undo and redo (djHistory.js) ──
// Every edit a person makes to the set goes through record(): the set
// before and after it is one step. The set changed from elsewhere (another
// tab, a song put in the Trash) is not a step.

const history = createHistory();

function record(fn) {
  const before = getSet();
  fn();
  if (history.push(before, getSet())) change("history");
}

/** Whether Undo and Redo have a step to take. */
export const canUndo = () => history.canUndo();
export const canRedo = () => history.canRedo();

/** Show a short note (an i18n key and its vars) on the Timeline and the Playlist. */
export function note(key, vars = {}) {
  dj.note = { key, vars, at: Date.now() };
  change("note");
}

// Take a step (`peek` the history's, `done` its answer): skipped, with a
// note, when it would move a song the hands-free run holds in place.
function takeStep(peek, done) {
  const step = peek();
  if (!step) return false;
  const next = previewStep(step.from, step.to);
  const shownNext = next.songs.filter((id) => songOf(id));
  if (!keepsLock(setIds(), shownNext, lockedIndex())) {
    done(false);
    note("dj.undo.skipped");
    change("history");
    return false;
  }
  stepSet(step.from, step.to);
  done(true);
  change("history");
  return true;
}

/** Undo the last edit of the set. True when a step was undone. */
export function undo() {
  return takeStep(() => history.peekUndo(), (ok) => history.undone(ok));
}

/** Redo the last edit undone. True when a step was redone. */
export function redo() {
  return takeStep(() => history.peekRedo(), (ok) => history.redone(ok));
}

/** The join between song i and song i + 1: how song i + 1 comes in. */
export function joinAt(i) {
  const tr = dj.set[i + 1];
  return tr ? joinInto(dj.joins, tr.id) : { ...DEFAULT_JOIN };
}

/** Change the join between song i and song i + 1. */
export function setJoinAt(i, join) {
  const tr = dj.set[i + 1];
  if (tr) record(() => setJoinOf(tr.id, join));
}

/**
 * Where the transition between song i and song i + 1 starts in song i
 * (seconds; null puts it back on its default), kept with the join for the
 * song it was set in.
 */
export function setJoinOut(i, sec) {
  const out = dj.set[i];
  if (!out || !dj.set[i + 1]) return;
  const j = { ...joinAt(i) };
  delete j.outAt;
  delete j.outFor;
  if (sec !== null && Number.isFinite(sec)) Object.assign(j, { outAt: Math.max(0, sec), outFor: out.id });
  setJoinAt(i, j);
}

/** Where song i + 1 starts (seconds; null puts it back on its first downbeat). */
export function setJoinIn(i, sec) {
  if (!dj.set[i + 1]) return;
  const j = { ...joinAt(i) };
  delete j.inFrom;
  if (sec !== null && Number.isFinite(sec)) j.inFrom = Math.max(0, sec);
  setJoinAt(i, j);
}

export function select(index) {
  if (!dj.set[index] || index === dj.selected) return;
  dj.selected = index;
  dj.selectedId = dj.set[index].id;
  change("select");
}

// ── Where the decks are ──

function placeNow() {
  const n = dj.now;
  if (!n) return;
  const i = dj.set.findIndex((tr) => tr.id === n.id);
  dj.now = i < 0 ? null : { ...n, index: i, at: setTimeOf(layout(), i, n.pos) };
}

/**
 * The decks say which song of theirs is heard ({id, deck, pos}: its id, the
 * deck's letter, seconds into the song), or null when none plays. Only a
 * song of the set counts; the views are told ("now") when it moved.
 */
export function setNow(n) {
  let next = null;
  if (n?.id) {
    const i = dj.set.findIndex((tr) => tr.id === n.id);
    if (i >= 0) next = { id: n.id, index: i, deck: n.deck, pos: n.pos, at: setTimeOf(layout(), i, n.pos) };
  }
  // An audition stops where it was meant to (once its run has started: the
  // decks still say where they were before it until then).
  if (dj.audition?.started && next && next.at >= dj.audition.stopAt) {
    stopSet();
    return;
  }
  const was = dj.now;
  if (!was && !next) return;
  if (was && next && was.id === next.id && was.deck === next.deck && Math.abs(was.pos - next.pos) < 0.04) return;
  dj.now = next;
  change("now");
}

// ── The decks, for the other views ──

/** The decks register how a library song is put on deck A or B. */
export function setDeckLoader(fn) {
  deckLoader = fn;
}

/** Put song `id` on deck `letter` ("A" or "B"). */
export function loadOnDeck(letter, id) {
  return deckLoader ? deckLoader(letter === "B" ? "B" : "A", id) : Promise.resolve(false);
}

let setPlayer = null;

/** The decks register how the set is played from a point and stopped. */
export function setSetPlayer(p) {
  setPlayer = p;
}

/** Play the set hands-free from set second `sec` (the Timeline's Play). */
export function playSet(sec) {
  return setPlayer ? setPlayer.play(sec) : Promise.resolve(false);
}

/** Stop the set: both decks and Auto-mix (the Timeline's Stop). */
export function stopSet() {
  endAudition();
  setPlayer?.stop();
}

// ── A transition's audition ──
// The set played from AUDITION_PAD_SEC before a join starts to as long
// after it ends, as a hands-free run plays it (the same plan and schedule,
// playSet), then stopped. Only when no run is on: an audition would take
// the decks from it.

export const AUDITION_PAD_SEC = 8;

/**
 * Audition the join between song i and song i + 1, or stop its audition
 * when it is the one playing. Refused (false, with a note) while a
 * hands-free run that is not an audition is on.
 */
export async function auditionJoin(i) {
  if (dj.audition?.i === i) {
    stopSet();
    return false;
  }
  if (dj.run && !dj.audition) {
    note("dj.audition.busy");
    return false;
  }
  const pj = layout().joins[i];
  if (!pj) return false;
  endAudition();
  const from = Math.max(0, pj.start - AUDITION_PAD_SEC);
  dj.audition = { i, stopAt: pj.end + AUDITION_PAD_SEC, started: false };
  change("audition");
  const ok = await playSet(from);
  if (!ok && dj.audition?.i === i) endAudition();
  return ok;
}

function endAudition() {
  if (!dj.audition) return;
  dj.audition = null;
  change("audition");
}

/** The decks say whether a hands-free run is on. */
export function setRun(on) {
  // An audition's run is under way once the decks run after it was asked
  // for (playFrom stops them first, or has moved them by the next tick).
  if (on && dj.audition) dj.audition.started = true;
  if (dj.run === Boolean(on)) return;
  dj.run = Boolean(on);
  // A run that ended (the set's end, a hand on the decks) ends its
  // audition; the decks stopping for an audition to start do not.
  if (!dj.run && dj.audition?.started) endAudition();
  change("run");
}

/** The decks say which song of the set the run holds in place (null: none). */
export function setRunLock(id) {
  const next = id || null;
  if (dj.lockId === next) return;
  dj.lockId = next;
  change("run");
}

/**
 * The last place in the set that cannot move now (djPlan.runLocked): -1
 * when no run is on.
 */
export function lockedIndex() {
  return runLocked(setIds(), dj.run, dj.lockId);
}

export function setPro(on) {
  if (dj.pro === Boolean(on)) return;
  dj.pro = Boolean(on);
  change("level");
}

export function setView(view) {
  if (!VIEWS.includes(view) || view === dj.view) return;
  dj.view = view;
  change("view");
}
