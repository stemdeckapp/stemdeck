// Lead + Backing: the words for why it cannot be made here, and why a split
// did not work (static/js/vocalSplitState.js).
//
// The Intel macOS build has no split. On an Intel Mac it says so; on an Apple
// Silicon Mac running that build through Rosetta ("rosetta") it used to say
// the same, so the owner of an M1 was told the Mac was Intel. It now says it
// is the Intel version and names the Apple Silicon download. Neither says
// "Update StemDeck": no update brings the split to that build.
//
// Run:  node tests/js/vocal-split-state.test.mjs

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ""}`);
  }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `got ${a}, want ${e}`);
}

// state.js reads the page at import; enough of a page for it to load.
const anything = () => new Proxy(function () {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : k === "length" ? 0 : anything()),
  apply: () => anything(),
  set: () => true,
});
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.document = {
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  addEventListener() {},
  createElement: () => anything(),
  body: anything(),
  documentElement: { dataset: {}, lang: "en", classList: { toggle() {}, add() {}, remove() {}, contains: () => false } },
};
globalThis.window = globalThis;
globalThis.addEventListener = () => {};

const { TRANSLATIONS } = await import("../../static/js/i18n.js");
const vs = await import("../../static/js/vocalSplitState.js");
const { stemRows } = await import("../../static/js/stemModelsView.js");

const en = TRANSLATIONS.en;
const ROSETTA = en["split.reason.rosetta"];
const INTEL = en["split.reason.unsupported_platform"];
const UPDATE = en["split.unavailable"];

// ── The codes and their sentences ──
check("rosetta is a code the server can send", vs.SPLIT_REASONS.includes("rosetta"));
eq("rosetta is kept, not read as a worker failure", vs.splitReason("rosetta"), "rosetta");
eq("rosetta has its own sentence", vs.splitReasonText("rosetta"), ROSETTA);
check("it names the Apple Silicon download", ROSETTA.includes("StemDeck-macOS-arm64.dmg"));
check("it does not call the Mac Intel", !ROSETTA.includes("Intel processor"));
eq("an Intel Mac keeps its sentence", vs.splitReasonText("unsupported_platform"), INTEL);

// Every code the server sends has its sentence in every table (a variant
// table such as pt-PT resolves through its base, so it is not listed here).
for (const lang of ["en", "pl", "ja", "zh-Hans", "de", "pt", "id", "fr", "es", "ko"]) {
  const table = TRANSLATIONS[lang];
  check(`${lang} has the table`, !!table);
  if (!table) continue;
  for (const code of vs.SPLIT_REASONS) {
    check(`${lang} says split.reason.${code}`, typeof table[`split.reason.${code}`] === "string");
  }
  check(`${lang} keeps the file name as it is`, String(table["split.reason.rosetta"]).includes("StemDeck-macOS-arm64.dmg"));
}
if (TRANSLATIONS["pt-PT"]?.["split.reason.rosetta"]) {
  check("pt-PT keeps the file name as it is", TRANSLATIONS["pt-PT"]["split.reason.rosetta"].includes("StemDeck-macOS-arm64.dmg"));
}

// ── Neither Intel-build code is the "update StemDeck" path ──
check("rosetta is not in this build", vs.splitNotInThisBuild("rosetta"));
check("unsupported_platform is not in this build", vs.splitNotInThisBuild("unsupported_platform"));
check("a missing part is not a build question", !vs.splitNotInThisBuild("dependency_missing"));
check("a worker failure is not a build question", !vs.splitNotInThisBuild("worker_failed"));
eq("rosetta: the download, not an update", vs.unavailableTextFor("rosetta"), ROSETTA);
eq("unsupported_platform: the Intel sentence", vs.unavailableTextFor("unsupported_platform"), INTEL);
eq("dependency_missing: update StemDeck", vs.unavailableTextFor("dependency_missing"), UPDATE);
eq("no reason known: update StemDeck, as before", vs.unavailableTextFor(null), UPDATE);

// ── /api/health and a split's outcome ──
vs.applyVocalSplitHealth({ vocal_split: { available: false, reason: "rosetta" } });
eq("health: rosetta rules the split out", vs.vocalSplitUnavailable(), "rosetta");
eq("health: and says why with the download", vs.vocalSplitUnavailableText(), ROSETTA);
eq("an import asks for Combined meanwhile", vs.effectiveVocalSplitMode(), "all");

vs.applyVocalSplitHealth({ vocal_split: { available: true, reason: null } });
eq("health: available again", vs.vocalSplitUnavailable(), null);

vs.noteSplitOutcome("rosetta");
eq("a split that fails with rosetta rules it out at once", vs.vocalSplitUnavailable(), "rosetta");
vs.noteSplitOutcome(null);
vs.noteSplitOutcome("worker_failed");
eq("a failure of one run changes nothing", vs.vocalSplitUnavailable(), null);

// ── Settings, Separation: the Lead + Backing row carries the reason ──
const settings = (entry) => ({
  stem_models: {},
  stem_models_resolved: {},
  stem_models_recommended: {},
  stem_model_catalog: { stems: [entry], models: {} },
});
const leadRow = (entry) => stemRows(settings(entry)).find((r) => r.stem === "lead_backing");
eq("an unavailable row keeps the server's reason",
  leadRow({ stem: "lead_backing", fixed: "uvr_karaoke_2", available: false, reason: "rosetta" }),
  { stem: "lead_backing", kind: "fixed", fixed: "karaoke", available: false, reason: "rosetta" });
eq("an available row has no reason",
  leadRow({ stem: "lead_backing", fixed: "uvr_karaoke_2", available: true, reason: "rosetta" }),
  { stem: "lead_backing", kind: "fixed", fixed: "karaoke", available: true, reason: null });
eq("an older server's row has no reason",
  leadRow({ stem: "lead_backing", fixed: "uvr_karaoke_2", available: false }),
  { stem: "lead_backing", kind: "fixed", fixed: "karaoke", available: false, reason: null });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
