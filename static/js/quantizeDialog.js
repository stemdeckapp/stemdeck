// Quantize to grid (#1423): the dialog that shows what a copy would do and
// starts it.
//
// Opened from the Quantize button of the grid editor (beatgridUi.js). It asks
// the server for the plan (GET /api/jobs/{id}/quantize/plan?bpm=), shows the
// target tempo (editable), how far the music is stretched, how well the beats
// land, the time and disk the copy takes, and any beats left alone at the end
// of the song. Make copy sends POST /api/jobs/{id}/quantize; the answer (202)
// becomes a row under the song in the library and an entry in the Queue.
//
// The server decides everything. A refusal comes back as a code and this file
// only says it in the page's language (quantizeMath.js, quantize.refuse.*).
// Nothing about the song is changed here: the copy is a new song.

import { t, plural, onLanguageChange } from "./i18n.js";
import { keepTabInside } from "./dialogFocus.js";
import { formatBpm, parseBpm } from "./beatgridMath.js";
import { getCurrentTrackInfo, addQuantizedCopy } from "./catalog.js";
import { showError } from "./job.js";
import {
  planLines, refusalCode, refusalKey, refusalVars, tailNote,
} from "./quantizeMath.js";

const TEMPO_DEBOUNCE_MS = 400;

let _jobId = null;
let _opener = null;
let _plan = null;        // the last plan the server answered, or null
let _refusal = null;     // { code, body, bpm } of the last refusal, or null
let _bpm = null;         // the tempo the shown plan is for
let _timer = 0;
let _ask = 0;            // counts plan requests, so a late answer is ignored
let _starting = false;

const el = (id) => document.getElementById(id);

function dialog() {
  return el("quantizeDialog");
}

export function isQuantizeDialogOpen() {
  return !!dialog() && !dialog().classList.contains("hidden");
}

// ─── drawing ────────────────────────────────────────────────

function setMessage(text, error = false) {
  const m = el("quantizeMessage");
  if (!m) return;
  m.textContent = text;
  m.classList.toggle("error", error);
}

/** Draw what is known: the plan, or the refusal, or the wait. Run again on a
 *  language change, so the words follow. */
function render() {
  const list = el("quantizePlan");
  const tail = el("quantizeTail");
  const start = el("quantizeStart");
  if (!list || !tail || !start) return;
  list.textContent = "";
  tail.textContent = "";

  if (_refusal) {
    setMessage(t(refusalKey(_refusal.code), refusalVars(_refusal.body, _refusal.bpm)), true);
    start.disabled = true;
    return;
  }
  if (!_plan) {
    setMessage(t("quantize.checking"));
    start.disabled = true;
    return;
  }
  setMessage("");
  for (const line of planLines(_plan)) {
    const li = document.createElement("li");
    li.dataset.line = line.id;
    li.textContent = t(line.key, line.vars);
    if (line.id === "disk" && !_plan.disk_ok) li.classList.add("warn");
    list.append(li);
  }
  const note = tailNote(_plan);
  if (note) tail.textContent = plural("quantize.tail", note.count, note.vars);
  start.disabled = _starting || !_plan.disk_ok;
}

// ─── the plan ───────────────────────────────────────────────

async function fetchPlan(bpm) {
  const ask = ++_ask;
  const query = bpm == null ? "" : `?bpm=${encodeURIComponent(bpm)}`;
  _plan = null;
  _refusal = null;
  render();
  let res;
  let body = null;
  try {
    res = await fetch(`/api/jobs/${encodeURIComponent(_jobId)}/quantize/plan${query}`, { cache: "no-store" });
    body = await res.json().catch(() => null);
  } catch (e) {
    console.warn("[quantize] plan request failed:", e);
    if (ask !== _ask) return;
    _refusal = { code: null, body: null, bpm };
    render();
    return;
  }
  if (ask !== _ask) return; // a newer tempo was asked for meanwhile
  if (!res.ok) {
    _refusal = { code: refusalCode(res.status, body), body, bpm };
    render();
    return;
  }
  _plan = body;
  _bpm = Number(body.target_bpm);
  const input = el("quantizeTempo");
  // The box shows the tempo the plan is for, unless the person is still typing.
  if (input && document.activeElement !== input) input.value = formatBpm(_bpm);
  else if (input && bpm == null) input.value = formatBpm(_bpm);
  render();
}

function onTempoEdited() {
  const input = el("quantizeTempo");
  if (!input) return;
  clearTimeout(_timer);
  const bpm = parseBpm(input.value.trim());
  if (bpm === null) {
    _ask++;
    _plan = null;
    _refusal = { code: "bad_tempo", body: null, bpm: null };
    render();
    return;
  }
  _timer = setTimeout(() => fetchPlan(bpm), TEMPO_DEBOUNCE_MS);
}

// ─── start ──────────────────────────────────────────────────

async function start() {
  if (_starting || !_plan || !_jobId) return;
  const jobId = _jobId;
  const bpm = _bpm;
  _starting = true;
  render();
  setMessage(t("quantize.starting"));
  let res;
  let body = null;
  try {
    res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/quantize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bpm }),
    });
    body = await res.json().catch(() => null);
  } catch (e) {
    console.warn("[quantize] request failed:", e);
    _starting = false;
    _plan = null;
    _refusal = { code: null, body: null, bpm };
    render();
    return;
  }
  _starting = false;
  if (res.status === 202 && body?.job_id) {
    close();
    addQuantizedCopy(body);
    return;
  }
  _plan = null;
  _refusal = { code: refusalCode(res.status, body), body, bpm };
  render();
}

// ─── open and close ─────────────────────────────────────────

export function closeQuantizeDialog() {
  close();
}

function close() {
  clearTimeout(_timer);
  _ask++;
  const d = dialog();
  if (!d) return;
  d.classList.add("hidden");
  _jobId = null;
  _plan = null;
  _refusal = null;
  if (_opener?.isConnected) _opener.focus();
  _opener = null;
}

/** Open the dialog for the song that is open in the studio. */
export function openQuantizeDialog() {
  const info = getCurrentTrackInfo();
  const d = dialog();
  if (!d || !info?.id) return;
  if (info.derivedFrom) {
    showError(t("quantize.refuse.is_copy"));
    return;
  }
  _opener = document.activeElement;
  _jobId = info.id;
  _starting = false;
  const input = el("quantizeTempo");
  if (input) input.value = "";
  d.classList.remove("hidden");
  el("quantizeClose")?.focus();
  fetchPlan(null);
}

export function wireQuantizeDialog() {
  const d = dialog();
  if (!d) return;
  el("quantizeClose")?.addEventListener("click", close);
  el("quantizeCancel")?.addEventListener("click", close);
  el("quantizeStart")?.addEventListener("click", start);
  d.addEventListener("mousedown", (e) => { if (e.target === d) close(); });
  d.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    keepTabInside(d, e);
  });
  const input = el("quantizeTempo");
  input?.addEventListener("input", onTempoEdited);
  input?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    clearTimeout(_timer);
    const bpm = parseBpm(input.value.trim());
    if (bpm !== null) fetchPlan(bpm);
  });
  onLanguageChange(() => { if (isQuantizeDialogOpen()) render(); });
}
