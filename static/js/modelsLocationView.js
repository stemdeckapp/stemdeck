// Settings > Models > Models location (#1252): what the row says. Pure, so it
// runs without a browser (tests/js/models-location-view.test.mjs); catalog.js
// draws it and asks the backend.
//
// The backend owns every decision (where the models are, whether the row may
// move them, whether a folder is a safe home for them). This side only turns
// its answers into sentences.

import { sizeText } from "./modelsView.js";

// The codes POST /api/settings/models-location refuses with, and the two the
// server answers every write with from the start of a move until the restart
// (refuse_writes_until_restart in app/main.py, app/core/models_location.py).
export const MODELS_BUSY = "models_busy";
export const MODELS_SAME_FOLDER = "models_same_folder";
export const MODELS_BAD_FOLDER = "models_bad_folder";
export const MODELS_NOT_EMPTY = "models_not_empty";
export const MODELS_NOT_WRITABLE = "models_not_writable";
export const MODELS_NO_SPACE = "models_no_space";
export const MODELS_MOVE_FAILED = "models_move_failed";
export const MODELS_NOT_SAVED = "models_not_saved";
export const MODELS_MOVING = "models_moving";
export const MODELS_RESTART_REQUIRED = "models_restart_required";

const CODE_KEYS = {
  [MODELS_BUSY]: "settings.modelsLocation.busy",
  [MODELS_SAME_FOLDER]: "settings.modelsLocation.sameFolder",
  [MODELS_BAD_FOLDER]: "settings.modelsLocation.badFolder",
  [MODELS_NOT_EMPTY]: "settings.modelsLocation.notEmpty",
  [MODELS_NOT_WRITABLE]: "settings.modelsLocation.notWritable",
  [MODELS_MOVE_FAILED]: "settings.modelsLocation.moveFailed",
  [MODELS_NOT_SAVED]: "settings.modelsLocation.notSaved",
  [MODELS_MOVING]: "settings.modelsLocation.movingRefusal",
  [MODELS_RESTART_REQUIRED]: "settings.modelsLocation.restartNote",
};

/** The codes this module has a sentence for. */
export const MODELS_CODES = Object.freeze([...Object.keys(CODE_KEYS), MODELS_NO_SPACE]);

/**
 * The translated sentence for a models-location code, or "" for any other
 * body. Not enough space names both sizes when the body has them.
 */
export function modelsCodeMessage(data, t, locale) {
  const code = data?.code;
  if (code === MODELS_NO_SPACE) {
    // Both sizes or neither: "needs 2 GB, and is free" reads as nonsense.
    const needed = sizeText(data?.needed_bytes, t, locale);
    const free = sizeText(data?.free_bytes, t, locale);
    if (!needed || !free) return t("settings.modelsLocation.noSpaceShort");
    return t("settings.modelsLocation.noSpace", { needed, free });
  }
  const key = typeof code === "string" && Object.hasOwn(CODE_KEYS, code) ? CODE_KEYS[code] : "";
  return key ? t(key) : "";
}

/** Whether the GET answer is one this side can draw. */
export function isLocationAnswer(d) {
  return Boolean(d) && typeof d === "object" && typeof d.path === "string" && d.path !== "";
}

/**
 * What the row says under the path after reading GET: the restart notice
 * once a move is done, the chosen folder that is not there, or nothing.
 *   { text, kind }  kind is "ok", "error" or ""
 */
export function locationNote(d, t) {
  if (!isLocationAnswer(d)) return { text: "", kind: "" };
  if (d.restart_required) return { text: t("settings.modelsLocation.restartNote"), kind: "ok" };
  if (typeof d.missing === "string" && d.missing) {
    return { text: t("settings.modelsLocation.missing", { path: d.missing }), kind: "error" };
  }
  if (d.moving) return { text: t("settings.modelsLocation.moving"), kind: "" };
  return { text: "", kind: "" };
}

/** The size beside the path; "" when there is nothing in the folder yet. */
export function locationSize(d, t, locale) {
  return sizeText(d?.bytes, t, locale) ?? "";
}

/**
 * What the row says after a move the backend accepted: moved, the old files
 * it could not remove when there are any, and the restart.
 *   { text, kind }
 */
export function movedNote(body, t) {
  const kept = body?.kept;
  const parts = [t("settings.modelsLocation.movedOk")];
  if (Number.isInteger(kept) && kept > 0) parts.push(t("settings.modelsLocation.movedKept", { count: kept }));
  parts.push(t("settings.modelsLocation.restartNote"));
  return { text: parts.join(" "), kind: "ok" };
}

/**
 * What the row says after a refused move: the sentence for its code, else the
 * server's own words, else the general one.
 */
export function refusedNote(body, t, locale) {
  const known = modelsCodeMessage(body, t, locale);
  if (known) return { text: known, kind: "error" };
  const detail = typeof body?.detail === "string" ? body.detail.trim() : "";
  return { text: detail || t("settings.modelsLocation.moveFailed"), kind: "error" };
}
