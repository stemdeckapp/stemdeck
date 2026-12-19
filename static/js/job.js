import {
  form, urlInput, submitBtn, errorEl, jobBox, jobTitleEl, jobStageEl,
  jobDetailEl, jobCancelBtn, progressEl, titleEl, bpmChip, keyChip,
  eventSource, setEventSource, setCurrentJobId,
  foregroundJobId, setForegroundJobId,
  selectedStems, currentJobId,
} from "./state.js";
import { destroyPlayer, wireUpAudio, setWaveformLoading } from "./player.js";
import { prepareLayout, waitForSplit, layoutState } from "./modeStems.js";
import { extractAsVersion } from "./versions.js";
import { showTrackNote } from "./capture/takeLanes.js";
import { notifyFailure, dismissFailuresByJobId } from "./notifications.js";
import { getStagePhrases } from "./phrases.js";
import { getCurrentTrackInfo, findDoneTrackBySource, openTrackInStudio, addTrackToLibrary, setCurrentTrack, updateTrackStatus, applyStemPresenceCards, paintTrackLoudnessNote, libraryAudioTags, libraryArtist, libraryIdentity, libraryWork, paintFinishedTrackNames, armAutoOpen, setTrackVocalSplit, trackSourceUrl } from "./catalog.js";
import { splitReason, splitReasonText, splitNotInThisBuild, noteSplitOutcome, effectiveVocalSplitMode } from "./vocalSplitState.js";
import { reloadKeepingPlace } from "./reloadPlace.js";
import { initSections } from "./sections.js";
import { initTimelineTags } from "./timelineTags.js";
import { importPlaylist, looksLikePlaylist } from "./playlist.js";
import { t } from "./i18n.js";
import { requestStems, stemFields } from "./stemParts.js";
import { formatKey } from "./keyLabel.js";
import { JOB_BUSY, ONLINE_SOURCES_OFF_CAUSE, errorReason, importFailure, responseErrorMessage, stoppedForOnlineSources } from "./errorReason.js";
import { isReimportableSource } from "./utils.js";
import { isOnlineSourcesRefusal, onlineSourcesKnown, setOnlineSourcesState } from "./onlineSources.js";

// Playful stage label rotation (Claude-Code-style flair). The backend
// emits truthful stage strings; we surface them in the small #job-detail
// line so progress is debuggable, while #job-stage rotates whimsy.
const ROTATION_MS = 2500;
let phraseTimerId = null;
let lastStatus = null;
let jobPollTimerId = null;
const renderedJobs = new Set();
const jobSources = new Map();
// The split each job's "done" state started here, by job id. A job's "done"
// state is observed twice when it has both a per-job stream and a queue row
// (a "Sync again" restore): the split is expensive, so it stays a hard
// one-shot, and the second caller gets the first one's result rather than
// the state from before the split.
const splitRuns = new Map();

// Lead + Backing goes with the job (#848): the server keeps it as
// vocal_split_wanted, so the split is still asked for after a reload, a
// restart or from a second window, none of which this page's memory survives.
// Playlist imports do not send it.
function wantsVocalSplit() {
  return selectedStems.has("vocals") && effectiveVocalSplitMode() === "split";
}

// Fires the on-demand vocal split (#275) for a job that was submitted with
// the Extract bar's "Lead + Backing" toggle on, then refreshes the library
// cache (catalog.js's openTrack reads a locally cached stem list, which
// otherwise stays stale after a job's stems change post-completion). Called
// by both completion paths: catalog.js's completeSettledJob (background jobs,
// and every job a reloaded page finds still marked as processing) and
// finishDoneJob below. Returns the job's state after the split (or the
// original state, unchanged, if the split wasn't requested/needed/possible) --
// callers use the return value rather than assuming their own `state` is
// still current.
export async function runVocalSplitIfWanted(state) {
  if (state.status !== "done" || !state.vocal_split_wanted) return state;
  if (splitRuns.has(state.job_id)) return splitRuns.get(state.job_id);
  const hasVocals = (state.stems || []).some((s) => s.name === "vocals");
  if (!hasVocals || state.vocal_split === "done") return state;
  // It already failed where no page was there to say so (a window that was
  // closed, a restart during the split): said now, with Try again.
  if (state.vocal_split === "error") {
    splitRuns.set(state.job_id, Promise.resolve(state));
    reportSplitFailure(state, state.vocal_split_reason);
    return state;
  }
  if (state.job_id === foregroundJobId) setWaveformLoading(true, t("stems.splitRunning"));
  const run = startSplit(state);
  splitRuns.set(state.job_id, run);
  return run;
}

// The split this page runs for each job, only while it runs.
const splitsRunning = new Map();

function startSplit(state) {
  const run = runVocalSplit(state);
  splitsRunning.set(state.job_id, run);
  run.then(() => {
    if (splitsRunning.get(state.job_id) === run) splitsRunning.delete(state.job_id);
  });
  return run;
}

// Songs whose running split this page follows for their lanes.
const splitFollows = new Set();
// Foreground imports whose song finishDoneJob loads once their split ends.
const finishingJobs = new Set();

/**
 * The open song was loaded while its Lead + Backing split runs. When the split
 * ends, the song reloads once with its place kept, if it is still the song
 * open and still shows the split as running: it then has the pair, or the
 * Stems control says why not. A split this page runs is awaited, and reports
 * its own failure; one run elsewhere (this page before a reload, a second
 * window) is polled. The foreground import loads its song itself
 * (finishDoneJob), and a split the Stems control asked for reloads the song
 * itself, after which it no longer shows as running.
 */
export function followVocalSplit(jobId) {
  if (splitFollows.has(jobId)) return;
  splitFollows.add(jobId);
  const run = splitsRunning.get(jobId);
  // Resolves why the split failed, or null.
  const ended = run ? run.then(() => null) : waitForSplit(jobId).then(([, reason]) => reason);
  ended.then((failed) => {
    splitFollows.delete(jobId);
    const shown = layoutState();
    if (shown.jobId !== jobId || shown.splitState !== "running" || finishingJobs.has(jobId)) return;
    if (failed) reportSplitFailure({ job_id: jobId }, failed);
    reloadKeepingPlace(jobId);
  }).catch((err) => console.warn("[job] following the split failed:", err));
}

