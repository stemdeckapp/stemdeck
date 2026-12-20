import {
  STEM_NAMES, TRACK_NAMES, EXTRA_STEM_NAMES, NATIVE_PART_NAMES, TAKE_NAMES, STEM_COLORS, STEM_DISPLAY,
  LANE_VOLUME_MAX,
} from "./constants.js";

// Every lane name this session might ever need mixer state for, including
// the on-demand lead/backing vocal split (#275) and the parts a DeFormer song
// keeps beside guitar and other (stemParts.js). Safe to iterate broadly:
// callers below all guard on the row/trackIndex entry actually existing, so
// touching state for a lane a given job doesn't have is a no-op. A function
// (not a snapshot) because STEM_NAMES/EXTRA_STEM_NAMES are reassigned once
// syncStemNamesFromAPI() resolves -- a const array here would freeze the
// fallback values from before that happens.
function allTrackNames() {
  // TAKE_NAMES: the open job's recorded takes, which mix like any stem.
  return [...TRACK_NAMES, ...EXTRA_STEM_NAMES, ...NATIVE_PART_NAMES, ...TAKE_NAMES];
}
import {
  mixerState, mixerEl, stemListEl, currentJobId, multitrack, trackIndex,
  masterVolume, audioEngine,
} from "./state.js";
import { storeGet, storeSetDebounced, storeFlushPending } from "./utils.js";
import { scopeFor } from "./versionScope.js";
import { getMode } from "./mode.js";
import { t } from "./i18n.js";
import { stemFileExt } from "./playbackStems.js";
import { PITCH_MAX, PITCH_MIN, clampPitch, pitchBlockedKey, savedGlobalPitch } from "./pitchBus.js";
import { levelText } from "./laneLevel.js";

function defaultMixerEntry() {
  // `pitch` is the key this lane is actually in, in semitones from the
  // recording's own key. Absolute rather than an offset from the global
  // control, so the number on a lane never has to be added to another number to
  // know what you are hearing. It rides along in the same per-track store as
  // volume and mute, so a lane's key survives a reload.
  //
  // `fx` is the lane's effects list (the EQ descriptor, eqMath.js schema v1),
  // read and written only through eqEngine.js. A mix saved before the EQ
  // existed has no `fx`, and this default fills it in.
  return { volume: 1, muted: false, soloed: false, pitch: 0, fx: [] };
}

// The master slot's effects live beside the lanes in the same per-song store,
// under a key no lane can have (eqEngine.MASTER). Nothing iterates the lanes
// through mixerState's keys, so it is never mistaken for a lane.
const MASTER_SLOT = "__master";
const masterEntry = (stored) => ({
  fx: Array.isArray(stored?.fx) ? stored.fx : [],
});

export function ensureMixerStateDefaults() {
  for (const name of allTrackNames()) {
    if (!mixerState[name]) mixerState[name] = defaultMixerEntry();
  }
}

// ── One saved mix per song and per mode ──
//
// Practice, Advanced, Karaoke and Streamer (and Streaming, when it exists)
// each keep their own record of a song: what is muted, soloed and how loud,
// each lane's key, the EQ and the master, and the speed and global key the
// song was left at. A change in one mode is never seen in another. The record of a mode is
// `stemdeck:mix:<jobId>:<mode>`.
//
// The one record every song had before there were modes (`stemdeck:mix:<jobId>`)
// is never rewritten or deleted: Practice and Advanced start from it until
// they have saved a record of their own, so nobody loses a mix. Karaoke and
// Streamer start from their defaults.
//
// A version of a song (versionScope.js, #804) keeps its own record per mode:
// the key's song part is the version's scope. The default version's scope is
// the song id itself, so its records are the ones above, and only it starts
// from the legacy record.
const LEGACY_MODES = new Set(["practice", "daw"]);
export const mixKey = (jobId, mode, versionId) =>
  `stemdeck:mix:${versionId === undefined ? scopeFor(jobId) : scopeFor(jobId, versionId)}:${mode}`;
const legacyMixKey = (jobId) => `stemdeck:mix:${jobId}`;

/** The saved mix of `jobId` in `mode` and version `versionId` as stored
 * (a pending change written first), the default version falling back to the
 * legacy record as a load does; null when there is none. */
export async function readSavedMix(jobId, mode, versionId) {
  const key = mixKey(jobId, mode, versionId);
  await storeFlushPending(key);
  let stored = await storeGet(key, null);
  if (!stored && LEGACY_MODES.has(mode) && scopeFor(jobId, versionId) === jobId) {
    stored = await storeGet(legacyMixKey(jobId), null);
  }
  return stored && typeof stored === "object" ? stored : null;
}

// The mode whose record is the one in memory (mixerState, mixGlobals).
let _activeMode = getMode();
export function getMixMode() { return _activeMode; }

// What is saved with the mix besides the lanes: the speed and the global key
// the song was left at. Not in mixerState, whose keys are all lanes.
export const mixGlobals = { pitch: 0, speed: 1 };
const defaultGlobals = () => ({ pitch: 0, speed: 1 });
function cleanGlobals(g) {
  const out = defaultGlobals();
  if (Number.isFinite(g?.pitch)) out.pitch = Math.max(PITCH_MIN, Math.min(PITCH_MAX, Math.round(g.pitch)));
  if (Number.isFinite(g?.speed)) out.speed = Math.round(Math.max(0.5, Math.min(1.5, g.speed)) * 100) / 100;
  return out;
}

