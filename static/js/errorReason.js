// Words a person can read for a failed request or a thrown value.
//
// `new Error(data.detail || res.statusText)` gave an empty message when the
// server's detail was missing or not a string (FastAPI's validation errors are
// a list, and `new Error([])` is "") and the status line had no reason phrase
// (HTTP/2 and HTTP/3 never send one). A rejected fetch can carry no message
// either. Each of those showed "Failed to restore track:" with nothing after it.

import { getLanguage, t } from "./i18n.js";
import { modelsCodeMessage } from "./modelsLocationView.js";

// The server's code for a write it refuses after the stems folder moved and
// before the restart (refuse_writes_until_restart in app/main.py).
export const RESTART_REQUIRED = "restart_required";
// The server's code for a delete, a library move or a reset it refuses while a
// stem fill or a vocal split runs (refuse_while_busy in app/main.py).
export const JOB_BUSY = "job_busy";
// The server's code for search, a preview, a link import or a playlist it
// refuses while online sources are off in Settings, Experimental
// (refuse_online_sources_off in app/main.py, #1089).
export const ONLINE_SOURCES_OFF = "online_sources_off";
// The cause a link job carries when its turn came while online sources were
// off: it is then "stopped", not failed, and waits for Extract
// (_wait_for_online_sources in app/pipeline/runner.py).
export const ONLINE_SOURCES_OFF_CAUSE = "online-sources-off";
// The server's code for a stems move whose songs moved and whose library list
// could not follow them yet; the same move, asked again, finishes it
// (finish_stems_location in app/main.py, #1167).
export const STORE_NOT_MOVED = "store_not_moved";
// The server's code for a write it refuses while a stems move that started,
// this run or before the last quit, waits to be finished (#1167 review).
export const MOVE_UNFINISHED = "move_unfinished";
// The server's code for a stems move asked for while the last move's cleanup
// still removes the originals it copied (run_cleanup, #1167 review).
export const MOVE_CLEANUP_RUNNING = "move_cleanup_running";
// The server's code for a cancel it refuses because songs have already left
// the old folder; the body names both folders (cancel_stems_location).
export const MOVE_SPLIT = "move_split";
// The server's codes for a move target that is the current stems folder, or
// one inside or around it, under another name, and for one that cannot be
// told apart from it (validate_target in app/core/stems_location.py).
export const MOVE_SAME_FOLDER = "move_same_folder";
export const MOVE_FOLDER_UNKNOWN = "move_folder_unknown";
// The server's code for a cancel it refuses because the new folder is there
// and cannot be listed; the body names both folders (cancel_stems_location).
export const MOVE_TARGET_UNREADABLE = "move_target_unreadable";

/** The translated sentence for a code this side knows, or "". */
export function codeMessage(data) {
  if (data?.code === RESTART_REQUIRED) return t("settings.stemsLocation.restartToSave");
  if (data?.code === JOB_BUSY) return t("library.songBusy");
  if (data?.code === ONLINE_SOURCES_OFF) return t("onlineSources.off");
  if (data?.code === STORE_NOT_MOVED) return t("settings.stemsLocation.storeNotMoved");
  if (data?.code === MOVE_UNFINISHED) return t("settings.stemsLocation.moveUnfinished");
  if (data?.code === MOVE_CLEANUP_RUNNING) return t("settings.stemsLocation.cleanupRunning");
  if (data?.code === MOVE_SPLIT) {
    return t("settings.stemsLocation.moveSplit", { source: data.source ?? "", target: data.target ?? "" });
  }
  if (data?.code === MOVE_SAME_FOLDER) return t("settings.stemsLocation.sameFolder");
  if (data?.code === MOVE_FOLDER_UNKNOWN) return t("settings.stemsLocation.folderUnknown");
  if (data?.code === MOVE_TARGET_UNREADABLE) {
    return t("settings.stemsLocation.targetUnreadable", { source: data.source ?? "", target: data.target ?? "" });
  }
  // A models folder move and the restart after it (#1252): every write is
  // refused meanwhile, so any caller of this says why.
  return modelsCodeMessage(data, t, getLanguage());
}

