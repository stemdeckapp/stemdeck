import Multitrack from "/vendor/multitrack.js";
import { fmtTime } from "./utils.js";
import {
  DETAIL_LEVELS, barRects, barWindow, windowCovers, detailPointCount,
  peakTreeFromPairs, peakTreeFromSamples,
} from "./waveBars.js";
import { getWaveDetail, onWaveDetailChange } from "./waveDetail.js";
// job.js imports this module in turn. The cycle is pre-existing (catalog.js does
// the same) and safe: these are only ever called from a callback, long after both
// module bodies have run, and they close over DOM handles from dom.js rather than
// job.js state.
import { showPlaybackError, clearPlaybackError, resolvePlaybackSuccess } from "./job.js";
import {
  STEM_NAMES, TRACK_NAMES, EXTRA_STEM_NAMES, STEM_COLORS, PROGRESS_COLOR,
  LOOP_DEFAULT_START_FRAC, LOOP_DEFAULT_END_FRAC, LANE_VOLUME_MAX,
  effectiveStemOrder, STEM_DISPLAY, isTakeName,
} from "./constants.js";
import {
  syncTakeLanes, withTrackPeaks, setAddTrackOrder, setTakeFoldersEnabled, takeFolderLanes, takeFolderRowCount,
  syncTakeFolderOrder, selectTake,
} from "./capture/takeLanes.js";
import { laneOrder, takeLaneOrder } from "./capture/takeFolderModel.js";
import { isPractice, onModeChange } from "./mode.js";
import { addFilmstrip, isVideoLane } from "./video/videoLane.js";
import { setEqContext, syncEqRows, syncEqRowOrder, eqPanelsHeight } from "./eq/eqRows.js";
import { laneLayout } from "./eq/eqPanelKinds.js";
import { exportMidiWanted } from "./laneMidiRows.js";
import { hideLoudnessNote } from "./loudnessNote.js";
import {
  mixerEl, multitrackContainer, bpmChip, keyChip, stemsChip, timeEl,
  titleEl, npThumb, rulerTime, wavesGrid, playBtn,
  stopBtn, loopBtn, loopRegionEl,
  multitrack, currentJobId, trackIndex, totalDuration, loopEnabled,
  loopStart, loopEnd,
  mixerState,
  audioEngine, setAudioEngine,
  setMultitrack, setCurrentJobId, setTrackIndex, setTotalDuration,
  setLoopEnabled, setLoopStart, setLoopEnd,
  waveScroll, selectedStems,
  setOverviewRerenderFn, autoSectionsResetFn,
  metronome, setMetronome, metronomeEnabled, metronomeVolume, metronomeBeatsPerBar,
  metronomeCountInBars, metronomeGrouping, metronomeSound,
  exportClickEl, exportClickWrap, exportCountInEl, exportCountInWrap,
  setMetronomeHasBars, transposeExportAvailable,
} from "./state.js";
import { songOpened } from "./songStart.js";
import { transposeExportBlocked } from "./transposeExport.js";
import { createAudioEngine, estimateDecodedBytes } from "./audioEngine.js";
import { createChunkedAudioEngine } from "./chunkedAudioEngine.js";
import { effectivePitch } from "./pitchBus.js";
import { addVisualOnlyStems, buildPlaybackStems, hasCompressedStems, stemFileExt, sumPeaks } from "./playbackStems.js";
import { layoutLanes, originalSource, jobOriginalSet, layoutSignature, baseLanes } from "./partChoice.js";
import { NATIVE_PART_NAMES, PARTS, nativeFamiliesDone, parentOf } from "./stemParts.js";
import { applyAllLaneEq, exportFxParam } from "./eqEngine.js";
import { applyAllLaneChains, setChainTempo, exportChainLanes } from "./fxEngine.js";
import { ensurePrints, knownPrints, requestPrints } from "./fx/fxPrint.js";
import { bpmFromBeats } from "./fx/chainModel.js";
import { exportMasterParam, setMixSource, resetForSong as resetMasterForSong } from "./masterEngine.js";
import { vuLevel } from "./vuScale.js";
import { createMetronome, canScheduleClicks } from "./metronome.js";
import { DEFAULT_CLICK_SOUND } from "./clickSounds.js";
import { initBeatGrid, destroyBeatGrid, isBeatGridEditing } from "./beatgrid.js";
import { setBeatGridAvailable, syncBeatGridUi } from "./beatgridUi.js";
import {
  loadMixIntoState, resetMixerState, refreshMixerVisuals,
  setLaneControlsEnabled, ensureMixerStateDefaults, applyMix,
  renderRealMiniWave, renderRealMiniWaveFromPeaks, renderMixerRow,
  applyAllLanePitches, setLaneKeysAvailable,
} from "./mixer.js";
import {
  buildRuler, updatePlayheadMarker, updateLoopRegionVisual,
  applyWaveZoom, resetWaveZoom, WAVE_ZOOM_MAX,
  buildPresenceRuler, updateFooterTimes,
  updatePresencePlayhead, resetSpeed, resetPitch, updatePitchAvailability, restoreGlobals,
  updateMetronomeAvailability, updateLoopSnapAvailability, applyMetronomeAccent, toggleMetronome,
  notifyRulerGridChanged,
} from "./transport.js";
import { destroySections } from "./sections.js";
import { destroyTimelineTags } from "./timelineTags.js";
import { t, plural, onLanguageChange } from "./i18n.js";
import { paintNowPlayingArt } from "./formatIcon.js";

// Playback-engine selection. All engines play decoded AudioBuffers off a single
// AudioContext clock (no N streaming <audio> elements — that was the source of
// Safari/WKWebView choppiness). Two Web Audio engines exist:
//   - "chunked"    streams WAV in 5s HTTP-Range windows (chunkedAudioEngine.js):
//                  first audio after ~1 chunk, ~28 MB RAM, no length cap. DEFAULT.
//   - "fulldecode" decodes every stem up front (audioEngine.js): higher RAM and a
//                  slow preload, but was the previous desktop default.
// The multitrack stays mounted with null URLs as the visuals shell when an engine
// owns playback, so the engine has exclusive HTTP access (the old Windows
// connection-competition regression is avoided).
//
// localStorage "stemdeck.audioEngine": "0" = legacy streaming <audio> multitrack
// (debug), "fulldecode" = full-decode engine, anything else / unset = chunked.
function engineMode() {
  try {
    const pref = localStorage.getItem("stemdeck.audioEngine");
    if (pref === "0") return "streaming";
    if (pref === "fulldecode") return "fulldecode";
  } catch (e) {
    console.warn("[player] audioEngine flag read failed:", e);
  }
  return "chunked"; // default — stream in 5s chunks, fast start, low RAM
}

// Only the full-decode engine holds all PCM in RAM, so only it needs a size cap.
// Above this estimated decoded-PCM size it falls back to streaming. The chunked
// engine has no such cap (it never holds more than ~2 chunks). ~1.2 GB ≈ 6 stems
// × ~10 min (or 4 stems × ~15 min) at 44.1 kHz/Float32.
const MAX_ENGINE_DECODED_BYTES = 1.2e9;

// Stem-selection filter: the import-page stem-choice toggles set
// selectedStems (state.js). Backend always processes all 6 -- we
// hide the rows for unselected stems in the studio dashboard so the
// user "only sees what they selected to extract".
const _STEM_ROW_SELECTORS = [
  ".stem-list span[data-stem]",
  ".presence-bars i[data-stem]",
  ".presence-labels span",
];

/**
 * The lanes a loaded job shows, in order: the stems it actually has, in
 * STEM_NAMES order with "vocals" swapped for lead_vocals + backing_vocals once
 * the on-demand split (#275) produced both, then its recorded takes.
 *
 * Stems that were not extracted get no lane at all, so the ones that were sit
 * together at the top. They used to keep a greyed, empty row each, which left
 * a two-stem song spread over six lanes. "original" is not in this list; it
 * goes first when present.
 */
function visibleStemOrder(presentNames) {
  return effectiveStemOrder(presentNames).filter((name) => presentNames.has(name));
}

function applyStemSelectionFilter(presentNames) {
  // The order for THIS job (see visibleStemOrder). Every row outside it is
  // hidden: a stem that was not extracted, and whichever vocals-family row
  // the split state does not call for (vocals.wav is never deleted by the
  // split, so "present" alone cannot decide that one).
  const order = visibleStemOrder(presentNames);
  const isVocalFamily = (s) => s === "vocals" || s === "lead_vocals" || s === "backing_vocals";
  const shown = (stem) => (stem === "original" ? presentNames.has(stem) : order.includes(stem));

  for (const el of document.querySelectorAll(".stem-waveform-row[data-stem]")) {
    el.classList.toggle("hidden", !shown(el.dataset.stem));
  }
  const originalRow = presentNames.has("original") ? 1 : 0;
  _baseVisibleCount = originalRow + order.length;
  // The open take folders add their take lanes to the rows that are visible.
  const visibleTrackCount = _baseVisibleCount + takeFolderRowCount();
  const app = document.querySelector(".app");
  app?.style.setProperty("--visible-track-count", String(visibleTrackCount));
  app?.style.setProperty(
    "--wave-widget-track-stack-h",
    `${(visibleTrackCount * WAVEFORM_LANE_HEIGHT) + ((visibleTrackCount - 1) * WAVEFORM_SEPARATOR_HEIGHT) + eqPanelsHeight()}px`,
  );
  for (const sel of _STEM_ROW_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      const stem = el.dataset.stem
        || el.classList[0];  // .presence-labels span has no data-stem, use class
      // vocals/lead_vocals/backing_vocals are mutually exclusive rows for a
      // given job (#275) -- whichever the split state doesn't call for stays
      // hidden even if presentNames still has it (vocals.wav is never
      // deleted by the split, so "present" alone can't decide this one).
      el.classList.toggle("hidden", !shown(stem));
    }
  }

  for (const row of document.querySelectorAll(".mixer-column .lane-header[data-stem]")) {
    const stem = row.dataset.stem;
    const available = shown(stem);
    // Mixer rows are built once in renderEmptyShell (original, the base 6,
    // then lead_vocals/backing_vocals tacked on at the end) and reused across
    // every job load -- DOM order alone would always put lead_vocals/
    // backing_vocals last. CSS order (.mixer-column is a column flexbox)
    // repositions them to match `order` (right after "original") per job.
    //
    // In steps of LANE_ORDER_STEP, so an open take folder's lanes fit between
    // its track and the next lane (syncTakeFolderOrder, below).
    // "original" one step above the first lane, so its EQ row (order + 1)
    // still sits between it and the next lane.
    row.style.order = String(laneOrder(stem === "original" ? -1 : order.indexOf(stem)));
    row.classList.toggle("hidden", !available);
    row.removeAttribute("aria-disabled");
    for (const el of row.querySelectorAll("button, .lane-knob, .lane-dl")) {
      el.classList.toggle("disabled", !available);
      if (available) {
        el.removeAttribute("aria-disabled");
        if (el.matches(".lane-knob")) el.setAttribute("tabindex", "0");
        else el.removeAttribute("tabindex");
      } else {
        el.setAttribute("aria-disabled", "true");
        el.setAttribute("tabindex", "-1");
      }
      if ("disabled" in el) el.disabled = !available;
    }
  }
  syncTakeFolderOrder();
  syncEqRowOrder();
  // The mixer numbers lanes with Original at -1, the waveform column with
  // Original at 0: the same place, one step apart when there is an Original.
  const mixOrder = laneOrder(order.filter((n) => !isTakeName(n)).length) - 1;
  placeAddTrackRow(mixOrder, mixOrder + (presentNames.has("original") ? laneOrder(1) : 0));
  for (const row of document.querySelectorAll(".energy-row[data-stem]")) {
    row.classList.toggle("hidden", !shown(row.dataset.stem));
  }
  // Presence cards, top row of the track header. Only the vocals family moves:
  // the single "Global Vocals" card and the lead/backing pair are alternatives,
  // never both, and the panel's column count depends on which is showing.
  for (const card of document.querySelectorAll(".stem-presence-panel .stem-card[data-stem]")) {
    const stem = card.dataset.stem;
    if (!isVocalFamily(stem)) continue;
    card.classList.toggle("hidden", !order.includes(stem));
  }
}

function clearStemSelectionFilter() {
  const app = document.querySelector(".app");
  app?.style.setProperty("--visible-track-count", String(TRACK_NAMES.length));
  app?.style.setProperty(
    "--wave-widget-track-stack-h",
    `${(TRACK_NAMES.length * WAVEFORM_LANE_HEIGHT) + ((TRACK_NAMES.length - 1) * WAVEFORM_SEPARATOR_HEIGHT)}px`,
  );
  for (const sel of _STEM_ROW_SELECTORS) {
    for (const el of document.querySelectorAll(sel)) {
      el.classList.remove("hidden");
    }
  }
  for (const el of document.querySelectorAll(".stem-waveform-row[data-stem]")) {
    el.classList.remove("hidden");
  }
  for (const row of document.querySelectorAll(".mixer-column .lane-header[data-stem], .energy-row[data-stem]")) {
    row.classList.remove("hidden");
    row.removeAttribute("aria-disabled");
  }
}

// Reset the analysis cards (key, scale, confidence ring, loudness)
// between songs so a re-import doesn't flash the previous song's
// numbers before the new ones arrive via SSE.
function resetAnalysisCards() {
  const summaryKey = document.getElementById("summary-key");
  const summaryBpm = document.getElementById("summary-bpm");
  const summaryConfidence = document.getElementById("summary-confidence");
  const loudnessCard = document.getElementById("loudness-card");
  if (summaryKey) summaryKey.textContent = "—";
  if (summaryBpm) summaryBpm.innerHTML = "— <small>BPM</small>";
  if (summaryConfidence) {
    summaryConfidence.textContent = "";
    summaryConfidence.style.removeProperty("--confidence-pct");
    summaryConfidence.classList.add("hidden");
  }
  if (loudnessCard) loudnessCard.classList.add("hidden");
  // The note is about the previous song's numbers (#923).
  hideLoudnessNote();
}

/**
 * The empty studio's lanes: one flat line per stem, where its waveform will be.
 *
 * STEM_NAMES only, deliberately. "original" used to be in this list, giving
 * seven lanes against the six rows the mixer shows with no job loaded, because
 * the mixer hides its original row until one is: `applyStemSelectionFilter` is
 * called here with STEM_NAMES, and original is not in that set. Seven lines
 * beside six faders drifted apart down the stack, and the last of them had no
 * fader at all.
 *
 * The set the mixer shows is the set to draw, so the two are the same list.
 */