/**
 * A Lead + Backing split that did not make its stems, said out loud (#832).
 * The song is done and keeps one Vocals stem; this says that, why in one line,
 * and offers Try again, which runs the split on the same song without an
 * import. The card in the notification centre keeps it after the box is
 * closed. A cancel is the person's own doing, so it gets neither. The Intel
 * macOS build gets no Try again, on an Intel Mac or through Rosetta: the split
 * does not exist in that build.
 */
export function reportSplitFailure(state, code) {
  const jobId = state.job_id;
  const reason = splitReason(code);
  noteSplitOutcome(reason);
  // The song's library row keeps it, so the Stems popover says why on a reopen.
  setTrackVocalSplit(jobId, "error", reason);
  if (reason === "cancelled") return;
  const title = state.title || getCurrentTrackInfo()?.title || t("job.processingTrackTitle");
  const message = t("split.failed", { title });
  const detail = splitReasonText(reason);
  notifyFailure({ kind: "split", message, detail, context: { jobId, splitReason: reason } });
  showError(message, detail, {
    retry: false,
    action:
      splitNotInThisBuild(reason)
        ? null
        : { label: t("job.tryAgain"), className: "split-retry-btn", run: () => retryVocalSplit(jobId) },
  });
}

/**
 * Run the split again on a finished song: the notice's Try again (#832). The
 * same request the import and the Stems popover send, so it queues behind a
 * running import and is cancelled the same way. The open song reloads with
 * its place kept when the pair is made.
 */
export async function retryVocalSplit(jobId) {
  let state;
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, { cache: "no-store" });
    if (!res.ok) return;
    state = await res.json();
  } catch (e) {
    console.warn("[job] could not read the song to split again:", e);
    return;
  }
  if (state.status !== "done") return;
  const open = jobId === currentJobId;
  if (open) setWaveformLoading(true, t("stems.splitRunning"));
  const finalState = await startSplit(state);
  if (open && jobId === currentJobId) {
    if (finalState.vocal_split === "done") reloadKeepingPlace(jobId);
    else setWaveformLoading(false);
  }
}

// POST the split and keep the library row current. Returns the job's state
// after it, or `state` unchanged when the split did not run. A failure is
// reported (reportSplitFailure); a song that is gone (404) is not a failure
// of this one. A split already running (409: another window, or this page
// before a reload) is waited for, and its outcome taken as this one's.
async function runVocalSplit(state) {
  let res;
  try {
    res = await fetch(`/api/jobs/${state.job_id}/vocal-split`, { method: "POST" });
  } catch (e) {
    console.warn("[job] vocal split failed:", e);
    reportSplitFailure(state, "worker_failed");
    return { ...state, vocal_split: "error", vocal_split_reason: "worker_failed" };
  }
  try {
    if (res.status === 409) {
      // Refused while the song's missing stems are extracted: nothing ran,
      // so nothing failed. It says so, and the song stays as it was.
      const body = await res.json().catch(() => null);
      if (body?.code === JOB_BUSY) {
        showError(t("library.songBusy"), null, { retry: false });
        return state;
      }
      const [done, reason] = await waitForSplit(state.job_id);
      if (!done) {
        reportSplitFailure(state, reason);
        return { ...state, vocal_split: "error", vocal_split_reason: reason };
      }
    } else if (!(res.ok || res.status === 202)) {
      if (res.status === 404) return state;
      const body = await res.json().catch(() => ({}));
      const reason = splitReason(body?.vocal_split_reason);
      reportSplitFailure(state, reason);
      return { ...state, vocal_split: "error", vocal_split_reason: reason };
    }
    noteSplitOutcome(null);
    dismissFailuresByJobId(state.job_id, "split");
    const r2 = await fetch(`/api/jobs/${state.job_id}`);
    if (!r2.ok) return state;
    const finalState = await r2.json();
    addTrackToLibrary({
      id: finalState.job_id,
      title: finalState.title || "",
      thumb: finalState.thumbnail,
      stems: finalState.selected_stems || [...selectedStems],
      selectedStems: finalState.selected_stems || [...selectedStems],
      audioStems: finalState.stems || [],
      status: "done",
      duration: finalState.duration,
      bpm: finalState.bpm,
      key: finalState.key,
      scale: finalState.scale,
      keyConfidence: finalState.key_confidence,
      lufs: finalState.lufs,
      peakDb: finalState.peak_db,
      stemPresence: finalState.stem_presence,
      sections: finalState.sections,
      sectionsSource: finalState.sections_source,
      // A Try again runs long after the import, when jobSources has nothing
      // for the song: the row's own source keeps it matched to itself.
      sourceUrl: jobSources.get(finalState.job_id) || trackSourceUrl(finalState.job_id),
      createdAt: finalState.created_at,
    });
    setTrackVocalSplit(finalState.job_id, finalState.vocal_split || "done", null);
    return finalState;
  } catch (e) {
    console.warn("[job] vocal split failed:", e);
    return state;
  }
}

const TERMINAL_STATUSES = new Set(["done", "error", "cancelled", "stopped"]);

// Last library-visible values written per job, so a 4 Hz progress stream does
// not re-run addTrackToLibrary (a full localStorage write plus a whole-sidebar
// render) for frames that change nothing the sidebar shows. Every frame carries
// the complete job state, so skipping redundant ones loses nothing: the next
// frame that does change status carries the analysis fields too.
const libraryRowKeys = new Map();

function libraryRowKey(state) {
  return [state.status, state.title || "", state.thumbnail || ""].join("\u0000");
}

