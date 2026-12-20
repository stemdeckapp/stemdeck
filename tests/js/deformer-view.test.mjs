// DeFormer in Settings (static/js/deformerView.js): the setup panel's state,
// badge and refusal sentences, the one Models row both DeFormers fold into,
// "Use DeFormer for all stems" and its note, and what the per-stem lists say
// of a DeFormer not set up (static/js/stemModelsView.js). Pure, so it runs
// without a browser; tests/e2e/deformer-settings.spec.mjs checks the drawing
// against a stubbed server.
//
// Run:  node tests/js/deformer-view.test.mjs

import { TRANSLATIONS } from "../../static/js/i18n.js";
import {
  DEFORMER_IDS,
  DEFORMER_ROW_ID,
  ERRORS,
  MAX_FOLDER_CHARS,
  TERMS_KEYS,
  allStemsPatch,
  allStemsView,
  badgeView,
  canSave,
  errorText,
  fileLines,
  foldEntries,
  isDeformerId,
  isSetupAnswer,
  placeholder,
  planKind,
  readyChoice,
  refusalCode,
  saveBody,
  stateLine,
  whereLine,
} from "../../static/js/deformerView.js";
import { hintLine, noteLine, stemOptions, warningFor, whyLine } from "../../static/js/stemModelsView.js";
import { purposeLine, usedForLine } from "../../static/js/modelsView.js";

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

const FILES = {
  deformer_m: { file: "deformer_m.pt", size: 610_106_807, ready: false },
  deformer_s: { file: "deformer_s.pt", size: 184_163_829, ready: false },
};
const answer = (over = {}) => ({
  folder: null, state: "not_set", error: null, terms_accepted: false, installable: true,
  models: FILES, suggested_folder: "/data/models/deformer", anywhere: true, ...over,
});

// ─── The setup answer and the save ───
check("a setup answer is one", isSetupAnswer(answer()));
check("a state it does not know is not", !isSetupAnswer(answer({ state: "maybe" })));
check("nor is no answer, or one without the terms", !isSetupAnswer(null) && !isSetupAnswer({ state: "ready" }));
check("Use needs a folder and the terms", canSave("/m", true) && !canSave("/m", false) && !canSave("  ", true));
check("and nothing on its way", !canSave("/m", true, true));
check("a path too long cannot be sent", !canSave("x".repeat(MAX_FOLDER_CHARS + 1), true));
eq("the body always carries the terms", saveBody(" /w/deformer "), { folder: "/w/deformer", accept_terms: true });

// ─── Refusals: one sentence per code, never the server's words ───
for (const code of ["terms", "outside", "network", "not_a_folder", "missing_files", "unknown_weights"]) {
  eq(`${code} is its own refusal`, refusalCode({ code, detail: "server words" }), code);
  check(`${code} has its own sentence`, errorText(code, t) !== errorText("failed", t) && !errorText(code, t).startsWith("settings."));
}
eq("a code it does not know is the general one", refusalCode({ code: "teapot" }), "failed");
eq("no body is the general one", refusalCode(null), "failed");
check("missing files names both files", /deformer_m\.pt/.test(errorText("missing_files", t)) && /deformer_s\.pt/.test(errorText("missing_files", t)));
check("unknown weights says to download again", /Download it again/.test(errorText("unknown_weights", t)));
eq("every refusal sentence differs", new Set(ERRORS.map((c) => errorText(c, t))).size, ERRORS.length);

// ─── What the panel says ───
eq("not set says nothing more", stateLine(answer(), t), { kind: "not_set", text: "" });
eq("ready says where to use it", stateLine(answer({ state: "ready", folder: "/w" }), t),
  { kind: "ready", text: "Ready. Choose DeFormer for the stems in Settings, Separation. Experimental: no complete separation has been run with it yet." });
eq("invalid with the files gone says so", stateLine(answer({ state: "invalid", error: "missing_files", folder: "/w" }), t),
  { kind: "invalid", text: errorText("missing_files", t) });
