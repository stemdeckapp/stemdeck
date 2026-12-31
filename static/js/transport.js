import { wakeContext } from "./audioHealth.js";
import { fmtTime, fmtTickLabel, fmtTimeMs, parseTimecode, storeGet, storeSet } from "./utils.js";
import { MIN_LOOP_SEC, loopDragResult } from "./loopRegion.js";
import { tickStepAt } from "./rulerTicks.js";
import {
  normalizeRulerUnit, rulerAvailability, rulerMode, buildBarModel, planRuler, positionAt,
} from "./barRuler.js";
import { snapActive, snapTime } from "./loopSnap.js";
import { playStartTarget } from "./songStartMath.js";
import { initSongStart } from "./songStart.js";
import {
  playBtn, stopBtn, loopBtn, loopSnapBtn, rulerUnitTimeBtn, rulerUnitBarsBtn,
  speedSlider,
  speedInput,
  pitchDownBtn,
  pitchUpBtn,
  pitchValueEl,
  pitchResetBtn,
  pitchWrap,
  speedWrap,
  rulerTime, wavesGrid, loopRegionEl, playheadMarker,
  multitrack, audioEngine, totalDuration, loopEnabled, loopStart, loopEnd,
  waveScroll, waveCanvas, multitrackContainer,
  presenceRulerEl, presencePlayheadEl,
  footerTimeElapsed, footerTimeTotal,
  loopStartInput, loopEndInput,
  metroBtn, metroPanel, metroMoreBtn, metroVolEl, metroVolBtn, metroVolPanel, metroVolLabel, metroBarEl, metroBarCustomEl, metroGroupEl, metroNoteEl,
  metroHalfBtn, metroOneBtn, metroDoubleBtn, metroCountInEl, metroSoundEl, metroEditBtn,
  metronomeSound, setMetronomeSound,
  metronome, metronomeEnabled, metronomeVolume, metronomeBeatsPerBar, metronomeHasBars,
  metronomeCountInBars, setMetronomeCountInBars,
  metronomeGrouping, setMetronomeGrouping,
  setMetronomeHasBars,
  skipSilence, songStartSec,
  setMetronomeEnabled, setMetronomeVolume, setMetronomeBeatsPerBar,
  setLoopEnabled, setLoopStart, setLoopEnd, setPlaybackSpeed, playbackSpeed,
  waveZoom, setWaveZoom, overviewRerenderFn,
} from "./state.js";
import { nudgeAllLanePitches, resetAllLanePitches, mixGlobals, setMixGlobals } from "./mixer.js";
import { isDownbeatIndex, barPositionIndex, getBeats as getGridBeats, getBars as getGridBars, hasBeatGrid } from "./beatgrid.js";
import { computeCountIn, defaultGrouping, normaliseGrouping } from "./metronome.js";
import { CLICK_SOUNDS } from "./clickSounds.js";
import { t, onLanguageChange, getLanguage } from "./i18n.js";
import { pitchBlockedKey } from "./pitchBus.js";
import { refitFooter } from "./footerFit.js";
import { SPEED_MIN, SPEED_MAX, FADER_MAX, SPEED_NOTCH, clampSpeed, parseSpeed, nextNotch } from "./speedParse.js";
import { initRecordUi } from "./capture/recordUi.js";
import { wheelIntent, gestureFactor, NOTCH_FACTOR } from "./wheelIntent.js";

// Zoom range. 1 is the whole track fitted to the panel; there is nothing below
// it to show, so it is the floor rather than a soft default.
//
// The ceiling is set by how many points back the picture, not by taste. A bar
// occupies OVERVIEW_BAR_SLOT_PX, so a panel of W pixels draws W/5 bars at 1x
// and Z times that at Zx. Ask for more bars than there are points and the
// extra ones repeat their neighbours: a fatter picture, not a closer one,
// which is the exact failure this feature exists to avoid.
//
// 10x needs roughly 2400 points for a full-width panel, so _PEAK_POINTS in
// app/pipeline/collect.py carries 3000. Raise them together or not at all.
//
// Tracks separated before that change kept 1500-point peaks.json and repeat
// bars past 5x on the streaming path. The Web Audio path is unaffected either
// way: it scans the decoded buffer itself, at whatever this ceiling asks for.
const WAVE_ZOOM_MIN = 1;
export const WAVE_ZOOM_MAX = 10;
// One wheel notch. Multiplicative, so a notch covers the same proportion of the
// range at 1x as at 4x; linear steps feel fast at the bottom and stuck at the top.
// wheelIntent.js owns the number, because its proportional zoom is scaled so
// that one notch of a mouse wheel is exactly this step.
const WAVE_ZOOM_STEP = NOTCH_FACTOR;

// The handles that drag audio out to the OS. Both run an HTML5 drag, and any
// pointer handler that calls preventDefault on their pointerdown stops that
// drag before it starts. Excluded from both loop gestures for that reason.
const DRAG_OUT_SELECTOR = "[data-loop-drag-out], [data-lane-drag-out]";
// Below this visible width the waveform stops compressing to fit and instead
// keeps a minimum size, overflowing horizontally so .wave-scroll can scroll.
const WAVE_MIN_WIDTH = 720;
// rulerTime is the canonical timeline reference for both click->time
// and time->pixel mapping. The wave-editor lays the ruler and the
// waveform body out so they should be horizontally aligned (both gutter
// 48 px on the left in studio mode), but using one element for both
// halves of the round-trip eliminates any subtle CSS drift -- clicking
// "1:00" on the ruler always lands a marker exactly under that tick,
// regardless of how the waves layer below happens to size itself.
function rulerRect() {
  return rulerTime?.getBoundingClientRect() || { left: 0, width: 1 };
}

function loopOverlayParent() {
  return document.querySelector(".waves-column") || rulerTime;
}

function ensureLoopRegionParent() {
  const parent = loopOverlayParent();
  if (parent && loopRegionEl.parentElement !== parent) {
    parent.appendChild(loopRegionEl);
  }
}

function timeFromClientX(clientX) {
  if (!totalDuration) return null;
  const rect = rulerRect();
  const x = clientX - rect.left;
  const frac = Math.max(0, Math.min(1, x / Math.max(1, rect.width)));
  return frac * totalDuration;
}

/// The clock that actually owns playback.
///
/// engineMode() defaults to "chunked", where audioEngine drives audio and the
/// multitrack is mounted with url: null for visuals only -- so operating on
/// `multitrack` directly moves nothing and reads 0. Everything in this module
/// already went through `audioEngine ?? multitrack`; exporting it stops other
/// modules re-deriving it and drifting (#515).
export function transport() {
  return audioEngine ?? multitrack;
}

// While a song loads there is no engine yet, and the transport is a multitrack
// still building its <audio> elements. Until they exist its setTime() throws,
// and its play() plays nothing but starts a frame loop that destroy() never
// cancels.
function loadingMultitrack(tx) {
  return tx === multitrack && tx.audios.length === 0;
}

export function setPlayheadTime(sec) {
  const tx = audioEngine ?? multitrack;
  if (!tx || !totalDuration || loadingMultitrack(tx)) return;
  const next = Math.max(0, Math.min(totalDuration, sec));
  tx.setTime(next);
  updatePlayheadMarker(next);
  updateFooterTimes(next);
  updatePresencePlayhead(next);
}

// Spacing of the timeline's labelled ticks: rulerTicks.js, a module of its own
// so node can test it. `contentWidthPx` is the width the ticks will actually
// occupy.
// What the ruler was last built from, as a string: its unit, its step, and for
// bars the grid it was drawn from. buildRuler mutates elements inside
// .wave-scroll, which is the element the resize observer watches, so rebuilding
// unconditionally from that callback can re-trigger it. Comparing against this
// makes the rebuild idempotent: once the ruler matches the width, the unit and
// the grid, it settles. It was the time step alone before the Bars ruler
// (#1427); a bare step could not tell a unit change or an edited grid from "no
// change", and the ruler would have kept the old marks.
let _rulerSig = "";

// The unit asked for: "time" or "bars". A saved preference, so it stays "bars"
// across a song with no bar data; only what is drawn falls back to time (see
// rulerMode), and the button says why.
const RULER_UNIT_KEY = "stemdeck:ruler-unit";
let _rulerUnit = "time";
// Set once the person presses the button, so a saved value that arrives late
// (on desktop the store may answer after a click, or never) cannot undo it.
let _rulerUnitTouched = false;
// Bumped on every change to the song's grid, so a rebuild sees an edit that
// leaves the beat count and the step as they were (a dragged beat).
let _gridRev = 0;

/**
 * What the ruler would draw right now. Read from the live grid every call and
 * never kept, so the grid of the previous song cannot reach the next one.
 */
function rulerState(durationSec, widthPx) {
  const beats = getGridBeats();
  const bars = getGridBars();
  const availability = rulerAvailability({ beats, bars });
  if (rulerMode({ unit: _rulerUnit, availability }) === "bars") {
    const plan = planRuler({ durationSec, widthPx, model: buildBarModel(beats, bars) });
    return { mode: "bars", availability, plan, signature: `${plan.signature}|${_gridRev}` };
  }
  const step = tickStepAt(durationSec, widthPx, waveZoom);
  return { mode: "time", availability, step, signature: `time|${step}` };
}

export function buildRuler(durationSec) {
  rulerTime.innerHTML = "";
  wavesGrid.innerHTML = "";
  const marker = document.createElement("div");
  marker.className = "playhead-marker";
  marker.setAttribute("aria-hidden", "true");
  marker.innerHTML =
    '<svg viewBox="0 0 10 10" width="10" height="10"><polygon points="0,0 10,0 5,8" fill="#e54e4e"></polygon></svg>';
  rulerTime.appendChild(marker);

  if (!durationSec || durationSec <= 0) {
    _rulerSig = "";
    syncRulerUnitButton();
    return;
  }
  // The ruler is width: calc(100% * var(--zoom)), so its own box already is the
  // zoomed width; no need to recompute it here.
  const state = rulerState(durationSec, rulerTime.getBoundingClientRect().width);
  _rulerSig = state.signature;
  syncRulerUnitButton();
  if (state.mode === "bars") {
    buildBarMarks(durationSec, state.plan);
    return;
  }
  for (let t = 0; t <= durationSec; t += state.step) {
    const leftPct = (t / durationSec) * 100;
    const tick = document.createElement("div");
    tick.className = "tick";
    tick.style.left = `${leftPct}%`;
    tick.innerHTML = `<span class="tick-label">${fmtTickLabel(t)}</span>`;
    rulerTime.appendChild(tick);

    const grid = document.createElement("div");
    grid.className = "grid-line";
    grid.style.left = `${leftPct}%`;
    wavesGrid.appendChild(grid);
  }
}

// The Bars ruler: a numbered tick at every n-th bar start, a short unnumbered
// one at the bars between, short beat ticks when there is room, and the same
// bar lines behind the lanes. Built into fragments and appended once; the count
// is bounded by planRuler. Text goes in with textContent.
function buildBarMarks(durationSec, plan) {
  const ruler = document.createDocumentFragment();
  const lanes = document.createDocumentFragment();
  for (const line of plan.barLines) {
    const leftPct = (line.time / durationSec) * 100;
    const tick = document.createElement("div");
    tick.className = line.label ? "tick bar-tick" : "tick bar-tick minor";
    tick.style.left = `${leftPct}%`;
    if (line.label) {
      const label = document.createElement("span");
      label.className = "tick-label";
      label.textContent = String(line.bar);
      tick.appendChild(label);
    }
    ruler.appendChild(tick);

    const grid = document.createElement("div");
    grid.className = "grid-line bar-line";
    grid.style.left = `${leftPct}%`;
    lanes.appendChild(grid);
  }
  for (const time of plan.beatTicks) {
    const tick = document.createElement("div");
    tick.className = "tick beat-tick";
    tick.style.left = `${(time / durationSec) * 100}%`;
    ruler.appendChild(tick);
  }
  rulerTime.appendChild(ruler);
  wavesGrid.appendChild(lanes);
}

// Rebuild the ruler where it stands. buildRuler re-creates the playhead marker
// and the loop region lives in it, so both are put back; defaulting the marker
// to 0 would yank the playhead to the start of the track, so it is only moved
// when something can say where the transport is.
function rebuildRulerInPlace() {
  buildRuler(totalDuration);
  const now = (audioEngine ?? multitrack)?.getCurrentTime?.();
  if (typeof now === "number") updatePlayheadMarker(now);
  updateLoopRegionVisual();
}

let _rulerRefreshRaf = 0;

function refreshRulerNow() {
  _rulerRefreshRaf = 0;
  syncRulerUnitButton();
  renderFooterReadoutNow();
  if (!multitrack || !(totalDuration > 0)) return;
  const next = rulerState(totalDuration, rulerTime?.getBoundingClientRect().width || 0);
  if (next.signature !== _rulerSig) rebuildRulerInPlace();
}