/** Remember the speed or global key of the open song, in the open mode's
 * record. `save: false` when a lane write follows that saves anyway. */
export function setMixGlobals(patch, { save = true } = {}) {
  Object.assign(mixGlobals, cleanGlobals({ ...mixGlobals, ...patch }));
  if (save) saveMix();
}

let _loadToken = 0;
// The lanes the last load opened muted for its song: a mode or version switch
// that keeps the lanes reads the record again (reloadOpenMix) and keeps them so.
let _layoutMuted = { jobId: null, names: [] };

//
// `muted`: lanes that open muted whatever the record says, the parts of a
// family the layout did not pick (partChoice.js layoutLanes). They are the
// family's lanes all the same, so the family stays whole and its parent never
// plays inside Original; the record still keeps their fader and key.
export async function loadMixIntoState(jobId, loadedStemNames = STEM_NAMES, { muted = [] } = {}) {
  const token = ++_loadToken;
  _layoutMuted = { jobId, names: [...muted] };
  let stored = null;
  // The mode can change while the record is read: read again, for the new one.
  for (let tries = 0; tries < 3; tries++) {
    const mode = _activeMode;
    stored = null;
    try {
      // A change made a moment ago may still be waiting in the debounce:
      // reading past it would open the song as it was before that change,
      // and the late write would then put the change back in the store
      // behind a screen and an engine that never had it (#781).
      await storeFlushPending(mixKey(jobId, mode));
      stored = await storeGet(mixKey(jobId, mode), null);
      if (!stored && LEGACY_MODES.has(mode) && scopeFor(jobId) === jobId) {
        stored = await storeGet(legacyMixKey(jobId), null);
      }
    } catch (e) { console.warn("[mixer] failed to load mix state:", e); }
    if (mode === _activeMode) break;
  }
  if (token !== _loadToken) return;
  if (!stored || typeof stored !== "object") stored = {};
  for (const name of allTrackNames()) {
    Object.assign(mixerState[name], defaultMixerEntry(), stored[name] || {});
    if (!Array.isArray(mixerState[name].fx)) mixerState[name].fx = [];
  }
  mixerState[MASTER_SLOT] = masterEntry(stored[MASTER_SLOT]);
  // The global key comes from the same record as the lanes it moved, so the
  // counter can never disagree with what they play (a record without one is
  // read from its lanes: savedGlobalPitch).
  Object.assign(mixGlobals, cleanGlobals({ ...stored.__global, pitch: savedGlobalPitch(stored, loadedStemNames) }));
  for (const name of muted) if (mixerState[name]) mixerState[name].muted = true;
  // If all loaded stems are muted the session is unplayable -- unmute as recovery.
  const loadedStems = loadedStemNames.filter((n) => mixerState[n]);
  if (loadedStems.length > 0 && loadedStems.every((n) => mixerState[n].muted)) {
    for (const name of loadedStems) mixerState[name].muted = false;
  }
}

export function resetMixerState() {
  for (const name of allTrackNames()) {
    Object.assign(mixerState[name], defaultMixerEntry());
  }
  mixerState[MASTER_SLOT] = masterEntry(null);
  Object.assign(mixGlobals, defaultGlobals());
}

function saveMix() {
  if (!currentJobId) return;
  storeSetDebounced(mixKey(currentJobId, _activeMode), { ...mixerState, __global: { ...mixGlobals } });
}

/**
 * Make `mode` the one whose record is open: what is in memory is saved to its
 * own mode's record first, then the open song's record for `mode` is loaded in
 * its place. Resolves true when the song's mix was replaced (the caller then
 * pushes it to the engine), false when no song is loaded (the next song to
 * load reads `mode`'s record) or `mode` was already open.
 */
let _switchToken = 0;
export async function switchMixMode(mode) {
  if (mode === _activeMode) return false;
  const jobId = currentJobId;
  if (jobId) await storeFlushPending(mixKey(jobId, _activeMode));
  _activeMode = mode;
  return reloadOpenMix();
}

/** Read the open song's record in the open mode again: after a mode switch,
 * or a version switch (versionScope.js) that changed the record's key.
 * Resolves as switchMixMode does. */
export async function reloadOpenMix() {
  const jobId = currentJobId;
  const mode = _activeMode;
  const names = Object.keys(trackIndex || {});
  if (!jobId || !names.length) return false;
  const token = ++_switchToken;
  const muted = _layoutMuted.jobId === jobId ? _layoutMuted.names : [];
  await loadMixIntoState(jobId, names, { muted });
  return token === _switchToken && currentJobId === jobId && _activeMode === mode;
}

/** Save the open song's mix (debounced). Used by eqEngine.js. */
export function persistMix() {
  saveMix();
}

/** Push one lane's transpose into whichever engine is playing. */
export function applyLanePitch(name) {
  if (!audioEngine?.setStemPitch) return;
  audioEngine.setStemPitch(name, mixerState[name]?.pitch ?? 0);
}

/** Re-send every lane transpose. Called once an engine finishes starting. */
export function applyAllLanePitches() {
  for (const name of allTrackNames()) {
    if (mixerState[name]) applyLanePitch(name);
    refreshLaneKeyVisual(name);
  }
}