eq("invalid with other files says so", stateLine(answer({ state: "invalid", error: "unknown_weights", folder: "/w" }), t).text,
  errorText("unknown_weights", t));
eq("an install that cannot run it says that first", stateLine(answer({ state: "ready", folder: "/w", installable: false }), t),
  { kind: "invalid", text: "This install cannot run DeFormer, so no stem can use it here." });
eq("no folder: no file lines", fileLines(answer(), t, "en"), []);
eq("a folder: one line per file, M first", fileLines(answer({
  folder: "/w", state: "ready",
  models: { deformer_s: { ...FILES.deformer_s, ready: true }, deformer_m: FILES.deformer_m },
}), t, "en"), [
  { id: "deformer_m", ready: false, text: "deformer_m.pt (610 MB): not in this folder" },
  { id: "deformer_s", ready: true, text: "deformer_s.pt (184 MB): checked and ready" },
]);
eq("on the computer itself, no limit is said", whereLine(answer(), t), "");
eq("from another device, where the folder must be", whereLine(answer({ anywhere: false }), t),
  "From another device, only a folder inside /data/models/deformer can be chosen.");
eq("the placeholder suggests the models folder", placeholder(answer(), t), "For example /data/models/deformer");

// ─── Settings, Models: one row for both ───
const entry = (id, over = {}) => ({
  id, group: "separation", use: "stems", name: id === "deformer_m" ? "DeFormer-M" : "DeFormer-S",
  stems: ["vocals", "drums", "bass", "guitar", "piano"], license: "CC BY-NC 4.0",
  source: { author: "Meta AI (Tal, Adi)", url: "https://huggingface.co/facebook/DeFormer" },
  state: "not_set", size_bytes: null, download_bytes: null, available: true, downloadable: false, ...over,
});
const demucs = { id: "htdemucs_6s", group: "separation", use: "stems", name: "HTDemucs 6s", state: "downloaded" };
const folded = foldEntries([demucs, entry("deformer_m"), entry("deformer_s")]);
eq("the two fold into one row where the first was", folded.map((m) => m.id), ["htdemucs_6s", DEFORMER_ROW_ID]);
eq("the row is named DeFormer and keeps both ids", [folded[1].name, folded[1].ids], ["DeFormer", DEFORMER_IDS]);
eq("the row keeps the licence and the source", [folded[1].license, folded[1].source.url], ["CC BY-NC 4.0", "https://huggingface.co/facebook/DeFormer"]);
check("the row never offers Download", folded[1].downloadable === false);
eq("a list without DeFormer is left as it is", foldEntries([demucs]), [demucs]);
eq("not set up: Not set up", badgeView(folded[1], t), { state: "not_set", text: "Not set up" });
const readyRow = foldEntries([entry("deformer_m"), entry("deformer_s", { state: "downloaded" })])[0];
eq("either file ready: Ready", badgeView(readyRow, t), { state: "ready", text: "Ready" });
const badRow = foldEntries([entry("deformer_m", { state: "invalid" }), entry("deformer_s")])[0];
eq("a file that is not the checked one: Invalid", badgeView(badRow, t), { state: "invalid", text: "Invalid" });
const cannotRow = foldEntries([entry("deformer_m", { available: false }), entry("deformer_s", { available: false })])[0];
eq("an install that cannot run it: Cannot run here", badgeView(cannotRow, t), { state: "unavailable", text: "Cannot run here" });
eq("the row says what it does", purposeLine(folded[1], t, "en"),
  "Separates a song into stems with the DeFormer model: drums, bass, vocals, piano and guitar, with the extra instruments planned. You download its weights yourself.");
const plan = (over = {}) => ({ stem_models_resolved: { vocals: "htdemucs_6s", drums: "htdemucs_6s", bass: "htdemucs_6s", guitar: "htdemucs_6s", piano: "htdemucs_6s", ...over } });
eq("no stem on it: not used", usedForLine(folded[1], plan(), t, "en"), "Not used for any stem now.");
eq("stems on either DeFormer are named", usedForLine(folded[1], plan({ vocals: "deformer_m", guitar: "deformer_s" }), t, "en"),
  "Used for: Vocals and Guitar.");