// `processing` here means "a submit is in flight", not "a job is running".
// With a queue the form has to come back the instant the job is accepted, so
// the user can queue the next one.
function setSubmitProcessing(processing) {
  // Coming back from a submit is not a reason to open the button if the row
  // was emptied while the upload ran: an empty stems list is read by the
  // server as every stem. refreshStemChoiceVisuals applies the same two
  // conditions from the other side.
  submitBtn.disabled = processing || selectedStems.size === 0;
  submitBtn.classList.toggle("loading", processing);
  const label = submitBtn.querySelector("span");
  // Back to the label the markup ships, not a second one that only exists
  // here. This restored t("job.process") -- "Process" -- while index.html
  // starts the button as t("process.extractStems") -- "Extract stems" -- so the
  // first submit of a session renamed the button for good, on success as much
  // as on failure, and nothing put it back short of a reload or a language
  // switch (#635).
  if (label) label.textContent = processing ? t("job.processing") : t("process.extractStems");
}

function pickPhrase(status) {
  const stagePhrases = getStagePhrases();
  const pool = stagePhrases[status] || stagePhrases.default;
  return pool[Math.floor(Math.random() * pool.length)];
}

function setOverlayPhrase(text) {
  const el = document.getElementById("waveLoadingPhrase");
  if (el) el.textContent = text;
}

function startPhraseRotation(status) {
  stopPhraseRotation();
  const phrase = pickPhrase(status);
  jobStageEl.textContent = phrase;
  setOverlayPhrase(phrase);
  phraseTimerId = setInterval(() => {
    const p = pickPhrase(status);
    jobStageEl.textContent = p;
    setOverlayPhrase(p);
  }, ROTATION_MS);
}

function stopPhraseRotation() {
  if (phraseTimerId) {
    clearInterval(phraseTimerId);
    phraseTimerId = null;
  }
  jobStageEl.textContent = "";
}

function stopJobPolling() {
  if (jobPollTimerId) {
    clearInterval(jobPollTimerId);
    jobPollTimerId = null;
  }
}

const SVG_NS = "http://www.w3.org/2000/svg";

// A circled "!" in the danger colour, so the box reads as an error at a glance.
function errorIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "error-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const [tag, attrs] of [
    ["circle", { cx: 12, cy: 12, r: 9.5 }],
    ["line", { x1: 12, y1: 7.5, x2: 12, y2: 13 }],
    ["line", { x1: 12, y1: 16.5, x2: 12, y2: 16.6 }],
  ]) {
    const part = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) part.setAttribute(k, String(v));
    svg.append(part);
  }
  return svg;
}

function hideError() {
  errorEl.classList.add("hidden");
}

// Escape closes the box too, as it closes every other popup. The box sits
// above everything, so it is the one an Escape is for: heard first (capture,
// on the window) and used up there, so the artist box or Settings open beneath
// it stay open until a second Escape.
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || errorEl.classList.contains("hidden")) return;
    hideError();
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);

// `retry` adds "Try again", which sends the user back to the URL field to start
// a fresh import: right for a failure that started there and wrong for anything
// else. A failed link import's own Try again is retryImportAction below.
// `action` ({ label, run, className }) is that button for anything else: it closes the
// box and calls `run`, as the Lead + Backing notice does to split again (#832).
// The close button is always there, so no failure can leave the box stuck open.
/**
 * A link import, a playlist or a restore the server refused because online
 * sources are off (#1089): the page's copy of the setting follows the server,
 * and the box says where to turn them on. No Try again: the same request would
 * be refused the same way until the setting changes.
 */
export function showOnlineSourcesOff() {
  setOnlineSourcesState(false);
  showError(t("onlineSources.off"), null, { retry: false });
}

export function showError(message, detail, { retry = true, action = null } = {}) {
  delete errorEl.dataset.kind; // see showPlaybackError
  errorEl.textContent = "";
  const msg = document.createElement("div");
  msg.className = "error-msg";
  msg.textContent = message;
  if (detail) {
    // The server's own words (for a failed import, what its error_detail says
    // after the cause), shown as a muted secondary line under the sentence.
    const detailEl = document.createElement("div");
    detailEl.className = "error-detail";
    detailEl.textContent = detail;
    msg.appendChild(detailEl);
  }
  const actions = document.createElement("div");
  actions.className = "error-actions";
  if (retry) {
    const btn = document.createElement("button");
    btn.className = "retry-btn";
    btn.type = "button";
    btn.textContent = t("job.tryAgain");
    btn.addEventListener("click", () => {
      hideError();
      urlInput.focus();
      urlInput.select();
    });
    actions.append(btn);
  } else if (action?.label && typeof action.run === "function") {
    const btn = document.createElement("button");
    btn.className = action.className ? `retry-btn ${action.className}` : "retry-btn";
    btn.type = "button";
    btn.textContent = action.label;
    btn.addEventListener("click", () => {
      hideError();
      action.run();
    });
    actions.append(btn);
  }
  const close = document.createElement("button");
  close.className = "error-close";
  close.type = "button";
  close.textContent = String.fromCodePoint(0xd7);
  close.title = t("job.dismiss");
  close.setAttribute("aria-label", t("job.dismiss"));
  close.addEventListener("click", hideError);
  actions.append(close);
  errorEl.append(errorIcon(), msg, actions);
  errorEl.classList.remove("hidden");
}

// Try again on a failed link import: the same link imported again, with the
// same stems, as the library row's Try again does (#175). It used to put the
// cursor in the link box, which a restore never fills, so a failed restore
// had no retry. A failed job is replaced by the new one, so its card goes.
function retryImportAction(url, options, failedJobId = null) {
  return {
    label: t("job.tryAgain"),
    className: "import-retry-btn",
    run: () => {
      dismissFailuresByJobId(failedJobId);
      // The new job takes over the failed row (it is the same song again).
      importFromUrl(url, failedJobId ? { ...options, replaces: failedJobId } : options);
    },
  };
}

function clearImportError() {
  delete errorEl.dataset.kind;
  errorEl.classList.add("hidden");
  errorEl.textContent = "";
}

// Playback failures reuse the import error box, which is the only alert surface
// the studio has. They are tagged so the player can retract its own message when
// the user loads a different track, without wiping an import failure the user
// has not read yet. Always retry:false -- "Try again" sends the user to the URL
// field, which is not what a broken stem file calls for.
export function showPlaybackError(message, detail, context = {}) {
  showError(message, detail, { retry: false });
  errorEl.dataset.kind = "playback";
  // The class of failure #359 was written about: a track that loads and then
  // does nothing. Recording it is what makes it reportable.
  notifyFailure({ kind: "playback", message, detail, context });
}

