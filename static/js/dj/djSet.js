// DJ Mode: the set, kept on the server.
//
// There is one set: the Queue (GET and PUT /api/dj/queue, app/api/dj.py),
// its songs in play order and how each comes in (a join: bars and a style,
// djModel.js). The Queue under the decks (djQueue.js), the Playlist and the
// Timeline all show it and all change it through here, so the three always
// agree, and Auto-mix plays it.
//
// What is shown is the server's set, as last read or saved (`saved`, with
// its revision), with the edits made here and not saved yet laid on top
// (`pending`: each a function from a set to a set, djModel's set edits). A
// save sends the set built on that revision; when another tab saved first
// the server refuses it with the set as it is now, and the same edits are
// laid on that and sent again. Saved whole with no revision, the last tab
// to save undid the other's change.

import { fetchQueue, saveQueue } from "./djApi.js";
import { setPlace, setAppend, setRemove, setJoin, placeAt, sameJoin } from "./djModel.js";
import { applyStep } from "./djHistory.js";

const EMPTY = Object.freeze({ songs: [], joins: {} });

let saved = { songs: [], joins: {}, rev: null };
// Nothing is saved before the server's set has been read once: an edit laid
// on the empty set this page starts with would replace the whole Queue.
let read = false;
let pending = [];
let saving = false;
let current = EMPTY;
const listeners = new Set();

const build = () => pending.reduce((s, op) => op(s), { songs: saved.songs, joins: saved.joins });

function same(a, b) {
  if (a.songs.length !== b.songs.length || a.songs.some((x, i) => x !== b.songs[i])) return false;
  const ka = Object.keys(a.joins);
  if (ka.length !== Object.keys(b.joins).length) return false;
  return ka.every((k) => b.joins[k] && sameJoin(a.joins[k], b.joins[k]));
}

// Told only when the set changed: a save answered with the set the page
// already shows changes nothing on screen (the row in focus stays).
function rebuild() {
  const next = build();
  if (same(next, current)) return;
  current = next;
  for (const cb of listeners) {
    try { cb(current); } catch (err) { console.warn("[dj] a set listener failed:", err); }
  }
}

function edit(op) {
  pending.push(op);
  rebuild();
  flush();
}

// Only the joins of songs in the set: the server refuses any other.
const joinsFor = (s) => Object.fromEntries(Object.entries(s.joins).filter(([id]) => s.songs.includes(id)));

async function flush() {
  if (saving || !read) return;
  saving = true;
  try {
    // A few rounds at most: each refusal means another tab saved meanwhile.
    for (let round = 0; pending.length && round < 5; round++) {
      const sent = pending.length;
      const s = build();
      const r = await saveQueue(s.songs, joinsFor(s), saved.rev);
      if (r.ok) {
        // The server leaves out a song that cannot play any more (deleted or
        // put in the Trash, here or elsewhere): its set is the one kept.
        saved = { songs: r.songs, joins: r.joins, rev: r.rev };
        pending = pending.slice(sent);
      } else if (r.conflict) {
        saved = { songs: r.songs, joins: r.joins, rev: r.rev };
      } else break; // not saved: kept here, sent again with the next edit
      rebuild();
    }
  } finally {
    saving = false;
  }
}

/** The set now: {songs: [ids in play order], joins: {id: {bars, style, outAt?, outFor?, inFrom?}}}. */
export function getSet() {
  return current;
}

/** Called with the set whenever it changes. */
export function onSetChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** The set as the server has it now, with the edits not saved yet on top. */
export async function refreshSet() {
  const stored = await fetchQueue();
  // A read answered after a save that went past it is older than `saved`.
  if (!stored || (saved.rev !== null && stored.rev < saved.rev)) return;
  saved = { songs: stored.songs, joins: stored.joins, rev: stored.rev };
  read = true;
  rebuild();
  // Edits made before the first read was back are sent now, on its revision.
  if (pending.length) flush();
}

/**
 * Put `id` in the set at `index` among `shown` (the set's songs that can
 * play now, in order; the end when `index` is omitted); a song already in
 * it moves there.
 */
export function addToSet(id, index, shown) {
  if (!id) return;
  const p = placeAt(shown, id, index);
  if (p.last) edit((s) => setAppend(s, id));
  else edit((s) => setPlace(s, id, p.after));
}

/** Take `id` out of the set (with how it came in). */
export function removeFromSet(id) {
  if (!current.songs.includes(id)) return;
  edit((s) => setRemove(s, id));
}

/** How `id` comes in: {bars, style}, and its preparation (outAt with outFor, inFrom). */
export function setJoinOf(id, join) {
  edit((s) => setJoin(s, id, join));
}

/**
 * Undo or redo a step of the set's history (djHistory.applyStep): what the
 * step changed, from the set `from` back to `to`, laid on the set as it
 * is now (and on the server's, when another tab saved first), saved as any
 * edit is.
 */
export function stepSet(from, to) {
  edit((s) => applyStep(s, from, to));
}

/** What the set would be with that step laid on it now (nothing saved). */
export function previewStep(from, to) {
  return applyStep(current, from, to);
}
