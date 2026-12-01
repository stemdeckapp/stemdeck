// Settings > Models, MuScriptor's setup (static/js/muscriptorView.js): when
// Use this folder can be pressed, what is sent, what each refusal and state
// says, and that the terms are said in every language. Pure, so it runs
// without a browser; tests/e2e/models-settings.spec.mjs checks the drawing
// against a stubbed server.
//
// Run:  node tests/js/muscriptor-view.test.mjs

import { TRANSLATIONS } from "../../static/js/i18n.js";
import {
  ERRORS,
  MAX_FOLDER_CHARS,
  SIZES,
  TERMS_KEYS,
  canSave,
  errorText,
  folderValue,
  isSetupAnswer,
  placeholder,
  refusalCode,
  saveBody,
  sizeName,
  stateLine,
  whereLine,
} from "../../static/js/muscriptorView.js";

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

const answer = (over = {}) => ({
  folder: null, state: "not_set", error: null, size: null, model_bytes: null, terms_accepted: false,
  suggested_folder: "/data/models/muscriptor", anywhere: true, ...over,
});

// ─── The answer ───
check("a setup answer is one", isSetupAnswer(answer()));
check("a state it does not know is not", !isSetupAnswer(answer({ state: "maybe" })));
check("nor is no answer", !isSetupAnswer(null) && !isSetupAnswer([]));

// ─── Saving ───
eq("the folder is trimmed", folderValue("  /m/muscriptor-small  "), "/m/muscriptor-small");
eq("a path too long is not sent", folderValue("x".repeat(MAX_FOLDER_CHARS + 1)), "");
check("Use needs a folder and the terms", canSave("/m", true) && !canSave("/m", false) && !canSave("  ", true));
check("and nothing on its way", !canSave("/m", true, true));
eq("the body always carries the terms", saveBody(" /m "), { folder: "/m", accept_terms: true });

// ─── What it says ───
eq("a refusal's own code", refusalCode({ code: "outside" }), "outside");
eq("a code it does not know is the general one", refusalCode({ code: "teapot" }), "failed");
eq("no body is the general one", refusalCode(null), "failed");
eq("outside, in words", errorText("outside", t), "From another device, only a folder inside StemDeck's models folder can be chosen.");
eq("ready names the size", stateLine(answer({ state: "ready", size: "medium", folder: "/m" }), t), { kind: "ready", text: "Ready: the medium model in this folder." });
eq("invalid says why", stateLine(answer({ state: "invalid", error: "missing_files", folder: "/m" }), t).kind, "invalid");
check("invalid's sentence is the refusal's", stateLine(answer({ state: "invalid", error: "missing_files" }), t).text.includes("model.safetensors and config.json"));
eq("not set says nothing more", stateLine(answer(), t).text, "");
// Weights of another size than config.json names: the two files disagree, and
// config.json itself is a published model, so the sentence must not blame it.
eq("a mismatch is its own refusal", refusalCode({ code: "weights_mismatch" }), "weights_mismatch");
check("a mismatch names both files", /config\.json/.test(errorText("weights_mismatch", t)) && /model\.safetensors/.test(errorText("weights_mismatch", t)));
check("a mismatch is not the bad config sentence", errorText("weights_mismatch", t) !== errorText("bad_config", t));
eq("a kept folder with mismatched weights says so", stateLine(answer({ state: "invalid", error: "weights_mismatch" }), t).text, errorText("weights_mismatch", t));
eq("on the computer itself, no limit is said", whereLine(answer(), t), "");
eq("from another device, where the folder must be", whereLine(answer({ anywhere: false }), t), "From another device, only a folder inside /data/models/muscriptor can be chosen.");
eq("the placeholder suggests the models folder", placeholder(answer(), t), "For example /data/models/muscriptor");
eq("a size's name", sizeName("large", t), "large");
eq("a size it does not know has none", sizeName("huge", t), "");

// ─── The terms, in every language ───
const en = TRANSLATIONS.en;
const terms = TERMS_KEYS.map((k) => en[k]).join(" ");
check("the terms name the licence", terms.includes("CC BY-NC 4.0") && terms.includes("non-commercial"));
check("research first, by Kyutai and Mirelo", terms.includes("primarily for research") && terms.includes("Kyutai and Mirelo"));
check("the rights to the music", terms.includes("rights to the music"));
check("StemDeck does not supply them", terms.includes("does not supply these weights"));
check("the paper is credited", terms.includes("Rouard et al. 2026") && terms.includes("arXiv 2607.08168"));
const KEYS = [
  ...TERMS_KEYS,
  ...ERRORS.map((c) => `settings.models.muscriptor.error.${c}`),
  ...SIZES.map((s) => `settings.models.muscriptor.size.${s}`),
  "settings.models.muscriptor.folder.label",
  "settings.models.muscriptor.folder.placeholder",
  "settings.models.muscriptor.folder.choose",
  "settings.models.muscriptor.accept",
  "settings.models.muscriptor.use",
  "settings.models.muscriptor.forget",
  "settings.models.muscriptor.ready",
  "settings.models.muscriptor.otherDevice",
  "settings.models.muscriptor.forgotten",
  "settings.models.muscriptor.pickerFailed",
  "settings.models.purpose.midiUser",
  "settings.models.state.notSet",
  "settings.models.state.invalid",
  "help.set.muscriptorFolder",
  "help.set.muscriptorChoose",
  "help.set.muscriptorAccept",
  "help.set.muscriptorUse",
  "help.set.muscriptorForget",
];
for (const lang of ["en", "pl", "ja", "zh-Hans", "de", "fr", "es", "pt", "id", "ko"]) {
  const table = TRANSLATIONS[lang];
  const missing = KEYS.filter((k) => typeof table[k] !== "string" || !table[k]);
  check(`${lang} has every MuScriptor string`, missing.length === 0, missing.join(", "));
  check(`${lang} has no em dash in them`, KEYS.every((k) => !(table[k] || "").includes(String.fromCodePoint(0x2014))));
  // The licence, the paper and the sizes stay as published in every language
  // (the unit is the language's own: French writes "412 Mo").
  const said = TERMS_KEYS.map((k) => table[k] || "").join(" ");
  check(`${lang} keeps the licence, the paper and the sizes`, said.includes("CC BY-NC 4.0") && said.includes("2607.08168") && said.includes("412 M"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