export function clearPlaybackError() {
  if (errorEl.dataset.kind === "playback") clearImportError();
}

// Playback actually succeeded for this track — clear any stale "playback
// failed" notification for it (#401). Only the playback kind: a successful
// play doesn't mean an unrelated import/export failure for the same track
// is resolved too.
export function resolvePlaybackSuccess(jobId) {
  if (jobId) dismissFailuresByJobId(jobId, "playback");
}

// Clear the import chrome (progress box, error, phrase rotation, foreground
// SSE) without touching the studio. Split out of reset() so a submit that goes
// to the back of the queue does not tear down audio the user is playing.
function resetImportUi() {
  if (eventSource) {
    eventSource.close();
    setEventSource(null);
  }
  stopJobPolling();
  stopPhraseRotation();
  lastStatus = null;
  clearImportError();
  jobBox.classList.add("hidden");
  jobCancelBtn.classList.add("hidden");
  jobTitleEl.textContent = "";
  jobStageEl.textContent = "";
  jobDetailEl.textContent = "";
  progressEl.value = 0;
  setSubmitProcessing(false);
  setForegroundJobId(null);
}

export function reset() {
  resetImportUi();
  destroyPlayer();
  setCurrentJobId(null);
}

// The running import no longer owns the studio: the user opened another track.
// The job keeps running and its SSE stays connected -- it still updates the
// library row -- it just stops repainting a view that is now showing something
// else. Cancel moves to the queue view, which is why the button goes away.
export function detachForegroundJob() {
  if (!foregroundJobId) return;
  setForegroundJobId(null);
  stopPhraseRotation();
  setWaveformLoading(false);
  jobBox.classList.add("hidden");
  jobCancelBtn.classList.add("hidden");
}

// The analysis cards under the waveform. Split out of applyState so the
// studio-owned DOM lives behind one call: only the job the user is actually
// looking at may write here, and that is far easier to see when it is one
// named function than fifty inline element lookups.
function applyStudioSummary(state) {
  const summaryKey = document.getElementById("summary-key");
  const summaryBpm = document.getElementById("summary-bpm");
  const summaryConfidence = document.getElementById("summary-confidence");
  const summaryLufs = document.getElementById("summary-lufs");
  const summaryPeak = document.getElementById("summary-peak");
  const summaryDuration = document.getElementById("summary-duration");
  if (summaryKey && state.key) summaryKey.textContent = formatKey(state.key, state.scale, t);
  if (summaryBpm && state.bpm) summaryBpm.textContent = String(state.bpm);
  if (summaryLufs && state.lufs != null) summaryLufs.textContent = state.lufs.toFixed(1);
  if (summaryPeak && state.peak_db != null) summaryPeak.textContent = t("job.peakDb", { value: state.peak_db.toFixed(1) });
  if (summaryDuration && state.duration) {
    const m = Math.floor(state.duration / 60);
    const s = Math.floor(state.duration % 60).toString().padStart(2, "0");
    summaryDuration.textContent = `${m.toString().padStart(2, "0")}:${s}`;
  }
  if (summaryConfidence && state.key_confidence != null) {
    const confidence = Math.max(0, Math.min(100, Number(state.key_confidence)));
    const confSpan = document.createElement("span");
    confSpan.textContent = `${confidence}%`;
    summaryConfidence.textContent = "";
    summaryConfidence.appendChild(confSpan);
    summaryConfidence.style.setProperty("--confidence-pct", confidence);
    summaryConfidence.classList.remove("hidden");
  }
  const summaryDr = document.getElementById("summary-dr");
  const summaryDrLabel = document.getElementById("summary-dr-label");
  const summaryStability = document.getElementById("summary-stability");
  const summaryStabilityLabel = document.getElementById("summary-stability-label");
  if (summaryDr && state.dynamic_range != null) summaryDr.textContent = String(state.dynamic_range);
  if (summaryDrLabel && state.dynamic_range != null) {
    const dr = state.dynamic_range;
    summaryDrLabel.textContent = dr < 7 ? t("job.dr.compressed") : dr < 10 ? t("job.dr.moderate") : dr < 14 ? t("job.dr.high") : t("job.dr.wide");
  }
  if (summaryStability && state.tempo_stability != null) {
    summaryStability.textContent = `${state.tempo_stability}%`;
    summaryStability.className = "meta-card-value" + (state.tempo_stability >= 80 ? " stability-high" : "");
  }
  if (summaryStabilityLabel && state.tempo_stability != null) {
    const s = state.tempo_stability;
    summaryStabilityLabel.textContent = s >= 90 ? t("job.stability.veryStable") : s >= 70 ? t("job.stability.stable") : s >= 50 ? t("job.stability.moderate") : t("job.stability.variable");
  }
  if (state.stem_presence != null) {
    applyStemPresenceCards(state.stem_presence);
  }
  // The cards now show this job's numbers, so the note follows them (#923).
  paintTrackLoudnessNote(state.job_id, {
    remeasured: state.loudness_remeasured,
    basis: state.loudness_basis,
    version: state.loudness_version,
  });
}

// Chains the on-demand vocal split onto a foreground job's completion (see
// runVocalSplitIfWanted above) -- from the user's perspective it's one
// action, even though the backend keeps it a separate, best-effort pass over
// the already-done job. Best-effort: any failure just proceeds with the base
// stems (the vocals lane), same as if the user had never asked for a split.
async function finishDoneJob(state) {
  finishingJobs.add(state.job_id);
  let finalState;
  try {
    finalState = await runVocalSplitIfWanted(state);
    // The open mode's lanes for the new song: its own selection unless a mode
    // already chose (modeStems.js), never the Extract chips as they are now.
    // A DeFormer song's parts (job.parts) are lanes beside its stems, and the
    // ones picked (job.selected_parts) are its own lanes; the rest of a
    // picked family open muted (partChoice.js layoutLanes).
    await prepareLayout(
      finalState.job_id,
      [...(finalState.selected_stems || []), ...(finalState.selected_parts || [])],
      [...(finalState.stems || []), ...(finalState.parts || [])].filter((s) => s?.url).map((s) => s.name),
      finalState.vocal_split || "none",
      finalState.vocal_split_reason || null,
    );
  } finally {
    finishingJobs.delete(state.job_id);
  }
  wireUpAudio(
    finalState.job_id,
    [...(finalState.stems || []), ...(finalState.parts || [])],
    finalState.duration || 0,
    finalState.thumbnail,
    finalState.title || "",
    null,
    finalState.has_video ?? false,
  );
  initSections(finalState.job_id, finalState.sections, finalState.duration || 0);
  // A song just separated has no tags yet, but the bar needs the song to add one.
  initTimelineTags(finalState.job_id, finalState.timeline_tags, finalState.duration || 0);
  // The card names the song and its band now, as it does when the track is
  // opened from the library, rather than only after it is reopened (#699).
  paintFinishedTrackNames(finalState.job_id);
}

