// The waveform detail setting (Settings, General): how finely the lanes draw a
// song's waveform, so a transient can be told from the beat beside it when
// lining a grid or a lyric up. Standard is the picture the app always drew.
//
// Remembered per browser (localStorage), like the mode and the language: it is
// about how this screen draws, nothing on the server depends on it. The phone
// UI (static/mobile/) has its own waveform and is not affected.
//
// The levels themselves are in waveBars.js; this holds the choice.

import { DEFAULT_DETAIL, clampDetail } from "./waveBars.js";

export const WAVE_DETAIL_KEY = "stemdeck.waveDetail";

const listeners = new Set();
let level = read();

function read() {
  try {
    const raw = localStorage.getItem(WAVE_DETAIL_KEY);
    return raw === null ? DEFAULT_DETAIL : clampDetail(raw);
  } catch (e) {
    console.warn("[waveDetail] reading the setting failed:", e);
    return DEFAULT_DETAIL;
  }
}

export function getWaveDetail() { return level; }

/** Set the level (a whole number, clamped). Returns the level in force. */
export function setWaveDetail(next) {
  const v = clampDetail(next);
  if (v === level) return level;
  level = v;
  try {
    localStorage.setItem(WAVE_DETAIL_KEY, String(level));
  } catch (e) {
    console.warn("[waveDetail] saving the setting failed:", e);
  }
  for (const cb of listeners) {
    try { cb(level); } catch (err) { console.warn("[waveDetail] change listener failed:", err); }
  }
  return level;
}

export function onWaveDetailChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
