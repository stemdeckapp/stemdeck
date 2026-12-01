// Settings > Models, MuScriptor: the pure part of setting up the weights a
// person brings. No DOM, so tests/js/muscriptor-view.test.mjs runs it in
// node; muscriptorSetup.js draws it inside MuScriptor's row of the list.
//
// Server (app/api/midi.py):
//   GET    /api/transcribe/muscriptor  { folder, state: not_set | ready | invalid,
//          error, size: small | medium | large | null, model_bytes,
//          terms_accepted, suggested_folder, anywhere }
//   POST   /api/transcribe/muscriptor  { folder, accept_terms: true } -> the same,
//          or a refusal { detail, code }
//   DELETE /api/transcribe/muscriptor  -> the same (the files stay)
// "anywhere" says whether this page may name any folder (it runs on the
// computer StemDeck runs on) or only one inside suggested_folder's parent.

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const STATES = Object.freeze(["not_set", "ready", "invalid"]);
export const SIZES = Object.freeze(["small", "medium", "large"]);
/** The refusals a save can answer with, each with its sentence
 *  (settings.models.muscriptor.error.<code>); anything else is "failed". */
export const ERRORS = Object.freeze([
  "terms", "outside", "network", "not_a_folder", "missing_files", "bad_config", "bad_weights",
  // config.json is a published size, model.safetensors another (or not MuScriptor's).
  "weights_mismatch",
  "failed",
]);
/** The terms, in the order the row says them (settings.models.muscriptor.*). */
export const TERMS_KEYS = Object.freeze([
  "settings.models.muscriptor.terms.licence",
  "settings.models.muscriptor.terms.rights",
  "settings.models.muscriptor.terms.notSupplied",
  "settings.models.muscriptor.terms.credit",
]);
/** The longest folder path the server takes. */
export const MAX_FOLDER_CHARS = 1024;

/** Whether an answer is the server's MuScriptor state. */
export function isSetupAnswer(d) {
  return isObj(d) && STATES.includes(d.state) && typeof d.terms_accepted === "boolean";
}

/** The folder text the person typed, trimmed, or "" when it cannot be sent. */
export function folderValue(text) {
  const v = typeof text === "string" ? text.trim() : "";
  return v && v.length <= MAX_FOLDER_CHARS ? v : "";
}

/** Whether Use this folder can be pressed: a folder named, the terms ticked, nothing on its way. */
export function canSave(text, accepted, busy = false) {
  return !busy && accepted === true && folderValue(text) !== "";
}

/** The code of a refused save: the body's own when it is one of ERRORS, else "failed". */
export function refusalCode(body) {
  const code = isObj(body) && typeof body.code === "string" ? body.code : "";
  return ERRORS.includes(code) ? code : "failed";
}

/** The sentence for a refusal code. */
export function errorText(code, t) {
  return t(`settings.models.muscriptor.error.${ERRORS.includes(code) ? code : "failed"}`);
}

/** The size's name in the page's language. */
export function sizeName(size, t) {
  return SIZES.includes(size) ? t(`settings.models.muscriptor.size.${size}`) : "";
}

/**
 * What the row says of the state, as { kind, text }: kind ready | invalid |
 * not_set. Ready names the size it found; invalid says why the folder no
 * longer works, in the words of a refused save.
 */
export function stateLine(d, t) {
  if (!isSetupAnswer(d)) return { kind: "not_set", text: "" };
  if (d.state === "ready") {
    return { kind: "ready", text: t("settings.models.muscriptor.ready", { size: sizeName(d.size, t) }) };
  }
  if (d.state === "invalid") return { kind: "invalid", text: errorText(refusalCode({ code: d.error }), t) };
  return { kind: "not_set", text: "" };
}

/** The line that says where another device may put the folder, or "" on the computer itself. */
export function whereLine(d, t) {
  if (!isSetupAnswer(d) || d.anywhere !== false) return "";
  const path = typeof d.suggested_folder === "string" ? d.suggested_folder : "";
  return path ? t("settings.models.muscriptor.otherDevice", { path }) : "";
}

/** The folder field's placeholder: the suggested folder, as an example. */
export function placeholder(d, t) {
  const path = isSetupAnswer(d) && typeof d.suggested_folder === "string" ? d.suggested_folder : "";
  return path ? t("settings.models.muscriptor.folder.placeholder", { path }) : "";
}

/** The POST body for a save. */
export function saveBody(text) {
  return { folder: folderValue(text), accept_terms: true };
}