/**
 * Bring the ruler, the readout and the unit switch in line with the song's
 * grid. Call it whenever the grid arrives, is edited, or goes (a new song,
 * Reset). Coalesced into one frame so a beat dragged in Grid is one rebuild a
 * frame at most, and a no-op when nothing they are drawn from has changed.
 */
export function notifyRulerGridChanged() {
  _gridRev++;
  _barReadoutKey = "";
  if (_rulerRefreshRaf) return;
  _rulerRefreshRaf = requestAnimationFrame(refreshRulerNow);
}

// The grid read as bars, for the position readout. Rebuilt only after a grid
// change (_gridRev), never per frame; null when the song has no bars.
let _barModel = null;
let _barModelRev = -1;
function getBarModel() {
  if (_barModelRev !== _gridRev) {
    _barModel = buildBarModel(getGridBeats(), getGridBars());
    _barModelRev = _gridRev;
  }
  return _barModel;
}

// The readout as it was last written in bars, as a key: the bar, the beat and
// the total. updateFooterTimes runs every frame, and formatting a string to
// find out nothing changed is the work the existing readout avoids (#633).
let _barReadoutKey = "";
// What the bars readout's width was last sized for: total bars, widest bar and
// language. The readout's own width is held at that of its longest text, so
// the controls beside it do not slide while a song plays through bar 9 to 10
// or 99 to 100 (the same reason mm:ss holds its width, daw.css .footer-elapsed).
let _barReadoutSizedFor = "";

function sizeBarReadout(model, total) {
  const key = `${total}|${model.maxBeatsPerBar}|${getLanguage()}`;
  if (key === _barReadoutSizedFor || !footerTimeElapsed) return;
  _barReadoutSizedFor = key;
  const cs = getComputedStyle(footerTimeElapsed);
  const ctx = (_measureCanvas ??= document.createElement("canvas")).getContext("2d");
  ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const widest = ctx.measureText(t("position.barReadout", { bar: total, beat: model.maxBeatsPerBar })).width;
  footerTimeElapsed.style.minWidth = `${Math.ceil(widest) + 2}px`;
}
let _measureCanvas = null;

function renderFooterReadoutNow() {
  _barReadoutKey = "";
  const now = (audioEngine ?? multitrack)?.getCurrentTime?.();
  updateFooterTimes(typeof now === "number" ? now : 0);
}

/** The unit switch in the Position header: which unit is chosen, and whether Bars is on offer. */
function syncRulerUnitButton() {
  if (!rulerUnitTimeBtn || !rulerUnitBarsBtn) return;
  const availability = rulerAvailability({ beats: getGridBeats(), bars: getGridBars() });
  const ok = availability === "ok";
  rulerUnitBarsBtn.disabled = !ok;
  // The switch shows the choice, not what is drawn: a song with no bar data
  // shows time, and the title says why while the choice stays.
  const bars = _rulerUnit === "bars";
  rulerUnitBarsBtn.classList.toggle("active", bars);
  rulerUnitBarsBtn.setAttribute("aria-checked", bars ? "true" : "false");
  rulerUnitTimeBtn.classList.toggle("active", !bars);
  rulerUnitTimeBtn.setAttribute("aria-checked", bars ? "false" : "true");
  rulerUnitTimeBtn.title = t("position.unitTimeTitle");
  rulerUnitBarsBtn.title = t(ok ? "timeline.barsTitle"
    : availability === "noGrid" ? "timeline.barsNoGrid" : "timeline.barsNoMarks");
}

function setRulerUnit(unit) {
  if (unit === _rulerUnit) return;
  _rulerUnitTouched = true;
  _rulerUnit = unit;
  refreshRulerNow();
  // The readout is wider in bars than in mm:ss.
  refitFooter();
  storeSet(RULER_UNIT_KEY, _rulerUnit)
    .catch((e) => console.warn("[transport] failed to save ruler unit pref:", e));
}

function wireRulerUnit() {
  if (!rulerUnitTimeBtn || !rulerUnitBarsBtn) return;
  onLanguageChange(() => { syncRulerUnitButton(); renderFooterReadoutNow(); });
  // Time first; the saved choice is applied when the store answers. On desktop
  // that promise may never resolve, so nothing waits on it.
  storeGet(RULER_UNIT_KEY, null).then((v) => {
    if (_rulerUnitTouched || typeof v !== "string") return;
    const unit = normalizeRulerUnit(v);
    if (unit === _rulerUnit) return;
    _rulerUnit = unit;
    refreshRulerNow();
    refitFooter();
  }).catch((e) => console.warn("[transport] failed to load ruler unit pref:", e));
  rulerUnitTimeBtn.addEventListener("click", () => setRulerUnit("time"));
  rulerUnitBarsBtn.addEventListener("click", () => setRulerUnit("bars"));
  syncRulerUnitButton();
}

let _laneLayer = null;
let _laneLine = null;

/**
 * The playhead line over the lanes: an element of its own in the lane layer
 * (waves.css .lane-playhead-line). It used to be the layer's ::before placed
 * by a custom property on the layer, and setting that every frame made the
 * browser restyle every element under the layer (1800 to 2700 with takes:
 * about 10 ms a frame); moving one element restyles one.
 */
function laneLine(layer) {
  if (_laneLine?.isConnected && _laneLine.parentElement === layer) return _laneLine;
  _laneLine = layer.querySelector(":scope > .lane-playhead-line");
  if (!_laneLine) {
    _laneLine = document.createElement("div");
    _laneLine.className = "lane-playhead-line";
    _laneLine.setAttribute("aria-hidden", "true");
    layer.appendChild(_laneLine);
  }
  return _laneLine;
}

// The lanes are covered by Streamer or Karaoke: nothing to move under them
// (the view's close moves the line to where the song is).
const lanesCovered = () => {
  const c = document.documentElement.classList;
  return c.contains("streamer-open") || c.contains("karaoke-open");
};

// Where the playhead line ends, measured only when the layout changes.
//
// The line over the lanes ends at the last lane, and the ruler's own line
// ends there too. Both used to be measured every frame, after this frame's
// writes, which forced a layout inside the frame's script on top of the one
// the frame does anyway (121 a second instead of 60, measured with 45 takes,
// 53 rows), to read numbers that had not changed. Now they are kept,
// and measured again only when something that decides them changes: a row
// added, removed or resized (an EQ panel, a take lane, the zoom, the window),
// the ruler or the lanes' boxes resized, or a scroll that moves the lanes
// under the ruler. Each of those re-measures and re-applies at once, in the
// frame it happened, so the line looks exactly as it did.
let _laneGeom = null; // { height, markerH } as CSS lengths; null: measure
let _lanePct = null; // the playhead's last position, in percent
let _laneWatched = null; // the layer the observers are on
let _laneResize = null;
let _laneRows = null;

function measureLaneGeometry(layer, m) {
  const rows = layer.querySelectorAll(":scope > .stem-waveform-row");
  const last = rows[rows.length - 1];
  const geom = { height: last ? `${last.offsetTop + last.offsetHeight}px` : "0px", markerH: null };
  // The ruler's own line (waves.css .playhead-marker::after) shows through
  // where no lane covers it: end it at the last lane too. Rects are in
  // screen pixels and the app may be CSS-zoomed; the ruler's height in
  // both units gives the factor back to layout pixels.
  if (last) {
    const zoom = rulerTime.getBoundingClientRect().height / (rulerTime.offsetHeight || 1) || 1;
    const span = (last.getBoundingClientRect().bottom - m.getBoundingClientRect().top) / zoom;
    // ::after starts 8px down and adds 26px to the variable.
    geom.markerH = `${Math.max(0, span - 8 - 26)}px`;
  }
  return geom;
}

function applyLaneGeometry(line, m, geom) {
  if (line.style.height !== geom.height) line.style.height = geom.height;
  if (geom.markerH !== null && m.style.getPropertyValue("--wave-playhead-h") !== geom.markerH) {
    m.style.setProperty("--wave-playhead-h", geom.markerH);
  }
}

/** Measure and apply again now, where the line already is. */
function refreshLaneGeometry() {
  _laneGeom = null;
  if (_lanePct === null || !totalDuration || lanesCovered()) return;
  const m = rulerTime?.querySelector(".playhead-marker");
  if (!m || !_laneLayer?.isConnected) return;
  _laneGeom = measureLaneGeometry(_laneLayer, m);
  applyLaneGeometry(laneLine(_laneLayer), m, _laneGeom);
}

// A scroll moves the lanes under the ruler (the marker's span), not the rows.
function onLaneScroll(e) {
  const t = e.target;
  if (t === document || (t instanceof Node && (t.contains(_laneLayer) || t.contains(rulerTime)))) refreshLaneGeometry();
}

/**
 * Watch what decides the geometry: the rows (added, removed, resized), the
 * layer, the ruler, and every box between them and their common ancestor.
 * Without ResizeObserver the geometry is measured every frame, as before.
 */
function watchLaneLayer(layer) {
  if (_laneWatched === layer) return;
  _laneResize?.disconnect();
  _laneRows?.disconnect();
  _laneWatched = layer;
  _laneGeom = null;
  if (typeof ResizeObserver !== "function" || typeof MutationObserver !== "function") {
    _laneResize = null;
    _laneRows = null;
    return;
  }
  // The callback runs after layout and before paint: re-measured there, the
  // frame that changed the layout is painted with the new geometry.
  _laneResize = new ResizeObserver(refreshLaneGeometry);
  const boxes = new Set([layer, rulerTime]);
  const top = document.getElementById("lanes") || document.body;
  for (const start of [layer, rulerTime]) {
    for (let n = start?.parentElement; n && n !== document.body; n = n.parentElement) {
      boxes.add(n);
      if (n === top) break;
    }
  }
  for (const row of layer.children) boxes.add(row);
  for (const box of boxes) if (box) _laneResize.observe(box);
  _laneRows = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeType === 1) _laneResize.observe(n);
      for (const n of r.removedNodes) if (n.nodeType === 1) _laneResize.unobserve(n);
    }
    // The resize callback for a new row follows after layout; a removal has
    // none, so measure on the next frame's update.
    _laneGeom = null;
  });
  _laneRows.observe(layer, { childList: true });
  if (!onLaneScroll.added) {
    document.addEventListener("scroll", onLaneScroll, { capture: true, passive: true });
    window.addEventListener("resize", refreshLaneGeometry);
    onLaneScroll.added = true;
  }
}

export function updatePlayheadMarker(currentSec) {
  if (!playheadMarker || !totalDuration || lanesCovered()) return;
  const m = rulerTime.querySelector(".playhead-marker");
  if (m) {
    // Position relative to the ruler itself (the marker is a ruler
    // child) so the playhead always sits exactly under the tick at
    // the matching time. Use percent instead of px: app-level CSS
    // zoom scales getBoundingClientRect() values, while left/width
    // styles are interpreted in unzoomed layout pixels.
    const pct = Math.max(0, Math.min(100, (currentSec / totalDuration) * 100));
    _lanePct = pct;
    // The same line over the lanes (waves.css), above a video track's frames.
    if (!_laneLayer?.isConnected) _laneLayer = document.querySelector(".stem-waveform-layer");
    if (_laneLayer) watchLaneLayer(_laneLayer);
    // Measured before this frame's writes, so the read finds the layout as
    // the last frame left it rather than forcing it again.
    if (_laneLayer && (!_laneGeom || !_laneResize)) _laneGeom = measureLaneGeometry(_laneLayer, m);
    m.style.left = `${pct}%`;
    if (_laneLayer) {
      const line = laneLine(_laneLayer);
      // Ends at the last lane: the + track row under it is not a lane.
      line.style.left = `${pct}%`;
      applyLaneGeometry(line, m, _laneGeom);
    }
  }
}

// Mirror the elapsed/total time into the transport-footer's two side
// labels (which used to show hardcoded "00:00.000" / "03:38.000"). Driven
// from the same wavesurfer "timeupdate" event that already updates #t-time,
// so every label stays in sync without extra event plumbing.
//
// Written only when the text actually changes. This runs every frame while
// playing, and assigning textContent replaces the text node even when the
// string is the same, which re-lays out the whole footer control strip sixty
// times a second to show a number that moves once a second (#633).
export function updateFooterTimes(currentSec) {
  if (!totalDuration) return;
  const model = _rulerUnit === "bars" ? getBarModel() : null;
  if (model) {
    const pos = positionAt(model, currentSec);
    const total = model.starts[model.starts.length - 1].bar;
    const key = pos ? `${pos.bar}|${pos.beat}|${total}` : `-|${total}`;
    if (key === _barReadoutKey) return;
    _barReadoutKey = key;
    // Before bar 1 and after the last beat there is no number to give.
    const elapsed = t("position.barReadout", { bar: pos ? pos.bar : "-", beat: pos ? pos.beat : "-" });
    footerTimeElapsed?.classList.add("is-bars");
    sizeBarReadout(model, total);
    if (footerTimeElapsed && footerTimeElapsed.textContent !== elapsed) footerTimeElapsed.textContent = elapsed;
    if (footerTimeTotal && footerTimeTotal.textContent !== String(total)) footerTimeTotal.textContent = String(total);
    return;
  }
  _barReadoutKey = "";
  if (footerTimeElapsed?.classList.contains("is-bars")) {
    footerTimeElapsed.classList.remove("is-bars");
    footerTimeElapsed.style.minWidth = "";
    _barReadoutSizedFor = "";
  }
  const elapsed = fmtTime(currentSec);
  const total = fmtTime(totalDuration);
  if (footerTimeElapsed && footerTimeElapsed.textContent !== elapsed) footerTimeElapsed.textContent = elapsed;
  if (footerTimeTotal && footerTimeTotal.textContent !== total) footerTimeTotal.textContent = total;
}

