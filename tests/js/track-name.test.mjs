// Renaming a track in the library: the name rules the dialog checks before it
// sends a name (static/js/trackName.js). They must be the server's own
// (clean_track_title in app/api/jobs.py, TRACK_TITLE_MAX_CHARS in
// app/core/config.py), or the dialog offers names the server refuses or
// shows a name the server does not keep. tests/test_track_title_api.py holds
// the same cases on the server side.
//
// Run:  node tests/js/track-name.test.mjs

import { readFileSync } from "node:fs";
import { LANGUAGES, TRANSLATIONS } from "../../static/js/i18n.js";
import { TRACK_TITLE_MAX_CHARS, checkTrackTitle, cleanTrackTitle, trackTitleLength } from "../../static/js/trackName.js";

let pass = 0;
let fail = 0;
const check = (name, condition, detail = "") => {
  if (condition) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};

// ── the limit is the server's ──

const config = readFileSync(new URL("../../app/core/config.py", import.meta.url), "utf8");
const serverMax = Number(config.match(/^TRACK_TITLE_MAX_CHARS = (\d+)$/m)?.[1]);
check("the limit matches app/core/config.py", serverMax === TRACK_TITLE_MAX_CHARS, `${serverMax} vs ${TRACK_TITLE_MAX_CHARS}`);

// ── cleaning: the cases tests/test_track_title_api.py sends to the server ──

const CASES = [
  ["  Hollow   Veins ", "Hollow Veins", "spaces collapse and trim"],
  ["\u202eevil\u202c Song", "evil Song", "bidi override removed"],
  ["\u2067Song\u2069", "Song", "bidi isolate removed"],
  ["Hol\u200blow\u200d Ve\ufeffins\u200c", "Hollow Veins", "zero-width marks removed, not spaced"],
  ["Hollow\tVeins\r\nLive", "Hollow Veins Live", "tabs and line breaks become spaces"],
  ["Hollow\x00Veins", "Hollow Veins", "NUL becomes a space"],
  ["Hollow\u00a0\u3000Veins\u2028", "Hollow Veins", "Unicode spaces collapse"],
  ["Cafe\u0301", "Caf\u00e9", "decomposed letters are composed (NFC)"],
  ["\ud800Song\udfff", "Song", "lone surrogates removed"],
  ["Song (Official Video) [dQw4w9WgXcQ]", "Song (Official Video) [dQw4w9WgXcQ]", "ordinary text is kept as it is"],
  ["\u00c9t\u00e9 \u2013 \u65e5\u672c \u{1f3b8}", "\u00c9t\u00e9 \u2013 \u65e5\u672c \u{1f3b8}", "letters, dashes, CJK and emoji are kept"],
];
for (const [sent, kept, why] of CASES) {
  const got = cleanTrackTitle(sent);
  check(`clean: ${why}`, got === kept, JSON.stringify(got));
}
check("clean: a value that is not a string is empty", cleanTrackTitle(null) === "" && cleanTrackTitle(5) === "");

// ── the length counts characters, as Python's len() does ──

check("an emoji is one character", trackTitleLength("\u{1f3b8}") === 1);
check("a plain name counts its letters", trackTitleLength("Hollow") === 6);

// ── what the dialog accepts ──

check("an empty name is refused", checkTrackTitle("").error === "empty");
check("only spaces is refused", checkTrackTitle("   ").error === "empty");
check("only format characters is refused", checkTrackTitle("\u200b\u200d\u202e").error === "empty");
check("only control characters is refused", checkTrackTitle("\t\n").error === "empty");
check("exactly the limit is accepted", checkTrackTitle("x".repeat(TRACK_TITLE_MAX_CHARS)).error === null);
check("one over the limit is refused", checkTrackTitle("x".repeat(TRACK_TITLE_MAX_CHARS + 1)).error === "tooLong");
check(
  "the limit counts after cleaning: zero-width marks are free",
  checkTrackTitle("\u200b".concat(...[..."x".repeat(TRACK_TITLE_MAX_CHARS)].map((c) => `${c}\u200b`))).error === null,
);
check(
  "emoji up to the limit are accepted (code points, not UTF-16 units)",
  checkTrackTitle("\u{1f3b8}".repeat(TRACK_TITLE_MAX_CHARS)).error === null,
);
check("the cleaned name is what is sent", checkTrackTitle("  a\u200bb  ").title === "ab");

// ── strings ──

const KEYS = [
  "track.rename.button", "track.rename.buttonOf", "track.rename.dialogTitle", "track.rename.close",
  "track.rename.nameLabel", "track.rename.originalName", "track.rename.useOriginal", "track.rename.cancel",
  "track.rename.save", "track.rename.saving", "track.rename.empty", "track.rename.tooLong",
  "track.rename.invalid", "track.rename.notReady", "track.rename.gone", "track.rename.failed",
  "track.rename.keepFailed",
  "help.songRename", "help.trackRenameName", "help.trackRenameOriginal", "help.trackRenameSave",
  "help.trackRenameCancel", "help.trackRenameClose",
];
const PLACEHOLDERS = {
  "track.rename.buttonOf": ["{title}"],
  "track.rename.originalName": ["{name}"],
  "track.rename.tooLong": ["{max}"],
  "track.rename.invalid": ["{max}"],
  "track.rename.keepFailed": ["{title}", "{message}"],
};
for (const { code } of LANGUAGES) {
  const table = { ...TRANSLATIONS.pt, ...TRANSLATIONS[code] };
  const own = code === "pt-PT" ? table : TRANSLATIONS[code];
  const missing = KEYS.filter((key) => !own[key]);
  check(`${code} has every rename string`, missing.length === 0, missing.join(", "));
  const lost = Object.entries(PLACEHOLDERS)
    .filter(([key, marks]) => own[key] && !marks.every((m) => own[key].includes(m)))
    .map(([key]) => key);
  check(`${code} keeps the placeholders`, lost.length === 0, lost.join(", "));
  const dashed = KEYS.filter((key) => own[key]?.includes("\u2014"));
  check(`${code} has no em dash in the rename strings`, dashed.length === 0, dashed.join(", "));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