/**
 * Move every lane by `delta` semitones.
 *
 * This is what the transport bar's global control does. It nudges rather than
 * overrides, so a lane deliberately put in a different key keeps its distance
 * from the rest instead of being flattened back in with them.
 */
export function nudgeAllLanePitches(delta) {
  if (!delta) return;
  for (const name of allTrackNames()) {
    const state = mixerState[name];
    if (!state || name === "drums") continue;
    setLanePitch(name, state.pitch + delta);
  }
}

/** Put every lane back in the recording's own key. */
export function resetAllLanePitches() {
  for (const name of allTrackNames()) {
    if (mixerState[name]) setLanePitch(name, 0);
  }
}

/**
 * Transpose one lane.
 *
 * Drums are refused here as well as in the engine and the worklet. Three
 * refusals sounds excessive for one rule, but each covers a different way in:
 * this one is the UI, the engine covers a caller reaching past it, and the
 * worklet covers a bus being wired wrong.
 */
export function setLanePitch(name, semitones) {
  const state = mixerState[name];
  if (!state || name === "drums") return;
  const next = clampPitch(semitones);
  if (state.pitch === next) return;
  state.pitch = next;
  saveMix();
  applyLanePitch(name);
  refreshLaneKeyVisual(name);
}

/** Redraw one lane's key stepper from state. */
export function refreshLaneKeyVisual(name) {
  const wrap = mixerEl?.querySelector(`.lane-key[data-stem="${name}"]`);
  if (!wrap) return;
  const n = mixerState[name]?.pitch ?? 0;
  const signed = n > 0 ? `+${n}` : String(n);
  // The number beside the "KEY" label: 0 in the lane's own key, the signed
  // offset once it is moved.
  const numEl = wrap.querySelector(".lane-key-num");
  if (numEl) numEl.textContent = n === 0 ? "0" : signed;
  wrap.classList.toggle("active", n !== 0);

  const locked = wrap.classList.contains("locked");
  const unsupported = wrap.classList.contains("unsupported");
  const up = wrap.querySelector(".lane-key-step.up");
  const down = wrap.querySelector(".lane-key-step.down");
  if (up) up.disabled = locked || unsupported || n >= PITCH_MAX;
  if (down) down.disabled = locked || unsupported || n <= PITCH_MIN;
  // One place decides the tooltip. Setting it from both here and from
  // availability left a drum lane explaining the wrong thing after the engine
  // came up, because whichever ran last won and neither restored the other.
  if (locked) wrap.title = t("mixer.key.drumsLocked");
  // Same reason as the transport control, so the same sentence: a lane saying
  // "needs Web Audio" while the group above it names the real cause would just
  // be two answers to one question (#552).
  else if (unsupported) wrap.title = t(pitchBlockedKey());
  else wrap.title = t("mixer.key.title", { n: signed });
}

/**
 * Mark every lane's key stepper usable or not.
 *
 * Without AudioWorklet there is no pitch stage at all, and a stepper that
 * changes its own label while the sound never moves is worse than one that
 * plainly says it cannot.
 */
export function setLaneKeysAvailable(available) {
  for (const wrap of mixerEl?.querySelectorAll(".lane-key") || []) {
    wrap.classList.toggle("unsupported", !available);
    refreshLaneKeyVisual(wrap.dataset.stem);
  }
}

// Lanes held silent for a moment without touching their mute: Performance
// mode holds its own take track while a new take records, so the musician
// does not hear the last take in their headphones. Heard as muted, never in
// mixerState, so never saved into any mode's record.
const _heldSilent = new Set();

/** Hold lane `name` silent (on) or let it go (off). */
export function holdLaneSilent(name, on) {
  if (!name) return;
  const had = _heldSilent.has(name);
  if (on) _heldSilent.add(name);
  else _heldSilent.delete(name);
  if (had !== Boolean(on)) applyMix();
}

export function applyMix() {
  if (!multitrack) return;
  const anySolo = allTrackNames().some((name) => trackIndex[name] !== undefined && mixerState[name]?.soloed);
  for (const name of allTrackNames()) {
    const s = mixerState[name];
    if (!s) continue;
    let effective = s.volume;
    if (s.muted || _heldSilent.has(name)) effective = 0;
    else if (anySolo && !s.soloed) effective = 0;
    const idx = trackIndex[name];
    if (idx === undefined) continue;

    const targetGain = effective * masterVolume;

    if (audioEngine) {
      // Web Audio engine owns playback: set the per-stem gain directly (no 1.0
      // cap, so >1.0 lane boost works), and skip the streaming volume path —
      // the multitrack is mounted for visuals only and never plays.
      audioEngine.setGain(name, targetGain);
      continue;
    }

    const audioEl = multitrack.audios?.[idx];
    if (audioEl instanceof HTMLMediaElement) {
      // WKWebView does not pass audio through MediaElementSource → GainNode →
      // destination. Use the native HTMLAudioElement volume path instead and
      // cap at 1.0 (the spec limit). Boost above unity is not supported on
      // this platform but basic volume/mute works reliably.
      audioEl.volume = Math.max(0, Math.min(1, targetGain));
    } else {
      multitrack.setTrackVolume(idx, targetGain);
    }
  }
}

