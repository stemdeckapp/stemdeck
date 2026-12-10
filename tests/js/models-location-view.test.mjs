// Settings > Models > Models location (static/js/modelsLocationView.js, #1252):
// the note under the path, the size, and the sentence for every answer the
// move can give. Pure, so it runs without a browser;
// tests/e2e/settings-models-location.spec.mjs checks the row against a stubbed
// server and shell.
//
// Run:  node tests/js/models-location-view.test.mjs

import { TRANSLATIONS } from "../../static/js/i18n.js";
import { codeMessage } from "../../static/js/errorReason.js";
import {
  MODELS_BUSY,
  MODELS_CODES,
  MODELS_MOVING,
  MODELS_NO_SPACE,
  MODELS_NOT_EMPTY,
  MODELS_RESTART_REQUIRED,
  isLocationAnswer,
  locationNote,
  locationSize,
  modelsCodeMessage,
  movedNote,
  refusedNote,
} from "../../static/js/modelsLocationView.js";

let pass = 0,
  fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};
const eq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);

const tableT = (table, fallback = TRANSLATIONS.en) => (key, vars = {}) =>
  String(table[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
const t = tableT(TRANSLATIONS.en);
const en = TRANSLATIONS.en;

const GET = {
  path: "/Volumes/Big/StemDeck Models",
  bytes: 2_400_000_000,
  editable: true,
  is_default: false,
  restart_required: false,
  missing: null,
  moving: false,
  busy: false,
};

// ── The GET answer ──

check("a GET answer with a path is drawn", isLocationAnswer(GET));
for (const bad of [null, undefined, "x", {}, { path: "" }, { path: 5 }]) {
  check(`not an answer: ${JSON.stringify(bad)}`, !isLocationAnswer(bad));
}
eq("nothing to say about a folder in use", locationNote(GET, t), { text: "", kind: "" });
eq(
  "after a move, the restart is said, as good news",
  locationNote({ ...GET, restart_required: true }, t),
  { text: en["settings.modelsLocation.restartNote"], kind: "ok" },
);
eq(
  "a chosen folder that is not there is named",
  locationNote({ ...GET, missing: "/Volumes/Gone/Models" }, t),
  { text: en["settings.modelsLocation.missing"].replace("{path}", "/Volumes/Gone/Models"), kind: "error" },
);
eq(
  "the restart outranks a missing folder: the move already answered it",
  locationNote({ ...GET, missing: "/x", restart_required: true }, t).kind,
  "ok",
);
eq("a move running says so", locationNote({ ...GET, moving: true }, t).text, en["settings.modelsLocation.moving"]);
eq("not an answer says nothing", locationNote(null, t), { text: "", kind: "" });

eq("the size is in GB from 10 GB", locationSize({ bytes: 24_000_000_000 }, t, "en"), "24 GB");
eq("and in MB under it", locationSize(GET, t, "en"), "2,400 MB");
eq("an empty folder shows no size", locationSize({ bytes: 0 }, t, "en"), "");
eq("a missing size shows none", locationSize({}, t, "en"), "");

// ── After a move ──

const moved = movedNote({ path: "/new", files: 12, bytes_moved: 1, kept: 0, restart_required: true }, t);
eq("a move says where the models are and asks for the restart", moved, {
  text: `${en["settings.modelsLocation.movedOk"]} ${en["settings.modelsLocation.restartNote"]}`,
  kind: "ok",
});
const kept = movedNote({ kept: 3 }, t);
check("old files left behind are counted", kept.text.includes(en["settings.modelsLocation.movedKept"].replace("{count}", "3")), kept.text);
check("and the restart is still asked for", kept.text.endsWith(en["settings.modelsLocation.restartNote"]));
for (const odd of [-1, 1.5, "2", null]) {
  check(`no count for kept = ${JSON.stringify(odd)}`, !movedNote({ kept: odd }, t).text.includes("{count}") && movedNote({ kept: odd }, t).text === moved.text);
}

// ── Refusals ──

for (const code of MODELS_CODES) {
  const text = modelsCodeMessage({ code, needed_bytes: 3_000_000_000, free_bytes: 500_000_000 }, t, "en");
  check(`${code} has its own sentence`, text && !text.startsWith("settings.") && !/\{\w+\}/.test(text), text);
}
eq(
  "not enough space names both sizes",
  modelsCodeMessage({ code: MODELS_NO_SPACE, needed_bytes: 3_000_000_000, free_bytes: 500_000_000 }, t, "en"),
  en["settings.modelsLocation.noSpace"].replace("{needed}", "3,000 MB").replace("{free}", "500 MB"),
);
for (const body of [{ code: MODELS_NO_SPACE }, { code: MODELS_NO_SPACE, needed_bytes: 5, free_bytes: 0 }]) {
  eq(`without both sizes it says neither: ${JSON.stringify(body)}`, modelsCodeMessage(body, t, "en"), en["settings.modelsLocation.noSpaceShort"]);
}
eq("another code is not this module's", modelsCodeMessage({ code: "restart_required" }, t, "en"), "");
eq("no body", modelsCodeMessage(null, t, "en"), "");
eq("an inherited name is not a code", modelsCodeMessage({ code: "toString" }, t, "en"), "");

eq("a refusal with a known code", refusedNote({ code: MODELS_NOT_EMPTY, detail: "x" }, t, "en"), {
  text: en["settings.modelsLocation.notEmpty"],
  kind: "error",
});
eq("an unknown refusal keeps the server's words", refusedNote({ detail: "  Something else.  " }, t, "en"), {
  text: "Something else.",
  kind: "error",
});
eq("a refusal with nothing to say gets the general sentence", refusedNote({}, t, "en"), {
  text: en["settings.modelsLocation.moveFailed"],
  kind: "error",
});
eq("a list detail is not shown raw", refusedNote({ detail: [{ msg: "x" }] }, t, "en").text, en["settings.modelsLocation.moveFailed"]);

// The refusal every other write gets meanwhile, through the shared helper.
eq("errorReason says the restart for any write", codeMessage({ code: MODELS_RESTART_REQUIRED }), en["settings.modelsLocation.restartNote"]);
eq("errorReason says the move for any write", codeMessage({ code: MODELS_MOVING }), en["settings.modelsLocation.movingRefusal"]);
eq("errorReason says busy", codeMessage({ code: MODELS_BUSY }), en["settings.modelsLocation.busy"]);

// ── Every language has every sentence ──

const EM_DASH = String.fromCharCode(0x2014);

const KEYS = Object.keys(en).filter((k) => k.startsWith("settings.modelsLocation.") || k === "help.set.modelsLocation");
check("the strings exist", KEYS.length >= 18, String(KEYS.length));
for (const [lang, table] of Object.entries(TRANSLATIONS)) {
  if (lang === "pt-PT") continue; // a variant: falls back to pt
  const missing = KEYS.filter((k) => typeof table[k] !== "string" || !table[k].trim());
  eq(`${lang} has every Models location string`, missing, []);
  for (const k of KEYS) {
    const want = (en[k].match(/\{\w+\}/g) || []).sort();
    const got = (String(table[k] ?? "").match(/\{\w+\}/g) || []).sort();
    if (JSON.stringify(want) !== JSON.stringify(got)) eq(`${lang} ${k} keeps its placeholders`, got, want);
    if (String(table[k] ?? "").includes(EM_DASH)) check(`${lang} ${k} has no em dash`, false);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
