// Versions of a song (#804): make, rename, delete and open them, and the
// Extract button on a song that is already separated.
//
// A version is a named choice of stems with its own saved mix, over the one
// set of stem files the song has (app/core/versions.py, versionScope.js).
// The server keeps the list and which version opens with the song; the mix
// and layout of each mode are the page's own records, under the version's
// scope. Nothing here ever deletes or copies a stem file.
//
// Announces "stemdeck:versions-changed" ({ jobId }) whenever a song's list or
// its open version changes, for the library rows and the Stems popover.

import { currentJobId } from "./state.js";
import { storeGet, storeSetMany } from "./utils.js";
import { readSavedMix, getMixMode, mixKey } from "./mixer.js";
import { laneLabel } from "./constants.js";
import { t } from "./i18n.js";
import {
  BASE_STEMS, baseLanes, choiceKey, laneNames, LANE_MODES, mergeChoice, STEM_MODES, serializeChoice,
  stemsReasonKey,
} from "./partChoice.js";
import { isNativePart } from "./stemParts.js";
import {
  activeVersionId, nextVersionNumber, setSongVersions, songVersions, versionWithStems,
} from "./versionScope.js";
import { freezeVoiceInVersions, layoutBlockedReason, layoutState, runVocalSplit, showOpenedVersion } from "./modeStems.js";
import { reloadKeepingPlace } from "./reloadPlace.js";
import { splitFailedText } from "./vocalSplitState.js";
import { openTrackInStudio } from "./catalog.js";
import { ONLINE_SOURCES_OFF, responseErrorMessage } from "./errorReason.js";
import { isOnlineSourcesRefusal, setOnlineSourcesState } from "./onlineSources.js";

function announce(jobId) {
  document.dispatchEvent(new CustomEvent("stemdeck:versions-changed", { detail: { jobId } }));
}

/** Take what the server says of a song's versions (a job state, or a
 * versions endpoint's answer). */
export function applyServerVersions(jobId, versions, active) {
  if (!jobId || !Array.isArray(versions)) return;
  setSongVersions(jobId, versions, active);
  announce(jobId);
}

async function api(path, init) {
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // The server's code first, translated (errorReason.js), then its words.
    const err = new Error(responseErrorMessage(res, data));
    err.status = res.status;
    err.code = typeof data?.code === "string" ? data.code : null;
    // A fill of a link with no kept file fetches it again, which waits for
    // online sources (#1089): the page's copy follows the server.
    if (isOnlineSourcesRefusal(data)) setOnlineSourcesState(false);
    throw err;
  }
  return data;
}

const jsonInit = (method, body) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body ?? {}),
});

const base = (jobId) => `/api/jobs/${encodeURIComponent(jobId)}/versions`;

/** What a version is called: its name, else "Version N" by its place. */
export function versionLabel(version, index) {
  return version?.name || t("versions.unnamed", { n: index + 1 });
}

/** The stems a version shows, as a short line ("Vocals, Drums, Bass"). */
export function versionStemsText(stems) {
  const list = BASE_STEMS.filter((n) => (stems || []).includes(n));
  if (!list.length || list.length === BASE_STEMS.length) return t("versions.allStems");
  return list.map(laneLabel).join(", ");
}

/**
 * Make a version of `jobId` showing `lanes` and open it. `voice` ("split"
 * or "combined") is written for the modes that choose lanes; `copyMix`
 * starts it from the mix of the version open now, in every mode, else from
 * the defaults. `filesChanged`: stems were just separated for it (openVersion).
 * A version's stems on the server are base stems: a DeFormer part in `lanes`
 * asks for its parent, and the parts picked are written as the lanes of the
 * modes that choose lanes, so the version shows them (the others muted).
 * Resolves the new version.
 */
