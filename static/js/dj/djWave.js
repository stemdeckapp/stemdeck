// DJ Mode: the deck strips' waveforms, one per part, as pure functions.
//
// No DOM and no imports, so tests/js/dj-wave.test.mjs runs it in node. The
// Decks view (djDecks.js) draws from these: one row per part the song has
// (vocals, drums, bass, other, top to bottom), each a mirrored waveform in
// the Studio's colour for that part, a part switched off drawn dim.
//
// The waveforms are the song's peaks (GET /api/jobs/{id}/peaks, read once
// per song by djData.loadPeaks), so nothing is decoded to draw them.

/** How a part switched off is drawn: this opacity, never hidden, so the rows stay put. */
export const DIM_ALPHA = 0.22;

/**
 * The rows of a strip `height` pixels tall, `pad` pixels free above and
 * below: one per part in `parts` that the song has (`has`), in that order,
 * each {part, top, height, mid, dim}. A part the song does not have has no
 * row; a part switched off (`on[part]` false) keeps its row, dimmed.
 */
export function waveRows(parts, has, on, height, pad = 4) {
  const shown = parts.filter((p) => has.has(p));
  if (!shown.length || !(height > 0)) return [];
  const rowH = Math.max(1, (height - pad * 2) / shown.length);
  return shown.map((part, i) => {
    const top = pad + i * rowH;
    return { part, top, height: rowH, mid: top + rowH / 2, dim: on[part] === false };
  });
}

/**
 * A part's level at song second `sec` from its peaks (`arr`, values 0 to 1
 * spread evenly over `duration`), read between the two nearest points.
 */
export function peakAt(arr, sec, duration) {
  const n = arr?.length || 0;
  if (!n || !(duration > 0) || sec < 0 || sec > duration) return 0;
  const fi = Math.min(n - 1.001, (sec / duration) * n);
  const i = Math.max(0, Math.floor(fi));
  const f = fi - i;
  return (arr[i] || 0) * (1 - f) + (arr[i + 1] || 0) * f;
}

/** Which parts a song has, from its stems' names (the same rule as djDeckEngine.deckStems). */
export function partsOf(stemNames) {
  const names = new Set(stemNames || []);
  const out = new Set();
  for (const n of names) {
    if (n === "original") continue;
    if (n === "vocals" || n === "drums" || n === "bass") out.add(n);
    else if (n === "lead_vocals" || n === "backing_vocals") { if (!names.has("vocals")) out.add("vocals"); }
    else out.add("other");
  }
  if (!out.size && names.has("original")) out.add("other");
  return out;
}

// ── Scrolling ──

/**
 * The context time being heard at `perfNow` (a performance.now() or an
 * animation frame's timestamp): the output timestamp's pair carried forward
 * by the time since it was taken. AudioContext.currentTime moves only once
 * per audio callback, so a strip drawn from it repeats a position on some
 * frames and jumps on others; measured on a 240 Hz display, 593 of 1,715
 * frames showed a deck not moving. The output timestamp is also what the
 * speakers play now, not what is being rendered ahead of them, so the
 * playhead is on the audio.
 *
 * `ts` is AudioContext.getOutputTimestamp() (null where it is missing);
 * `fallback` is AudioContext.currentTime, used until the pair is valid.
 */
export function outputContextTime(ts, perfNow, fallback) {
  if (!ts || !(ts.contextTime > 0) || !(ts.performanceTime > 0)) return fallback;
  return ts.contextTime + Math.max(0, perfNow - ts.performanceTime) / 1000;
}

/** A strip's waveform is drawn in tiles this many CSS pixels wide. */
export const TILE_PX = 512;

/**
 * The tiles that cover song seconds `from` to `from + span` at `pxPerSec`:
 * each {index, x}, x where the tile's left edge lands on the strip. A tile
 * is anchored to song time (tile i starts at i * TILE_PX / pxPerSec), so it
 * slides with the song and nothing in it is drawn again while it scrolls.
 */
export function tilesFor({ from, span, pxPerSec, tileW = TILE_PX }) {
  if (!(pxPerSec > 0) || !(span > 0)) return [];
  const tileSec = tileW / pxPerSec;
  const first = Math.floor(from / tileSec);
  const last = Math.floor((from + span) / tileSec);
  const out = [];
  for (let i = first; i <= last; i++) out.push({ index: i, x: (i * tileSec - from) * pxPerSec });
  return out;
}

/**
 * How much a part's waveform is scaled to fill its row: to its own loudest
 * point, at most MAX_LANE_GAIN times, so a quiet bass reads as a waveform
 * while a part that is nearly silent stays nearly flat. The peaks arrive
 * scaled to the song's loudest part (djData.normalise).
 */
export const MAX_LANE_GAIN = 5;
export function laneGain(arr) {
  let m = 0;
  for (let i = 0; i < (arr?.length || 0); i++) if (arr[i] > m) m = arr[i];
  return m > 0 ? Math.min(MAX_LANE_GAIN, 1 / m) : 1;
}

/**
 * outputContextTime, held steady. Each audio callback re-takes the output
 * timestamp, and its two halves are read a little apart, so the pair alone
 * moved the drawing by up to 2.6 ms between frames (95th percentile,
 * measured at 240 Hz). This tracks the offset between the audio clock and
 * the page's clock instead: a new pair moves it by `follow` of the way, and
 * one that disagrees by more than `snapSec` (the context resumed, the device
 * changed) is taken at once. The two clocks drift by parts per million, so
 * the tracked offset stays on the audio.
 */
export function createOutputClock({ follow = 0.05, snapSec = 0.02 } = {}) {
  let offset = null; // context seconds minus performance seconds
  let lastPerf = -1;
  return {
    /** The context time heard at `perfNow`, from output timestamp `ts`. */
    at(ts, perfNow, fallback) {
      if (!ts || !(ts.contextTime > 0) || !(ts.performanceTime > 0)) {
        offset = null;
        return fallback;
      }
      if (ts.performanceTime !== lastPerf) {
        lastPerf = ts.performanceTime;
        const o = ts.contextTime - ts.performanceTime / 1000;
        offset = offset === null || Math.abs(o - offset) > snapSec ? o : offset + (o - offset) * follow;
      }
      return perfNow / 1000 + offset;
    },
  };
}
