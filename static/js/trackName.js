// The rules a track name follows in the library (trackRename.js), the same
// ones the server applies to PATCH /api/jobs/{id}/title (clean_track_title in
// app/api/jobs.py), in the same order. The dialog checks a name with them
// before it is sent, so it never offers to save a name the server refuses.
// The server stays the judge: the dialog shows the name it answers with.

// TRACK_TITLE_MAX_CHARS in app/core/config.py.
export const TRACK_TITLE_MAX_CHARS = 100;

// A subdivision flag (England, Scotland, Wales): the black flag, tag letters
// and the cancel tag. Tag characters are format characters, kept only here.
// Split on with a group, so the flags are the odd parts.
const EMOJI_TAG_SEQUENCE_RE = /(\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F})/u;
// Format characters (bidi overrides and isolates, zero-width spaces, the byte
// order mark) and lone surrogates: removed, so a name cannot read backwards
// or hide letters, and "Hol<zero-width space>low" is "Hollow". Not the
// joiners (ZWNJ, ZWJ), judged below, nor the format characters that are
// visible signs (Unicode Prepended_Concatenation_Mark: the Arabic number
// sign, the end of ayah and the like).
const FORMAT_RE = /(?![\u200C\u200D\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}])[\p{Cf}\p{Cs}]/gu;
// Control characters (tabs, line breaks, NUL): each a space.
const CONTROL_RE = /\p{Cc}/gu;
// A joiner (ZWNJ, ZWJ) beside an ASCII character, a space or another joiner,
// or at either end. Real text needs them between non-ASCII characters (an
// emoji family or rainbow flag, a Persian word, an Indic half form); anywhere
// else they only hide.
const JOINER_ALONE_RE = /(?<![^\0-\x7F\s\u200C\u200D])[\u200C\u200D]|[\u200C\u200D](?![^\0-\x7F\s\u200C\u200D])/gu;
const SPACE_RE = /\s+/gu;

/** `value` as the server keeps it, in this order: invisible format
 *  characters and lone surrogates removed (not the joiners, subdivision
 *  flags or visible format signs), control characters made spaces, NFC, a
 *  joiner not between two non-ASCII, non-space characters removed, NFC
 *  again, whitespace collapsed and trimmed. "" when nothing is left, or when
 *  `value` is not a string. Cleaning a cleaned name changes nothing. */
export function cleanTrackTitle(value) {
  if (typeof value !== "string") return "";
  const kept = value
    .split(EMOJI_TAG_SEQUENCE_RE)
    .map((part, i) => (i % 2 ? part : part.replace(FORMAT_RE, "")))
    .join("");
  return kept
    .replace(CONTROL_RE, " ")
    // Before the joiners are judged: it can turn a character beside one into
    // ASCII (U+037E, the Greek question mark, is ";").
    .normalize("NFC")
    .replace(JOINER_ALONE_RE, "")
    // For a letter and an accent the removed joiner kept apart.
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

/**
 * What Save does with `value`, typed for a track named `current` that was
 * imported as `original` (null while it is not renamed), as the server
 * decides it:
 *   { action: "close" }                   the name it has now: nothing to ask
 *   { action: "send", title }             a new name, or the original back
 *   { action: "refuse", error }           "empty", or "tooLong" for a new name
 * The limit is for a new name only: a track can already have a longer one
 * (an upload's name is cut at 120 characters, a link's not at all), and
 * keeping it or putting it back is never refused.
 */
export function renameAction(value, { current = "", original = null } = {}) {
  const { title, error } = checkTrackTitle(value);
  if (error === "empty") return { action: "refuse", error };
  if (title === cleanTrackTitle(current)) return { action: "close" };
  if (original && title === cleanTrackTitle(original)) return { action: "send", title };
  if (error) return { action: "refuse", error };
  return { action: "send", title };
}