export function updateLaneKnobVisual(knobEl, v) {
  const frac = Math.max(0, Math.min(1, v / LANE_VOLUME_MAX));
  knobEl.style.setProperty("--lane-pos", frac.toFixed(3));
  knobEl.setAttribute("aria-valuenow", v.toFixed(2));
  const input = knobEl.querySelector(".mx-fader-input");
  if (input) {
    input.value = String(v);
    // Set --lane-pos directly on the input so ::webkit-slider-runnable-track
    // can see it — WebKit shadow DOM pseudo-elements don't inherit vars from ancestors.
    input.style.setProperty("--lane-pos", frac.toFixed(3));
  }
  const val = knobEl.closest(".lane-header")?.querySelector(".mx-val");
  if (val) {
    const text = levelText(v);
    // The side-rail header keeps the unit in its own span; other rows (the
    // recording tracks) still carry the bare number.
    const num = val.querySelector(".mx-val-num");
    if (num) num.textContent = text;
    else val.textContent = text;
  }
}

// A lane's level as the readout shows it (laneLevel.js, where Performance's
// lane volumes read it too).
export { levelText };

export function setLaneVolume(name, v) {
  setLanesVolume([name], v);
}

/**
 * Set every lane in `names` to level `v` (the fader's range), then push the
 * mix and save it once. Performance's Backing track sets all its lanes with
 * one move. The engines glide each gain (setTargetAtTime), so a change while
 * playing does not click.
 */
export function setLanesVolume(names, v) {
  let changed = false;
  for (const name of names || []) {
    const state = mixerState[name];
    if (!state) continue;
    state.volume = Math.max(0, Math.min(LANE_VOLUME_MAX, v));
    const knob = mixerEl?.querySelector(`.lane-knob[data-stem="${CSS.escape(name)}"]`);
    if (knob) updateLaneKnobVisual(knob, state.volume);
    changed = true;
  }
  if (!changed) return;
  applyMix();
  saveMix();
}

/**
 * What the ear hears, shown on both columns: a muted lane fades, and while
 * any lane is soloed every lane that is not fades darker and blurs. The
 * mixer row and the lane's waveform row get the same two classes (daw.css).
 * The waveform rows are redrawn on their own schedule, so this runs again on
 * every "stemdeck:overview-drawn".
 */
function paintLaneSilence() {
  const names = allTrackNames();
  const anySolo = names.some((n) => trackIndex[n] !== undefined && mixerState[n]?.soloed);
  for (const name of names) {
    const state = mixerState[name];
    if (!state) continue;
    const dimmed = anySolo && !state.soloed && !state.muted;
    const sel = `[data-stem="${CSS.escape(name)}"]`;
    for (const node of document.querySelectorAll(`.lane-header.mx-row${sel}, .stem-waveform-row${sel}`)) {
      node.classList.toggle("lane-muted", state.muted);
      node.classList.toggle("solo-dimmed", dimmed);
    }
  }
}
document.addEventListener("stemdeck:overview-drawn", paintLaneSilence);

export function refreshMixerVisuals() {
  paintLaneSilence();
  for (const name of allTrackNames()) {
    const state = mixerState[name];
    if (!state) continue;
    // Mixer-column lane header
    const row = mixerEl.querySelector(`.lane-header[data-stem="${name}"]`);
    if (row) {
      const muteBtn = row.querySelector(".mute");
      const soloBtn = row.querySelector(".solo");
      if (soloBtn) soloBtn.classList.toggle("active", state.soloed);
      const iconToggle = row.querySelector(".lane-icon-toggle");
      if (iconToggle) {
        iconToggle.classList.toggle("active", !state.muted);
        iconToggle.setAttribute("aria-pressed", String(!state.muted));
      }
      row.classList.toggle("muted", state.muted);
      const knob = row.querySelector(".lane-knob");
      if (knob) updateLaneKnobVisual(knob, state.volume);
    }
    // Stems-list panel row (mirrors the mixer column buttons)
    if (stemListEl) {
      const slRow = stemListEl.querySelector(`span[data-stem="${name}"]`);
      if (slRow) {
        const m = slRow.querySelector(".stem-mute");
        const s = slRow.querySelector(".stem-solo");
        const mon = slRow.querySelector(".stem-monitor");
        if (m) {
          m.classList.toggle("active", state.muted);
          m.setAttribute("aria-pressed", String(state.muted));
        }
        if (s) {
          s.classList.toggle("active", state.soloed);
          s.setAttribute("aria-pressed", String(state.soloed));
        }
        if (mon) {
          // Active when this stem is THE lone solo (the "monitor" target).
          const others = allTrackNames().filter((n) => n !== name);
          const lone = state.soloed
            && others.every((n) => !mixerState[n]?.soloed);
          mon.classList.toggle("active", lone);
        }
        slRow.classList.toggle("muted", state.muted);
      }
    }
  }
}

export function setLaneControlsEnabled(enabled) {
  for (const b of mixerEl.querySelectorAll(".ms-btn")) b.disabled = !enabled;
  for (const b of mixerEl.querySelectorAll(".lane-icon-toggle")) b.disabled = !enabled;
  for (const a of mixerEl.querySelectorAll(".lane-dl")) {
    a.classList.toggle("disabled", !enabled);
    if (!enabled) {
      a.setAttribute("aria-disabled", "true");
      a.setAttribute("tabindex", "-1");
    } else {
      a.removeAttribute("aria-disabled");
      a.removeAttribute("tabindex");
    }
  }
  for (const k of mixerEl.querySelectorAll(".lane-knob")) {
    k.classList.toggle("disabled", !enabled);
    k.setAttribute("aria-disabled", String(!enabled));
    k.setAttribute("tabindex", enabled ? "0" : "-1");
  }
}