function renderPlaceholderTracks() {
  multitrackContainer.innerHTML = "";
  for (const name of STEM_NAMES) {
    const ph = document.createElement("div");
    ph.className = "lane-placeholder";
    ph.dataset.stem = name;
    ph.style.setProperty("--lane-color", STEM_COLORS[name] || "#a0a0a0");
    multitrackContainer.appendChild(ph);
  }
}

const OVERVIEW_WAVE_POINTS = 1500;
const STEM_VU_FPS = 30;
const WAVEFORM_LANE_HEIGHT = 70;
const WAVEFORM_SEPARATOR_HEIGHT = 2;
// The tallest a row grows: the mixer's rail of four 22px cells (M, S, EQ,
// download) plus the separator. A tall window ends the stack early rather
// than stretching every row.
const LANE_ROW_MAX_HEIGHT = 4 * 22 + WAVEFORM_SEPARATOR_HEIGHT;
// The add-track box under the last lane (takeLanes.js, daw.css .add-track-btn
// in the mixer): its height with its margins. The stack counts it in both
// columns, so the two scroll the same distance.
const ADD_TRACK_ROW_HEIGHT = 40;
let visualRenderToken = 0;
// Rows in the stack before any take folder opens (stems, original, tracks).
let _baseVisibleCount = 0;
let stemVuRafId = null;

function isAudioBufferLike(value) {
  return value && typeof value.getChannelData === "function";
}

// When the audio output last had to be rebuilt, and the shortest gap between two
// such rebuilds (audioHealth.js).
let _lastAudioRebuild = -Infinity;
const AUDIO_REBUILD_WINDOW_MS = 30000;

/**
 * Destroy the multitrack view, and close the AudioContext it made for itself
 * (Multitrack creates one per instance and its destroy() leaves it open: one
 * leaked per song loaded). Never the engine's context, which something else
 * plays on.
 */
function destroyMultitrack() {
  const mt = multitrack;
  if (!mt) return;
  const ctx = mt.audioContext;
  mt.destroy();
  setMultitrack(null);
  const shared = ctx && ctx === audioEngine?.audioContext;
  if (ctx && !shared && typeof ctx.close === "function" && ctx.state !== "closed") {
    ctx.close().catch((err) => console.warn("[player] closing the view's audio context failed:", err));
  }
}

// Stems left out of playback for one song, set by a view that owns the
// choice (Streamer's "I play") and cleared when it closes. Read once per load
// by wireUpAudio: the caller reloads the song after a change.
let _playbackExclusion = { jobId: null, names: new Set() };

/** Leave `names` out of `jobId`'s playback from its next load (none: an empty set). */
export function setPlaybackExclusion(jobId, names) {
  _playbackExclusion = { jobId: names?.size ? jobId : null, names: names?.size ? new Set(names) : new Set() };
}

/** The exclusion in force: { jobId, names }. */
export function playbackExclusion() {
  return { jobId: _playbackExclusion.jobId, names: new Set(_playbackExclusion.names) };
}

// The open mode's stem layout for one song (modeStems.js): { jobId, lanes,
// voice, songSelected, extracted }. Read once per load by wireUpAudio, like the
// exclusion above: a change reloads the song.
let _laneLayout = { jobId: null };
// What the last load showed under a layout: { jobId, lanes, original, split, sig }.
let _shownLayout = null;
// The base stems of an Original that is not the job's own file, for its peaks.
let _syntheticOriginal = null;

/** Show `jobId` with `layout` ({ lanes, voice, songSelected }) from its next
 * load; null clears it (the Extract chips decide again). */
export function setLaneLayout(jobId, layout) {
  _laneLayout = jobId && layout
    ? { jobId, lanes: [...layout.lanes], voice: layout.voice || null, songSelected: [...(layout.songSelected || [])], extracted: [...(layout.extracted || [])] }
    : { jobId: null };
}

/** What the loaded song shows: { jobId, lanes, original, split, sig }, or
 * null when it was loaded without a layout. */
export function shownLaneLayout() {
  return _shownLayout ? { ..._shownLayout } : null;
}

function clearOverviewWaveforms() {
  document.querySelector(".stem-waveform-layer")?.remove();
}

function resetStemMeters() {
  for (const meter of document.querySelectorAll(".mini-meter")) {
    meter.style.setProperty("--vu-scale", "0");
    meter.style.setProperty("--vu-peak-pct", "0");
    meter.style.setProperty("--vu-peak-opacity", "0");
  }
  for (const laneVu of mixerEl.querySelectorAll(".lane-vu")) {
    laneVu.style.setProperty("--vu-level", "0%");
    laneVu.style.setProperty("--vu-peak", "0%");
  }
}

function stopStemVuLoop() {
  if (stemVuRafId) {
    cancelAnimationFrame(stemVuRafId);
    stemVuRafId = null;
  }
  resetStemMeters();
}

function ensureOverviewWaveformLayer() {
  let layer = document.querySelector(".stem-waveform-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "stem-waveform-layer";
    multitrackContainer.parentElement?.appendChild(layer);
  }
  return layer;
}

// The add-track box sits after the last extracted stem and above the
// recording tracks, so new tracks land under it. The mixer has the box
// (takeLanes.js) and the waveform column an empty row of the same height at
// the same place, so the lanes under it stay level in both columns.
let _addTrackRowOrder = "";
function placeAddTrackRow(mixOrder, waveOrder) {
  _addTrackRowOrder = String(waveOrder);
  setAddTrackOrder(mixOrder);
  ensureAddTrackSpacer();
}

function ensureAddTrackSpacer() {
  const layer = ensureOverviewWaveformLayer();
  let spacer = layer.querySelector(":scope > .add-track-spacer");
  if (!spacer) {
    spacer = document.createElement("div");
    spacer.className = "add-track-spacer";
    spacer.setAttribute("aria-hidden", "true");
    layer.appendChild(spacer);
  }
  spacer.style.order = _addTrackRowOrder;
}

// Standard DAW-style waveform: track min and max raw sample values per
// pixel column. The signed peaks let us render the natural mirror-
// symmetric shape (top edge follows max, bottom follows min) and keeps
// transient detail that an RMS envelope would smooth away.
function bufferMinMaxPeaks(audioBuffer, count) {
  const ch = audioBuffer.getChannelData(0);
  const binSize = Math.max(1, Math.floor(ch.length / count));
  const peaks = new Array(count);
  for (let i = 0; i < count; i++) {
    const start = i * binSize;
    const end = i === count - 1 ? ch.length : Math.min(ch.length, start + binSize);
    let mn = 0;
    let mx = 0;
    for (let j = start; j < end; j++) {
      const v = ch[j];
      if (v > mx) mx = v;
      else if (v < mn) mn = v;
    }
    peaks[i] = [mn, mx];
  }
  return peaks;
}

// The overview lanes are drawn as discrete vertical bars (mirrored around the
// center line), matching WaveSurfer's barWidth:3 / barGap:2 / barRadius:2 look
// used on the streaming path -- so the engine path (this SVG, from peaks.json)
// is visually identical to the WaveSurfer canvas. We set the SVG viewBox width
// to the bar count and stretch it across the lane (preserveAspectRatio="none"),
// so one viewBox unit == one bar slot. Choosing barCount = laneWidth / 5 makes
// each slot 5px, and a 0.6-unit bar renders as ~3px with a ~2px gap.
// How many bars fit across the current lane width. Falls back to a sane count
// before layout settles. Returned bars are clamped so very narrow panels still
// show a readable waveform. The slot is the detail setting's: Standard is the
// 5px slot the waveform always had, finer detail packs more bars in.
function overviewBarCount() {
  const w = document.querySelector(".waves-column")?.clientWidth || 0;
  const slot = DETAIL_LEVELS[getWaveDetail()].slotPx;
  const t = w > 0 ? Math.round(w / slot) : Math.round(1100 / slot);
  return Math.max(40, t);
}

// The peak tree behind a lane. peaks.json arrives as [min, max] pairs and is
// built into a tree once per array; a lane the browser scanned itself at a
// higher detail (scanDetailTrees) has its own, finer one.
const _pairTrees = new WeakMap();
const _detailTrees = new Map();
function laneTree(name, pairs) {
  const fine = name ? _detailTrees.get(name) : null;
  if (fine) return fine;
  if (!pairs?.length) return null;
  let tree = _pairTrees.get(pairs);
  if (!tree) {
    tree = peakTreeFromPairs(pairs);
    _pairTrees.set(pairs, tree);
  }
  return tree;
}

// The bars of a lane that are drawn now: those on screen plus a margin, not all
// of them. A zoom step used to write one rect per bar of the whole track, 9,300
// on a six lane song at 10x, and lay all of them out again on every wheel
// frame. This is what makes the cost follow the window instead of the zoom.
let _drawnWindow = null;
function barWindowNow(bars) {
  const scroller = document.getElementById("wave-scroll");
  const column = document.querySelector(".waves-column");
  const view = {
    bars,
    contentPx: column?.clientWidth || 0,
    viewPx: scroller?.clientWidth || 0,
    scrollPx: scroller?.scrollLeft || 0,
  };
  return { view, win: barWindow(view) };
}

// One lane's <svg>: a viewBox as wide as the whole lane in bars, with only the
// window's rects in it.
function laneSvgHtml(tree, norm, bars, win) {
  const frac = DETAIL_LEVELS[getWaveDetail()].frac;
  return `<svg class="stem-waveform-svg" viewBox="0 0 ${bars} 48" preserveAspectRatio="none" aria-hidden="true">${barRects(tree, norm, bars, win.lo, win.hi, frac)}</svg>`;
}

function renderOverviewWaveformPath(stemName, tree, norm, color, barCount, orderIndex, win) {
  const layer = ensureOverviewWaveformLayer();
  let row = layer.querySelector(`[data-stem="${stemName}"]`);
  if (!row) {
    row = document.createElement("div");
    row.className = "stem-waveform-row";
    row.dataset.stem = stemName;
    layer.appendChild(row);
  }
  row.style.setProperty("--stem-color", color);
  row.style.order = String(laneOrder(orderIndex));
  // A recording track's lane keeps one element across redraws for the live
  // waveform to anchor to (static/js/capture/liveWave.js): the rewrite below
  // would otherwise replace it on every zoom step.
  const slot = isTakeName(stemName) ? liveSlot(row, stemName) : null;
  // A row is created for every mixer lane, including stems with no audio (e.g.
  // a subset extraction). The rows are flex-distributed across the lane stack,
  // so they only stay 1:1 with the mixer lanes when their count matches; an
  // empty lane renders nothing but keeps that alignment. Without this, fewer
  // waveform rows than lanes stretch to fill the stack and drift off their
  // tracks.
  if (!tree) {
    row.innerHTML = "";
    if (slot) row.appendChild(slot);
    return;
  }
  const bars = barCount || overviewBarCount();
  row.innerHTML = laneSvgHtml(tree, norm, bars, win);
  addLaneDragNugget(row, stemName);
  // A video track's frames (video/videoLane.js). It is picture only: its
  // take's audio is silence, kept for timing, so no waveform is shown.
  const videoLane = isTakeName(stemName) && isVideoLane(stemName);
  row.classList.toggle("video-lane", videoLane);
  if (videoLane) addFilmstrip(row, stemName);
  if (slot) row.appendChild(slot);
}

/** The live-waveform slot of a track lane, made once per row. */
function liveSlot(row, trackId) {
  let slot = row.querySelector(":scope > .take-live-slot");
  if (!slot) {
    slot = document.createElement("div");
    slot.className = "take-live-slot";
    slot.dataset.trackId = trackId;
  }
  return slot;
}

/**
 * The lanes of the open take folders: one per take, newest on top, right
 * under the track's own lane, drawn like any lane and on the same amplitude
 * scale. The take that plays is marked; a click on another one makes that the
 * take that plays (takeLanes.selectTake), and the track's lane follows on the
 * reload.
 */
function renderTakeFolderLanes(layer, laneNames, peaksData, norm, bars, win) {
  const want = new Set();
  for (const folder of takeFolderLanes()) {
    const index = laneNames.indexOf(folder.trackId);
    let after = layer.querySelector(`.stem-waveform-row[data-stem="${folder.trackId}"]`);
    if (index < 0 || !after) continue;
    folder.takes.forEach(({ take, playing }, k) => {
      want.add(take.id);
      let row = layer.querySelector(`.take-folder-lane[data-take-id="${take.id}"]`);
      if (!row) {
        row = document.createElement("div");
        row.className = "stem-waveform-row take-folder-lane";
        row.dataset.takeId = take.id;
        row.dataset.folderOf = folder.trackId;
        // The waves column starts a seek or a loop drag on pointerdown and
        // captures the pointer, which would take the click from this lane.
        // A take lane that does not play is a button, not a place to seek.
        row.addEventListener("pointerdown", (e) => {
          if (!row.classList.contains("playing")) e.stopPropagation();
        });
        row.addEventListener("click", () => selectTake(row.dataset.folderOf, row.dataset.takeId));
      }
      // DOM order follows the stack too, so anything reading rows in document
      // order (the alignment tests do) sees them where they are drawn.
      if (after.nextElementSibling !== row) after.after(row);
      after = row;
      row.classList.toggle("playing", playing);
      row.classList.remove("choosing");
      row.title = playing ? t("rec.folder.playing") : t("rec.folder.laneTitle", { take: take.label || take.id });
      row.style.setProperty("--stem-color", STEM_COLORS[folder.trackId] || "#a0a0a0");
      row.style.order = String(takeLaneOrder(index, k));
      const takeTree = laneTree(null, peaksData?.[take.id]);
      row.innerHTML = takeTree ? laneSvgHtml(takeTree, norm, bars, win) : "";
      const name = document.createElement("span");
      name.className = "take-folder-lane-name";
      name.textContent = take.label || take.id;
      row.appendChild(name);
    });
  }
  for (const row of layer.querySelectorAll(".take-folder-lane")) {
    if (!want.has(row.dataset.takeId)) row.remove();
  }
}

// The handle for dragging this lane's slice of the loop out. One per lane, so
// which track a drag produces is a matter of looking at it rather than
// remembering.
//
// Added after the art, not with the row: the row's innerHTML is rewritten on
// every redraw and a zoom step is a redraw, so anything placed inside it when
// the row was created is gone by the second wheel notch. Only lanes that drew
// something get one; a lane with no audio has nothing to hand over.
//
// The waveform layer is pointer-events: none so it never swallows a click
// meant for the loop underneath. The nugget puts its own back, in CSS.
function addLaneDragNugget(row, stemName) {
  const nugget = document.createElement("div");
  nugget.className = "lane-drag-nugget";
  nugget.dataset.laneDragOut = stemName;
  nugget.draggable = true;
  nugget.title = t("loop.dragOutStem", { name: STEM_DISPLAY[stemName] || stemName });
  row.appendChild(nugget);
}

