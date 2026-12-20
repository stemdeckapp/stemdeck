// DeFormer, whose weights the person brings: the pure part of its Settings.
// No DOM, so tests/js/deformer-view.test.mjs runs it in node.
// deformerSetup.js draws the setup panel inside DeFormer's row of Settings,
// Models (modelsSettings.js); separationSettings.js draws "Use DeFormer for
// all stems" and its note in Settings, Separation.
//
// Server (app/api/config.py):
//   GET    /api/models/deformer  { folder, state: not_set | ready | invalid,
//          error: null | missing_files | unknown_weights, terms_accepted,
//          installable, models: { deformer_m: { file, size, ready }, deformer_s },
//          suggested_folder, anywhere }
//   POST   /api/models/deformer  { folder, accept_terms: true } -> the same,
//          or a refusal { detail, code }
//   DELETE /api/models/deformer  -> the same (the files stay)
// GET /api/models lists DeFormer-M and DeFormer-S as two separation entries;
// the Models tab folds them into one "DeFormer" row (foldEntries). The
// settings answer's stem_model_catalog lists both with "brought": true and
// "available" true only once their file is checked and the terms accepted.

import { CHOICE_STEMS } from "./stemModelsView.js";
import { canSave, folderValue, saveBody, MAX_FOLDER_CHARS } from "./muscriptorView.js";
import { formatSize } from "./myModelsView.js";

export { canSave, folderValue, saveBody, MAX_FOLDER_CHARS };

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The two DeFormers, the larger first: "Use DeFormer for all stems" picks the first one ready. */
export const DEFORMER_IDS = Object.freeze(["deformer_m", "deformer_s"]);
/** The id of the one row the Models tab draws for both. */
export const DEFORMER_ROW_ID = "deformer";
/** Said on the Settings dialog after the folder or the terms changed, so
 *  Separation reads the settings again (a DeFormer became usable or not). */
export const DEFORMER_CHANGED_EVENT = "stemdeck:deformer-changed";

export const STATES = Object.freeze(["not_set", "ready", "invalid"]);
/** The refusals a save can answer with, each with its sentence
 *  (settings.models.deformer.error.<code>); anything else is "failed". */
export const ERRORS = Object.freeze([
  "terms", "outside", "network", "not_a_folder", "missing_files", "unknown_weights", "failed",
]);
/** The terms, in the order the row says them (settings.models.deformer.terms.*). */
export const TERMS_KEYS = Object.freeze([
  "settings.models.deformer.terms.licence",
  "settings.models.deformer.terms.notSupplied",
  "settings.models.deformer.terms.credit",
]);

/** Whether an answer is the server's DeFormer state. */
export function isSetupAnswer(d) {
  return isObj(d) && STATES.includes(d.state) && typeof d.terms_accepted === "boolean";
}

/** The code of a refused save: the body's own when it is one of ERRORS, else "failed". */
export function refusalCode(body) {
  const code = isObj(body) && typeof body.code === "string" ? body.code : "";
  return ERRORS.includes(code) ? code : "failed";
}

/** The sentence for a refusal code. */
export function errorText(code, t) {
  return t(`settings.models.deformer.error.${ERRORS.includes(code) ? code : "failed"}`);
}

/**
 * What the panel says of the state, as { kind, text }: kind ready | invalid |
 * not_set. An install that cannot run DeFormer says so first: a folder set
 * there helps no stem.
 */
export function stateLine(d, t) {
  if (!isSetupAnswer(d)) return { kind: "not_set", text: "" };
  if (d.installable === false) return { kind: "invalid", text: t("settings.models.deformer.cannotRun") };
  if (d.state === "ready") return { kind: "ready", text: t("settings.models.deformer.ready") };
  if (d.state === "invalid") return { kind: "invalid", text: errorText(refusalCode({ code: d.error }), t) };
  return { kind: "not_set", text: "" };
}

/**
 * One line per weights file while a folder is set, in DEFORMER_IDS order:
 *   { id, ready, text }   "deformer_m.pt (610 MB): checked and ready"
 * None without a folder: there is nothing to say of a file not looked for.
 */