const MINI_WAVE_BARS = 40;
const MINI_WAVE_VIEWBOX_H = 26;

export function renderRealMiniWave(stemName, audioBuffer, color) {
  const svg = mixerEl.querySelector(`.lane-mini-wave[data-stem="${stemName}"]`);
  if (!svg || !audioBuffer || typeof audioBuffer.getChannelData !== "function") return;
  const ch = audioBuffer.getChannelData(0);
  if (!ch || !ch.length) return;
  const binSize = Math.max(1, Math.floor(ch.length / MINI_WAVE_BARS));
  const peaks = new Array(MINI_WAVE_BARS);
  let max = 0;
  for (let i = 0; i < MINI_WAVE_BARS; i++) {
    const start = i * binSize;
    const end = i === MINI_WAVE_BARS - 1 ? ch.length : start + binSize;
    let p = 0;
    for (let j = start; j < end; j++) {
      const v = Math.abs(ch[j]);
      if (v > p) p = v;
    }
    peaks[i] = p;
    if (p > max) max = p;
  }
  const norm = max > 0 ? 1 / max : 0;
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  for (let i = 0; i < MINI_WAVE_BARS; i++) {
    const h = Math.max(1.5, peaks[i] * norm * MINI_WAVE_VIEWBOX_H);
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", `${i * 2}`);
    rect.setAttribute("y", `${(MINI_WAVE_VIEWBOX_H - h) / 2}`);
    rect.setAttribute("width", "1");
    rect.setAttribute("height", `${h}`);
    rect.setAttribute("fill", color);
    rect.setAttribute("opacity", "0.95");
    svg.appendChild(rect);
  }
}

// Peaks-based mini-wave for the streaming/chunked engine path, where no full
// decoded buffer is available. `pts` is the backend peaks.json array for the
// stem: [[min,max], ...] (1500 points). Mirrors renderRealMiniWave's bar layout.
export function renderRealMiniWaveFromPeaks(stemName, pts, color) {
  const svg = mixerEl.querySelector(`.lane-mini-wave[data-stem="${stemName}"]`);
  if (!svg || !pts?.length) return;
  const binSize = Math.max(1, Math.floor(pts.length / MINI_WAVE_BARS));
  const peaks = new Array(MINI_WAVE_BARS);
  let max = 0;
  for (let i = 0; i < MINI_WAVE_BARS; i++) {
    const start = i * binSize;
    const end = i === MINI_WAVE_BARS - 1 ? pts.length : start + binSize;
    let p = 0;
    for (let j = start; j < end; j++) {
      const v = Math.max(Math.abs(pts[j][0]), Math.abs(pts[j][1]));
      if (v > p) p = v;
    }
    peaks[i] = p;
    if (p > max) max = p;
  }
  const norm = max > 0 ? 1 / max : 0;
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  for (let i = 0; i < MINI_WAVE_BARS; i++) {
    const h = Math.max(1.5, peaks[i] * norm * MINI_WAVE_VIEWBOX_H);
    const rect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    rect.setAttribute("x", `${i * 2}`);
    rect.setAttribute("y", `${(MINI_WAVE_VIEWBOX_H - h) / 2}`);
    rect.setAttribute("width", "1");
    rect.setAttribute("height", `${h}`);
    rect.setAttribute("fill", color);
    rect.setAttribute("opacity", "0.95");
    svg.appendChild(rect);
  }
}

function downloadIcon() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML =
    '<path d="M12 3v11"></path>' +
    '<path d="m7.5 9.5 4.5 4.5 4.5-4.5"></path>' +
    '<rect x="5" y="17" width="14" height="4" rx="1.5"></rect>';
  return svg;
}

function makeVolumeKnob(stemName, color) {
  const wrap = document.createElement("div");
  wrap.className = "lane-knob mx-fader";
  wrap.dataset.stem = stemName;

  const input = document.createElement("input");
  input.type = "range";
  input.className = "mx-fader-input";
  input.setAttribute("min", "0");
  input.setAttribute("max", String(LANE_VOLUME_MAX));
  input.setAttribute("step", "0.01");
  input.setAttribute("value", "1");
  input.style.setProperty("--fader-color", color);
  input.style.setProperty("--lane-pos", "0.5");
  input.setAttribute("aria-label", t("aria.volume", { name: STEM_DISPLAY[stemName] || stemName }));
  input.addEventListener("input", () => setLaneVolume(stemName, parseFloat(input.value)));
  input.addEventListener("dblclick", (e) => { e.stopPropagation(); setLaneVolume(stemName, 1); });
  wrap.appendChild(input);

  wrap.addEventListener("dblclick", () => setLaneVolume(stemName, 1));
  wrap.addEventListener("wheel", (e) => {
    e.preventDefault();
    const cur = mixerState[stemName]?.volume ?? 1;
    setLaneVolume(stemName, cur - Math.sign(e.deltaY) * (e.shiftKey ? 0.2 : 0.04));
  }, { passive: false });

  return wrap;
}