// The lane set must mirror the mixer/multitrack lanes (orderedNames in
// wireUpAudio): "original" plus the stems when an original lane is present,
// otherwise just the stems, and only the stems this job has (visibleStemOrder).
function overviewLaneNames(stems) {
  const present = new Set(stems.map((s) => s.name));
  const order = visibleStemOrder(present);
  return present.has("original") ? ["original", ...order] : order;
}

// What the overview bars were last drawn from, so a zoom change can redraw them
// at the new resolution without reloading the track. Zoom widens .waves-column,
// overviewBarCount() reads that width, and the bars come back the same 3px wide
// with more of them -- redrawing is what keeps the art identical, where
// stretching the same SVG would smear it.
let _overviewSource = null;
// Loudest peak per drawn lane, from the last overview render.
const _overviewLaneMax = new Map();

function rerenderOverviewWaveforms() {
  if (!_overviewSource) return;
  renderAllOverviewWaveformsFromPeaks(_overviewSource.stems, _overviewSource.data);
}
setOverviewRerenderFn(rerenderOverviewWaveforms);

function renderAllOverviewWaveformsFromPeaks(stems, peaksData) {
  _overviewSource = { stems, data: peaksData };
  const laneNames = overviewLaneNames(stems);
  // Only the extracted/selected stems (plus original) get a waveform, even if
  // peaks.json carries data for stems the user didn't keep (Demucs separates
  // all 6 internally). Every lane still gets a ROW so the overlay stays aligned;
  // non-selected lanes just render empty.
  const present = new Set(stems.map((s) => s.name));
  let globalMax = 0;
  _overviewLaneMax.clear();
  const trees = new Map();
  for (const name of laneNames) {
    if (!present.has(name)) continue;
    const tree = laneTree(name, peaksData[name]);
    if (!tree) continue;
    trees.set(name, tree);
    _overviewLaneMax.set(name, tree.laneMax);
    if (tree.laneMax > globalMax) globalMax = tree.laneMax;
  }
  const norm = globalMax > 0 ? 1 / globalMax : 0;
  const bars = overviewBarCount();
  const { win } = barWindowNow(bars);
  _drawnWindow = { bars, lo: win.lo, hi: win.hi, norm };
  laneNames.forEach((name, i) => {
    renderOverviewWaveformPath(name, present.has(name) ? trees.get(name) || null : null, norm, STEM_COLORS[name] || "#a0a0a0", bars, i, win);
  });
  renderTakeFolderLanes(ensureOverviewWaveformLayer(), laneNames, peaksData, norm, bars, win);
  ensureAddTrackSpacer();
  // The EQ tabs live in the lane rows just rewritten, and an open EQ panel
  // goes right under its lane.
  syncEqRows();
  // The live waveform of a take being recorded (capture/liveWave.js) re-reads
  // its lane's place and hands over to these bars on this event.
  document.dispatchEvent(new CustomEvent("stemdeck:overview-drawn"));
}

// A scroll that carries the screen past the bars that were drawn draws the
// next ones. Only the <svg>s are touched: the rows keep their drag handles, EQ
// tabs and video frames, and the bar count (and so the picture's scale) is the
// same, so nothing else has to know. Most scroll events find the window still
// covers the screen and do nothing.
let _windowRaf = 0;
function scheduleBarWindow() {
  if (_windowRaf || !_overviewSource || !_drawnWindow) return;
  const { view } = barWindowNow(_drawnWindow.bars);
  if (windowCovers(_drawnWindow, view)) return;
  _windowRaf = requestAnimationFrame(() => {
    _windowRaf = 0;
    redrawBarWindow();
  });
}

function redrawBarWindow() {
  if (!_overviewSource || !_drawnWindow) return;
  const { bars, norm } = _drawnWindow;
  const { view, win } = barWindowNow(bars);
  if (windowCovers(_drawnWindow, view)) return;
  _drawnWindow = { bars, lo: win.lo, hi: win.hi, norm };
  const frac = DETAIL_LEVELS[getWaveDetail()].frac;
  const layer = ensureOverviewWaveformLayer();
  const data = _overviewSource.data;
  for (const row of layer.querySelectorAll(".stem-waveform-row")) {
    const svg = row.querySelector(":scope > .stem-waveform-svg");
    if (!svg) continue;
    const name = row.dataset.stem || row.dataset.takeId;
    const tree = row.dataset.takeId ? laneTree(null, data?.[row.dataset.takeId]) : laneTree(name, data?.[name]);
    if (tree) svg.innerHTML = barRects(tree, norm, bars, win.lo, win.hi, frac);
  }
}

// The detail setting above Standard. The server's peaks.json holds 3,000 points
// a stem, one per 100 ms on a five minute song, which is what hides a snare
// from the kick beside it. When the song is decoded in the browser anyway the
// lanes are scanned again from the samples at the level's own resolution
// (waveBars.js DETAIL_LEVELS), once per level change and never per zoom step:
// the bars are read out of the tree, which is O(log n) a bar. A song that is
// streamed (too long to decode) has only peaks.json, so there the setting
// draws narrower bars from the same points, and says so in its description.
let _detailSource = null; // { stems, decoded: Map, token } of the song on screen
let _detailGen = 0;

function registerDetailSource(stems, decoded, token) {
  _detailSource = { stems, decoded, token };
  // Standard draws from the stored peaks, which are already on screen.
  if (getWaveDetail() > 0) applyWaveDetail();
}

function forgetDetailSource() {
  _detailSource = null;
  _detailGen += 1;
  _detailTrees.clear();
}

async function applyWaveDetail() {
  const gen = ++_detailGen;
  const level = getWaveDetail();
  const src = _detailSource;
  const fresh = new Map();
  if (level > 0 && src) {
    for (const stem of src.stems) {
      const buf = src.decoded.get(stem.name);
      if (!isAudioBufferLike(buf)) continue;
      const points = detailPointCount(buf.duration, level);
      if (points > 0) fresh.set(stem.name, peakTreeFromSamples(buf.getChannelData(0), points));
      // One stem a turn, so the lanes and the transport keep answering while a
      // long song is scanned.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (gen !== _detailGen || src.token !== visualRenderToken) return;
    }
  }
  if (gen !== _detailGen) return;
  _detailTrees.clear();
  for (const [name, tree] of fresh) _detailTrees.set(name, tree);
  rerenderOverviewWaveforms();
}
onWaveDetailChange(() => { applyWaveDetail(); });
waveScroll?.addEventListener("scroll", scheduleBarWindow, { passive: true });

/**
 * The loudest peak of every drawn lane except `exclude`: the shared
 * normalisation a live take waveform needs, so it is drawn at the height the
 * finished lane will have (capture/liveWave.js).
 */
export function overviewPeakMax(exclude) {
  let max = 0;
  for (const [name, v] of _overviewLaneMax) if (name !== exclude && v > max) max = v;
  return max;
}

/**
 * The overview peaks the lanes were last drawn from, read only:
 * { stems, data: { stem: [[min, max], ...] } }, or null before a song's peaks
 * arrived (or when its lanes were drawn from decoded audio instead). Streamer
 * Mode draws its waveform bars from these (streamer/streamer.js).
 */
export function overviewPeaks() {
  return _overviewSource;
}

// Normalize all stems to a single shared max so the overview waveforms
// preserve real amplitude relationships (drums tall, piano short),
// matching what a DAW shows. Per-stem normalization made every lane
// fill its row regardless of how loud the stem actually was.
function renderAllOverviewWaveforms(stems, decodedMap) {
  const laneNames = overviewLaneNames(stems);
  const peaksByStem = {};
  for (const name of laneNames) {
    const buf = decodedMap.get(name);
    if (!isAudioBufferLike(buf)) continue;
    // Scanned once per track, at the finest resolution any zoom will ask for.
    // bufferMinMaxPeaks walks every sample, so doing this per zoom step would
    // re-read the whole song per stem on each wheel notch. The bars are
    // downsampled from this cache instead, which is what peaks.json already is
    // -- the two sources are the same shape from here on, they just differ in
    // how many points they carry.
    peaksByStem[name] = bufferMinMaxPeaks(buf, OVERVIEW_WAVE_POINTS * WAVE_ZOOM_MAX);
  }
  renderAllOverviewWaveformsFromPeaks(stems, peaksByStem);
}

function renderDecodedStemVisuals(stemName, audioBuffer, color) {
  if (!isAudioBufferLike(audioBuffer)) return;
  renderRealMiniWave(stemName, audioBuffer, color);
}

// Set the song-level "Stem Energy" panel from each stem's overall RMS.
// Without this baseline the bars sit at 0% until the user hits play
// (because audio.js only writes per-frame during active playback) and
// look like static placeholders. Normalizing all stems to the loudest
// one's RMS gives a meaningful relative balance ("drums dominate, piano
// quiet"), which is what a DAW-style energy panel is supposed to show.
// Once playback starts, audio.js's per-frame writes override these
// baseline values for real-time pulsing.
function renderStemEnergyBaseline(stems, decodedMap) {
  const rmsByStem = new Map();
  let maxRms = 0;
  for (const stem of stems) {
    const buf = decodedMap.get(stem.name);
    if (!isAudioBufferLike(buf)) continue;
    const ch = buf.getChannelData(0);
    if (!ch?.length) continue;
    let sum = 0;
    for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
    const rms = Math.sqrt(sum / ch.length);
    rmsByStem.set(stem.name, rms);
    if (rms > maxRms) maxRms = rms;
  }
  if (maxRms <= 0) return;
  for (const [name, rms] of rmsByStem) {
    const pct = Math.round((rms / maxRms) * 100);
    const row = document.querySelector(`.energy-row[data-stem="${name}"]`);
    if (!row) continue;
    const bar = row.querySelector("b");
    const txt = row.querySelector("em");
    if (bar) bar.style.setProperty("--v", `${pct}%`);
    if (txt) txt.textContent = `${pct}%`;
  }
}

// Energy baseline for the streaming/chunked path, derived from peaks.json
// instead of decoded PCM. Uses the RMS of each stem's bin peak-amplitudes as a
// loudness proxy; all stems use the same measure and are normalized to the
// loudest, so the relative balance ("drums dominate, piano quiet") is faithful
// even though the absolute value differs from a true PCM RMS. Live playback
// pulsing then comes from startAnalyserVuLoop.
function renderStemEnergyBaselineFromPeaks(stems, peaks) {
  const valByStem = new Map();
  let maxV = 0;
  for (const stem of stems) {
    const pts = peaks[stem.name];
    if (!pts?.length) continue;
    let sum = 0;
    for (const [mn, mx] of pts) {
      const a = Math.max(Math.abs(mn), Math.abs(mx));
      sum += a * a;
    }
    const v = Math.sqrt(sum / pts.length);
    valByStem.set(stem.name, v);
    if (v > maxV) maxV = v;
  }
  if (maxV <= 0) return;
  for (const [name, v] of valByStem) {
    const pct = Math.round((v / maxV) * 100);
    const row = document.querySelector(`.energy-row[data-stem="${name}"]`);
    if (!row) continue;
    const bar = row.querySelector("b");
    const txt = row.querySelector("em");
    if (bar) bar.style.setProperty("--v", `${pct}%`);
    if (txt) txt.textContent = `${pct}%`;
  }
}

function buildStemVuEnvelope(audioBuffer) {
  if (!isAudioBufferLike(audioBuffer)) return [];
  const ch = audioBuffer.getChannelData(0);
  const sampleRate = audioBuffer.sampleRate || 44100;
  const duration = audioBuffer.duration || (ch.length / sampleRate);
  const frameCount = Math.max(1, Math.ceil(duration * STEM_VU_FPS));
  const hop = Math.max(1, Math.floor(sampleRate / STEM_VU_FPS));
  const win = Math.max(1, Math.floor(sampleRate * 0.045));
  const env = new Float32Array(frameCount);
  let max = 0;
  for (let i = 0; i < frameCount; i++) {
    const center = Math.min(ch.length - 1, i * hop);
    const start = Math.max(0, center - Math.floor(win / 2));
    const end = Math.min(ch.length, start + win);
    let sum = 0;
    let peak = 0;
    for (let j = start; j < end; j++) {
      const v = Math.abs(ch[j]);
      sum += v * v;
      if (v > peak) peak = v;
    }
    const rms = Math.sqrt(sum / Math.max(1, end - start));
    const level = rms * 0.78 + peak * 0.22;
    env[i] = level;
    if (level > max) max = level;
  }
  if (max <= 0) return env;
  for (let i = 0; i < env.length; i++) {
    env[i] = Math.min(1, Math.sqrt(env[i] / max));
  }
  return env;
}

function stemVuGain(stemName) {
  const state = mixerState[stemName];
  if (!state) return 0;
  // Derived from trackIndex (the lanes actually mounted for THIS job) rather
  // than the fixed TRACK_NAMES, so a solo on a lead_vocals/backing_vocals
  // lane (#275) is honored the same as any of the base 6.
  const anySolo = Object.keys(trackIndex).some((name) => mixerState[name]?.soloed);
  if (state.muted || (anySolo && !state.soloed)) return 0;
  return Math.max(0, state.volume);
}