export function fileLines(d, t, locale) {
  if (!isSetupAnswer(d) || !d.folder || !isObj(d.models)) return [];
  const out = [];
  for (const id of DEFORMER_IDS) {
    const m = d.models[id];
    if (!isObj(m) || typeof m.file !== "string" || !m.file) continue;
    const vars = { file: m.file, size: formatSize(m.size, t, locale) };
    out.push({
      id,
      ready: m.ready === true,
      text: t(m.ready === true ? "settings.models.deformer.file.ready" : "settings.models.deformer.file.missing", vars),
    });
  }
  return out;
}

/** The line that says where another device may put the folder, or "" on the computer itself. */
export function whereLine(d, t) {
  if (!isSetupAnswer(d) || d.anywhere !== false) return "";
  const path = typeof d.suggested_folder === "string" ? d.suggested_folder : "";
  return path ? t("settings.models.deformer.otherDevice", { path }) : "";
}

/** The folder field's placeholder: the suggested folder, as an example. */
export function placeholder(d, t) {
  const path = isSetupAnswer(d) && typeof d.suggested_folder === "string" ? d.suggested_folder : "";
  return path ? t("settings.models.deformer.folder.placeholder", { path }) : "";
}

// ── Settings, Models: the one row for both ──

/** Whether a GET /api/models entry is one of the DeFormers. */
export function isDeformerEntry(m) {
  return isObj(m) && DEFORMER_IDS.includes(m.id);
}

/**
 * The entries with the DeFormers folded into one row, where the first of them
 * was. The row's state: "ready" when either file is checked (with the terms
 * accepted), "invalid" when a file in the folder is not the checked one,
 * else "not_set"; available when this install could run either.
 */
export function foldEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const members = list.filter(isDeformerEntry);
  if (!members.length) return list;
  const first = members[0];
  const state = members.some((m) => m.state === "downloaded") ? "ready"
    : members.some((m) => m.state === "invalid") ? "invalid" : "not_set";
  const row = {
    id: DEFORMER_ROW_ID,
    group: first.group,
    use: "deformer",
    name: "DeFormer",
    ids: members.map((m) => m.id),
    stems: first.stems,
    license: first.license,
    source: first.source,
    state,
    size_bytes: null,
    download_bytes: null,
    available: members.some((m) => m.available !== false),
    downloadable: false,
  };
  const out = [];
  for (const m of list) {
    if (m === first) out.push(row);
    else if (!isDeformerEntry(m)) out.push(m);
  }
  return out;
}

/** The badge of the folded row: { state, text }. */
export function badgeView(row, t) {
  if (!isObj(row)) return { state: "not_set", text: t("settings.models.state.notSet") };
  if (row.available === false) return { state: "unavailable", text: t("settings.models.state.unavailable") };
  if (row.state === "ready") return { state: "ready", text: t("settings.models.state.ready") };
  if (row.state === "invalid") return { state: "invalid", text: t("settings.models.deformer.state.invalid") };
  return { state: "not_set", text: t("settings.models.state.notSet") };
}

// ── Settings, Separation: what the person lets DeFormer use ──

/** The two memory limits, as the settings answer and POST /api/settings name them. */
export const LIMIT_KINDS = Object.freeze(["vram", "ram"]);
export const limitKey = (kind) => `deformer_${kind}_limit_gb`;

/**
 * One limit's field from a settings answer: { range: [min, max] | null,
 * value: "" (automatic) | "12", text }. No range: this computer has too little
 * memory for the limit, and the field is off.
 */
export function limitView(d, kind, t) {
  const raw = d?.[`deformer_${kind}_limit_range`];
  const range = Array.isArray(raw) && raw.length === 2 && raw.every(Number.isInteger) ? raw : null;
  const saved = d?.[limitKey(kind)];
  return {
    range,
    value: range && Number.isInteger(saved) ? String(saved) : "",
    text: range
      ? t("settings.deformer.limit.desc", { min: range[0], max: range[1] })
      : t("settings.deformer.limit.none"),
  };
}