// Build the presence-panel ruler labels from the actual track duration.
// The HTML ships 8 placeholder <b> tags ("0:00 ... 3:38"); we replace
// each label's text with a tick at evenly-spaced fractions of the song.
export function buildPresenceRuler(durationSec) {
  if (!presenceRulerEl) return;
  const ticks = presenceRulerEl.querySelectorAll("b");
  if (!ticks.length) return;
  if (!durationSec || durationSec <= 0) {
    for (const t of ticks) t.textContent = "0:00";
    return;
  }
  // 8 ticks -- evenly distribute from 0 to duration.
  const n = ticks.length;
  for (let i = 0; i < n; i++) {
    const frac = i / (n - 1);
    ticks[i].textContent = fmtTickLabel(frac * durationSec);
  }
}

// Move the gold playhead line that overlays the presence-bars panel.
// Uses left% within the .presence-bars container, which spans the full
// duration -- matches the ruler ticks above it.
export function updatePresencePlayhead(currentSec) {
  if (!presencePlayheadEl) return;
  if (!totalDuration || totalDuration <= 0) {
    presencePlayheadEl.classList.add("hidden");
    return;
  }
  const pct = Math.max(0, Math.min(100, (currentSec / totalDuration) * 100));
  presencePlayheadEl.style.left = `${pct}%`;
  presencePlayheadEl.classList.remove("hidden");
}

export function updateLoopRegionVisual() {
  const regionItem = document.getElementById("t-export-region");
  const hasRegion = loopEnabled && totalDuration > 0 && loopEnd > loopStart;
  if (regionItem) regionItem.setAttribute("aria-disabled", String(!hasRegion));
  // Keep the engine's loop bounds in sync with every loop change (toggle/drag);
  // the engine wraps playback itself off these values. No-op on streaming path.
  audioEngine?.setLoop(loopEnabled, loopStart, loopEnd);
  // Mirror the bounds into the exact-loop text fields (skips fields being edited).
  syncLoopInputs();
  if (!loopEnabled || !totalDuration) {
    loopRegionEl.classList.add("hidden");
    document.querySelector(".waves-column")?.classList.remove("loop-armed");
    return;
  }
  ensureLoopRegionParent();
  // Keep the loop overlay in the same normalized timeline coordinate
  // system as the ruler ticks. Percentages avoid CSS zoom mismatch:
  // pointer coordinates and getBoundingClientRect() are visual pixels,
  // but style.left/style.width in px are unzoomed layout pixels.
  const startPct = Math.max(0, Math.min(100, (loopStart / totalDuration) * 100));
  const endPct = Math.max(0, Math.min(100, (loopEnd / totalDuration) * 100));
  loopRegionEl.style.left = `${startPct}%`;
  loopRegionEl.style.width = `${Math.max(0, endPct - startPct)}%`;
  loopRegionEl.classList.remove("hidden");
  positionLaneNuggets(endPct);
}

// The per-lane drag nuggets live in the waveform overlay, not in the loop
// region, because each one has to sit on its own lane. They follow the loop
// through a custom property on the column both subtrees share: one write per
// loop change rather than one per lane per frame.
//
// No minimum size. A width threshold in percent is a threshold on the fraction
// of the song selected, so a four-bar loop in a four-minute track never meets
// it and the handles simply never appear -- which is what shipped first and is
// the whole reason this note exists. Measuring pixels instead would go stale,
// since zooming changes the rendered width without going through here.
//
// On a selection narrower than the nugget it does cover the resize handles,
// but those extend 7px outside the region on each side (.loop-handle in
// waves.css), so both stay grabbable from the outer edge.
function positionLaneNuggets(endPct) {
  // The column itself, not whatever the region is parented to:
  // loopOverlayParent falls back to the ruler when the column does not exist
  // yet, and the class would then be added to one element and removed from
  // another, leaving the handles showing with no loop behind them.
  const column = document.querySelector(".waves-column");
  if (!column) return;
  column.style.setProperty("--loop-right", `${endPct}%`);
  column.classList.add("loop-armed");
}

// Keep the exact-loop text fields in sync with loopStart/loopEnd after any
// programmatic change (drag, toggle). Never overwrite a field the user is
// actively editing, and disable both when no track is loaded.
function syncLoopInputs() {
  const enabled = totalDuration > 0;
  for (const [input, value] of [
    [loopStartInput, loopStart],
    [loopEndInput, loopEnd],
  ]) {
    if (!input) continue;
    input.disabled = !enabled;
    if (document.activeElement !== input) input.value = fmtTimeMs(value);
  }
}

// Commit a typed loop time. Invalid/out-of-range input reverts the field to the
// current stored value (self-evident rejection) rather than raising an error;
// showError lives in the import form and would surface in the wrong place.
function commitLoopInput(which) {
  const input = which === "start" ? loopStartInput : loopEndInput;
  if (!input) return;
  const revert = () => {
    input.value = fmtTimeMs(which === "start" ? loopStart : loopEnd);
  };
  const parsed = parseTimecode(input.value);
  if (parsed === null || totalDuration <= 0) {
    revert();
    return;
  }
  const v = Math.max(0, Math.min(totalDuration, parsed));
  const start = which === "start" ? v : loopStart;
  const end = which === "end" ? v : loopEnd;
  if (end - start < MIN_LOOP_SEC) {
    revert();
    return;
  }
  setLoopRange(start, end);
}

/// Arm the loop over an explicit span, and show it.
///
/// Callers that already know both bounds all need the same five steps, and the
/// button class and the overlay redraw are the two that are silent when
/// forgotten: the loop plays correctly and nothing on screen says it is on.
/// Returns false when the span is too short to loop, so a caller can say why.
export function setLoopRange(start, end) {
  if (!(end - start >= MIN_LOOP_SEC)) return false;
  setLoopStart(start);
  setLoopEnd(end);
  setLoopEnabled(true);
  loopBtn.classList.add("active");
  updateLoopRegionVisual();
  return true;
}

// Wheel over a loop field nudges it, in seconds on the left of the decimal
// point and in milliseconds on the right. Two units in one field is the whole
// point: a loop boundary is chosen coarsely first and then trimmed, and doing
// the trim by retyping nine characters is why the fields were barely used.
//
// A tenth of a second per notch on the seconds half, ten milliseconds on the
// other. One millisecond per notch would need a hundred notches to cover what
// the ear can hear.
const LOOP_WHEEL_SEC = 0.1;
const LOOP_WHEEL_MS = 0.01;

// Which half of the field the pointer is over. Character-level hit-testing
// inside an <input> is not reliable across browsers (caretRangeFromPoint
// returns the element, not an offset inside it), but only one boundary matters
// here, so measure the text up to the decimal point and compare. The field is
// centre-aligned and its padding is symmetric, so the border box and the
// content box share a centre and the string starts halfway through the
// leftover space.
let _loopWheelCtx = null;
function loopWheelUnit(input, clientX) {
  const value = input.value || "";
  const dot = value.indexOf(".");
  if (dot < 0) return "sec";
  const style = getComputedStyle(input);
  _loopWheelCtx ||= document.createElement("canvas").getContext("2d");
  _loopWheelCtx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const full = _loopWheelCtx.measureText(value).width;
  const throughDot = _loopWheelCtx.measureText(value.slice(0, dot + 1)).width;
  const rect = input.getBoundingClientRect();
  const textStart = rect.left + (rect.width - full) / 2;
  return clientX >= textStart + throughDot ? "ms" : "sec";
}

// Same rules as a typed commit: clamp to the track, never let the two bounds
// cross inside MIN_LOOP_SEC. A nudge that would break either is dropped rather
// than clamped to the limit, so holding the wheel against the end of a track
// does not silently drag the other bound along.
function nudgeLoopInput(which, direction, unit) {
  if (totalDuration <= 0) return;
  const step = unit === "ms" ? LOOP_WHEEL_MS : LOOP_WHEEL_SEC;
  const current = which === "start" ? loopStart : loopEnd;
  const next = Math.round((current + direction * step) * 1000) / 1000;
  if (next < 0 || next > totalDuration) return;
  const start = which === "start" ? next : loopStart;
  const end = which === "end" ? next : loopEnd;
  setLoopRange(start, end);
}

function wireLoopInputs() {
  for (const [input, which] of [
    [loopStartInput, "start"],
    [loopEndInput, "end"],
  ]) {
    if (!input) continue;
    input.addEventListener("blur", () => commitLoopInput(which));
    input.addEventListener(
      "wheel",
      (e) => {
        if (input.disabled || totalDuration <= 0) return;
        // The lanes scroll or zoom on wheel (#493, #1164) and the page
        // scrolls; none of that is what a wheel over a numeric field asks for.
        e.preventDefault();
        e.stopPropagation();
        nudgeLoopInput(which, e.deltaY < 0 ? 1 : -1, loopWheelUnit(input, e.clientX));
        // syncLoopInputs leaves a focused field alone so it cannot overwrite
        // what is being typed. A wheel is not typing, so write it back here.
        input.value = fmtTimeMs(which === "start" ? loopStart : loopEnd);
      },
      { passive: false }
    );
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        input.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        input.value = fmtTimeMs(which === "start" ? loopStart : loopEnd);
        input.blur();
      }
    });
  }
  syncLoopInputs();
}

// Standard DAW transport state machine:
//   [stopped]  (paused at start)  ─Play→  [playing]
//        ↑                                  ↓ Play
//      Stop                                [paused]  (paused mid-track)
//                       Stop ↓
//                          [stopped]
//
// Play button is a Play/Pause toggle. Stop both pauses and returns the
// playhead to 0 (or loopStart if loop is on). Visual state is driven
// from the multitrack lifecycle events in player.js (mt.on play/pause/
// timeupdate) — click handlers only mutate the transport, never the
// button's CSS class. That way manual seeks (e.g. clicking the ruler)
// keep the button states in sync without extra plumbing.
// WKWebView (Tauri desktop) has small audio buffers. After a seek, all
// audio elements drop their buffers and issue new range requests simultaneously.
// Calling play() before they reach HAVE_FUTURE_DATA (readyState >= 3) causes
// choppiness. Wait for all elements to be ready, with a hard 1.5 s fallback so
// the user is never stuck. Desktop browsers buffer aggressively enough that
// this wait is skipped entirely (readyState is already >= 3 by the time play
// is pressed after a seek).
function _playWhenReady() {
  if (!multitrack || loadingMultitrack(multitrack)) return;
  const inTauri = Boolean(window.__TAURI__?.core?.invoke);
  if (!inTauri) { multitrack.play(); return; }

  const audios = (multitrack.audios ?? [])
    .filter((a) => a instanceof HTMLMediaElement && a.src);
  const notReady = audios.filter((a) => a.readyState < 3);
  if (!notReady.length) { multitrack.play(); return; }

  let fired = false;
  const fire = () => { if (!fired && multitrack && !multitrack.isPlaying()) { fired = true; multitrack.play(); } };
  const waits = notReady.map((a) => new Promise((res) => {
    if (a.readyState >= 3) { res(); return; }
    const onReady = () => { a.removeEventListener("canplay", onReady); res(); };
    a.addEventListener("canplay", onReady);
  }));
  Promise.all(waits).then(fire);
  window.setTimeout(fire, 1500);
}

// The live beat grid to count against: the editor's copy when it holds one
// (reflects unsaved drags), else the grid last handed to the metronome UI.
function _currentGrid() {
  const edited = getGridBeats?.() ?? [];
  if (edited.length) return { beats: edited, bars: getGridBars?.() ?? [] };
  if (_lastGrid?.beats?.length) return { beats: _lastGrid.beats, bars: _lastGrid.bars ?? [] };
  return null;
}

// Bumped by every pause and stop, so a count-in still waiting for its start
// to be scheduled knows it has been overtaken and does not sound afterwards.
let _countInGeneration = 0;

function _dropCountIn() {
  _countInGeneration++;
  metronome?.cancelCountIn?.();
}

/**
 * Whether a count-in is running: playback has been started with count-in
 * bars set, and the song has not entered yet. Read from the engine's own
 * start (its clock mapping) rather than kept as a flag of its own, so it can
 * never disagree with what is heard. A start still waiting for its stems or
 * its first chunk counts too, since its count-in has not begun. The marker
 * keys (timelineTags.js) leave the playhead alone meanwhile.
 */