function startStemVuLoop(stems, decodedMap, token) {
  stopStemVuLoop();
  const meters = stems.map((stem) => ({
    name: stem.name,
    env: buildStemVuEnvelope(decodedMap.get(stem.name)),
    miniMeterEl: document.querySelector(`.stem-list [data-stem="${stem.name}"] .mini-meter`),
    vuEl: mixerEl.querySelector(`.lane-vu[data-stem="${stem.name}"]`),
    peak: 0,
    peakHold: 0,
    holdFrames: 0,
    lastPeakPct: -1,
    lastHoldPct: -1,
    lastLevelPct: -1,
  })).filter((m) => m.env.length && (m.miniMeterEl || m.vuEl));

  if (!meters.length) return;
  const tick = () => {
    if (token !== visualRenderToken || !multitrack) return;
    // When the Web Audio engine owns playback, the multitrack is silent — read
    // the clock/transport state from the engine so the meters track real audio.
    const src = audioEngine ?? multitrack;
    const playing = src.isPlaying?.() ?? false;
    const time = src.getCurrentTime?.() ?? 0;
    for (const m of meters) {
      const idx = Math.max(0, Math.min(m.env.length - 1, Math.floor(time * STEM_VU_FPS)));
      const gain = stemVuGain(m.name);
      const input = playing && gain > 0 ? Math.min(1, m.env[idx] * gain) : 0;
      if (gain <= 0) {
        m.peak = 0;
        m.peakHold = 0;
        m.holdFrames = 0;
      }
      const nextPeak = input > m.peak ? input : Math.max(0, m.peak - 0.018);
      m.peak = nextPeak;

      if (input > m.peakHold) {
        m.peakHold = input;
        m.holdFrames = 28;
      } else if (m.holdFrames > 0) {
        m.holdFrames -= 1;
      } else {
        m.peakHold = Math.max(0, m.peakHold - 0.025);
      }

      const lvlPct = Math.round(input * 100);
      const peakPct = Math.round(nextPeak * 100);
      const holdPct = Math.round(m.peakHold * 100);

      if (m.miniMeterEl) {
        if (peakPct !== m.lastPeakPct) {
          m.miniMeterEl.style.setProperty("--vu-scale", nextPeak.toFixed(3));
        }
        if (holdPct !== m.lastHoldPct) {
          m.miniMeterEl.style.setProperty("--vu-peak-pct", String(holdPct));
          m.miniMeterEl.style.setProperty("--vu-peak-opacity", m.peakHold > 0.04 ? "1" : "0");
        }
      }
      if (m.vuEl) {
        if (lvlPct !== m.lastLevelPct) m.vuEl.style.setProperty("--vu-level", `${lvlPct}%`);
        if (holdPct !== m.lastHoldPct) m.vuEl.style.setProperty("--vu-peak", `${holdPct}%`);
      }
      m.lastLevelPct = lvlPct;
      m.lastPeakPct = peakPct;
      m.lastHoldPct = holdPct;
    }
    stemVuRafId = requestAnimationFrame(tick);
  };
  stemVuRafId = requestAnimationFrame(tick);
}

// Real-time VU for the chunked/streaming path, driven by the engine's live
// per-stem AnalyserNodes (post-gain, so volume/mute/solo are reflected in the
// signal). Mirrors startStemVuLoop's peak-hold + CSS-var output; only the level
// source differs (live RMS vs a precomputed envelope). stemVuGain gates to 0 for
// an instant drop on mute/solo rather than waiting for the gain ramp.
function startAnalyserVuLoop(stems, engine, token) {
  stopStemVuLoop();
  const meters = stems.map((stem) => {
    const analysers = engine.getAnalysers?.(stem.name)
      ?? [engine.getAnalyser?.(stem.name)].filter(Boolean);
    if (!analysers.length) return null;
    return {
      name: stem.name,
      analysers,
      // Float rather than byte samples. On a dB scale the 8-bit path's own
      // quantisation step, one part in 128, is -42 dBFS: it would light every
      // meter to roughly a third of full even over silence.
      data: analysers.map((analyser) => new Float32Array(analyser.fftSize)),
      miniMeterEl: document.querySelector(`.stem-list [data-stem="${stem.name}"] .mini-meter`),
      vuEl: mixerEl.querySelector(`.lane-vu[data-stem="${stem.name}"]`),
      peak: 0,
      peakHold: 0,
      holdFrames: 0,
      lastPeakPct: -1,
      lastHoldPct: -1,
      lastLevelPct: -1,
    };
  }).filter((m) => m && (m.miniMeterEl || m.vuEl));

  if (!meters.length) return;
  const tick = () => {
    if (token !== visualRenderToken || !multitrack) return;
    const src = audioEngine ?? multitrack;
    const playing = src.isPlaying?.() ?? false;
    for (const m of meters) {
      const gain = stemVuGain(m.name);
      let input = 0;
      if (playing && gain > 0) {
        let sum = 0;
        let samples = 0;
        for (let a = 0; a < m.analysers.length; a++) {
          const analyser = m.analysers[a];
          const data = m.data[a];
          analyser.getFloatTimeDomainData(data);
          samples = Math.max(samples, data.length);
          for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        }
        // Summed across the group's analysers, so a control group like
        // "original" meters the power of everything it plays, not one source.
        input = vuLevel(Math.sqrt(sum / Math.max(1, samples)));
      } else {
        m.peak = 0;
        m.peakHold = 0;
        m.holdFrames = 0;
      }
      const nextPeak = input > m.peak ? input : Math.max(0, m.peak - 0.018);
      m.peak = nextPeak;

      if (input > m.peakHold) {
        m.peakHold = input;
        m.holdFrames = 28;
      } else if (m.holdFrames > 0) {
        m.holdFrames -= 1;
      } else {
        m.peakHold = Math.max(0, m.peakHold - 0.025);
      }

      const lvlPct = Math.round(input * 100);
      const peakPct = Math.round(nextPeak * 100);
      const holdPct = Math.round(m.peakHold * 100);

      if (m.miniMeterEl) {
        if (peakPct !== m.lastPeakPct) {
          m.miniMeterEl.style.setProperty("--vu-scale", nextPeak.toFixed(3));
        }
        if (holdPct !== m.lastHoldPct) {
          m.miniMeterEl.style.setProperty("--vu-peak-pct", String(holdPct));
          m.miniMeterEl.style.setProperty("--vu-peak-opacity", m.peakHold > 0.04 ? "1" : "0");
        }
      }
      if (m.vuEl) {
        if (lvlPct !== m.lastLevelPct) m.vuEl.style.setProperty("--vu-level", `${lvlPct}%`);
        if (holdPct !== m.lastHoldPct) m.vuEl.style.setProperty("--vu-peak", `${holdPct}%`);
      }
      m.lastLevelPct = lvlPct;
      m.lastPeakPct = peakPct;
      m.lastHoldPct = holdPct;
    }
    stemVuRafId = requestAnimationFrame(tick);
  };
  stemVuRafId = requestAnimationFrame(tick);
}

// The metronome holds nodes on the engine's unpitched bus, so it must never
// outlive the engine that owns them. Called at every engine teardown site.
function teardownMetronome() {
  if (metronome) {
    metronome.destroy();
    setMetronome(null);
  }
  // Flushes any debounced save before dropping the grid, so switching tracks
  // mid-edit never loses the last correction.
  destroyBeatGrid();
  setBeatGridAvailable(false);
  // The grid is gone: a Bars ruler built from it must not outlive it (#1427).
  notifyRulerGridChanged();
}

// The artist catalog.js puts beside the title (#699) goes with the title, or
// the next import's card names the previous track's band.
function hideNowPlayingArtist() {
  const artist = document.getElementById("np-artist");
  if (!artist) return;
  artist.textContent = "";
  artist.title = "";
  artist.hidden = true;
}

export function destroyPlayer() {
  clearLoadingTimers();
  forgetDetailSource();
  document.querySelector(".app")?.classList.remove("is-import");
  document.querySelector(".app")?.classList.remove("engine-waveforms");
  document.querySelector(".app")?.classList.add("no-track");
  destroySections();
  destroyTimelineTags();
  stopStemVuLoop();
  resetSpeed();
  resetPitch();
  updatePitchAvailability(false);
  teardownMetronome();
  updateMetronomeAvailability(null, t("click.reason.loadTrack"));
  setExportClickAvailable(false);
  if (audioEngine) {
    audioEngine.destroy();
    setAudioEngine(null);
  }
  destroyMultitrack();
  renderPlaceholderTracks();
  clearOverviewWaveforms();
  setEqContext({ jobId: null, lanes: [], enabled: false });
  for (const row of mixerEl.querySelectorAll(".lane-header")) {
    const dl = row.querySelector(".lane-dl");
    if (dl) {
      dl.href = "#";
      dl.removeAttribute("download");
    }
  }
  resetMixerState();
  resetMasterForSong();
  refreshMixerVisuals();
  setLaneControlsEnabled(false);
  // Reset static rows, then keep the pre-import shell to extractable stems
  // only. wireUpAudio will re-apply the exact returned-track set.
  clearStemSelectionFilter();
  applyStemSelectionFilter(new Set(STEM_NAMES));
  npThumb.classList.remove("loaded");
  npThumb.removeAttribute("src");
  // Otherwise the empty studio keeps the last track's format in the square.
  paintNowPlayingArt("");

  rulerTime.innerHTML = '<div class="playhead-marker" aria-hidden="true"><svg viewBox="0 0 10 10" width="10" height="10"><polygon points="0,0 10,0 5,8" fill="#e54e4e"></polygon></svg></div>';
  wavesGrid.innerHTML = "";

  titleEl.textContent = "";
  hideNowPlayingArtist();
  bpmChip.textContent = "\u2014 BPM";
  keyChip.textContent = "\u2014 \u2014";
  stemsChip.textContent = t("footer.stemsPlaceholder");
  timeEl.textContent = "00:00 / 00:00";
  resetAnalysisCards();

  for (const row of document.querySelectorAll(".energy-row")) {
    const bar = row.querySelector("b");
    const txt = row.querySelector("em");
    if (bar) bar.style.setProperty("--v", "0%");
    if (txt) txt.textContent = "0%";
  }
  setTotalDuration(0);
  setLoopEnabled(false);
  setLoopStart(0);
  setLoopEnd(0);
  setTrackIndex({});
  applyWaveZoom();
  buildPresenceRuler(0);
  updateFooterTimes(0);
  updatePresencePlayhead(0);
  if (waveScroll) waveScroll.scrollLeft = 0;
  loopBtn.classList.remove("active");
  playBtn.classList.remove("playing");
  stopBtn.classList.remove("stopped");
  loopRegionEl.classList.add("hidden");
}

export function renderEmptyShell() {
  document.querySelector(".app")?.classList.remove("is-import");
  document.querySelector(".app")?.classList.add("no-track");
  stopStemVuLoop();
  syncTakeLanes(null, []); // no track, no takes
  setEqContext({ jobId: null, lanes: [], enabled: false });
  ensureMixerStateDefaults();
  mixerEl.innerHTML = "";
  // lead_vocals/backing_vocals (#275) get rows too, built once here like the
  // base 6 -- applyStemSelectionFilter (below) hides them by default since no
  // job is loaded yet, and shows them in place of "vocals" once one is. So do
  // the nine parts a DeFormer song keeps beside guitar and other (job.parts):
  // hidden until a song has the whole family, then shown in its parent's place.
  for (const name of ["original", ...STEM_NAMES, ...EXTRA_STEM_NAMES, ...NATIVE_PART_NAMES]) {
    const { row } = renderMixerRow({ name, url: "#" });
    mixerEl.appendChild(row);
  }
  requestAnimationFrame(() => _applyLaneHeight(1 + STEM_NAMES.length));
  applyStemSelectionFilter(new Set(STEM_NAMES));
  titleEl.textContent = t("player.readyToImport");
  hideNowPlayingArtist();
  bpmChip.textContent = "\u2014 BPM";
  keyChip.textContent = "\u2014 \u2014";
  stemsChip.textContent = t("footer.stemsPlaceholder");
  timeEl.textContent = "00:00 / 00:00";
  resetAnalysisCards();
  renderPlaceholderTracks();
  clearOverviewWaveforms();
  setLaneControlsEnabled(false);
}

// Same reasoning as the bootstrap ordering above: STEM_DISPLAY-derived text is
// a one-time snapshot, not a live binding, so a language switch while no track
// is loaded needs an explicit re-render. Guarded on "no-track" so this never
// clobbers a real, already-loaded track's mixer with the empty shell.
onLanguageChange(() => {
  if (document.querySelector(".app")?.classList.contains("no-track")) renderEmptyShell();
});

function renderAllMiniWaves(mt, stems) {
  const wsArr = mt.wavesurfers || mt._wavesurfers;
  if (!wsArr?.length) return;
  stems.forEach((stem) => {
    const i = trackIndex[stem.name];
    if (i === undefined) return;
    const ws = wsArr[i];
    if (!ws) return;
    const color = STEM_COLORS[stem.name] || "#a0a0a0";
    const tryRender = () => {
      const buf = ws.getDecodedData?.();
      if (isAudioBufferLike(buf)) {
        renderDecodedStemVisuals(stem.name, buf, color);
        return true;
      }
      return false;
    };
    if (!tryRender()) ws.once?.("decode", tryRender);
  });
}

let _loadingShownAt = 0;
const _LOADING_MIN_MS = 900;
let _currentStems = [];
// The open song's name, which the file names this side builds start with.
let _currentTitle = "";

/**
 * The song `jobId` was renamed in the library (trackRename.js). When it is the
 * one open, the next export this side names takes the new name, as the
 * server's own exports do. Nothing for any other song.
 */
export function setCurrentTitle(jobId, title) {
  if (!jobId || jobId !== currentJobId) return;
  _currentTitle = title || "";
}
// Whether the current job has a preserved video track (mp4 upload). Gates the
// "Export Mix (with video)" item (CSS .has-video) and downloadCurrentVideo().
let _currentHasVideo = false;

export function setWaveformLoading(loading, phrase) {
  const el = document.getElementById("waveLoadingOverlay");
  if (!el) return;
  if (loading) {
    _loadingShownAt = performance.now();
    const phraseEl = document.getElementById("waveLoadingPhrase");
    if (phraseEl && phrase !== undefined) phraseEl.textContent = phrase;
    else if (phraseEl && !phraseEl.textContent) phraseEl.textContent = t("player.stillLoadingWaveform");
    el.classList.remove("hidden");
  } else {
    const elapsed = performance.now() - _loadingShownAt;
    const delay = Math.max(0, _LOADING_MIN_MS - elapsed);
    window.setTimeout(() => {
      el.classList.add("hidden");
      el.classList.remove("stalled");
      const phraseEl = document.getElementById("waveLoadingPhrase");
      if (phraseEl) phraseEl.textContent = "";
    }, delay);
  }
}

export function buildStripStems() {
  const container = document.getElementById("appbarStripStems");
  if (!container) return;
  container.innerHTML = "";
  for (const name of STEM_NAMES) {
    const color = STEM_COLORS[name];
    // A parent is lit when it or any of its DeFormer parts is picked.
    const active = selectedStems.has(name) || (PARTS[name] || []).some((p) => selectedStems.has(p));
    const sq = document.createElement("div");
    sq.className = "strip-sq strip-sq-stem" + (active ? "" : " inactive");
    sq.dataset.stem = name;
    if (active) sq.style.cssText = `background:${color}1a;border-color:${color}44;color:${color}`;
    const srcSvg = document.querySelector(`.stem-choice[data-stem="${name}"] svg`);
    if (srcSvg) sq.appendChild(srcSvg.cloneNode(true));
    container.appendChild(sq);
  }
}

