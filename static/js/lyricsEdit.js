// Editing a lyrics line's words and the states of Detect lyrics, for the
// Lyrics tab (lyrics.js). The server rewrites the timings
// (app/pipeline/lyrics_edit.py); what is here is what the page reads.
//
// No DOM here, so node runs it (tests/js/lyrics-edit.test.mjs).

/** The longest line the server keeps (LINE_MAX_CHARS in lyrics_edit.py). */
export const LINE_MAX_CHARS = 500;

/** What was typed as a line keeps it: composed, one space between words. */
export function tidyLineText(text) {
  return String(text || "").normalize("NFC").replace(/\s+/g, " ").trim();
}

/** A line of text-only lyrics as the server compares it (line_text). */
export function plainLineText(raw) {
  return tidyLineText(String(raw || "").replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, ""));
}

/** Where line `index` of the timed `lines` stands among those with words,
 * which is how the server counts them. */
export function sungIndex(lines, index) {
  return lines.slice(0, index).filter((line) => line.text.trim()).length;
}

/** `entry` with the lines as the server rewrote them: `data` is its answer to
 * POST .../lyrics/line, lyrics.json or the fields sent along. */
export function withEdit(entry, data) {
  const out = { ...entry, edited: true, synced: String(data?.synced || ""), plain: String(data?.plain || "") };
  if (entry.userSynced && data?.user_synced) out.userSynced = data.user_synced;
  // Only its lines changed; the rest of what is kept about it stays.
  if (entry.aligned && data?.aligned?.synced) out.aligned = { ...entry.aligned, synced: data.aligned.synced };
  return out;
}

/** Why Detect lyrics cannot run, as the server says it, to the sentence. */
export const DETECT_REASONS = {
  disabled: "lyrics.detect.disabled",
  no_vocals: "lyrics.detect.noVocals",
  quiet: "lyrics.detect.quiet",
  not_ready: "lyrics.detect.notReady",
  busy: "lyrics.detect.busy",
};

/** The sentence for a detection under way, and the percentage in it. */
export function detectionMessage(view) {
  const percent = Math.round(Math.min(1, Math.max(0, Number(view?.progress) || 0)) * 100);
  if (view?.phase === "waiting") return { key: "lyrics.detect.waiting", percent };
  if (view?.phase === "download") return { key: "lyrics.detect.downloading", percent };
  if (view?.phase === "transcribe" && percent) return { key: "lyrics.detect.transcribing", percent };
  return { key: "lyrics.detect.running", percent };
}

/** A download's size, "1.6 GB" or "484 MB", in `language`. */
export function formatBytes(bytes, language) {
  const big = bytes >= 1e9;
  const value = bytes / (big ? 1e9 : 1e6);
  return new Intl.NumberFormat(language, {
    style: "unit",
    unit: big ? "gigabyte" : "megabyte",
    maximumFractionDigits: big ? 1 : 0,
  }).format(value);
}