export function isCountInRunning() {
  const eng = audioEngine;
  if (metronomeCountInBars < 1 || !eng?.isPlaying?.()) return false;
  if (!eng.isClockReady?.()) return true;
  const ctx = eng.audioContext;
  const mapping = eng.getOutputMapping?.();
  return Boolean(ctx && mapping) && mapping.startCtxTime > ctx.currentTime;
}

// Arm a count-in when it is enabled and the engine + grid can support one.
// Starts the audio late (engine.play(leadIn)) and schedules the count clicks in
// the gap, whether or not the running click is on. Returns true when it took
// over starting playback, so the caller does not also start it immediately.
function _armCountIn(eng, startPos) {
  if (metronomeCountInBars < 1 || !eng?.supportsCountIn || !metronome) return false;
  const grid = _currentGrid();
  if (!grid) return false;
  const { leadIn, clicks } = computeCountIn(grid.beats, grid.bars, {
    countBars: metronomeCountInBars,
    multiplier: metronome.getMultiplier?.() ?? 1,
    accentMode: metronomeBeatsPerBar,
    groups: metronomeGrouping,
    start: startPos,
  });
  if (leadIn <= 0 || !clicks.length) return false;
  // Clicks sit in source time, leading into the start position: the last lands
  // one beat before the audio, so the song enters on the next downbeat.
  const sourceClicks = clicks.map((c) => ({ time: startPos - leadIn + c.offset, accent: c.accent }));
  // The clicks can only be placed once the engine's clock describes this
  // start, and on the streaming engine that can be after a fetch. Scheduling
  // them as soon as play() returned used the previous start's clock and put
  // every one in the past, so only the first play of a track ever counted in
  // (#655). Wait for the start, and drop the count-in if a pause or stop got
  // there first.
  // The metronome is held as it is now: if the track changes while the start
  // is still waiting, the live binding points at the next track's click, and
  // this one's clicks belong to this one. A destroyed metronome ignores them.
  const generation = ++_countInGeneration;
  const clickTrack = metronome;
  const start = eng.play(leadIn);
  start.then((started) => {
    if (!started || generation !== _countInGeneration) return;
    clickTrack.playCountIn(sourceClicks);
  });
  return start;
}

// The Play button is lit as soon as Play is pressed, because the engine may
// only start after a fetch, or after its stems load. A start that never
// happened (the stems could not be read, or the fetch failed) must not leave
// it lit over silence. A pause or another Play in between leaves the engine
// in charge of the state, so only an engine that is not playing turns it off.
function _unlightIfNotStarted(start) {
  Promise.resolve(start).then((started) => {
    if (!started && !audioEngine?.isPlaying?.()) playBtn.classList.remove("playing");
  }, (err) => console.warn("[transport] play failed:", err));
}

/**
 * Play or pause. Play at the very start of a song begins at its first sound
 * when "Skip silence at the start" is on (#1422); `{ keepPlace: true }` is for
 * a caller that has already fixed where the song starts from and must not have
 * it moved (a take being recorded). The click handlers pass an event as the
 * first argument, which has no such key.
 */
export function togglePlayPause(options) {
  const keepPlace = options?.keepPlace === true;
  const eng = audioEngine;
  const tx = eng ?? multitrack;
  if (!tx) return;
  if (tx.isPlaying()) {
    tx.pause();
    _dropCountIn(); // drop a count-in if paused before the audio enters
    // The engine emits no play/pause events (the multitrack stays silent), so
    // the play-button visual that the ws "pause" handler normally toggles must
    // be driven here directly.
    if (eng) playBtn.classList.remove("playing");
    return;
  }
  const ctx = tx.audioContext;
  // Safari requires play() to be called synchronously within the user-gesture
  // handler. Resume the AudioContext fire-and-forget so the context becomes
  // live, then call play() immediately on the same tick.
  wakeContext(ctx);
  // Snap playhead to loopStart on play (DAW convention).
  if (loopEnabled && totalDuration > 0 && !loadingMultitrack(tx)) {
    tx.setTime(loopStart);
  } else if (!keepPlace && totalDuration > 0 && !loadingMultitrack(tx)) {
    // From the very start (Stop, or a song that ended), begin at the first
    // sound. The count-in below then leads into that point, not into the
    // silence before it. The audio is not cut; a seek into the silence is
    // played from where it was put.
    const from = playStartTarget(tx.getCurrentTime?.() ?? 0, {
      enabled: skipSilence,
      startSec: songStartSec,
      loopEnabled,
      duration: totalDuration,
    });
    if (from !== null) tx.setTime(from);
  }
  if (eng) {
    // Match the engine's own end-of-track reset so the count-in leads into the
    // same position playback will actually start from.
    let startPos = eng.getCurrentTime?.() ?? 0;
    if (totalDuration > 0 && startPos >= totalDuration) startPos = 0;
    _unlightIfNotStarted(_armCountIn(eng, startPos) || eng.play());
    playBtn.classList.add("playing");
    stopBtn.classList.remove("stopped");
  } else {
    _playWhenReady();
  }
}

/**
 * Play on from where the playhead is: no count-in and no snap to the loop
 * start, which are for a press of Play. For playback that was going before a
 * reload of the song (reloadPlace.js), so it carries on where it stopped.
 */
export function resumePlayback() {
  const eng = audioEngine;
  const tx = eng ?? multitrack;
  if (!tx || tx.isPlaying()) return;
  const ctx = tx.audioContext;
  wakeContext(ctx);
  if (eng) {
    _unlightIfNotStarted(eng.play());
    playBtn.classList.add("playing");
    stopBtn.classList.remove("stopped");
  } else {
    _playWhenReady();
  }
}

export function stopTransport() {
  const eng = audioEngine;
  const tx = eng ?? multitrack;
  if (!tx) return;
  tx.pause();
  _dropCountIn(); // a count-in in progress must not outlive Stop
  if (!loadingMultitrack(tx)) tx.setTime(loopEnabled ? loopStart : 0); // engine: setTime → onTime → stop visual
  if (eng) playBtn.classList.remove("playing");
}

/// Switch the loop off and hide its region. The caller that armed a loop for
/// someone else (the marker bar's loop button) uses this to put it away.
export function clearLoop() {
  setLoopEnabled(false);
  loopBtn.classList.remove("active");
  updateLoopRegionVisual();
}

export function toggleLoop() {
  setLoopEnabled(!loopEnabled);
  loopBtn.classList.toggle("active", loopEnabled);
  updateLoopRegionVisual();
}

// ─── Loop snap (#1384) ───
//
// The Snap button is a saved preference; holding Shift while dragging flips it
// for that drag. The grid is read live on every call, so a grid the person has
// just edited is what the next pointer move snaps to.
const _LOOP_SNAP_KEY = "stemdeck:loop-snap";
let _loopSnap = false;

function renderLoopSnapButton() {
  if (!loopSnapBtn) return;
  const grid = hasBeatGrid();
  loopSnapBtn.disabled = !grid;
  loopSnapBtn.classList.toggle("active", grid && _loopSnap);
  loopSnapBtn.setAttribute("aria-pressed", grid && _loopSnap ? "true" : "false");
  loopSnapBtn.title = grid ? t("position.loopSnapTitle") : t("position.loopSnapNoGrid");
}

// Called when a track's grid arrives or goes. The saved choice is kept across a
// track with no grid; only the button is unavailable then.
export function updateLoopSnapAvailability() {
  renderLoopSnapButton();
}

function wireLoopSnap() {
  if (!loopSnapBtn) return;
  onLanguageChange(renderLoopSnapButton);
  storeGet(_LOOP_SNAP_KEY, null).then((v) => {
    if (typeof v === "boolean") _loopSnap = v;
    renderLoopSnapButton();
  }).catch((e) => console.warn("[transport] failed to load loop snap pref:", e));
  loopSnapBtn.addEventListener("click", () => {
    _loopSnap = !_loopSnap;
    renderLoopSnapButton();
    storeSet(_LOOP_SNAP_KEY, _loopSnap)
      .catch((e) => console.warn("[transport] failed to save loop snap pref:", e));
  });
  renderLoopSnapButton();
}

// `time` moved onto the grid when this event's drag snaps, otherwise as it is.
function snapLoopTime(time, e) {
  if (!snapActive({ enabled: _loopSnap, shiftKey: e.shiftKey, hasGrid: hasBeatGrid() })) return time;
  const width = rulerRect().width;
  return snapTime(time, {
    beats: getGridBeats(),
    bars: getGridBars(),
    pxPerSec: totalDuration > 0 ? width / totalDuration : 0,
  });
}

// Click-drag on the timeline ruler or waveform body to define the loop
// region. Drag direction doesn't matter -- start and end get sorted.
// Adjust an existing loop region rather than redrawing it (#538, discussion
// #507).
//
// Three gestures on one element:
//   - a handle at either edge moves only that edge, so a loop can be tightened
//     one side at a time instead of being re-measured from scratch;
//   - the body moves both edges together, preserving length, so a loop found by
//     ear can be slid;
//   - a press that does not move is still a seek, which is what the region did
//     before it became interactive, and losing that would be a regression for
//     anyone who just wants to click inside their selection.
//
// Pointer events throughout, so this works with touch and pen as well as a
// mouse.
function wireLoopRegionAdjust() {
  if (!loopRegionEl) return;

  let mode = null; // "start" | "end" | "move"
  let pointerId = null;
  let grabTime = 0; // where in the track the pointer went down
  let fromStart = 0;
  let fromEnd = 0;
  let moved = false;

  const apply = (t, e) => {
    let pointerTime;
    if (mode === "move") {
      // Sliding the region: it is the start edge that lands on the grid, and
      // the pointer is moved by whatever that takes, so the length is kept.
      const snappedStart = snapLoopTime(fromStart + (t - grabTime), e);
      pointerTime = grabTime + (snappedStart - fromStart);
    } else {
      pointerTime = snapLoopTime(t, e);
    }
    const next = loopDragResult({
      mode,
      pointerTime,
      grabTime,
      fromStart,
      fromEnd,
      duration: totalDuration,
    });
    setLoopStart(next.start);
    setLoopEnd(next.end);
    updateLoopRegionVisual();
  };

  loopRegionEl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !totalDuration) return;
    // Starting a pointer-drag from the same gesture would move the region
    // while it is being dragged out.
    if (e.target.closest(DRAG_OUT_SELECTOR)) return;
    const t = timeFromClientX(e.clientX);
    if (t === null) return;
    mode = e.target.closest("[data-loop-handle]")?.dataset.loopHandle ?? "move";
    pointerId = e.pointerId;
    grabTime = t;
    fromStart = loopStart;
    fromEnd = loopEnd;
    moved = false;
    loopRegionEl.classList.add("dragging");
    loopRegionEl.setPointerCapture(e.pointerId);
    // Stops wireLoopDrag's surface handler starting a fresh selection
    // underneath this one.
    e.stopPropagation();
    e.preventDefault();
  });

  loopRegionEl.addEventListener("pointermove", (e) => {
    if (mode === null || e.pointerId !== pointerId) return;
    const t = timeFromClientX(e.clientX);
    if (t === null) return;
    // Same threshold the create-drag uses to tell a click from a drag.
    if (Math.abs(t - grabTime) >= MIN_LOOP_SEC) moved = true;
    apply(t, e);
    e.preventDefault();
  });

  const finish = (e) => {
    if (mode === null || e.pointerId !== pointerId) return;
    const wasMove = mode === "move";
    mode = null;
    pointerId = null;
    loopRegionEl.classList.remove("dragging");
    if (!moved && wasMove) {
      // A press with no travel: seek, exactly as clicking here did before the
      // region took pointer events.
      setPlayheadTime(grabTime);
    }
    syncLoopInputs();
  };

  loopRegionEl.addEventListener("pointerup", finish);
  loopRegionEl.addEventListener("pointercancel", finish);
}

