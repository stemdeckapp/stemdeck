// The master volume (#1392): one playback level for Practice, Advanced and
// Performance, set from the slider in each mode's transport bar.
//
// It drives state.js masterVolume, which the mixer multiplies into every
// stem's gain (mixer.js applyMix), in both audio engines and in the
// streamed-audio fallback. It is not the engines' own master gain stage: that
// sits before the live master's effects, which would then see a quieter mix and
// change what they do, while this fader is the monitoring fader the live master
// already undoes and re-applies (masterFx.js pre and post), and an export never
// applies it. So the level is playback only.
//
// The slider is a dB fader (masterVolumeModel.js): it holds a position, shows
// a level in dB, and plays at a factor of 0.5 * 10^(dB/20), so 0 dB, the
// default, is exactly the fixed level before there was a control.
//
// One level for all the sliders (the footer's and Performance's), saved to
// /api/settings as master_volume_db (a number of dB, -90 for silence) and read
// back at start.

import { masterVolume, setMasterVolume } from "./state.js";
import { applyMix } from "./mixer.js";
import { bindReset } from "./controlReset.js";
import { t, onLanguageChange } from "./i18n.js";
import {
  MASTER_POS_DEFAULT, MASTER_POS_MAX, clampPosition, dbToPosition, positionToDb, positionToFactor,
  factorToPosition, positionText, stepPosition,
} from "./masterVolumeModel.js";

const SAVE_DELAY_MS = 400;

const sliders = new Set(); // { input, label }
let saveTimer = 0;
// Set once the person moves a slider, so a slow settings read at start does not
// put back a level they have already changed.
let touched = false;

// A key press moves the fader by this many dB; Page Up and Page Down by more.
const STEP_DB = 1;
const BIG_STEP_DB = 6;

/** The fader position now showing, 0 to 1000. */
export function getMasterPosition() {
  return factorToPosition(masterVolume);
}

function paint() {
  const position = getMasterPosition();
  const text = positionText(position);
  for (const s of sliders) {
    if (s.input.value !== String(position)) s.input.value = String(position);
    s.input.style.setProperty("--speed-frac", String(position / MASTER_POS_MAX));
    s.input.setAttribute("aria-valuetext", text);
    if (s.label) s.label.textContent = text;
    s.input.title = t("masterVolume.title", { db: text });
  }
}

// The saved level: dB to two decimals, -90 for silence (JSON has no -inf).
function savedDb(position) {
  const db = positionToDb(position);
  return Number.isFinite(db) ? Math.round(db * 100) / 100 : -90;
}

async function save(position) {
  try {
    const r = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ master_volume_db: savedDb(position) }),
    });
    if (!r.ok) console.warn("[master volume] the server refused the level:", r.status);
  } catch (e) {
    console.warn("[master volume] could not save the level:", e);
  }
}

/**
 * Put the fader at `value` (a position, 0 to 1000): the sound follows at once,
 * every slider shows it, and it is saved a moment after the last move.
 * `persist: false` is for the level read back at start.
 */
export function setMasterPosition(value, { persist = true } = {}) {
  const position = clampPosition(value);
  if (persist) touched = true;
  setMasterVolume(positionToFactor(position));
  applyMix();
  paint();
  if (!persist) return position;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(position), SAVE_DELAY_MS);
  return position;
}

/**
 * Wire one slider (`input`, a range input of 0 to 1000) and the text that shows
 * its level in dB (`label`, optional). Double-click or Home puts it back at
 * 0 dB; the arrow keys move it 1 dB, Page Up and Page Down 6 dB.
 */
export function bindMasterVolumeSlider(input, label = null) {
  if (!input) return;
  sliders.add({ input, label });
  input.addEventListener("input", () => setMasterPosition(parseInt(input.value, 10)));
  input.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const dir = { ArrowUp: 1, ArrowRight: 1, PageUp: 1, ArrowDown: -1, ArrowLeft: -1, PageDown: -1 }[e.key];
    if (!dir) return;
    e.preventDefault?.();
    e.stopPropagation?.();
    const big = e.key === "PageUp" || e.key === "PageDown";
    setMasterPosition(stepPosition(getMasterPosition(), dir * (big ? BIG_STEP_DB : STEP_DB)));
  });
  bindReset(input, () => setMasterPosition(MASTER_POS_DEFAULT));
  paint();
}

/** Read the saved level once at start. A missing or bad value is 0 dB, today's level. */
export async function loadMasterLevel() {
  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (!r.ok) return;
    const data = await r.json();
    if (touched) return;
    const db = data?.master_volume_db;
    setMasterPosition(typeof db === "number" ? dbToPosition(db) : MASTER_POS_DEFAULT, { persist: false });
  } catch (e) {
    console.warn("[master volume] could not read the saved level:", e);
  }
}

// The title carries the level, so it is rewritten with the language.
onLanguageChange(paint);
