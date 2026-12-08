// DJ Mode: the one state every view reads, and the one way to change it.
//
// The views never keep their own copy of the set: they read `dj` and call
// the edits here, and `change()` tells every listener what changed ("set",
// "select", "now", "view", "zoom", "level", "cue", "library", "peaks",
// "grid": a song's beat grid was read and the plan moved with it; "run":
// a hands-free run started or ended; dj.js also calls a view's update with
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
import { planSet, setTimeOf } from "./djPlan.js";
import { loadLibrary, loadSong, loadGrid, gridOf } from "./djData.js";
import { getSet, onSetChange, refreshSet, addToSet, removeFromSet, setJoinOf } from "./djSet.js";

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
};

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

/** Put library song `id` in the set at `at` among the songs shown (the end when omitted); one already there moves. */
export function addTrack(id, at) {
  addToSet(id, at, setIds());
}

/** Move the song at `from` to `to` (places among the songs shown). */
export function moveTrack(from, to) {
  const tr = dj.set[from];
  if (!tr || from === to || !dj.set[to]) return;
  addToSet(tr.id, to, setIds());
}

/** Take the song at `index` out of the set. */
export function removeTrack(index) {
  const tr = dj.set[index];
  if (!tr) return false;
  removeFromSet(tr.id);
  return true;
}

/** The join between song i and song i + 1: how song i + 1 comes in. */
export function joinAt(i) {
  const tr = dj.set[i + 1];
  return tr ? joinInto(dj.joins, tr.id) : { ...DEFAULT_JOIN };
}

/** Change the join between song i and song i + 1. */
export function setJoinAt(i, join) {
  const tr = dj.set[i + 1];
  if (tr) setJoinOf(tr.id, join);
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
  setPlayer?.stop();
}

/** The decks say whether a hands-free run is on. */
export function setRun(on) {
  if (dj.run === Boolean(on)) return;
  dj.run = Boolean(on);
  change("run");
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