// Tiny drags are treated as clicks and seek the playhead instead.
function wireLoopDrag() {
  let dragging = false;
  let dragStartTime = 0;
  let dragAnchor = 0; // dragStartTime after snapping
  let activePointerId = null;
  let moved = false;

  const startDrag = (e, surface) => {
    // .loop-region covers the mix grip, which lives inside it. The lane
    // nuggets sit in the waveform overlay instead, so they need naming: without
    // this, grabbing one starts a new selection and preventDefault below kills
    // the drag-out before dragstart ever fires.
    if (e.button !== 0 || e.target.closest(".loop-region")) return;
    if (e.target.closest(DRAG_OUT_SELECTOR)) return;
    const t = timeFromClientX(e.clientX);
    if (t === null) return;
    dragging = true;
    activePointerId = e.pointerId;
    moved = false;
    dragStartTime = t;
    // The loop itself starts on the grid; dragStartTime stays where the press
    // was, because a press that does not move seeks there.
    dragAnchor = snapLoopTime(t, e);
    setLoopStart(dragAnchor);
    setLoopEnd(dragAnchor);
    setLoopEnabled(true);
    loopBtn.classList.add("active");
    updateLoopRegionVisual();
    surface.setPointerCapture(e.pointerId);
    e.preventDefault();
  };

  const moveDrag = (e) => {
    if (!dragging || e.pointerId !== activePointerId) return;
    const t = timeFromClientX(e.clientX);
    if (t === null) return;
    if (Math.abs(t - dragStartTime) >= MIN_LOOP_SEC) moved = true;
    const here = snapLoopTime(t, e);
    if (here < dragAnchor) {
      setLoopStart(here);
      setLoopEnd(dragAnchor);
    } else {
      setLoopStart(dragAnchor);
      setLoopEnd(here);
    }
    updateLoopRegionVisual();
  };

  const finishDrag = (e) => {
    if (!dragging || e.pointerId !== activePointerId) return;
    dragging = false;
    activePointerId = null;
    const clicked = !moved || loopEnd - loopStart < MIN_LOOP_SEC;
    if (clicked) {
      setLoopEnabled(false);
      loopBtn.classList.remove("active");
      updateLoopRegionVisual();
      setPlayheadTime(dragStartTime);
    }
  };

  const wavesColumn = document.querySelector(".waves-column");
  const surfaces = [rulerTime, wavesColumn].filter(Boolean);
  for (const surface of surfaces) {
    surface.addEventListener("pointerdown", (e) => {
      if (surface === rulerTime && e.target !== rulerTime) return;
      startDrag(e, surface);
    });
    surface.addEventListener("pointermove", moveDrag);
    surface.addEventListener("pointerup", finishDrag);
    surface.addEventListener("pointercancel", finishDrag);
  }
}

// ─── Zoom ───
//
// Single CSS variable `--zoom` on .wave-canvas drives the visual width
// (canvas = 100% * zoom). Multitrack's pxPerSec is set to match so its
// internal canvases stay the exact same pixel width as the canvas; that
// way the bundle never adds its own internal horizontal scroll, which
// historically broke alignment with our ruler/loop overlay.
//
// All percentage-positioned children (ruler ticks, playhead, grid lines,
// loop region) automatically stretch with the canvas, so the loop drag
// math stays correct without any per-element width logic.

// Keep the header ruler horizontally aligned with the (possibly wider, scrolled)
// waveform body. The ruler lives outside .wave-scroll, so translate it by the
// same scrollLeft; .daw-ruler-area uses overflow-x: clip to hide the spill while
// leaving the vertical playhead line (overflow-y: visible) intact.
export function syncRulerScroll() {
  if (!waveScroll) return;
  const shift = `translateX(${-waveScroll.scrollLeft}px)`;
  if (rulerTime) rulerTime.style.transform = shift;
  // The section ribbon is the same kind of strip and needs the same treatment:
  // it sits outside .wave-scroll, is widened by the same --zoom, and is clipped
  // by its own area. Queried here rather than imported from sections.js, which
  // deliberately depends on nothing but i18n -- adding transport to its imports
  // breaks tests/js/sections.test.mjs at import time, because state.js touches
  // document at module scope and that test installs its stub afterwards.
  const sectionsTrack = document.getElementById("daw-sections-track");
  if (sectionsTrack) sectionsTrack.style.transform = shift;
  // The lyrics lane (lyricsLane.js), the same kind of strip again.
  const lyricsTrack = document.getElementById("daw-lyrics-track");
  if (lyricsTrack) lyricsTrack.style.transform = shift;
  // The Tags bar (timelineTags.js, #1075), the same kind of strip again.
  const tagsTrack = document.getElementById("daw-tags-track");
  if (tagsTrack) tagsTrack.style.transform = shift;
}

export function applyWaveZoom() {
  const lanes = document.getElementById("lanes") || waveCanvas;
  const wavesColumn = document.querySelector(".waves-column");
  if (wavesColumn) {
    lanes?.style.setProperty("--wave-playhead-h", `${wavesColumn.clientHeight}px`);
  }
  if (multitrack && totalDuration > 0 && waveScroll) {
    const baseWidth = waveScroll.clientWidth;
    if (baseWidth > 0) {
      // Two separate reasons the content can be wider than the viewport, and
      // they multiply rather than compete: the user's zoom, and the floor that
      // stops the whole track compressing into a sliver on a narrow window.
      const contentWidth = Math.max(baseWidth * waveZoom, WAVE_MIN_WIDTH);
      const zoom = contentWidth / baseWidth;
      // Widen the container via --zoom FIRST. Then, after the browser has
      // reflowed it, zoom WaveSurfer to fit the container's *actual* width.
      // Measuring post-reflow avoids the resize race where WaveSurfer renders
      // wider than its container and exposes its own (unstyled, light) internal
      // horizontal scrollbar — the only horizontal scroll must come from the
      // outer .wave-scroll, which also keeps the ruler/playhead aligned.
      lanes?.style.setProperty("--zoom", String(zoom));
      requestAnimationFrame(() => {
        if (!multitrack || totalDuration <= 0) return;
        const w = multitrackContainer?.clientWidth || contentWidth;
        try { multitrack.zoom(w / totalDuration); } catch { /* ignore -- pre-canplay */ }
        // Redraw the SVG bars against the width the reflow actually produced.
        // The bars are 1 viewBox unit each, so leaving the old count in place
        // would stretch every bar by the zoom factor: same waveform, fatter
        // strokes. Redrawing keeps them 3px wide and spends the extra width on
        // detail instead, which is the whole point of zooming in.
        overviewRerenderFn?.();
        syncRulerScroll();
      });
    }
  }
}

/**
 * Set the zoom, keeping the time under `anchorClientX` where it is.
 *
 * Without the anchor the view jumps to wherever scrollLeft happened to be, and
 * zooming toward a specific bar becomes a game of chase-the-scrollbar.
 */
export function setWaveZoomLevel(next, anchorClientX = null) {
  const clamped = Math.min(WAVE_ZOOM_MAX, Math.max(WAVE_ZOOM_MIN, next));
  if (Math.abs(clamped - waveZoom) < 1e-4) return false;
  // Which content pixel the anchor is on, before anything moves.
  const rect = waveScroll?.getBoundingClientRect();
  const offsetX = anchorClientX !== null && rect
    ? Math.min(rect.width, Math.max(0, anchorClientX - rect.left))
    : (waveScroll ? waveScroll.clientWidth / 2 : 0);
  const contentX = (waveScroll?.scrollLeft ?? 0) + offsetX;
  // Measured, not derived from the zoom ratio. WAVE_MIN_WIDTH floors the
  // content width, so on a window narrower than 720px a zoom step can widen the
  // content by less than its own factor -- or not at all -- and scaling by the
  // ratio would slide the anchor out from under the pointer.
  const beforeWidth = waveCanvas?.getBoundingClientRect().width || 0;

  setWaveZoom(clamped);
  syncZoomControl();
  applyWaveZoom();
  const afterWidth = waveCanvas?.getBoundingClientRect().width || beforeWidth;
  const growth = beforeWidth > 0 ? afterWidth / beforeWidth : 1;
  // Everything positioned against the timeline is laid out again at the new
  // width: the ruler because its ticks are now the wrong distance apart for the
  // detail on screen, the playhead and the loop region because buildRuler
  // rebuilds the elements they live in.
  rebuildRulerInPlace();

  if (waveScroll) {
    // The same content pixel after the widening, minus where it sits in the
    // viewport, is the scroll offset that leaves it under the pointer.
    const target = contentX * growth - offsetX;
    waveScroll.scrollLeft = Math.max(0, target);
    syncRulerScroll();
  }
  return true;
}

export function resetWaveZoom() {
  return setWaveZoomLevel(WAVE_ZOOM_MIN);
}

function wireZoomButtons() {
  if (waveScroll) {
    let rafId = null;
    const ro = new ResizeObserver(() => {
      if (!multitrack || totalDuration <= 0) return;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        applyWaveZoom();
        // Tick spacing is chosen from the content width, so a resize can leave
        // the ruler at the density the old width called for. Rebuild only when
        // what it would draw has actually changed: buildRuler writes inside
        // the observed element, so rebuilding every time would feed the
        // observer its own output.
        const next = rulerState(totalDuration, rulerTime?.getBoundingClientRect().width || 0);
        if (next.signature !== _rulerSig) rebuildRulerInPlace();
      });
    });
    ro.observe(waveScroll);
  }
  if (waveScroll) {
    // Which gesture asks for what is decided in wheelIntent.js (#1164): a swipe
    // scrolls natively, a vertical wheel scrolls the lanes down when they
    // overflow and pans when they fit, and only a pinch or Ctrl/Cmd zooms.
    // This only applies it.
    waveScroll.addEventListener("wheel", (e) => {
      // During a WebKit pinch the gesture events below do the zooming. WebKit
      // may send ctrl-wheel for the same pinch as well (not verified on a real
      // Mac), and taking both would zoom twice as far. Timed rather than
      // trusted to gestureend, which a pinch interrupted by a window switch
      // may never send.
      if ((e.ctrlKey || e.metaKey) && performance.now() - _pinchAt < PINCH_WHEEL_QUIET_MS) {
        e.preventDefault();
        return;
      }
      // The lanes overflow when they are taller than the box the lane layout
      // sized them for (player.js _applyLaneHeight, the whole panel). Zooming
      // adds a horizontal scrollbar that takes a strip off clientHeight, and
      // against clientHeight that strip alone would read as overflow and turn
      // the vertical wheel from a pan into a few pixels of vertical scroll.
      const laneBoxH = waveScroll.offsetHeight - 2 * waveScroll.clientTop;
      const intent = wheelIntent(e, {
        canScrollX: waveScroll.scrollWidth > waveScroll.clientWidth,
        canScrollY: waveScroll.scrollHeight > laneBoxH,
        pageHeight: window.innerHeight,
      });
      if (intent.kind === "native") return;
      // A zoom gesture is always taken, even at either end of the range or
      // before a track is open: left alone, Ctrl + wheel zooms the whole page.
      e.preventDefault();
      if (intent.kind === "scroll") {
        // The lanes' box clips vertically, so the browser would not move it:
        // move it here, and the mixer column follows (wireLaneScrollSync).
        waveScroll.scrollTop += intent.dy;
        return;
      }
      if (totalDuration <= 0) return;
      if (intent.kind === "pan") {
        waveScroll.scrollLeft += intent.dx;
        // Now, not on the scroll event a frame later, so the ruler and the
        // lanes never show a frame apart.
        syncRulerScroll();
        return;
      }
      queueZoom(intent.factor, intent.clientX);
    }, { passive: false });
    // Safari and the macOS app's WKWebView report a trackpad pinch as their own
    // gesture events, with a scale that is cumulative from gesturestart.
    // Cancelling them is also what stops the page itself zooming there.
    waveScroll.addEventListener("gesturestart", (e) => {
      e.preventDefault();
      _pinchScale = 1;
      _pinchAt = performance.now();
    });
    waveScroll.addEventListener("gesturechange", (e) => {
      e.preventDefault();
      _pinchAt = performance.now();
      if (_pinchScale === null || totalDuration <= 0) return;
      const factor = gestureFactor(_pinchScale, e.scale);
      if (e.scale > 0) _pinchScale = e.scale;
      queueZoom(factor, typeof e.clientX === "number" ? e.clientX : null);
    });
    waveScroll.addEventListener("gestureend", (e) => {
      e.preventDefault();
      _pinchScale = null;
    });
    waveScroll.addEventListener("scroll", syncRulerScroll, { passive: true });
  }
  wireZoomControl();
  applyWaveZoom();
}

// A WebKit pinch in progress: the last GestureEvent.scale seen, or null.
let _pinchScale = null;
// When the last gesture event arrived. Ctrl-wheel this soon after one belongs
// to the same pinch and is not zoomed a second time. 150 ms is about nine
// frames at 60 Hz; how far apart WebKit spaces the two is not measured.
let _pinchAt = -Infinity;
const PINCH_WHEEL_QUIET_MS = 150;
// Zoom asked for since the last frame. A trackpad sends more wheel events than
// the screen draws frames, and each setWaveZoomLevel lays out the lanes and
// rebuilds the ruler, so the steps are multiplied together and applied once a
// frame, around the most recent pointer position.
let _zoomPending = 1;
let _zoomAnchorX = null;
let _zoomRaf = 0;

function queueZoom(factor, anchorClientX) {
  if (!(factor > 0) || factor === 1) return;
  _zoomPending *= factor;
  _zoomAnchorX = anchorClientX;
  if (_zoomRaf) return;
  _zoomRaf = requestAnimationFrame(() => {
    _zoomRaf = 0;
    const f = _zoomPending;
    const x = _zoomAnchorX;
    _zoomPending = 1;
    _zoomAnchorX = null;
    setWaveZoomLevel(waveZoom * f, x);
  });
}

// The zoom control beside the ruler: minus, plus and Fit, for anyone who does
// not know the gesture or has no trackpad. A button step is two wheel notches,
// so 1x to 10x is seven presses.
const WAVE_ZOOM_BUTTON_STEP = WAVE_ZOOM_STEP ** 2;