// The lane count the panel is currently laid out for, and the observer that
// re-fits it. _applyLaneHeight divides the wave panel's height between the
// lanes, so it has to run again whenever that height changes -- which it now
// does on demand, because collapsing a panel (#480) hands its height straight
// to this one. Without this the lanes keep the size they were given at load and
// the reclaimed space becomes a gap under them: 141px of it with all three
// panels collapsed.
let _laneCount = 0;
let _laneFitObs = null;

function _watchLaneFit(count) {
  _laneCount = count;
  _laneFitObs?.disconnect();
  const panel = document.querySelector(".daw-wave-panel");
  if (!panel) return;
  // The panel is flex: 1 inside a fixed-height column, so its own height comes
  // from its parent and never from the lanes. Writing lane heights from here
  // cannot feed the observer its own output.
  _laneFitObs = new ResizeObserver(() => {
    // Only where the SVG overlay is the visible waveform. On the streaming path
    // the lanes are WaveSurfer canvases sized when the tracks are created, and
    // setOptions only re-renders the ones that have audio: a lane for a stem
    // the user did not extract keeps its old height and the two columns drift
    // apart. Measured on a six-lane job with two empty: 93, 93, 93, 70, 70, 93
    // against mixer rows all at 95. Leaving that path at its load-time height
    // costs it the reclaimed space and keeps it aligned, which is the better
    // trade for an opt-out path.
    if (!document.querySelector(".app")?.classList.contains("engine-waveforms")) return;
    if (_laneCount > 0) _applyLaneHeight(_laneCount);
  });
  _laneFitObs.observe(panel);
}

function _syncVisibleCount() {
  document.querySelector(".app")?.style.setProperty(
    "--visible-track-count", String(_baseVisibleCount + takeFolderRowCount()),
  );
  syncTakeFolderOrder();
  syncEqRowOrder();
}

// A take folder opened or closed: the stack has more or fewer rows, so both
// columns are laid out again and the lanes redrawn, without reloading audio.
document.addEventListener("stemdeck:take-folders-changed", () => {
  if (!currentJobId) return;
  _syncVisibleCount();
  if (_laneCount > 0) _applyLaneHeight(_laneCount);
  rerenderOverviewWaveforms();
});

// An EQ panel opened or closed under a lane: the same, with a taller row
// (eq/eqRows.js). The redraw puts the panel rows in place.
document.addEventListener("stemdeck:eq-rows-changed", () => {
  if (!currentJobId) return;
  _syncVisibleCount();
  if (_laneCount > 0) _applyLaneHeight(_laneCount);
  rerenderOverviewWaveforms();
});

// Practice and DAW: the add-track row and the EQ panels come and go.
onModeChange(() => {
  if (!currentJobId) return;
  _syncVisibleCount();
  if (_laneCount > 0) _applyLaneHeight(_laneCount);
});

function _applyLaneHeight(count) {
  // Open take folders are rows like any lane, in both columns.
  count += takeFolderRowCount();
  const wavePanel = document.querySelector(".daw-wave-panel");
  const panelH = wavePanel?.clientHeight ?? 0;
  // One row is a lane plus its separator, and BOTH columns have to agree on
  // that number or they drift apart down the stack. They did: every mixer row
  // draws its own 2px bottom border, so the mixer stack was count * (lane + 2),
  // while the waveform column was told count * lane + (count - 1) * 2 -- one
  // separator short. Two pixels over six lanes, which is why a stem name and
  // its waveform ended up on different lines by the bottom of the mixer.
  //
  // So the row is the unit. Divide the panel by the row count, up to
  // LANE_ROW_MAX_HEIGHT, and give the mixer and the waveform column exactly
  // the same total.
  //
  // An open EQ panel is a row of its own fixed height in both columns
  // (eq/eqRows.js); the lanes share what the panels leave.
  // The add-track row is DAW's only (mode.js): Practice has none.
  const addRow = isPractice() ? 0 : ADD_TRACK_ROW_HEIGHT;
  const { rowH, stackH } = laneLayout(panelH, count, eqPanelsHeight() + addRow, WAVEFORM_LANE_HEIGHT + WAVEFORM_SEPARATOR_HEIGHT, LANE_ROW_MAX_HEIGHT);
  const appEl = document.querySelector(".app");
  appEl?.style.setProperty("--lane-h", `${rowH}px`);
  appEl?.style.setProperty("--wave-widget-track-stack-h", `${stackH}px`);
  // The drawable height inside a row, which is what the multitrack is given.
  return rowH - WAVEFORM_SEPARATOR_HEIGHT;
}

// The loading overlay's stall and give-up timers. Kept so the next load and
// destroyPlayer() can clear them: a pending timer holds this whole scope (the
// multitrack and its context) for up to a minute after the song is gone.
let _loadingTimers = [];
function clearLoadingTimers() {
  for (const id of _loadingTimers) window.clearTimeout(id);
  _loadingTimers = [];
}