// ─── Settings, Separation: "Use DeFormer for all stems" ───
const SEL = ["vocals", "drums", "bass", "guitar", "piano"];
const catalogModel = (id, over = {}) => ({
  name: id === "deformer_m" ? "DeFormer-M" : "DeFormer-S", engine: "deformer", license: "CC BY-NC 4.0",
  download_bytes: 0, cpu_rtf: id === "deformer_m" ? 8 : 3, gpu_rtf: 0.3, available: false, downloaded: false,
  note_key: `settings.stemModels.note.${id}`, brought: true, requires_terms: true, terms_accepted: false,
  installable: true, weights_file: `${id}.pt`, weights_bytes: id === "deformer_m" ? 610_106_807 : 184_163_829, ...over,
});
const settings = ({ m = {}, s = {}, resolved = {}, stems = null } = {}) => ({
  stem_models: Object.fromEntries(SEL.map((x) => [x, "auto"])),
  stem_models_resolved: { ...Object.fromEntries(SEL.map((x) => [x, "htdemucs_6s"])), ...resolved },
  stem_models_recommended: Object.fromEntries(SEL.map((x) => [x, "htdemucs_6s"])),
  stem_models_reason: "cpu",
  stem_model_catalog: {
    stems: stems ?? SEL.map((x) => ({ stem: x, choices: ["htdemucs_6s", "deformer_m", "deformer_s"] })),
    models: {
      htdemucs_6s: { name: "HTDemucs 6s", engine: "demucs", license: "MIT", download_bytes: 54_996_327, cpu_rtf: 0.5, available: true, downloaded: true, brought: false },
      deformer_m: catalogModel("deformer_m", m),
      deformer_s: catalogModel("deformer_s", s),
    },
  },
});
const ALL_M = Object.fromEntries(SEL.map((x) => [x, "deformer_m"]));

eq("no DeFormer in the catalog: no button", allStemsView({ ...settings(), stem_model_catalog: { stems: [], models: {} } }, t), { shown: false });
eq("a deployment that pins every stem: no button",
  allStemsView(settings({ stems: SEL.map((x) => ({ stem: x, fixed: "htdemucs_6s" })) }), t), { shown: false });
eq("none ready: disabled, with the reason", allStemsView(settings(), t), {
  shown: true, disabled: true, id: null,
  note: { kind: "reason", text: "Set up DeFormer in Settings, Models first. Its weights are your own download." },
});
eq("cannot run here: disabled, saying so", allStemsView(settings({ m: { installable: false }, s: { installable: false } }), t).note,
  { kind: "reason", text: "This install cannot run DeFormer." });
eq("M ready: it writes M", allStemsView(settings({ m: { available: true }, s: { available: true } }), t).id, "deformer_m");
eq("only S ready: it writes S", readyChoice(settings({ s: { available: true } })), "deformer_s");
eq("ready and unused: the hint", allStemsView(settings({ m: { available: true } }), t).note,
  { kind: "unused", text: "DeFormer is set up, but no stem uses it." });
eq("some stems on it: the mixed note", allStemsView(settings({ m: { available: true }, resolved: { vocals: "deformer_m" } }), t).note,
  { kind: "mixed", text: "Picking an extra instrument runs DeFormer on the whole song, so every stem comes from it." });
eq("M and S mixed over all five count as all DeFormer",
  planKind(settings({ resolved: { ...ALL_M, piano: "deformer_s" } })), "all");
eq("all five on it: no note", allStemsView(settings({ m: { available: true }, resolved: ALL_M }), t).note, null);
eq("the write puts all five on the one id", allStemsPatch("deformer_s"), { stem_models: Object.fromEntries(SEL.map((x) => [x, "deformer_s"])) });
check("a DeFormer is known by its engine", isDeformerId(settings(), "deformer_m") && !isDeformerId(settings(), "htdemucs_6s"));