function applyState(state) {
  // Everything below the library update writes to DOM the studio owns, and
  // only the import the user is actually watching may touch it. A background
  // job still gets its library row updated -- that is the point of the queue.
  const isForeground = !!state.job_id && state.job_id === foregroundJobId;

  if (state.job_id && libraryRowKeys.get(state.job_id) !== libraryRowKey(state)) {
    libraryRowKeys.set(state.job_id, libraryRowKey(state));
    addTrackToLibrary({
      id: state.job_id,
      // urlInput only speaks for the foreground job. While a background import
      // runs the user may already be typing the next URL in there, and it must
      // not end up as some other track's title or source.
      title: state.title || (isForeground ? urlInput.value : "") || t("job.processingTrackTitle"),
      // The import's name while the song is renamed: a re-split of a renamed
      // song starts renamed (catalog.js applyServerTitle has the rest).
      ...("original_title" in state ? { originalTitle: state.original_title || null } : {}),
      thumb: state.thumbnail,
      stems: state.selected_stems || state.stems?.map((stem) => stem.name) || [...selectedStems],
      selectedStems: state.selected_stems || [...selectedStems],
      audioStems: state.stems || [],
      status: state.status,
      duration: state.duration,
      bpm: state.bpm,
      key: state.key,
      scale: state.scale,
      keyConfidence: state.key_confidence,
      lufs: state.lufs,
      peakDb: state.peak_db,
      stemPresence: state.stem_presence,
      sections: state.sections,
      sectionsSource: state.sections_source,
      sourceUrl: jobSources.get(state.job_id) || (isForeground ? urlInput.value : ""),
      createdAt: state.created_at,
      // So a track that has just finished importing already knows its artist
      // and title (#699), rather than only once it is reopened from the library.
      ...(state.audio_tags ? { audioTags: libraryAudioTags(state.audio_tags) } : {}),
      // And its band, found by the server while the job ran, so the artist box
      // and the Lyrics tab have it with no lookup of their own. A band already
      // saved on the track is kept (see addTrackToLibrary).
      ...(libraryArtist(state.artist) ? { artist: libraryArtist(state.artist) } : {}),
      // The recording it was identified as, and the musical or film a
      // soundtrack is from, on the same terms.
      ...(libraryIdentity(state.identity) ? { identity: libraryIdentity(state.identity) } : {}),
      ...(libraryWork(state.work) ? { work: libraryWork(state.work) } : {}),
      // A server that sends "work" looked for it while the job ran, so the
      // track never needs to ask it again (catalog.js backfillAudioTags).
      ...(state.status === "done" && "work" in state ? { workChecked: true } : {}),
    });
  }

  if (state.job_id && TERMINAL_STATUSES.has(state.status)) libraryRowKeys.delete(state.job_id);

  // Everything from here down is studio DOM.
  if (!isForeground) return;

  setCurrentTrack(state.job_id);
  if (state.title) {
    jobTitleEl.textContent = state.title;
    titleEl.textContent = state.title;
  }
  if (state.bpm) bpmChip.textContent = t("job.bpmValue", { bpm: state.bpm });
  if (state.key) keyChip.textContent = state.key;
  applyStudioSummary(state);
  // Stage label is owned by the phrase-rotation timer below; we don't
  // overwrite it from each SSE tick. The truthful backend stage goes
  // to the small detail line instead.
  jobDetailEl.textContent = state.stage || "";
  progressEl.value = Math.round((state.progress || 0) * 100);

  // Cancel button is visible exactly while the job is in a non-terminal state.
  const terminal = TERMINAL_STATUSES.has(state.status);
  jobCancelBtn.classList.toggle("hidden", terminal);

  if (state.status !== lastStatus) {
    if (terminal) stopPhraseRotation();
    else startPhraseRotation(state.status);
    lastStatus = state.status;
  }

  // The three terminal branches no longer clear the submit button: it is
  // released as soon as the POST returns, so the next import can be queued
  // while this one is still running.
  if (state.status === "error") {
    stopJobPolling();
    updateTrackStatus(state.job_id, "error");
    setWaveformLoading(false);
    const failure = importFailure(state);
    const source = jobSources.get(state.job_id) || state.source_url;
    showError(failure.message, failure.detail, {
      retry: false,
      // An upload has no link to fetch again: its message says to add the file.
      action: isReimportableSource(source)
        ? retryImportAction(source, { title: state.title, stems: state.selected_stems, vocalSplit: state.vocal_split_wanted }, state.job_id)
        : null,
    });
    // Also record it: the banner above is transient and the user may well
    // dismiss it before deciding to report anything.
    notifyFailure({
      kind: "import",
      message: failure.message,
      detail: state.error_detail || null,
      context: {
        jobId: state.job_id,
        stage: state.stage,
        device: state.compute_device,
        gpuFallback: state.gpu_fallback,
        timings: state.stage_timings ? JSON.stringify(state.stage_timings) : null,
      },
    });
    setForegroundJobId(null);
  } else if (state.status === "cancelled" || state.status === "stopped") {
    // "stopped" is a job put in the Trash while it ran (#748): it ends here the
    // same way, but its row keeps saying so, since its files are kept.
    stopJobPolling();
    updateTrackStatus(state.job_id, state.status);
    setWaveformLoading(false);
    jobBox.classList.add("hidden");
    setForegroundJobId(null);
    // A link whose turn came while online sources were off (#1089): it waits
    // as stopped for Extract. The same card the library's reconciler shows,
    // keyed on the job, so the two sightings make one.
    if (stoppedForOnlineSources(state)) {
      setOnlineSourcesState(false);
      notifyFailure({
        kind: "import",
        message: importFailure(state).message,
        cause: ONLINE_SOURCES_OFF_CAUSE,
        context: { jobId: state.job_id },
      });
    }
  } else if (state.status === "done") {
    stopJobPolling();
    updateTrackStatus(state.job_id, "done");
    jobBox.classList.add("hidden");
    setForegroundJobId(null);
    if (!renderedJobs.has(state.job_id)) {
      // Claimed before the (possibly async) finish below starts, so a second
      // SSE/poll tick for the same job arriving mid-split can't re-enter this
      // branch and fire the vocal-split call twice.
      renderedJobs.add(state.job_id);
      finishDoneJob(state);
    }
  }
}