export function wireUpAudio(jobId, stems, duration, thumbnail, title = "", peaksPromise = null, hasVideo = false, videoStatus = null) {
  const rawStems = stems.filter((stem) => stem?.name && stem?.url);
  // Recorded takes ride along in `stems` as lanes named by take id. They must
  // be registered before the mix state loads, so their volume and mute are
  // restored with everything else.
  syncTakeLanes(jobId, stems);
  const app = document.querySelector(".app");
  app?.classList.remove("is-import");
  app?.classList.remove("no-track");
  setWaveformLoading(true);
  stopStemVuLoop();
  destroyMultitrack();
  // Here, not on the engine path below: the transport reads
  // `audioEngine ?? multitrack`, so an engine left over from the previous song
  // would take Play on a song that plays on the streaming path.
  if (audioEngine) { audioEngine.destroy(); setAudioEngine(null); }
  playBtn.classList.remove("playing");
  stopBtn.classList.remove("stopped");
  resetPitch();
  updatePitchAvailability(false);
  visualRenderToken += 1;
  const token = visualRenderToken;
  forgetDetailSource();
  clearLoadingTimers();
  _loadingTimers = [
    window.setTimeout(() => {
      const el = document.getElementById("waveLoadingOverlay");
      if (token === visualRenderToken && el && !el.classList.contains("hidden")) {
        el.classList.add("stalled");
      }
    }, 20000),
    window.setTimeout(() => {
      if (token === visualRenderToken) setWaveformLoading(false);
    }, 60000),
  ];
  setCurrentJobId(jobId);
  songOpened(); // where its first sound is, for "Skip silence at the start"
  resetMasterForSong();
  setTotalDuration(duration || 0);
  refreshMixerVisuals();
  // The parts of a family the open mode's layout did not pick open muted
  // (partChoice.js layoutLanes): the family stays whole as lanes.
  const mutedParts = _laneLayout.jobId === jobId
    ? layoutLanes(_laneLayout, new Set(rawStems.map((s) => s.name))).muted
    : [];
  const mixReady = loadMixIntoState(jobId, stems.map((s) => s.name), { muted: mutedParts })
    .then(() => {
      if (currentJobId !== jobId) return;
      refreshMixerVisuals();
      // The song's saved EQs, into whichever engine is up (or none yet: the
      // engine's ready handler applies them again).
      applyAllLaneEq();
      // The effects chains (Advanced mode only; none anywhere else).
      applyAllLaneChains();
      // Karaoke Mode applies its stem defaults after this, never before: the
      // saved mix loading here would overwrite them.
      document.dispatchEvent(new CustomEvent("stemdeck:mix-loaded", { detail: { id: jobId } }));
    })
    .catch((e) => { console.warn("[player] mix state load failed:", e); });
  setLaneControlsEnabled(true);
  setLoopEnabled(false);
  setLoopStart(0);
  setLoopEnd(0);
  loopBtn.classList.remove("active");
  loopRegionEl.classList.add("hidden");
  // Loading a song is the end of whatever the structure toggle was asked to do
  // for the last one. It costs minutes of CPU per import, so it goes back to
  // off rather than quietly staying on for the next track.
  autoSectionsResetFn?.();
  // After the loop is cleared, never before: resetWaveZoom redraws the loop
  // region, so running it first would paint the previous track's loop against
  // this track's duration for a frame. A new track also starts fitted -- the
  // previous track's zoom would open this one scrolled into the middle of a
  // song the user has not seen yet.
  resetWaveZoom();
  // Refresh loop UI so the exact-loop inputs enable + reset to 00:00.000 now
  // that the track duration is known.
  updateLoopRegionVisual();

  // User-selected stems only. Backend produced all 6, but the import-
  // page toggles tell us which ones the user actually wanted to see.
  // Filter early so multitrack, decoded-visuals, energy baseline, and
  // mini-waves all operate on the trimmed set. The synthetic "original"
  // track always passes the filter -- the user wants the full song
  // available alongside the isolated stems for A/B comparison. (When
  // the user selected all 6 stems, the backend doesn't produce
  // original.wav, so it's simply not in `stems` and the mixer/sidebar
  // rows for it stay hidden.)
  //
  // vocals/lead_vocals/backing_vocals are mutually exclusive (#275): once a
  // job's on-demand split has produced both, show those two in place of the
  // plain Vocals lane rather than all three -- vocals.wav is never deleted by
  // the split, so it would otherwise still show up here too.
  const rawPresent = new Set(stems.map((s) => s.name));
  const splitDone = rawPresent.has("lead_vocals") && rawPresent.has("backing_vocals");
  // The open mode's own layout for this song (modeStems.js, set before the
  // load): which stems are lanes and which are folded into Original. Without
  // one (a path that sets none), the Extract chips decide, as they always did.
  const layout = _laneLayout.jobId === jobId ? _laneLayout : null;
  _shownLayout = null;
  _syntheticOriginal = null;
  if (layout) {
    const present = new Set(rawStems.filter((s) => s.url).map((s) => s.name));
    const shown = layoutLanes(layout, present);
    const keep = new Set(shown.lanes);
    const urls = Object.fromEntries(rawStems.map((s) => [s.name, s.url]));
    const src = originalSource(jobId, shown.original, jobOriginalSet(layout.songSelected, !!urls.original), urls);
    stems = stems.filter((s) => isTakeName(s.name) || keep.has(s.name));
    if (src.kind !== "none") stems.unshift({ name: "original", url: src.url });
    // Its peaks are the job's only when it is the job's own file.
    if (src.kind !== "job") _syntheticOriginal = shown.original;
    _shownLayout = { jobId, ...shown, sig: layoutSignature(shown) };
  } else {
    const wantsVocals = selectedStems.has("vocals");
    // A family the song has as DeFormer parts is all of its parts or nothing,
    // never its parent: wanted when the chips hold the parent or any part.
    const asParts = new Set(nativeFamiliesDone(rawPresent));
    const wantsFamily = (parent) => selectedStems.has(parent) || PARTS[parent].some((p) => selectedStems.has(p));
    stems = stems.filter((s) => {
      if (s.name === "original") return true;
      if (isTakeName(s.name)) return true;
      if (s.name === "vocals") return wantsVocals && !splitDone;
      if (s.name === "lead_vocals" || s.name === "backing_vocals") return wantsVocals && splitDone;
      if (asParts.has(s.name)) return false;
      const parent = NATIVE_PART_NAMES.includes(s.name) ? parentOf(s.name) : null;
      if (parent) return asParts.has(parent) && wantsFamily(parent);
      return selectedStems.has(s.name);
    });
  }
  // A view may leave stems out of what is heard for this song (Streamer's
  // "I play"); none otherwise, so every other mode loads exactly as before.
  const exclude = _playbackExclusion.jobId === jobId ? _playbackExclusion.names : new Set();
  if (exclude.size) stems = stems.filter((s) => !exclude.has(s.name));
  // Under a layout, the job's own original.wav may hold a stem that is now a
  // lane: the only "original" playback may fall back to is the layout's own.
  const rawForPlayback = layout
    ? [...rawStems.filter((s) => s.name !== "original"), ...stems.filter((s) => s.name === "original")]
    : rawStems;
  const playbackStems = buildPlaybackStems(rawForPlayback, stems, STEM_NAMES, exclude);
  const fullDecodeStems = addVisualOnlyStems(playbackStems, stems);
  _currentStems = stems;
  _currentTitle = title || "";
  _currentHasVideo = !!hasVideo;
  const exportWrap = document.getElementById("footer-export-wrap");
  exportWrap?.classList.toggle("has-video", !!hasVideo);
  // "failed" is the only status worth showing. "unavailable" means the source
  // genuinely has no video stream, which is not a fault and not news (#436).
  exportWrap?.classList.toggle("video-failed", videoStatus === "failed");
  applyStemSelectionFilter(new Set(stems.map((s) => s.name)));

  // Use the pre-started peaks promise from catalog.js (started in parallel with
  // the job-data fetch) so peaks.json is resolved before Multitrack.create fires
  // its stem WAV fetches. This keeps peaks.json out of Safari's 6-connection-per-
  // origin window, preventing stem WAV queuing that causes buffer underruns.
  let precomputedPeaks = {};
  const synthOriginal = _syntheticOriginal;
  // Recording-track lanes borrow their active take's peaks (keyed by take id).
  const _peaksPromise = (peaksPromise ?? (jobId
    ? (() => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 3000);
        return fetch(`/api/jobs/${jobId}/peaks`, { signal: ac.signal })
          .then((r) => (r.ok ? r.json() : {}))
          .catch(() => ({}))
          .finally(() => clearTimeout(timer));
      })()
    : Promise.resolve({}))).then(withTrackPeaks).then((peaks) => {
    // An Original the layout made: its picture is the envelope of its stems'.
    if (!synthOriginal || !peaks || typeof peaks !== "object") return peaks;
    const summed = sumPeaks(peaks, synthOriginal);
    const out = { ...peaks };
    if (summed) out.original = summed;
    else delete out.original;
    return out;
  });

  // Beat grid for the click track. Fetched alongside peaks. A 404 is the
  // normal answer for a song where detection found no steady beat, or one
  // separated before the beat-grid stage existed: the click stays off and
  // the grid editor opens empty, to make one from a tempo (#1095). Any other
  // failure is not "no grid": the grid the song has could not be read, and an
  // editor offering to make one would replace the user's own on the first
  // save. So the editor stays shut then, and so it does with no job to save to.
  // Settles to { grid } (null when there is none) or { failed: reason key }.
  const _beatsPromise = jobId
    ? (() => {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 5000);
        return fetch(`/api/jobs/${jobId}/beats`, { signal: ac.signal })
          .then((r) => {
            if (r.ok) return r.json().then((grid) => ({ grid }));
            if (r.status === 404) return { grid: null };
            throw new Error(`GET beats ${r.status}`);
          })
          .catch((e) => {
            console.warn("[player] beat grid could not be read:", e);
            return { failed: "click.reason.gridUnreadable" };
          })
          .finally(() => clearTimeout(timer));
      })()
    : Promise.resolve({ failed: "click.reason.noBeatGrid" });

  for (const stem of stems) {
    const row = mixerEl.querySelector(`.lane-header[data-stem="${stem.name}"]`);
    if (!row) continue;
    const dl = row.querySelector(".lane-dl");
    // A recording track with no take yet has nothing to download.
    if (dl && stem.url) {
      dl.href = stem.url;
      dl.download = _stemFilename(stem.name, stemFileExt(stem.url));
    }
  }

  stemsChip.textContent = plural("footer.stemsCount", stems.length);

  // Cleared on every load, not only in destroyPlayer(): switching tracks from
  // the library comes straight here, so a track with no thumbnail (an upload)
  // kept the previous track's picture over its own format icon.
  npThumb.classList.remove("loaded");
  npThumb.removeAttribute("src");
  if (thumbnail) {
    npThumb.onload = () => npThumb.classList.add("loaded");
    npThumb.onerror = () => npThumb.classList.remove("loaded");
    npThumb.src = thumbnail;
  }

  clearOverviewWaveforms();

  // "original" is prepended at row 0 only when it actually has a URL so it
  // appears at the top. Omitting it when absent avoids a phantom 70px gap.
  // The (already-filtered) stem order follows at the next consecutive rows so
  // mixer lanes stay aligned -- lead_vocals/backing_vocals in place of vocals
  // when this job's on-demand split (#275) produced them.
  const stemsByName = Object.fromEntries(stems.map((s) => [s.name, s]));
  const order = visibleStemOrder(new Set(stems.map((s) => s.name)));
  const orderedNames = [...(stemsByName["original"] ? ["original"] : []), ...order];
  setTrackIndex(Object.fromEntries(orderedNames.map((name, i) => [name, i])));
  multitrackContainer.innerHTML = "";

  // Decide up front whether the Web Audio engine will own playback. When it
  // does, the multitrack is mounted for visuals only and must NOT load the stem
  // WAVs — otherwise its 6 blob fetches compete with the engine's 6 decodes for
  // the 6-connection HTTP/1.1 limit and `canplay` stalls (the WebView2/WKWebView
  // freeze). Null URLs make the multitrack's <audio> elements ready instantly.
  const engineStemCount = fullDecodeStems.filter((s) => s.url).length;
  // A song stored as MP3 (#783) cannot be streamed by the chunked engine,
  // which reads PCM out of WAVs itself: it decodes in full instead, under the
  // same RAM ceiling, and a song over it plays on the streaming path below.
  const preferred = engineMode();
  const mode = preferred === "chunked" && hasCompressedStems(fullDecodeStems) ? "fulldecode" : preferred;
  // Only the full-decode engine holds all PCM in RAM, so only it is size-capped;
  // the chunked engine streams and is never "too large".
  const engineTooLarge =
    mode === "fulldecode" &&
    estimateDecodedBytes(totalDuration, engineStemCount) > MAX_ENGINE_DECODED_BYTES;
  const useEngine = mode !== "streaming" && !engineTooLarge;
  // The null-URL multitrack (engine path) has no WaveSurfer canvas, so reveal the
  // SVG overview layer as the visible waveform (CSS hides it on the streaming path).
  document.querySelector(".app")?.classList.toggle("engine-waveforms", useEngine);
  // Take folders open only where their lanes can be drawn: the SVG overlay.
  setTakeFoldersEnabled(useEngine);
  // EQ panels too: their rows live in the same overlay.
  setEqContext({ jobId, lanes: orderedNames, enabled: useEngine });
  _syncVisibleCount();
  if (engineTooLarge) {
    console.warn(
      `[player] track too large for Web Audio engine `
      + `(~${Math.round(estimateDecodedBytes(totalDuration, engineStemCount) / 1e6)} MB `
      + `for ${engineStemCount} stems × ${Math.round(totalDuration)}s); using streaming path`,
    );
  }

  const laneH = _applyLaneHeight(orderedNames.length);
  _watchLaneFit(orderedNames.length);

  const mt = Multitrack.create(
    orderedNames.map((name, i) => ({
      id: i,
      url: useEngine ? null : (stemsByName[name]?.url ?? null),
      draggable: false,
      startPosition: 0,
      volume: stemsByName[name] ? 1 : 0,
      options: {
        waveColor: STEM_COLORS[name] || "#a0a0a0",
        progressColor: PROGRESS_COLOR,
        height: laneH,
        barWidth: 3,
        barGap: 2,
        barRadius: 2,
        cursorWidth: 0,
      },
    })),
    {
      container: multitrackContainer,
      // 0 = fit waveforms to the container width. Any positive value
      // makes the bundle's internal div wider than the visible area
      // (so it scrolls horizontally), while our ruler ticks, playhead
      // marker, and loop-region all render relative to the visible
      // waves-column width — they go out of sync the moment the inner
      // div scrolls. Fitting to view keeps the three perfectly aligned.
      minPxPerSec: 0,
      rightButtonDrag: false,
      cursorWidth: 0,
      cursorColor: "#e54e4e",
      trackBackground: "transparent",
      trackBorderColor: "rgba(148, 163, 184, 0.08)",
    },
  );
  setMultitrack(mt);

  // Apply peaks to visuals once the fetch resolves. Runs after Multitrack.create
  // so AudioContext is already initialised before this callback fires.
  _peaksPromise.then((peaks) => {
    if (token !== visualRenderToken) return;
    precomputedPeaks = peaks;
    // Render the overview as soon as peaks arrive — independent of the audio
    // `canplay` event, so the waveform appears even if the engine owns playback
    // (null-URL multitrack) or canplay is delayed. Idempotent: the canplay
    // handler also renders peaks, but both clearOverviewWaveforms() first.
    if (Object.keys(peaks).length) {
      clearOverviewWaveforms();
      renderAllOverviewWaveformsFromPeaks(stems, peaks);
    }
  });

  // Stop button glows iff transport is paused AND at the "start" (0,
  // or loopStart if loop is on). Centralised here so manual seeks via
  // the ruler also update the visual without extra plumbing.
  const STOP_TOLERANCE_SEC = 0.15;
  const updateStopVisual = () => {
    const src = audioEngine ?? mt;
    const t = src.getCurrentTime?.() ?? 0;
    const startPos = loopEnabled ? loopStart : 0;
    const atStart = Math.abs(t - startPos) < STOP_TOLERANCE_SEC;
    const stopped = !src.isPlaying() && atStart;
    stopBtn.classList.toggle("stopped", stopped);
  };

  mt.once("canplay", () => {
    setWaveformLoading(false);
    const ctx = mt.audioContext;
    console.debug(
      `[player] canplay — ${stems.length} stems, ctx=${ctx?.state}, audios:`,
      mt.audios?.map((a, i) => `${orderedNames[i]}:${a?.constructor?.name}`),
    );
    // Log load errors only for stems that actually have a source URL.
    //
    // `useEngine` has to be part of that test, not just the stem descriptor.
    // When the engine owns playback every multitrack stem is handed url: null
    // above, so all of these elements have an empty src by design, while
    // stemsByName still holds the real URL the engine is streaming from. Testing
    // only the descriptor therefore passed, attached an error listener to an
    // element that was never given a source, and logged six MEDIA_ELEMENT_ERROR
    // "Empty src attribute" lines on every engine-backed track load. Harmless to
    // playback, and noisy enough to bury a real error in a bug report.
    mt.audios?.forEach((a, i) => {
      if (!useEngine && a instanceof HTMLMediaElement && stemsByName[orderedNames[i]]?.url) {
        a.addEventListener("error", () =>
          console.error(`[player] audio error stem[${i}] ${orderedNames[i]}:`, a.error?.message, a.error?.code),
        { once: true });
      }
    });
    if (!totalDuration) setTotalDuration(mt.getDuration() || 0);
    timeEl.textContent = `00:00 / ${fmtTime(totalDuration)}`;
    buildRuler(totalDuration);
    buildPresenceRuler(totalDuration);
    updateFooterTimes(0);
    updatePresencePlayhead(0);
    mixReady.then(() => { if (currentJobId === jobId && multitrack === mt) applyMix(); });
    setLoopStart(totalDuration * LOOP_DEFAULT_START_FRAC);
    setLoopEnd(totalDuration * LOOP_DEFAULT_END_FRAC);
    // When the engine owns playback the multitrack has null URLs and no decoded
    // audio, so mini-waves are driven from the engine's buffers instead (below).
    if (!useEngine) renderAllMiniWaves(mt, stems);
    applyWaveZoom();
    if (Object.keys(precomputedPeaks).length) {
      clearOverviewWaveforms();
      renderAllOverviewWaveformsFromPeaks(stems, precomputedPeaks);
    }

    // CRITICAL: the Multitrack class itself does NOT emit play / pause /
    // timeupdate / seeking — those fire on the individual wavesurfer
    // instances. We pick wavesurfers[0] as the master clock since all
    // stems are kept in sync by the bundle's startSync() loop.
    const wsArr = mt.wavesurfers || mt._wavesurfers;

    // Streaming path only (engine off): render overview/energy/VU from
    // wavesurfer's decoded buffers. When the engine is on, the multitrack has
    // null URLs (no decode), so these are driven from the engine's buffers in
    // the eng.ready handler below instead.
    if (!useEngine && wsArr?.length) {
      const decoded = new Map();
      const waits = stems.map((stem) => {
        const idx = orderedNames.indexOf(stem.name);
        const wsi = idx >= 0 ? wsArr[idx] : null;
        if (!wsi) return Promise.resolve();
        const buf = wsi.getDecodedData?.();
        if (isAudioBufferLike(buf)) { decoded.set(stem.name, buf); return Promise.resolve(); }
        return new Promise((resolve) => {
          wsi.once?.("decode", () => { const buf = wsi.getDecodedData?.(); if (isAudioBufferLike(buf)) decoded.set(stem.name, buf); resolve(); });
          window.setTimeout(resolve, 15000);
        });
      });
      Promise.all(waits).then(() => {
        if (token !== visualRenderToken) return;
        if (!Object.keys(precomputedPeaks).length) {
          clearOverviewWaveforms();
          renderAllOverviewWaveforms(stems, decoded);
        }
        registerDetailSource(stems, decoded, token);
        renderStemEnergyBaseline(stems, decoded);
        startStemVuLoop(stems, decoded, token);
      });
    }

    const ws = wsArr?.[0];
    if (!ws) return;

    let loopWrapLogged = false;
    ws.on("timeupdate", (t) => {
      timeEl.textContent = `${fmtTime(t)} / ${fmtTime(totalDuration)}`;
      updatePlayheadMarker(t);
      updateFooterTimes(t);
      updatePresencePlayhead(t);
      updateStopVisual();
      if (loopEnabled && totalDuration > 0 && t >= loopEnd) {
        if (!loopWrapLogged) {
          loopWrapLogged = true;
        }
        mt.setTime(loopStart);
      }
    });
    ws.on("play", () => {
      playBtn.classList.add("playing");
      stopBtn.classList.remove("stopped");
      applyMix();
    });
    ws.on("pause", () => {
      playBtn.classList.remove("playing");
      updateStopVisual();
    });
    ws.on("seeking", updateStopVisual);

    // ── Web Audio engine (flag-gated) ──────────────────────────────────────
    // When enabled, decode the active stems and play them off a single
    // AudioContext clock instead of the streaming <audio> elements above. The
    // multitrack stays mounted for visuals only (it never plays), so the ws
    // play/pause/timeupdate handlers wired above simply don't fire — the engine
    // drives the identical UI updates via onTime/onEnded. transport.js, mixer
    // applyMix, the VU loop, and updateStopVisual all route through
    // `audioEngine ?? multitrack`, so flag-off is byte-identical to before.
    if (useEngine) {
      // Mirror the streaming "timeupdate" handler body so playhead/footer/
      // presence/stop-visual update the same way regardless of which clock runs.
      const driveTransportUi = (t) => {
        timeEl.textContent = `${fmtTime(t)} / ${fmtTime(totalDuration)}`;
        updatePlayheadMarker(t);
        updateFooterTimes(t);
        updatePresencePlayhead(t);
        updateStopVisual();
      };
      teardownMetronome();
      // The audio output stopped under a playhead that kept moving (audioHealth.js,
      // #1379): open this song again, which is the one thing that brought the
      // sound back, and keep the place. Once per window, so an output that is
      // truly gone is not reloaded in a loop.
      const rebuildStalledAudio = (why) => {
        if (token !== visualRenderToken) return;
        const at = performance.now();
        if (at - _lastAudioRebuild < AUDIO_REBUILD_WINDOW_MS) return;
        _lastAudioRebuild = at;
        console.warn("[player] audio output stalled (" + why + "); reloading the song");
        import("./reloadPlace.js").then((m) => m.reloadKeepingPlace(jobId)).catch(() => {});
      };
      const onEnded = () => {
        playBtn.classList.remove("playing");
        updateStopVisual();
        // Karaoke Mode plays the next song of its queue.
        document.dispatchEvent(new CustomEvent("stemdeck:track-ended", { detail: { id: jobId } }));
      };
      // Engine bring-up, callable twice: the chunked path falls back to
      // "fulldecode" when it cannot read the stems (below). Which engine to
      // start for a job without peaks is decided before the first one starts
      // (see the bottom of this block), never by swapping one that runs.
      const startEngine = (kind) => {
        updatePitchAvailability(false);
        setLaneKeysAvailable(false);
        // Retract a previous track's playback failure. Without this the box
        // stays up over a track that plays fine, since nothing else clears it.
        clearPlaybackError();
        const engineOpts = { onTime: driveTransportUi, onEnded, onAudioStalled: rebuildStalledAudio };
        const eng = kind === "chunked"
          ? createChunkedAudioEngine(playbackStems, engineOpts)
          : createAudioEngine(fullDecodeStems, engineOpts);
        setAudioEngine(eng);
        eng.ready.then((ok) => {
          // Bail if the user switched tracks while we were initialising.
          if (token !== visualRenderToken || multitrack !== mt) {
            teardownMetronome();
            eng.destroy();
            if (audioEngine === eng) setAudioEngine(null);
            return;
          }
          if (!ok) {
            // No usable stems — drop the engine (null-URL multitrack stays mounted).
            const reason = eng.getLoadError?.();
            teardownMetronome();
            eng.destroy();
            if (audioEngine === eng) setAudioEngine(null);

            // The chunked engine parses WAV containers itself, so a layout it
            // cannot read disables playback on a file the browser's own decoder
            // would have handled (#343). Try that decoder before giving up,
            // under the same RAM ceiling the missing-peaks choice below uses.
            if (kind === "chunked"
                && estimateDecodedBytes(totalDuration, engineStemCount) <= MAX_ENGINE_DECODED_BYTES) {
              console.warn("[player] chunked engine could not read these stems; trying full decode:", reason);
              startEngine("fulldecode");
              return;
            }

            console.warn("[player] audio engine had no usable stems; playback disabled:", reason);
            updateMetronomeAvailability(null, t("click.reason.playbackUnavailable"));
            showPlaybackError(
              t(reason || "player.audioCouldNotLoad"),
              t("player.playbackDisabledFull"),
              { jobId, engine: kind, stage: "Loading stems" },
            );
            return;
          }
          // Playback actually came up for this track — clear a stale
          // "playback failed" notification if one was sitting there (#401).
          resolvePlaybackSuccess(jobId);
          eng.setLoop(loopEnabled, loopStart, loopEnd);
          // The song's saved record is the one source of what the engine and
          // the screen show: gains, lane keys, EQs, and the speed and global
          // key it was left at. The engine can come up before the record has
          // been read (desktop reads it over IPC), and pushing what was in
          // memory then left the engine and the counter on the defaults, or
          // on the previous song, under the record's lanes (#781). So all of
          // it waits for the record, and the key controls stay off until it
          // is in, so a step cannot land on a key about to be replaced.
          mixReady.then(() => {
            if (token !== visualRenderToken || multitrack !== mt || audioEngine !== eng) return;
            updatePitchAvailability(eng.supportsPitchShift?.() === true);
            applyMix(); // push per-stem gains (incl. >1.0 boost) into the engine
            setLaneKeysAvailable(eng.supportsPitchShift?.() === true);
            applyAllLanePitches();
            applyAllLaneEq();
            applyAllLaneChains();
            restoreGlobals();
          });

          // Click track. Bound to this engine instance, so it is rebuilt on
          // every engine bring-up (including the chunked -> fulldecode
          // fallback above) and torn down with it.
          _beatsPromise.then(({ grid, failed }) => {
            if (token !== visualRenderToken || multitrack !== mt || audioEngine !== eng) return;
            teardownMetronome();
            // The click follows the grid as it is now: built when the first
            // grid appears (a song with none gets one in the editor), handed
            // every edit, and taken down if the grid goes again (Reset or
            // Undo on a grid made from nothing). Bound to this engine and
            // this metronome only.
            let m = null;
            const followGrid = (beats, bars, meta = null) => {
              if (audioEngine !== eng) return;
              // The tempo a synced delay follows (fxEngine.js).
              setChainTempo(bpmFromBeats(beats));
              setExportClickAvailable(beats.length > 0);
              if (!beats.length) {
                if (m) {
                  m.destroy();
                  if (metronome === m) setMetronome(null);
                  m = null;
                }
                // Grid makes one from a tempo wherever this engine can click.
                updateMetronomeAvailability(null, t(canScheduleClicks(eng)
                  ? "click.reason.noBeatGridMake" : "click.reason.noBeatGrid"));
                return;
              }
              if (m) {
                m.setBeats(beats);
              } else {
                m = createMetronome(eng, beats, {
                  volume: metronomeVolume,
                  beatsPerBar: metronomeBeatsPerBar,
                  sound: metronomeSound,
                });
                setMetronome(m);
                updateMetronomeAvailability(m ? { ...meta, beats, bars } : null,
                  m ? "" : t("click.reason.unavailableOnPath"));
                // A grid made in the open editor is heard at once: the
                // editor is a click-track tool (beatgridUi.js), and it was
                // opened with no click to switch on.
                if (m && isBeatGridEditing()) toggleMetronome(true);
                else if (m && metronomeEnabled) m.setEnabled(true);
              }
              setMetronomeHasBars(bars.length > 0);
              // One place decides how accents are driven; the panel's Accent
              // setting can override the detected bar marks.
              applyMetronomeAccent();
            };
            if (failed) {
              setChainTempo(null);
              setExportClickAvailable(false);
              updateMetronomeAvailability(null, t(failed));
              return;
            }
            followGrid(
              Array.isArray(grid?.beats) ? grid.beats : [],
              Array.isArray(grid?.bars) ? grid.bars : [],
              grid,
            );

            // Grid editor over the same data. Every edit pushes straight into
            // the running click, so a dragged beat is audible on the next beat
            // rather than after a reload. Offered wherever this engine can
            // click, grid or not.
            const editable = initBeatGrid({
              jobId,
              grid,
              duration: totalDuration,
              onChange: (nextBeats, nextBars) => {
                followGrid(nextBeats, nextBars);
                updateLoopSnapAvailability();
                syncBeatGridUi();
                notifyRulerGridChanged();
              },
            });
            setBeatGridAvailable(!!editable && canScheduleClicks(eng));
            // followGrid ran before initBeatGrid loaded the grid the Snap
            // button reads, so it drew Snap as unavailable. Draw it again now.
            updateLoopSnapAvailability();
            // The Bars ruler reads the grid initBeatGrid just loaded.
            notifyRulerGridChanged();
          });
          if (kind === "chunked") {
            // Streaming path: the engine holds no full buffers. Overview waveforms
            // come from peaks.json (rendered by the _peaksPromise handler above);
            // drive lane mini-waves + the energy baseline from those same peaks,
            // and the VU meters from the engine's live per-stem analysers.
            _peaksPromise.then((peaks) => {
              if (token !== visualRenderToken || multitrack !== mt || audioEngine !== eng) return;
              const p = peaks || {};
              if (!Object.keys(p).length) {
                // Only a track too big to decode streams without peaks (see
                // the choice below): its audio plays, its waveforms are
                // placeholders.
                console.warn("[player] no peaks.json and track too large to decode; waveforms unavailable");
                return;
              }
              for (const stem of stems) {
                const pts = p[stem.name];
                if (pts?.length) {
                  renderRealMiniWaveFromPeaks(stem.name, pts, STEM_COLORS[stem.name] || "#a0a0a0");
                }
              }
              renderStemEnergyBaselineFromPeaks(stems, p);
            });
            startAnalyserVuLoop(stems, eng, token);
          } else {
            // Full-decode path: drive the decode-dependent visuals from the
            // engine's own buffers (the null-URL multitrack has none).
            const decoded = eng.getBuffers();
            if (!Object.keys(precomputedPeaks).length) {
              clearOverviewWaveforms();
              renderAllOverviewWaveforms(stems, decoded);
            }
            registerDetailSource(stems, decoded, token);
            renderStemEnergyBaseline(stems, decoded);
            startStemVuLoop(stems, decoded, token);
            for (const stem of stems) {
              const buf = decoded.get(stem.name);
              if (isAudioBufferLike(buf)) {
                renderDecodedStemVisuals(stem.name, buf, STEM_COLORS[stem.name] || "#a0a0a0");
              }
            }
          }
        }).catch((e) => {
          console.warn("[player] audio engine init failed; playback disabled:", e);
          teardownMetronome();
          updateMetronomeAvailability(null, t("click.reason.playbackUnavailable"));
          eng.destroy();
          if (audioEngine === eng) setAudioEngine(null);
          showPlaybackError(
            t("player.audioCouldNotLoad"),
            String(e?.message || e) || t("player.playbackDisabled"),
            { jobId, engine: kind, stage: "Starting the audio engine" },
          );
        });
      };
      // Default: chunked streaming engine (fast start, low RAM). "fulldecode"
      // opts into the legacy decode-everything engine.
      //
      // The streaming engine draws its waveforms from peaks.json. A job with
      // none (the server builds it on the first request, so only a failed
      // build gets here) needs the full decode for them, and it is chosen
      // now, before anything plays. This used to start streaming and swap
      // engines once the empty peaks came back: a take started in that
      // moment recorded into the engine being destroyed, and its audio was
      // lost. The peaks fetch began with the job fetch, so this rarely waits.
      if (mode !== "chunked") {
        startEngine("fulldecode");
      } else {
        _peaksPromise.then((peaks) => {
          if (token !== visualRenderToken || multitrack !== mt) return;
          const hasPeaks = !!peaks && Object.keys(peaks).length > 0;
          const fits = estimateDecodedBytes(totalDuration, engineStemCount) <= MAX_ENGINE_DECODED_BYTES;
          if (!hasPeaks && fits) console.warn("[player] no peaks.json; using full-decode engine for visuals");
          startEngine(!hasPeaks && fits ? "fulldecode" : "chunked");
        });
      }
    } else {
      // Legacy streaming path: playback runs on <audio> elements with no
      // shared AudioContext, so there is no clock a click could lock to.
      // Offering an approximate one would drift against the music, which is
      // worse than not offering it.
      teardownMetronome();
      updateMetronomeAvailability(null, t("click.reason.needsWebAudio"));
      updatePitchAvailability(false);
      setLaneKeysAvailable(false);
    }
  });
}

