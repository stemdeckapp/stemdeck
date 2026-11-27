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
