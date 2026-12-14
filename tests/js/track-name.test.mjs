// Renaming a track in the library: the name rules the dialog checks before it
// sends a name (static/js/trackName.js). They must be the server's own
// (clean_track_title in app/api/jobs.py, TRACK_TITLE_MAX_CHARS in
// app/core/config.py), or the dialog offers names the server refuses or
// shows a name the server does not keep. The cleaning cases live in
// tests/fixtures/track_title_cases.json, which tests/test_track_title_api.py
// holds the server to.
//
// Run:  node tests/js/track-name.test.mjs

import { readFileSync } from "node:fs";
import { LANGUAGES, TRANSLATIONS } from "../../static/js/i18n.js";
import { TRACK_TITLE_MAX_CHARS, checkTrackTitle, cleanTrackTitle, renameAction, trackTitleLength } from "../../static/js/trackName.js";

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

// ── cleaning: the cases tests/test_track_title_api.py holds the server to ──

const FIXTURE = JSON.parse(readFileSync(new URL("../fixtures/track_title_cases.json", import.meta.url), "utf8"));
check("the shared cases are there", FIXTURE.clean.length >= 30, String(FIXTURE.clean.length));
for (const { in: sent, out: kept, why } of FIXTURE.clean) {
  const got = cleanTrackTitle(sent);
  check(`clean: ${why}`, got === kept, JSON.stringify(got));
  check(`clean twice changes nothing: ${why}`, cleanTrackTitle(got) === got);
}
check("clean: a value that is not a string is empty", cleanTrackTitle(null) === "" && cleanTrackTitle(5) === "");

// ── the length counts characters, as Python's len() does ──

check("an emoji is one character", trackTitleLength("\u{1f3b8}") === 1);
check("a CJK extension B character is one character", trackTitleLength("\u{20000}") === 1);
check("an emoji ZWJ family counts each of its code points", trackTitleLength("\u{1f468}\u200d\u{1f469}\u200d\u{1f467}") === 5);
check("a plain name counts its letters", trackTitleLength("Hollow") === 6);

// ── what the dialog accepts ──

check("the limit is 100", TRACK_TITLE_MAX_CHARS === 100);
check("an empty name is refused", checkTrackTitle("").error === "empty");
check("only spaces is refused", checkTrackTitle("   ").error === "empty");
check("only format characters is refused", checkTrackTitle("\u200b\u200d\u202e").error === "empty");
check("only control characters is refused", checkTrackTitle("\t\n").error === "empty");
for (const [label, ch] of [["ASCII", "x"], ["emoji", "\u{1f3b8}"], ["CJK", "\u65e5"], ["CJK extension B", "\u{20000}"]]) {
  check(`${label}: exactly the limit is accepted`, checkTrackTitle(ch.repeat(TRACK_TITLE_MAX_CHARS)).error === null);
  check(`${label}: one over the limit is refused`, checkTrackTitle(ch.repeat(TRACK_TITLE_MAX_CHARS + 1)).error === "tooLong");
}
check(
  "the limit counts after cleaning: zero-width spaces are free",
  checkTrackTitle("\u200b".concat(...[..."x".repeat(TRACK_TITLE_MAX_CHARS)].map((c) => `${c}\u200b`))).error === null,
);
check("the cleaned name is what is sent", checkTrackTitle("  a\u200bb  ").title === "ab");

// ── Save: a name the track already has is never refused for its length ──

// An upload's name is cut at 120 characters (_sanitize_title in app/api/jobs.py).
const LONG = "L".repeat(120);
check("an unchanged name over the limit closes the dialog",
  renameAction(LONG, { current: LONG }).action === "close");
check("an unchanged name with spaces added still closes",
  renameAction(`  ${LONG} `, { current: LONG }).action === "close");
check("an unchanged name the server would clean still closes",
  renameAction(`${LONG}\u200b`, { current: `${LONG}\u200b` }).action === "close");
check("a long name changed but still over the limit is refused",
  JSON.stringify(renameAction(`${LONG}x`, { current: LONG })) === JSON.stringify({ action: "refuse", error: "tooLong" }));
check("a long name shortened to the limit is sent",
  JSON.stringify(renameAction("L".repeat(100), { current: LONG })) === JSON.stringify({ action: "send", title: "L".repeat(100) }));
check("a long original typed again while renamed is sent (the server puts it back)",
  renameAction(LONG, { current: "Short", original: LONG }).action === "send");
check("a new name one over the limit is refused",
  renameAction("y".repeat(101), { current: "Short" }).error === "tooLong");
check("an empty name is refused even for a long track",
  renameAction(" \u200b ", { current: LONG }).error === "empty");
check("a new name is sent cleaned",
  renameAction("  Caf\u0065\u0301  ", { current: "Old" }).title === "Caf\u00e9");

// ── what goes on the wire ──

globalThis.window ??= {};
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.document ??= { documentElement: { lang: "en", getAttribute: () => null }, querySelectorAll: () => [] };
const { requestTrackTitle } = await import("../../static/js/trackRename.js");
const sent = [];
globalThis.fetch = async (url, init) => {
  sent.push({ url, init });
  const asked = JSON.parse(init.body).title;
  return { ok: true, status: 200, json: async () => ({ job_id: "a", title: asked ?? "Orig", original_title: asked ? "Orig" : null }) };
};
for (const [label, name, wire] of [
  ["a lone surrogate from pasted text is never sent", "\ud800Song\udfff", '{"title":"Song"}'],
  ["a name is sent cleaned", "  A\u200bB ", '{"title":"AB"}'],
  ["null puts the original back", null, '{"title":null}'],
  ["an emoji family is sent whole", "\u{1f468}\u200d\u{1f469}", JSON.stringify({ title: "\u{1f468}\u200d\u{1f469}" })],
]) {
  sent.length = 0;
  await requestTrackTitle("abcdefabcdef", name);
  check(`wire: ${label}`, sent[0]?.init.body === wire, sent[0]?.init.body);
  check(`wire: ${label}: the body is well-formed UTF-16`, sent[0]?.init.body.isWellFormed());
}

// ── the dialog ──

const dialogSrc = readFileSync(new URL("../../static/js/trackRename.js", import.meta.url), "utf8");
check("the name box follows the text's direction", /class="[^"]*track-rename-name"[^>]*dir="auto"/.test(dialogSrc));
check("Save decides with renameAction", /renameAction\(input\.value, names\)/.test(dialogSrc));
check("the original name is isolated in its sentence", /createElement\("bdi"\)[^]{0,300}fillTranslation\([^;]*"track\.rename\.originalName", \{ name: nameEl \}\)/.test(dialogSrc));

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
