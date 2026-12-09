// DJ Mode: the library sidebar as the decks' crate.
//
// While DJ Mode is open, in every view, the side library (catalog.js) is
// where songs come from, with everything it already has: its search, its
// folders, its favourites, the songs' states and import. This module hands
// it the hooks that make it DJ Mode's (catalog.js setLibraryDeckMode) and
// takes them back when DJ Mode closes, so nothing of it is left in
// Practice, Advanced or Karaoke:
//
// - A and B on each finished song load it on that deck; Enter on a row loads
//   it on the deck used last (deck A until one is). The same song may go on
//   both decks, and its row says where it is: "On A", "On B", "On A and B".
// - Queue on each finished song adds it to the set: the Queue under the
//   decks, which the Playlist and the Timeline show too (djSet.js).
// - The "Fits" tag and the "Fits the decks" sort, by djFit.js.
// - Recently played and the lists made in DJ Mode, from the server
//   (GET /api/dj/crates, app/api/dj.py), as folders of their own.
// - The Queue (djQueue.js) reads its songs through track() here.
//
// The library keeps its own copy of a song (its row); a deck needs the
// server's (the stems' files, the beat grid's tempo and key), which DJ Mode
// reads each time it opens (djData.loadLibrary). A song added since, an
// import that finished while DJ Mode was open, is read the first time it is
// asked for (djStore.songOf).

import { t } from "../i18n.js";
import { setLibraryDeckMode, refreshLibraryDecks, getTrackSummary } from "../catalog.js";
import { dj, addSong, songOf, onChange } from "./djStore.js";
import { loadSong } from "./djData.js";
import { fitOf, deckOf } from "./djFit.js";
import { fetchCrates } from "./djApi.js";

/**
 * `decks()` gives {A, B}: each the {track, bpm, key} a deck plays, or null.
 * `load(letter, id)` puts the library song `id` on a deck; `queue(id)`
 * adds it to the Queue. `onSong()` is told when a song became readable, or
 * when the library changed while it is the crate (a song put in the Trash,
 * restored, deleted or finished), so what shows its songs looks again.
 */
export function createLibraryLink({ decks, load, queue, onSong }) {
  let on = false;
  let last = "A";
  let lists = [];
  let recent = [];
  let shownSig = "";

  /**
   * The deck's own copy of a library song, or null until it has one; null
   * too for a song the library does not offer now (in the Trash, deleted,
   * not finished). The store reads one it has not yet (djStore.songOf).
   */
  const trackOf = (id) => songOf(id);

  // A song became readable, or the library changed: the tags and the sort again.
  onChange((what) => {
    if (what !== "library") return;
    if (on) refreshLibraryDecks({ rebuild: true });
    onSong?.();
  });

  /**
   * The song for a deck: the copy DJ Mode has, else read now; null when it
   * cannot play. Null too for a song the library does not offer (in the
   * Trash, not finished), asked again once the read is back: one put in the
   * Trash while it was read went on the deck, after the decks had taken
   * that song off (djDecks.js, TRACK_TRASHED_EVENT).
   */
  async function resolve(id) {
    if (!getTrackSummary(id)) return null;
    const known = trackOf(id);
    if (known) return known;
    const song = await loadSong(id);
    if (song) addSong(song);
    return getTrackSummary(id) ? song : null;
  }

  function fit(id) {
    const tr = trackOf(id);
    if (!tr) return null;
    const now = decks();
    const onDeck = now.A?.track?.id === id || now.B?.track?.id === id;
    return fitOf(tr, now.A, now.B, onDeck);
  }

  const hooks = {
    load: (letter, id) => load(letter === "B" ? "B" : "A", id),
    queue: (id) => queue?.(id),
    deckOf(id) {
      const now = decks();
      return deckOf(id, now.A, now.B);
    },
    lastDeck: () => last,
    fit,
    collections: () => [
      { id: "recent", kind: "recent", name: t("dj.lib.crate.recent"), ids: recent },
      ...lists.map((l) => ({ id: l.id, kind: "list", name: l.name, ids: l.songs })),
    ],
    changed: () => onSong?.(),
  };

  async function refreshLists() {
    const crates = await fetchCrates();
    if (!crates) return;
    lists = crates.filter((c) => c.kind === "list");
    recent = crates.find((c) => c.kind === "recent")?.songs || [];
    if (on) refreshLibraryDecks({ rebuild: true });
  }

  return {
    resolve,
    /** The deck copy of a library song now, or null (asked for in the background). */
    track: trackOf,
    /** DJ Mode opened: the library is its crate. */
    open() {
      if (on) return;
      on = true;
      shownSig = "";
      setLibraryDeckMode(hooks);
      refreshLists();
    },
    /** DJ Mode closed: the library is the library again. */
    close() {
      if (!on) return;
      on = false;
      setLibraryDeckMode(null);
    },
    /** A deck was used: Enter on a library row loads on it from now on. */
    useDeck(letter) {
      if (letter === "A" || letter === "B") last = letter;
    },
    lastDeck: () => last,
    /**
     * What the decks play changed: the Fits tags again, only when some song's
     * fit did (a speed fader drag moves the tempo every frame, and most of
     * those moves change nothing in the library).
     */
    refresh() {
      if (!on) return;
      const now = decks();
      const sig = `${now.A?.track?.id}|${now.B?.track?.id}|` + dj.library.map((tr) => `${tr.id}:${fit(tr.id)?.rank ?? "-"}`).join(",");
      if (sig === shownSig) return;
      shownSig = sig;
      refreshLibraryDecks();
    },
    /** Recently played changed on the server (a song started on a deck). */
    refreshLists,
  };
}
