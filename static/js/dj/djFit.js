// DJ Mode: which songs fit what the decks play, and what Auto-mix plays next.
//
// The rules the library's "Fits" tag, its "Fits the decks" sort and the
// Auto-mix queue share (djLibrary.js, djAuto.js). They were djCrate.js's
// "Goes with", "Fits now" and Auto-mix queue, and are the same rules: a song
// fits a deck when its key and tempo both do (djModel.transitionHint: the
// Camelot wheel, and at most 8% of tempo, half and double time included).
//
// No DOM, no fetch: tests/js/dj-fit.test.mjs runs it in node.

import { transitionHint } from "./djModel.js";

/**
 * What a library song goes with, given what the decks are playing: "both",
 * "afterA", "afterB" (key and tempo fit that deck), else why not: "faster",
 * "slower" (more than the speed fader reaches), "clash" (the keys), or
 * "unknown" (a key or tempo is missing). Each deck is {bpm, key} as it plays,
 * or null when empty. The reason given is the one against the deck closest
 * in tempo. The level colours it: "good" for both decks or a close fit,
 * "ok" for a fit that needs a bigger tempo or key step, "bad" for a reason
 * against, "unknown".
 * @returns {{kind: string, level: "good"|"ok"|"bad"|"unknown"}}
 */
export function goesWith(track, deckA, deckB) {
  const judge = (deck) => {
    if (!deck) return null;
    const hint = transitionHint(deck, track);
    let reason = "fits";
    if (hint.tempo === "bad") reason = hint.jump.pct > 0 ? "faster" : "slower";
    else if (hint.harmonic === "bad") reason = "clash";
    else if (hint.tempo === "unknown" || hint.harmonic === "unknown") reason = "unknown";
    return { reason, level: hint.overall, far: hint.jump ? Math.abs(hint.jump.pct) : Infinity };
  };
  const a = judge(deckA);
  const b = judge(deckB);
  if (!a && !b) return { kind: "unknown", level: "unknown" };
  const fitsA = a?.reason === "fits";
  const fitsB = b?.reason === "fits";
  if (fitsA && fitsB) return { kind: "both", level: "good" };
  if (fitsA) return { kind: "afterA", level: a.level };
  if (fitsB) return { kind: "afterB", level: b.level };
  const near = !a ? b : !b ? a : a.far <= b.far ? a : b;
  return { kind: near.reason, level: near.reason === "unknown" ? "unknown" : "bad" };
}

/** Sort order for "Fits the decks": songs that fit first, clashes last. */
export const GOES_RANK = Object.freeze({ both: 0, afterA: 1, afterB: 1, slower: 2, faster: 2, clash: 3, unknown: 4 });

/** A song already on a deck: not a candidate, so after every song that is. */
export const ON_DECK_RANK = 90;

const FITS = new Set(["both", "afterA", "afterB"]);

/**
 * A song against the decks, for the library's tag and sort: whether it fits
 * (and so is tagged "Fits") and its rank in "Fits the decks". `onDeck` is
 * true for a song loaded on either deck: it is never tagged, and sorts last.
 * Null when no deck has a song: there is nothing to fit, so no tag at all.
 * @returns {{kind: string, fits: boolean, rank: number}|null}
 */
export function fitOf(track, deckA, deckB, onDeck = false) {
  if (!deckA && !deckB) return null;
  if (onDeck) return { kind: "on", fits: false, rank: ON_DECK_RANK };
  const { kind } = goesWith(track, deckA, deckB);
  return { kind, fits: FITS.has(kind), rank: GOES_RANK[kind] };
}

/**
 * The deck playing out, for Auto-mix: a playing one, else the one with less
 * left at its speed. Each deck is {track: {duration}, pos, rate, playing} or
 * null. Null when neither has a song.
 */
export function outgoingDeck(decks) {
  const now = decks.filter(Boolean);
  const left = (d) => ((d.track?.duration || 0) - (d.pos || 0)) / (d.rate || 1);
  now.sort((x, y) => Number(y.playing) - Number(x.playing) || left(x) - left(y));
  return now[0] || null;
}

/**
 * What Auto-mix blends in next, best first: the songs of `list` (the folder
 * open in the library, in its own order) less those in `skip` (on a deck,
 * played this visit, being blended in), by how they fit `ref` (the outgoing
 * deck's {bpm, key}, or null), the list's order breaking ties.
 */
export function autoMixQueue(list, { skip = new Set(), ref = null } = {}) {
  return list
    .filter((tr) => tr && !skip.has(tr.id))
    .map((tr, i) => ({ tr, i, g: goesWith(tr, ref, null) }))
    .sort((x, y) => GOES_RANK[x.g.kind] - GOES_RANK[y.g.kind] || x.i - y.i)
    .map((x) => x.tr);
}