function wireZoomControl() {
  // Centred on the visible part of the lanes (no anchor), since a button press
  // has no pointer over the lanes to keep still.
  document.getElementById("waveZoomOut")?.addEventListener("click", () => {
    if (totalDuration > 0) setWaveZoomLevel(waveZoom / WAVE_ZOOM_BUTTON_STEP);
  });
  document.getElementById("waveZoomIn")?.addEventListener("click", () => {
    if (totalDuration > 0) setWaveZoomLevel(waveZoom * WAVE_ZOOM_BUTTON_STEP);
  });
  document.getElementById("waveZoomFit")?.addEventListener("click", () => {
    if (totalDuration > 0) resetWaveZoom();
  });
  syncZoomControl();
}

/** Grey out the buttons that would do nothing at the current zoom. */
function syncZoomControl() {
  const atMin = waveZoom <= WAVE_ZOOM_MIN + 1e-4;
  const atMax = waveZoom >= WAVE_ZOOM_MAX - 1e-4;
  const out = document.getElementById("waveZoomOut");
  const inn = document.getElementById("waveZoomIn");
  const fit = document.getElementById("waveZoomFit");
  if (out) out.disabled = atMin;
  if (inn) inn.disabled = atMax;
  if (fit) fit.disabled = atMin;
}

// Keep the mixer column and the waveform area scrolled in lockstep so stem
// controls stay aligned with their lanes when the stack overflows (#159).
function wireLaneScrollSync() {
  const mixer = document.getElementById("mixer");
  if (!mixer || !waveScroll) return;
  // Mirror scrollTop between the two panes by assigning only when the values
  // differ. The echo stops on its own (once equal, the partner's handler is a
  // no-op), so no reentrancy guard / rAF is needed — that frame-delayed guard
  // was what made inertial scrolling stutter (#163).
  const link = (src, dst) =>
    src.addEventListener("scroll", () => {
      if (dst.scrollTop !== src.scrollTop) dst.scrollTop = src.scrollTop;
    }, { passive: true });
  link(mixer, waveScroll);
  link(waveScroll, mixer);
}

// ─── Wire transport buttons ───

export function wireTransportButtons() {
  // Inert until a track with a beat grid arrives. The markup ships the panel
  // greyed so there is no flash of live-looking controls before this runs, but
  // greyed is only a look: this is what actually makes them unusable, and what
  // a screen reader is told.
  setMetroOptionsAvailable(false);
  playBtn.addEventListener("click", togglePlayPause);
  stopBtn.addEventListener("click", stopTransport);
  loopBtn.addEventListener("click", toggleLoop);
  wireLoopSnap();
  wireRulerUnit();
  initSongStart();
  wireLoopDrag();
  wireLoopRegionAdjust();
  wireLoopInputs();
  wireZoomButtons();
  wireLaneScrollSync();
  wireSpeedControl();
  wireMetronomeControl();
  wirePitchControl();
  initRecordUi();
}

// A stepped fader and a box to type into -- practice speeds for slowing a
// part down, not a general-purpose tempo control (#269 follow-up).
//
// Both go to the hundredth: some fills want 0.75x, some only a nudge to 0.93x
// (#701). The fader runs from SPEED_MIN to FADER_MAX and is notched every
// SPEED_NOTCH; scrolling over it jumps notch to notch, and dragging it or its
// arrow keys move a hundredth. The box takes the whole SPEED_MIN..SPEED_MAX
// range Karaoke Mode's presets reach, so it always reads the speed that is
// playing; above 1x the fader sits pinned at its end (speedParse.js).
//
// This was three buttons (0.5x, a slow speed, 1x). The limit came from WSOLA,
// whose artefacts made slow speeds hard to follow (#433), and from a scheduler
// stutter on every change of rate (#722, fixed). The stretch is Signalsmith
// Stretch now (#729), which holds up down to 0.5x, so any hundredth is
// playable. There is one value and it is not kept between sessions: a track
// opens at 1x, and the open mode's record of the song brings its own speed
// back (restoreGlobals).
export { SPEED_MIN, SPEED_MAX };
// A drag or a turn of the wheel fires many events; the rate itself is applied
// once they stop, since every change of rate flushes the tempo stage.
const SPEED_APPLY_DELAY_MS = 150;

// The speed the control shows. It runs ahead of playbackSpeed (the one
// playing) only while a deferred change waits for SPEED_APPLY_DELAY_MS.
let _speed = 1;
let _speedApplyTimer = 0;

/** Show `_speed` on the fader and in the box. Leaves the box alone while it is being typed in. */
function paintSpeed() {
  const label = `${_speed.toFixed(2)}x`;
  if (speedSlider) {
    const onFader = Math.min(FADER_MAX, _speed);
    speedSlider.value = String(onFader);
    speedSlider.style.setProperty("--speed-frac", String((onFader - SPEED_MIN) / (FADER_MAX - SPEED_MIN)));
    // The speed that is playing, even when the fader is pinned at 1x.
    speedSlider.setAttribute("aria-valuetext", label);
  }
  if (speedInput) {
    if (document.activeElement !== speedInput) speedInput.value = _speed.toFixed(2);
    // Lit when not at 1x, so "this is not the song's own speed" reads at a glance.
    speedInput.closest(".speed-value")?.classList.toggle("active", _speed !== 1);
  }
}

/**
 * Play at `rate`. `record` keeps it in the open mode's saved record of the
 * song; not when the speed is only being put back (a song loads, a mode is
 * restored). A rate already playing is not applied again, since applying
 * restarts the sources, unless `force` says the engine may be a new one.
 */
function applyRate(rate, { record = true, force = false } = {}) {
  clearTimeout(_speedApplyTimer);
  if (record) setMixGlobals({ speed: rate });
  if (!force && rate === playbackSpeed) return;
  setPlaybackSpeed(rate);
  audioEngine?.setPlaybackRate?.(rate);
  if (multitrack) {
    for (const a of (multitrack.audios ?? [])) {
      try { a.playbackRate = rate; } catch { /* noop */ }
    }
  }
}

/**
 * Show `rate`, held to SPEED_MIN..`max` in hundredths, and play at it.
 * `defer` shows it at once but applies it only once the changes stop coming.
 * Returns the speed now shown; a rate that is not a number changes nothing.
 */
function changeSpeed(rate, { defer = false, record = true, force = false, max = SPEED_MAX } = {}) {
  const r = clampSpeed(rate, SPEED_MIN, max);
  if (!Number.isFinite(r)) return _speed;
  _speed = r;
  paintSpeed();
  clearTimeout(_speedApplyTimer);
  if (defer) _speedApplyTimer = setTimeout(() => applyRate(_speed, { record }), SPEED_APPLY_DELAY_MS);
  else applyRate(r, { record, force });
  return r;
}

/**
 * Play at exactly `rate` (clamped to SPEED_MIN..SPEED_MAX, in hundredths), from
 * outside the footer: Karaoke Mode's presets and steps. The fader and the box
 * show it, the box with its real value even above 1x. Recorded in the open
 * mode's record, like a speed set in the footer.
 */
export function setSpeed(rate) {
  return changeSpeed(Number(rate) || 1);
}

/** The speed the controls show: the one playing, or the one about to be
 * applied while a deferred change waits. Performance Mode paints from it. */
export function getSpeed() {
  return _speed;
}

/**
 * One notch (SPEED_NOTCH) faster (`dir` > 0) or slower, landing on a notch
 * from a speed between them (0.83x goes to 0.85x or 0.80x), held to
 * SPEED_MIN..SPEED_MAX: Performance Mode's step buttons. Applied once the
 * clicks stop coming, like the wheel. Returns the speed now shown.
 */
export function stepSpeed(dir) {
  return changeSpeed(nextNotch(_speed, dir), { defer: true });
}


// ── Transpose (#245) ────────────────────────────────────────────────────────
//
// Semitones, not a continuous dial: this is for moving a backing track into a
// singer's range, and every useful destination is a whole semitone away.
//
// Capped at a fifth rather than an octave. The worklet stretches then resamples,
// and past roughly five semitones that starts to be audible on sustained
// material. A control whose extremes sound broken is worse than a narrower one
// that always sounds right.
const PITCH_MIN = -6;
const PITCH_MAX = 6;

let _pitchSemitones = 0;
let _pitchAvailable = false;

/** Redraw the global key readout and its buttons. Touches no lane. */
function renderPitch() {
  if (pitchValueEl) {
    // Signed, so "+2" and "-2" are distinguishable at a glance; bare "0" for
    // the default rather than a redundant "+0".
    pitchValueEl.textContent = _pitchSemitones > 0 ? `+${_pitchSemitones}` : String(_pitchSemitones);
    pitchValueEl.classList.toggle("active", _pitchSemitones !== 0);
  }
  // A stepper that silently stops responding reads as broken, so say which end
  // has been reached rather than only going inert.
  if (pitchDownBtn) pitchDownBtn.disabled = !_pitchAvailable || _pitchSemitones <= PITCH_MIN;
  if (pitchUpBtn) pitchUpBtn.disabled = !_pitchAvailable || _pitchSemitones >= PITCH_MAX;
  if (pitchResetBtn) pitchResetBtn.disabled = !_pitchAvailable;

  // Three dead buttons still wearing "Transpose up a semitone" explain nothing.
  // The reason lives on the group, because a disabled button does not reliably
  // fire the pointer events a tooltip needs.
  if (pitchWrap) {
    if (_pitchAvailable) pitchWrap.removeAttribute("title");
    else pitchWrap.title = t(pitchBlockedKey());
  }
  // Without the pitch stage the sources resample instead, so speed drags the
  // key with it. That is the one degradation here that is otherwise silent:
  // the control still works, it just quietly does something else (#552).
  if (speedWrap) {
    if (_pitchAvailable) speedWrap.removeAttribute("title");
    else speedWrap.title = t("speed.pitchFollows");
  }
}

/**
 * Move the global key, and every lane with it.
 *
 * The lanes carry absolute keys, so this applies the *change* rather than the
 * new value: a lane deliberately put a third above the rest stays a third above
 * the rest when the whole track moves. Overriding instead would flatten every
 * per-lane decision the moment the global control was touched.
 */
function applyPitch(semitones) {
  const clamped = Math.max(PITCH_MIN, Math.min(PITCH_MAX, Math.round(semitones)));
  const delta = clamped - _pitchSemitones;
  _pitchSemitones = clamped;
  // Remembered with the mix; the lane writes below save it.
  setMixGlobals({ pitch: clamped }, { save: false });
  renderPitch();
  if (delta !== 0) nudgeAllLanePitches(delta);
}

/** Move the global key to `semitones` (clamped like the buttons): Karaoke
 * Mode's Key panel, through the same path as the transport's buttons. */
export function setGlobalPitch(semitones) {
  if (!_pitchAvailable) return;
  applyPitch(semitones);
}

/** The global key as the transport shows it. */
export function getGlobalPitch() {
  return { semitones: _pitchSemitones, available: _pitchAvailable, min: PITCH_MIN, max: PITCH_MAX };
}

/**
 * Clear the readout when a track is torn down or swapped.
 *
 * Deliberately does not touch the lanes: their keys are saved per track and are
 * about to be reloaded from the store for whatever is being opened.
 */
export function resetPitch() {
  _pitchSemitones = 0;
  renderPitch();
}

/** The user's reset: the global key and every lane, back to the original. */
export function resetAllKeys() {
  _pitchSemitones = 0;
  setMixGlobals({ pitch: 0 }, { save: false });
  resetAllLanePitches();
  renderPitch();
}

/**
 * Put the speed and the global key back to what the open mode's record of the
 * song holds: when a song's mix and engine are up, and when another mode's
 * record replaces the open one. The lanes' own keys came with the record, so
 * the key is only the counter here (nothing is nudged), and the speed is
 * applied only when it differs from the one playing, so a mode switch does not
 * restart the sources for nothing.
 */
export function restoreGlobals() {
  _pitchSemitones = mixGlobals.pitch;
  renderPitch();
  // Not recorded; and not applied when it is already playing (applyRate).
  changeSpeed(mixGlobals.speed, { record: false });
}

export function updatePitchAvailability(available) {
  _pitchAvailable = available === true;
  if (!_pitchAvailable && _pitchSemitones !== 0) _pitchSemitones = 0;
  renderPitch();
}

function wirePitchControl() {
  pitchDownBtn?.addEventListener("click", () => applyPitch(_pitchSemitones - 1));
  pitchUpBtn?.addEventListener("click", () => applyPitch(_pitchSemitones + 1));
  pitchResetBtn?.addEventListener("click", () => resetAllKeys());
}

/** A song is being torn down or opened: back to 1x, and not remembered (the
 * song's own saved speed comes back with its mix: restoreGlobals). Applied
 * even if 1x is already playing, since the engine may be a new one. */
export function resetSpeed() {
  changeSpeed(1, { record: false, force: true });
}