// Returns a promise that settles when the file is actually on disk, or `true`
// when the host gives no completion signal. Callers use the difference to show
// a real "Exporting…" state instead of a fixed-length guess.
//
// `onTransferStart` fires when bytes actually begin moving, which on desktop is
// after the user has chosen a destination. Awaiting one combined command made
// the button read "Exporting…" for however long the save dialog sat open, when
// nothing was being exported yet (#338). Callers enter their busy state here
// rather than on click.
// The Rust side only accepts an absolute localhost URL: a bare path would be
// resolved against nothing there, so validate_download_url rejects it. Lane
// links get this for free because href is a DOM property; anything built as a
// string has to be absolutised here.
function _absolute(url) {
  return url.startsWith("http") ? url : `${location.origin}${url}`;
}

function _triggerDownload(url, filename, onTransferStart) {
  // A function: the URL is only known once the lanes' effects prints are
  // made (fx/fxPrint.js). They are made after the save dialog, inside the
  // busy state, so the dialog does not wait on a render.
  if (typeof url === "function") return _triggerDownloadLater(url, filename, onTransferStart);
  const fullUrl = _absolute(url);
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    // Two commands: the dialog, then the transfer. A cancelled dialog resolves
    // to null and never starts a transfer, so no busy state is entered and
    // there is none to unwind.
    // Resolves the save's token once the file is written: truthy for the
    // callers that only ask "saved?", and what Streamer's Show in folder
    // hands back to reveal that file and no other.
    return invoke("pick_export_destination", { filename }).then((token) => {
      if (!token) return false;
      onTransferStart?.();
      return invoke("download_to_path", { token, url: fullUrl }).then(() => token);
    });
  }
  // A browser <a download> is fire-and-forget: the fetch is owned by the
  // download manager and reports nothing back to the page. There is no dialog
  // to wait on, so the transfer is under way as soon as the click lands.
  onTransferStart?.();
  _clickDownload(fullUrl, filename);
  return true;
}

function _clickDownload(fullUrl, filename) {
  const a = document.createElement("a");
  a.href = fullUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// The same two paths as _triggerDownload, with the URL made in between.
// A failed print rejects with a message the export menu shows.
async function _triggerDownloadLater(makeUrl, filename, onTransferStart) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    const token = await invoke("pick_export_destination", { filename });
    if (!token) return false;
    onTransferStart?.();
    const fullUrl = _absolute(await makeUrl());
    await invoke("download_to_path", { token, url: fullUrl });
    return token;
  }
  onTransferStart?.();
  _clickDownload(_absolute(await makeUrl()), filename);
  return true;
}

// The lanes of an export whose effects chain changes the sound, with the
// audio each one plays (Advanced mode only; empty anywhere else, so every
// other export keeps exactly the URL it had).
function _chainItems(names) {
  return exportChainLanes(names)
    .map((x) => ({ ...x, url: _currentStems.find((s) => s.name === x.lane)?.url || null }))
    .filter((x) => x.url);
}

async function _printsFor(items) {
  try {
    return await ensurePrints(currentJobId, items);
  } catch (err) {
    console.warn("[export] printing the effects failed:", err);
    throw t("fx.print.failed");
  }
}

// Per-lane effective gain mirroring mixer.js applyMix (volume + mute + solo),
// minus the master fader (a monitoring level, not part of the mix). Returns the
// audible lanes and their gains so the backend can render a mixdown matching what
// is heard. _currentStems already includes "original" when the user picked a
// subset, so summing these lanes reconstructs the adjusted full song.
function _effectiveMixGains() {
  const anySolo = _currentStems.some((s) => mixerState[s.name]?.soloed);
  const names = [];
  const gains = [];
  const pitches = [];
  for (const s of _currentStems) {
    if (s.name === "mix") continue;
    // A recording track with no take has no audio for the server to mix.
    if (!s.url) continue;
    const m = mixerState[s.name];
    if (!m) continue;
    const g = m.muted ? 0 : (anySolo && !m.soloed ? 0 : m.volume);
    if (g <= 0) continue;
    names.push(s.name);
    gains.push(Math.max(0, Math.min(LANE_VOLUME_MAX, g)));
    // The lane's own key, the same number the stepper shows. The server
    // re-applies effectivePitch, so drums are refused there too rather than
    // this being the only thing standing between a snare and a resampler.
    pitches.push(effectivePitch(s.name, m.pitch ?? 0, undefined));
  }
  return { names, gains, pitches, lanes: _exportLanes() };
}

// The export's lanes=: every base stem that is a lane of its own, muted or
// not, plus any stem left out of playback (Streamer's "I play"). The server
// then builds Original from every other stem, exactly as playback does, so a
// muted lane never returns inside Original and a laned stem never plays twice.
function _exportLanes() {
  const dedicated = _currentStems.filter((s) => s.name !== "original" && !isTakeName(s.name)).map((s) => s.name);
  const excluded = _playbackExclusion.jobId === currentJobId ? [..._playbackExclusion.names] : [];
  return baseLanes([...dedicated, ...excluded]);
}

// The camera take render (static/js/video/videoTake.js) sends the same backing
// as the mix export, and saves the MP4 through the same desktop/browser split.
export { _effectiveMixGains as currentMixLanes, _triggerDownload as triggerDownload };

/** Whether the mix as heard carries a key change the backend's FFmpeg cannot
 * export (no rubberband, #858). The mix, region and MP4 exports send these
 * keys; the stems zip sends none, so it is never held back. */
export function mixTransposeBlocked() {
  return transposeExportBlocked(_effectiveMixGains().pitches, transposeExportAvailable);
}

