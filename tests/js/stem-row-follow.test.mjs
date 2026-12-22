// The Extract row follows Settings: a settings answer that can change the stem
// set the server offers makes the row read /api/config again, even when the
// resolved plan stayed as it was.
//
// Seen in the 0.23.0 build: choosing DeFormer for a stem on a computer it does
// not fit leaves stem_models_resolved as it was, so the row kept the plain
// six and never showed the greyed parts with their reason. The same went for
// accepting the terms, setting the folder and a memory limit.
//
// Run:  node tests/js/stem-row-follow.test.mjs

// stemRowView.js imports modules that touch the page at load.
globalThis.document = {
  addEventListener() {},
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  documentElement: { lang: "en", style: {} },
  createElement: () => ({}),
  readyState: "complete",
};
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {} };

let configReads = 0;
globalThis.fetch = async (url) => {
  if (String(url).startsWith("/api/config")) configReads++;
  return { ok: true, json: async () => ({ stem_names: ["vocals", "drums", "bass", "guitar", "piano", "other"] }) };
};

const { followSettings } = await import("../../static/js/stemRowView.js");
const { decidesStemSet } = await import("../../static/js/stemRow.js");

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
const settle = () => new Promise((r) => setTimeout(r, 0));
const reads = async (detail) => {
  const before = configReads;
  followSettings(detail);
  await settle();
  return configReads - before;
};

const PLAN = { vocals: "htdemucs_6s", drums: "htdemucs_6s", bass: "htdemucs_6s", guitar: "htdemucs_6s", piano: "htdemucs_6s" };
const answer = (over = {}) => ({ stem_models: {}, stem_models_resolved: PLAN, demucs_device_resolved: "cuda", ...over });

check("the first stem answer reads the config", (await reads(answer())) === 1);
check(
  "DeFormer chosen but not fitting (same resolved plan) reads the config again",
  (await reads(answer({ stem_models: { vocals: "deformer_m" } }))) === 1,
);
check(
  "the terms accepted (same plan, same choice) reads the config again",
  (await reads(answer({ stem_models: { vocals: "deformer_m" }, stem_model_catalog: { models: { deformer_m: { terms_accepted: true } } } }))) === 1,
);
check("a memory limit changed reads the config again", (await reads(answer({ deformer_vram_limit_gb: 12 }))) === 1);
check("an answer about the transcription alone does not", (await reads({ transcribe_lyrics: "auto" })) === 0);
check("no detail reads the config", (await reads(undefined)) === 1);

check("decidesStemSet: stem choices", decidesStemSet({ stem_models: {} }));
check("decidesStemSet: the device", decidesStemSet({ demucs_device: "cpu" }));
check("decidesStemSet: DeFormer's terms", decidesStemSet({ deformer_terms: true }));
check("decidesStemSet: the theme is not", !decidesStemSet({ theme: "dark" }));
check("decidesStemSet: not an object is not", !decidesStemSet(null) && !decidesStemSet("x"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