function wireSpeedControl() {
  paintSpeed();
  if (speedSlider) {
    // The fader only reaches FADER_MAX; a faster speed set elsewhere stays
    // until the fader is moved.
    speedSlider.addEventListener("input", () => changeSpeed(parseFloat(speedSlider.value), { defer: true, max: FADER_MAX }));
    speedSlider.addEventListener("change", () => changeSpeed(parseFloat(speedSlider.value), { max: FADER_MAX }));
    speedSlider.addEventListener("dblclick", () => changeSpeed(1));
    speedSlider.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (!e.deltaY) return;
      const dir = e.deltaY < 0 ? 1 : -1;
      // Pinned at its end above 1x: up has nowhere to go on the fader, and
      // down comes back onto its notches.
      if (dir > 0 && _speed >= FADER_MAX) return;
      changeSpeed(nextNotch(_speed, dir), { defer: true, max: FADER_MAX });
    }, { passive: false });
  }
  if (speedInput) wireSpeedBox(speedInput);
}

/**
 * Make `input` a box for the one speed: typing a speed and Enter (or leaving
 * the box) plays at it, Escape puts the shown speed back, the arrow keys and
 * the wheel move a hundredth (Shift and an arrow, a notch). The footer's box
 * and Performance Mode's both go through here, so they read and set the same
 * value the same way. The box is repainted by its owner (paintSpeed for the
 * footer's), except where an edit here has just moved the speed.
 */
export function wireSpeedBox(input) {
  const commit = () => {
    const rate = clampSpeed(parseSpeed(input.value));
    // Nonsense is ignored, and the box goes back to the speed shown.
    if (Number.isFinite(rate) && rate !== _speed) changeSpeed(rate);
    input.value = _speed.toFixed(2);
  };
  input.addEventListener("focus", () => input.select());
  input.addEventListener("change", commit);
  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); input.blur(); return; }
    if (e.key === "Escape") { e.preventDefault(); input.value = _speed.toFixed(2); input.blur(); return; }
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const typed = clampSpeed(parseSpeed(input.value));
    const step = (e.shiftKey ? SPEED_NOTCH : 0.01) * (e.key === "ArrowUp" ? 1 : -1);
    changeSpeed((Number.isFinite(typed) ? typed : _speed) + step, { defer: true });
    input.value = _speed.toFixed(2);
  });
  input.addEventListener("wheel", (e) => {
    e.preventDefault();
    // A disabled box (Performance's, during a take) changes nothing.
    if (!e.deltaY || input.disabled) return;
    changeSpeed(_speed + (e.deltaY < 0 ? 0.01 : -0.01), { defer: true });
    input.value = _speed.toFixed(2);
  }, { passive: false });
}

// ─── Click track ────────────────────────────────────────────

const _METRO_PREFS_KEY = "stemdeck:metronome";

function _saveMetroPrefs() {
  storeSet(_METRO_PREFS_KEY, {
    enabled: metronomeEnabled,
    volume: metronomeVolume,
    beatsPerBar: metronomeBeatsPerBar,
    grouping: metronomeGrouping,
    countInBars: metronomeCountInBars,
    sound: metronomeSound,
  }).catch((e) => console.warn("[transport] failed to save metronome prefs:", e));
}

// The sound selector's options are the presets in clickSounds.js, in its
// order, so a preset added there needs no markup here. data-i18n carries each
// name through a language switch like the static options beside it.
function _renderMetroSound() {
  if (!metroSoundEl) return;
  const ids = CLICK_SOUNDS.presets.map((p) => p.id);
  if ([...metroSoundEl.options].map((o) => o.value).join() !== ids.join()) {
    metroSoundEl.replaceChildren(...CLICK_SOUNDS.presets.map((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.dataset.i18n = p.label;
      opt.textContent = t(p.label);
      return opt;
    }));
  }
  metroSoundEl.value = metronomeSound;
}

/**
 * Push the current accent choice into the metronome.
 *
 * "Auto" defers to the bar marks the detector found, which is the only mode
 * that can be right on a track whose meter changes -- a fixed count from the
 * top of the track cannot. The explicit choices override it, and exist because
 * detection can be wrong and because some players want no accent at all.
 */
export function applyMetronomeAccent() {
  if (!metronome) return;
  // Grouping is only applied to an explicit meter; under bar marks each bar is
  // grouped by its own length instead (#595), which is why the position lookup
  // goes across whether or not the user has set a grouping.
  metronome.setGrouping?.(metronomeGrouping);
  if (metronomeBeatsPerBar < 0 && metronomeHasBars) {
    metronome.setDownbeatFn?.(isDownbeatIndex);
    metronome.setBarPositionFn?.(barPositionIndex);
  } else {
    metronome.setDownbeatFn?.(null);
    metronome.setBarPositionFn?.(null);
    metronome.setBeatsPerBar?.(Math.max(0, metronomeBeatsPerBar));
  }
}

function _renderMetroVolume() {
  const pct = `${Math.round(metronomeVolume * 100)}%`;
  if (metroVolEl) metroVolEl.value = String(metronomeVolume);
  // Readout sits with the fader, and on the button that opens it. A click
  // level you can only learn by moving the fader is one you cannot match
  // between sessions, and the button is the part that is always on screen.
  if (metroVolLabel) metroVolLabel.textContent = pct;
  // No data-i18n-title on the button: this title carries the live level, and
  // the generic translation pass would flatten it back to a static string on a
  // language switch. Re-derived from the same listener pattern main.js uses
  // for the export label.
  if (metroVolBtn) metroVolBtn.title = t("click.volumeTitle", { pct });
}

// Show the meter in the select when it is one of the presets, otherwise select
// "Custom..." and reveal the number input holding the actual value. Keeping the
// two in sync in one place means a value restored from prefs, a preset pick and
// a typed number all land the same way.
function _renderMetroBar() {
  if (!metroBarEl) return;
  const n = metronomeBeatsPerBar;
  const preset = [...metroBarEl.options].some((o) => o.value === String(n));
  if (preset) {
    metroBarEl.value = String(n);
    metroBarCustomEl?.classList.add("hidden");
  } else {
    metroBarEl.value = "custom";
    if (metroBarCustomEl) {
      metroBarCustomEl.value = String(n);
      metroBarCustomEl.classList.remove("hidden");
    }
  }
  _renderMetroGrouping(); // refits, covering the custom box shown/hidden above
}
// Clamp a typed meter into the range the backend already validates
// (beats_per_bar is ge=1, le=32 in app/api/jobs.py) and apply it. Anything
// unparseable falls back to 4 rather than to Auto: the user explicitly asked
// for a custom meter, so dropping them back to detection would be surprising.
function _applyCustomBeatsPerBar() {
  if (!metroBarCustomEl) return;
  const raw = parseInt(metroBarCustomEl.value, 10);
  const n = Number.isFinite(raw) ? Math.max(1, Math.min(32, raw)) : 4;
  metroBarCustomEl.value = String(n);
  setMetronomeBeatsPerBar(n);
  setMetronomeGrouping(null);
  _renderMetroGrouping();
  applyMetronomeAccent();
  _renderMetroNote(_lastGrid);
  _saveMetroPrefs();
}

// The grouping box is only meaningful for an explicit meter that actually has a
// choice to make: Auto groups each detected bar by its own length, Off has no
// bars, and 2, 3 and 4 have one sensible reading. Shows the grouping in force,
// so a user can see that 7 is being played 3+2+2 before deciding to change it.
function _renderMetroGrouping() {
  if (!metroGroupEl) return;
  const n = metronomeBeatsPerBar;
  if (!(n >= 5)) {
    metroGroupEl.classList.add("hidden");
    // Showing or hiding it changes how wide the row wants to be by ~80px
    // and the ResizeObserver cannot see it: the strip's own box is flex-sized
    // and its height does not move, since everything on the row is one line of
    // 34px controls. Without this, picking a 7/8 meter puts the strip back into
    // the silent sideways scroll of #586.
    refitFooter();
    return;
  }
  metroGroupEl.classList.remove("hidden");
  metroGroupEl.value = normaliseGrouping(metronomeGrouping, n).join("+");
  metroGroupEl.placeholder = defaultGrouping(n).join("+");
  refitFooter(); // see the matching call on the hidden path above
}

// Parse "3+2+2" (or "3 2 2", or "3,2,2") into a grouping for the current meter.
// A grouping that does not sum to the bar length is rejected rather than
// repaired -- a half-understood one would accent beats the user never asked
// for -- and the box snaps back to what is actually being played.
let _groupWarnTimer = null;

function _applyGrouping() {
  if (!metroGroupEl) return;
  const n = metronomeBeatsPerBar;
  const parts = metroGroupEl.value
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((x) => parseInt(x, 10));
  const sum = parts.reduce((a, b) => a + b, 0);
  const ok = parts.length > 0 && sum === n;
  setMetronomeGrouping(ok ? parts : null);
  _renderMetroGrouping();
  applyMetronomeAccent();
  _renderMetroNote(_lastGrid);
  _saveMetroPrefs();
  // Snapping back to the default without saying why reads as the box being
  // broken rather than as the input being refused. An empty box is a
  // deliberate "use the default", so only a non-empty one that does not fit
  // is worth complaining about.
  if (!ok && parts.length) {
    metroGroupEl.classList.add("invalid");
    if (metroNoteEl) {
      metroNoteEl.textContent = t("click.groupMustSum", { beats: n });
      metroNoteEl.className = "metro-note warn";
    }
    clearTimeout(_groupWarnTimer);
    _groupWarnTimer = setTimeout(() => {
      metroGroupEl.classList.remove("invalid");
      _renderMetroNote(_lastGrid);
    }, 2600);
  }
}

// Count-in is a length select rather than the press-to-arm toggle it used to
// be (#587): once "how many bars" is a question, on/off is just the zero case,
// and a separate toggle beside a length would be two widgets for one setting.
// "Armed" therefore reads as a non-zero value, and the tint lives on the
// wrapper because a styled <select> cannot carry it.
function _renderCountIn() {
  if (!metroCountInEl) return;
  metroCountInEl.value = String(metronomeCountInBars);
  // The wrap carries the "on" tint the toggle button used to, so the panel
  // still shows at a glance that a count-in is armed. Armed whether or not the
  // running click is on: the count-in plays on its own (see _armCountIn).
  metroCountInEl.parentElement?.classList.toggle("active", metronomeCountInBars > 0);
}

// Things that have to follow the click on and off but live in modules this
// one cannot import without a cycle: the beat grid editor imports from here.
const _metronomeListeners = new Set();

/** Calls `fn(on)` whenever the click track is switched on or off. */
export function onMetronomeToggle(fn) {
  _metronomeListeners.add(fn);
  return () => _metronomeListeners.delete(fn);
}

export function toggleMetronome(force) {
  if (!metroBtn || metroBtn.disabled) return;
  const on = force === undefined ? !metronomeEnabled : !!force;
  setMetronomeEnabled(on);
  metroBtn.classList.toggle("active", on);
  metroBtn.setAttribute("aria-pressed", on ? "true" : "false");
  metronome?.setEnabled(on);
  _saveMetroPrefs();
  // The grid editor follows the click; see beatgridUi. The count-in does not,
  // because it plays with the click off as well as on.
  for (const fn of _metronomeListeners) {
    try {
      fn(on);
    } catch (e) {
      console.warn("[metronome] toggle listener failed:", e);
    }
  }
}

/**
 * Reflect the current track's beat grid in the UI. `grid` is the parsed
 * beats.json, or null when the job has none (pre-existing jobs) or the
 * streaming path is active.
 * @param {object|null} grid
 * @param {string} reason  Shown to the user when there is no grid.
 */
let _lastGrid = null;

function _renderMetroMultiplier() {
  const mult = metronome?.getMultiplier?.() ?? 1;
  for (const [btn, v] of [[metroHalfBtn, 0.5], [metroOneBtn, 1], [metroDoubleBtn, 2]]) {
    if (!btn) continue;
    const on = mult === v;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-checked", on ? "true" : "false");
  }
}

