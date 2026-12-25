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
// One level for all the sliders (the footer's and Performance's), saved to
// /api/settings as master_volume and read back at start.

import { masterVolume, setMasterVolume } from "./state.js";
import { applyMix } from "./mixer.js";
import { bindReset } from "./controlReset.js";
import { t, onLanguageChange } from "./i18n.js";
import { MASTER_LEVEL_DEFAULT, clampLevel, gainToLevel, levelToGain, levelText } from "./masterVolumeModel.js";

const SAVE_DELAY_MS = 400;

const sliders = new Set(); // { input, label }
let saveTimer = 0;
// Set once the person moves a slider, so a slow settings read at start does not
// put back a level they have already changed.
let touched = false;

/** The level now showing, in percent. */
export function getMasterLevel() {
  return gainToLevel(masterVolume);
}

function paint() {
  const level = getMasterLevel();
  const text = levelText(level);
  for (const s of sliders) {
    if (s.input.value !== String(level)) s.input.value = String(level);
    s.input.style.setProperty("--speed-frac", String(level / 100));
    s.input.setAttribute("aria-valuetext", text);
    if (s.label) s.label.textContent = text;
    s.input.title = t("masterVolume.title", { pct: text });
  }
}

async function save(level) {
  try {
    const r = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ master_volume: level }),
    });
    if (!r.ok) console.warn("[master volume] the server refused the level:", r.status);
  } catch (e) {
    console.warn("[master volume] could not save the level:", e);
  }
}

/**
 * Put the level at `value` percent: the sound follows at once, every slider
 * shows it, and it is saved a moment after the last move. `persist: false` is for
 * the level read back at start.
 */
export function setMasterLevel(value, { persist = true } = {}) {
  const level = clampLevel(value);
  if (persist) touched = true;
  setMasterVolume(levelToGain(level));
  applyMix();
  paint();
  if (!persist) return level;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(level), SAVE_DELAY_MS);
  return level;
}

/**
 * Wire one slider (`input`, a range input of 0 to 100) and the text that shows
 * its percentage (`label`, optional). Double-click or Home puts it back at
 * today's level.
 */
export function bindMasterVolumeSlider(input, label = null) {
  if (!input) return;
  sliders.add({ input, label });
  input.addEventListener("input", () => setMasterLevel(parseInt(input.value, 10)));
  bindReset(input, () => setMasterLevel(MASTER_LEVEL_DEFAULT));
  paint();
}

/** Read the saved level once at start. A missing or bad value is today's level. */
export async function loadMasterLevel() {
  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (!r.ok) return;
    const data = await r.json();
    if (touched) return;
    setMasterLevel(data?.master_volume, { persist: false });
  } catch (e) {
    console.warn("[master volume] could not read the saved level:", e);
  }
}

// The title carries the percentage, so it is rewritten with the language.
onLanguageChange(paint);