export async function createVersion(jobId, { name = null, lanes, voice = null, copyMix = false, filesChanged = false } = {}) {
  const from = activeVersionId(jobId);
  const stems = baseLanes(lanes);
  const picked = laneNames(lanes);
  const withParts = picked.some(isNativePart);
  const mixes = {};
  if (copyMix) {
    for (const mode of STEM_MODES) mixes[mode] = await readSavedMix(jobId, mode, from);
  }
  const data = await api(base(jobId), jsonInit("POST", { name, stems, select: false }));
  const vid = data.version.id;
  // Its records are written before it is chosen, so it opens with them. One
  // write for all of them: each desktop store write saves the whole file.
  const records = {};
  for (const [mode, mix] of Object.entries(mixes)) {
    if (mix) records[mixKey(jobId, mode, vid)] = mix;
  }
  if (voice || withParts) {
    const choice = { ...(voice ? { voice } : {}), ...(withParts ? { lanes: picked } : {}) };
    for (const mode of LANE_MODES) records[choiceKey(jobId, mode, vid)] = serializeChoice(choice);
  }
  await storeSetMany(records);
  applyServerVersions(jobId, data.versions, data.active_version);
  await openVersion(jobId, vid, filesChanged);
  return data.version;
}

/** Rename a version. Resolves "" when done, else the server's reason. */
export async function renameVersion(jobId, versionId, name) {
  try {
    const data = await api(`${base(jobId)}/${encodeURIComponent(versionId)}`, jsonInit("PATCH", { name }));
    applyServerVersions(jobId, data.versions, data.active_version);
    return "";
  } catch (err) {
    console.warn("[versions] rename failed:", err);
    return err.message || "failed";
  }
}

/**
 * Delete a version: its saved mix and layout go, the song's stems stay (every
 * version shares them). The last version is never deleted. When it was the
 * open one, the song opens the version the server opens now.
 */
export async function deleteVersion(jobId, versionId) {
  const wasOpen = activeVersionId(jobId) === versionId;
  let data;
  try {
    data = await api(`${base(jobId)}/${encodeURIComponent(versionId)}`, { method: "DELETE" });
  } catch (err) {
    console.warn("[versions] delete failed:", err);
    return err.message || "failed";
  }
  // Its records go in one write: each desktop store write saves the whole
  // file. storeSetMany logs a failed write itself; the catch is for a key
  // that cannot be built (mixKey, choiceKey), so the list still updates.
  try {
    const cleared = {};
    for (const mode of STEM_MODES) {
      cleared[mixKey(jobId, mode, versionId)] = null;
      cleared[choiceKey(jobId, mode, versionId)] = null;
    }
    await storeSetMany(cleared);
  } catch (err) {
    console.warn("[versions] clearing a deleted version's records failed:", err);
  }
  applyServerVersions(jobId, data.versions, data.active_version);
  if (wasOpen && jobId === currentJobId) await showOpenedVersion(jobId);
  return "";
}

/**
 * Open version `versionId` of `jobId`: it becomes the one that opens with the
 * song, and the song loads with its lanes and its mix. A song already open
 * keeps its place, and reloads only when the version shows other lanes or
 * `filesChanged` (stems were separated for it): with the same lanes only the
 * mix changes (modeStems.js showOpenedVersion).
 */
export async function openVersion(jobId, versionId, filesChanged = false) {
  const open = jobId === currentJobId;
  if (open && activeVersionId(jobId) === versionId) return;
  const data = await api(`${base(jobId)}/${encodeURIComponent(versionId)}/select`, { method: "POST" });
  // A change made a moment ago in the version being left is written to its
  // own record first: readSavedMix flushes it.
  if (open) await readSavedMix(jobId, getMixMode());
  applyServerVersions(jobId, data.versions, data.active_version);
  if (open) await showOpenedVersion(jobId, filesChanged);
  else await openTrackInStudio(jobId);
}