// ─── The per-stem lists: a DeFormer not set up ───
const notSet = settings();
const opts = stemOptions(notSet, "guitar", ["htdemucs_6s", "deformer_m", "deformer_s"], t);
eq("not set up: greyed, saying where to set it up", opts.slice(1).map((o) => [o.label, o.disabled]),
  [["DeFormer-M (Set up in Models)", true], ["DeFormer-S (Set up in Models)", true]]);
const cannot = settings({ m: { installable: false } });
eq("cannot run here: the usual reason", stemOptions(cannot, "guitar", ["deformer_m"], t)[0].label, "DeFormer-M (Not available on this install)");
eq("ready: a plain choice", stemOptions(settings({ m: { available: true } }), "guitar", ["deformer_m"], t)[0], {
  value: "deformer_m", label: "DeFormer-M", disabled: false, recommended: false, add: false,
});
eq("the hint never offers a download", hintLine(notSet, "deformer_m", t, "en"), "Your own download, 610 MB. License: CC BY-NC 4.0.");
eq("set up, the hint says so", hintLine(settings({ s: { available: true } }), "deformer_s", t, "en"), "Set up. License: CC BY-NC 4.0.");
eq("a saved choice not set up says what happens", warningFor(notSet, "deformer_m", t, "en")?.kind, "needsSetup");
check("each DeFormer has its note", noteLine(notSet, "deformer_m", t).startsWith("The larger DeFormer") && noteLine(notSet, "deformer_s", t).startsWith("The smaller DeFormer"));
// A computer whose memory DeFormer does not fit (the server's "fits": false).
const small = settings({ m: { available: true, fits: false }, s: { available: true, fits: false } });
const noFit = warningFor(small, "deformer_m", t, "en");
eq("does not fit: the row says so", noFit?.kind, "noFit");
check("with the numbers it needs", noFit.text.includes("16 GB") && noFit.text.includes("48 GB"));
eq("does not fit: it says so even before it is set up",
  warningFor(settings({ m: { fits: false } }), "deformer_m", t, "en")?.kind, "noFit");
eq("does not fit: the button is disabled with the same words", allStemsView(small, t),
  { shown: true, disabled: true, id: null, note: { kind: "reason", text: noFit.text } });
eq("does not fit, not set up: never told to set it up",
  allStemsView(settings({ m: { fits: false }, s: { fits: false } }), t).note.text, noFit.text);
check("does not fit: its option does not ask to be set up",
  !stemOptions(settings({ m: { fits: false, available: false } }), "guitar", ["deformer_m"], t)[0].label.includes("Set up"));
// The processor reason compares with "the cleaner vocal model": never DeFormer.
const cpu = settings({ m: { available: true } });
cpu.stem_model_catalog.stems = [{ stem: "vocals", choices: ["htdemucs_6s", "deformer_m"] }, ...SEL.slice(1).map((x) => ({ stem: x, choices: ["htdemucs_6s"] }))];
eq("the reason never offers DeFormer as the cleaner vocal model", whyLine(cpu, t, "en"),
  t("settings.stemModels.why.unavailable"));

// ─── Every language ───
const KEYS = [
  ...TERMS_KEYS,
  ...ERRORS.map((c) => `settings.models.deformer.error.${c}`),
  "settings.models.purpose.deformer", "settings.models.state.ready", "settings.models.deformer.state.invalid",
  "settings.models.deformer.folder.label", "settings.models.deformer.folder.placeholder",
  "settings.models.deformer.accept", "settings.models.deformer.use", "settings.models.deformer.forget",
  "settings.models.deformer.ready", "settings.models.deformer.cannotRun",
  "settings.models.deformer.file.ready", "settings.models.deformer.file.missing",
  "settings.models.deformer.otherDevice", "settings.models.deformer.forgotten",
  "settings.stemModels.note.deformer_m", "settings.stemModels.note.deformer_s",
  "settings.stemModels.needsSetup", "settings.stemModels.needsSetupWarn",
  "settings.stemModels.hintBrought", "settings.stemModels.hintBroughtReady",
  "settings.stemModels.deformerAll", "settings.stemModels.deformerNotSetUp", "settings.stemModels.deformerCannotRun",
  "settings.stemModels.deformerMixed", "settings.stemModels.deformerUnused",
  "help.set.stemModelsDeformer", "help.set.deformerFolder", "help.set.deformerAccept",
  "help.set.deformerUse", "help.set.deformerForget",
];
const en = TRANSLATIONS.en;
const terms = TERMS_KEYS.map((k) => en[k]).join(" ");
eq("the terms are the agreed text", terms,
  "DeFormer is released by Meta under CC BY-NC 4.0: for non-commercial use only. StemDeck does not supply these weights and never downloads them. Accept their terms on Hugging Face (huggingface.co/facebook/DeFormer), download deformer_m.pt (610 MB) or deformer_s.pt (184 MB), and choose the folder that holds them. DeFormer: Tal and Adi, ICLR 2027, arXiv 2612.27220.");