async function probeJob(jobId) {
  const r = await fetch(`/api/jobs/${jobId}`);
  if (!r.ok) {
    if (r.status === 404) throw new Error(t("job.noLongerExists"));
    throw new Error(`Job probe failed: ${r.status}`);
  }
  const s = await r.json();
  applyState(s);
  return s;
}

function startJobPolling(jobId) {
  stopJobPolling();
  const tick = async () => {
    try {
      const s = await probeJob(jobId);
      if (TERMINAL_STATUSES.has(s.status)) stopJobPolling();
    } catch (err) {
      console.warn("[job] REST fallback failed:", err);
    }
  };
  tick();
  jobPollTimerId = setInterval(tick, 1000);
}

// Connect (or reconnect) to the SSE stream for a job. On unexpected
// disconnect we probe /api/jobs/{id} to decide: if the job is already
// terminal, accept its final state; otherwise reconnect with backoff.
// Falls back to REST polling only after SSE exhausts its retry budget.
function connectEvents(jobId) {
  let attempt = 0;
  let stopped = false;

  const open = () => {
    const es = new EventSource(`/api/jobs/${jobId}/events`);
    setEventSource(es);

    es.onmessage = (ev) => {
      attempt = 0; // any successful frame resets backoff
      let s;
      try { s = JSON.parse(ev.data); } catch { return; }
      // Defer by one tick so synchronous user event handlers (clicks,
      // input events) always complete before SSE state is applied.
      setTimeout(() => {
        applyState(s);
        if (TERMINAL_STATUSES.has(s.status)) {
          stopped = true;
          es.close();
          setEventSource(null);
        }
      }, 0);
    };

    es.onerror = async () => {
      if (stopped) return;
      es.close();
      setEventSource(null);

      // Probe REST once before declaring failure -- handles dev-server
      // reloads and brief network blips where the job is actually fine.
      try {
        const s = await probeJob(jobId);
        if (TERMINAL_STATUSES.has(s.status)) {
          stopped = true;
          return;
        }
      } catch (err) {
        if (err.message === t("job.noLongerExists")) {
          stopped = true;
          showError(err.message);
          setSubmitProcessing(false);
          return;
        }
        // Network down -- fall through to backoff.
      }

      attempt += 1;
      if (attempt > 6) {
        // SSE gave up — activate REST polling as the fallback.
        startJobPolling(jobId);
        return;
      }
      // 0.5s, 1s, 2s, 4s, 8s, 16s
      const delay = 500 * Math.pow(2, attempt - 1);
      setTimeout(() => { if (!stopped) open(); }, delay);
    };
  };

  open();
}

async function cancelCurrentJob() {
  // The import, not the track in the studio. Reading currentJobId here meant
  // that opening another track mid-import pointed Cancel at the wrong job.
  const id = foregroundJobId;
  if (!id) return;
  jobCancelBtn.disabled = true;
  jobCancelBtn.textContent = t("job.cancelling");
  try {
    await fetch(`/api/jobs/${id}/cancel`, { method: "POST" });
    // The next SSE frame (or the REST probe in connectEvents) will
    // surface the cancelled state and hide the button via applyState.
  } catch {
    /* SSE will reflect the result regardless */
  } finally {
    jobCancelBtn.disabled = false;
    jobCancelBtn.textContent = t("job.cancel");
  }
}

// The Extract chips as an upload's `stems` form field: stems and the DeFormer
// parts picked, never a parent with one of its parts (stemParts.js).
function appendStemFields(fd, selection) {
  fd.append("stems", JSON.stringify(requestStems([...selection])));
}

async function postFileJob(file) {
  const fd = new FormData();
  fd.append("file", file);
  appendStemFields(fd, selectedStems);
  fd.append("vocal_split", String(wantsVocalSplit()));
  const res = await fetch("/api/jobs", { method: "POST", body: fd });
  // A body that is not JSON (a proxy's error page) must not hide the status.
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(responseErrorMessage(res, data));
  if (!data?.job_id) throw new Error("");
  return data.job_id;
}

/** Give an accepted upload its library row straight away, so a batch appears as
 *  rows the moment each file lands rather than only once every upload is done. */
function registerUploadRow(jobId, file) {
  const title = sanitizeFilename(file.name);
  const sourceUrl = `local:${title}`;
  jobSources.set(jobId, sourceUrl);
  addTrackToLibrary({
    id: jobId,
    title,
    thumb: "",
    stems: [...selectedStems],
    selectedStems: [...selectedStems],
    audioStems: [],
    status: "queued",
    bpm: null,
    key: null,
    scale: null,
    keyConfidence: null,
    lufs: null,
    peakDb: null,
    sourceUrl,
  });
  armAutoOpen(jobId);
}

