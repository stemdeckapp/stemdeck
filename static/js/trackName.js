// The rules a track name follows in the library (trackRename.js), the same
// ones the server applies to PATCH /api/jobs/{id}/title (clean_track_title in
// app/api/jobs.py), in the same order. The dialog checks a name with them
// before it is sent, so it never offers to save a name the server refuses.
// The server stays the judge: the dialog shows the name it answers with.

// TRACK_TITLE_MAX_CHARS in app/core/config.py.
export const TRACK_TITLE_MAX_CHARS = 200;

// Format characters (bidi overrides and isolates, zero-width marks, the byte
// order mark) and lone surrogates: removed, so a name cannot read backwards
// or hide letters, and "Hol<zero-width>low" is "Hollow".
const FORMAT_RE = /[\p{Cf}\p{Cs}]/gu;
// Control characters (tabs, line breaks, NUL): each a space.
const CONTROL_RE = /\p{Cc}/gu;
const SPACE_RE = /\s+/gu;

/** `value` as the server keeps it: format characters and lone surrogates
 *  removed, control characters made spaces, NFC, whitespace collapsed and
 *  trimmed. "" when nothing is left, or when `value` is not a string. */
export function cleanTrackTitle(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(FORMAT_RE, "")
    .replace(CONTROL_RE, " ")
    .normalize("NFC")
    .replace(SPACE_RE, " ")
    .trim();
}

/** The length the limit counts: characters (code points), as the server's
 *  len() does, not UTF-16 units, so an emoji is one. */
export function trackTitleLength(text) {
  return [...String(text ?? "")].length;
}

/**
 * A name typed in the rename dialog: { title, error }. `title` is the cleaned
 * name; `error` is null, "empty" or "tooLong".
 */
export function checkTrackTitle(value) {
  const title = cleanTrackTitle(value);
  if (!title) return { title, error: "empty" };
  if (trackTitleLength(title) > TRACK_TITLE_MAX_CHARS) return { title, error: "tooLong" };
  return { title, error: null };
}