/**
 * The Extract button on an open song that is already separated: nothing is
 * separated over again. The chips become a version of the song: the one that
 * already shows exactly them is opened, or a new one is made. A stem the song
 * has no file for is separated first, with the settings the song was
 * separated with (POST fill-stems), and Lead + Backing is split when asked
 * for and missing. `stems`: the chips; `voice`: "split" or "combined".
 * Resolves { handled, text }: not handled when no song is open or no chip is
 * on; `text` is what the button says happened. `onBusy(text)` is told when
 * something is being separated, which can take minutes. `expectJobId`: the
 * song meant, waited for (at most 15 seconds) when it is still loading.
 */
export async function extractAsVersion(stems, voice, onBusy = () => {}, expectJobId = null) {
  const until = Date.now() + 15000;
  while (expectJobId && layoutState().jobId !== expectJobId && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const state = layoutState();
  const jobId = state.jobId;
  if (!jobId || jobId !== currentJobId || (expectJobId && jobId !== expectJobId)) return { handled: false };
  // A take recording or a Streamer take open keeps the lanes it began with.
  const why = layoutBlockedReason();
  if (why) return { handled: true, text: t(stemsReasonKey(why)) };
  // The chips may hold DeFormer parts: a version's stems are their parents,
  // and the parts picked become its lanes (createVersion).
  const lanes = baseLanes(stems);
  if (!lanes.length) return { handled: false };
  const present = new Set(state.present);
  const splitDone = present.has("lead_vocals") && present.has("backing_vocals");
  const wantSplit = lanes.includes("vocals") && voice === "split";
  const versions = songVersions(jobId);
  const same = versionWithStems(versions, lanes);
  if (same && same.id === activeVersionId(jobId) && (!wantSplit || splitDone)) {
    return { handled: true, text: t("versions.alreadyOpen") };
  }
  try {
    const missing = lanes.filter((n) => !present.has(n) && !(n === "vocals" && splitDone));
    if (missing.length) {
      onBusy(t("versions.extractingMissing", { names: missing.map(laneLabel).join(", ") }));
      await api(`/api/jobs/${encodeURIComponent(jobId)}/fill-stems`, jsonInit("POST", { stems: lanes }));
    }
    if (wantSplit && !splitDone) {
      onBusy(t("stems.splitRunning"));
      // Only the version asking for the pair shows it: every mode of the
      // others with no voice of its own stays at one Vocals lane.
      await freezeVoiceInVersions(jobId, versions.map((v) => v.id));
      const [ok, reason] = await runVocalSplit(jobId);
      // Why it did not work (#832), not only that it did not.
      if (!ok) return { handled: true, text: splitFailedText(reason) };
      // The version these chips match asked for the pair: it shows it.
      if (same) {
        const choices = {};
        for (const mode of LANE_MODES) {
          const key = choiceKey(jobId, mode, same.id);
          choices[key] = serializeChoice(mergeChoice(await storeGet(key, null), { voice: "split" }));
        }
        await storeSetMany(choices);
      }
    }
    // New stems on disk are new lanes the open song has not loaded.
    const filesChanged = missing.length > 0 || (wantSplit && !splitDone);
    if (same) {
      // Already open, with new stems on disk: it reloads to show them.
      if (same.id === activeVersionId(jobId)) reloadKeepingPlace(jobId);
      else await openVersion(jobId, same.id, filesChanged);
      return { handled: true, text: t("versions.opened", { name: versionLabel(same, versions.indexOf(same)) }) };
    }
    const name = t("versions.unnamed", { n: nextVersionNumber(versions) });
    await createVersion(jobId, { name, lanes: [...lanes, ...(stems || []).filter(isNativePart)], voice: wantSplit ? "split" : null, filesChanged });
    return { handled: true, text: t("versions.created", { name }) };
  } catch (err) {
    console.warn("[versions] extract as a version failed:", err);
    // Refused because online sources are off: say that, and where to turn
    // them on, rather than that the extraction failed.
    if (err?.code === ONLINE_SOURCES_OFF) return { handled: true, text: err.message };
    return { handled: true, text: t("versions.extractFailed") };
  }
}