for (const lang of ["en", "pl", "ja", "zh-Hans", "de", "fr", "es", "pt", "id", "ko"]) {
  const table = TRANSLATIONS[lang];
  const missing = KEYS.filter((k) => typeof table[k] !== "string" || !table[k]);
  check(`${lang} has every DeFormer string`, missing.length === 0, missing.join(", "));
  check(`${lang} has no em dash in them`, KEYS.every((k) => !(table[k] || "").includes(String.fromCodePoint(0x2014))));
  // The names, the licence, the paper, the files and the sizes stay as
  // published (the unit is the language's own: French writes "610 Mo").
  const said = TERMS_KEYS.map((k) => table[k] || "").join(" ");
  check(`${lang} keeps the licence, the paper, the files and the sizes`,
    ["Meta", "CC BY-NC 4.0", "huggingface.co/facebook/DeFormer", "deformer_m.pt", "deformer_s.pt", "610 M", "184 M", "2612.27220", "ICLR 2027"].every((s) => said.includes(s)));
  check(`${lang} keeps the placeholders`, ["settings.models.deformer.file.ready", "settings.models.deformer.file.missing"].every((k) => /\{file\}/.test(table[k]) && /\{size\}/.test(table[k]))
    && /\{path\}/.test(table["settings.models.deformer.otherDevice"]) && /\{license\}/.test(table["settings.stemModels.hintBroughtReady"]));
}
// European Portuguese says "transferir", never the Brazilian "baixar".
const ptPT = tableT(TRANSLATIONS["pt-PT"], TRANSLATIONS.pt);
check("pt-PT downloads with transferir", /transfir/.test(ptPT("settings.models.deformer.terms.notSupplied")) && !/baix/.test(ptPT("settings.models.deformer.terms.notSupplied")));
check("pt-PT keeps files as ficheiros", !/arquivo/.test(ptPT("settings.models.deformer.error.unknown_weights")));

// ── what the person lets DeFormer use ──
{
  const { limitView, parseLimit, limitKey, LIMIT_KINDS } = await import("../../static/js/deformerView.js");
  const name = (key, vars) => (vars ? `${key} ${vars.min}-${vars.max}` : key);
  eq("two limits", [...LIMIT_KINDS], ["vram", "ram"]);
  eq("their setting", limitKey("ram"), "deformer_ram_limit_gb");
  const d = { deformer_ram_limit_range: [12, 64], deformer_ram_limit_gb: 40, deformer_vram_limit_range: null };
  eq("a saved limit shows", limitView(d, "ram", name), { range: [12, 64], value: "40", text: "settings.deformer.limit.desc 12-64" });
  eq("too little memory: off", limitView(d, "vram", name), { range: null, value: "", text: "settings.deformer.limit.none" });
  eq("empty is automatic", parseLimit("  ", [12, 64]), { ok: true, value: null });
  eq("the computer's whole memory", parseLimit("64", [12, 64]), { ok: true, value: 64 });
  for (const bad of ["65", "11", "20.5", "-20", "1e1", "abc"]) eq(`${bad} is refused`, parseLimit(bad, [12, 64]), { ok: false });
  eq("no range takes no number", parseLimit("20", null), { ok: false });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
