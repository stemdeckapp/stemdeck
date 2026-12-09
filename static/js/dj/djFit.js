// DJ Mode: which songs fit what the decks play, and which deck plays out.
//
// The rules the library's "Fits" tag, its "Fits the decks" sort and the
// Queue's "Goes with" column share (djLibrary.js, djQueue.js). They were
// djCrate.js's "Goes with" and "Fits now", and are the same rules: a song
// fits a deck when its key and tempo both do (djModel.transitionHint: the
// Camelot wheel, and at most 8% of tempo, half and double time included).
// Auto-mix plays the Queue in its own order, so no sort of its own is here.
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
 * Where a song is loaded, for its row's tag: "A", "B", "AB" (the same song
 * on both decks) or null. Each deck is {track: {id}} or null.
 */
export function deckOf(id, deckA, deckB) {
  const a = !!id && deckA?.track?.id === id;
  const b = !!id && deckB?.track?.id === id;
  return a && b ? "AB" : a ? "A" : b ? "B" : null;
}