function _renderMetroNote(grid) {
  if (!metroNoteEl) return;
  if (!grid) { metroNoteEl.textContent = ""; metroNoteEl.className = "metro-note"; return; }

  // Report the tempo actually being clicked, which is the detected tempo times
  // whatever level the user picked -- not the raw detected value.
  const eff = metronome?.getEffectiveBpm?.();
  const bpm = Number.isFinite(eff) ? eff : Number(grid.bpm);
  const conf = Number(grid.confidence);

  // Each branch is one complete, translated sentence (not clauses joined at
  // runtime) so word order can differ freely per language -- see i18n.js's
  // metro.note.* keys. Deliberately worded as "on a drum hit", not
  // "confidence the tempo is right": a half-time grid scores ~100% here and
  // is still musically wrong, so the note must not imply the metrical level
  // was verified -- that is what the halve/double control is for.
  let text = "";
  if (Number.isFinite(bpm) && Number.isFinite(conf)) {
    const bpmStr = bpm.toFixed(1);
    const nBars = Array.isArray(grid.bars) ? grid.bars.length : 0;
    if (metronomeBeatsPerBar < 0 && nBars === 1) {
      text = t("metro.note.detectedSingleBar", { bpm: bpmStr, conf, beats: grid.bars[0].beats_per_bar });
    } else if (metronomeBeatsPerBar < 0 && nBars > 1) {
      text = t("metro.note.detectedMultiBar", { bpm: bpmStr, conf, count: nBars });
    } else if (metronomeBeatsPerBar > 0) {
      // A grouped bar accents more than the 1, so "accenting every N beats"
      // would describe a click that is not being played (#595). Say the
      // grouping and name the beats it stresses, which is also the only place
      // the panel explains what "3+2" in the grouping box means.
      const g = normaliseGrouping(metronomeGrouping, metronomeBeatsPerBar);
      if (g.length > 1) {
        const stressed = [];
        let at = 1;
        for (const n of g) { stressed.push(at); at += n; }
        text = t("metro.note.grouped", {
          bpm: bpmStr,
          conf,
          accent: metronomeBeatsPerBar,
          groups: g.join("+"),
          stress: t("metro.note.stress", { beats: stressed.join(", ") }),
        });
      } else {
        text = t("metro.note.full", { bpm: bpmStr, conf, accent: metronomeBeatsPerBar });
      }
    } else {
      text = t("metro.note.noAccent", { bpm: bpmStr, conf });
    }
  } else if (Number.isFinite(bpm)) {
    text = t("metro.note.fallback", { bpm: bpm.toFixed(1) });
  }
  metroNoteEl.textContent = text;
  metroNoteEl.title = text; // clipped to one line; the full text is a hover away
  metroNoteEl.className = Number.isFinite(conf) && conf < 60 ? "metro-note warn" : "metro-note";
}

/**
 * Show the click-track options whether or not there is a grid to act on.
 *
 * They used to be hidden outright when a track had no beat grid, and with no
 * track at all, so the footer lost Count-in, the bar selector, Grid and the
 * rate buttons and then got them back. Half the strip appearing and vanishing
 * reads as a fault rather than as a state, and it is the one thing in that row
 * that does not behave like the rest: the metronome button beside them, and
 * every unavailable lane in the mixer, grey out rather than leave.
 *
 * So the panel stays and its controls go inert, which is also what the
 * disabled attribute already tells a screen reader.
 *
 * Except Grid. A song with no grid is where the editor makes one (#1095), so
 * whether Grid works is the editor's own question (setBeatGridAvailable in
 * beatgridUi.js), not whether there is a grid to click to.
 */
function setMetroOptionsAvailable(available) {
  if (!metroPanel) return;
  // "hidden" is the collapse levels' own word for this panel, and it shipped in
  // the markup as the starting state. Availability no longer uses it, so clear
  // it once and let footerFit be the only thing that sets it.
  metroPanel.classList.remove("hidden");
  metroPanel.classList.toggle("unavailable", !available);
  for (const el of metroPanel.querySelectorAll("button, select, input")) {
    if (el === metroEditBtn) continue;
    el.disabled = !available;
  }
}

export function updateMetronomeAvailability(grid, reason = "") {
  if (!metroBtn) return;
  _lastGrid = grid || null;
  renderLoopSnapButton();
  const available = !!(grid && Array.isArray(grid.beats) && grid.beats.length);
  metroBtn.disabled = !available;
  metroBtn.title = available ? t("click.toggleTitle") : (reason || t("click.unavailableAria"));

  if (!available) {
    // Keep the stored preference so the click returns on the next track that
    // does have a grid; only the live toggle goes off.
    metroBtn.classList.remove("active");
    metroBtn.setAttribute("aria-pressed", "false");
    setMetroOptionsAvailable(false);
    if (metroNoteEl) { metroNoteEl.textContent = reason || ""; metroNoteEl.className = "metro-note"; }
    // Still re-fits: the options keep their width now rather than leaving, so
    // the row is wider in this state than it used to be and may need to
    // collapse a level it did not before.
    refitFooter();
    return;
  }

  metroBtn.classList.toggle("active", metronomeEnabled);
  metroBtn.setAttribute("aria-pressed", metronomeEnabled ? "true" : "false");
  setMetroOptionsAvailable(true);
  refitFooter(); // see the matching call on the unavailable path above
  setMetronomeHasBars(Array.isArray(grid.bars) && grid.bars.length > 0);
  const autoOpt = metroBarEl?.querySelector('option[value="-1"]');
  if (autoOpt) {
    autoOpt.disabled = !metronomeHasBars;
    autoOpt.textContent = metronomeHasBars ? t("click.auto") : t("click.autoNone");
  }
  _renderMetroBar();
  _renderMetroMultiplier();
  _renderMetroNote(grid);
}

// ── Footer popovers ──────────────────────────────────────────────────────
//
// Two of them, side by side in the click-track cluster: the options panel,
// which only exists once footerFit decides the options do not fit inline, and
// the volume fader, which is there at every width.
//
// Both are position:fixed. .footer-clusters scrolls sideways and clips
// vertically (overflow-y: hidden), so an absolutely positioned panel would be
// clipped by the strip it belongs to. Fixed escapes that, at the price of
// placing them from the trigger's rect by hand.

/**
 * Put `panel` directly above `btn`.
 *
 * Upward because these triggers sit in the footer, so there is nothing below
 * them to open into, and measured while the panel is shown: a display:none
 * panel has no height to subtract.
 */
function _placeAbove(btn, panel) {
  const r = btn.getBoundingClientRect();
  const left = Math.max(8, Math.min(Math.round(r.left), window.innerWidth - panel.offsetWidth - 8));
  panel.style.left = `${left}px`;
  panel.style.top = `${Math.max(8, Math.round(r.top - panel.offsetHeight - 8))}px`;
}

/**
 * Wire one trigger/panel pair.
 *
 * `shownClass` is what the panel's own CSS keys off: the options panel is shut
 * by default and opts in with .open, the volume panel ships .hidden and opts
 * out of it. `onOpen` runs before this one is shown, which is how the two take
 * turns.
 */
function _wirePopover(btn, panel, { shownClass = "open", onOpen } = {}) {
  const isOpen = () => btn.getAttribute("aria-expanded") === "true";
  const place = () => _placeAbove(btn, panel);

  const close = () => {
    if (!isOpen()) return;
    if (shownClass === "hidden") panel.classList.add("hidden");
    else panel.classList.remove(shownClass);
    btn.setAttribute("aria-expanded", "false");
  };

  const open = () => {
    onOpen?.();
    if (shownClass === "hidden") panel.classList.remove("hidden");
    else panel.classList.add(shownClass);
    btn.setAttribute("aria-expanded", "true");
    place();
  };

  btn.addEventListener("click", (e) => {
    // Stops the document handler below from treating the press that opened a
    // panel as the click away that shuts it -- and, for a trigger sitting
    // inside another panel, stops that outer one closing underneath it.
    e.stopPropagation();
    if (isOpen()) close();
    else open();
  });

  // A click inside is a click on a control, not a click away from it.
  panel.addEventListener("click", (e) => e.stopPropagation());

  document.addEventListener("click", close);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      close();
      btn.focus();
    }
  });

  // Anything that moves the trigger moves the panel with it, and a refit that
  // puts the options back inline leaves nothing for its panel to hang off.
  window.addEventListener("resize", close);
  window.addEventListener("footerfit", close);

  return { close, place, isOpen };
}

function wireFooterPopovers() {
  // Each trigger stops the click that opened it from reaching the document,
  // which is what keeps that press from being read as the click away that
  // shuts the panel -- but it also means neither panel would ever see the
  // other open. They sit side by side in the same cluster, so only one of them
  // should be over the footer at a time.
  const other = {};

  if (metroVolBtn && metroVolPanel) {
    // The fader is a drag, not a click: a pointerdown that leaves the panel
    // still ends on the document, and without this the panel would shut
    // mid-drag.
    metroVolPanel.addEventListener("pointerdown", (e) => e.stopPropagation());
    const volume = _wirePopover(metroVolBtn, metroVolPanel, {
      shownClass: "hidden",
      onOpen: () => other.options?.(),
    });
    other.volume = volume.close;
  }

  if (metroMoreBtn && metroPanel) {
    const options = _wirePopover(metroMoreBtn, metroPanel, { onOpen: () => other.volume?.() });
    other.options = options.close;
    // Revealing the grouping box or picking a longer meter changes the panel's
    // height, which for an upward-opening popover changes where its top belongs.
    metroPanel.addEventListener("change", () => { if (options.isOpen()) options.place(); });
  }
}

function wireMetronomeControl() {
  if (!metroBtn) return;
  wireFooterPopovers();
  onLanguageChange(_renderMetroVolume);

  // Restore preferences before the first track loads so the click comes back
  // on exactly as the user left it.
  storeGet(_METRO_PREFS_KEY, null).then((prefs) => {
    if (prefs && typeof prefs === "object") {
      if (typeof prefs.volume === "number") setMetronomeVolume(Math.max(0, Math.min(1, prefs.volume)));
      if (typeof prefs.beatsPerBar === "number") setMetronomeBeatsPerBar(prefs.beatsPerBar);
      if (Array.isArray(prefs.grouping)) setMetronomeGrouping(prefs.grouping);
      if (typeof prefs.enabled === "boolean") setMetronomeEnabled(prefs.enabled);
      // countInBars superseded the countIn boolean (#587). Read the old key
      // when the new one is absent so an upgrade keeps the count-in armed
      // rather than silently turning it off.
      if (typeof prefs.countInBars === "number") setMetronomeCountInBars(prefs.countInBars);
      else if (typeof prefs.countIn === "boolean") setMetronomeCountInBars(prefs.countIn ? 1 : 0);
      // Absent before #805, and an id a later version removed: both read as
      // Classic (setMetronomeSound normalises).
      if (typeof prefs.sound === "string") setMetronomeSound(prefs.sound);
      metronome?.setSound?.(metronomeSound);
    }
    _renderMetroSound();
    _renderMetroVolume();
    _renderMetroBar();
    _renderCountIn();
    if (metronomeEnabled && !metroBtn.disabled) {
      metroBtn.classList.add("active");
      metroBtn.setAttribute("aria-pressed", "true");
    }
  }).catch((e) => console.warn("[transport] failed to load metronome prefs:", e));

  // Toggles the click on/off; also bound to the K key elsewhere. Volume,
  // accent, rate and count-in sit inline next to it, always visible once a
  // track has a beat grid -- no click needed to reveal them (#269 follow-up).
  metroBtn.addEventListener("click", () => toggleMetronome());

  metroVolEl?.addEventListener("input", () => {
    const v = Math.max(0, Math.min(1, parseFloat(metroVolEl.value)));
    setMetronomeVolume(v);
    _renderMetroVolume();
    metronome?.setVolume(v);
    _saveMetroPrefs();
  });

  for (const [btn, mult] of [[metroHalfBtn, 0.5], [metroOneBtn, 1], [metroDoubleBtn, 2]]) {
    btn?.addEventListener("click", () => {
      metronome?.setMultiplier(mult);
      _renderMetroMultiplier();
      _renderMetroNote(_lastGrid);
    });
  }

  _renderMetroSound();
  metroSoundEl?.addEventListener("change", () => {
    setMetronomeSound(metroSoundEl.value);
    // The running click switches on its next beat, without a pop (see
    // metronome.setSound); exports read metronomeSound when they are built.
    metronome?.setSound?.(metronomeSound);
    _saveMetroPrefs();
  });

  metroCountInEl?.addEventListener("change", () => {
    setMetronomeCountInBars(parseInt(metroCountInEl.value, 10));
    _renderCountIn();
    _saveMetroPrefs();
  });

  metroBarEl?.addEventListener("change", () => {
    if (metroBarEl.value === "custom") {
      // Seed from whatever the box already holds so picking "Custom..." does
      // not silently jump the meter to something the user never chose.
      metroBarCustomEl?.classList.remove("hidden");
      _applyCustomBeatsPerBar();
      metroBarCustomEl?.focus();
      return;
    }
    metroBarCustomEl?.classList.add("hidden");
    const raw = parseInt(metroBarEl.value, 10);
    setMetronomeBeatsPerBar(Number.isFinite(raw) ? raw : -1);
    // The old grouping belonged to the old bar length; keeping it would either
    // be refused on every beat or, worse, fit the new length by accident.
    setMetronomeGrouping(null);
    _renderMetroGrouping();
    applyMetronomeAccent();
    _renderMetroNote(_lastGrid);
    _saveMetroPrefs();
  });

  metroBarCustomEl?.addEventListener("change", _applyCustomBeatsPerBar);
  metroGroupEl?.addEventListener("change", _applyGrouping);
}

// Closing Streamer or Karaoke uncovers the lanes: the playhead line moves to
// where the song is now (it is not moved while they cover the lanes).
for (const name of ["stemdeck:streamer-changed", "stemdeck:karaoke-changed"]) {
  document.addEventListener(name, (e) => {
    if (e.detail?.open) return;
    requestAnimationFrame(() => {
      const now = transport()?.getCurrentTime?.();
      if (Number.isFinite(now)) updatePlayheadMarker(now);
    });
  });
}