/** What a typed limit posts: { ok: true, value: number | null (automatic) },
 *  or { ok: false } outside the range or not a whole number. */
export function parseLimit(text, range) {
  const s = String(text ?? "").trim();
  if (!s) return { ok: true, value: null };
  if (!range || !/^\d+$/.test(s)) return { ok: false };
  const value = Number(s);
  return value >= range[0] && value <= range[1] ? { ok: true, value } : { ok: false };
}

// ── Settings, Separation: "Use DeFormer for all stems" ──

const catalogModels = (d) => (isObj(d?.stem_model_catalog?.models) ? d.stem_model_catalog.models : {});

/** Whether a model id is a DeFormer: the catalog's engine when it sends one. */
export function isDeformerId(d, id) {
  const m = catalogModels(d)[id];
  if (typeof m?.engine === "string") return m.engine === "deformer";
  return DEFORMER_IDS.includes(id);
}

/** The DeFormers this server's catalog lists, in DEFORMER_IDS order. */
export function deformerIdsIn(d) {
  const models = catalogModels(d);
  return DEFORMER_IDS.filter((id) => isObj(models[id]));
}

/** The DeFormer "Use DeFormer for all stems" writes: M when ready and it fits
 *  this computer, else S, else null. */
export function readyChoice(d) {
  const models = catalogModels(d);
  return deformerIdsIn(d).find((id) => models[id].available === true && models[id].fits !== false) ?? null;
}

/** "all" when every stem with a choice resolves to a DeFormer, "mixed" when
 *  some do, "none" when none does (or the plan is not known). */
export function planKind(d) {
  const plan = isObj(d?.stem_models_resolved) ? d.stem_models_resolved : null;
  if (!plan) return "none";
  const n = CHOICE_STEMS.filter((s) => isDeformerId(d, plan[s])).length;
  if (n === 0) return "none";
  return n === CHOICE_STEMS.length ? "all" : "mixed";
}

/** Whether every selectable stem offers a choice (a deployment that pins its
 *  own model fixes every stem: nothing to write). */
function choosable(d) {
  const stems = Array.isArray(d?.stem_model_catalog?.stems) ? d.stem_model_catalog.stems : [];
  return CHOICE_STEMS.every((s) => stems.some((e) => isObj(e) && e.stem === s && Array.isArray(e.choices) && e.choices.length));
}

/**
 * What the button and its note show, from a settings answer:
 *   { shown: false }                          no DeFormer on this server, or no choice to make
 *   { shown: true, disabled: true, id: null, note }   none ready, or none fits this
 *                                              computer's memory: the note says why
 *   { shown: true, disabled: false, id, note }        id is the DeFormer it writes;
 *                                              note is the mixed-plan note, the
 *                                              "set up but not used" hint, or null
 * note is { kind: reason | mixed | unused, text }.
 */
export function allStemsView(d, t) {
  if (!deformerIdsIn(d).length || !choosable(d)) return { shown: false };
  const id = readyChoice(d);
  if (!id) {
    const models = catalogModels(d);
    const cannot = deformerIdsIn(d).every((m) => models[m].installable === false);
    const tooBig = deformerIdsIn(d).every((m) => models[m].fits === false);
    const key = cannot ? "deformerCannotRun" : tooBig ? "deformerNoFit" : "deformerNotSetUp";
    return {
      shown: true,
      disabled: true,
      id: null,
      note: { kind: "reason", text: t(`settings.stemModels.${key}`) },
    };
  }
  const kind = planKind(d);
  const note = kind === "mixed" ? { kind: "mixed", text: t("settings.stemModels.deformerMixed") }
    : kind === "none" ? { kind: "unused", text: t("settings.stemModels.deformerUnused") }
      : null;
  return { shown: true, disabled: false, id, note };
}

/** The POST /api/settings body that puts every stem with a choice on `id`. */
export function allStemsPatch(id) {
  return { stem_models: Object.fromEntries(CHOICE_STEMS.map((s) => [s, id])) };
}