function stemIconMarkup(stemName) {
  const common = 'class="lane-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"';
  const icons = {
    vocals: `<svg ${common}><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"></path><path d="M19 10v2a7 7 0 0 1-14 0v-2"></path><path d="M12 19v3"></path></svg>`,
    drums: `<svg ${common}><path d="M7 13.5a5 5 0 0 0 10 0"></path><path d="M7 13.5h10"></path><circle cx="9" cy="10" r="2.5"></circle><circle cx="15" cy="10" r="2.5"></circle><path d="M4 6.5h5"></path><path d="M15 6.5h5"></path><path d="M6.5 6.5v5"></path><path d="M17.5 6.5v5"></path><path d="M10 18l-2 3"></path><path d="M14 18l2 3"></path><path d="M4 18l16-8"></path></svg>`,
    bass: `<svg ${common}><path d="M16.5 3h4v5h-3"></path><path d="M17.5 5.5 9.8 13.2"></path><path d="M10 13c1.6 2.2 1.1 5.1-1.2 6.5-2.1 1.3-5 .5-6-1.6-.9-1.9-.1-4.1 1.8-5 .9-.4 1.8-.4 2.8-.1.1-1.1.6-2.1 1.6-2.6 1.2-.6 2.6-.1 3.2 1.1"></path><path d="M6.7 16.4h.01"></path><path d="M13.5 9.5l3 3"></path><path d="M18.2 3v4.6"></path><path d="M20.5 3v4"></path></svg>`,
    guitar: `<svg ${common}><path d="M16 4.5 20 2l2 2-2.5 4"></path><path d="M18.2 5.8 10.2 13.8"></path><path d="M10.5 13.5c1.1 1.7.5 4.2-1.5 5.5-2.2 1.5-5.3.8-6.3-1.3-.8-1.7.1-3.6 1.9-4.2 1-.3 1.8-.1 2.7.5.1-1.1.6-2.1 1.6-2.6 1.4-.7 2.7.2 1.6 2.1Z"></path><path d="M6.5 15.1c1.3.6 2.2 1.5 2.9 2.8"></path><circle cx="7" cy="16.4" r="1.4"></circle><path d="M14 8l3 3"></path></svg>`,
    piano: `<svg ${common}><rect x="3" y="5" width="18" height="14" rx="2"></rect><path d="M7 5v14"></path><path d="M12 5v14"></path><path d="M17 5v14"></path><path d="M9.5 5v7"></path><path d="M14.5 5v7"></path></svg>`,
    other: `<svg ${common}><path d="M4 13v-2"></path><path d="M8 17V7"></path><path d="M12 21V3"></path><path d="M16 17V7"></path><path d="M20 13v-2"></path></svg>`,
    original: `<svg ${common}><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`,
  };
  // A DeFormer part wears its instrument's glyph: the guitars the guitar's,
  // Keyboard the piano's; the rest of other's parts the glyph of other.
  return icons[stemName] || icons[PART_ICON[stemName]] || icons.other;
}

const PART_ICON = Object.freeze({ guitar_acoustic: "guitar", guitar_electric: "guitar", keys: "piano" });

// ─── Drag preview ───
//
// What follows the cursor when a lane is dragged out to the OS.
//
// The lane's instrument glyph was the obvious choice and was wrong: these are
// 24px line icons, and at the size a drag image is drawn they stop reading as
// instruments -- the bass turns into a key, the kit into a face. A word cannot
// be misread. It is also the same word the lane is labelled with, so nothing
// has to be recognised at all.
//
// Built on demand rather than cached: it is a few canvas calls with no image
// decode, so there is nothing to save, and a cache would go stale the moment
// the language changed.

const PREVIEW_H = 64;
const PREVIEW_FONT = '700 30px system-ui, -apple-system, "Segoe UI", sans-serif';

export function laneDragIcon(stemName) {
  try {
    const label = STEM_DISPLAY[stemName] || stemName;
    const canvas = document.createElement("canvas");
    let ctx = canvas.getContext("2d");
    ctx.font = PREVIEW_FONT;
    // Sizing the canvas resets every context property, so the font is set
    // once to measure and again to draw.
    canvas.width = Math.ceil(ctx.measureText(label).width) + 52;
    canvas.height = PREVIEW_H;
    ctx = canvas.getContext("2d");
    ctx.font = PREVIEW_FONT;

    // An opaque plate: a drag image that is transparent except for the letters
    // is close to unreadable over a DAW timeline.
    ctx.fillStyle = "rgba(10, 16, 22, 0.94)";
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(0, 0, canvas.width, PREVIEW_H, 14);
      ctx.fill();
    } else {
      ctx.fillRect(0, 0, canvas.width, PREVIEW_H);
    }

    ctx.fillStyle = STEM_COLORS[stemName] || "#d8a84a";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, canvas.width / 2, PREVIEW_H / 2 + 1);

    return canvas.toDataURL("image/png").split(",")[1];
  } catch (e) {
    // Rust falls back to the app icon, which is a worse picture and a working
    // drag.
    console.warn("[stemdeck] could not build a drag preview for", stemName, e);
    return null;
  }
}

