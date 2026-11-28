// DJ Mode: the one state every view reads, and the one way to change it.
//
// The views never keep their own copy of the set: they read `dj` and call
// `change()`, which tells every listener what changed ("set", "envelope",
// "tempo", "select", "view", "zoom", "level", "cue", "library", "peaks";
// dj.js also calls a view's update with "all" when it is shown after it
// went stale, and "language"). The set of the
// Playlist and Timeline previews is not saved.

import { layoutSet, envValue, moveItem } from "./djModel.js";
import { defaultSet, defaultTransition, defaultVolume, defaultStemEnvelopes, defaultTempo } from "./djData.js";

// The tabs, in order. Export is not a tab: it opens from the header's
// Record mix control (dj.js).
export const VIEWS = Object.freeze(["decks", "playlist", "timeline"]);

// The header's headphone and master volumes as DJ Mode opens, 0 to 1
// (djMixer.faderGain): where they start, and where a reset puts them.
export const LEVEL_DEFAULTS = Object.freeze({ phones: 0.6, master: 0.78 });

export const dj = {
  ready: false,
  library: [],
  set: [],
  transitions: [],
  // Per track id: the volume envelope and the per-stem envelopes, x from 0
  // to 1 across the track's time in the mix.
  volume: new Map(),
  stemEnv: new Map(),
  // The tempo curve: x from 0 to 1 across the mix, v in BPM.
  tempo: [],
  selected: 0,
  join: 0,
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
  // The timeline's zoom, in pixels per second of the mix.
  pps: 1.2,
};

export const TEMPO_MIN = 80;
export const TEMPO_MAX = 180;

const listeners = new Set();
let layoutCache = null;

export function onChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Tell every view what changed. */
export function change(what) {
  if (what === "set" || what === "tempo") layoutCache = null;
  for (const cb of listeners) {
    try { cb(what); } catch (err) { console.warn("[dj] a view failed to update:", err); }
  }
}

/** Where each track sits in the mix, computed once per change. */
export function layout() {
  if (!layoutCache) layoutCache = layoutSet(dj.set, dj.transitions, (f) => envValue(dj.tempo, f));
  return layoutCache;
}

/** Fill the state from the library (once). */
export function seed(library) {
  dj.library = library;
  dj.set = defaultSet(library);
  dj.transitions = dj.set.slice(1).map((_, i) => defaultTransition(i));
  for (const tr of library) ensureEnvelopes(tr);
  dj.tempo = defaultTempo(dj.set);
  dj.selected = 0;
  dj.join = 0;
  dj.ready = true;
  layoutCache = null;
}

/** A song new to the library (an import finished while DJ Mode was open). */
export function addSong(tr) {
  if (!tr || dj.library.some((x) => x.id === tr.id)) return;
  dj.library.unshift(tr);
  ensureEnvelopes(tr);
  change("library");
}

function ensureEnvelopes(tr) {
  if (!dj.volume.has(tr.id)) dj.volume.set(tr.id, defaultVolume());
  if (!dj.stemEnv.has(tr.id)) dj.stemEnv.set(tr.id, defaultStemEnvelopes());
}

/** Songs of the library not in the set. */
export function notInSet() {
  const ids = new Set(dj.set.map((tr) => tr.id));
  return dj.library.filter((tr) => !ids.has(tr.id));
}

/** Move a track in the set. Transitions stay with their place in the order. */
export function moveTrack(from, to) {
  if (from === to) return;
  const sel = dj.set[dj.selected];
  dj.set = moveItem(dj.set, from, to);
  dj.selected = Math.max(0, dj.set.indexOf(sel));
  change("set");
}

/** Put a library song into the set at `at` (the end when omitted). */
export function addTrack(track, at = dj.set.length) {
  ensureEnvelopes(track);
  const index = Math.max(0, Math.min(dj.set.length, at));
  dj.set = [...dj.set.slice(0, index), track, ...dj.set.slice(index)];
  if (dj.set.length > 1) {
    const j = Math.min(index, dj.transitions.length);
    dj.transitions = [...dj.transitions.slice(0, j), defaultTransition(j), ...dj.transitions.slice(j)];
  }
  dj.selected = index;
  change("set");
}

export function removeTrack(index) {
  if (dj.set.length <= 2 || !dj.set[index]) return false;
  dj.set = dj.set.filter((_, i) => i !== index);
  dj.transitions = dj.transitions.filter((_, i) => i !== Math.min(index, dj.transitions.length - 1));
  dj.selected = Math.min(dj.selected, dj.set.length - 1);
  dj.join = Math.min(dj.join, dj.transitions.length - 1);
  change("set");
  return true;
}

export function select(index) {
  if (!dj.set[index] || index === dj.selected) return;
  dj.selected = index;
  change("select");
}

/** Choose the join between track i and track i + 1. */
export function selectJoin(i) {
  if (!dj.transitions[i]) return;
  dj.join = i;
  change("select");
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