function sanitizeFilename(name) {
  // Strip extension, collapse whitespace, cap at 120 chars — mirrors the
  // backend _sanitize_title() so title and sourceUrl match on both sides.
  return name
    .replace(/\.[^.]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

// Programmatic URL import — re-uses the full studio/SSE pipeline (same as the
// import form's URL path). Used by the library "Sync again" auto-restore to
// re-download + re-separate a track whose backend audio was swept. Takes over
// the studio like a normal import. Returns the new job id, or null on failure.
// `onRefused` hears the sentence shown when the server would not take it, so
// Resync can say why a track did not come back.
export async function importFromUrl(url, { title, stems, vocalSplit = false, onRefused = null, replaces = null } = {}) {
  if (!url || url.startsWith("local:")) return null; // local files can't auto-restore
  // Fetching a link waits for online sources (#1089). Known to be off, the
  // refusal is said before reset(), which would tear down the song that is
  // open (Resync, a reimported unavailable track) for an import that cannot
  // start.
  if (!(await onlineSourcesKnown())) {
    showOnlineSourcesOff();
    onRefused?.(t("onlineSources.off"));
    return null;
  }
  reset();
  setSubmitProcessing(true);
  setWaveformLoading(true, "");
  const stemSel = stems?.length ? stems : [...selectedStems];

  let jobId;
  try {
    const res = await fetch("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, ...stemFields(stemSel), vocal_split: vocalSplit && effectiveVocalSplitMode() === "split" }),
    });
    // A body that is not JSON (a proxy's error page) must not hide the status.
    const data = await res.json().catch(() => null);
    if (isOnlineSourcesRefusal(data)) {
      showOnlineSourcesOff();
      onRefused?.(t("onlineSources.off"));
      setSubmitProcessing(false);
      return null;
    }
    if (!res.ok) throw new Error(responseErrorMessage(res, data));
    jobId = data?.job_id;
    // An ok answer without an id has no reason to give: the toast says so.
    if (!jobId) throw new Error("");
  } catch (err) {
    // The real error, whatever the toast can say about it.
    console.error("[job] import for restore failed:", err);
    const reason = errorReason(err);
    const message = reason ? t("job.restoreFailed", { message: reason }) : t("job.restoreFailedNoReason");
    showError(message, null, { retry: false, action: retryImportAction(url, { title, stems, vocalSplit, replaces }) });
    onRefused?.(message);
    setSubmitProcessing(false);
    return null;
  }

  setSubmitProcessing(false);
  setCurrentJobId(jobId);
  setForegroundJobId(jobId);
  jobSources.set(jobId, url);
  // A restore takes over the row it brings back (`replaces`), keeping its
  // folder, favourite and tags; any other import is a row of its own. Status
  // updates as SSE frames arrive.
  addTrackToLibrary({
    id: jobId,
    title: title || url || t("job.processingTrackTitle"),
    thumb: "",
    stems: stemSel,
    selectedStems: stemSel,
    audioStems: [],
    status: "processing",
    bpm: null,
    key: null,
    scale: null,
    keyConfidence: null,
    lufs: null,
    peakDb: null,
    sourceUrl: url,
  }, { replaces });
  setCurrentTrack(jobId);

  jobBox.classList.add("hidden");
  jobCancelBtn.classList.add("hidden");
  startPhraseRotation("queued");
  lastStatus = "queued";
  connectEvents(jobId);
  return jobId;
}

/**
 * Queue a link's import in the background: the import the topbar's Process
 * starts for a link, in every mode, DJ Mode included. It joins the
 * library as processing, the shared queue stream drives its row, and
 * catalog.js completes it when it leaves the queue.
 * @returns {Promise<{jobId: string} | {off: true} | {error: string}>} `off`
 *   when online sources are off; `error` is the reason ("" for none known).
 */
export async function queueLinkImport(url, { title, stems, vocalSplit = false } = {}) {
  const stemSel = stems?.length ? [...stems] : [...selectedStems];
  let data;
  try {
    const res = await fetch("/api/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url,
        // Backend uses this to decide whether to ffmpeg-amix a
        // "selected stems" track (mix.wav) at the end of the pipeline.
        ...stemFields(stemSel),
        vocal_split: vocalSplit,
      }),
    });
    data = await res.json().catch(() => null);
    if (isOnlineSourcesRefusal(data)) return { off: true };
    if (!res.ok) throw new Error(responseErrorMessage(res, data));
    if (!data?.job_id) throw new Error("");
  } catch (err) {
    console.error("[job] import failed to start:", err);
    return { error: errorReason(err) || "" };
  }
  const jobId = data.job_id;
  const sourceUrl = data.source_url || url;
  jobSources.set(jobId, sourceUrl);
  addTrackToLibrary({
    id: jobId,
    title: title || url || t("job.processingTrackTitle"),
    thumb: "",
    stems: stemSel,
    selectedStems: stemSel,
    audioStems: [],
    status: "processing",
    bpm: null,
    key: null,
    scale: null,
    keyConfidence: null,
    lufs: null,
    peakDb: null,
    sourceUrl,
  });
  // No per-job stream: opening one per queued import would burn through the
  // browser's ~6 connections per origin and starve stem loading. The shared
  // queue stream drives the row, and catalog.js completes the library entry
  // when the job leaves the queue.
  armAutoOpen(jobId);
  return { jobId };
}