export function renderMixerRow(stem) {
  const state = mixerState[stem.name];
  const color = STEM_COLORS[stem.name] || "#a0a0a0";
  const display = STEM_DISPLAY[stem.name] || stem.name;

  const row = document.createElement("div");
  row.className = "lane-header mx-row";
  row.dataset.stem = stem.name;

  // Col 1: stem icon
  const iconCell = document.createElement("div");
  iconCell.className = "mx-icon";
  iconCell.style.color = color;
  iconCell.innerHTML = stemIconMarkup(stem.name);

  // Hidden lane-stripe kept for CSS compat
  const stripe = document.createElement("div");
  stripe.className = "lane-stripe";
  stripe.style.background = color;
  row.appendChild(stripe);

  // Col 2: name
  const nameEl = document.createElement("span");
  nameEl.className = "mx-name";
  nameEl.style.color = color;
  nameEl.textContent = display;
  // A long name ("Backing vocals", a track named by its player) ends in an
  // ellipsis at the size the header uses; the full name is on hover.
  nameEl.title = display;

  // Col 3: horizontal fader
  const fader = makeVolumeKnob(stem.name, color);

  // Col 4: VU meter
  const vu = document.createElement("div");
  vu.className = "lane-vu mx-meter";
  vu.dataset.stem = stem.name;
  // Two thin bars under the fader: the level, and its peak hold (the loop in
  // player.js already sets --vu-level and --vu-peak). The analysers are mono,
  // so the second bar is the hold, not a right channel.
  vu.innerHTML =
    '<div class="mx-meter-track"><div class="lane-vu-bar mx-meter-fill"></div></div>' +
    '<div class="mx-meter-track"><div class="lane-vu-bar mx-meter-hold"></div></div>';

  // Col 5: value label, the number and its unit
  const val = document.createElement("span");
  val.className = "mx-val";
  val.innerHTML = '<span class="mx-val-num"></span><span class="mx-val-unit">dB</span>';
  val.querySelector(".mx-val-num").textContent = levelText(state?.volume ?? 1);

  // Col 6: this lane's key, just left of the mute button: minus, the
  // reading, plus, along the line like M and S beside it.
  const key = makeLaneKey(stem.name, display);

  // Col 7: M button
  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.className = "lane-icon-toggle mx-btn mute";
  muteBtn.textContent = "M";
  muteBtn.setAttribute("aria-label", t("aria.mute", { name: display }));
  muteBtn.setAttribute("aria-pressed", String(state?.muted ?? false));
  if (!state?.muted) muteBtn.classList.add("active");

  // Col 7: S button
  const soloBtn = document.createElement("button");
  soloBtn.type = "button";
  soloBtn.className = "solo ms-btn mx-btn";
  soloBtn.textContent = "S";
  soloBtn.setAttribute("aria-label", t("aria.solo", { name: display }));
  soloBtn.setAttribute("aria-pressed", String(state?.soloed ?? false));
  if (state?.soloed) soloBtn.classList.add("active");

  // Col 8: download
  const dl = document.createElement("a");
  dl.className = "lane-dl mx-btn";
  dl.href = stem.url;
  dl.download = `${stem.name}.${stemFileExt(stem.url)}`;
  dl.title = t("aria.download", { name: display });
  dl.appendChild(downloadIcon());

  // The side-rail header (#776: readable from across a room, in the same
  // 300px column and the same row height). A card on the left: the name with
  // the lane's colour swatch, the fader and the level it sets, the meter under
  // the fader, and a line for a recording track's own controls
  // (capture/takeLanes.js). On the right two columns the full height of the
  // row: the key (+, KEY and the offset, minus), in Advanced mode the Model
  // chip's column, and the rail of mute, solo,
  // the EQ tab (eq/eqRows.js fills the slot) and download, so they sit in the
  // same place on every row. The effects chain's tab is not a fifth cell: five
  // cells in a 72 px row are 14 px each, under the 17 px a rail cell needs, so
  // it sits in the EQ row the EQ tab opens (fx/fxRows.js).
  const swatch = document.createElement("span");
  swatch.className = "mx-swatch";
  swatch.setAttribute("aria-hidden", "true");
  const head = document.createElement("div");
  head.className = "mx-head";
  head.append(swatch, nameEl);

  const faderLine = document.createElement("div");
  faderLine.className = "mx-faderline";
  faderLine.append(fader, val);

  const eqSlot = document.createElement("div");
  eqSlot.className = "mx-eq-slot";
  eqSlot.dataset.stem = stem.name;
  const actions = document.createElement("div");
  actions.className = "mx-actions";

  const card = document.createElement("div");
  card.className = "mx-card";
  card.append(head, faderLine, vu, actions);

  const keyRail = document.createElement("div");
  keyRail.className = "mx-keyrail";
  keyRail.append(key);

  // The Model chip's column, between the key and the rail (Advanced mode
  // only; laneModelRows.js fills it on the stems a model is chosen for). One
  // cell the full height of the row, empty on every other lane, so the rail
  // sits at the same x on every row.
  const modelSlot = document.createElement("div");
  modelSlot.className = "mx-model-slot";
  modelSlot.dataset.stem = stem.name;

  const rail = document.createElement("div");
  rail.className = "mx-rail";
  rail.append(muteBtn, soloBtn, eqSlot, dl);

  row.classList.add("mx-row-rail");
  row.style.setProperty("--lane-color", color);
  row.append(iconCell, card, keyRail, modelSlot, rail);

  muteBtn.addEventListener("click", () => toggleStemMute(stem.name));
  soloBtn.addEventListener("click", () => toggleStemSolo(stem.name));

  // MIDI Learn finds a lane's controls by these (controller/studioTargets.js),
  // by instrument name (decision D3). A name a target id cannot carry is left
  // without them, the same pattern studioTargets.LANE_NAME_RE holds.
  if (/^[a-zA-Z0-9_-]{1,40}$/.test(stem.name)) {
    fader.dataset.ctlTarget = `studio.lane.${stem.name}.volume`;
    muteBtn.dataset.ctlTarget = `studio.lane.${stem.name}.mute`;
    soloBtn.dataset.ctlTarget = `studio.lane.${stem.name}.solo`;
  }

  row.classList.toggle("muted", state?.muted ?? false);
  if (state) updateLaneKnobVisual(fader, state.volume);
  refreshLaneKeyVisual(stem.name);

  return { row, vuEl: vu };
}

