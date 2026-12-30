// Quantize to grid (#1423): the page's pure rules. No DOM and no network, so
// node tests can run them (tests/js/quantize-math.test.mjs).
//
// The server decides everything about a song (app/api/quantize.py, the
// tempo map in app/core/tempo_map.py). This file only turns its answers into
// words: which i18n key a refusal uses, what the plan lines say, and whether
// the Quantize button is offered at all.

import { formatBpm } from "./beatgridMath.js";

/** Every code the server refuses with, each with its own sentence
 *  (quantize.refuse.<code> in i18n.js). */
export const REFUSAL_CODES = [
  "no_grid", "bad_grid", "too_few_beats", "irregular", "bad_tempo", "bad_duration",
  "ratio", "is_copy", "no_stems", "not_done", "trashed", "busy", "render_busy",
  "quantize_busy", "disk",
];

/**
 * The code in a failed answer: the plan and request routes put it in
 * detail.code, the 409 a running copy gives to every other action puts it at
 * the top (app/main.py), and a full disk is 507 either way.
 */
export function refusalCode(status, body) {
  const detail = body && typeof body === "object" ? body.detail : null;
  const code = (detail && typeof detail === "object" && !Array.isArray(detail) ? detail.code : null)
    ?? (body && typeof body.code === "string" ? body.code : null);
  if (typeof code === "string" && REFUSAL_CODES.includes(code)) return code;
  if (status === 507) return "disk";
  return null;
}

/** The i18n key that says why a copy was refused. A code this page does not
 *  know yet gets the general sentence, never raw server text. */
export function refusalKey(code) {
  return REFUSAL_CODES.includes(code) ? `quantize.refuse.${code}` : "quantize.refuse.other";
}

/**
 * What a refusal's sentence needs filled in. `ratio` says where: the first
 * bad stretch's bar, and how many other places there are.
 */
export function refusalVars(body, bpm) {
  const detail = body?.detail;
  const info = detail && typeof detail === "object" ? detail.details : null;
  const regions = Array.isArray(info?.regions) ? info.regions : [];
  const vars = {
    min: info?.min_ratio ?? 0.9,
    max: info?.max_ratio ?? 1.1,
    needed: info?.needed ?? "",
    beats: info?.beats ?? "",
  };
  if (regions.length) {
    vars.bar = regions[0].bar;
    vars.more = regions.length - 1;
  } else {
    vars.bar = "";
    vars.more = 0;
  }
  if (Number.isFinite(bpm)) vars.bpm = formatBpm(bpm);
  return vars;
}

/** Whether a ratio of 1 means no change: "96.0%" for 0.96. */
export function percent(ratio) {
  if (!Number.isFinite(ratio)) return "";
  return `${(ratio * 100).toFixed(1)}%`;
}

/** Seconds as { minutes, seconds }, rounded up to a whole second (an estimate
 *  is never shown shorter than it is). */
export function splitDuration(seconds) {
  const total = Math.max(1, Math.ceil(Number.isFinite(seconds) ? seconds : 0));
  return { minutes: Math.floor(total / 60), seconds: total % 60 };
}

/** The i18n key and variables for an estimated time. */
export function durationText(seconds) {
  const { minutes, seconds: s } = splitDuration(seconds);
  return minutes > 0
    ? { key: "quantize.time.minSec", vars: { m: minutes, s } }
    : { key: "quantize.time.sec", vars: { s } };
}

/** A size in bytes as MB or GB with one decimal over a gigabyte. */
export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${Math.max(1, Math.round(mb))} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

/**
 * The lines of the plan the dialog shows, in order, as { key, vars } pairs for
 * t(). `tail` is separate (it is a plural) and `diskShort` replaces `disk`
 * when the copy would not fit.
 */
export function planLines(plan) {
  const lines = [
    { id: "stretch", key: "quantize.stretch", vars: { min: percent(plan.min_ratio), max: percent(plan.max_ratio) } },
    { id: "residual", key: "quantize.residual", vars: { ms: Number(plan.max_residual_ms).toFixed(2) } },
    { id: "move", key: "quantize.maxMove", vars: { ms: Math.round(plan.max_move_ms) } },
    { id: "time", ...durationText(plan.seconds_estimate) },
    {
      id: "disk",
      key: plan.disk_ok ? "quantize.disk" : "quantize.diskShort",
      vars: { need: formatSize(plan.bytes_needed), free: formatSize(plan.bytes_free) },
    },
  ];
  if (plan.lossy) {
    lines.push({ id: "lossy", key: "quantize.lossy", vars: { format: String(plan.stem_format || "").toUpperCase() } });
  }
  return lines;
}

/** The tail the plan left alone, or null: how many beats and from where. */
export function tailNote(plan) {
  const tail = plan?.tail_ignored;
  if (!tail || !Number.isFinite(tail.beats) || tail.beats < 1) return null;
  return { count: tail.beats, vars: { count: tail.beats, bar: tail.bar, seconds: Math.round(tail.from_seconds) } };
}

/**
 * Whether the Quantize button is offered: the song has a grid and is not a
 * copy itself (a copy of a copy is refused by the server, so the button never
 * asks).
 */
export function canQuantize({ hasGrid, derivedFrom } = {}) {
  return Boolean(hasGrid) && !derivedFrom;
}

/** The tempo a copy was made at, for its library row ("98 BPM"), or "". */
export function copyTempo(derivedFrom) {
  const bpm = derivedFrom?.tempo_bpm;
  return Number.isFinite(bpm) ? formatBpm(bpm) : "";
}

/**
 * The copies of a song, oldest first, from the library's tracks: those whose
 * link points at it. A copy whose original is not in the library has no
 * parent row to sit under, so it is drawn on its own (see `isNestedCopy`).
 */
export function copiesOf(parentId, tracks) {
  return Object.values(tracks)
    .filter((tr) => tr?.derivedFrom?.job_id === parentId)
    .sort((a, b) => (a.derivedFrom.made_at ?? 0) - (b.derivedFrom.made_at ?? 0));
}

/** Whether a copy is drawn under its original instead of in the list: its
 *  original is in the library and not in the Trash. */
export function isNestedCopy(track, tracks, trashedIds = new Set()) {
  const parent = track?.derivedFrom?.job_id;
  return Boolean(parent) && Boolean(tracks[parent]) && !trashedIds.has(parent) && !trashedIds.has(track.id);
}