/**
 * The reason a non-ok response gives: the translated sentence for a code this
 * side knows, its string `detail`, the `msg` of each entry of a list `detail`,
 * then the status text, then "HTTP <code>". Empty only when there is no
 * response at all.
 */
export function responseErrorMessage(res, data) {
  const known = codeMessage(data);
  if (known) return known;
  const detail = data?.detail;
  if (typeof detail === "string" && detail.trim()) return detail.trim();
  if (Array.isArray(detail)) {
    const parts = detail
      .map((entry) => (typeof entry === "string" ? entry : entry?.msg))
      .filter((msg) => typeof msg === "string" && msg.trim())
      .map((msg) => msg.trim());
    if (parts.length) return parts.join("; ");
  }
  const statusText = typeof res?.statusText === "string" ? res.statusText.trim() : "";
  if (statusText) return statusText;
  return Number.isInteger(res?.status) && res.status > 0 ? `HTTP ${res.status}` : "";
}

/**
 * The text of a caught value: its message, or "" when there is nothing to
 * show, and the caller then shows a sentence of its own. An exception's name
 * ("TypeError") is not a reason a person can act on, so it is never shown.
 */
export function errorReason(err) {
  if (typeof err === "string") return err.trim();
  return typeof err?.message === "string" ? err.message.trim() : "";
}

// The causes classify_failure gives a failed job (app/pipeline/errors.py), and
// the sentence that says each one with its next step (#175).
const CAUSE_KEYS = {
  [ONLINE_SOURCES_OFF_CAUSE]: "job.cause.onlineSourcesOff",
  "out-of-memory": "job.cause.outOfMemory",
  "unsupported-device": "job.cause.unsupportedDevice",
  "disk-full": "job.cause.diskFull",
  "model-download": "job.cause.modelDownload",
  "source-blocked": "job.cause.sourceBlocked",
  // YouTube turning the connection away (common on a VPN), told apart by
  // whether a cookies file is already set (classify_failure, errors.py).
  "source-bot-check": "job.cause.sourceBotCheck",
  "source-bot-check-cookies": "job.cause.sourceBotCheckCookies",
  "source-network": "job.cause.sourceNetwork",
  "source-unavailable": "job.cause.sourceUnavailable",
  "bad-input": "job.cause.badInput",
  unknown: "job.cause.unknown",
};

/**
 * A failed job's error_detail, "<cause> <dash> <words>" as
 * _quarantine_failed_job in app/pipeline/runner.py writes it, split into the
 * cause and the server's own words, which it has already redacted. A detail
 * that does not start with a known cause has cause "" and is all words.
 */
export function failureCause(detail) {
  const text = typeof detail === "string" ? detail.trim() : "";
  const m = /^([a-z-]+)(?:\s+\S\s+([\s\S]*))?$/.exec(text);
  if (m && Object.prototype.hasOwnProperty.call(CAUSE_KEYS, m[1])) return { cause: m[1], message: (m[2] || "").trim() };
  return { cause: "", message: text };
}

/** Whether a job state is a link stopped because online sources were off. */
export function stoppedForOnlineSources(state) {
  return state?.status === "stopped" && failureCause(state.error_detail).cause === ONLINE_SOURCES_OFF_CAUSE;
}

/**
 * What a failed import says: its cause as a sentence in the chosen language,
 * with the server's words as the detail line under it. An upload adds that
 * the file has to be added again, because there is no link to fetch it from.
 * A failure the pipeline did not classify keeps the server's own message.
 */
export function importFailure(state) {
  const { cause, message } = failureCause(state?.error_detail);
  if (!cause) return { message: state?.error || t("job.audioProcessingFailed"), detail: message };
  const sentence = t(CAUSE_KEYS[cause]);
  return {
    message: String(state.source_url || "").startsWith("local:") ? t("job.uploadFailed", { cause: sentence }) : sentence,
    detail: message,
  };
}