/**
 * The per-lane key stepper: minus, the reading in the middle, plus, on the
 * line of M and S. It used to stack plus above and minus below, 11px arrows
 * around a 20px box; on the second line of the header there is the width
 * for three controls of a size that can be read and hit.
 *
 * Drums get the control too, disabled and saying why, rather than no control at
 * all. A missing button on one row reads as a rendering bug; a disabled one
 * that explains itself teaches the rule.
 */
function makeLaneKey(stemName, display) {
  const wrap = document.createElement("div");
  wrap.className = "lane-key";
  wrap.dataset.stem = stemName;

  const up = document.createElement("button");
  up.type = "button";
  up.className = "lane-key-step up";
  up.textContent = "+";
  up.setAttribute("aria-label", t("aria.laneKeyUp", { name: display }));

  // The middle cell: a small "KEY" label and the lane's offset in semitones.
  const valueEl = document.createElement("span");
  valueEl.className = "lane-key-value";
  const keyLabel = document.createElement("span");
  keyLabel.className = "lane-key-label";
  keyLabel.dataset.i18n = "mixer.key.label";
  keyLabel.textContent = t("mixer.key.label");
  const keyNum = document.createElement("span");
  keyNum.className = "lane-key-num";
  keyNum.textContent = "0";
  valueEl.append(keyLabel, keyNum);

  const down = document.createElement("button");
  down.type = "button";
  down.className = "lane-key-step down";
  // A real minus sign: a hyphen next to a plus sign reads as a dash.
  down.textContent = "\u2212";
  down.setAttribute("aria-label", t("aria.laneKeyDown", { name: display }));

  // Minus, the reading, plus: lower to the left, higher to the right.
  wrap.append(down, valueEl, up);

  if (stemName === "drums") {
    wrap.classList.add("locked");
    wrap.title = t("mixer.key.drumsLocked");
    up.disabled = true;
    down.disabled = true;
    return wrap;
  }

  const step = (delta) => setLanePitch(stemName, (mixerState[stemName]?.pitch ?? 0) + delta);
  up.addEventListener("click", () => step(1));
  down.addEventListener("click", () => step(-1));
  return wrap;
}

// ─── Stem-list panel (Stems sidebar) ───
//
// The stems-list panel renders a parallel set of M / S / Monitor controls
// that share state with the mixer-column lane-header buttons. Both UIs
// drive `mixerState`; either one updates the audio mix and both visuals
// re-render via refreshMixerVisuals().

export function toggleStemMute(name) {
  const state = mixerState[name];
  if (!state) return;
  state.muted = !state.muted;
  refreshMixerVisuals();
  applyMix();
  saveMix();
}

export function toggleStemSolo(name) {
  const state = mixerState[name];
  if (!state) return;
  state.soloed = !state.soloed;
  refreshMixerVisuals();
  applyMix();
  saveMix();
}

// "Monitor" = solo only this stem. If already the lone solo, clear all
// solos (toggle-style behavior, like Logic's "Solo Safe" / Reaper's
// solo-exclusive). Also clears mute on the target so it's audible.
export function soloOnlyStem(name) {
  const state = mixerState[name];
  if (!state) return;
  const others = allTrackNames().filter((n) => n !== name);
  const isAlreadyAlone = state.soloed && others.every((n) => !mixerState[n]?.soloed);
  if (isAlreadyAlone) {
    state.soloed = false;
  } else {
    for (const n of allTrackNames()) {
      if (!mixerState[n]) continue;
      mixerState[n].soloed = (n === name);
    }
    state.muted = false;
  }
  refreshMixerVisuals();
  applyMix();
  saveMix();
}

export function wireStemListControls() {
  if (!stemListEl) return;
  for (const btn of stemListEl.querySelectorAll(".stem-mute")) {
    btn.addEventListener("click", () => toggleStemMute(btn.dataset.stem));
    btn.addEventListener("keydown", (e) => {
      if (e.code === "Space" || e.code === "Enter") {
        e.preventDefault();
        toggleStemMute(btn.dataset.stem);
      }
    });
  }
  for (const btn of stemListEl.querySelectorAll(".stem-solo")) {
    btn.addEventListener("click", () => toggleStemSolo(btn.dataset.stem));
    btn.addEventListener("keydown", (e) => {
      if (e.code === "Space" || e.code === "Enter") {
        e.preventDefault();
        toggleStemSolo(btn.dataset.stem);
      }
    });
  }
  for (const btn of stemListEl.querySelectorAll(".stem-monitor")) {
    btn.addEventListener("click", () => soloOnlyStem(btn.dataset.stem));
  }
}