export function wireJobForm() {
  jobCancelBtn.addEventListener("click", cancelCurrentJob);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();

    // An import never takes the studio, loaded or empty (#747). It runs in the
    // background and reports on its library row and the queue; the card and the
    // loading overlay stay as they are. If the studio is still empty when it
    // finishes, catalog.js opens it then (see armAutoOpen).
    //
    // Deliberately NOT resetImportUi(): that closes the event stream of an
    // import still holding the foreground (a "Sync again" restore), which would
    // leave the job about to finish with nothing listening for its completion.
    clearImportError();
    setSubmitProcessing(true);

    const fileInput = document.getElementById("fileInput");
    // Prefer _file cache: browsers (WKWebView, Chromium) silently clear
    // fileInput.files after a fetch() submission, breaking re-submits.
    const file = fileInput?._file ?? fileInput?.files?.[0] ?? null;

    // The open song is already separated and the button is aimed at it (its
    // own link in the box, or the upload it re-splits): it is never separated
    // over again (#804). The chips become a version of the song, sharing its
    // stems; only a stem it does not have yet is separated (versions.js).
    let open = getCurrentTrackInfo();
    const typed = urlInput.value.trim();
    // The link of a finished song in the library that is not open: it opens,
    // and the Extract below makes a version of it, rather than a new import
    // that would replace it in the library (#804).
    const known = !file && typed && open?.sourceUrl !== typed && !looksLikePlaylist(typed)
      ? findDoneTrackBySource(typed)
      : null;
    if (known && known !== open?.id) {
      await openTrackInStudio(known);
      open = getCurrentTrackInfo();
    }
    const aimedAtOpen = !file && open?.status === "done"
      && ((known && open.id === known)
        || (typed ? typed === open.sourceUrl : submitBtn.dataset.resplitJob === open.id));
    if (aimedAtOpen) {
      const res = await extractAsVersion(
        [...selectedStems],
        wantsVocalSplit() ? "split" : "combined",
        (text) => showTrackNote(text),
        open.id,
      );
      setSubmitProcessing(false);
      // Never a new import of a song already in the library: that replaced
      // it (#804). Not handled means nothing was changed.
      showTrackNote(res.handled ? res.text : t("versions.extractFailed"));
      return;
    }

    // A playlist is its own flow: expand, confirm the count, then queue every
    // track into a folder named after it. Nothing takes the studio.
    if (!file && looksLikePlaylist(urlInput.value)) {
      const url = urlInput.value;
      const queued = await importPlaylist(url, [...selectedStems]);
      setSubmitProcessing(false);
      if (queued) urlInput.value = "";
      return;
    }
    // Several files dropped at once: upload them one after another. Parallel
    // uploads of several 400 MB bodies would thrash memory on both ends, and
    // the endpoint takes exactly one file per request anyway. All of them run
    // in the background; the first to finish opens if the studio is still empty.
    const batch = fileInput?._files ?? null;
    if (batch && batch.length > 1) {
      let queued = 0;
      let failure = null;
      for (const item of batch) {
        try {
          const id = await postFileJob(item);
          registerUploadRow(id, item);
          queued += 1;
        } catch (err) {
          failure = err;
          break; // a full queue will reject the rest too; stop asking
        }
      }
      setSubmitProcessing(false);
      fileInput._clear?.();
      if (failure) {
        console.error("[job] upload failed:", failure);
        const reason = errorReason(failure);
        const counts = { queued, total: batch.length };
        showError(
          reason ? t("job.batchFailed", { ...counts, message: reason }) : t("job.batchFailedNoReason", counts),
          null,
          { retry: false },
        );
      }
      return;
    }

    // Re-splitting a finished upload. The composer is empty for one by
    // design -- there is no URL to put in it -- so the button acts on the open
    // track and the server separates the source it kept beside it. A staged
    // file or a typed URL is a new import and wins, which is what lets the
    // composer still be used while such a track is open.
    const resplitJob = !file && !urlInput.value.trim() ? submitBtn.dataset.resplitJob : "";

    // A link: queued in the background (queueLinkImport).
    if (!resplitJob && !file) {
      const res = await queueLinkImport(urlInput.value, { stems: [...selectedStems], vocalSplit: wantsVocalSplit() });
      setSubmitProcessing(false);
      if (res.off) showOnlineSourcesOff();
      else if (res.error !== undefined) {
        showError(res.error ? t("job.startFailed", { message: res.error }) : t("job.startFailedNoReason"));
      }
      return;
    }

    const sanitized = file ? sanitizeFilename(file.name) : null;
    const sourceUrl = resplitJob ? submitBtn.dataset.resplitSource : `local:${sanitized}`;
    const displayTitle = resplitJob
      ? submitBtn.dataset.resplitTitle || t("job.processingTrackTitle")
      : sanitized;

    let endpoint = "/api/jobs";
    let fetchInit;
    if (resplitJob) {
      endpoint = `/api/jobs/${encodeURIComponent(resplitJob)}/resplit`;
      fetchInit = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...stemFields(selectedStems), vocal_split: wantsVocalSplit() }),
      };
    } else {
      const fd = new FormData();
      fd.append("file", file);
      appendStemFields(fd, selectedStems);
      fd.append("vocal_split", String(wantsVocalSplit()));
      fetchInit = { method: "POST", body: fd };
    }

    let jobId;
    // A re-split's source is deliberately not the one it was asked with, so
    // the new row is told apart from the track it was made from by its source
    // as well as its id. The server decides the new one and says so here,
    // because nothing on this side can derive it.
    let newSourceUrl = sourceUrl;
    try {
      const res = await fetch(endpoint, fetchInit);
      const data = await res.json().catch(() => null);
      if (isOnlineSourcesRefusal(data)) {
        showOnlineSourcesOff();
        setSubmitProcessing(false);
        return;
      }
      if (!res.ok) throw new Error(responseErrorMessage(res, data));
      jobId = data?.job_id;
      if (!jobId) throw new Error("");
      if (data.source_url) newSourceUrl = data.source_url;
    } catch (err) {
      console.error("[job] import failed to start:", err);
      const reason = errorReason(err);
      showError(reason ? t("job.startFailed", { message: reason }) : t("job.startFailedNoReason"));
      setSubmitProcessing(false);
      return;
    }

    // Released here, not when the job finishes: the queue is what the button
    // hands off to now, so the form is free again the moment the job exists.
    setSubmitProcessing(false);
    // The server has the upload; disarm the picker so the next click cannot
    // silently import the same file a second time.
    if (file) fileInput._clear?.();
    jobSources.set(jobId, newSourceUrl);
    addTrackToLibrary({
      id: jobId,
      title: displayTitle,
      thumb: "",
      stems: [...selectedStems],
      selectedStems: [...selectedStems],
      audioStems: [],
      status: "processing",
      bpm: null,
      key: null,
      scale: null,
      keyConfidence: null,
      lufs: null,
      peakDb: null,
      sourceUrl: newSourceUrl,
    });

    // No per-job stream: opening one per queued import would burn through the
    // browser's ~6 connections per origin and starve stem loading. The shared
    // queue stream drives the row, and catalog.js completes the library entry
    // when the job leaves the queue.
    armAutoOpen(jobId);
  });
}
