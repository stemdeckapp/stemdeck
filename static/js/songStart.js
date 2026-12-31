// "Skip silence at the start" (#1422): the preference, and where the open
// song's first sound is. The decision of where Play begins is songStartMath.js;
// the audio is never changed.

import { storeGet, storeSet } from "./utils.js";
import { currentJobId, skipSilence, setSkipSilence, setSongStartSec } from "./state.js";
import { cleanStart } from "./songStartMath.js";

const _KEY = "stemdeck:skip-silence";
const _FETCH_TIMEOUT_MS = 5000;

// Settles once the saved choice has been read, so a song that opens before it
// is read still asks for its start.
let _ready = Promise.resolve();

/** Read the saved choice. Call once at start-up. */
export function initSongStart() {
  _ready = storeGet(_KEY, false).then((v) => {
    setSkipSilence(v === true);
    return refreshSongStart();
  }).catch((e) => console.warn("[songStart] could not read the skip-silence setting:", e));
  return _ready;
}

/**
 * Ask the server where the open song's first sound is. Only asks while the
 * option is on, and any failure reads as "nothing to skip": the option can
 * cost a song its skip, never its playback.
 */
export async function refreshSongStart() {
  const jobId = currentJobId;
  setSongStartSec(0);
  if (!jobId || !skipSilence) return;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), _FETCH_TIMEOUT_MS);
  try {
    const r = await fetch(`/api/jobs/${jobId}/start-offset`, { signal: ac.signal });
    if (!r.ok) return;
    const body = await r.json();
    // The person may have opened another song, or turned the option off, while
    // this was on its way.
    if (currentJobId !== jobId || !skipSilence) return;
    setSongStartSec(cleanStart(body?.start_sec, 0));
  } catch (e) {
    console.warn("[songStart] could not read where the song starts:", e);
  } finally {
    clearTimeout(timer);
  }
}

/** A song has just opened: forget the last one's start and look for this one's. */
export function songOpened() {
  setSongStartSec(0);
  _ready.then(() => refreshSongStart());
}

/** The Settings switch. */
export function chooseSkipSilence(on) {
  setSkipSilence(on);
  storeSet(_KEY, skipSilence).catch((e) => console.warn("[songStart] could not save the skip-silence setting:", e));
  return refreshSongStart();
}
