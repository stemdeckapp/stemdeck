// DJ Mode: one decoded copy of a song's audio, shared by the decks that play it.
//
// The same song may be on both decks. Each deck keeps its own place, speed,
// key lock, EQ, parts and cue points (djDeckEngine.js), but the audio they
// read is the same, so it is decoded once: a WAV chunk (five seconds of
// every stem, chunkedAudioEngine.js) or a whole decoded MP3 is an entry here,
// keyed by the song's stems and the chunk, and held by every deck that reads
// it. An entry is freed when the last deck lets go of it.
//
// A fetch under way is shared too: a second deck asking for a chunk the first
// is still reading waits on the same request. It is cancelled only when no
// deck wants it any more, so one deck loading another song never cancels what
// the other deck still reads.
//
// No DOM: tests/js/dj-audio-share.test.mjs runs it in node.

/**
 * @param {{sizeOf?: (result: any) => number}} opts  bytes an entry's result holds
 */
export function createAudioShare({ sizeOf = () => 0 } = {}) {
  // key -> { holders: Set, promise, result, abort }
  const entries = new Map();

  /**
   * Hold the entry for `key` on behalf of `holder`, making it with
   * `make(signal)` if no deck has it. `make` resolves the result (a Map of
   * stem name to AudioBuffer); an empty or missing result is forgotten, so
   * the next ask makes it again. Returns the entry's promise of the result.
   */
  function acquire(key, holder, make) {
    let e = entries.get(key);
    if (!e) {
      const abort = new AbortController();
      e = { holders: new Set(), promise: null, result: null, abort };
      const entry = e;
      entries.set(key, entry);
      entry.promise = Promise.resolve()
        .then(() => make(abort.signal))
        .then((result) => {
          if (entries.get(key) !== entry) return result;
          if (!result || result.size === 0) entries.delete(key);
          else entry.result = result;
          return result;
        }, (err) => {
          if (entries.get(key) === entry) entries.delete(key);
          if (!abort.signal.aborted) console.warn(`[dj] audio ${key} could not be read:`, err);
          return null;
        });
    }
    e.holders.add(holder);
    return e.promise;
  }

  /** The decoded result for `key` once it has arrived, else null. */
  function peek(key) {
    return entries.get(key)?.result || null;
  }

  /** `holder` lets go of `key`; the last one frees it, or cancels its fetch. */
  function release(key, holder) {
    const e = entries.get(key);
    if (!e || !e.holders.delete(holder)) return;
    if (e.holders.size) return;
    entries.delete(key);
    if (!e.result) e.abort.abort();
  }

  /** Whether `holder` holds `key`. */
  const holds = (key, holder) => !!entries.get(key)?.holders.has(holder);

  return {
    acquire,
    peek,
    release,
    holds,
    /** How many decks hold `key` (0 when it is not kept). */
    holders: (key) => entries.get(key)?.holders.size || 0,
    /** What is kept now: entries, decoded entries, and the bytes they hold. */
    stats() {
      let bytes = 0;
      let decoded = 0;
      for (const e of entries.values()) {
        if (!e.result) continue;
        decoded++;
        bytes += sizeOf(e.result);
      }
      return { entries: entries.size, decoded, bytes };
    },
  };
}

/** Bytes a Map of AudioBuffers holds: frames x channels x 4 (32-bit floats). */
export function buffersBytes(map) {
  let n = 0;
  for (const b of map?.values?.() || []) n += (b?.length || 0) * (b?.numberOfChannels || 0) * 4;
  return n;
}

/** The share both decks of DJ Mode use. */
export const deckAudio = createAudioShare({ sizeOf: buffersBytes });
