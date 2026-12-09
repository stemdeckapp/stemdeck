// DJ Mode: undo and redo for the set, as pure functions.
//
// Each edit of the set (a song added, moved or taken out; a join's length,
// Free length, style, fades, curve, outAt or inFrom) is one step: the set
// as it was before it and as it was after it ({songs, joins}, as djSet.js
// keeps it). A drag is one edit, so one step. Undo takes the set from the
// step's "after" back to its "before"; redo the other way.
//
// A step is laid on the set as it is now (applyStep), not put back whole:
// another tab, or a song put in the Trash, may have changed the set since,
// and undoing a step here keeps that change. Only what the step itself
// changed is changed back: the songs' order when the step moved, added or
// took out a song, and the joins the step changed.
//
// The history lives in memory for the page (djStore.js keeps one), the
// last HISTORY_MAX steps. A new edit clears what could be redone.
//
// No DOM; tests/js/dj-history.test.mjs runs it in node.

import { sameJoin, cleanJoin } from "./djModel.js";

export const HISTORY_MAX = 100;

const songsOf = (s) => (Array.isArray(s?.songs) ? s.songs : []);
const joinsOf = (s) => (s?.joins && typeof s.joins === "object" ? s.joins : {});

/** A copy of a set that later edits cannot change. */
export function snapshot(s) {
  return { songs: [...songsOf(s)], joins: Object.fromEntries(Object.entries(joinsOf(s)).map(([k, j]) => [k, cleanJoin(j)])) };
}

/** Whether two sets are the same: the same songs in the same order, and the same joins. */
export function sameSet(a, b) {
  const sa = songsOf(a);
  const sb = songsOf(b);
  if (sa.length !== sb.length || sa.some((x, i) => x !== sb[i])) return false;
  const ja = joinsOf(a);
  const jb = joinsOf(b);
  const keys = new Set([...Object.keys(ja), ...Object.keys(jb)]);
  for (const k of keys) {
    if (!ja[k] !== !jb[k]) return false;
    if (ja[k] && !sameJoin(ja[k], jb[k])) return false;
  }
  return true;
}

/**
 * The set `now` with a step undone or redone: `from` is the state the step
 * leaves (its "after" for undo), `to` the one it goes back to (its
 * "before"). When nothing changed since the step, the answer is `to`
 * itself. Otherwise:
 *   - songs: when the step changed them, `to`'s order, without the songs
 *     taken out since the step (in `from`, not in `now`), and with the
 *     songs added since (in `now`, not in `from`) each after the song
 *     before it in `now`; when it did not (a join changed), `now`'s.
 *   - joins: `now`'s, with each join the step changed set back as `to`
 *     has it (taken away where `to` has none); only joins of songs in the
 *     answer are kept.
 */
export function applyStep(now, from, to) {
  const nowSongs = songsOf(now);
  const moved = !sameSet({ songs: songsOf(from) }, { songs: songsOf(to) });
  if (!moved) return { songs: [...nowSongs], joins: joinsBack(now, from, to, new Set(nowSongs)) };
  const fromSongs = new Set(songsOf(from));
  const nowSet = new Set(nowSongs);
  const songs = songsOf(to).filter((id) => !(fromSongs.has(id) && !nowSet.has(id)));
  nowSongs.forEach((id, i) => {
    if (fromSongs.has(id) || songs.includes(id)) return;
    // Added since the step: after the song before it in `now` that is in the answer.
    let at = 0;
    for (let k = i - 1; k >= 0; k--) {
      const p = songs.indexOf(nowSongs[k]);
      if (p >= 0) { at = p + 1; break; }
    }
    songs.splice(at, 0, id);
  });
  return { songs, joins: joinsBack(now, from, to, new Set(songs)) };
}

// `now`'s joins with each one the step (`from` to `to`) changed set back as
// `to` has it; only those of the songs `kept`.
function joinsBack(now, from, to, kept) {
  const joins = { ...joinsOf(now) };
  const jf = joinsOf(from);
  const jt = joinsOf(to);
  for (const id of new Set([...Object.keys(jf), ...Object.keys(jt)])) {
    const same = !jf[id] === !jt[id] && (!jf[id] || sameJoin(jf[id], jt[id]));
    if (same) continue;
    if (jt[id]) joins[id] = cleanJoin(jt[id]);
    else delete joins[id];
  }
  return Object.fromEntries(Object.entries(joins).filter(([id]) => kept.has(id)));
}

/**
 * Whether a set edit keeps a hands-free run's lock: `shownNow` the songs
 * shown now (that can play, in order), `shownNext` those the edit leaves,
 * `locked` the last place the run holds (djPlan.runLocked; -1 with no
 * run). The songs up to it must stay the same songs in the same places.
 */
export function keepsLock(shownNow, shownNext, locked) {
  if (locked < 0) return true;
  for (let i = 0; i <= locked; i++) if (shownNow[i] === undefined || shownNow[i] !== shownNext[i]) return false;
  return true;
}

/**
 * A history of steps: push one after each edit, take one to undo or redo.
 * The caller lays the step on the set (applyStep) and says whether it was
 * done: a step that is refused is dropped (it would be refused again).
 */
export function createHistory(max = HISTORY_MAX) {
  let undo = [];
  let redo = [];
  return {
    /** An edit took the set from `before` to `after`: a step (none when nothing changed). */
    push(before, after) {
      if (sameSet(before, after)) return false;
      undo.push({ before: snapshot(before), after: snapshot(after) });
      if (undo.length > max) undo = undo.slice(undo.length - max);
      redo = [];
      return true;
    },
    canUndo: () => undo.length > 0,
    canRedo: () => redo.length > 0,
    /** The step to undo: {from, to}, or null. `done` (true) moves it to redo; false drops it. */
    peekUndo() {
      const s = undo[undo.length - 1];
      return s ? { from: s.after, to: s.before } : null;
    },
    peekRedo() {
      const s = redo[redo.length - 1];
      return s ? { from: s.before, to: s.after } : null;
    },
    undone(done) {
      const s = undo.pop();
      if (s && done) redo.push(s);
    },
    redone(done) {
      const s = redo.pop();
      if (s && done) undo.push(s);
    },
    size: () => ({ undo: undo.length, redo: redo.length }),
  };
}