// The mix as the master measures it (masterEngine.js): the export's lanes,
// gains, keys and EQ, without region, click or master. The server measures
// the whole song for exactly this query (GET mixdown/loudness).
function _mixQuery() {
  if (!currentJobId) return null;
  const { names, gains, pitches, lanes } = _effectiveMixGains();
  if (!names.length) return null;
  const q = new URLSearchParams({
    stems: names.join(","),
    gains: gains.map((g) => g.toFixed(3)).join(","),
    ...(pitches.some((p) => p !== 0) ? { pitches: pitches.join(",") } : {}),
    lanes: lanes.join(","),
  });
  const fx = exportFxParam(names);
  if (fx) q.set("fx", fx);
  // A lane with effects is measured as it is heard: from its print. Until
  // the print is made there is no mix to measure; it is made once the
  // chain has rested, and the readout follows.
  const items = _chainItems(names);
  if (items.length) {
    const prints = knownPrints(currentJobId, items);
    if (!prints) {
      requestPrints(currentJobId, items);
      return null;
    }
    q.set("prints", prints);
  }
  return { jobId: currentJobId, query: q.toString() };
}
setMixSource(_mixQuery);

/** The mixdown URL of this mix for a span, with or without the master
 * ("render and listen" in the master panel). */
export function excerptUrl(ext, start, end, withMaster) {
  const src = _mixQuery();
  if (!src) return null;
  const q = new URLSearchParams(src.query);
  if (withMaster) {
    const master = exportMasterParam();
    if (!master) return null;
    q.set("master", master);
  }
  q.set("start", start.toFixed(3));
  q.set("end", end.toFixed(3));
  return `/api/jobs/${src.jobId}/mixdown.${ext}?${q}`;
}

// The click as the user monitors it: rate, accents, grouping, level and sound.
// The sound is sent only when it is not the default, so a Classic export keeps
// exactly the URL (and server cache entry) it had before sounds existed (#805).
function _clickVoiceParams(q) {
  q.set("click_mult", String(metronome?.getMultiplier?.() ?? 1));
  q.set("click_accent", String(metronomeBeatsPerBar));
  q.set("click_gain", metronomeVolume.toFixed(3));
  if (metronomeGrouping) q.set("click_groups", metronomeGrouping.join("+"));
  if (metronomeSound !== DEFAULT_CLICK_SOUND) q.set("click_sound", metronomeSound);
}

// Click-track export params. The click is synthesised in the browser during
// playback, so the server can only reproduce it if it is told the rate and
// accent mode the user was monitoring with. Opt-in: baking a permanent click
// into an export meant to be clean is not obvious until playback.
function _clickParams(q) {
  if (!exportClickEl?.checked || exportClickEl.disabled) return;
  q.set("click", "1");
  _clickVoiceParams(q);
}

// Count-in export param (issue #269). Independent of the running click track:
// a clean backing track can still be counted in. Bars of the detected meter,
// prepended ahead of the audio by the backend. Audio exports only -- the MP4
// video path leaves it off, since prepending it would desync the picture.
//
// Length follows the transport's count-in setting (#587), so an export counts
// the user in for as long as playback does. When the transport count-in is off
// but the export box is ticked, one bar -- the behaviour before the setting
// existed, and the only sensible reading of "count me in" with no length given.
function _countInParam(q) {
  if (!exportCountInEl?.checked || exportCountInEl.disabled) return;
  q.set("count_in", String(metronomeCountInBars > 0 ? metronomeCountInBars : 1));
  // The count-in's tempo/meter follow the same rate and accent the click uses,
  // so pass them even when the click itself is not being baked in.
  _clickVoiceParams(q);
}

/** Whether this track can export a click / count-in at all (needs a beat grid). */
export function setExportClickAvailable(on) {
  for (const [el, wrap] of [
    [exportClickEl, exportClickWrap],
    [exportCountInEl, exportCountInWrap],
  ]) {
    if (!el) continue;
    el.disabled = !on;
    if (!on) el.checked = false;
    wrap?.classList.toggle("disabled", !on);
  }
}

// Dynamic mixdown URL for the current mixer state. Returns null (no download)
// when every lane is silenced; `region` appends the loop bounds.
function _mixdownUrl(ext, region, prints = "") {
  if (!currentJobId) return null;
  const { names, gains, pitches, lanes } = _effectiveMixGains();
  if (!names.length) return null;
  const q = new URLSearchParams({
    stems: names.join(","),
    gains: gains.map((g) => g.toFixed(3)).join(","),
    ...(pitches.some((p) => p !== 0) ? { pitches: pitches.join(",") } : {}),
    lanes: lanes.join(","),
  });
  // The lanes' EQs and the master EQ, only when one changes the sound, so an
  // export without EQ keeps exactly the URL (and cache entry) it had.
  const fx = exportFxParam(names);
  if (fx) q.set("fx", fx);
  // The master (loudness, compressor, limiter), only when it is on. A region
  // gets the whole song's master gain: the server measures the full mix.
  const master = exportMasterParam();
  if (master) q.set("master", master);
  // The lanes' effects prints (Advanced mode), only when there are any.
  if (prints) q.set("prints", prints);
  if (region) {
    q.set("start", loopStart.toFixed(3));
    q.set("end", loopEnd.toFixed(3));
  }
  _clickParams(q);
  _countInParam(q);
  return `/api/jobs/${currentJobId}/mixdown.${ext}?${q}`;
}

// One stem, named after the song so it stays identifiable once dragged into a
// project folder next to other songs' stems (#336). Falls back to the bare stem
// name when the song has no usable title.
function _stemFilename(name, ext = "wav") {
  const safe = _currentTitle
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/^_+|_+$/g, "");
  return safe ? `${safe}_${name}.${ext}` : `${name}.${ext}`;
}

function _exportFilename(ext) {
  const safe = _currentTitle
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/^_+|_+$/g, "");
  return safe ? `${safe}_exported_mix.${ext}` : `exported_mix.${ext}`;
}

// The download functions return true when a download was triggered and false
// when there is nothing audible to export (every lane muted), so the caller can
// surface a message.
export function downloadCurrentMix(ext = "wav", onTransferStart) {
  const url = _mixdownUrl(ext, false);
  if (!url) return false;
  const items = _chainItems(_effectiveMixGains().names);
  if (items.length) {
    return _triggerDownload(async () => _mixdownUrl(ext, false, await _printsFor(items)), _exportFilename(ext), onTransferStart);
  }
  return _triggerDownload(url, _exportFilename(ext), onTransferStart);
}

// MP4 export: the preserved source video muxed with the current audio mix.
// Only meaningful for mp4-sourced jobs (currentJobHasVideo()); returns false when
// there's no video track or every lane is muted.
export function downloadCurrentVideo(onTransferStart) {
  if (!currentJobId || !_currentHasVideo) return false;
  const { names, gains, pitches, lanes } = _effectiveMixGains();
  if (!names.length) return false;
  const q = new URLSearchParams({
    stems: names.join(","),
    gains: gains.map((g) => g.toFixed(3)).join(","),
    ...(pitches.some((p) => p !== 0) ? { pitches: pitches.join(",") } : {}),
    lanes: lanes.join(","),
  });
  const fx = exportFxParam(names);
  if (fx) q.set("fx", fx);
  const master = exportMasterParam();
  if (master) q.set("master", master);
  _clickParams(q);
  const items = _chainItems(names);
  const safe = _currentTitle
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/^_+|_+$/g, "");
  const name = safe ? `${safe}_video.mp4` : "video.mp4";
  if (items.length) {
    const jobId = currentJobId;
    return _triggerDownload(async () => {
      q.set("prints", await _printsFor(items));
      return `/api/jobs/${jobId}/video.mp4?${q}`;
    }, name, onTransferStart);
  }
  return _triggerDownload(`/api/jobs/${currentJobId}/video.mp4?${q}`, name, onTransferStart);
}


// Returns false when there is nothing to zip, matching downloadCurrentMix and
// downloadCurrentVideo, so the caller can skip the "Exporting…" state instead of
// showing it for a download that never starts.
export function downloadAllStemsZip(format = "wav", onTransferStart, { reaper = false } = {}) {
  const req = _stemsZipRequest(format, reaper);
  if (!req) return false;
  return _triggerDownload(req.url, req.filename, onTransferStart);
}

// Open in REAPER (desktop only): the REAPER zip saved where the user picks,
// then unpacked into a folder beside it and its project opened, by the
// desktop shell (open_reaper_project). Same false-for-nothing contract.
export function openStemsInReaper(format = "wav", onTransferStart) {
  const invoke = window.__TAURI__?.core?.invoke;
  const req = _stemsZipRequest(format, true);
  if (!invoke || !req) return false;
  return _triggerDownload(req.url, req.filename, onTransferStart).then((token) => {
    if (!token) return false;
    return invoke("open_reaper_project", { token }).then(() => token);
  });
}

// The stems zip's URL and file name for the current song, or null when there
// is nothing to put in it. `reaper` adds the .rpp project.
function _stemsZipRequest(format, reaper) {
  if (!currentJobId) return null;
  // The stems the user extracted for this song, in the chosen format, whatever
  // the open mode shows as lanes (modeStems.js works them out). Recorded tracks
  // are lanes of their own and ride along when present.
  const layout = _laneLayout.jobId === currentJobId ? _laneLayout : null;
  const extracted = layout ? layout.extracted : [...selectedStems];
  const takes = _currentStems.filter((s) => isTakeName(s.name) && s.url).map((s) => s.name);
  const names = [...extracted, ...takes];
  if (!names.length) return null;
  const safe = _currentTitle
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/^_+|_+$/g, "");
  const kind = reaper ? "reaper" : "stems";
  const filename = safe ? `${safe}_${kind}.zip` : `${kind}.zip`;
  const q = new URLSearchParams({ format, stems: names.join(",") });
  // Include click track: the zip gets the click as its own file too, lined up
  // with the stems (#805). The count-in is a mix-export option only: the
  // stems in a zip start at the song's first sample, so there is nowhere
  // before them for a count-in to go.
  _clickParams(q);
  if (reaper) q.set("reaper", "1");
  // Include MIDI in the Export menu: the .mid files of every lane that has
  // one go in the zip too, shown only while the song has one (laneMidiRows.js).
  if (exportMidiWanted(currentJobId)) q.set("midi", "1");
  return { url: `/api/jobs/${currentJobId}/stems/all.zip?${q}`, filename };
}

function _regionFilename(ext) {
  const safe = _currentTitle
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/^_+|_+$/g, "");
  return `${safe || "region"}_region.${ext}`;
}

// The region a drag hands over, or null when there is nothing to drag.
//
// Named with the region bounds and a short hash of its mixdown URL, unlike the
// Export Region filename: a dragged file lands in a folder nothing ever cleans
// up, and the Rust side reuses a file that is already there. Two loops, or two
// mixes of one loop (a fader, mute, key or click changed in between), sharing
// a name would mean the second drag silently handed over the first one's audio.
function _regionDragFilename(ext, url) {
  const safe = _currentTitle
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/^_+|_+$/g, "");
  return `${safe || "region"}_region_${_loopSpan()}_${_shortHash(url)}.${ext}`;
}

// 32-bit FNV-1a in base 36: tells two renders apart in a filename.
function _shortHash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

// The bounds, as a filename fragment. Both region drags carry it, because the
// exports folder is never cleaned up and the Rust side reuses a file already
// sitting there.
function _loopSpan() {
  return `${loopStart.toFixed(1)}-${loopEnd.toFixed(1)}`.replace(/\./g, "_");
}

// One lane's slice of the loop.
//
// At unity gain, and regardless of mute or solo: this is the stem, the way the
// lane's own download button gives you the stem, just trimmed to the loop. The
// mix, with the balance you set, is what the grip above the lanes carries. No
// click track or count-in either, for the same reason -- those belong to a
// mixdown, not to a single stem.
export function stemRegionDragPayload(name, ext = "wav") {
  if (!currentJobId || !loopEnabled || loopStart >= loopEnd) return null;
  const q = new URLSearchParams({
    stems: name,
    gains: "1.000",
    start: loopStart.toFixed(3),
    end: loopEnd.toFixed(3),
  });
  const safe = _currentTitle
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/_{2,}/g, "_")
    .slice(0, 80)
    .replace(/^_+|_+$/g, "");
  const stem = safe ? `${safe}_${name}` : name;
  const url = `/api/jobs/${currentJobId}/mixdown.${ext}?${q}`;
  return {
    url: _absolute(url),
    filename: `${stem}_region_${_loopSpan()}_${_shortHash(url)}.${ext}`,
  };
}

export function regionDragPayload(ext = "wav") {
  if (!loopEnabled || loopStart >= loopEnd) return null;
  // A key change this FFmpeg cannot export: no drag, rather than a file the
  // server refuses to render (#858). Also keeps the prewarm from asking.
  if (mixTransposeBlocked()) return null;
  // A drag hands over a file that exists: with effects, only once their
  // prints are made (prewarmRegionMix makes them), never the raw stems.
  const items = _chainItems(_effectiveMixGains().names);
  const prints = items.length ? knownPrints(currentJobId, items) : "";
  if (prints === null) return null;
  const url = _mixdownUrl(ext, true, prints);
  if (!url) return null;
  return { url: _absolute(url), filename: _regionDragFilename(ext, url) };
}

// Render the region before the user reaches for it.
//
// A drag has to be handed to the OS while the mouse button is still down, so
// the file cannot be rendered during the gesture: ffmpeg takes long enough
// that the button would be released first and the drag would never attach.
// Warming the server's render cache (_mixdown_cache_key in app/api/stems.py)
// is what makes the drag itself a file copy.
//
// Range: bytes=0-0 so this costs a render, which is the point, and not the
// transfer, which would be the whole region twice.
export function prewarmRegionMix(ext = "wav") {
  const items = loopEnabled && loopStart < loopEnd ? _chainItems(_effectiveMixGains().names) : [];
  if (items.length && knownPrints(currentJobId, items) === null) {
    ensurePrints(currentJobId, items)
      .then(() => prewarmRegionMix(ext))
      .catch((err) => console.warn("[export] printing the effects for a drag failed:", err));
    return;
  }
  const payload = regionDragPayload(ext);
  if (!payload) return;
  fetch(payload.url, { headers: { Range: "bytes=0-0" } }).catch(() => {});
}

export function downloadRegionMix(ext = "wav", onTransferStart) {
  if (!loopEnabled || loopStart >= loopEnd) return false;
  const url = _mixdownUrl(ext, true);
  if (!url) return false;
  const items = _chainItems(_effectiveMixGains().names);
  if (items.length) {
    return _triggerDownload(async () => _mixdownUrl(ext, true, await _printsFor(items)), _regionFilename(ext), onTransferStart);
  }
  return _triggerDownload(url, _regionFilename(ext), onTransferStart);
}
