// catalog.js — library panel: folders, tracks, collapse, drag-and-drop
import { setCurrentTitle, triggerDownload, wireUpAudio } from "./player.js";
import { openTrackRename, renameIconSvg, requestTrackTitle } from "./trackRename.js";
import { prepareLayout, shownTracks } from "./modeStems.js";
import { applyServerVersions, deleteVersion, openVersion, versionLabel, versionStemsText } from "./versions.js";
import { activeVersionId, songVersions } from "./versionScope.js";
import { initSections } from "./sections.js";
import { initTimelineTags } from "./timelineTags.js";
import { audioEngine, bpmChip, foregroundJobId, keyChip, multitrack, selectedStems, skipSilence, titleEl } from "./state.js";
import { chooseSkipSilence } from "./songStart.js";
import { trackFormat, formatIconSvg, paintNowPlayingArt } from "./formatIcon.js";
import { formatKey } from "./keyLabel.js";
import { paintLoudnessNote, wireLoudnessNote } from "./loudnessNote.js";
import { showError, importFromUrl, detachForegroundJob, reset, runVocalSplitIfWanted, followVocalSplit } from "./job.js";
import { JOB_BUSY, ONLINE_SOURCES_OFF_CAUSE, RESTART_REQUIRED, codeMessage, importFailure, responseErrorMessage, stoppedForOnlineSources } from "./errorReason.js";
import {
  currentIds, getQueueSnapshot, isPaused, onJobSettled, onQueueChange,
  cancelQueuedJob, queueCount, queueRowStates, refreshQueue, reorderQueuedJob, runningLabel, startQueue,
  startQueueStream, stopQueuedJob,
} from "./queue.js";
import { copiesOf, copyTempo, isNestedCopy } from "./quantizeMath.js";
import { fmtTime, isReimportableSource, storeGet, storeSet, storeIsUnavailable, noteStoreUnavailable, usesDesktopStore } from "./utils.js";
import { addedAt, compareOldestFirst } from "./shared/jobs.js";
import { showTrackNote, takeStemsFromJob } from "./capture/takeLanes.js";
import { inLibraryList, libraryDeleteTrackId } from "./libraryDeleteKey.js";
import { notifyFailure, setReleasePending, dismissFailuresByJobId, dismissFailuresByKind } from "./notifications.js";
// Aliased (not the bare "t") -- this file already uses "t"/"tr" as local
// variable names for track objects and table rows in several scopes.
import { wireVideoEncoderSetting } from "./videoEncoderSettings.js";
import { SETTINGS_ANSWER_EVENT, SETTINGS_APPLIED_EVENT, wireSeparationSettings } from "./separationSettings.js";
import { wireTranscriptionSettings } from "./transcriptionSettings.js";
import { ENGINES, MIDI_LANES } from "./laneMidiView.js";
import { wireModelsSettings } from "./modelsSettings.js";
import {
  MODELS_MOVING,
  MODELS_RESTART_REQUIRED,
  isLocationAnswer,
  locationNote,
  locationSize,
  movedNote,
  refusedNote,
} from "./modelsLocationView.js";
import { wireDonateDialog } from "./donate.js";
import { isDevVersion, isNewerRelease } from "./releaseVersion.js";
import { renderReleaseNotes, showBadgeTextOnError } from "./releaseNotes.js";
import { searchSettings, countBySection, highlightParts, nextTabIndex } from "./settingsNav.js";
import { isOnlineSourcesRefusal, onlineSourcesFrom, setOnlineSourcesState } from "./onlineSources.js";
import { crashReportsAvailable, readCrashReportExample, readCrashReports, saveCrashReports } from "./crashReports.js";
import { FEATURED_ARTISTS, featuredTextKey, groupsWithout, imageShape, pickFeatured } from "./featuredArtist.js";
import { keepTabInside } from "./dialogFocus.js";
import { MAX_DETAIL } from "./waveBars.js";
import { getWaveDetail, setWaveDetail } from "./waveDetail.js";
import { t as i18nT, hasKey as i18nHasKey, plural as i18nPlural, LANGUAGES, getLanguage, setLanguage, onLanguageChange, applyTranslations, fillTranslation } from "./i18n.js";

// Escape user-supplied strings before inserting into innerHTML.
function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const STORAGE_KEY = "stemdeck.folders";
const STORAGE_VERSION = 2; // bump to wipe stale seeded data
const DELETED_JOBS_KEY = "stemdeck.deleted_jobs";

// Curated "We Recommend" partners shown in the library's supporters dialog,
// grouped into categories that render in this order. Add an entry to a group's
// `members` to feature another store/band/etc.
//
// Logos are bundled under static/img/friends/ so they render offline. An entry
// with `avatar: true` has a square profile photo, cropped to a circle; without
// it the image is treated as a transparent wordmark and letterboxed into the
// same slot. An entry with no `logo` at all falls back to an initial badge.
//
// `labelKey` and `roleKey` are i18n keys rather than literals: the rendered
// nodes carry them as data-i18n, so setLanguage()'s applyTranslations(document)
// pass re-resolves the text without the dialog having to be rebuilt.
//
// Links open externally via the document-level a[target="_blank"] handler in
// main.js (click plus auxclick; Tauri open_url on desktop).
//
// The featured artist shown above the grid is chosen in featuredArtist.js
// (FEATURED_ARTISTS), by the name of one of these members.
const FRIEND_GROUPS = [
  {
    labelKey: "friends.cat.artists",
    members: [
      {
        name: "Joao Gaspar",
        roleKey: "friends.role.joaoGaspar",
        url: "https://www.instagram.com/jay_glaspar",
        logo: "/img/friends/joao-gaspar.jpg",
        avatar: true,
      },
      {
        name: "More Notes Less Talk",
        roleKey: "friends.role.moreNotesLessTalk",
        url: "https://www.youtube.com/@morenoteslesstalk",
      },
      {
        name: "Analog4Lyfe",
        roleKey: "friends.role.analog4lyfe",
        url: "https://www.instagram.com/analog4lyfe",
        logo: "/img/friends/analog4lyfe.jpg",
        avatar: true,
      },
      {
        name: "Dead röses",
        roleKey: "friends.role.deadRoses",
        url: "https://www.instagram.com/dead_rosesband",
        logo: "/img/friends/dead-roses.jpg",
        avatar: true,
      },
      {
        name: "GOATWOLF",
        isNew: true,
        roleKey: "friends.role.goatwolf",
        url: "https://www.instagram.com/prodbygoatwolf/",
        logo: "/img/friends/goatwolf.jpg",
        avatar: true,
      },
      {
        name: "Mines",
        isNew: true,
        roleKey: "friends.role.mines",
        links: [
          { label: "Instagram", url: "https://www.instagram.com/minesbanduk" },
          { label: "Spotify", url: "https://open.spotify.com/artist/1qwuQbIn7mbhX332OgHpF7" },
          { label: "YouTube", url: "https://www.youtube.com/@minesbanduk" },
        ],
        logo: "/img/friends/mines.jpg",
        avatar: true,
      },
      {
        name: "The Designer of Things",
        roleKey: "friends.role.designerOfThings",
        links: [
          { label: "Website", url: "https://thedesignerofthings.com" },
          { label: "Instagram", url: "https://www.instagram.com/thedesignerofthings/" },
        ],
        logo: "/img/friends/designer-of-things.jpg",
        avatar: true,
      },
      {
        name: "Sassy",
        roleKey: "friends.role.sassy",
        url: "https://www.instagram.com/sassysingz/",
        logo: "/img/friends/sassy.jpg",
        avatar: true,
      },
      {
        name: "Killah Trakz",
        roleKey: "friends.role.killahTrakz",
        links: [
          { label: "Instagram", url: "https://www.instagram.com/killahtrakz/" },
          { label: "Spotify", url: "https://open.spotify.com/artist/6nePYOqT4E7D4C48twPtKk" },
          { label: "Apple Music", url: "https://music.apple.com/us/artist/killah-trakz/371296633" },
        ],
        logo: "/img/friends/killah-trakz.jpg",
        avatar: true,
      },
      {
        name: "NIHIL",
        roleKey: "friends.role.nihil",
        links: [
          { label: "Instagram", url: "https://www.instagram.com/somosnihil/" },
          { label: "Spotify", url: "https://open.spotify.com/artist/1OeKplJxFNM6JHrWeo2SaV" },
        ],
        logo: "/img/friends/nihil.jpg",
        avatar: true,
      },
      {
        name: "Adrianna Claro",
        roleKey: "friends.role.adriannaClaro",
        logo: "/img/friends/adrianna-claro.webp",
        avatar: true,
        links: [
          { label: "Spotify", url: "https://open.spotify.com/album/10fZ48iJhIe3lWcXSMUlFG" },
          { label: "Apple Music", url: "https://music.apple.com/us/album/happy/1592026727?i=1592026728" },
        ],
      },
      {
        name: "Tiziano Alimonti",
        roleKey: "friends.role.tizianoAlimonti",
        links: [
          { label: "Instagram", url: "https://www.instagram.com/lion_brutus/" },
          { label: "Website", url: "https://www.tizianoalimonti.com/en/" },
        ],
        logo: "/img/friends/tiziano-alimonti.jpg",
        avatar: true,
      },
      {
        name: "Hold Me Tight",
        isNew: true,
        roleKey: "friends.role.holdMeTight",
        links: [
          { label: "Instagram", url: "https://www.instagram.com/holdmetightband" },
          { label: "Spotify", url: "https://open.spotify.com/artist/393hXDE11Rqi6q49x8KwXO" },
        ],
        logo: "/img/friends/hold-me-tight.jpg",
        avatar: true,
      },
    ],
  },
  {
    labelKey: "friends.cat.builders",
    members: [
      {
        name: "Dlima Guitars",
        roleKey: "friends.role.dlimaGuitars",
        url: "https://www.instagram.com/dlimaguitars",
        logo: "/img/friends/dlima-guitars-ig.jpg",
        avatar: true,
      },
      {
        name: "Lisbon Guitar Works",
        roleKey: "friends.role.lisbonGuitarWorks",
        url: "https://dlimaguitars.com",
        logo: "/img/friends/lisbon-guitar-works.webp",
      },
      {
        name: "Kris Luthier",
        roleKey: "friends.role.krisLuthier",
        url: "https://www.instagram.com/krisluthier",
        logo: "/img/friends/kris-luthier.jpg",
        avatar: true,
      },
    ],
  },
  {
    labelKey: "friends.cat.karaoke",
    members: [
      {
        name: "Beltr",
        roleKey: "friends.role.beltr",
        url: "https://beltr.app/",
        logo: "/img/friends/beltr.jpg",
        avatar: true,
      },
      {
        name: "Seratone",
        roleKey: "friends.role.seratone",
        url: "https://seratone.audio/",
        logo: "/img/friends/seratone.jpg",
        avatar: true,
      },
    ],
  },
  {
    labelKey: "friends.cat.media",
    members: [
      {
        name: "slashCAM",
        roleKey: "friends.role.slashcam",
        url: "https://www.instagram.com/slashcam.de",
        logo: "/img/friends/slashcam.webp",
      },
      {
        name: "r/bass",
        roleKey: "friends.role.rbass",
        url: "https://www.reddit.com/r/Bass/",
      },
      {
        name: "Not Another Audio Podcast",
        roleKey: "friends.role.notAnotherAudioPodcast",
        url: "https://directory.libsyn.com/shows/view/id/20f5a1e3-6fea-4d41-8cdf-451ce6fc6cda",
        logo: "/img/friends/not-another-audio-podcast.jpg",
        avatar: true,
      },
    ],
  },
  {
    labelKey: "friends.cat.writers",
    members: [
      {
        name: "Alexandre Borges",
        roleKey: "friends.role.alexandreBorges",
        url: "https://www.instagram.com/alexgram_b/",
        logo: "/img/friends/alexandre-borges.jpg",
        avatar: true,
      },
    ],
  },
];

// Instagram glyph (Simple Icons), shown under tiles that link to Instagram.
const IG_ICON_PATH =
  "M12 2.163c3.204 0 3.584.012 4.85.07 3.252.148 4.771 1.691 4.919 4.919.058 1.265.069 1.645.069 4.849 0 3.205-.012 3.584-.069 4.849-.149 3.225-1.664 4.771-4.919 4.919-1.266.058-1.644.07-4.85.07-3.204 0-3.584-.012-4.849-.07-3.26-.149-4.771-1.699-4.919-4.92-.058-1.265-.07-1.644-.07-4.849 0-3.204.013-3.583.07-4.849.149-3.227 1.664-4.771 4.919-4.919 1.266-.057 1.645-.069 4.849-.069zm0-2.163c-3.259 0-3.667.014-4.947.072-4.358.2-6.78 2.618-6.98 6.98-.059 1.281-.073 1.689-.073 4.948 0 3.259.014 3.668.072 4.948.2 4.358 2.618 6.78 6.98 6.98 1.281.058 1.689.072 4.948.072 3.259 0 3.668-.014 4.948-.072 4.354-.2 6.782-2.618 6.979-6.98.059-1.28.073-1.689.073-4.948 0-3.259-.014-3.667-.072-4.947-.196-4.354-2.617-6.78-6.979-6.98-1.281-.059-1.69-.073-4.949-.073zm0 5.838c-3.403 0-6.162 2.759-6.162 6.162s2.759 6.163 6.162 6.163 6.162-2.759 6.162-6.163c0-3.403-2.759-6.162-6.162-6.162zm0 10.162c-2.209 0-4-1.79-4-4 0-2.209 1.791-4 4-4s4 1.791 4 4c0 2.21-1.791 4-4 4zm6.406-11.845c-.796 0-1.441.645-1.441 1.44s.645 1.44 1.441 1.44c.795 0 1.439-.645 1.439-1.44s-.644-1.44-1.439-1.44z";

// Generic link glyph (Feather "link"), shown on cards that do not link to
// Instagram. Stroked rather than filled, so it needs its own CSS class.
const LINK_ICON_PATHS = [
  "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
  "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
];

const SVGNS = "http://www.w3.org/2000/svg";

let folders = [];
let tracks = {};
// initCatalog reads the library from the store at the end of the start, but
// its controls are wired before that (wireCatalogControls), so a press in the
// first moments is not lost (#1010). Until it has loaded, render() draws
// nothing (an empty library would offer New folder and Empty Trash over the
// real one), and Settings waits for it (libraryReady). A read that fails ends
// the wait too, with the error shown, so nothing waits forever.
let libraryLoaded = false;
let markLibraryLoaded;
const libraryReady = new Promise((resolve) => { markLibraryLoaded = resolve; });
let _deletedJobIds = new Set();
let _currentTrackId = null;
// The open track's tags as the last render() saw them. See setCurrentTrack().
let _loadTrackToken = 0;
// Imports submitted from the form, mapped to the load token at that moment. A
// finished one opens in the studio only if nothing has been opened since (#747).
const _autoOpenTokens = new Map();
let catalogView = "library";
let catalogSearchQuery = "";
// Rows picked in the Trash with a click, Ctrl or Shift. A hold on one of them
// restores them all. The anchor is where the next Shift+click range starts.
const _trashSelection = new Set();
let _trashAnchor = null;
// How long a Trash row has to be held to restore it. daw.css reads it through
// --hold-ms, so the fill and the timer cannot drift apart.
const TRASH_HOLD_MS = 1000;

// ─── Persistence ───

const TRASH_ID = "trash";
// The default landing folder for unorganized tracks — protected from deletion.
const UNSORTED_ID = "f-unsorted";
const PROCESSING_STATUSES = new Set(["queued", "downloading", "analyzing", "separating", "processing"]);

// One trash can for every "throw this away" button: the library rows and the
// queue rows (#748), so the queue's cancel reads as the same action.
const TRASH_ICON_SVG = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <polyline points="3 6 5 6 21 6"></polyline>
        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>
      </svg>`;
const FOLDER_COLORS = ["#d8a84a", "#e85f6f", "#64c86f", "#4f9de8", "#a985f4"];
const DEFAULT_FOLDER_COLOR = FOLDER_COLORS[0];
// What a library row carries when dragged: the track id. Karaoke Mode's queue
// takes it too (karaoke/karaokeQueue.js).
export const TRACK_DRAG_TYPE = "application/x-stemdeck-track";
const FOLDER_DRAG_TYPE = "application/x-stemdeck-folder";

function getDeletedJobIds() {
  return _deletedJobIds;
}

async function markJobsDeleted(ids) {
  for (const id of ids) _deletedJobIds.add(id);
  // Awaited by callers before they purge. Fire-and-forget meant that quitting
  // soon after clearing the bin -- or one failed store write -- left no
  // tombstone, and syncWithServer re-imported everything on the next launch
  // (#521). The backend keeps its own deletion record now, so this is a second
  // line of defence rather than the only one, but it still has to be written
  // before the tracks are dropped from the local index.
  // storeSet never throws; false is a write that failed (#1023). Only the
  // desktop store's answer can stop the purge. In a browser the record is in
  // localStorage, a copy beside the backend's own deletion record, and a full
  // localStorage never stopped the Trash from being emptied: it still does
  // not (the failed write is logged by storeSet).
  const saved = await storeSet(DELETED_JOBS_KEY, [..._deletedJobIds]);
  return saved || !usesDesktopStore();
}

function normalizeFolderColor(color) {
  return FOLDER_COLORS.includes(color) ? color : DEFAULT_FOLDER_COLOR;
}

function makeFolder({ id = `f-${Date.now()}`, name = i18nT("library.newFolder"), collapsed = false, items = [], parentId = null } = {}) {
  return { id, name, collapsed, items, color: DEFAULT_FOLDER_COLOR, parentId: parentId ?? null };
}

function ensureTrash() {
  if (!folders.find((f) => f.id === TRASH_ID)) {
    folders.push({ id: TRASH_ID, name: "Trash", collapsed: true, items: [] });
  }
}

function getTrashFolder() {
  ensureTrash();
  return folders.find((f) => f.id === TRASH_ID);
}

function removeTrackFromFolders(trackId) {
  for (const folder of folders) {
    folder.items = folder.items.filter((id) => id !== trackId);
  }
}

function normalizeSource(value) {
  const s = String(value || "").trim();
  if (!s) return s;
  // Normalize YouTube URLs to the bare video ID so that youtu.be/xxx,
  // youtube.com/watch?v=xxx, and variants with &t= / ?si= all match.
  const yt = s.match(/(?:youtu\.be\/|[?&]v=)([a-zA-Z0-9_-]{11})/);
  if (yt) return `yt:${yt[1]}`;
  return s;
}

function normalizeSearch(value) {
  return String(value || "").trim().toLowerCase();
}

function trackMatchesSearch(track) {
  const q = normalizeSearch(catalogSearchQuery);
  if (!q) return true;
  if (q.startsWith("#")) {
    const tag = q.slice(1);
    if (!tag) return true;
    return (track?.tags ?? []).some((t) => String(t).toLowerCase().includes(tag));
  }
  // Not `channel`: it was a stored status label, not something a person would
  // search by, and old tracks still carry it (#656).
  return [
    track?.title,
    // A renamed track is still found by the name it was imported with.
    track?.originalTitle,
    track?.sourceUrl,
    ...(track?.stems || []),
    ...(track?.tags || []),
  ].some((value) => String(value || "").toLowerCase().includes(q));
}

function findTrackBySource(sourceUrl, exceptId) {
  const source = normalizeSource(sourceUrl);
  if (!source) return null;
  for (const [id, track] of Object.entries(tracks)) {
    if (id === exceptId) continue;
    if (normalizeSource(track.sourceUrl) === source) return id;
  }
  return null;
}

/**
 * The finished library song `sourceUrl` is the link of, or null: the one an
 * Extract of that link adds a version to instead of replacing (#804). One in
 * the Trash is never it.
 */
export function findDoneTrackBySource(sourceUrl) {
  const id = findTrackBySource(sourceUrl, null);
  if (!id || tracks[id]?.status !== "done" || getTrashFolder()?.items.includes(id)) return null;
  return id;
}

function replaceTrackId(oldId, newId) {
  if (!oldId || !newId || oldId === newId || !tracks[oldId]) return;
  tracks[newId] = { ...tracks[oldId], ...(tracks[newId] || {}), id: newId };
  delete tracks[oldId];
  for (const folder of folders) {
    folder.items = folder.items.map((id) => (id === oldId ? newId : id));
    folder.items = [...new Set(folder.items)];
  }
  if (_currentTrackId === oldId) _currentTrackId = newId;
}

/**
 * Empty the studio when the song in it leaves the library (#1072).
 *
 * Trashing or deleting a song used to forget it in the list only: the mixer,
 * the audio engine and the now-playing card kept showing it. reset() is what
 * opening an empty studio already does, and it also closes the import stream
 * when the song was still importing.
 *
 * The composer goes back to "nothing to act on", the state loadTrackIntoStudio
 * gives a song that is neither importable nor re-splittable. Opening a
 * link-sourced song put its link in the box and lifted `required`, so leaving
 * them meant Extract stems imported the trashed song again. A link typed in
 * since is the person's own and stays: only the song's own link is cleared.
 */
function unloadIfOpen(trackId) {
  if (!trackId || _currentTrackId !== trackId) return;
  const sourceUrl = tracks[trackId]?.sourceUrl;
  _currentTrackId = null;
  reset();
  setResplitTarget(null);
  const urlInput = document.getElementById("url");
  if (urlInput) {
    if (sourceUrl && urlInput.value.trim() === sourceUrl) urlInput.value = "";
    urlInput.setAttribute("required", "");
  }
}

/**
 * Sent on `document` when a song goes to the Trash, with `detail.id` its
 * track id, at the moment the studio empties for it (trackTrashed). The
 * studio is not the only player: DJ Mode's decks and Queue (djDecks.js)
 * take the song off on it, and do not import catalog.js's state to do so.
 */
export const TRACK_TRASHED_EVENT = "tracktrashed";

/**
 * A song went to the Trash (it is in the Trash folder by now): the studio
 * empties if it holds it, and every other player is told. One place, so
 * the studio and DJ Mode react to the same moments, a song trashed on its
 * own or with the folder it was in.
 */
function trackTrashed(trackId) {
  unloadIfOpen(trackId);
  document.dispatchEvent(new CustomEvent(TRACK_TRASHED_EVENT, { detail: { id: trackId } }));
}

/**
 * Whether a load of `trackId` begun under `token` must stop: another song was
 * opened since, or this one went to the Trash while it loaded (#1072).
 * Trashing does not move the token, so without the second check a song
 * trashed mid-load still opened, or was wired into the studio unloadIfOpen
 * had just emptied.
 */
function loadSuperseded(token, trackId) {
  return token !== _loadTrackToken || getTrashFolder().items.includes(trackId);
}

function purgeTrash() {
  const trash = folders.find((f) => f.id === TRASH_ID);
  if (!trash?.items.length) return false;
  const trashIds = new Set(trash.items);
  for (const id of trashIds) delete tracks[id];
  for (const folder of folders) {
    folder.items = folder.items.filter((id) => !trashIds.has(id));
  }
  trash.items = [];
  // Catches a job that errored after its track was trashed but before this
  // permanent delete — moveTrackToTrash's own dismiss already fired earlier
  // and can't have caught a failure that didn't exist yet (#401).
  for (const id of trashIds) dismissFailuresByJobId(id);
  return true;
}

async function loadState() {
  let changed = false;
  try {
    const data = await storeGet(STORAGE_KEY, null);
    if (data) {
      if ((data.v ?? 1) >= STORAGE_VERSION) {
        folders = data.folders ?? [];
        tracks = data.tracks ?? {};
        // Migrate old timestamp-based "Unsorted" folder to reserved ID.
        const oldUnsorted = folders.find((f) => f.id !== TRASH_ID && f.name === "Unsorted" && f.id !== "f-unsorted");
        if (oldUnsorted) { oldUnsorted.id = "f-unsorted"; changed = true; }
        // Ensure all folders have parentId field.
        for (const f of folders) {
          if (!Object.prototype.hasOwnProperty.call(f, "parentId")) { f.parentId = null; changed = true; }
        }
        // Drop title-less entries left over from before metadata persistence.
        const noTitle = Object.keys(tracks).filter((id) => !tracks[id].title);
        if (noTitle.length) {
          const toRemove = new Set(noTitle);
          noTitle.forEach((id) => delete tracks[id]);
          folders.forEach((f) => { f.items = f.items.filter((id) => !toRemove.has(id)); });
          changed = true;
        }
      }
      // else: stale version → start fresh
    }
  } catch (e) { console.warn("[catalog] failed to load state:", e); }

  try {
    const arr = await storeGet(DELETED_JOBS_KEY, []);
    if (Array.isArray(arr)) _deletedJobIds = new Set(arr);
  } catch (e) { console.warn("[catalog] failed to load deleted jobs", e); }

  ensureTrash();
  for (const folder of folders) {
    if (folder.id !== TRASH_ID) {
      const nextColor = normalizeFolderColor(folder.color);
      if (folder.color !== nextColor) {
        folder.color = nextColor;
        changed = true;
      }
    }
  }
  // Remove trash refs whose track data is missing (orphaned), but don't auto-empty.
  const trashFolder = folders.find((f) => f.id === TRASH_ID);
  if (trashFolder) {
    const before = trashFolder.items.length;
    trashFolder.items = trashFolder.items.filter((id) => tracks[id]);
    if (trashFolder.items.length !== before) changed = true;
  }
  if (changed) saveState();
}

function saveState() {
  ensureTrash();
  storeSet(STORAGE_KEY, { v: STORAGE_VERSION, folders, tracks }).catch((e) =>
    console.warn("[catalog] failed to save state:", e)
  );
}

// ─── Track management ───

/**
 * A job's audio_tags as the library keeps them (#699): artist, title and album
 * as they are, and embedded lyrics reduced to `hasLyrics: true`. The lyrics run
 * to 20,000 characters and the library store is rewritten whole on every
 * change to any track, so they stay on the server; the Lyrics tab fetches them
 * once, into a store entry of its own, the first time it needs them.
 */
export function libraryAudioTags(tags) {
  if (!tags || typeof tags !== "object") return null;
  const { lyrics, ...rest } = tags;
  return lyrics ? { ...rest, hasLyrics: true } : rest;
}

/**
 * The band a job's state carries (#699), found by the server while the job
 * ran, as the library keeps a band: { id, name, englishName } with id a
 * Wikidata item. Null for anything else, so a malformed answer never reaches
 * the artist box.
 */
export function libraryArtist(artist) {
  if (!artist || typeof artist !== "object" || !/^Q\d+$/.test(String(artist.id || ""))) return null;
  return { id: artist.id, name: String(artist.name || ""), englishName: String(artist.englishName || "") };
}

const WORK_KINDS = new Set(["musical", "film", "tv", "other"]);

/**
 * The work a job's state carries: the musical, film or series a soundtrack
 * or cast recording is from, found by the server while the job ran
 * (app/pipeline/work_lookup.py). { id, kind, name, englishName } with id a
 * Wikidata item, or null for anything else.
 */
export function libraryWork(work) {
  const artist = libraryArtist(work);
  if (!artist || !WORK_KINDS.has(work.kind)) return null;
  return { ...artist, kind: work.kind };
}

/**
 * Which recording a job was identified as (app/pipeline/identify.py), as the
 * library keeps it: the names and whether it is a soundtrack, not the ids and
 * scores, since the store is rewritten whole on every change. Null when the
 * state carries none.
 */
export function libraryIdentity(identity) {
  if (!identity || typeof identity !== "object" || !identity.title) return null;
  const text = (value) => (typeof value === "string" ? value : "");
  return {
    source: text(identity.source),
    title: text(identity.title),
    artist: text(identity.artist),
    album: text(identity.album),
    // The year the album first came out, when the server knew it.
    ...(Number.isInteger(identity.year) ? { year: identity.year } : {}),
    secondaryTypes: Array.isArray(identity.secondary_types)
      ? identity.secondary_types.filter((t) => typeof t === "string").slice(0, 12)
      : [],
    // The song's other titles ("Good Day" for 좋은 날), which lyrics may be
    // filed under.
    titleAliases: Array.isArray(identity.title_aliases)
      ? identity.title_aliases.filter((t) => typeof t === "string").slice(0, 6)
      : [],
  };
}

/**
 * Add a job to the library, or update its row. A row is a job: a new job id
 * always gets a row of its own, whatever its source link or file name (#1273).
 * The source is how a person recognises a song, not its identity: two uploads
 * of one file with different stems are two jobs on the server and two rows
 * here, and one finishing must not remove the other.
 *
 * `replaces` names the row this job takes over, for the flows that really
 * bring the same song back (Sync again, Try again, a restore of an unavailable
 * song). The old row's folder, favourite and tags move to the new id and the
 * old id goes. Nothing else ever removes a row by itself.
 */
export function addTrackToLibrary(track, { replaces = null } = {}) {
  // track: { id, title, thumb, stems, status, sourceUrl }
  // A row in the Trash is left exactly where it is, even when named: it is a
  // distinct job with its own files on disk, and only the user decides when
  // those go. Evicting it dropped the catalog entry without deleting the job,
  // so syncWithServer re-adopted it on the next launch (#542).
  if (replaces && replaces !== track.id && tracks[replaces]
    && !getTrashFolder()?.items.includes(replaces)) {
    const old = tracks[replaces];
    replaceTrackId(replaces, track.id);
    // A song the user renamed keeps its name when it comes back: the new job
    // is imported under the source's name, so it is handed the old one once
    // it is done (keepRenamedTitle). A row already waiting to hand one on
    // (a failed restore tried again) carries it over in replaceTrackId.
    if (!old.renameTo && old.originalTitle && old.title) tracks[track.id].renameTo = old.title;
    // The old track is gone, so any failure notification tied to it is moot
    // now (#401).
    dismissFailuresByJobId(replaces);
  }
  const existing = tracks[track.id] || {};
  tracks[track.id] = {
    ...existing,
    ...track,
    // Until the new job has the old name, the row shows it, and the name it
    // was first imported under, rather than the import's own name.
    ...(existing.renameTo ? { title: existing.renameTo, originalTitle: existing.originalTitle ?? null } : {}),
    // A band already on the track, saved in the artist box or found before,
    // is never replaced by the one the server found (#699).
    ...(existing.artist ? { artist: existing.artist } : {}),
    // Likewise the identity and the work behind a soundtrack, once known.
    ...(existing.identity ? { identity: existing.identity } : {}),
    ...(existing.work ? { work: existing.work } : {}),
    createdAt: addedAt(track.createdAt, existing.createdAt),
    favorite: existing.favorite ?? false,
  };
  const alreadyPlaced = folders.some((folder) => folder.items.includes(track.id));
  if (!alreadyPlaced) {
    // Put into first non-trash folder or create an "Unsorted" folder.
    let target = folders.find((folder) => folder.id !== TRASH_ID);
    if (!target) {
      target = makeFolder({ id: "f-unsorted", name: i18nT("folder.unsorted") });
      folders.unshift(target);
    }
    target.items.unshift(track.id);
  }
  saveState();
  render();
  if (tracks[track.id].renameTo && tracks[track.id].status === "done") keepRenamedTitle(track.id);
}

// ─── Renaming a track ───
//
// The name lives on the server (PATCH /api/jobs/{id}/title, trackRename.js);
// the row keeps a copy, as it does of everything else. originalTitle is set
// while the track is renamed: it is the name the import gave it.

/**
 * Take the names the server kept for a track after a rename: the row, the
 * now-playing card and the file names exports get when it is the open song.
 */
export function applyServerTitle(trackId, { title, originalTitle }) {
  const track = tracks[trackId];
  if (!track || typeof title !== "string" || !title) return;
  track.title = title;
  track.originalTitle = originalTitle || null;
  delete track.renameTo;
  saveState();
  render();
  if (trackId === _currentTrackId) {
    paintNowPlayingNames(track);
    setCurrentTitle(trackId, title);
  }
}

/** The pencil on `trackId`'s row: opens the rename dialog. */
function openRenameForTrack(trackId, opener) {
  const track = tracks[trackId];
  if (!track || track.status !== "done") return;
  openTrackRename({
    jobId: trackId,
    title: track.title || "",
    originalTitle: track.originalTitle || null,
    opener,
    findOpener: () => document.querySelector(`#catalogList .cat-item[data-id="${CSS.escape(trackId)}"] .cat-rename`),
    onSaved: (saved) => applyServerTitle(trackId, saved),
  });
}

/**
 * A rename made in another window or on another device, or taken back there:
 * take the server's names for a track this side already knows. Only when a
 * rename is involved on either side (an original_title here or there), never
 * because the titles merely differ: a row's title has always been its own,
 * filled in as the import ran, and older servers say nothing of renames.
 * "in state", so a null (the rename taken back) wins. Returns whether the row
 * changed.
 */
function applyServerTitleFromState(track, state) {
  if (!("original_title" in state)) return false;
  const originalTitle = state.original_title || null;
  if (!originalTitle && !track.originalTitle) return false;
  const title = typeof state.title === "string" && state.title ? state.title : track.title;
  if (track.title === title && (track.originalTitle ?? null) === originalTitle) return false;
  track.title = title;
  track.originalTitle = originalTitle;
  if (state.job_id === _currentTrackId) {
    paintNowPlayingNames(track);
    setCurrentTitle(state.job_id, title);
  }
  return true;
}

// Tracks whose old name is being handed to their new job right now.
const _renamesInFlight = new Set();

/**
 * Hand a song brought back by a restore or a Try again (addTrackToLibrary,
 * `replaces`) the name the user had given it, once its new job is done.
 * Asked once: a refusal is said once, and the row then takes the name the
 * server has, at once, or at the next sync when the server cannot be asked.
 */
async function keepRenamedTitle(trackId) {
  const name = tracks[trackId]?.renameTo;
  if (!name || _renamesInFlight.has(trackId)) return;
  _renamesInFlight.add(trackId);
  try {
    const result = await requestTrackTitle(trackId, name);
    if (!tracks[trackId]) return;
    if (result.ok) {
      applyServerTitle(trackId, result);
      return;
    }
    showError(i18nT("track.rename.keepFailed", { title: name, message: result.message }), null, { retry: false });
    delete tracks[trackId].renameTo;
    const res = await fetch(`/api/jobs/${encodeURIComponent(trackId)}`, { cache: "no-store" }).catch(() => null);
    const state = res?.ok ? await res.json().catch(() => null) : null;
    if (state?.title && tracks[trackId]) {
      applyServerTitle(trackId, { title: state.title, originalTitle: state.original_title || null });
    } else if (tracks[trackId]) {
      // The row keeps its originalTitle, so the next sync takes the
      // server's name for it (syncWithServer).
      saveState();
    }
  } finally {
    _renamesInFlight.delete(trackId);
  }
}

/**
 * The open track, for the lyrics panel: its id, title and length in seconds,
 * or null when none is open.
 */
export function getCurrentTrackInfo() {
  const track = tracks[_currentTrackId];
  if (!track) return null;
  return {
    id: _currentTrackId,
    title: track.title || "",
    duration: Number(track.duration) || 0,
    // Where it came from and whether it is separated: the Extract button
    // changes an open, separated song's lanes instead of separating again.
    sourceUrl: track.sourceUrl || "",
    status: track.status || "",
    // What the file itself was tagged with at import, when it was: artist,
    // title, album, and lyrics if it carried them. Null for tracks imported
    // before tags were read, and for sources that had none.
    audioTags: track.audioTags || null,
    // What the track was identified as (libraryIdentity), or null.
    identity: track.identity || null,
    // The song it is a quantized copy of, or null: a copy is not quantized again.
    derivedFrom: track.derivedFrom || null,
  };
}

/**
 * What the Karaoke queue shows of a library song: { id, title, artist,
 * duration, thumb }, or null when the library has no such song (or it is in
 * the Trash or not finished: nothing to play).
 */
export function getTrackSummary(trackId) {
  const track = tracks[trackId];
  if (!track || track.status !== "done") return null;
  if (getTrashFolder()?.items.includes(trackId)) return null;
  const band = track.artist && /^Q\d+$/.test(track.artist.id) ? track.artist : null;
  return {
    id: trackId,
    title: displayTitle(track.title),
    artist: track.audioTags?.artist || band?.englishName || band?.name || "",
    duration: Number(track.duration) || 0,
    thumb: track.thumb || "",
  };
}

/**
 * The open track's models, in the job state's own words, for the lanes'
 * Model tabs (laneModelRows.js): { job_id, stem_models, stem_undo,
 * stem_reextract, vocal_split }, or null when none is open.
 */
export function getCurrentTrackModels() {
  const track = tracks[_currentTrackId];
  if (!track) return null;
  return {
    job_id: _currentTrackId,
    stem_models: track.stemModels ?? null,
    stem_undo: track.stemUndo ?? null,
    stem_reextract: track.stemReextract ?? null,
    // Whether the Lead + Backing pair exists: a Vocals re-extract sets it aside.
    vocal_split: track.vocalSplit ?? null,
  };
}

/** Open a library song in the studio, as a click on its row does. */
export function openTrackInStudio(trackId) {
  return loadTrackIntoStudio(trackId);
}

/**
 * The band saved on the open track from the artist box (#699), as
 * { id, name } with id a Wikidata item, or null when none has been saved.
 */
export function getCurrentTrackArtist() {
  const artist = tracks[_currentTrackId]?.artist;
  if (!artist || !/^Q\d+$/.test(artist.id)) return null;
  return { id: artist.id, name: String(artist.name || ""), englishName: String(artist.englishName || "") };
}

/**
 * The work the open track's song is from, when it is a soundtrack or a cast
 * recording: { id, kind, name, englishName }, or null.
 */
export function getCurrentTrackWork() {
  return libraryWork(tracks[_currentTrackId]?.work);
}

// Identities checked against a catalogue. "tags" only repeats what the file
// says, which the card and the box already read from the tags themselves.
const CONFIDENT_SOURCES = new Set(["musicbrainz", "acoustid", "lrclib"]);

function confidentIdentity(track) {
  const identity = track?.identity;
  return identity && CONFIDENT_SOURCES.has(identity.source) ? identity : null;
}

const trimmed = (value) => String(value || "").trim();

/**
 * The song the open track is, for the head of the artist box: { title,
 * credit, album, year, soundtrack }, from the identity the server confirmed,
 * else from the file's tags. Null when neither names the song. `year` is the
 * identified album's first release, so only with that album, else 0.
 */
export function getCurrentTrackSong() {
  const track = tracks[_currentTrackId];
  if (!track) return null;
  const identity = confidentIdentity(track);
  const tags = track.audioTags || {};
  const title = trimmed(identity?.title) || trimmed(tags.title);
  if (!title) return null;
  const identityAlbum = trimmed(identity?.album);
  return {
    title,
    credit: trimmed(identity?.artist) || trimmed(tags.artist),
    album: identityAlbum || trimmed(tags.album),
    year: identityAlbum && Number.isInteger(identity.year) ? identity.year : 0,
    soundtrack: Boolean(libraryWork(track.work)) || Boolean(identity?.secondaryTypes?.includes("Soundtrack")),
  };
}

/** Save a band on the open track, kept with the rest of the library. */
export function setCurrentTrackArtist(artist) {
  const track = tracks[_currentTrackId];
  if (!track || !/^Q\d+$/.test(artist?.id || "")) return false;
  track.artist = { id: artist.id, name: String(artist.name || ""), englishName: String(artist.englishName || "") };
  saveState();
  paintNowPlayingArtist(track);
  return true;
}

// Beside the title on the now-playing card (#699): the musical or film a
// soundtrack is from ("Dancing Through Life · Wicked"), since one cast
// member's name says less about the song than the show does. Otherwise the
// band saved on the track, else the artist its file was tagged with, else the
// credit of the recording the server identified. None known, and the card is
// exactly what it was before there was an artist to show. A title song
// ("The Phantom of the Opera") would name the show twice, so it names the
// performer instead.
function paintNowPlayingArtist(track) {
  const el = document.getElementById("np-artist");
  if (!el) return;
  let work = trimmed(libraryWork(track?.work)?.name);
  if (work.toLowerCase() === nowPlayingTitle(track).toLowerCase()) work = "";
  const name = trimmed(work || track?.artist?.name || track?.audioTags?.artist || confidentIdentity(track)?.artist);
  el.textContent = name;
  // The whole name on hover, since a long title can leave it clipped.
  el.title = name;
  el.hidden = !name;
}

// ─── Tags for tracks imported before they were read ───
//
// A track from before #699 has no audioTags, so the card, the artist box and
// the Lyrics tab had nothing to go on. Opening one asks the server once to
// read them now, from the upload it kept or the video's metadata, in the
// background: the track loads exactly as it would have. The answer is kept on
// the track with audioTagsChecked, null included, so a file with no tags is
// asked about once ever. A failure sets nothing, and the next session asks
// again. A 409 (the job is not finished, or the server is already reading its
// tags) is "not yet", so the next open of the track asks again. The server
// can take up to ~45s on a slow video metadata fetch, which is why nothing
// waits on this. "tracktags" then tells artistInfo.js and lyrics.js, which
// import this module and so cannot be imported back.
const _tagsAsked = new Set(); // once per track per page load
const _tagsPending = new Set();

/** Whether the open track's tags are still being asked for. */
export function isCurrentTrackTagsPending() {
  return _tagsPending.has(_currentTrackId);
}

// A track imported before the server looked for the work a soundtrack is
// from (work_lookup.py) is asked about once more, tags or not, for that and
// the identity: workChecked marks it done. An import that finished on a
// server that looks for it comes with the flag set (job.js).
async function backfillAudioTags(trackId) {
  const track = tracks[trackId];
  const tagsKnown = track?.audioTags || track?.audioTagsChecked;
  if (!track || (tagsKnown && track.workChecked) || track.status !== "done") return;
  if (_tagsAsked.has(trackId)) return;
  _tagsAsked.add(trackId);
  _tagsPending.add(trackId);
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(trackId)}/audio-tags`, { method: "POST" });
    if (res.status === 409) _tagsAsked.delete(trackId);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // Kept on the track it was asked for, even if another is open by now.
    const target = tracks[trackId];
    if (!target) return;
    if (!target.audioTags) target.audioTags = libraryAudioTags(data?.audio_tags);
    target.audioTagsChecked = true;
    // The band, when the server found it from those tags, so artistInfo.js
    // has nothing left to look up when "tracktags" reaches it.
    if (!target.artist) target.artist = libraryArtist(data?.artist);
    // And the recording and the work behind a soundtrack, when the server
    // found them. Asked once, like the tags: nothing found is an answer too.
    if (!target.identity) target.identity = libraryIdentity(data?.identity);
    if (!target.work) target.work = libraryWork(data?.work);
    target.workChecked = true;
    saveState();
    if (_currentTrackId === trackId) paintNowPlayingNames(target);
  } catch (err) {
    console.warn("[catalog] reading an older track's tags failed:", err);
  } finally {
    _tagsPending.delete(trackId);
    document.dispatchEvent(new CustomEvent("tracktags", { detail: { id: trackId } }));
  }
}

export function updateTrackStatus(trackId, status) {
  if (tracks[trackId]) {
    tracks[trackId].status = status;
    saveState();
    const statusDot = document.querySelector(`.cat-item[data-id="${trackId}"] .cat-status`);
    if (statusDot) {
      const modifier = PROCESSING_STATUSES.has(status) ? " processing" : status === "unavailable" ? " unavailable" : "";
      statusDot.className = `cat-status${modifier}`;
    }
    for (const el of document.querySelectorAll(`.cat-item[data-id="${trackId}"]`)) {
      el.classList.toggle("unavailable", status === "unavailable");
    }
    // A stopped row changes its line and gains Extract (#748), more than a dot.
    if (status === "stopped") render();
  }
}

/** How the song's Lead + Backing split went (#832): "done", "none", or
 *  "error" with its reason code. Kept on the row, so the Stems popover can
 *  say why when the song is opened again. */
export function setTrackVocalSplit(trackId, vocalSplit, reason = null) {
  const track = tracks[trackId];
  if (!track) return;
  track.vocalSplit = vocalSplit;
  track.vocalSplitReason = vocalSplit === "error" ? reason : null;
  saveState();
}

/** The row's own source, "" for a song the library does not have. */
export function trackSourceUrl(trackId) {
  return tracks[trackId]?.sourceUrl || "";
}

// A song's choice at import as the Extract chips hold it: its stems and the
// DeFormer parts it picked (the import request leaves out the parent of a
// part picked, stemParts.js requestStems).
function songChoice(track) {
  const parts = track.selectedParts || [];
  return track.selectedStems && parts.length ? [...track.selectedStems, ...parts] : track.selectedStems;
}

function stateMetadataToTrack(state, fallbackTrack) {
  return {
    ...fallbackTrack,
    // A row waiting to hand its old name to this new job (renameTo, see
    // addTrackToLibrary) keeps showing that name until the server has it.
    title: (fallbackTrack.renameTo && fallbackTrack.title) || state.title || fallbackTrack.title,
    // The import's name while the user has renamed the track. Not `??`: a
    // null from the server means the rename was taken back.
    originalTitle: !fallbackTrack.renameTo && "original_title" in state
      ? state.original_title || null
      : fallbackTrack.originalTitle ?? null,
    thumb: state.thumbnail || fallbackTrack.thumb,
    stems: state.selected_stems || fallbackTrack.stems,
    selectedStems: state.selected_stems || fallbackTrack.selectedStems,
    audioStems: state.stems || fallbackTrack.audioStems || [],
    // A DeFormer song's parts (job.parts) and the ones picked
    // (job.selected_parts): their own fields, never in audioStems, which the
    // DJ view and older readers take as the classic stems.
    audioParts: state.parts ?? fallbackTrack.audioParts ?? [],
    selectedParts: state.selected_parts ?? fallbackTrack.selectedParts ?? [],
    takes: state.takes ?? fallbackTrack.takes ?? [],
    tracks: state.tracks ?? fallbackTrack.tracks ?? [],
    duration: state.duration || fallbackTrack.duration,
    status: state.status || fallbackTrack.status,
    bpm: state.bpm ?? fallbackTrack.bpm,
    key: state.key ?? fallbackTrack.key,
    scale: state.scale ?? fallbackTrack.scale,
    keyConfidence: state.key_confidence ?? fallbackTrack.keyConfidence,
    lufs: state.lufs ?? fallbackTrack.lufs,
    peakDb: state.peak_db ?? fallbackTrack.peakDb,
    // An older song measured again (#923), and from what; loudnessNoteSeen,
    // kept on the row, is only ever set by the note's own dismiss button.
    loudnessVersion: state.loudness_version ?? fallbackTrack.loudnessVersion ?? null,
    loudnessRemeasured: state.loudness_remeasured ?? fallbackTrack.loudnessRemeasured ?? false,
    loudnessBasis: "loudness_basis" in state ? state.loudness_basis : fallbackTrack.loudnessBasis ?? null,
    stemPresence: state.stem_presence ?? fallbackTrack.stemPresence,
    dynamicRange: state.dynamic_range ?? fallbackTrack.dynamicRange,
    tempoStability: state.tempo_stability ?? fallbackTrack.tempoStability,
    tags: state.tags ?? fallbackTrack.tags ?? [],
    sections: state.sections ?? fallbackTrack.sections ?? null,
    sectionsSource: state.sections_source ?? fallbackTrack.sectionsSource ?? null,
    // The song's Tags (#1075). Not `??`: a song with none answers null, and
    // that is newer than whatever the row last held.
    timelineTags: "timeline_tags" in state ? state.timeline_tags : fallbackTrack.timelineTags ?? null,
    sourceUrl: state.source_url || fallbackTrack.sourceUrl,
    sourceFormat: state.source_format ?? fallbackTrack.sourceFormat ?? null,
    // The source's own artist, title, album and lyrics (#699), read at import.
    audioTags: state.audio_tags ? libraryAudioTags(state.audio_tags) : fallbackTrack.audioTags ?? null,
    vocalSplit: state.vocal_split ?? fallbackTrack.vocalSplit ?? null,
    // Not `??`: a null from the server means the reason was cleared.
    vocalSplitReason: "vocal_split_reason" in state ? state.vocal_split_reason : fallbackTrack.vocalSplitReason ?? null,
    hasVideo: state.has_video ?? fallbackTrack.hasVideo ?? false,
    videoStatus: state.video_status ?? fallbackTrack.videoStatus ?? null,
    // Its versions (#804): the library shows them under the song.
    versions: Array.isArray(state.versions) ? state.versions : fallbackTrack.versions ?? null,
    // The song this one is a quantized copy of (#1423), or null.
    derivedFrom: "derived_from" in state ? state.derived_from : fallbackTrack.derivedFrom ?? null,
    activeVersion: state.active_version ?? fallbackTrack.activeVersion ?? null,
    // The model each stem was made with, its undo copies and the song's last
    // one-stem re-extract (laneModelRows.js, Advanced mode). Not `??`: a null
    // from the server is newer than whatever the row last held.
    stemModels: "stem_models" in state ? state.stem_models : fallbackTrack.stemModels ?? null,
    stemUndo: "stem_undo" in state ? state.stem_undo : fallbackTrack.stemUndo ?? null,
    stemReextract: "stem_reextract" in state ? state.stem_reextract : fallbackTrack.stemReextract ?? null,
    createdAt: state.created_at ?? fallbackTrack.createdAt,
    favorite: fallbackTrack.favorite ?? false,
    // The band (#699): the one saved on the track first, since a band chosen
    // in the artist box always wins, and the server never hears of that one,
    // so it only survives a rebuild from server state by being carried. Else
    // the one the server found from the tags while the job ran.
    artist: fallbackTrack.artist ?? libraryArtist(state.artist),
    // Which recording the server identified, and the musical or film a
    // soundtrack is from: carried the same way.
    identity: fallbackTrack.identity ?? libraryIdentity(state.identity),
    work: fallbackTrack.work ?? libraryWork(state.work),
  };
}

function fmtExtracted(ts) {
  if (!ts) return "—";
  // Short form ("Aug 14, 11:43 AM") -- this now lives in the footer's single
  // compact meta line (#269 follow-up rebuild), which has no room for the
  // long month name and year the summary panel's date affords.
  return new Date(ts * 1000).toLocaleString("en-US", {
    month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit",
  });
}

function deriveSource(sourceUrl) {
  if (!sourceUrl) return "—";
  if (sourceUrl.startsWith("local:")) return i18nT("track.localFile");
  if (sourceUrl.includes("youtube.com") || sourceUrl.includes("youtu.be")) return "YouTube";
  if (sourceUrl.includes("soundcloud.com")) return "SoundCloud";
  return i18nT("track.web");
}

function deriveQuality(track) {
  const sourceUrl = track?.sourceUrl;
  if (!sourceUrl) return "—";
  if (sourceUrl.startsWith("local:")) {
    // From the format the server reports, not from sourceUrl: that is
    // "local:<title>" with the extension removed, so "Lossless (WAV)" never
    // appeared for a real upload, and a title with a dot in it was misread
    // (#690).
    // Just the format ("MP3", "FLAC"): the line is short and ends in the date,
    // which a longer label pushed out of the card (#698). No format known, as
    // for a track from before #690, returns "" and the chip is hidden: it used
    // to fall back to "Local file", repeating the source chip beside it.
    return trackFormat(track).toUpperCase();
  }
  if (sourceUrl.includes("youtube.com") || sourceUrl.includes("youtu.be")) return i18nT("track.qualityHigh");
  if (sourceUrl.includes("soundcloud.com")) return "MP3";
  return "—";
}

// Same buckets as job.js's dr.*/stability.* labels (duplicated here rather
// than imported: this file renders a saved track's stats after reload, job.js
// renders a job actively in progress -- same thresholds, different data path).
function drLabel(dr) {
  if (dr < 7) return i18nT("job.dr.compressed");
  if (dr < 10) return i18nT("job.dr.moderate");
  if (dr < 14) return i18nT("job.dr.high");
  return i18nT("job.dr.wide");
}

function stabilityLabel(pct) {
  if (pct >= 90) return i18nT("job.stability.veryStable");
  if (pct >= 70) return i18nT("job.stability.stable");
  if (pct >= 50) return i18nT("job.stability.moderate");
  return i18nT("job.stability.variable");
}

export function applyStemPresenceCards(stemPresence) {
  const cards = document.querySelectorAll(".stem-presence-panel .stem-card");
  cards.forEach((card) => {
    const stem = card.dataset.stem;
    const pct = stemPresence?.[stem];
    const label = card.querySelector(".stem-card-pct");
    if (pct != null && pct > 0) {
      card.classList.remove("inactive");
      if (label) label.textContent = `${pct}%`;
    } else {
      card.classList.add("inactive");
      if (label) label.textContent = pct === 0 ? "0%" : "—";
    }
  });
}

// The song the server identified, else the file's own title tag: the job
// title is the filename or the video's name, which often carries the band,
// "Official Video", "(From ... Cast Recording/2003)" and the like, and the
// artist now has a place of its own beside it. Only the card: the library row
// keeps the name the track was imported with. A name the user gave the track
// (trackRename.js; originalTitle is then set) always wins: it is what they
// chose to see.
function nowPlayingTitle(track) {
  if (track?.originalTitle && trimmed(track.title)) return track.title;
  return trimmed(confidentIdentity(track)?.title) || trimmed(track?.audioTags?.title) || track?.title || "";
}

function paintNowPlayingNames(track) {
  titleEl.textContent = nowPlayingTitle(track) || i18nT("track.untitled");
  paintNowPlayingArtist(track);
}

/**
 * Name the song and its artist on the now-playing card for a track that has
 * just finished importing, the way opening it from the library does. Nothing
 * if another track is open by now.
 */
export function paintFinishedTrackNames(trackId) {
  const track = tracks[trackId];
  if (track && trackId === _currentTrackId) paintNowPlayingNames(track);
}

/**
 * The note under the cards for an older song measured again (#923), once per
 * song: ``loudness`` is its {remeasured, basis, version}, from its row or from
 * a job's server state. Whether it was dismissed is kept on the row.
 */
export function paintTrackLoudnessNote(trackId, loudness) {
  paintLoudnessNote(trackId, loudness, tracks[trackId]?.loudnessNoteSeen);
}

/** The note's dismiss button: keeps, on the row, the loudness version the
 *  note was dismissed for, so a later method change would show it again. */
function keepLoudnessNoteSeen(trackId, version) {
  const track = tracks[trackId];
  if (!track) {
    // The note hides anyway; it shows again the next time the song opens.
    console.warn("[catalog] loudness note dismissed for a song not in the library:", trackId);
    return;
  }
  track.loudnessNoteSeen = version;
  saveState();
}

function applyTrackInfoToPanel(track) {
  paintNowPlayingNames(track);
  paintTrackLoudnessNote(track.id, {
    remeasured: track.loudnessRemeasured,
    basis: track.loudnessBasis,
    version: track.loudnessVersion,
  });
  bpmChip.textContent = track.bpm ? `${track.bpm} BPM` : "— BPM";
  keyChip.textContent = track.key || "— —";
  applyStemPresenceCards(track.stemPresence);

  const summaryKey = document.getElementById("summary-key");
  const summaryBpm = document.getElementById("summary-bpm");
  const summaryConfidence = document.getElementById("summary-confidence");
  const summaryLufs = document.getElementById("summary-lufs");
  const summaryPeak = document.getElementById("summary-peak");
  const summaryDuration = document.getElementById("summary-duration");

  if (summaryKey) summaryKey.textContent = formatKey(track.key, track.scale, i18nT) || "—";
  if (summaryBpm) summaryBpm.textContent = track.bpm ? String(track.bpm) : "—";
  if (summaryLufs) summaryLufs.textContent = track.lufs != null ? Number(track.lufs).toFixed(1) : "—";
  if (summaryPeak) summaryPeak.textContent = track.peakDb != null ? i18nT("job.peakDb", { value: Number(track.peakDb).toFixed(1) }) : "";
  if (summaryDuration) summaryDuration.textContent = track.duration ? fmtTime(track.duration) : "—";

  const trackExtracted = document.getElementById("track-extracted");
  const trackSource = document.getElementById("track-source");
  const trackQuality = document.getElementById("track-quality");
  const favBtn = document.getElementById("fav-btn");
  // Static duration for the footer's compact meta line -- deliberately not
  // #t-time, which live-updates during playback and would duplicate the
  // Position group in the transport row below it.
  const metaDuration = document.getElementById("t-meta-duration");
  if (metaDuration) metaDuration.textContent = track.duration ? fmtTime(track.duration) : "—";
  if (trackExtracted) trackExtracted.textContent = fmtExtracted(track.createdAt);
  if (trackSource) trackSource.textContent = deriveSource(track.sourceUrl);
  if (trackQuality) {
    const quality = deriveQuality(track);
    trackQuality.textContent = quality;
    // Hidden with the separator in front of it, so there is no empty "· ·".
    trackQuality.hidden = !quality;
    const sep = trackQuality.previousElementSibling;
    if (sep?.classList.contains("daw-track-sep")) sep.hidden = !quality;
  }
  // The now-playing square shows the same format icon the library row does.
  paintNowPlayingArt(trackFormat(track));
  if (favBtn) {
    paintFavButton(favBtn, Boolean(track.favorite));
    favBtn.onclick = () => {
      if (_currentTrackId) toggleFavorite(_currentTrackId);
    };
  }

  const summaryDr = document.getElementById("summary-dr");
  const summaryDrLabel = document.getElementById("summary-dr-label");
  const summaryStability = document.getElementById("summary-stability");
  const summaryStabilityLabel = document.getElementById("summary-stability-label");
  if (summaryDr) summaryDr.textContent = track.dynamicRange != null ? String(track.dynamicRange) : "—";
  if (summaryDrLabel) summaryDrLabel.textContent = track.dynamicRange != null ? drLabel(track.dynamicRange) : "";
  if (summaryStability) {
    summaryStability.textContent = track.tempoStability != null ? `${track.tempoStability}%` : "—";
    summaryStability.className = "meta-card-value" + (track.tempoStability != null && track.tempoStability >= 80 ? " stability-high" : "");
  }
  if (summaryStabilityLabel) summaryStabilityLabel.textContent = track.tempoStability != null ? stabilityLabel(track.tempoStability) : "";

  if (summaryConfidence) {
    summaryConfidence.textContent = "";
    summaryConfidence.style.removeProperty("--confidence-pct");
    summaryConfidence.classList.add("hidden");
    if (track.keyConfidence != null) {
      const confidence = Math.max(0, Math.min(100, Number(track.keyConfidence)));
      const confSpan = document.createElement("span");
      confSpan.textContent = `${confidence}%`;
      summaryConfidence.appendChild(confSpan);
      summaryConfidence.style.setProperty("--confidence-pct", confidence);
      summaryConfidence.classList.remove("hidden");
    }
  }
}

// How long a trash of a song still in the Queue waits before it is sent again.
const TRASH_RETRY_MS = 2000;

/**
 * Tell the server a track was binned or brought back.
 *
 * The Trash used to be purely local, which meant it was per-device: a track
 * deleted here stayed in GET /api/jobs, and the phone UI builds its whole
 * library from that endpoint, so it listed everything the user thought they
 * had thrown away. The local folders are still the desktop's own view; this is
 * what makes the server agree with it.
 *
 * Deliberately not awaited by the callers. Binning a track must feel instant
 * and must not fail because the backend blinked; the reconcile on next load
 * catches anything that did not land, except a song still importing, which it
 * never lists: moveTrackToTrash sends that one again itself.
 */
function syncTrashToServer(trackId, trashed) {
  const action = trashed ? "trash" : "restore";
  return fetch(`/api/jobs/${encodeURIComponent(trackId)}/${action}`, { method: "POST" })
    .catch((e) => console.warn(`[catalog] could not ${action} ${trackId} on the server`, e));
}

/**
 * Tell the server a track was favourited or taken back out (#734).
 *
 * The server holds the answer the phone reads, and the phone can change it, so
 * this side adopts the server's value on every sync (applyServerFavorite) and
 * only says something when the user presses a heart here. Not awaited, for the
 * same reason as the Trash: a heart must answer at once.
 *
 * Unlike the Trash, a refused heart is not sent again: the server's answer wins
 * the next sync. Between a stems folder move and the restart the server refuses
 * every write, so that refusal is shown, or the heart would quietly come undone.
 * A models folder move refuses every write the same way, while it runs and
 * until the restart (#1252).
 */
function syncFavoriteToServer(trackId, favorite) {
  fetch(`/api/jobs/${encodeURIComponent(trackId)}/favorite`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ favorite }),
  })
    .then(async (res) => {
      const data = res.status === 409 ? await res.json().catch(() => null) : null;
      if ([RESTART_REQUIRED, MODELS_RESTART_REQUIRED, MODELS_MOVING].includes(data?.code)) {
        showError(responseErrorMessage(res, data), null, { retry: false });
      }
    })
    .catch((e) => console.warn(`[catalog] could not save the favourite for ${trackId}`, e));
}

/**
 * Take the server's favourite for a track this side already knows. Returns
 * whether anything changed here.
 *
 * null on the server means no client has said either way, which is every
 * track from before favourites moved there. A heart set here then is handed up
 * rather than dropped; anything the server does know wins, because the phone
 * may have changed it since.
 */
function applyServerFavorite(track, state) {
  if (state.favorite == null) {
    if (track.favorite) syncFavoriteToServer(state.job_id, true);
    return false;
  }
  if (Boolean(track.favorite) === state.favorite) return false;
  track.favorite = state.favorite;
  return true;
}

function moveTrackToTrash(trackId) {
  if (!tracks[trackId]) return;
  removeTrackFromFolders(trackId);
  const trash = getTrashFolder();
  if (trash && !trash.items.includes(trackId)) trash.items.unshift(trackId);
  trackTrashed(trackId);
  // The user is done with this track — clear any failure tied to it (#401).
  // purgeTrash() does the same on permanent delete, for a job that errors
  // after being trashed but before it's purged.
  dismissFailuresByJobId(trackId);
  // The server stops a job that is still importing when it is trashed, its
  // files kept (#748). Ask for the queue again once it has, so the row goes now rather
  // than whenever the next frame happens to arrive.
  const wasInQueue = currentIds(getQueueSnapshot()).has(trackId);
  syncTrashToServer(trackId, true).then(async (res) => {
    if (!wasInQueue) return;
    // Sent once more when it did not land: the import would run on hidden,
    // and the reconcile on load never sees it, as it reads finished songs only.
    if (!res?.ok) {
      await new Promise((r) => setTimeout(r, TRASH_RETRY_MS));
      // Not when it was restored or deleted meanwhile.
      if (!tracks[trackId] || !getTrashFolder()?.items.includes(trackId)) return;
      const again = await syncTrashToServer(trackId, true);
      if (!again?.ok) console.warn(`[catalog] the trash of ${trackId} did not land twice; it may still be importing`);
    }
    refreshQueue();
  });
  saveState();
  render();
}

function setCatalogView(view) {
  catalogView = ["trash", "favorites", "queue", "lyrics"].includes(view) ? view : "library";
  // Switching to Trash, Favourites, Queue or Lyrics is a request to look at
  // the sidebar, so a collapsed one comes back. Through the shared helper, or
  // the collapse button's aria-expanded is left claiming the sidebar is still
  // shut.
  if (catalogView !== "library") setSidebarCollapsed(false);
  if (catalogView !== "trash") clearTrashSelection();
  render();
  // The lyrics panel (lyrics.js) draws itself; this is how it learns it is on
  // screen, without catalog.js importing it.
  document.dispatchEvent(new CustomEvent("catalogviewchange", { detail: { view: catalogView } }));
}

// A track's files went missing (folder deleted or moved outside the app).
// URL-sourced tracks can be rebuilt from the source, so trigger that
// directly rather than making the user hunt for a "resync" button in
// Settings. Local uploads have no source bytes left to rebuild from (#354's
// cleanup deletes the upload once the pipeline is done with it), so the
// only path back is a fresh re-upload.
// Whether a track had its Lead + Backing pair, so a restore asks for it again
// (#848). A row saved before vocalSplit existed says so by its stems alone.
function hadVocalSplit(track) {
  return track.vocalSplit === "done" || Boolean(track.audioStems?.some((s) => s?.name === "lead_vocals"));
}

function reimportUnavailableTrack(trackId, track) {
  updateTrackStatus(trackId, "unavailable");
  if (isReimportableSource(track.sourceUrl)) {
    importFromUrl(track.sourceUrl, { title: track.title, stems: songChoice(track), vocalSplit: hadVocalSplit(track), replaces: trackId });
    return;
  }
  showError(i18nT("track.audioUnavailableError"));
}

async function loadTrackIntoStudio(trackId) {
  let track = tracks[trackId];
  if (!track) return;
  if (track.status === "unavailable") {
    reimportUnavailableTrack(trackId, track);
    return;
  }
  // The user has chosen to look at something else, so the running import gives
  // up the studio. It keeps running and keeps updating its own row; it just
  // stops repainting this view (and, at completion, replacing the audio that
  // is about to load here).
  if (trackId !== foregroundJobId) detachForegroundJob();
  const hadStoredAudio = Boolean(track.audioStems?.length);
  const token = ++_loadTrackToken;

  // Start peaks fetch immediately — runs in parallel with job-data fetch so it
  // resolves before wireUpAudio calls Multitrack.create. This prevents peaks.json
  // from competing with stem WAV fetches for Safari's 6-connection-per-origin limit.
  // /peaks rather than stems/peaks.json: see get_peaks in app/api/stems.py.
  const peaksPromise = fetch(`/api/jobs/${trackId}/peaks`)
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ({}));

  // Always fetch fresh state so server-side changes (sections, analysis, stems)
  // are reflected — cached localStorage data can be stale.
  try {
    const res = await fetch(`/api/jobs/${trackId}`);
    if (loadSuperseded(token, trackId)) return;
    if (res.ok) {
      const state = await res.json();
      track = stateMetadataToTrack(state, track);
      tracks[trackId] = track;
      saveState();
      if (state.status === "unavailable") {
        reimportUnavailableTrack(trackId, track);
        return;
      }
    } else if (res.status === 404) {
      track = { ...track, status: "unavailable" };
      tracks[trackId] = track;
      saveState();
      updateTrackStatus(trackId, "unavailable");
      showError(i18nT("track.audioUnavailableError"));
      return;
    }
  } catch (e) { console.warn("[catalog] server sync failed, using stored track:", e); }

  if (loadSuperseded(token, trackId)) return;
  // A reprocessing track may still carry the previous extraction's stems
  // (hadStoredAudio), but it isn't ready — loading it would replace the live
  // job-progress overlay with stale audio. Leave the progress UI in place.
  if (PROCESSING_STATUSES.has(track.status)) return;
  if (!track.audioStems?.length) return;
  if (track.status !== "done" && !hadStoredAudio) return;
  // The Extract chips are not touched: they are the request for the next
  // import, and the open song's lanes belong to each mode's own choice
  // (modeStems.js). They used to be overwritten with this song's selection.
  setCurrentTrack(trackId);

  // The composer is an input the Extract stems button submits, not a caption for
  // the open track, so it may only ever hold something that can actually be
  // imported. A `local:` source is a file that was uploaded once and is not
  // reachable again; putting its bare filename here armed the button with a
  // string that can never resolve, and pressing it POSTed "my song.mp3" as
  // though it were a link (#635). Non-empty is also what let it through the
  // browser's own required check.
  //
  // Cleared rather than left alone: whatever the previously opened track put
  // there is still a live URL, and re-importing *that* on a click meant for
  // this track is worse than doing nothing.
  const importable = isReimportableSource(track.sourceUrl);
  // A link-sourced track needs nothing new: its URL goes in the box and the
  // button imports it again, which is what re-splitting one has always meant.
  // An upload has no URL, so the button acts on the track itself and the
  // server separates the source it kept beside it.
  const resplittable = !importable && track.status === "done";
  const urlInput = document.getElementById("url");
  if (urlInput) {
    urlInput.value = importable ? track.sourceUrl : "";
    // `required` is the guard for "the button has nothing to act on", and it
    // is a blunt one: the browser refuses the submit before any handler runs,
    // so it must not be set while the button has a track to re-split. Setting
    // it there made pressing Extract stems on an upload answer "please fill out
    // this field" instead of separating it.
    if (importable || resplittable) urlInput.removeAttribute("required");
    else urlInput.setAttribute("required", "");
  }
  setResplitTarget(resplittable ? track : null);

  applyTrackInfoToPanel(track);
  // Which version opens (#804): its lanes and its mix are the ones read
  // below, under that version's records (versionScope.js).
  applyServerVersions(trackId, track.versions, track.activeVersion);
  // The open mode's own lanes for this song (modeStems.js), read before the
  // lanes are built: what Practice shows never depends on another mode.
  // The player reads the parts beside the stems: a family the song has as
  // parts is laned as them (partChoice.js layoutLanes).
  const parts = track.audioParts || [];
  await prepareLayout(
    trackId,
    [...(track.selectedStems || track.stems || []), ...(track.selectedParts || [])],
    [...track.audioStems, ...parts].filter((s) => s?.url).map((s) => s.name),
    track.vocalSplit || (track.audioStems.some((s) => s?.name === "lead_vocals") ? "done" : "none"),
    track.vocalSplitReason || null,
  );
  if (loadSuperseded(token, trackId)) return;
  // Performance's own track is a lane in Performance only (modeStems.js).
  wireUpAudio(trackId, [...track.audioStems, ...parts, ...takeStemsFromJob(track.takes, shownTracks(trackId, track.tracks))], track.duration || 0, track.thumb, track.title || "", peaksPromise, track.hasVideo ?? false, track.videoStatus ?? null);
  initSections(trackId, track.sections, track.duration || 0);
  initTimelineTags(trackId, track.timelineTags, track.duration || 0);
  // Its lanes change when the split ends.
  if (track.vocalSplit === "running") followVocalSplit(trackId);
  // Not awaited: the track is already loading, and the answer arrives as a
  // "tracktags" event.
  backfillAudioTags(trackId);
  // For artistInfo.js, which finds the band from the file's tags. An event
  // rather than an import, since that module already imports this one.
  document.dispatchEvent(new CustomEvent("trackopen", { detail: { id: trackId } }));
}

/**
 * Aim the Extract stems button at a track rather than at the composer.
 *
 * Carried on the button itself rather than in a module variable so job.js can
 * read it at submit time without the two files having to agree on an import
 * order. Cleared with null whenever the open track is one the composer can
 * handle on its own.
 *
 * The button's label does not change. What it does is the same thing it has
 * always done -- split this track into stems -- and only where it reads the
 * track from differs.
 */
export function setResplitTarget(track) {
  const submitBtn = document.getElementById("submit");
  if (!submitBtn) return;
  submitBtn.dataset.resplitJob = track?.id ?? "";
  submitBtn.dataset.resplitTitle = track?.title ?? "";
  submitBtn.dataset.resplitSource = track?.sourceUrl ?? "";

  // Say which audio the button will split. A link-sourced track answers that
  // with the URL in the box; an upload has nothing submittable to put there,
  // so without this the composer sat empty and there was no way to tell what
  // pressing the button would act on.
  const pill = document.getElementById("trackPill");
  const pillName = document.getElementById("trackPillName");
  if (pill && pillName) {
    pillName.textContent = track?.title ?? "";
    pillName.title = track?.title ?? "";
    pill.classList.toggle("hidden", !track);
  }
}

export function setCurrentTrack(trackId) {
  _currentTrackId = trackId;
  // The open track is marked in place, since a full render() rebuilds the
  // whole sidebar.
  for (const el of document.querySelectorAll(".cat-item.active")) el.classList.remove("active");
  for (const el of document.querySelectorAll(`.cat-item[data-id="${trackId}"]`)) el.classList.add("active");
  for (const el of document.querySelectorAll(".strip-thumb.active")) el.classList.remove("active");
  for (const el of document.querySelectorAll(`.strip-thumb[data-id="${trackId}"]`)) el.classList.add("active");
  paintActiveVersionRows();
}

/** Mark the open version's row under the open song (#804). */
function paintActiveVersionRows() {
  const active = _currentTrackId ? activeVersionId(_currentTrackId) : null;
  for (const el of document.querySelectorAll(".cat-version")) {
    const on = el.dataset.id === _currentTrackId && el.dataset.version === active;
    el.classList.toggle("active", on);
    el.setAttribute("aria-current", on ? "true" : "false");
  }
}

// ─── Folder operations ───

function createFolder() {
  const folder = makeFolder();
  folders.push(folder);
  saveState();
  render();
  openFolderEditor(folder.id);
}

/** Put a whole playlist import in a folder of its own.
 *
 *  Placement happens before addTrackToLibrary, which only assigns a folder to a
 *  track that is not in one yet -- so claiming the ids first is what keeps these
 *  tracks out of Unsorted. Reuses an existing folder of the same name so
 *  re-importing a playlist tops it up instead of creating a duplicate.
 */
export function addPlaylistToLibrary(playlistTitle, jobs) {
  const name = String(playlistTitle || "Playlist").trim().slice(0, 80) || "Playlist";
  let folder = folders.find((f) => f.id !== TRASH_ID && !f.parentId && f.name === name);
  if (!folder) {
    folder = makeFolder({ name });
    folders.unshift(folder);
  }

  for (const job of jobs) {
    if (!folder.items.includes(job.job_id)) folder.items.push(job.job_id);
    addTrackToLibrary({
      id: job.job_id,
      title: job.title || job.source_url || i18nT("job.queuedTrack"),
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
      sourceUrl: job.source_url,
    });
  }
  folder.collapsed = false;
  saveState();
  render();
  return folder.id;
}

function deleteFolder(folderId) {
  if (folderId === TRASH_ID || folderId === UNSORTED_ID) return;
  // Cascade: delete children first.
  for (const child of folders.filter((f) => f.parentId === folderId)) deleteFolder(child.id);
  const idx = folders.findIndex((f) => f.id === folderId);
  if (idx === -1) return;
  const [folder] = folders.splice(idx, 1);
  const trash = getTrashFolder();
  for (const trackId of folder.items) {
    if (tracks[trackId] && trash && !trash.items.includes(trackId)) {
      trash.items.unshift(trackId);
    }
    // After the Trash holds it, as in moveTrackToTrash: loadSuperseded reads
    // that membership to stop a load of this song still under way (#1072).
    trackTrashed(trackId);
  }
  saveState();
  render();
}

function reorderFolder(draggedId, targetId, before) {
  if (draggedId === targetId) return;
  const dragged = folders.find((f) => f.id === draggedId);
  const target = folders.find((f) => f.id === targetId);
  if (!dragged || !target) return;
  folders.splice(folders.indexOf(dragged), 1);
  const toIdx = folders.indexOf(target);
  folders.splice(before ? toIdx : toIdx + 1, 0, dragged);
  saveState();
  render();
}

function isFolderDescendant(ancestorId, candidateId) {
  let cur = folders.find((f) => f.id === candidateId);
  while (cur?.parentId) {
    if (cur.parentId === ancestorId) return true;
    cur = folders.find((f) => f.id === cur.parentId);
  }
  return false;
}

function reparentFolder(childId, newParentId) {
  if (childId === newParentId) return;
  if (isFolderDescendant(childId, newParentId)) return; // would create cycle
  const child = folders.find((f) => f.id === childId);
  if (!child) return;
  child.parentId = newParentId;
  saveState();
  render();
}

let folderEditor = null;

function folderColorButtonsHtml(activeColor) {
  return FOLDER_COLORS.map((color, index) => `
    <button
      class="folder-color-dot${color === activeColor ? " active" : ""}"
      type="button"
      data-color="${color}"
      style="--folder-color: ${color};"
      aria-label="Set folder color ${index + 1}"
      aria-pressed="${color === activeColor}"
    ></button>
  `).join("");
}

function closeFolderEditor() {
  folderEditor?.remove();
  folderEditor = null;
}

// Folder names accept letters (any language), digits, spaces, and a small safe
// punctuation set — markup/symbols are rejected so names like the XSS probe or
// "±!@£$%^&*" can't be created (#170 follow-up).
const FOLDER_NAME_RE = /^[\p{L}\p{M}\p{N} '’&().,_-]+$/u;
const MAX_FOLDER_NAME_LEN = 100;
const isValidFolderName = (s) => FOLDER_NAME_RE.test(s);

function openFolderEditor(folderId) {
  const folder = folders.find((f) => f.id === folderId);
  if (!folder || folder.id === TRASH_ID) return;
  closeFolderEditor();

  let selectedColor = normalizeFolderColor(folder.color);
  const overlay = document.createElement("div");
  overlay.className = "folder-editor-backdrop";
  overlay.innerHTML = `
    <form class="folder-editor" role="dialog" aria-modal="true" aria-label="Edit folder" data-i18n-aria-label="folderEditor.title">
      <div class="folder-editor-head">
        <span data-i18n="folderEditor.title">Edit folder</span>
        <button class="folder-editor-close" type="button" aria-label="Close" data-i18n-aria-label="folderEditor.closeAria">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12"></path>
          </svg>
        </button>
      </div>
      <label class="folder-editor-field">
        <span data-i18n="folderEditor.nameLabel">Name</span>
        <input class="folder-editor-name" type="text" maxlength="100" autocomplete="off" spellcheck="false" />
      </label>
      <div class="folder-editor-field">
        <span data-i18n="folderEditor.colorLabel">Color</span>
        <div class="folder-editor-colors" role="group" aria-label="Folder color" data-i18n-aria-label="folderEditor.colorGroupAria">
          ${folderColorButtonsHtml(selectedColor)}
        </div>
      </div>
      <div class="folder-editor-msg" role="alert" aria-live="polite"></div>
      <div class="folder-editor-actions">
        <button class="folder-editor-cancel" type="button" data-i18n="folderEditor.cancel">Cancel</button>
        <button class="folder-editor-save" type="submit" data-i18n="folderEditor.save">Save</button>
      </div>
    </form>
  `;
  applyTranslations(overlay);

  const form = overlay.querySelector(".folder-editor");
  const input = overlay.querySelector(".folder-editor-name");
  input.value = folder.name;

  const refreshDots = () => {
    for (const dot of overlay.querySelectorAll(".folder-color-dot")) {
      const active = dot.dataset.color === selectedColor;
      dot.classList.toggle("active", active);
      dot.setAttribute("aria-pressed", String(active));
    }
  };

  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeFolderEditor();
  });
  overlay.querySelector(".folder-editor-close")?.addEventListener("click", closeFolderEditor);
  overlay.querySelector(".folder-editor-cancel")?.addEventListener("click", closeFolderEditor);
  for (const dot of overlay.querySelectorAll(".folder-color-dot")) {
    dot.addEventListener("click", () => {
      selectedColor = normalizeFolderColor(dot.dataset.color);
      refreshDots();
    });
  }
  const msgEl = overlay.querySelector(".folder-editor-msg");
  input.addEventListener("input", () => { msgEl.textContent = ""; });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) {
      msgEl.textContent = i18nT("folderEditor.emptyError");
      input.focus();
      return;
    }
    if (name.length > MAX_FOLDER_NAME_LEN) {
      msgEl.textContent = i18nT("folderEditor.tooLong", { max: MAX_FOLDER_NAME_LEN });
      input.focus();
      return;
    }
    if (!isValidFolderName(name)) {
      msgEl.textContent = i18nT("folderEditor.charsError");
      input.focus();
      return; // don't save or close until the name is valid
    }
    folder.name = name;
    folder.color = selectedColor;
    saveState();
    closeFolderEditor();
    render();
  });
  overlay.addEventListener("keydown", (e) => {
    if (e.code === "Escape") closeFolderEditor();
  });

  document.body.appendChild(overlay);
  folderEditor = overlay;
  input.focus();
  input.select();
}

// ─── Drag-and-drop ───

let dragId = null;
let folderDragId = null;
// A rebuild asked for while a song or a folder is being dragged (#979).
// render() empties the list, which throws away the dragged row and the folder
// under the cursor, and the browser then delivers the drop to neither: the
// song stays where it was. So render() waits, and the drag's end runs it once.
let renderAfterDrag = false;

function isLibraryDragging() {
  return dragId != null || folderDragId != null;
}

/** The drag is over: run the rebuild it held back, if any. */
function renderHeldBack() {
  if (isLibraryDragging() || !renderAfterDrag) return;
  renderAfterDrag = false;
  render();
}

/** Take every mark a library drag puts on the page back off. */
function clearLibraryDragMarks() {
  for (const el of document.querySelectorAll(".cat-item.dragging:not(.queue-row)")) el.classList.remove("dragging");
  for (const el of document.querySelectorAll(".folder.folder-dragging")) el.classList.remove("folder-dragging");
  for (const el of document.querySelectorAll(".folder.drop-target, .folder.drop-before, .folder.drop-after, .folder.drop-into")) {
    el.classList.remove("drop-target", "drop-before", "drop-after", "drop-into");
  }
  document.querySelector(".rail-trash")?.classList.remove("drop-target");
  document.getElementById("lanes")?.classList.remove("library-drop-target");
}

// The kind of pointer ("mouse", "touch", "pen") behind the last primary press,
// and behind the library drag it started.
let lastPressPointerType = null;
let dragPointerType = null;

/**
 * A drag whose dragend never arrived would leave dragId or folderDragId set,
 * and render() would then wait forever. The dragging pointer sends no pointer
 * events while an HTML5 drag is under way (the browser sends pointercancel
 * when it starts), so a move of that pointer with a drag still recorded means
 * the drag is over: clear it and run the rebuild it held back.
 *
 * Only a move, not a press: the rebuild would take the pressed row out of the
 * page before its click, and the press would be lost. And only the pointer
 * that drags: a second finger, or a pen or touch while the mouse drags, still
 * reports moves during a drag, and must not end it.
 */
function recoverFromLostDragEnd(e) {
  if (!isLibraryDragging() || !e.isPrimary) return;
  if (dragPointerType && e.pointerType !== dragPointerType) return;
  console.warn("[catalog] a library drag ended without dragend; clearing it");
  dragId = null;
  folderDragId = null;
  dragPointerType = null;
  clearLibraryDragMarks();
  renderHeldBack();
}

/** A library drag starts: remember which kind of pointer pressed for it. */
function noteDragPointer() {
  dragPointerType = lastPressPointerType;
}

function wireLostDragEndRecovery() {
  document.addEventListener("pointerdown", (e) => {
    if (e.isPrimary) lastPressPointerType = e.pointerType;
  }, true);
  document.addEventListener("pointermove", recoverFromLostDragEnd, true);
}

function isTrackDragEvent(event) {
  return dragId != null || Boolean(event?.dataTransfer?.types?.includes(TRACK_DRAG_TYPE));
}

function getDraggedTrackId(event) {
  return event?.dataTransfer?.getData(TRACK_DRAG_TYPE)
    || event?.dataTransfer?.getData("text/plain")
    || dragId;
}

function startDrag(trackId, itemEl, event) {
  dragId = trackId;
  // Only one library drag at a time: a folder drag recorded now is stale.
  folderDragId = null;
  noteDragPointer();
  if (event?.dataTransfer) {
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData(TRACK_DRAG_TYPE, trackId);
    event.dataTransfer.setData("text/plain", trackId);
  }
  itemEl.classList.add("dragging");
}

function endDrag(itemEl) {
  dragId = null;
  itemEl.classList.remove("dragging");
  for (const el of document.querySelectorAll(".folder.drop-target")) el.classList.remove("drop-target");
  document.querySelector(".rail-trash")?.classList.remove("drop-target");
  document.getElementById("lanes")?.classList.remove("library-drop-target");
  renderHeldBack();
}

function dropOnFolder(folderId, trackId) {
  const id = trackId ?? dragId;
  // The song can be gone by the time it is dropped: a cancelled import drops
  // its row while it is held. Filing its id would leave a folder entry with no
  // song behind it.
  if (!id || !tracks[id]) return;
  // Remove from current folder
  for (const f of folders) {
    const idx = f.items.indexOf(id);
    if (idx !== -1) { f.items.splice(idx, 1); break; }
  }
  // Add to target folder
  const target = folders.find((f) => f.id === folderId);
  if (target && !target.items.includes(id)) target.items.push(id);
  saveState();
  render();
}

function paintFavButton(btn, on) {
  btn.classList.toggle("active", on);
  btn.setAttribute("aria-pressed", String(on));
}

/**
 * Flip a track's favourite: the Now Playing heart. Library rows had one too
 * (#724), from when the card hid below 1460 px; the card stays on screen in a
 * compact form since #735, so the rows no longer carry a heart. A row shows a
 * favourite by its mark (.is-fav).
 */
export function toggleFavorite(trackId) {
  const track = tracks[trackId];
  if (!track) return;
  track.favorite = !track.favorite;
  syncFavoriteToServer(trackId, track.favorite);
  saveState();
  if (trackId === _currentTrackId) {
    const favBtn = document.getElementById("fav-btn");
    if (favBtn) paintFavButton(favBtn, track.favorite);
  }
  // Rows show the state at rest, and the Favorites view lists by it.
  render();
}

function wireTrackDragAndLoad(el, trackId) {
  el.draggable = true;
  el.addEventListener("dragstart", (e) => {
    startDrag(trackId, el, e);
  });
  el.addEventListener("dragend", () => endDrag(el));
  el.addEventListener("click", (e) => {
    if (e.target.closest(".cat-del, .cat-extract, .cat-rename")) return;
    // DJ Mode: a row is a song for the decks, never the studio under them.
    // A, B, Enter or a drag onto a deck loads it; the click only picks the
    // row, so Enter then loads it.
    if (_deckMode) {
      if (el.tabIndex >= 0) el.focus({ preventScroll: true });
      return;
    }
    loadTrackIntoStudio(trackId);
  });
}

// ─── DJ Mode in the library ───
//
// While DJ Mode shows its decks the library is its crate. dj/djLibrary.js
// hands in the hooks below when the decks show and takes them back when they
// go; with no hooks, every function here returns at once and the library is
// exactly what it is in Practice, Advanced and Karaoke.
//
// With them, each finished song's row gets an A and a B button that load it
// on that deck and a Queue button that adds it to DJ Mode's Queue (queue),
// Enter on the row loads it on the deck used last, a click never opens the
// studio, a tag says when the song is on a deck ("On A", "On B", "On A and
// B", from deckOf), a "Fits" tag marks the songs that fit what the decks
// play (dj/djFit.js has the rule), a sort puts those first, and DJ Mode's
// Recently played and the lists made in DJ Mode before it used the library
// show as folders of their own above the library's.
//
//   load(letter, id)   put the song on deck "A" or "B"
//   queue(id)          add it to the Queue
//   lastDeck()         the deck Enter loads on
//   deckOf(id)         "A", "B", "AB" or null: where the song is loaded
//   fit(id)            { fits, rank } against the decks, or null (no deck loaded)
//   collections()      [{ id, kind: "recent" | "list", name, ids }]
//   changed()          the library is about to be drawn again: its songs changed
let _deckMode = null;
// "library" (the library's own order) or "fits" ("Fits the decks").
let _deckSort = "library";
// DJ Mode's own folders (Recently played, its earlier lists) open this visit.
const _deckCollectionOpen = new Set();
const DECK_COLLECTION_PREFIX = "dj-";
// Sort ranks past the fit's own (dj/djFit.js GOES_RANK runs 0 to 4): a song
// whose fit is not known, then a song already on a deck.
const DECK_RANK_UNKNOWN = 50;

/** DJ Mode takes the library as its crate (hooks), or gives it back (null). */
export function setLibraryDeckMode(hooks) {
  _deckMode = hooks || null;
  if (!_deckMode) _deckSort = "library";
  paintDeckSort();
  render();
}

/**
 * What the decks play changed (refresh the Fits tags), or DJ Mode's folders
 * did (`rebuild`). A tag is patched in place; a sort by fit, or a folder,
 * needs the list built again.
 */
export function refreshLibraryDecks({ rebuild = false } = {}) {
  if (!_deckMode) return;
  if (rebuild || _deckSort === "fits") {
    render();
    return;
  }
  paintDeckFits(document.getElementById("catalogList"));
}

/** `ids` in the order the library shows them: its own, or by fit while DJ Mode sorts by it. */
function sortForDecks(ids) {
  if (!_deckMode || _deckSort !== "fits") return ids;
  // Only a finished song can fit; one still importing sorts with the unknown.
  const rankOf = (id) => (tracks[id]?.status === "done" ? _deckMode.fit(id)?.rank : null) ?? DECK_RANK_UNKNOWN;
  const rank = new Map(ids.map((id) => [id, rankOf(id)]));
  // Array sort is stable: songs of the same rank keep the library's order.
  return [...ids].sort((a, b) => rank.get(a) - rank.get(b));
}

function paintDeckFits(root) {
  if (!_deckMode || !root) return;
  for (const tag of root.querySelectorAll(".cat-fits")) {
    const id = tag.closest(".cat-item")?.dataset.id;
    tag.hidden = !(id && _deckMode.fit(id)?.fits);
  }
  for (const tag of root.querySelectorAll(".cat-ondeck")) paintOnDeck(tag, tag.closest(".cat-item")?.dataset.id);
}

/** "On A", "On B" or "On A and B" while the song is loaded; hidden otherwise. */
function paintOnDeck(tag, id) {
  const where = id ? _deckMode?.deckOf?.(id) : null;
  tag.hidden = !where;
  if (where) tag.textContent = i18nT(`dj.on.${where}`);
}

/**
 * A finished song's row in DJ Mode: focusable, Enter loads it, A and B in
 * its actions, and the Fits tag on its second line. Nothing outside DJ Mode.
 */
function decorateForDecks(el, trackId, track) {
  if (!_deckMode || track?.status !== "done") return;
  el.tabIndex = 0;
  el.classList.add("deck-row");
  const sub = el.querySelector(".cat-sub");
  if (sub) {
    const tag = document.createElement("span");
    tag.className = "cat-fits";
    tag.textContent = i18nT("library.deck.fits");
    tag.title = i18nT("library.deck.fitsTitle");
    tag.hidden = !_deckMode.fit(trackId)?.fits;
    const on = document.createElement("span");
    on.className = "cat-ondeck";
    paintOnDeck(on, trackId);
    sub.append(on, tag);
  }
  let actions = el.querySelector(".cat-actions");
  if (!actions) {
    actions = document.createElement("div");
    actions.className = "cat-actions";
    el.append(actions);
  }
  const title = displayTitle(track.title);
  const loads = document.createDocumentFragment();
  for (const letter of ["A", "B"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cat-deck-load";
    b.dataset.deck = letter;
    b.textContent = letter;
    const label = i18nT("dj.lib.loadTo", { title, letter });
    b.title = label;
    b.setAttribute("aria-label", label);
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      _deckMode?.load(letter, trackId);
    });
    loads.append(b);
  }
  const q = document.createElement("button");
  q.type = "button";
  q.className = "cat-deck-queue";
  const qLabel = i18nT("library.deck.queueAdd", { title });
  q.title = qLabel;
  q.setAttribute("aria-label", qLabel);
  q.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h11M4 11h11M4 16h7M18 13v7M14.5 16.5h7"/></svg>';
  q.addEventListener("click", (e) => {
    e.stopPropagation();
    _deckMode?.queue?.(trackId);
  });
  loads.append(q);
  actions.prepend(loads);
  el.addEventListener("keydown", (e) => {
    if (e.target !== el || e.key !== "Enter" || !_deckMode) return;
    e.preventDefault();
    _deckMode.load(_deckMode.lastDeck(), trackId);
  });
}

/** The sort under the search box, only while DJ Mode shows the library or Favorites. */
function paintDeckSort() {
  let wrap = document.getElementById("catalogDeckSort");
  if (!_deckMode) {
    if (wrap) wrap.hidden = true;
    return;
  }
  if (!wrap) {
    const anchor = document.getElementById("catalogToggle");
    if (!anchor) return;
    wrap = document.createElement("label");
    wrap.id = "catalogDeckSort";
    wrap.className = "cat-deck-sort";
    wrap.innerHTML = `<span data-i18n="library.deck.sort">Sort</span>
      <select id="catalogDeckSortSelect">
        <option value="library" data-i18n="library.deck.sortLibrary">Library order</option>
        <option value="fits" data-i18n="library.deck.sortFits">Fits the decks</option>
      </select>`;
    applyTranslations(wrap);
    wrap.querySelector("select").addEventListener("change", (e) => {
      _deckSort = e.target.value === "fits" ? "fits" : "library";
      render();
    });
    anchor.after(wrap);
  }
  wrap.hidden = !(catalogView === "library" || catalogView === "favorites");
  wrap.querySelector("select").value = _deckSort;
}

/** One of DJ Mode's own folders: Recently played, or a list made in DJ Mode. */
function renderDeckCollection(c, trashIds) {
  const id = DECK_COLLECTION_PREFIX + c.id;
  const ids = c.ids.filter((x) => tracks[x]?.status === "done" && !trashIds.has(x));
  const shown = sortForDecks(ids.filter((x) => trackMatchesSearch(tracks[x])));
  if (catalogSearchQuery && !shown.length) return null;
  // A list with nothing left in it says nothing; Recently played says what it is for.
  if (c.kind !== "recent" && !ids.length) return null;
  const open = _deckCollectionOpen.has(id);
  const el = document.createElement("div");
  el.className = `folder deck-collection${open ? "" : " collapsed"}`;
  el.dataset.id = id;
  el.dataset.collection = c.kind;
  const head = document.createElement("div");
  head.className = "folder-head system";
  const icon = c.kind === "recent"
    ? '<svg class="f-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6"/><path d="M3.5 4v4h4"/><path d="M12 8v4l3 2"/></svg>'
    : '<svg class="f-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 6.5h16M4 11.5h16M4 16.5h9"/></svg>';
  head.innerHTML = `
    <svg class="f-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"></polyline></svg>
    ${icon}
    <span class="f-name">${esc(c.name)}</span>
    <span class="f-count">${ids.length}</span>`;
  const body = document.createElement("div");
  body.className = "folder-body";
  if (!shown.length) {
    body.innerHTML = `<span class="folder-empty">${esc(i18nT("library.deck.recentEmpty"))}</span>`;
  } else {
    for (const trackId of shown) {
      const item = renderTrackItem(trackId);
      if (item) body.appendChild(item);
    }
  }
  head.addEventListener("click", () => {
    const nowOpen = !_deckCollectionOpen.has(id);
    if (nowOpen) _deckCollectionOpen.add(id);
    else _deckCollectionOpen.delete(id);
    el.classList.toggle("collapsed", !nowOpen);
  });
  el.append(head, body);
  return el;
}

function wireMainPanelDrop() {
  const lanes = document.getElementById("lanes");
  if (!lanes || lanes.dataset.libraryDropReady === "1") return;
  lanes.dataset.libraryDropReady = "1";

  lanes.addEventListener("dragover", (e) => {
    if (!isTrackDragEvent(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    lanes.classList.add("library-drop-target");
  });
  lanes.addEventListener("dragleave", (e) => {
    if (!lanes.contains(e.relatedTarget)) lanes.classList.remove("library-drop-target");
  });
  lanes.addEventListener("drop", (e) => {
    const trackId = getDraggedTrackId(e);
    if (!trackId || !tracks[trackId]) return;
    e.preventDefault();
    lanes.classList.remove("library-drop-target");
    loadTrackIntoStudio(trackId);
  });
}

function wireRailTrashDrop() {
  const trash = document.querySelector(".rail-trash");
  if (!trash || trash.dataset.dropReady === "1") return;
  trash.dataset.dropReady = "1";

  trash.addEventListener("dragover", (e) => {
    if (!isTrackDragEvent(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    trash.classList.add("drop-target");
  });
  trash.addEventListener("dragleave", (e) => {
    if (!trash.contains(e.relatedTarget)) trash.classList.remove("drop-target");
  });
  trash.addEventListener("drop", (e) => {
    const trackId = getDraggedTrackId(e);
    if (!trackId || !tracks[trackId]) return;
    e.preventDefault();
    trash.classList.remove("drop-target");
    moveTrackToTrash(trackId);
  });
}

/** Take tracks back out of the Trash, with one save and one render however
 *  many there are. Restore never queues a song again (#748): a stopped one
 *  comes back stopped, with its Extract button. */
function restoreTracksFromTrash(trackIds) {
  const trash = getTrashFolder();
  const ids = trackIds.filter((id) => tracks[id] && trash?.items.includes(id));
  if (!ids.length) return;
  trash.items = trash.items.filter((id) => !ids.includes(id));
  let target = folders.find((f) => f.id !== TRASH_ID);
  if (!target) {
    target = makeFolder({ id: "f-unsorted", name: "Unsorted" });
    folders.unshift(target);
  }
  for (const id of ids) {
    _trashSelection.delete(id);
    if (!target.items.includes(id)) target.items.push(id);
    syncTrashToServer(id, false);
  }
  saveState();
  render();
}

/** The rows a gesture on this one acts on: the whole selection when the row
 *  is part of it, otherwise the row alone. */
function trashTargets(trackId) {
  return _trashSelection.has(trackId) ? [..._trashSelection] : [trackId];
}

function clearTrashSelection() {
  _trashSelection.clear();
  _trashAnchor = null;
}

function paintTrashSelection() {
  for (const el of document.querySelectorAll(".cat-item.in-trash")) {
    const selected = _trashSelection.has(el.dataset.id);
    el.classList.toggle("selected", selected);
    el.setAttribute("aria-selected", String(selected));
  }
}

/** Click picks rows: alone, Ctrl (Cmd on a Mac) adds or removes one, Shift
 *  takes the range from the last row picked, in the order on screen. */
function selectTrashRow(trackId, e) {
  if (e.shiftKey && _trashAnchor) {
    const order = [...document.querySelectorAll(".cat-item.in-trash")].map((el) => el.dataset.id);
    const from = order.indexOf(_trashAnchor);
    const to = order.indexOf(trackId);
    if (from !== -1 && to !== -1) {
      if (!(e.ctrlKey || e.metaKey)) _trashSelection.clear();
      const [a, b] = from < to ? [from, to] : [to, from];
      for (const id of order.slice(a, b + 1)) _trashSelection.add(id);
      paintTrashSelection();
      return;
    }
  }
  if (e.ctrlKey || e.metaKey) {
    if (_trashSelection.has(trackId)) _trashSelection.delete(trackId);
    else _trashSelection.add(trackId);
  } else {
    _trashSelection.clear();
    _trashSelection.add(trackId);
  }
  _trashAnchor = trackId;
  paintTrashSelection();
}

/** A Trash row: click selects, holding for TRASH_HOLD_MS restores it (or the
 *  selection it belongs to), and dragging it onto Library still restores. A
 *  click no longer opens the song: every hold let go early would do that. */
function wireTrashRow(el, trackId) {
  el.draggable = true;
  el.tabIndex = 0;
  el.style.setProperty("--hold-ms", `${TRASH_HOLD_MS}ms`);
  let timer = null;
  let restored = false;
  // Every row the hold will restore fills together, so a selection shows as
  // one gesture rather than only the row under the pointer.
  let held = [];
  const cancel = () => {
    clearTimeout(timer);
    timer = null;
    for (const row of held) row.classList.remove("holding");
    held = [];
  };
  const start = () => {
    cancel();
    restored = false;
    const targets = new Set(trashTargets(trackId));
    held = [...document.querySelectorAll(".cat-item.in-trash")].filter((row) => targets.has(row.dataset.id));
    if (!held.includes(el)) held.push(el);
    for (const row of held) row.classList.add("holding");
    timer = setTimeout(() => {
      timer = null;
      restored = true;
      for (const row of held) row.classList.remove("holding");
      held = [];
      restoreTracksFromTrash([...targets]);
    }, TRASH_HOLD_MS);
  };
  el.addEventListener("pointerdown", (e) => {
    // Ctrl and Shift are for picking rows, not for restoring them.
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;
    start();
  });
  for (const type of ["pointerup", "pointerleave", "pointercancel"]) el.addEventListener(type, cancel);
  el.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
      e.preventDefault();
      start();
    }
  });
  el.addEventListener("keyup", (e) => {
    if (e.key === "Enter" || e.key === " ") cancel();
  });
  el.addEventListener("click", (e) => {
    if (restored) return;
    selectTrashRow(trackId, e);
  });
  el.addEventListener("dragstart", (e) => {
    cancel();
    startDrag(trackId, el, e);
  });
  el.addEventListener("dragend", () => endDrag(el));
}

/** The Trash shows how full it is (#749): the reporter never noticed it was
 *  there, so nothing told them their deleted songs were still on disk. */
function updateTrashBadge(count = getTrashFolder()?.items.length ?? 0) {
  const btn = document.querySelector(".rail-trash");
  const badge = document.getElementById("trashBadge");
  if (!btn || !badge) return;
  badge.textContent = count > 99 ? "99+" : String(count);
  badge.classList.toggle("hidden", count === 0);
  const label = count ? i18nT("nav.trashWithCount", { count }) : i18nT("nav.trash");
  btn.title = label;
  btn.setAttribute("aria-label", label);
}

function wireRailLibraryDrop() {
  const btn = document.querySelector(".rail-library");
  if (!btn || btn.dataset.dropReady === "1") return;
  btn.dataset.dropReady = "1";

  btn.addEventListener("dragover", (e) => {
    if (!isTrackDragEvent(e) || catalogView !== "trash") return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    btn.classList.add("drop-target");
  });
  btn.addEventListener("dragleave", (e) => {
    if (!btn.contains(e.relatedTarget)) btn.classList.remove("drop-target");
  });
  btn.addEventListener("drop", (e) => {
    btn.classList.remove("drop-target");
    if (catalogView !== "trash") return;
    const trackId = getDraggedTrackId(e);
    if (!trackId || !tracks[trackId]) return;
    e.preventDefault();
    restoreTracksFromTrash(trashTargets(trackId));
    setCatalogView("library");
  });
}

/** Delete or Backspace moves a song to the Trash only from the library's
 *  song rows (libraryDeleteKey.js has the rule and why). */
function wireLibraryDeleteKeys() {
  if (document.body.dataset.libraryDeleteReady === "1") return;
  document.body.dataset.libraryDeleteReady = "1";

  // A click on a row does not focus it, so where the last press landed is
  // what says the user is on the list. Focus moving anywhere else ends it.
  let lastPointerInList = false;
  document.addEventListener("pointerdown", (e) => { lastPointerInList = inLibraryList(e.target); }, true);
  document.addEventListener("focusin", (e) => {
    if (e.target !== document.body && !inLibraryList(e.target)) lastPointerInList = false;
  }, true);

  document.addEventListener("keydown", (e) => {
    const id = libraryDeleteTrackId(e, {
      openTrackId: _currentTrackId,
      lastPointerInList,
      body: document.body,
      root: document.documentElement,
    });
    if (!id || !tracks[id]) return;
    e.preventDefault();
    moveTrackToTrash(id);
  });
}

// ─── Rendering helpers ───

/** The open track's tags, deduplicated, or none when it is in the Trash. */
function getAllTags(trashIds) {
  const counts = {};
  for (const [id, track] of Object.entries(tracks)) {
    if (trashIds.has(id)) continue;
    for (const tag of track.tags ?? []) {
      counts[tag] = (counts[tag] || 0) + 1;
    }
  }
  return Object.entries(counts).sort(([, a], [, b]) => b - a);
}

function makeSectionEl(labelText) {
  const section = document.createElement("div");
  section.className = "lib-section";
  const head = document.createElement("div");
  head.className = "lib-section-head";
  head.textContent = labelText;
  section.appendChild(head);
  return section;
}

// A URL-sourced track can be rebuilt by re-running the import; a local
// upload has no source bytes left to rebuild from, only a re-upload gets it
// back (see reimportUnavailableTrack).
function canReimportTrack(track) {
  return Boolean(track.sourceUrl) && !track.sourceUrl.startsWith("local:");
}

function unavailableWarningHtml(track) {
  const label = canReimportTrack(track)
    ? i18nT("track.unavailableReimport")
    : i18nT("track.unavailableReupload");
  return `<span class="cat-unavailable-warning">${esc(label)}</span>`;
}

/**
 * The line under a track's title, built from what is true of the track now.
 *
 * It used to read a `channel` field that was never a channel: six code paths
 * stored a status label in it, as text in whatever language was active at the
 * time, and the path that adopts a server job the library did not know about
 * stored nothing. So two copies of the same song could read "Extracted ·
 * 6 stems" and " · 6 stems" side by side (#656), and a label written in one
 * language stayed in it after the user switched. Nothing is stored now, and
 * every path that creates a track gets the same line.
 *
 * Returns HTML: an unavailable track's line is a warning, not plain text.
 */
function trackSublineHtml(track, { inTrash = false } = {}) {
  if (track.status === "unavailable") return unavailableWarningHtml(track);
  let parts;
  if (PROCESSING_STATUSES.has(track.status)) {
    parts = [i18nT("job.processing")];
  } else if (track.status === "error") {
    parts = [i18nT("notifKind.importFailed")];
  } else if (track.status === "stopped") {
    parts = [i18nT("track.stopped")];
  } else {
    // Just the length. The stem count was here too, but every row carrying
    // "6 stems" says the same thing forty times over, and the now-playing card
    // shows it for the track that is open (#699). A done track that does not
    // know its length says nothing rather than a placeholder.
    parts = [track.duration ? fmtTime(track.duration) : ""];
  }
  if (inTrash) parts.push(i18nT("track.removed"));
  // Spaced as text as well as by the row's flex gap, so what a screen reader
  // or a copy gets reads "05:57 · 6 stems" rather than "05:57·6 stems".
  return parts
    .filter(Boolean)
    .map((part) => `<span>${esc(part)}</span>`)
    .join(' <span class="dot">·</span> ');
}

function renderRecentItem(trackId) {
  const track = tracks[trackId];
  if (!track) return null;
  const el = document.createElement("div");
  const isUnavailable = track.status === "unavailable";
  el.className = `cat-item${trackId === _currentTrackId ? " active" : ""}${isUnavailable ? " unavailable" : ""}${track.favorite ? " is-fav" : ""}`;
  el.dataset.id = trackId;
  el.innerHTML = `
    <div class="cat-thumb">${thumbHtml(track)}</div>
    <div class="cat-meta">
      <div class="cat-title">${esc(displayTitle(track.title))}</div>
      <div class="cat-sub">${trackSublineHtml(track)}</div>
    </div>
    <div class="cat-status${PROCESSING_STATUSES.has(track.status) ? " processing" : isUnavailable ? " unavailable" : ""}"></div>
  `;
  wireTrackDragAndLoad(el, trackId);
  decorateForDecks(el, trackId, track);
  return el;
}

// ─── Rendering ───

// A queued URL import has no title yet -- nothing has been downloaded, so the
// only thing to show is the URL the user pasted, which renders as a truncated
// unreadable string. Name the source instead until the real title arrives.
const _SOURCE_LABELS = [
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$|(^|\.)youtube-nocookie\.com$/, "YouTube"],
  [/(^|\.)soundcloud\.com$/, "SoundCloud"],
];

export function displayTitle(title) {
  const text = String(title ?? "").trim();
  if (!/^https?:\/\//i.test(text)) return text || i18nT("track.unknown");
  try {
    const host = new URL(text).hostname.replace(/^www\./, "");
    const match = _SOURCE_LABELS.find(([re]) => re.test(host));
    return `${match ? match[1] : host} link`;
  } catch {
    return text;
  }
}

function thumbHtml(track) {
  if (track.thumb) return `<img src="${esc(track.thumb)}" alt="" loading="lazy" />`;
  const format = trackFormat(track);
  if (format) return formatIconSvg(format);
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`;
}

function folderThumbHtml(isTrash = false) {
  if (isTrash) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>';
  }
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>';
}

/** Track ids in Library order (#772): oldest first by when each was added,
 *  like the Queue, whatever order the folder stored them in. */
function oldestFirst(ids) {
  const key = (id) => ({ id, createdAt: tracks[id]?.createdAt });
  return [...ids].sort((a, b) => compareOldestFirst(key(a), key(b)));
}

function makeStripItem({ className = "", id, title, html, color, trackId }) {
  const item = document.createElement("div");
  item.className = className ? `strip-thumb ${className}` : "strip-thumb";
  item.dataset.id = id;
  item.title = title;
  item.innerHTML = html;
  if (color) item.style.setProperty("--folder-color", color);
  if (trackId) wireTrackDragAndLoad(item, trackId);
  return item;
}

// A song stopped by the Trash keeps its files (#748). Restore brings it back
// as it was, and this is the one way to run it again: the user decides when it
// gets the GPU, never Restore and never a reload.
function extractButtonHtml(track) {
  // A failed import says Try again; a stopped one, Extract. Both run it again.
  const failed = track.status === "error";
  const text = i18nT(failed ? "job.tryAgain" : "track.extractAgain");
  const label = i18nT(failed ? "track.tryAgainOf" : "track.extractAgainOf", { title: displayTitle(track.title) });
  return `<button class="cat-extract" type="button" title="${esc(text)}"
            aria-label="${esc(label)}">${esc(text)}</button>`;
}

// The pencil on a finished song's row (trackRename.js). Not on a song still
// importing, failed or stopped: the server renames finished songs only.
function renameButtonHtml(track) {
  const text = i18nT("track.rename.button");
  const label = i18nT("track.rename.buttonOf", { title: displayTitle(track.title) });
  return `<button class="cat-rename" type="button" title="${esc(text)}"
            aria-label="${esc(label)}">${renameIconSvg()}</button>`;
}

/**
 * A failed import can be tried again. A link: the server quarantines a failed
 * job and forgets it on restart, so this is a new import of the same link,
 * which takes over the failed row (addTrackToLibrary, `replaces`). An upload
 * cannot be fetched again, so Extract runs its job again from the file the
 * quarantine kept (jobs/failed/<id>).
 */
function canRetryImport(track) {
  return track.status === "error" && !!track.sourceUrl;
}

function retryFailedImport(trackId) {
  const track = tracks[trackId];
  if (!track || !canRetryImport(track)) return;
  if (!isReimportableSource(track.sourceUrl)) {
    extractStoppedTrack(trackId);
    return;
  }
  dismissFailuresByJobId(trackId);
  importFromUrl(track.sourceUrl, { title: track.title, stems: songChoice(track), replaces: trackId });
}

async function extractStoppedTrack(trackId) {
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(trackId)}/extract`, { method: "POST" });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      // A stopped link starts again from its link, which waits for online
      // sources (#1089): the page's copy follows the server.
      if (isOnlineSourcesRefusal(body)) setOnlineSourcesState(false);
      // A code the page knows (the restart, online sources) in the chosen
      // language, else the server's words.
      const message = codeMessage(body) || body.detail;
      notifyFailure({ kind: "import", message: message || i18nT("job.audioProcessingFailed"), context: { jobId: trackId } });
      render();
      return;
    }
    if (tracks[trackId]) tracks[trackId].status = "queued";
    // A failed upload's cause card goes once its retry is accepted, not before.
    dismissFailuresByJobId(trackId);
    // Like any import (#747): it opens when done, if the studio is still empty.
    armAutoOpen(trackId);
    saveState();
    render();
    await refreshQueue();
  } catch (e) {
    console.warn("[catalog] could not extract", trackId, e);
    render();
  }
}

function renderTrackItem(trackId, { inTrash = false } = {}) {
  const track = tracks[trackId];
  if (!track) return null;

  const el = document.createElement("div");
  const isUnavailable = track.status === "unavailable";
  el.className = `cat-item${trackId === _currentTrackId ? " active" : ""}${isUnavailable ? " unavailable" : ""}${!inTrash && track.favorite ? " is-fav" : ""}${!inTrash && track.status === "stopped" ? " is-stopped" : ""}${!inTrash && canRetryImport(track) ? " can-retry" : ""}${inTrash ? " in-trash" : ""}${inTrash && _trashSelection.has(trackId) ? " selected" : ""}`;
  el.dataset.id = trackId;

  el.innerHTML = `
    <div class="cat-thumb">${thumbHtml(track)}</div>
    <div class="cat-meta">
      <div class="cat-title">${esc(displayTitle(track.title))}</div>
      <div class="cat-sub">${trackSublineHtml(track, { inTrash })}</div>${inTrash ? `<div class="cat-sub trash-hint">${esc(i18nT("trash.holdToRestore"))}</div>` : ""}
    </div>
    <div class="cat-status${PROCESSING_STATUSES.has(track.status) ? " processing" : isUnavailable ? " unavailable" : ""}"></div>
    ${inTrash ? `<div class="trash-hold" aria-hidden="true"></div>` : `<div class="cat-actions">${track.status === "stopped" || canRetryImport(track) ? extractButtonHtml(track) : ""}${track.status === "done" ? renameButtonHtml(track) : ""}<button class="cat-del" type="button" title="${esc(i18nT("track.moveToTrash"))}">
      ${TRASH_ICON_SVG}
    </button></div>`}
  `;
  el.querySelector(".cat-del")?.setAttribute("aria-label", i18nT("track.moveTitleToTrash", { title: track.title ?? i18nT("track.unknown") }));

  el.querySelector(".cat-rename")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openRenameForTrack(trackId, e.currentTarget);
  });

  el.querySelector(".cat-del")?.addEventListener("click", (e) => {
    e.stopPropagation();
    moveTrackToTrash(trackId);
  });
  el.querySelector(".cat-extract")?.addEventListener("click", (e) => {
    e.stopPropagation();
    e.currentTarget.disabled = true;
    if (track.status === "error") retryFailedImport(trackId);
    else extractStoppedTrack(trackId);
  });

  if (inTrash) {
    el.title = i18nT("trash.holdToRestore");
    el.setAttribute("aria-selected", String(_trashSelection.has(trackId)));
    wireTrashRow(el, trackId);
  } else {
    wireTrackDragAndLoad(el, trackId);
    decorateForDecks(el, trackId, track);
  }

  return el;
}

/**
 * The rows under a song with more than one version (#804): each version's
 * name and the stems it shows. A click opens the song in that version, with
 * its lanes and its saved mix. A song with one version has none.
 */
function renderVersionRows(trackId) {
  const track = tracks[trackId];
  const versions = Array.isArray(track?.versions) ? track.versions : [];
  if (track?.status !== "done" || versions.length < 2) return [];
  // Each version row opens the song in the studio, which DJ Mode covers.
  if (_deckMode) return [];
  const active = versions.some((v) => v.id === track.activeVersion) ? track.activeVersion : versions[0].id;
  return versions.map((v, i) => {
    const el = document.createElement("div");
    const on = trackId === _currentTrackId && v.id === active;
    el.className = `cat-version${on ? " active" : ""}`;
    el.dataset.id = trackId;
    el.dataset.version = v.id;
    el.setAttribute("role", "button");
    el.setAttribute("aria-current", on ? "true" : "false");
    el.tabIndex = 0;
    const name = versionLabel(v, i);
    const stems = versionStemsText(v.stems);
    el.title = i18nT("versions.openVersion", { name, stems });
    el.setAttribute("aria-label", el.title);
    el.innerHTML = `<span class="cat-version-name">${esc(name)}</span><span class="cat-version-stems">${esc(stems)}</span><button class="cat-version-del" type="button" title="${esc(i18nT("versions.delete"))}" aria-label="${esc(i18nT("versions.delete"))}: ${esc(name)}">${TRASH_ICON_SVG}</button>`;
    // Two presses, like the Stems popover: the first arms it and says so, the
    // second deletes. The song's stems and the other versions stay.
    const del = el.querySelector(".cat-version-del");
    let armTimer = null;
    const disarm = () => {
      clearTimeout(armTimer);
      del.classList.remove("armed");
      del.innerHTML = TRASH_ICON_SVG;
    };
    del.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!del.classList.contains("armed")) {
        del.classList.add("armed");
        del.textContent = i18nT("versions.deleteConfirm");
        armTimer = setTimeout(disarm, 4000);
        return;
      }
      clearTimeout(armTimer);
      del.disabled = true;
      deleteVersion(trackId, v.id).then((err) => {
        if (err) {
          del.disabled = false;
          disarm();
          showError(i18nT("versions.failed"));
        }
      });
    });
    del.addEventListener("blur", disarm);
    del.addEventListener("keydown", (e) => e.stopPropagation());
    const go = (e) => {
      e.stopPropagation();
      openVersion(trackId, v.id).catch((err) => {
        console.warn("[catalog] could not open the version:", err);
        showError(i18nT("versions.openFailed"));
      });
    };
    el.addEventListener("click", go);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        go(e);
      }
    });
    return el;
  });
}

function trashedIdSet() {
  return new Set(getTrashFolder()?.items ?? []);
}

/**
 * The quantized copies of a song (#1423), as rows under it: the copy's name,
 * the tempo it was made at (or how far along it is), and one button, Cancel
 * while it is being made and the Trash after. A click opens the copy as its
 * own song. DJ Mode lists a copy as the song it is, so it gets no rows here.
 */
function renderCopyRows(trackId) {
  if (_deckMode) return [];
  const trashed = trashedIdSet();
  if (trashed.has(trackId)) return [];
  const queued = queueRowStates(getQueueSnapshot());
  return copiesOf(trackId, tracks).filter((c) => !trashed.has(c.id)).map((copy) => {
    const making = copy.status === "processing" || copy.status === "queued" || queued.has(copy.id);
    const failed = copy.status === "error";
    const el = document.createElement("div");
    const on = copy.id === _currentTrackId;
    el.className = `cat-version cat-version-copy${on ? " active" : ""}${making ? " making" : ""}`;
    el.dataset.id = copy.id;
    el.dataset.copyOf = trackId;
    el.setAttribute("role", "button");
    el.setAttribute("aria-current", on ? "true" : "false");
    el.tabIndex = 0;
    const name = displayTitle(copy.title);
    const sub = making
      ? queued.get(copy.id)?.label ?? i18nT("quantize.making")
      : failed ? i18nT("quantize.copyFailed") : i18nT("quantize.copyTempo", { bpm: copyTempo(copy.derivedFrom) });
    const actionTitle = making ? i18nT("quantize.cancelCopy") : i18nT("quantize.trashCopy");
    el.title = making ? name : i18nT("quantize.openCopy", { name });
    el.setAttribute("aria-label", el.title);
    el.innerHTML = `<span class="cat-version-name">${esc(name)}</span><span class="cat-version-stems">${esc(sub)}</span><button class="cat-version-del cat-copy-action" type="button" title="${esc(actionTitle)}" aria-label="${esc(actionTitle)}: ${esc(name)}">${TRASH_ICON_SVG}</button>`;
    el.querySelector(".cat-copy-action").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (making) {
        e.currentTarget.disabled = true;
        await cancelQueuedJob(copy.id);
      } else {
        moveTrackToTrash(copy.id);
      }
    });
    el.querySelector(".cat-copy-action").addEventListener("keydown", (e) => e.stopPropagation());
    const open = (e) => {
      e.stopPropagation();
      if (!making && !failed) loadTrackIntoStudio(copy.id);
    };
    el.addEventListener("click", open);
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open(e);
      }
    });
    return el;
  });
}

/**
 * A quantized copy was queued (#1423): the server's answer to the request,
 * { job_id, title, derived_from }. It becomes a row under its original at
 * once, so the person sees it work, and finishes through the same path as a
 * background import (completeSettledJob).
 */
export function addQuantizedCopy(answer) {
  const parentId = answer?.derived_from?.job_id;
  const parent = tracks[parentId];
  if (!answer?.job_id || !parent) return;
  addTrackToLibrary({
    id: answer.job_id,
    title: answer.title,
    thumb: parent.thumb,
    stems: parent.stems,
    status: "processing",
    sourceUrl: parent.sourceUrl ? `quantized:${answer.job_id}` : "",
    derivedFrom: answer.derived_from,
  });
  refreshQueue();
}

function renderFolder(folder) {
  const isTrash = folder.id === TRASH_ID;
  const isUnsorted = folder.id === UNSORTED_ID;
  // Unsorted is the system folder every new import lands in: it has no grip,
  // no New subfolder and no delete, so its row has nothing to reveal on hover
  // (#695). The Stem Collections header already has New Folder.
  const isSystem = isTrash || isUnsorted;
  const isSubfolder = Boolean(folder.parentId);
  if (!isTrash) folder.color = normalizeFolderColor(folder.color);

  const el = document.createElement("div");
  el.className = `folder${folder.collapsed ? " collapsed" : ""}${isSubfolder ? " subfolder" : ""}`;
  el.dataset.id = folder.id;

  const head = document.createElement("div");
  head.className = isUnsorted ? "folder-head system" : "folder-head";
  if (!isTrash) head.style.setProperty("--folder-color", folder.color);

  const folderIcon = isTrash
    ? `<svg class="f-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>`
    : `<svg class="f-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`;

  head.innerHTML = `
    ${isSystem ? "" : `<span class="f-grip" title="${esc(i18nT("folder.dragToReorder"))}">
      <svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" aria-hidden="true">
        <circle cx="9" cy="5" r="1.5"/><circle cx="15" cy="5" r="1.5"/>
        <circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/>
        <circle cx="9" cy="19" r="1.5"/><circle cx="15" cy="19" r="1.5"/>
      </svg>
    </span>`}
    <svg class="f-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="18 15 12 9 6 15"></polyline></svg>
    ${folderIcon}
    <span class="f-name">${esc(folder.name)}</span>
    <span class="f-count">${isTrash || _deckMode ? folder.items.length : folder.items.filter((id) => !isNestedCopy(tracks[id], tracks, trashedIdSet())).length}</span>
    ${isSystem ? "" : `
      <button class="f-subfolder" type="button" aria-label="${esc(i18nT("folder.newSubfolder"))}" title="${esc(i18nT("folder.newSubfolder"))}">
        <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
          <path d="M12 11v6M9 14h6"/>
        </svg>
      </button>
      <button class="f-del" type="button" aria-label="${esc(i18nT("folder.deleteFolder"))}" title="${esc(i18nT("folder.deleteFolder"))}">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path></svg>
      </button>
    `}
  `;

  const body = document.createElement("div");
  body.className = "folder-body";

  // A quantized copy sits under its original (#1423), not in the list: it is
  // drawn by renderCopyRows. The original shows when the copy matches the
  // search, so the copy is not hidden behind a row the search removed.
  const nested = (id) => !isTrash && !_deckMode && isNestedCopy(tracks[id], tracks, trashedIdSet());
  const visibleItems = sortForDecks(oldestFirst(folder.items.filter((id) => !nested(id)
    && (trackMatchesSearch(tracks[id]) || copiesOf(id, tracks).some((c) => trackMatchesSearch(c))))));
  const childFolders = folders.filter((f) => f.parentId === folder.id);

  if (catalogSearchQuery && visibleItems.length === 0 && childFolders.length === 0) {
    return null;
  }

  if (visibleItems.length === 0 && childFolders.length === 0) {
    body.innerHTML = '<span class="folder-empty">Empty folder</span>';
  } else {
    for (const id of visibleItems) {
      const item = renderTrackItem(id);
      if (item) body.appendChild(item);
      if (item) body.append(...renderVersionRows(id), ...renderCopyRows(id));
    }
    for (const child of childFolders) {
      const childEl = renderFolder(child);
      if (childEl) body.appendChild(childEl);
    }
  }

  el.append(head, body);

  let folderClickTimer = null;

  // Toggle folder collapse on single click.
  head.addEventListener("click", (e) => {
    if (e.target.closest(".f-del, .f-subfolder, .f-grip")) return;
    if (e.detail !== 1) return;
    window.clearTimeout(folderClickTimer);
    folderClickTimer = window.setTimeout(() => {
      folder.collapsed = !folder.collapsed;
      el.classList.toggle("collapsed", folder.collapsed);
      saveState();
    }, 180);
  });

  if (!isTrash) {
    head.addEventListener("dblclick", (e) => {
      if (e.target.closest(".f-del, .f-subfolder, .f-grip")) return;
      window.clearTimeout(folderClickTimer);
      e.stopPropagation();
      openFolderEditor(folder.id);
    });
  }

  head.querySelector(".f-del")?.addEventListener("click", (e) => {
    e.stopPropagation();
    deleteFolder(folder.id);
  });

  head.querySelector(".f-subfolder")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const child = makeFolder({ parentId: folder.id });
    folders.push(child);
    folder.collapsed = false;
    el.classList.remove("collapsed");
    saveState();
    render();
    openFolderEditor(child.id);
  });

  // Folder drag handle — reorder folders.
  const grip = head.querySelector(".f-grip");
  if (grip) {
    grip.draggable = true;
    grip.addEventListener("dragstart", (e) => {
      folderDragId = folder.id;
      // Only one library drag at a time: a song drag recorded now is stale.
      dragId = null;
      noteDragPointer();
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(FOLDER_DRAG_TYPE, folder.id);
      e.stopPropagation();
      requestAnimationFrame(() => el.classList.add("folder-dragging"));
    });
    grip.addEventListener("dragend", () => {
      folderDragId = null;
      el.classList.remove("folder-dragging");
      for (const f of document.querySelectorAll(".folder.drop-before, .folder.drop-after, .folder.drop-into")) {
        f.classList.remove("drop-before", "drop-after", "drop-into");
      }
      renderHeldBack();
    });
  }

  // Dragover: folder reorder/nest indicator OR track drop target.
  el.addEventListener("dragover", (e) => {
    if (folderDragId && folderDragId !== folder.id && !isTrash) {
      if (isFolderDescendant(folderDragId, folder.id)) return; // prevent cycle
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const zone = folderDropZone(e, head, isUnsorted);
      el.classList.toggle("drop-before", zone === "before");
      el.classList.toggle("drop-into", zone === "into");
      el.classList.toggle("drop-after", zone === "after");
      return;
    }
    if (!isTrackDragEvent(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    el.classList.add("drop-target");
  });
  el.addEventListener("dragleave", (e) => {
    if (!el.contains(e.relatedTarget)) {
      el.classList.remove("drop-target", "drop-before", "drop-after", "drop-into");
    }
  });
  el.addEventListener("drop", (e) => {
    e.preventDefault();
    if (folderDragId && folderDragId !== folder.id && !isTrash) {
      const zone = folderDropZone(e, head, isUnsorted);
      el.classList.remove("drop-before", "drop-after", "drop-into");
      if (zone === "before") reorderFolder(folderDragId, folder.id, true);
      else if (zone === "after") reorderFolder(folderDragId, folder.id, false);
      else reparentFolder(folderDragId, folder.id);
      return;
    }
    el.classList.remove("drop-target");
    dropOnFolder(folder.id, getDraggedTrackId(e));
  });

  return el;
}

// Where a dragged folder lands relative to a folder row: the top quarter
// reorders before it, the bottom quarter after it, the middle nests inside.
// Unsorted takes no subfolders, so it splits into before/after only.
function folderDropZone(e, head, noNesting) {
  const rect = head.getBoundingClientRect();
  const rel = (e.clientY - rect.top) / rect.height;
  if (noNesting) return rel < 0.5 ? "before" : "after";
  if (rel < 0.25) return "before";
  if (rel >= 0.75) return "after";
  return "into";
}

function renderStrip(strip, nonTrash) {
  if (!strip) return;
  const folderTrackIds = new Set(folders.flatMap((folder) => folder.items));
  for (const [trackId, track] of Object.entries(tracks)) {
    if (folderTrackIds.has(trackId)) continue;
    strip.appendChild(makeStripItem({
      className: trackId === _currentTrackId ? "active" : "",
      id: trackId,
      title: track.title,
      html: thumbHtml(track),
      trackId,
    }));
  }
  for (const folder of nonTrash) {
    const folderColor = normalizeFolderColor(folder.color);
    strip.appendChild(makeStripItem({
      className: "folder-thumb",
      id: folder.id,
      title: `${folder.name} (${folder.items.length})`,
      html: folderThumbHtml(false),
      color: folderColor,
    }));
  }
}

function render() {
  const list = document.getElementById("catalogList");
  const strip = document.getElementById("catalogStrip");
  const catalog = document.getElementById("catalogPanel");
  const searchInput = document.getElementById("catalogSearch");
  if (!list || !libraryLoaded) return;
  // Not while a library drag is held: see renderAfterDrag.
  if (isLibraryDragging()) {
    renderAfterDrag = true;
    return;
  }
  if (_deckMode) {
    paintDeckSort();
    // DJ Mode's Queue shows library songs too: one put in the Trash,
    // restored, deleted or finished changes it as it changes this list.
    _deckMode.changed?.();
  }

  list.innerHTML = "";
  if (strip) strip.innerHTML = "";

  const trash = getTrashFolder();
  const trashIds = new Set(trash?.items || []);
  for (const id of _trashSelection) if (!trashIds.has(id)) _trashSelection.delete(id);
  updateTrashBadge(trashIds.size);
  const isTrashView = catalogView === "trash";
  const isFavoritesView = catalogView === "favorites";
  const isQueueView = catalogView === "queue";
  const isLyricsView = catalogView === "lyrics";
  const isLibraryView = !isTrashView && !isFavoritesView && !isQueueView && !isLyricsView;

  catalog?.classList.toggle("trash-view", isTrashView);
  catalog?.classList.toggle("favorites-view", isFavoritesView);
  catalog?.classList.toggle("queue-view", isQueueView);
  // The lyrics panel replaces the list rather than being rendered into it;
  // daw.css swaps which of the two is shown.
  catalog?.classList.toggle("lyrics-view", isLyricsView);
  document.querySelector(".rail-lyrics")?.classList.toggle("active", isLyricsView);
  document.querySelector(".rail-lyrics")?.setAttribute("aria-pressed", String(isLyricsView));

  document.querySelector(".rail-library")?.classList.toggle("active", isLibraryView);
  document.querySelector(".rail-library")?.setAttribute("aria-pressed", String(isLibraryView));
  document.querySelector(".rail-favorites")?.classList.toggle("active", isFavoritesView);
  document.querySelector(".rail-favorites")?.setAttribute("aria-pressed", String(isFavoritesView));
  document.querySelector(".rail-trash")?.classList.toggle("active", isTrashView);
  document.querySelector(".rail-trash")?.setAttribute("aria-pressed", String(isTrashView));
  document.querySelector(".rail-queue")?.classList.toggle("active", isQueueView);
  document.querySelector(".rail-queue")?.setAttribute("aria-pressed", String(isQueueView));

  if (searchInput) {
    searchInput.placeholder = isTrashView
      ? i18nT("search.placeholderTrash")
      : isFavoritesView
        ? i18nT("search.placeholderFavorites")
        : i18nT("search.placeholderLibrary");
  }

  // ── Queue view ──
  // Rendered from the queue snapshot, not the library: it shows what the
  // backend is actually working on, in the order it will work on it.
  if (isQueueView) {
    renderQueueList(list);
    renderStrip(strip, folders.filter((f) => f.id !== TRASH_ID && !f.parentId));
    updateQueueBadge();
    return;
  }

  const nonTrash = folders.filter((f) => f.id !== TRASH_ID && !f.parentId);

  // ── Trash view ──
  if (isTrashView) {
    const visibleTrashItems = (trash?.items || []).filter((id) => trackMatchesSearch(tracks[id]));
    if (!trash?.items.length) {
      list.innerHTML = `<span class="folder-empty trash-empty">${esc(i18nT("trash.isEmptyState"))}</span>`;
    } else if (visibleTrashItems.length === 0) {
      list.innerHTML = `<span class="folder-empty trash-empty">${esc(i18nT("trash.noSearchMatch"))}</span>`;
    } else {
      for (const id of visibleTrashItems) {
        const item = renderTrackItem(id, { inTrash: true });
        if (item) list.appendChild(item);
      }
    }
    return;
  }

  // ── Favorites view ──
  if (isFavoritesView) {
    const favIds = sortForDecks(oldestFirst(Object.entries(tracks)
      .filter(([id, t]) => !trashIds.has(id) && t.favorite && trackMatchesSearch(t))
      .map(([id]) => id)));
    if (!favIds.length) {
      list.innerHTML = `<span class="folder-empty trash-empty">${esc(catalogSearchQuery ? i18nT("favorites.noSearchMatch") : i18nT("favorites.empty"))}</span>`;
    } else {
      for (const id of favIds) {
        const item = renderRecentItem(id);
        if (item) list.appendChild(item);
      }
    }
    renderStrip(strip, nonTrash);
    return;
  }

  // ── Library view — Stem Collections · Tags ──
  //
  // There was a Recent section above the folders: the three newest tracks,
  // every one of which is also in its folder, where a new import is already
  // listed (last, since #772). It showed the same track twice for no gain, and
  // with two imports of one song, four times in one panel (#656). Tracks still being
  // processed show that in their own row, which is the useful part of it.

  // DJ Mode's own folders, only while it uses the library: Recently played
  // and the lists made in DJ Mode, read from the server (app/api/dj.py).
  let hasDeckCollections = false;
  if (_deckMode) {
    const deckSection = makeSectionEl(i18nT("library.deck.section"));
    for (const c of _deckMode.collections?.() || []) {
      const el = renderDeckCollection(c, trashIds);
      if (!el) continue;
      deckSection.appendChild(el);
      hasDeckCollections = true;
    }
    if (hasDeckCollections) list.appendChild(deckSection);
  }

  // Stem Collections section
  const collectionsSection = makeSectionEl(i18nT("library.stemCollections"));
  const newFolderBtn = document.createElement("button");
  newFolderBtn.id = "newFolderBtn";
  newFolderBtn.className = "new-folder-btn";
  newFolderBtn.type = "button";
  newFolderBtn.setAttribute("aria-label", i18nT("library.newFolder"));
  newFolderBtn.innerHTML = `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v6 M9 14h6"/></svg>${esc(i18nT("library.newFolder"))}`;
  newFolderBtn.addEventListener("click", createFolder);
  collectionsSection.querySelector(".lib-section-head").appendChild(newFolderBtn);
  let hasCollections = false;
  for (const folder of nonTrash) {
    const el = renderFolder(folder);
    if (!el) continue;
    collectionsSection.appendChild(el);
    hasCollections = true;
  }
  if (hasCollections) list.appendChild(collectionsSection);

  // Empty state when search yields nothing
  if (catalogSearchQuery && !hasCollections && !hasDeckCollections) {
    list.innerHTML = `<span class="folder-empty trash-empty">${esc(i18nT("library.noSearchMatch"))}</span>`;
    return;
  }

  // No Tags section under the collections: the maintainer asked for it gone.
  // A tag still filters the library when typed into search as #tag, with the
  // suggestions under the search box (showTagSuggestions).

  renderStrip(strip, nonTrash);
  updateQueueBadge();
  applyQueueDecorations();
}

// ─── Import queue decoration ───
//
// Rows are patched in place rather than re-rendered. The queue stream delivers
// a frame several times a second, and a full render() rebuilds the whole
// sidebar and re-runs every drag/click wiring -- at that rate it would fight
// the user for the DOM. render() calls this once at the end so a genuine
// rebuild picks the decoration back up.

function progressBarHtml() {
  return '<div class="cat-progress"><div class="cat-progress-fill"></div></div>';
}

function decorateRow(el, rowState) {
  const sub = el.querySelector(".cat-sub");
  if (!sub) return;

  if (!rowState) {
    // Left the queue (finished, failed or cancelled). render() will have
    // rebuilt the row from the library entry, so just drop the decoration.
    el.classList.remove("in-queue", "queue-waiting", "queue-running");
    el.querySelector(".cat-progress")?.remove();
    if (el.dataset.subRestore) {
      sub.innerHTML = el.dataset.subRestore;
      delete el.dataset.subRestore;
    }
    return;
  }

  const waiting = rowState.state === "waiting";
  el.classList.add("in-queue");
  el.classList.toggle("queue-waiting", waiting);
  el.classList.toggle("queue-running", !waiting);

  // Keep the original sub line so it can come back if this row is still on
  // screen when the job leaves the queue.
  if (!el.dataset.subRestore) el.dataset.subRestore = sub.innerHTML;
  const label = `<span class="cat-queue-label">${esc(rowState.label)}</span>`;
  if (sub.innerHTML !== label) sub.innerHTML = label;

  let bar = el.querySelector(".cat-progress");
  if (waiting) {
    bar?.remove();
    return;
  }
  if (!bar) {
    sub.insertAdjacentHTML("afterend", progressBarHtml());
    bar = el.querySelector(".cat-progress");
  }
  const fill = bar?.querySelector(".cat-progress-fill");
  if (fill) fill.style.width = `${Math.round(rowState.progress * 100)}%`;
}

/** Remember that this import was started with the studio as it is now. Imports
 *  never take the studio while they run (#747); this is what lets the first one
 *  to finish open itself, but only while the studio is still empty and the user
 *  has not opened anything since. */
export function armAutoOpen(jobId) {
  _autoOpenTokens.set(jobId, _loadTrackToken);
}

/** True when the studio shows no track and no load is under way. Either engine
 *  counts: the Web Audio path sets audioEngine, the streaming path sets
 *  multitrack. A load in flight has bumped the token before it has an engine.
 *  "Sync again" holds the studio through foregroundJobId without either: it
 *  tears the player down and shows its own overlay, so it counts as busy too. */
function shouldAutoOpen(jobId) {
  const armedAt = _autoOpenTokens.get(jobId);
  _autoOpenTokens.delete(jobId);
  return armedAt === _loadTrackToken && !audioEngine && !multitrack && !foregroundJobId;
}

/** A background import has finished (or failed, or was cancelled). It has no
 *  per-job stream, so fetch its final state once and complete its library entry
 *  -- stems, duration and analysis all land here, which is what makes the track
 *  playable from the sidebar without a page reload. */
async function completeSettledJob(jobId) {
  const existing = tracks[jobId];
  if (!existing) return; // not ours (or already deleted)
  try {
    const res = await fetch(`/api/jobs/${jobId}`, { cache: "no-store" });
    if (!res.ok) {
      // 404 means the job is gone from the backend entirely.
      if (res.status === 404) updateTrackStatus(jobId, "unavailable");
      return;
    }
    const state = await res.json();
    if (state.status === "cancelled") {
      _autoOpenTokens.delete(jobId);
      // Nothing was produced; drop the placeholder row rather than leaving a
      // track that can never be loaded.
      delete tracks[jobId];
      removeTrackFromFolders(jobId);
      saveState();
      render();
      return;
    }
    // A background job that failed used to say nothing at all: no banner (that
    // belongs to the foreground import), no queue UI, just a console warning
    // and a library row indistinguishable from a healthy one. Queue three
    // tracks, lose one, never find out. It gets a notification like any other
    // failure now.
    if (state.status === "error") {
      notifyFailure({
        kind: "import",
        message: importFailure(state).message,
        detail: state.error_detail || null,
        context: {
          jobId,
          stage: state.stage,
          device: state.compute_device,
          gpuFallback: state.gpu_fallback,
          timings: state.stage_timings ? JSON.stringify(state.stage_timings) : null,
        },
      });
    }
    // A link whose turn came while online sources were off (#1089) waits as
    // stopped, its folder kept, until Extract runs it. Said once, on its row's
    // job, so the card goes when Extract is accepted.
    if (stoppedForOnlineSources(state)) {
      setOnlineSourcesState(false);
      notifyFailure({
        kind: "import",
        message: importFailure(state).message,
        cause: ONLINE_SOURCES_OFF_CAUSE,
        context: { jobId },
      });
    }

    // Background jobs have no per-job stream (see the comment above), so this
    // is the only place a background import's on-demand vocal split (#275)
    // can be triggered -- runVocalSplitIfWanted no-ops if it wasn't requested.
    const finalState = state.status === "done" ? await runVocalSplitIfWanted(state) : state;
    const track = stateMetadataToTrack(finalState, { ...existing, id: jobId });
    track.id = jobId;
    // A server that sends "work" looked for it while the job ran, so the track
    // that opens next never needs to ask again (#747: every import lands here).
    if (finalState.status === "done" && "work" in finalState) track.workChecked = true;
    addTrackToLibrary(track);
    // Checked after the split so the stems it makes are there when it opens,
    // and through the library's own loader so it behaves like a click on the row.
    if (finalState.status === "done" && shouldAutoOpen(jobId)) loadTrackIntoStudio(jobId);
    else _autoOpenTokens.delete(jobId);
  } catch (e) {
    console.warn("[catalog] could not finish background job", jobId, e);
  }
}

// ─── Queue view ───

function queueEntries(snap) {
  const entries = [];
  if (snap.running) entries.push({ job: snap.running, running: true });
  for (const job of snap.queued ?? []) entries.push({ job, running: false });
  return entries;
}

function queueRowHtml({ job, running }, place, { paused = false } = {}) {
  const track = tracks[job.job_id];
  const label = running ? runningLabel(job) : paused ? i18nT("queue.pausedStatus") : i18nT("queue.positionInLine", { position: place });
  const thumb = track ? thumbHtml(track) : thumbHtml({ thumb: job.thumbnail });
  // The running job cannot be reordered -- it is already running. Only waiting
  // rows drag, and only they offer "play next".
  const handle = running
    ? ""
    : `<span class="queue-grip" title="Drag to reorder" aria-hidden="true">
         <svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor">
           <circle cx="9" cy="5" r="1.5"/><circle cx="15" cy="5" r="1.5"/>
           <circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/>
           <circle cx="9" cy="19" r="1.5"/><circle cx="15" cy="19" r="1.5"/>
         </svg>
       </span>`;
  return `
    <div class="cat-item queue-row ${running ? "queue-running" : "queue-waiting"}" data-id="${esc(job.job_id)}"${running ? "" : ' draggable="true"'}>
      ${handle}
      <div class="cat-thumb">${thumb}</div>
      <div class="cat-meta">
        <div class="cat-title">${esc(displayTitle(job.title || track?.title || job.source_url))}</div>
        <div class="cat-sub"><span class="cat-queue-label">${esc(label)}</span></div>
        ${running ? '<div class="cat-progress"><div class="cat-progress-fill"></div></div>' : ""}
      </div>
      ${running || place <= 2 ? "" : `<button class="queue-top" type="button" title="${esc(i18nT("queue.extractNext"))}"
              aria-label="${esc(i18nT("queue.moveToFront", { title: displayTitle(job.title || job.source_url) }))}">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true">
          <path d="M12 19V5 M5 12l7-7 7 7"></path>
        </svg>
      </button>`}
      <button class="queue-cancel" type="button" title="${esc(i18nT(track?.derivedFrom ? "quantize.cancelCopy" : "queue.stopExtracting"))}"
              aria-label="${esc(i18nT(track?.derivedFrom ? "quantize.cancelCopyOf" : "queue.stopExtractingOf", { title: displayTitle(job.title || job.source_url) }))}">
        ${TRASH_ICON_SVG}
      </button>
    </div>`;
}

// True while the user is dragging a queue row. Incoming queue frames arrive
// several times a second; re-rendering the list mid-drag would pull the row out
// from under the cursor and cancel the drag.
let _queueDragId = null;

export function isQueueDragging() {
  return _queueDragId !== null;
}

/** The id the dragged row should sit after, given where it was dropped.
 *  Null means the front of the queue. */
function dropAnchorId(listEl, draggedId, clientY) {
  const rows = [...listEl.querySelectorAll(".queue-row")].filter(
    (r) => r.dataset.id !== draggedId,
  );
  let anchor = null;
  for (const row of rows) {
    const box = row.getBoundingClientRect();
    if (clientY > box.top + box.height / 2) anchor = row.dataset.id;
  }
  return anchor;
}

function wireQueueRow(el, listEl) {
  el.querySelector(".queue-cancel")?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const btn = e.currentTarget;
    btn.disabled = true;
    // A copy has no stopped state to keep: it is cancelled (#1423).
    if (tracks[el.dataset.id]?.derivedFrom) await cancelQueuedJob(el.dataset.id);
    else await stopQueuedJob(el.dataset.id);
  });

  el.querySelector(".queue-top")?.addEventListener("click", async (e) => {
    e.stopPropagation();
    e.currentTarget.disabled = true;
    await reorderQueuedJob(el.dataset.id, null);
  });

  if (el.getAttribute("draggable") !== "true") return;

  el.addEventListener("dragstart", (e) => {
    _queueDragId = el.dataset.id;
    el.classList.add("dragging");
    e.dataTransfer.effectAllowed = "move";
    // Firefox refuses to start a drag without payload.
    e.dataTransfer.setData("text/plain", el.dataset.id);
  });

  el.addEventListener("dragend", () => {
    _queueDragId = null;
    el.classList.remove("dragging");
    for (const r of listEl.querySelectorAll(".queue-row")) r.classList.remove("drop-below");
  });
}

function wireQueueListDrop(listEl) {
  listEl.addEventListener("dragover", (e) => {
    if (!_queueDragId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const anchor = dropAnchorId(listEl, _queueDragId, e.clientY);
    for (const r of listEl.querySelectorAll(".queue-row")) {
      r.classList.toggle("drop-below", !!anchor && r.dataset.id === anchor);
    }
  });

  listEl.addEventListener("drop", async (e) => {
    if (!_queueDragId) return;
    e.preventDefault();
    const dragged = _queueDragId;
    const anchor = dropAnchorId(listEl, dragged, e.clientY);
    _queueDragId = null;
    for (const r of listEl.querySelectorAll(".queue-row")) r.classList.remove("drop-below");
    if (anchor !== dragged) await reorderQueuedJob(dragged, anchor);
  });
}

function queuePausedBannerHtml(count) {
  return `
    <div class="queue-paused-banner">
      <div class="queue-paused-text">
        ${i18nPlural("queue.paused", count)}
      </div>
      <button class="queue-start-btn" type="button">${i18nT("queue.start")}</button>
    </div>`;
}

function renderQueueList(listEl, snap = getQueueSnapshot()) {
  const entries = queueEntries(snap);
  listEl.innerHTML = "";

  const section = document.createElement("div");
  section.className = "lib-section queue-section";
  section.innerHTML = `<div class="lib-section-head"><span>${esc(i18nT("queue.importQueue"))}</span></div>`;

  if (isPaused(snap)) {
    section.insertAdjacentHTML("beforeend", queuePausedBannerHtml(entries.length));
    section.querySelector(".queue-start-btn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      e.currentTarget.textContent = i18nT("queue.starting");
      await startQueue();
    });
  }

  if (!entries.length) {
    section.insertAdjacentHTML(
      "beforeend",
      `<span class="folder-empty trash-empty">${esc(i18nT("queue.emptyState"))}</span>`,
    );
    listEl.appendChild(section);
    return;
  }

  const paused = isPaused(snap);
  section.insertAdjacentHTML(
    "beforeend",
    entries.map((entry, i) => queueRowHtml(entry, i + 1, { paused })).join(""),
  );
  listEl.appendChild(section);
  for (const el of section.querySelectorAll(".queue-row")) wireQueueRow(el, listEl);
  wireQueueListDrop(listEl);
  updateQueueRows(snap);
}

/** Patch the open queue view in place. Only a change to which jobs are present
 *  (or their order) costs a rebuild; progress and stage text are written
 *  straight to the existing nodes, because this runs several times a second. */
function updateQueueRows(snap = getQueueSnapshot()) {
  const listEl = document.getElementById("catalogList");
  if (!listEl || catalogView !== "queue") return;
  // A frame landing mid-drag would rebuild the list and yank the row out
  // from under the cursor.
  if (isQueueDragging()) return;

  const entries = queueEntries(snap);
  const shown = [...listEl.querySelectorAll(".queue-row")].map((el) => el.dataset.id);
  const wanted = entries.map((e) => e.job.job_id);
  const bannerShown = !!listEl.querySelector(".queue-paused-banner");
  if (
    shown.length !== wanted.length ||
    shown.some((id, i) => id !== wanted[i]) ||
    bannerShown !== isPaused(snap)
  ) {
    renderQueueList(listEl, snap);
    return;
  }

  entries.forEach((entry, i) => {
    const el = listEl.querySelector(`.queue-row[data-id="${entry.job.job_id}"]`);
    if (!el) return;
    const label = entry.running
      ? runningLabel(entry.job)
      : isPaused(snap)
        ? i18nT("queue.pausedStatus")
        : i18nT("queue.positionInLine", { position: i + 1 });
    const labelEl = el.querySelector(".cat-queue-label");
    if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
    const fill = el.querySelector(".cat-progress-fill");
    if (fill) fill.style.width = `${Math.round((entry.job.progress || 0) * 100)}%`;
  });
}

/** The rail button only exists while there is something to look at, and carries
 *  the count so the queue is legible without opening it. */
function updateQueueBadge(snap = getQueueSnapshot()) {
  const btn = document.querySelector(".rail-queue");
  const badge = document.getElementById("queueBadge");
  if (!btn) return;
  const count = queueCount(snap);
  btn.classList.toggle("hidden", count === 0 && catalogView !== "queue");
  if (badge) {
    badge.textContent = count > 99 ? "99+" : String(count);
    badge.classList.toggle("hidden", count === 0);
  }
}

function onQueueFrame(snap) {
  updateQueueBadge(snap);
  if (catalogView !== "queue") {
    applyQueueDecorations(snap);
    return;
  }
  if (queueCount(snap) === 0) {
    // Nothing left to manage. Fall back to the library rather than leaving the
    // user in a view that can only ever be empty from here. Deliberately not
    // done inside updateQueueBadge, which render() calls -- that would recurse.
    setCatalogView("library");
    return;
  }
  updateQueueRows(snap);
}

function applyQueueDecorations(snap = getQueueSnapshot()) {
  const states = queueRowStates(snap);
  // A copy being made shows how far it is on its own row under the original.
  for (const el of document.querySelectorAll(".cat-version-copy.making[data-id]")) {
    const state = states.get(el.dataset.id);
    const label = state?.label;
    const subEl = el.querySelector(".cat-version-stems");
    if (label && subEl && subEl.textContent !== label) subEl.textContent = label;
  }
  for (const el of document.querySelectorAll(".cat-item[data-id]")) {
    const state = states.get(el.dataset.id);
    // Only touch rows that are, or just were, in the queue.
    if (!state && !el.classList.contains("in-queue")) continue;
    decorateRow(el, state);
  }
}

// ─── Catalog panel collapse ───

/** Collapse or restore the library sidebar.
 *
 *  Exported because the "All" panel toggle puts the library away along with
 *  the three panels around the mixer. The state is one class on .app plus one
 *  localStorage flag, and a second writer reproducing those by hand is exactly
 *  the kind of pair that drifts the first time either changes.
 *
 *  `byHand: false` is a view folding the library to make room (Performance
 *  in a narrow window, streamer/libraryFold.js): the same class and
 *  aria-expanded, but the person's own choice stays saved, so a reload or the
 *  view closing gives back what they had. Every change is announced
 *  ("stemdeck:library-collapse", { collapsed, byHand }) so that view can tell
 *  a person's own toggle from its fold.
 */
export function setSidebarCollapsed(isCollapsed, { byHand = true } = {}) {
  const app = document.querySelector(".app");
  if (!app) return;
  app.classList.toggle("cat-collapsed", isCollapsed);
  document
    .getElementById("sidebarCollapseBtn")
    ?.setAttribute("aria-expanded", String(!isCollapsed));
  if (byHand) {
    try {
      localStorage.setItem("stemdeck.catalog.collapsed", isCollapsed ? "1" : "0");
    } catch (e) {
      console.warn("[catalog] could not persist sidebar state:", e);
    }
  }
  document.dispatchEvent(new CustomEvent("stemdeck:library-collapse", { detail: { collapsed: Boolean(isCollapsed), byHand } }));
}

/** The library sidebar is folded to the rail. */
export function isSidebarCollapsed() {
  return Boolean(document.querySelector(".app")?.classList.contains("cat-collapsed"));
}

function wireCatalogToggle() {
  const toggle = document.getElementById("catalogToggle");
  const collapseBtn = document.getElementById("sidebarCollapseBtn");
  const app = document.querySelector(".app");
  if (!app) return;

  let collapsed = false;
  try {
    collapsed = localStorage.getItem("stemdeck.catalog.collapsed") === "1";
  } catch (e) {
    console.warn("[catalog] could not read sidebar state:", e);
  }
  if (collapsed) {
    app.classList.add("cat-collapsed");
    collapseBtn?.setAttribute("aria-expanded", "false");
  }

  collapseBtn?.addEventListener("click", () => {
    setSidebarCollapsed(!app.classList.contains("cat-collapsed"));
  });

  if (toggle) {
    toggle.addEventListener("click", (e) => {
      // Only expand from within the sidebar body.
      if (!app.classList.contains("cat-collapsed")) return;
      setSidebarCollapsed(false);
      toggle.querySelector("input")?.focus();
    });
    toggle.addEventListener("keydown", (e) => {
      // Only a key pressed on the toggle itself: keys typed in the search box
      // inside it bubble up here too, and a space there is a space (#1203).
      if (e.target !== toggle) return;
      if (e.code === "Enter" || e.code === "Space") { e.preventDefault(); toggle.click(); }
    });
  }
}

function wireCatalogRailViews() {
  document.querySelector(".rail-library")?.addEventListener("click", () => setCatalogView("library"));
  document.querySelector(".rail-favorites")?.addEventListener("click", () => setCatalogView("favorites"));
  document.querySelector(".rail-trash")?.addEventListener("click", () => setCatalogView("trash"));
  document.querySelector(".rail-lyrics")?.addEventListener("click", () => setCatalogView("lyrics"));
  document.querySelector(".rail-queue")?.addEventListener("click", () => setCatalogView("queue"));
  document.getElementById("clearBinBtn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const trash = getTrashFolder();
      const toDelete = [...(trash?.items || [])];
      const binned = Object.fromEntries(toDelete.map((id) => [id, tracks[id]]));
      // Awaited: the tombstone has to be on disk before the tracks leave the
      // local index, or a reload re-imports them (#521). On the desktop, not
      // on disk means nothing is purged or deleted, and the songs stay in the
      // Trash (#1023); a browser goes ahead as it always did (markJobsDeleted).
      // A store out of reach has said so already, with its own Try again.
      if (!(await markJobsDeleted(toDelete))) {
        for (const id of toDelete) _deletedJobIds.delete(id);
        if (!storeIsUnavailable()) showError(i18nT("library.trashNotEmptied"), null, { retry: false });
        return;
      }
      purgeTrash();
      saveState();
      render();

      // Awaited too. These used to be fire-and-forget with .catch(() => {}),
      // so a delete that failed -- a 409 on a job stuck in "queued", a 500
      // when the files could not be removed -- was invisible, and the track
      // came back the next time the registry was read from disk.
      const failed = [];
      const busy = [];
      for (const id of toDelete) {
        try {
          const res = await fetch(`/api/jobs/${id}`, { method: "DELETE" });
          if (res.ok || res.status === 404) continue;
          const data = res.status === 409 ? await res.json().catch(() => null) : null;
          (data?.code === JOB_BUSY && binned[id] ? busy : failed).push(id);
        } catch (err) {
          console.warn("[catalog] delete failed for", id, err);
          failed.push(id);
        }
      }
      if (busy.length) {
        // Still being separated (missing stems, Lead + Backing), so the server
        // kept it: it goes back in the Trash, to be emptied once that is over.
        for (const id of busy) {
          tracks[id] = binned[id];
          _deletedJobIds.delete(id);
        }
        getTrashFolder().items.push(...busy);
        await markJobsDeleted([]); // writes the tombstones without them
        saveState();
        render();
        showError(i18nT("library.songBusy"), null, { retry: false });
      }
      if (failed.length) {
        console.warn("[catalog] %d track(s) could not be deleted on the server", failed.length);
        notifyFailure({
          kind: "delete",
          message: i18nT("library.deleteFailed", { count: failed.length }),
        });
      }
    } finally {
      btn.disabled = false;
    }
  });
}

function wireCatalogSearch() {
  const input = document.getElementById("catalogSearch");
  if (!input || input.dataset.searchReady === "1") return;
  input.dataset.searchReady = "1";

  const suggest = document.getElementById("tagSuggest");

  function hideSuggest() {
    if (suggest) suggest.innerHTML = "";
  }

  function showTagSuggestions(prefix) {
    if (!suggest) return;
    suggest.innerHTML = "";
    if (!prefix) { hideSuggest(); return; }
    const trashIds = new Set(folders.find((f) => f.id === TRASH_ID)?.items || []);
    const all = getAllTags(trashIds);
    const matches = all.filter(([t]) => t.toLowerCase().includes(prefix));
    if (!matches.length) { hideSuggest(); return; }
    for (const [tag] of matches.slice(0, 8)) {
      const li = document.createElement("li");
      li.className = "tag-suggest-item";
      li.setAttribute("role", "option");
      li.textContent = `#${tag}`;
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        input.value = `#${tag}`;
        catalogSearchQuery = `#${tag}`;
        hideSuggest();
        render();
      });
      suggest.appendChild(li);
    }
  }

  input.addEventListener("input", () => {
    catalogSearchQuery = normalizeSearch(input.value);
    render();
    const val = input.value;
    if (val.startsWith("#")) {
      showTagSuggestions(val.slice(1).toLowerCase());
    } else {
      hideSuggest();
    }
  });

  input.addEventListener("blur", () => setTimeout(hideSuggest, 150));
  input.addEventListener("keydown", (e) => {
    if (!suggest?.children.length) return;
    if (e.key === "Escape") { hideSuggest(); return; }
    const items = [...suggest.querySelectorAll(".tag-suggest-item")];
    const active = suggest.querySelector(".tag-suggest-item.focused");
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = active ? (items[items.indexOf(active) + 1] || items[0]) : items[0];
      active?.classList.remove("focused");
      next.classList.add("focused");
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = active ? (items[items.indexOf(active) - 1] || items[items.length - 1]) : items[items.length - 1];
      active?.classList.remove("focused");
      prev.classList.add("focused");
    } else if (e.key === "Enter" && active) {
      e.preventDefault();
      active.dispatchEvent(new MouseEvent("mousedown"));
    }
  });
}

// ─── Init ───

const FALLBACK_VERSION = "0.1.0";
let currentVersion = FALLBACK_VERSION;
const RELEASES_URL = "https://github.com/stemdeckapp/stemdeck/releases";
// The releases LIST, not /releases/latest. GitHub defines "latest" as the most
// recent NON-PRERELEASE release, so the moment a version ships with the
// pre-release box ticked it becomes invisible here and nobody is ever told an
// update exists. StemDeck has historically published even its alphas as normal
// releases, which is why that has not bitten yet -- this makes the check
// correct either way rather than dependent on remembering not to tick a box.
// The one release GitHub itself calls latest.
//
// Not the list endpoint. A release can be published in three states, and the
// list only distinguishes two of them: "set as the latest release", "set as a
// pre-release", and neither. That third state comes back as
// `draft: false, prerelease: false`, indistinguishable from a promoted release
// by any field the list carries, so filtering it was offering every user a
// build that was deliberately not promoted (#666).
//
// This endpoint answers the question directly: it returns the release marked
// latest and nothing else, and excludes drafts and pre-releases by definition.
// It also 404s while every release is a pre-release, which is the correct
// answer to "is there an update" at that moment.
const RELEASES_API =
  "https://api.github.com/repos/stemdeckapp/stemdeck/releases/latest";
const DISMISSED_UPDATE_KEY = "stemdeck.dismissed_update";

// The full GitHub release object from the last successful update check, used to
// populate the release dialog (notes + per-arch download link) on card click.
let latestRelease = null;
let cachedBuildTarget = null;

function normalizeVersion(value) {
  return String(value || "").trim().replace(/^v/i, "") || FALLBACK_VERSION;
}

function setDisplayedVersion(version) {
  const about = document.getElementById("aboutVersion");
  currentVersion = normalizeVersion(version);
  if (about) about.textContent = `v${currentVersion}`;
}

// Kept from the health check so a bug report can state the running version,
// model and ffmpeg status without a second round trip.
let healthInfo = {};

async function loadCurrentVersion() {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    healthInfo = data;
    setDisplayedVersion(data.version);
  } catch (e) { console.warn("[catalog] version fetch failed:", e); }
}

/** Everything a bug report needs about this install. */
export async function collectDiagnostics() {
  return {
    version: currentVersion,
    model: healthInfo.demucs_model,
    ffmpegConfigured: healthInfo.ffmpeg_configured,
    buildTarget: await getBuildTarget(),
    isDesktop: Boolean(window.__TAURI__?.core?.invoke),
  };
}

// Resolve the running build's OS/arch/GPU variant. On desktop this is exact
// (Rust build_target); on web/server there is no reliable signal, so guess the
// OS from the user agent and leave the variant as CPU.
export async function getBuildTarget() {
  if (cachedBuildTarget) return cachedBuildTarget;
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) {
    try {
      cachedBuildTarget = await invoke("build_target");
      return cachedBuildTarget;
    } catch (e) {
      console.warn("[catalog] build_target failed:", e);
    }
  }
  const ua = navigator.userAgent || "";
  let os = "linux";
  if (/Mac/i.test(ua)) os = "macos";
  else if (/Win/i.test(ua)) os = "windows";
  const arch = /arm64|aarch64/i.test(ua) ? "arm64" : "x64";
  cachedBuildTarget = { os, arch, gpu: "cpu" };
  return cachedBuildTarget;
}

// Expected release-asset filename for a build target. Names are deterministic
// from the release workflows: macOS keys on arch; Windows/Linux add a .NVIDIA
// infix for the CUDA variant.
function assetNameFor(target) {
  if (target.os === "macos") {
    return `StemDeck-macOS-${target.arch === "arm64" ? "arm64" : "x64"}.dmg`;
  }
  const variant = target.gpu === "nvidia" ? ".NVIDIA" : "";
  if (target.os === "windows") return `StemDeck-Windows-x64${variant}.zip`;
  return `StemDeck-Linux-x64${variant}.tar.gz`;
}

function pickReleaseAsset(release, target) {
  const name = assetNameFor(target);
  const asset = (release.assets || []).find((a) => a.name === name);
  return asset ? { url: asset.browser_download_url, name } : null;
}

// ─── In-app updater ───
// Downloads and applies an update without leaving the app, instead of sending
// the user to a browser download -- see download_app_update/apply_app_update in
// desktop/src-tauri/src/main.rs for the file swap.
//
// Windows and Linux only. Both ship a flat directory with the executable,
// backend/ and python/ side by side, which is the shape the swap needs. macOS
// resolves its backend inside the downloaded runtime pack rather than the .app,
// so its app layer is a different thing entirely and is handled separately.
//
// The updater replaces the executable and backend/ ONLY. It never touches
// python/, because an NVIDIA install rewrites that directory with CUDA torch on
// first run and replacing it would silently drop the machine back to CPU. So an
// in-app update is only safe when the release needs the same Python
// dependencies the install already has -- that is what the runtime id gates.
// When it doesn't match, we fall back to the normal full-package download.

function findReleaseAsset(release, name) {
  return (release.assets || []).find((a) => a.name === name) || null;
}

// Asset names the packaging scripts publish for each in-place-updatable
// platform. The archive format differs because each script already produces
// one: Compress-Archive on Windows, tar on Linux (which also preserves the
// executable bit the relaunch depends on).
function updaterAssetNames(target) {
  if (target.os === "windows") {
    return { app: "StemDeck-Windows-x64-app.zip", runtimeId: "StemDeck-Windows-x64-runtime-version.json" };
  }
  if (target.os === "linux") {
    // requires: the shared libraries the release's executable links, so the
    // shell can refuse an update this machine could not start (#1148).
    return {
      app: "StemDeck-Linux-x64-app.tar.gz",
      runtimeId: "StemDeck-Linux-x64-runtime-version.json",
      requires: "StemDeck-Linux-x64-requires.json",
    };
  }
  return null;
}

// What to install for a library check_app_update reports missing. Package names
// are the same in every language, so they are not translated. A library not
// listed here is still named; README-LINUX.txt lists the runtime packages.
const LINUX_LIBRARY_PACKAGES = {
  "libasound.so.2": "libasound2 (Debian, Ubuntu), alsa-lib (Fedora, Arch)",
};

// Names what the update needs and this machine lacks. Shown instead of the
// update button: the full download would not start either until it is
// installed, so sending the person there would only move the failure (#1148).
function showMissingLibraries(missing) {
  const el = document.getElementById("releaseNeedsLibrary");
  if (!el) return;
  if (!missing.length) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  const packages = missing.map((lib) => LINUX_LIBRARY_PACKAGES[lib]).filter(Boolean);
  const parts = [i18nT("release.needsLibrary", { libs: missing.join(", ") })];
  parts.push(packages.length
    ? i18nT("release.needsLibraryInstall", { packages: packages.join("; ") })
    : i18nT("release.needsLibraryReadme"));
  el.textContent = parts.join(" ");
  el.classList.remove("hidden");
}

// Resolves the app-layer asset for the in-app updater, or null when this
// release cannot be applied in place -- it predates the updater assets, is
// missing one, or changed the Python dependency set. Null means "use the full
// download link", which is always correct, just less convenient.
//
// The checksum and runtime-id files are read by Rust (`check_app_update`), not
// fetched here. This page is served by the Python backend, so its CSP applies,
// and connect-src allows api.github.com but NOT the github.com /
// objects.githubusercontent.com hosts that serve release *assets*. Fetching
// them from JS is blocked outright; Rust's HTTP client is not bound by the page
// CSP, so the policy stays as tight as it is today.
// check_app_update's reason when the release needs Python packages this
// install's runtime does not have (main.rs). The download is then a full
// package to unzip and run rather than an update, and the dialog says so
// (#720): without it, a missing "Update now" read as a broken update.
const RUNTIME_CHANGED = /^python dependencies changed\b/;

async function resolveInAppUpdatePlan(release, target) {
  const names = updaterAssetNames(target);
  if (!names) return null;
  const appAsset = findReleaseAsset(release, names.app);
  const appShaAsset = findReleaseAsset(release, `${names.app}.sha256`);
  const runtimeIdAsset = findReleaseAsset(release, names.runtimeId);
  if (!appAsset || !appShaAsset || !runtimeIdAsset) return null;
  const requiresAsset = names.requires ? findReleaseAsset(release, names.requires) : null;
  // A Linux release without its library list cannot be checked, so it is not
  // applied in place: the full download is always correct.
  if (names.requires && !requiresAsset) {
    console.info("[catalog] in-app update unavailable: the release lists no required libraries");
    return null;
  }

  const query = {
    appShaUrl: appShaAsset.browser_download_url,
    runtimeIdUrl: runtimeIdAsset.browser_download_url,
  };
  if (requiresAsset) query.requiresUrl = requiresAsset.browser_download_url;
  const check = await window.__TAURI__.core.invoke("check_app_update", { query });
  if (!check?.supported) {
    console.info("[catalog] in-app update unavailable:", check?.reason || "unknown");
    const missing = Array.isArray(check?.missingLibraries) ? check.missingLibraries : [];
    showMissingLibraries(missing);
    document.getElementById("releaseFullDownload")
      ?.classList.toggle("hidden", missing.length > 0 || !RUNTIME_CHANGED.test(String(check?.reason || "")));
    return null;
  }

  return { appUrl: appAsset.browser_download_url, appSha256: check.appSha256 };
}

function showInappError(message) {
  const errorEl = document.getElementById("releaseInappError");
  if (!errorEl) return;
  errorEl.textContent = `${i18nT("release.updateFailed")}: ${message}`;
  errorEl.classList.remove("hidden");
}

// Wires the download/apply buttons for a resolved plan. Returns false (and
// touches nothing) when this release has no in-app-updatable assets, so the
// caller can fall back to the plain download link.
async function wireInAppUpdate(target) {
  const downloadBtn = document.getElementById("releaseDownloadApp");
  const applyBtn = document.getElementById("releaseApplyUpdate");
  const inapp = document.getElementById("releaseInapp");
  const progress = document.getElementById("releaseInappProgress");
  const progressText = document.getElementById("releaseInappProgressText");
  const errorEl = document.getElementById("releaseInappError");
  if (!downloadBtn || !applyBtn || !latestRelease) return false;

  const plan = await resolveInAppUpdatePlan(latestRelease, target);
  if (!plan) return false;

  // The manual download stays visible alongside the auto-update pill: some
  // people would rather grab the zip, and it is the escape hatch if an in-app
  // update fails.
  inapp?.classList.remove("hidden");
  progress?.classList.add("hidden");
  errorEl?.classList.add("hidden");
  downloadBtn.disabled = false;
  applyBtn.disabled = false;
  downloadBtn.classList.remove("hidden");
  applyBtn.classList.add("hidden");

  // Indeterminate, not a byte-accurate bar. Real progress would mean listening
  // to the Rust download event, and this page is served over http by the Python
  // backend -- a remote origin, which the Tauri capability in
  // desktop/src-tauri/capabilities/default.json does not cover, so
  // `plugin:event|listen` is refused by the ACL. Granting a remote origin event
  // permissions would widen exactly the IPC surface #171 locked down, and the
  // app layer is ~5 MB. Not worth it. (App-defined commands like the invokes
  // below are not ACL-gated, which is why those work.)
  downloadBtn.onclick = async () => {
    errorEl?.classList.add("hidden");
    downloadBtn.disabled = true;
    if (progressText) progressText.textContent = i18nT("release.downloading");
    progress?.classList.remove("hidden");
    progress?.classList.add("indeterminate");
    try {
      await window.__TAURI__.core.invoke("download_app_update", { plan });
      progress?.classList.add("hidden");
      downloadBtn.classList.add("hidden");
      applyBtn.classList.remove("hidden");
    } catch (e) {
      console.warn("[catalog] download_app_update failed:", e);
      showInappError(String(e?.message || e));
      downloadBtn.disabled = false;
      progress?.classList.add("hidden");
    }
  };

  applyBtn.onclick = async () => {
    errorEl?.classList.add("hidden");
    applyBtn.disabled = true;
    if (progressText) progressText.textContent = i18nT("release.applying");
    progress?.classList.remove("hidden");
    try {
      // On success the app exits and relaunches -- this promise never resolves.
      await window.__TAURI__.core.invoke("apply_app_update");
    } catch (e) {
      console.warn("[catalog] apply_app_update failed:", e);
      showInappError(String(e?.message || e));
      applyBtn.disabled = false;
      progress?.classList.add("hidden");
    }
  };

  return true;
}

async function openReleaseDialog() {
  const dialog = document.getElementById("releaseDialog");
  if (!dialog || !latestRelease) return;
  const version = document.getElementById("releaseVersion");
  const notes = document.getElementById("releaseNotes");
  const download = document.getElementById("releaseDownload");
  const docker = document.getElementById("releaseDocker");
  const dockerCmd = document.getElementById("releaseDockerCmd");

  if (version) version.textContent = `v${normalizeVersion(latestRelease.tag_name)}`;
  // Shown again only when this release is found to need a full download.
  document.getElementById("releaseFullDownload")?.classList.add("hidden");
  // Shown again only when this release needs a library this machine lacks.
  showMissingLibraries([]);
  if (notes) {
    const body = (latestRelease.body || "").trim();
    notes.innerHTML = body
      ? renderReleaseNotes(body)
      : `<p>No release notes provided. See the full release on GitHub.</p>`;
    showBadgeTextOnError(notes);
  }

  // Server/Docker mode has no Tauri: updating is an image pull, not a file
  // download, and the client browser's OS/arch is irrelevant to the container.
  // Show the docker pull command instead of a (meaningless) desktop download.
  const serverMode = !window.__TAURI__?.core?.invoke;
  if (serverMode) {
    const tag = normalizeVersion(latestRelease.tag_name);
    if (dockerCmd) dockerCmd.textContent = `docker pull ghcr.io/stemdeckapp/stemdeck:${tag}`;
    docker?.classList.remove("hidden");
    download?.classList.add("hidden");
  } else if (download) {
    docker?.classList.add("hidden");
    const target = await getBuildTarget();

    // The manual download is always offered. On Windows, when the release can
    // be applied in place, an "Update now" pill appears beside it -- additive,
    // never a replacement, so the zip stays one click away either way.
    const picked = pickReleaseAsset(latestRelease, target);
    if (picked) {
      download.href = picked.url;
      download.textContent = i18nT("release.download");
    } else {
      // No matching asset (e.g. an arch we don't build): fall back to the
      // release page so the user can pick manually.
      download.href = latestRelease.html_url || RELEASES_URL;
      download.textContent = i18nT("release.viewDownload");
    }
    download.classList.remove("hidden");

    let usedInapp = false;
    if (updaterAssetNames(target)) {
      try {
        usedInapp = await wireInAppUpdate(target);
      } catch (e) {
        console.warn("[catalog] in-app update setup failed, falling back to link:", e);
      }
    }
    if (!usedInapp) {
      document.getElementById("releaseInapp")?.classList.add("hidden");
      document.getElementById("releaseDownloadApp")?.classList.add("hidden");
      document.getElementById("releaseApplyUpdate")?.classList.add("hidden");
    }
  }

  dialog.classList.remove("hidden");
}

function wireReleaseDialog() {
  const dialog = document.getElementById("releaseDialog");
  const close = document.getElementById("releaseClose");
  if (!dialog) return;
  const hide = () => dialog.classList.add("hidden");
  close?.addEventListener("click", hide);
  dialog.addEventListener("mousedown", (e) => {
    if (e.target === dialog) hide();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.code === "Escape") hide();
  });
}

async function checkForUpdate() {
  try {
    const res = await fetch(RELEASES_API, { headers: { Accept: "application/vnd.github+json" } });
    if (!res.ok) return;
    // The check itself succeeded, regardless of what it finds below — clear
    // any stale "update check failed" card (#401).
    dismissFailuresByKind("update");
    // One release, already chosen by the endpoint. The two checks are belt and
    // braces rather than the decision: this endpoint is documented to exclude
    // drafts and pre-releases, and if that ever stops being true the app should
    // stay quiet rather than inherit the change.
    const data = await res.json();
    if (!data || data.draft || data.prerelease || !data.tag_name) return;
    const latest = normalizeVersion(data.tag_name);
    // Offered only when strictly newer, read as PEP 440 so the tag form
    // (0.7.0-alpha.9) and the package form (0.7.0a9) are one version. Equal
    // is already current; a release older than the running build (a release
    // candidate ahead of the public release) would be a downgrade.
    if (!isNewerRelease(latest, currentVersion)) return;
    // Dev/source builds report a git-derived version (e.g. 0.7.0a5.dev3+g…) that
    // is *ahead* of the last release — don't nag them with an "update" banner.
    // A test build is 0.18.2.dev0: "dev" runs straight into its number, which
    // a word boundary after it never matched.
    if (isDevVersion(currentVersion)) return;

    let dismissed = null;
    try { dismissed = localStorage.getItem(DISMISSED_UPDATE_KEY); } catch (e) { console.warn(e); }
    if (dismissed === latest) return;

    // Keep the full release so the dialog can render notes + pick the download.
    latestRelease = data;

    const card = document.getElementById("notifReleaseCard");
    const desc = document.getElementById("notifReleaseDesc");
    const dismissBtn = document.getElementById("notifReleaseDismiss");

    if (desc) desc.textContent = `v${latest}`;
    card?.classList.remove("hidden");
    // The badge and empty state are shared with failure cards now, so they are
    // decided in one place from the full set rather than toggled from here.
    setReleasePending(true);

    // Clicking the card (anywhere but the dismiss button) opens the release dialog.
    card?.addEventListener("click", (e) => {
      if (e.target.closest("#notifReleaseDismiss")) return;
      openReleaseDialog();
    });

    dismissBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      try { localStorage.setItem(DISMISSED_UPDATE_KEY, latest); } catch (e) { console.warn(e); }
      card?.classList.add("hidden");
      setReleasePending(false);
    }, { once: true });
  } catch (e) {
    console.warn("[catalog] update check failed:", e);
    // Only report a genuine failure, not "we are offline": an update check that
    // cannot reach GitHub is not a StemDeck bug and must not file one.
    if (!(e instanceof TypeError)) {
      notifyFailure({
        kind: "update",
        message: i18nT("update.checkFailed"),
        detail: String(e?.message || e),
      });
    }
  }
}

function wireAboutDialog() {
  const btn = document.getElementById("aboutBtn");
  const dialog = document.getElementById("aboutDialog");
  const close = document.getElementById("aboutClose");
  const version = document.getElementById("aboutVersion");
  if (!btn || !dialog) return;

  if (version) version.textContent = `v${currentVersion}`;

  const open = () => dialog.classList.remove("hidden");
  const hide = () => dialog.classList.add("hidden");

  btn.addEventListener("click", open);
  close?.addEventListener("click", hide);
  dialog.addEventListener("mousedown", (e) => {
    if (e.target === dialog) hide();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.code === "Escape") hide();
  });
}

// The small glyph at the foot of a partner card: the Instagram mark for an
// Instagram profile, a generic link glyph for anything else.
function friendGlyph(url) {
  const instagram = /instagram\.com/i.test(url || "");
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", instagram ? "lib-friend-ig" : "lib-friend-link");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of instagram ? [IG_ICON_PATH] : LINK_ICON_PATHS) {
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

/** A link that opens outside the app, as every partner link does. */
function friendLink(url) {
  const a = document.createElement("a");
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  return a;
}

// One partner card: image (or initial badge), name, role, link glyph. A card
// with one `url` is a link as a whole. A card with several `links` cannot be:
// a link inside a link is invalid HTML, and which one a click follows is up to
// the browser. So it is a plain card with one labelled link per destination.
function friendCard(f) {
  const multi = Array.isArray(f.links) && f.links.length > 0;
  const a = multi ? document.createElement("div") : friendLink(f.url);
  a.className = multi ? "lib-friend lib-friend-multi" : "lib-friend";
  a.title = f.name;
  // The partner a card belongs to: the Guide reads it to name the card (helpMode.js).
  a.dataset.friend = f.name;

  // A recently added entry: a gold edge and a small "New" tag, dropped by removing
  // `isNew` from the entry once it has been up for a release or two.
  if (f.isNew) {
    a.classList.add("lib-friend-new");
    const tag = document.createElement("span");
    tag.className = "lib-friend-new-tag";
    tag.setAttribute("data-i18n", "friends.new");
    tag.textContent = i18nT("friends.new");
    a.appendChild(tag);
  }

  // A monogram badge (first initial) keeps the card on-brand when an entry has
  // no image, or when its image fails to load (e.g. before the asset is added).
  const makeMonogram = () => {
    const m = document.createElement("span");
    m.className = "lib-friend-monogram";
    m.textContent = (f.name || "?").trim().charAt(0).toUpperCase();
    m.setAttribute("aria-hidden", "true");
    return m;
  };

  // Fixed-height slot so names line up across a row whichever of the three
  // shapes (round avatar, wordmark, monogram) an entry ends up with.
  const media = document.createElement("span");
  media.className = "lib-friend-media";
  if (f.logo) {
    const img = document.createElement("img");
    img.className = f.avatar ? "lib-friend-avatar" : "lib-friend-logo";
    img.src = f.logo;
    img.alt = f.name;
    img.loading = "lazy";
    img.addEventListener("error", () => img.replaceWith(makeMonogram()));
    media.appendChild(img);
  } else {
    media.appendChild(makeMonogram());
  }
  a.appendChild(media);

  // Partner names are proper nouns and stay as-is; only the role is translated.
  const name = document.createElement("span");
  name.className = "lib-friend-name";
  name.textContent = f.name;
  a.appendChild(name);

  if (f.roleKey) {
    const role = document.createElement("span");
    role.className = "lib-friend-role";
    // data-i18n lets applyTranslations() re-resolve this on a language switch;
    // the textContent below is what shows until then.
    role.setAttribute("data-i18n", f.roleKey);
    role.textContent = i18nT(f.roleKey);
    a.appendChild(role);
  }

  if (!multi) {
    a.appendChild(friendGlyph(f.url));
    return a;
  }
  const row = document.createElement("span");
  row.className = "lib-friend-links";
  for (const link of f.links) {
    const l = friendLink(link.url);
    l.className = "lib-friend-pill";
    l.title = `${f.name}: ${link.label}`;
    l.append(friendGlyph(link.url), link.label);
    row.appendChild(l);
  }
  a.appendChild(row);
  return a;
}

// Stroked 24x24 glyphs for the featured card (Feather icons): a music note on
// the track button, since nothing plays in the app and a play triangle would
// say it does, and the arrow that marks a link leaving the app.
const MUSIC_ICON = { paths: ["M9 18V5l12-2v13"], circles: [[6, 18, 3], [18, 16, 3]] };
const EXTERNAL_ICON = { paths: ["M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6", "M15 3h6v6", "M10 14 21 3"], circles: [] };
const STAR_ICON_PATH = "M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z";

function strokeIcon(cls, { paths, circles }) {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", cls);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  for (const [cx, cy, r] of circles) {
    const c = document.createElementNS(SVGNS, "circle");
    c.setAttribute("cx", String(cx));
    c.setAttribute("cy", String(cy));
    c.setAttribute("r", String(r));
    svg.appendChild(c);
  }
  return svg;
}

function starIcon() {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("class", "featured-star");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVGNS, "path");
  p.setAttribute("d", STAR_ICON_PATH);
  svg.appendChild(p);
  return svg;
}

/** A span carrying an i18n key, so a language switch re-resolves it. */
function i18nSpan(cls, key, tag = "span") {
  const el = document.createElement(tag);
  el.className = cls;
  el.setAttribute("data-i18n", key);
  el.textContent = i18nT(key);
  return el;
}

/**
 * The featured artist card (#1092) above the partner grid: photo, the
 * "Featured artist" label, name, role (or the longer bio), the maintainer's quote, one track to
 * start with, and the artist's links. `paint` sets the text built from
 * templates, which data-i18n cannot re-resolve on a language switch.
 */
function featuredCard({ current }) {
  const { entry, member } = current;
  const section = document.createElement("section");
  section.className = "featured-artist";
  section.setAttribute("aria-labelledby", "featuredName");

  // A profile photo fills the square; a wordmark is shown whole on a padded
  // panel, as the grid letterboxes it, so its lettering is never cropped.
  const shape = imageShape(member);
  const photo = document.createElement("img");
  photo.className = shape === "logo" ? "featured-photo featured-photo-logo" : "featured-photo";
  if (member.logo) photo.src = member.logo;
  // The heading next to it names the artist; the photo adds no words.
  photo.alt = "";
  // No photo, or one that fails to load: the text takes the whole width.
  const noPhoto = () => {
    photo.remove();
    section.classList.add("featured-no-photo");
  };
  photo.addEventListener("error", noPhoto);
  if (shape === "none") noPhoto();
  else section.appendChild(photo);

  const body = document.createElement("div");
  body.className = "featured-body";

  const label = document.createElement("p");
  label.className = "featured-label";
  label.append(starIcon(), i18nSpan("", "friends.featured.label"));

  const name = document.createElement("h3");
  name.className = "featured-name";
  name.id = "featuredName";
  name.textContent = entry.name;

  body.append(label, name);
  // A long text about the artist (bioKey) replaces the short role line.
  const textKey = featuredTextKey(entry, member, i18nHasKey);
  if (textKey) {
    const isBio = textKey === entry.bioKey;
    body.appendChild(i18nSpan(isBio ? "featured-role featured-bio" : "featured-role", textKey, "p"));
  }

  // Optional, as the track is: an entry with no quote, or a key no table has
  // yet, draws no quote block rather than an empty one or the raw key.
  if (entry.quoteKey && i18nHasKey(entry.quoteKey)) {
    const quote = document.createElement("blockquote");
    quote.className = "featured-quote";
    quote.appendChild(i18nSpan("featured-quote-text", entry.quoteKey, "p"));
    body.appendChild(quote);
  }

  let track = null;
  let trackMeta = null;
  if (entry.track?.url) {
    body.appendChild(i18nSpan("featured-start", "friends.featured.startHere", "p"));
    // The whole row is one link: one place to press, one destination.
    track = friendLink(entry.track.url);
    track.className = "featured-track";
    const btn = document.createElement("span");
    btn.className = "featured-track-btn";
    btn.appendChild(strokeIcon("featured-icon", MUSIC_ICON));
    const text = document.createElement("span");
    text.className = "featured-track-text";
    const title = document.createElement("span");
    title.className = "featured-track-title";
    title.textContent = entry.track.title;
    trackMeta = document.createElement("span");
    trackMeta.className = "featured-track-meta";
    text.append(title, trackMeta);
    const listen = document.createElement("span");
    listen.className = "featured-track-listen";
    listen.append(i18nSpan("", "friends.featured.listen"), strokeIcon("featured-icon", EXTERNAL_ICON));
    track.append(btn, text, listen);
    body.appendChild(track);
  }

  const foot = document.createElement("div");
  foot.className = "featured-foot";
  const links = entry.links || [];
  if (links.length) {
    const row = document.createElement("div");
    row.className = "featured-links";
    for (const link of links) {
      const l = friendLink(link.url);
      l.className = "lib-friend-pill featured-pill";
      l.title = `${entry.name}: ${link.label}`;
      l.append(friendGlyph(link.url), link.label);
      row.appendChild(l);
    }
    foot.appendChild(row);
  }
  if (foot.childElementCount) body.appendChild(foot);
  section.appendChild(body);

  const paint = () => {
    if (track) {
      const kind = entry.track.kindKey ? i18nT(entry.track.kindKey) : "";
      trackMeta.textContent = kind && entry.track.year
        ? i18nT("friends.featured.release", { kind, year: entry.track.year })
        : kind || String(entry.track.year || "");
      track.setAttribute("aria-label", i18nT("friends.featured.trackAria", { title: entry.track.title, artist: entry.name }));
    }
  };
  paint();
  return { el: section, paint };
}

// Supporters dialog: a TV rail button opens a centered modal (like About) with
// the partner cards, grouped by category. Links open externally via the
// document-level a[target="_blank"] handler in main.js (Tauri open_url on
// desktop).
function wireSupportersDialog(languageReady) {
  const btn = document.getElementById("friendsBtn");
  const dialog = document.getElementById("friendsDialog");
  const close = document.getElementById("friendsClose");
  const grid = document.getElementById("friendsDialogGrid");
  if (!btn || !dialog) return;

  // Built on the first open rather than here: the categories are sorted on
  // their translated names, and this button is wired before the language has
  // been read.
  const fillGrid = () => {
    if (!grid || grid.dataset.ready === "1") return;
    grid.dataset.ready = "1";

    // The featured artist goes above the grid and out of it, so no one is
    // shown twice. With no entry there is no card, and the grid is whole.
    const pick = pickFeatured(FEATURED_ARTISTS, FRIEND_GROUPS);
    if (pick.current) {
      const card = featuredCard(pick);
      grid.before(card.el);
      onLanguageChange(card.paint);
    }
    const shown = groupsWithout(FRIEND_GROUPS, pick.current?.entry.name);

    // Two columns with a rule between them, rather than one long list. Six
    // sections stacked is taller than the dialog on any normal window, so the
    // whole thing scrolled and half the people on it were never seen.
    const columns = [document.createElement("div"), document.createElement("div")];
    const split = document.createElement("div");
    split.className = "lib-friends-split";
    split.setAttribute("aria-hidden", "true");
    for (const col of columns) col.className = "lib-friends-col";
    grid.append(columns[0], split, columns[1]);

    // Alphabetical, and sorted here rather than in FRIEND_GROUPS so that
    // adding someone never means finding the right line to put them on.
    //
    // Categories sort on the *translated* label, which is the only order that
    // reads as alphabetical to the person looking at it -- a fixed order taken
    // from the English names is arbitrary in the other ten languages. Members
    // sort on `name`, which is a proper noun and identical everywhere.
    // localeCompare so accents and case land where a reader expects them
    // (Dead roses next to Dlima, not after Z).
    const collator = new Intl.Collator(getLanguage(), { sensitivity: "base", numeric: true });
    const groups = shown.map((group) => ({
      ...group,
      label: i18nT(group.labelKey),
      members: [...group.members].sort((a, b) => collator.compare(a.name, b.name)),
    })).sort((a, b) => collator.compare(a.label, b.label));

    // Where to break between the two columns. Counting sections was a fixed
    // split at three, which only balanced while every category had the same
    // number of people in it; the moment one grew to two rows of cards, one
    // side ran past the bottom of the dialog and the other stopped halfway.
    //
    // So measure in rows instead: a heading plus however many rows of cards
    // the category needs, and break wherever the two sides come out closest.
    const PER_ROW = 4;
    const HEADING = 0.35; // a heading is roughly a third of a card row
    const weights = groups.map((g) => HEADING + Math.ceil(g.members.length / PER_ROW));
    const total = weights.reduce((a, b) => a + b, 0);
    let best = { at: 1, gap: Infinity };
    let run = 0;
    for (let k = 1; k < groups.length; k++) {
      run += weights[k - 1];
      const gap = Math.abs(run - (total - run));
      if (gap < best.gap) best = { at: k, gap };
    }

    groups.forEach((group, i) => {
      const col = columns[i < best.at ? 0 : 1];
      const label = document.createElement("h3");
      label.className = "lib-friends-cat";
      label.setAttribute("data-i18n", group.labelKey);
      label.textContent = group.label;
      col.appendChild(label);
      const row = document.createElement("div");
      row.className = "lib-friends-row";
      for (const f of group.members) row.appendChild(friendCard(f));
      col.appendChild(row);
    });
  };

  // As the Donate dialog (donate.js): opening moves focus to the close
  // button, so Esc reaches the handler below and Tab starts inside the
  // dialog; closing gives focus back to what opened it. Without this, focus
  // stayed on the rail button behind the backdrop, and Esc never arrived.
  // With the Guide on, its own Esc handler takes the first press and turns
  // the Guide off; the next press closes the dialog, as Donate does.
  let opener = null;
  const open = () => {
    fillGrid();
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : btn;
    dialog.classList.remove("hidden");
    close?.focus();
  };
  const hide = () => {
    if (dialog.classList.contains("hidden")) return;
    dialog.classList.add("hidden");
    const back = opener?.isConnected && opener.getClientRects().length ? opener : btn;
    back.focus();
    opener = null;
  };
  btn.addEventListener("click", () => languageReady.then(open));
  close?.addEventListener("click", hide);
  dialog.addEventListener("mousedown", (e) => {
    if (e.target !== dialog) return;
    // Kept from moving focus to the page, so it can go back to the opener.
    e.preventDefault();
    hide();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      hide();
      return;
    }
    keepTabInside(dialog, e);
  });
}

// Ground truth for "done" <-> "unavailable" is the server (it checks the
// stems folder on disk), catching a job whose registry entry survived but
// whose files did not - something mere presence in `jobs` cannot tell apart
// from a healthy one. Shared by the passive startup sync and the
// user-triggered "Resync" button so both apply the same rule.
function reconcileAvailability(jobs) {
  const serverIds = new Set(jobs.map((j) => j.job_id));
  const serverStatus = new Map(jobs.map((j) => [j.job_id, j.status]));
  const trashIds = new Set(getTrashFolder()?.items || []);
  for (const [id, t] of Object.entries(tracks)) {
    if (trashIds.has(id)) continue;
    if (t.status !== "done" && t.status !== "unavailable") continue;
    if (serverIds.has(id)) t.status = serverStatus.get(id) === "unavailable" ? "unavailable" : "done";
    else if (t.status === "done") t.status = "unavailable"; // gone from the registry entirely
  }
  saveState();
  render();
}

/**
 * Push this device's Trash up to the server.
 *
 * Every install that predates server-side Trash has a local bin the backend
 * knows nothing about, and those tracks are exactly the ones showing up on the
 * user's phone. One pass on load fixes them, and it doubles as the retry for
 * any syncTrashToServer call that failed while offline.
 *
 * One-way on purpose. Letting the server's answer win here would mean a failed
 * restore silently re-binning the track on the next load, and the desktop is
 * the only client with a Trash to be authoritative about.
 */
function reconcileTrashWithServer(jobs, trashIds) {
  for (const state of jobs) {
    const shouldBeTrashed = trashIds.has(state.job_id);
    if (shouldBeTrashed === (state.trashed_at != null)) continue;
    syncTrashToServer(state.job_id, shouldBeTrashed);
  }
}

async function syncWithServer() {
  try {
    // trashed=include, because this side keeps its own view of the library and
    // needs the whole registry to reconcile against. The default list leaves
    // trashed jobs out -- right for the phone, which has no Trash of its own,
    // and wrong here: reconcileAvailability would read every one of them as
    // "gone from the registry" and mark the user's binned tracks unavailable.
    const res = await fetch("/api/jobs?trashed=include", { cache: "no-store" });
    if (!res.ok) return;
    const jobs = await res.json();
    const trashIds = new Set(getTrashFolder()?.items || []);
    const deletedIds = getDeletedJobIds();
    reconcileTrashWithServer(jobs, trashIds);
    let backfilled = false;
    for (const state of jobs) {
      const known = tracks[state.job_id];
      if (known) {
        if (applyServerFavorite(known, state)) backfilled = true;
        if (known.renameTo) {
          // A song brought back by a restore, still to get its old name.
          if (state.status === "done") keepRenamedTitle(state.job_id);
        } else if (applyServerTitleFromState(known, state)) {
          backfilled = true;
        }
        // Tracks saved before the server reported a format (#690) only learn
        // it when they are opened. Taking it from here instead means the
        // whole library shows its icons at startup.
        if (!known.sourceFormat && state.source_format) {
          known.sourceFormat = state.source_format;
          backfilled = true;
        }
        // A row stamped by this browser's clock in an earlier session takes
        // the server's time, which the Queue orders by (#978).
        const createdAt = addedAt(state.created_at, known.createdAt);
        if (known.createdAt !== createdAt) {
          known.createdAt = createdAt;
          backfilled = true;
        }
        // Likewise the band the server found while the job ran (#699), for a
        // track added before its import finished. Never over one already
        // saved on the track.
        if (!known.artist && libraryArtist(state.artist)) {
          known.artist = libraryArtist(state.artist);
          backfilled = true;
        }
        // And the identity and the work behind a soundtrack, the same way.
        if (!known.identity && libraryIdentity(state.identity)) {
          known.identity = libraryIdentity(state.identity);
          backfilled = true;
        }
        if (!known.work && libraryWork(state.work)) {
          known.work = libraryWork(state.work);
          backfilled = true;
        }
        // The link of a quantized copy made in another window (#1423).
        if ("derived_from" in state
          && JSON.stringify(known.derivedFrom ?? null) !== JSON.stringify(state.derived_from ?? null)) {
          known.derivedFrom = state.derived_from ?? null;
          backfilled = true;
        }
        // Versions made in another window or on another device (#804).
        if (Array.isArray(state.versions)
          && (JSON.stringify(known.versions) !== JSON.stringify(state.versions)
            || known.activeVersion !== state.active_version)) {
          known.versions = state.versions;
          known.activeVersion = state.active_version ?? null;
          backfilled = true;
        }
        continue;
      }
      if (trashIds.has(state.job_id)) continue;   // soft-deleted, skip
      if (deletedIds.has(state.job_id)) continue; // hard-deleted, skip
      const track = stateMetadataToTrack(state, { id: state.job_id, status: state.status });
      track.id = state.job_id;
      if (state.favorite) track.favorite = true;
      addTrackToLibrary(track);
    }
    if (backfilled) {
      saveState();
      render();
      const favBtn = document.getElementById("fav-btn");
      const current = tracks[_currentTrackId];
      if (favBtn && current) paintFavButton(favBtn, Boolean(current.favorite));
    }
    reconcileAvailability(jobs);
    settleStaleProcessingTracks();
  } catch (e) { console.warn("[catalog] failed to load jobs from backend:", e); }
}

/**
 * Ask the server where every track this side still calls "processing" stands.
 *
 * A job is only settled here when it leaves the queue while the page watches
 * it. One that stopped, failed or finished while the app was closed never left
 * the queue in front of this page, so its row said "processing" for good: the
 * song trashed mid-extraction in #748 sat in the Trash that way after a
 * restart. completeSettledJob takes whatever the server says, so a job that
 * really is still waiting just keeps its status.
 */
function settleStaleProcessingTracks() {
  for (const [id, track] of Object.entries(tracks)) {
    if (PROCESSING_STATUSES.has(track.status)) completeSettledJob(id);
  }
}

// ─── Settings menu + Library editor ───

let libraryEditor = null;
// Settings > Recording (static/js/capture/recordingSettings.js), built on first
// visit. Loaded on demand: the capture modules are only needed once someone
// opens the tab, and importing them here would tie catalog.js into the
// transport's module graph at load time.
let recordingPane = null;
let recordingPaneToken = 0;
// Settings > Controllers (controller/controllersSettings.js), built on first
// visit, for the same reason: most people never open it.
let controllersPane = null;
let controllersPaneToken = 0;

async function enterControllersPane(overlay) {
  if (controllersPane) { controllersPane.enter(); return; }
  const token = ++controllersPaneToken;
  try {
    const { buildControllersPane } = await import("./controller/controllersSettings.js");
    if (token !== controllersPaneToken || libraryEditor !== overlay) return;
    controllersPane = buildControllersPane(overlay.querySelector('[data-pane="controllers"]'), {
      closeSettings: () => closeLibraryEditor(),
    });
    if (!overlay.querySelector('.settings-pane[data-pane="controllers"]')?.classList.contains("hidden")) {
      controllersPane.enter();
    }
  } catch (e) {
    console.warn("[catalog] controller settings failed to load:", e);
  }
}

/** Open Settings on the Controllers tab: the footer indicator's right-click. */
function openControllersSettings() {
  if (!libraryEditor) document.getElementById("settingsBtn")?.click();
  libraryEditor?.querySelector('.settings-tab[data-tab="controllers"]')?.click();
}
document.addEventListener("ctl:settings", openControllersSettings);

async function enterRecordingPane(overlay) {
  if (recordingPane) { recordingPane.enter(); return; }
  const token = ++recordingPaneToken;
  try {
    const { buildRecordingPane } = await import("./capture/recordingSettings.js");
    // Settings closed, or another tab picked, while the module loaded.
    if (token !== recordingPaneToken || libraryEditor !== overlay) return;
    recordingPane = buildRecordingPane(overlay.querySelector('[data-pane="recording"]'));
    if (!overlay.querySelector('.settings-pane[data-pane="recording"]')?.classList.contains("hidden")) {
      recordingPane.enter();
    }
  } catch (e) {
    console.warn("[catalog] recording settings failed to load:", e);
  }
}
let libraryEditorOnKey = null;

// The settings modal has a lot of server-fetched, dynamically-computed text
// (resolved device suffix, out-of-sync status, stems-location message, ...)
// that a generic data-i18n re-apply pass can't safely re-derive after a
// language switch. Simplest robust fix: if the modal is open when the
// language changes, just rebuild it from scratch -- openLibraryEditor()
// already re-fetches everything fresh and is safe to call while already open
// (it closes any existing instance first).
onLanguageChange(() => {
  if (libraryEditor) openLibraryEditor();
});

// Library list rows bake their subtitle/placeholder/empty-state text into
// plain innerHTML at render time (no data-i18n hooks to re-resolve), so a
// generic applyTranslations() pass can't fix an already-rendered list --
// rebuild it explicitly on language switch (same reasoning as the editor
// listener above).
onLanguageChange(() => render());

// Human-readable "Location" for a track: the imported filename for local
// uploads, otherwise the source URL.
function libraryLocation(sourceUrl) {
  if (!sourceUrl) return "—";
  if (sourceUrl.startsWith("local:")) return sourceUrl.slice(6) || i18nT("library.importedFile");
  return sourceUrl;
}

// Count library tracks (excluding Trash) whose audio is gone.
function libraryUnavailableCount() {
  const trashIds = new Set(getTrashFolder()?.items || []);
  return Object.entries(tracks)
    .filter(([id, t]) => !trashIds.has(id) && t.status === "unavailable").length;
}

// Update the editor's footer line with the out-of-sync count (red) or an
// all-clear message. Safe no-op when the editor isn't open.
function refreshLibrarySyncSummary() {
  const statusEl = libraryEditor?.querySelector(".library-editor-status");
  if (!statusEl) return;
  const n = libraryUnavailableCount();
  statusEl.classList.toggle("out-of-sync", n > 0);
  statusEl.textContent = n > 0
    ? i18nPlural("settings.outOfSync.summary", n)
    : i18nT("settings.outOfSync.allSynced");
  // The same count on Library in the navigation, so it shows from any section.
  const badge = libraryEditor.querySelector('.settings-tab[data-tab="library"] .settings-tab-badge');
  if (badge) {
    badge.hidden = n === 0;
    badge.textContent = n > 0 ? String(n) : "";
    badge.title = n > 0 ? statusEl.textContent : "";
  }
}

// Also a click handler, so its argument may be an Event: only an explicit
// { restoreFocus: false } (the rebuild after a language change) keeps focus.
function closeLibraryEditor(opts) {
  const restoreFocus = opts?.restoreFocus !== false;
  const wasOpen = Boolean(libraryEditor);
  // Release the microphone and camera the Recording tab may hold.
  recordingPane?.dispose();
  recordingPane = null;
  recordingPaneToken++;
  controllersPane?.leave();
  controllersPane = null;
  controllersPaneToken++;
  if (libraryEditorOnKey) {
    document.removeEventListener("keydown", libraryEditorOnKey);
    libraryEditorOnKey = null;
  }
  closeResetConfirm();
  libraryEditor?.remove();
  libraryEditor = null;
  if (wasOpen && restoreFocus) {
    // Back to what opened Settings; the Settings button when that has gone
    // (the recording panel closes itself on the way to Settings).
    const back = settingsOpener?.isConnected && settingsOpener.getClientRects().length
      ? settingsOpener
      : document.getElementById("settingsBtn");
    settingsOpener = null;
    back?.focus?.({ preventScroll: true });
  }
}

// Fill the editor's table body from `tracks` (skips Trash). Built via DOM +
// textContent — titles/URLs are untrusted (YouTube/SoundCloud) so never
// interpolate them into innerHTML.
function renderLibraryRows(tbody) {
  tbody.textContent = "";
  const trashIds = new Set(getTrashFolder()?.items || []);
  // Only out-of-sync (audio missing) tracks — this table sits next to Resync.
  const entries = Object.entries(tracks)
    .filter(([id, t]) => !trashIds.has(id) && t.status === "unavailable")
    .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));

  if (!entries.length) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 3;
    td.className = "library-editor-empty";
    td.textContent = i18nT("settings.stemsLocation.inSync");
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const [id, t] of entries) {
    const tr = document.createElement("tr");
    tr.dataset.id = id;
    if (t.status === "unavailable") tr.className = "unavailable";

    const name = document.createElement("td");
    name.className = "le-name";
    name.textContent = t.title || "—";
    name.title = t.title || "";
    if (t.status === "unavailable") {
      const badge = document.createElement("span");
      badge.className = "le-badge";
      badge.textContent = i18nT("status.unavailable");
      name.appendChild(badge);
    }

    const source = document.createElement("td");
    source.className = "le-source";
    source.textContent = deriveSource(t.sourceUrl);

    const loc = document.createElement("td");
    loc.className = "le-loc";
    const locText = libraryLocation(t.sourceUrl);
    loc.textContent = locText;
    loc.title = locText;

    tr.append(name, source, loc);
    tbody.appendChild(tr);
  }
}

// "Make StemDeck available on your network" toggle. The backend gates LAN
// access on a runtime flag (GET/POST /api/settings), and loopback is always
// allowed, so the owner can't lock themselves out of this control. On a
// server that is the whole of it and it applies live. The desktop app also
// listens on loopback only while it is off (#859), so there a change restarts
// the backend: see restartForNetwork.
function networkSettingsHtml() {
  return `
    <div class="settings-section">
      <div class="settings-row">
        <div class="settings-row-text">
          <div class="settings-row-title" data-i18n="settings.network.allowTitle">Make StemDeck available on your network</div>
          <div class="settings-row-desc" data-i18n="settings.network.allowDesc">Let other devices (like your phone) open StemDeck at the address below.</div>
          <div class="settings-row-desc settings-lock-note" data-i18n="settings.network.lockNote">Read-only when StemDeck is started in server mode — network access is then set by your server configuration.</div>
        </div>
        <label class="settings-switch">
          <input type="checkbox" class="net-access-input" />
          <span class="settings-switch-track"><span class="settings-switch-thumb"></span></span>
        </label>
      </div>
      <div class="settings-net hidden">
        <div class="settings-net-warn hidden"></div>
        <div class="settings-net-qr"></div>
      </div>
    </div>
  `;
}

/** Long paths are truncated from the LEFT: the folder name is what the user
 *  needs to see, and the leading /Users/... is the part they already know.
 *  Done here rather than with CSS -- the direction:rtl trick that gives a
 *  leading ellipsis also moves the path's leading slash to the far end, so
 *  /private/tmp/x renders as tmp/x/ and reads like a different path. */
export function shortenPath(path, max = 52) {
  const text = String(path ?? "");
  if (text.length <= max) return text;
  return "…" + text.slice(text.length - (max - 1));
}

function formatSize(bytes) {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

// Where extracted stems live (#354). Documents is a fine default until you
// notice it is syncing tens of gigabytes to iCloud.
// The folder dragged audio lands in. Desktop only: the drag gesture it serves
// does not exist anywhere else, so the row is removed rather than shown inert.
async function wireExportsLocation(overlay) {
  const row = overlay.querySelector(".exports-location-row");
  const pathEl = overlay.querySelector(".exports-location-path");
  const btn = overlay.querySelector(".set-exports-location");
  const msg = overlay.querySelector(".exports-location-msg");
  const invoke = window.__TAURI__?.core?.invoke;
  if (!row || !pathEl || !btn) return;
  if (!invoke) {
    row.remove();
    return;
  }

  const show = (dir) => {
    pathEl.textContent = dir;
    pathEl.title = dir;
  };

  try {
    const dir = await invoke("current_exports_dir");
    // A shell too old to know the command resolves it to null rather than
    // failing, which would otherwise put the word "null" in the row.
    if (!dir) {
      row.remove();
      return;
    }
    show(dir);
  } catch (e) {
    console.warn("[settings] could not read the exports location:", e);
    row.remove();
    return;
  }

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const picked = await invoke("pick_exports_folder");
      if (picked) show(picked);
    } catch (e) {
      console.warn("[settings] exports folder picker failed:", e);
      // Not saved because the library list cannot be reached (#1023): the
      // page-wide message with Try again says so too.
      noteStoreUnavailable(e);
      if (msg) {
        msg.textContent = i18nT("settings.exportsLocation.pickerFailed");
        msg.className = "exports-location-msg error";
      }
    } finally {
      btn.disabled = false;
    }
  });
}

// External editors: which REAPER "Open in REAPER" launches. Desktop only,
// like the exports folder: the browser cannot launch anything, so the whole
// group goes. The path is kept by the desktop shell, never by this page.
async function wireExternalEditors(overlay) {
  const group = overlay.querySelector(".settings-group-external-editors");
  const pathEl = overlay.querySelector(".reaper-app-path");
  const choose = overlay.querySelector(".set-reaper-app");
  const reset = overlay.querySelector(".reset-reaper-app");
  const msg = overlay.querySelector(".reaper-app-msg");
  const invoke = window.__TAURI__?.core?.invoke;
  if (!group || !pathEl || !choose) return;
  if (!invoke) {
    group.remove();
    return;
  }

  const setMessage = (text, kind = "") => {
    if (!msg) return;
    msg.textContent = text || "";
    msg.className = `reaper-app-msg${kind ? " " + kind : ""}`;
  };
  const show = (status) => {
    const found = status?.path || "";
    pathEl.textContent = found
      ? `${found}${status.source === "detected" ? ` ${i18nT("settings.reaper.foundSuffix")}` : ""}`
      : i18nT("settings.reaper.notFound");
    pathEl.title = found;
    if (reset) reset.hidden = status?.source !== "chosen" && !status?.chosen_missing;
    if (status?.chosen_missing) {
      setMessage(i18nT("settings.reaper.chosenMissing", { path: status.chosen_missing }), "error");
    } else {
      setMessage("");
    }
  };

  try {
    const status = await invoke("reaper_status");
    // An older shell without the command: no row rather than a wrong one.
    if (!status) {
      group.remove();
      return;
    }
    show(status);
  } catch (e) {
    console.warn("[settings] could not look for REAPER:", e);
    group.remove();
    return;
  }

  choose.addEventListener("click", async () => {
    choose.disabled = true;
    try {
      const status = await invoke("pick_reaper_app");
      if (status) show(status);
    } catch (e) {
      console.warn("[settings] REAPER picker failed:", e);
      // A store out of reach (#1023) is reported page-wide; its error is the
      // shell's own words, never shown here.
      const unreachable = noteStoreUnavailable(e);
      setMessage(!unreachable && typeof e === "string" && e ? e : i18nT("settings.reaper.pickerFailed"), "error");
    } finally {
      choose.disabled = false;
    }
  });
  reset?.addEventListener("click", async () => {
    reset.disabled = true;
    try {
      show(await invoke("reset_reaper_app"));
    } catch (e) {
      console.warn("[settings] REAPER reset failed:", e);
      noteStoreUnavailable(e);
    } finally {
      reset.disabled = false;
    }
  });
}

async function wireStemsLocation(overlay) {
  const pathEl = overlay.querySelector(".stems-location-path");
  const sizeEl = overlay.querySelector(".stems-location-size");
  const btn = overlay.querySelector(".set-stems-location");
  const cancelBtn = overlay.querySelector(".cancel-stems-move");
  const msg = overlay.querySelector(".stems-location-msg");
  if (!pathEl || !btn) return;

  const hideRow = () =>
    overlay.querySelector(".stems-location")?.closest(".settings-row")?.remove();

  const setMessage = (text, kind = "") => {
    if (!msg) return;
    msg.textContent = text || "";
    msg.className = `stems-location-msg${kind ? " " + kind : ""}`;
  };

  const apply = (d) => {
    pathEl.textContent = shortenPath(d.path);
    pathEl.title = d.path;
    if (sizeEl) sizeEl.textContent = formatSize(d.bytes);
    // Reopening Settings after a move, before the restart, should still say so.
    if (d.restart_required) setMessage(i18nT("settings.stemsLocation.restartNote"), "ok");
    // A move that started and has not finished, this run or before the last
    // quit (#1167 review): the same folder finishes it.
    if (d.unfinished) setMessage(i18nT("settings.stemsLocation.unfinished", { path: d.unfinished }), "error");
    // Offered while such a move waits; the backend decides from the disk
    // whether it can still be cancelled, and says which folder holds what
    // when it cannot.
    if (cancelBtn) cancelBtn.hidden = !d.unfinished;
  };

  // Read where the stems are again rather than trust the answer that changed
  // it: the GET reports the size and any move still waiting.
  const refresh = async (fallbackPath) => {
    try {
      const again = await fetch("/api/settings/stems-location", { cache: "no-store" });
      if (again.ok) {
        apply(await again.json());
        return;
      }
    } catch (e) {
      console.warn("[settings] refresh failed:", e);
    }
    apply({ path: fallbackPath, bytes: 0 });
  };

  // Only the desktop shell can move the library (#1167 review): it holds the
  // library list's saves while the list moves, and the backend accepts the
  // move from nothing else. With no shell there is nothing to offer.
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) {
    hideRow();
    return;
  }

  // The backend decides whether this setting exists at all -- it is false on a
  // server, Docker or Unraid deployment, where storage comes from a mounted
  // volume the operator chose and moving it from inside the app would fight the
  // mount. Asking it keeps that judgement in one place.
  try {
    const r = await fetch("/api/settings/stems-location", { cache: "no-store" });
    if (!r.ok) {
      hideRow();
      return;
    }
    const data = await r.json();
    if (!data.editable) {
      hideRow();
      return;
    }
    apply(data);
  } catch (e) {
    console.warn("[settings] could not read the stems location:", e);
    hideRow();
    return;
  }

  btn.addEventListener("click", async () => {
    let picked = null;
    try {
      picked = await invoke("pick_stems_folder");
    } catch (e) {
      console.warn("[settings] folder picker failed:", e);
      setMessage(i18nT("settings.stemsLocation.pickerFailed"), "error");
      return;
    }
    if (!picked) return; // cancelled

    btn.disabled = true;
    setMessage(i18nT("settings.stemsLocation.moving"));
    try {
      // The changes made to the library while the stems moved could not be
      // saved, said after what the move itself did.
      let heldNotSaved = "";
      // The shell asks for the move itself: the songs, then the library list
      // as one unit while it holds the list's saves, which used to land in
      // the old folder (#1167). The answer is the backend's, as fetch had it;
      // status 0 when its last part could not reach the backend. Saves held
      // that could not be written are said whatever the answer.
      let moved;
      try {
        moved = await invoke("move_stems_location", { path: picked });
      } catch (e) {
        console.warn("[settings] move failed:", e);
        // The library list cannot be reached: the page stops and says so
        // (main.js), as for any store command.
        if (noteStoreUnavailable(e)) {
          setMessage("");
        } else if (String(e?.message ?? e).startsWith("stems-move-running")) {
          // A move this page did not start: one begun before it loaded.
          setMessage(i18nT("settings.stemsLocation.alreadyMoving"), "error");
        } else {
          setMessage(i18nT("settings.stemsLocation.serverUnreachable"), "error");
        }
        return;
      }
      if (moved.heldError) {
        console.warn("[settings] changes held during the move were not saved:", moved.heldError);
        heldNotSaved = i18nT("settings.stemsLocation.heldNotSaved");
      }
      if (!moved.status) {
        setMessage(
          [i18nT("settings.stemsLocation.serverUnreachable"), heldNotSaved].filter(Boolean).join(" "),
          "error",
        );
        return;
      }
      const ok = moved.status >= 200 && moved.status < 300;
      const data = moved.body && typeof moved.body === "object" ? moved.body : {};
      const say = (text, kind) =>
        setMessage([text, heldNotSaved].filter(Boolean).join(" "), heldNotSaved ? "error" : kind);
      if (!ok) {
        // A move left waiting now offers its cancel without reopening
        // Settings; the failure is said after.
        await refresh(pathEl.title);
        say(codeMessage(data) || data.detail || i18nT("settings.stemsLocation.moveFailed"), "error");
        return;
      }
      await refresh(data.path);
      if (data.persisted === false) {
        // The physical move genuinely succeeded (moved_entries is real) --
        // but settings.json didn't take the new path, so a restart right now
        // would read the OLD default back while the library sits at the new
        // folder (#403). Say so plainly rather than the usual "ok" message.
        say(i18nPlural("settings.stemsLocation.movedPersistFailed", data.moved_entries), "error");
      } else {
        say(i18nPlural("settings.stemsLocation.movedOk", data.moved_entries), "ok");
      }
    } catch (e) {
      console.warn("[settings] move failed:", e);
      setMessage(i18nT("settings.stemsLocation.serverUnreachable"), "error");
    } finally {
      btn.disabled = false;
    }
  });

  // A move that waits to be finished, cancelled when the disk shows no song
  // has left the old folder (#1167 review). The backend removes only the
  // copies the old folder holds whole, and refuses while a move runs.
  cancelBtn?.addEventListener("click", async () => {
    btn.disabled = true;
    cancelBtn.disabled = true;
    try {
      const r = await fetch("/api/settings/stems-location/cancel", { method: "POST" });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        setMessage(codeMessage(data) || data.detail || i18nT("settings.stemsLocation.moveFailed"), "error");
        return;
      }
      await refresh(data.path);
      setMessage(i18nT("settings.stemsLocation.cancelled", { path: data.path }), "ok");
    } catch (e) {
      console.warn("[settings] cancelling the move failed:", e);
      setMessage(i18nT("settings.stemsLocation.serverUnreachable"), "error");
    } finally {
      btn.disabled = false;
      cancelBtn.disabled = false;
    }
  });
}

// Where the models are kept (#1252). The backend decides whether the row
// exists (desktop app, no STEMDECK_MODELS_DIR, torch's folder inside the
// models folder), checks the folder picked, moves the models and saves the
// choice; this side picks the folder and says what happened.
async function wireModelsLocation(overlay) {
  const group = overlay.querySelector(".models-location-group");
  const pathEl = overlay.querySelector(".models-location-path");
  const sizeEl = overlay.querySelector(".models-location-size");
  const btn = overlay.querySelector(".set-models-location");
  const msg = overlay.querySelector(".models-location-msg");
  if (!group || !pathEl || !btn) return;

  const removeRow = () => group.remove();
  const setMessage = ({ text, kind }) => {
    if (!msg) return;
    msg.textContent = text || "";
    msg.className = `models-location-msg${kind ? " " + kind : ""}`;
  };
  const apply = (d) => {
    pathEl.textContent = shortenPath(d.path);
    pathEl.title = d.path;
    if (sizeEl) sizeEl.textContent = locationSize(d, i18nT, getLanguage());
    setMessage(locationNote(d, i18nT));
    // After a move only the restart helps: a second move is refused anyway.
    btn.disabled = Boolean(d.restart_required || d.moving);
  };
  const read = async () => {
    const r = await fetch("/api/settings/models-location", { cache: "no-store" });
    if (!r.ok) return null;
    const d = await r.json();
    return isLocationAnswer(d) ? d : null;
  };

  // The folder picker is the shell's, and so is the only window the backend
  // takes a move from. With no shell there is nothing to offer.
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) {
    removeRow();
    return;
  }
  try {
    const d = await read();
    if (!d?.editable) {
      removeRow();
      return;
    }
    apply(d);
    group.hidden = false;
  } catch (e) {
    console.warn("[settings] could not read the models location:", e);
    removeRow();
    return;
  }

  btn.addEventListener("click", async () => {
    let picked = null;
    try {
      picked = await invoke("pick_models_folder");
    } catch (e) {
      console.warn("[settings] folder picker failed:", e);
      setMessage({ text: i18nT("settings.stemsLocation.pickerFailed"), kind: "error" });
      return;
    }
    if (!picked) return; // cancelled

    btn.disabled = true;
    setMessage({ text: i18nT("settings.modelsLocation.moving"), kind: "" });
    let note;
    try {
      const r = await fetch("/api/settings/models-location", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: picked }),
      });
      const body = await r.json().catch(() => ({}));
      note = r.ok ? movedNote(body, i18nT) : refusedNote(body, i18nT, getLanguage());
    } catch (e) {
      console.warn("[settings] moving the models failed:", e);
      note = { text: i18nT("settings.stemsLocation.serverUnreachable"), kind: "error" };
    }
    // Read where the models are again rather than trust the answer: the GET
    // has the size, and keeps Change shut until the restart after a move.
    try {
      const again = await read();
      if (again) apply(again);
      else btn.disabled = false;
    } catch (e) {
      console.warn("[settings] refresh failed:", e);
      btn.disabled = false;
    }
    setMessage(note);
  });
}

// Language picker: purely a client-side/cosmetic preference (no server
// behavior depends on it), so it's read/written via setLanguage() (i18n.js,
// storeGet/storeSet under "stemdeck.language") rather than the /api/settings
// round trip the rest of this modal uses -- see i18n.js's module comment for
// why that split matches the app's existing convention.
function wireLanguageSetting(overlay) {
  const sel = overlay.querySelector(".set-language");
  if (!sel) return;
  sel.innerHTML = LANGUAGES.map(
    (l) => `<option value="${l.code}">${esc(l.flag)} ${esc(l.name)}</option>`,
  ).join("");
  sel.value = getLanguage();
  sel.addEventListener("change", () => setLanguage(sel.value));
}

// Waveform detail: a slider over the DETAIL_LEVELS of waveBars.js. Client-side
// only, like the language: it changes how this screen draws, and the studio
// redraws its lanes as the slider moves (player.js listens through waveDetail.js).
// The word for the level is the slider's spoken value (aria-valuetext) as well as
// the text beside it, so a screen reader says "Finer", not "2".
function wireWaveDetailSetting(overlay) {
  const input = overlay.querySelector(".set-wave-detail");
  const label = overlay.querySelector(".set-wave-detail-value");
  if (!input || !label) return;
  const show = () => {
    const word = i18nT(`settings.waveDetail.level.${getWaveDetail()}`);
    input.value = String(getWaveDetail());
    input.setAttribute("aria-valuetext", word);
    label.textContent = word;
  };
  show();
  input.addEventListener("input", () => { setWaveDetail(input.value); show(); });
}

// A key the user pastes for a lookup service (Settings > Song details): the
// AcoustID key for song identification (app/pipeline/identify.py) and the
// Discogs token for band profiles. The server never hands one back, only
// whether one is set and its last two characters, so the field starts empty
// every time and the line under it says which is saved. Saved on the button,
// not on change: a half-typed key must not be sent, and a refused one has to
// say so.
async function wireSecretSetting(overlay, spec) {
  const input = overlay.querySelector(spec.input);
  const saveBtn = overlay.querySelector(spec.save);
  const clearBtn = overlay.querySelector(spec.clear);
  const msg = overlay.querySelector(spec.msg);
  if (!input || !saveBtn || !clearBtn || !msg) return;

  let isSet = false;
  const show = (d) => {
    isSet = d?.[spec.setField] === true;
    msg.classList.remove("error");
    msg.textContent = isSet
      ? i18nT(`${spec.keys}.saved`, { tail: d[spec.tailField] || "" })
      : i18nT(`${spec.keys}.none`);
  };
  const syncSave = () => { saveBtn.disabled = !input.value.trim(); };

  const send = async (value) => {
    saveBtn.disabled = true;
    clearBtn.disabled = true;
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [spec.field]: value }),
      });
      if (r.ok) {
        input.value = "";
        show(await r.json());
      } else {
        // The server's detail is English; the translated line reads right in
        // every language. The typed key stays in the field to be corrected.
        // One the service itself refused gets a line saying which to use.
        const detail = (await r.json().catch(() => null))?.detail;
        const refused = detail === spec.refusedDetail;
        msg.textContent = i18nT(`${spec.keys}.${refused ? "refused" : "invalid"}`);
        msg.classList.add("error");
      }
    } catch (err) {
      console.warn(`saving ${spec.field} failed:`, err);
      msg.textContent = i18nT(`${spec.keys}.failed`);
      msg.classList.add("error");
    } finally {
      syncSave();
      clearBtn.disabled = !isSet;
    }
  };

  input.addEventListener("input", syncSave);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && input.value.trim()) send(input.value.trim());
  });
  saveBtn.addEventListener("click", () => send(input.value.trim()));
  clearBtn.addEventListener("click", () => send(""));
  syncSave();
  clearBtn.disabled = true;
  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (r.ok) show(await r.json());
  } catch (err) {
    console.warn(`reading the ${spec.field} state failed:`, err);
  }
  clearBtn.disabled = !isSet;
}

function wireAcoustidSetting(overlay) {
  return wireSecretSetting(overlay, {
    input: ".set-acoustid-key",
    save: ".set-acoustid-save",
    clear: ".set-acoustid-clear",
    msg: ".acoustid-key-msg",
    field: "acoustid_api_key",
    setField: "acoustid_api_key_set",
    tailField: "acoustid_api_key_tail",
    // A key AcoustID refused is almost always the user key from the profile
    // page, which only submits fingerprints.
    refusedDetail: "AcoustID does not accept this key",
    keys: "settings.acoustid",
  });
}

function wireDiscogsSetting(overlay) {
  return wireSecretSetting(overlay, {
    input: ".set-discogs-token",
    save: ".set-discogs-save",
    clear: ".set-discogs-clear",
    msg: ".discogs-token-msg",
    field: "discogs_token",
    setField: "discogs_token_set",
    tailField: "discogs_token_tail",
    refusedDetail: "Discogs does not accept this token",
    keys: "settings.discogs",
  });
}

// Settings, Experimental: Online search and link import (#1089).
//
// Off until the user ticks "I have read this and I accept it" and then turns
// the switch on. The server owns the setting and refuses every yt-dlp request
// while it is off, so the switch shows the server's answer, never a hope. The
// acceptance is not kept on its own: turning the switch off clears the tick,
// and turning it on again needs a new one. The switch stays reachable while
// the box is clear, so a keyboard or screen reader user who tries it hears why
// it did not turn on and lands on the box. Turning it off asks nothing.
async function wireOnlineSources(overlay) {
  const sw = overlay.querySelector(".online-sources-input");
  const accept = overlay.querySelector(".online-sources-accept-input");
  const msg = overlay.querySelector(".online-sources-msg");
  if (!sw || !accept) return;

  const say = (key, isError = false) => {
    if (!msg) return;
    msg.textContent = key ? i18nT(key) : "";
    msg.classList.toggle("error", Boolean(isError));
  };
  const paint = (on) => {
    sw.checked = on;
    // Accepted for as long as it is on: the tick cannot be taken back while
    // the switch relies on it. Off, the box is the user's to tick.
    if (on) accept.checked = true;
    accept.disabled = on;
    say(on || accept.checked ? null : "settings.onlineSources.acceptFirst");
  };
  paint(false);

  accept.addEventListener("change", () => paint(sw.checked));
  sw.addEventListener("change", async () => {
    const want = sw.checked;
    if (want && !accept.checked) {
      sw.checked = false;
      say("settings.onlineSources.acceptFirst", true);
      accept.focus();
      return;
    }
    sw.disabled = true;
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ online_sources: want }),
      });
      if (!r.ok) throw new Error(String(r.status));
      const on = onlineSourcesFrom(await r.json());
      if (!on) accept.checked = false;
      paint(on);
      setOnlineSourcesState(on);
    } catch (e) {
      console.warn("[online sources] could not save the setting:", e);
      // Not saved: show what is still in force, and say so.
      sw.checked = !want;
      say("settings.onlineSources.saveFailed", true);
    } finally {
      // Disabling the switch while it saved took focus off it; give it back,
      // as the network switch does, so the keyboard stays where it was.
      sw.disabled = false;
      sw.focus();
    }
  });

  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    const on = onlineSourcesFrom(await r.json());
    paint(on);
    setOnlineSourcesState(on);
  } catch (e) {
    console.warn("[online sources] could not read the setting:", e);
  }
}

// Settings, Privacy: crash reports (desktop only, off by default). The shell
// owns the state and the consent record (set_crash_reports in main.rs); the
// switch shows what the shell answers, never what was clicked, so a save that
// failed cannot look like it worked. Off needs nothing but the switch, the
// same one move as on.
function paintCrashReports(overlay, status) {
  const sw = overlay.querySelector(".crash-reports-input");
  const last = overlay.querySelector(".crash-reports-last");
  if (sw) sw.checked = status?.on === true;
  if (last) last.value = status?.lastReport || i18nT("settings.crashReports.lastEmpty");
  // The shell says whether this build carries a report address at all; a
  // build from source has none. Only its "false" disables: the page never
  // guesses, and the shell refuses an "on" by itself anyway.
  const unavailable = status?.available === false;
  if (sw) sw.disabled = unavailable;
  const note = overlay.querySelector(".crash-reports-unavailable");
  if (note) note.hidden = !unavailable;
}

async function loadCrashReportsView(overlay) {
  if (!crashReportsAvailable()) return;
  try {
    paintCrashReports(overlay, await readCrashReports());
  } catch (e) {
    console.warn("[crash reports] could not read the setting:", e);
  }
}

// The example is made once per dialog: it is made-up data with this
// machine's coarse facts, so there is nothing to refresh.
async function loadCrashReportExample(overlay) {
  const box = overlay.querySelector(".crash-reports-example");
  if (!box) return;
  try {
    const json = await readCrashReportExample();
    box.value = json || i18nT("settings.crashReports.exampleFailed");
  } catch (e) {
    console.warn("[crash reports] could not make the example:", e);
    box.value = i18nT("settings.crashReports.exampleFailed");
  }
}

function wirePrivacySettings(overlay) {
  const sw = overlay.querySelector(".crash-reports-input");
  const msg = overlay.querySelector(".crash-reports-msg");
  if (!sw) return;
  if (!crashReportsAvailable()) {
    // A server, Docker or a browser: nothing to switch, and nothing is sent.
    // The pane shows only the sentence that says so (settings.css).
    overlay.querySelector("[data-pane='privacy']")?.classList.add("privacy-server");
    return;
  }
  loadCrashReportExample(overlay);
  const say = (key, isError = false) => {
    if (!msg) return;
    msg.textContent = key ? i18nT(key) : "";
    msg.classList.toggle("error", Boolean(isError));
  };
  sw.checked = false;
  sw.addEventListener("change", async () => {
    const want = sw.checked;
    sw.disabled = true;
    try {
      const status = await saveCrashReports(want);
      paintCrashReports(overlay, status);
      say(status?.on ? "settings.crashReports.on" : "settings.crashReports.off");
    } catch (e) {
      console.warn("[crash reports] could not save the setting:", e);
      noteStoreUnavailable(e);
      // Ask again rather than guess: a failed "off" is already off in the
      // shell, a failed "on" is not on.
      await loadCrashReportsView(overlay);
      // An "off" the shell could record nowhere holds for this run only, and
      // the next start turns reports back on (#1170): said in those words.
      // One it could record in either place has not failed at all.
      const offNotKept = String(e?.message ?? e).startsWith("crash-reports-off-not-kept");
      say(offNotKept ? "settings.crashReports.offNotKept" : "settings.crashReports.saveFailed", true);
    } finally {
      // Stays disabled in a build that cannot send (paintCrashReports).
      const note = overlay.querySelector(".crash-reports-unavailable");
      sw.disabled = Boolean(note && !note.hidden);
      if (!sw.disabled) sw.focus();
    }
  });
  overlay.querySelector(".crash-reports-refresh")?.addEventListener("click", () => loadCrashReportsView(overlay));
  loadCrashReportsView(overlay);
}

// Playback: "Skip silence at the start" (#1422). A saved choice of this
// browser or app, not a server setting: it changes where Play begins and
// nothing the server stores.
function wirePlaybackSettings(overlay) {
  const box = overlay.querySelector(".set-skip-silence");
  if (!box) return;
  box.checked = skipSilence;
  box.addEventListener("change", () => { chooseSkipSilence(box.checked); });
}

// General settings: max track length (minutes), playlist import limit, and
// MP4 video quality. Read live
// and POSTed on change to /api/settings (same runtime store as the toggle).
async function wireGeneralSettings(overlay) {
  const durInput = overlay.querySelector(".set-max-duration");
  const durDesc = overlay.querySelector(".set-max-duration-desc");
  const sizeInput = overlay.querySelector(".set-max-upload");
  const sizeDesc = overlay.querySelector(".set-max-upload-desc");
  const playlistInput = overlay.querySelector(".set-playlist-max");
  const heightSel = overlay.querySelector(".set-video-height");
  const sampleRateSel = overlay.querySelector(".set-export-samplerate");
  const portInput = overlay.querySelector(".set-port");
  const deviceSel = overlay.querySelector(".set-demucs-device");
  const deviceDesc = overlay.querySelector(".set-demucs-desc");
  const deviceWhyRow = overlay.querySelector(".device-why");
  const deviceWhy = overlay.querySelector(".set-demucs-why");
  const deviceCopy = overlay.querySelector(".set-device-copy");
  const deviceCopyStatus = overlay.querySelector(".set-device-copy-status");
  let deviceDiagnostics = "";
  const qualitySel = overlay.querySelector(".set-separation-quality");
  const qualityOff = overlay.querySelector(".set-quality-off");
  const idleUnloadInput = overlay.querySelector(".set-idle-unload");
  const idleUnloadDesc = overlay.querySelector(".set-idle-unload-desc");
  const idleUnloadMsg = overlay.querySelector(".idle-unload-msg");
  // The server's value, for a field left empty or a save that failed.
  let lastIdleUnload = null;
  // The server's ceiling; the field's maxlength (4) lets more through.
  let idleUnloadMax = IDLE_UNLOAD_MAX_DEFAULT;
  const transcribeSel = overlay.querySelector(".set-transcribe-lyrics");
  const transcribeDesc = overlay.querySelector(".set-transcribe-desc");
  const cookiesInput = overlay.querySelector(".set-cookies-file");
  const cookiesMsg = overlay.querySelector(".cookies-file-msg");
  const autoDeleteInput = overlay.querySelector(".auto-delete-input");
  const autoDeleteDaysRow = overlay.querySelector(".auto-delete-days-row");
  const autoDeleteDays = overlay.querySelector(".set-auto-delete-days");
  const autoDeleteDaysDesc = overlay.querySelector(".auto-delete-days-desc");
  const stemFormatSel = overlay.querySelector(".set-stem-format");
  const stemKbpsSel = overlay.querySelector(".set-stem-kbps");
  const stemKbpsRow = overlay.querySelector(".stem-bitrate-row");
  const stemOpusNote = overlay.querySelector(".stem-opus-unavailable");
  // Whether this server's FFmpeg can write Opus (/api/settings
  // stem_opus_available, #1178). Unknown reads as yes.
  let stemOpusAvailable = true;
  if (!durInput && !playlistInput && !heightSel && !sampleRateSel && !portInput && !deviceSel && !qualitySel && !idleUnloadInput && !transcribeSel && !cookiesInput && !autoDeleteInput && !stemFormatSel) return;

  // The bitrate only means anything for MP3, so its row shows only then.
  // Opus on an FFmpeg without libopus is stored as MP3 at 128 kbps, and the
  // note under the choice says so while Opus is chosen.
  const syncStemKbps = () => {
    if (stemKbpsRow) stemKbpsRow.hidden = stemFormatSel?.value !== "mp3";
    if (stemOpusNote) stemOpusNote.hidden = stemOpusAvailable || stemFormatSel?.value !== "opus";
  };

  // Last server-confirmed device choice, to revert the select when the server
  // rejects a forced device (e.g. CUDA not available on this machine).
  let lastDevice = "auto";

  // "Delete after" only means anything while automatic deletion is on. Dim it
  // and take it out of the tab order rather than removing it, so the number is
  // still readable: deciding whether to switch deletion on is easier when you
  // can already see how long tracks would be kept.
  const setDaysEnabled = (on) => {
    autoDeleteDaysRow?.classList.toggle("disabled", !on);
    if (autoDeleteDays) autoDeleteDays.disabled = !on;
  };

  const apply = (d) => {
    if (durInput && d.max_duration_sec) durInput.value = String(Math.round(d.max_duration_sec / 60));
    // Same reason: the copy in the description text went stale alongside the
    // clamp, telling the user "max 20" for a limit that was really 60.
    if (durDesc && d.max_duration_max_sec) {
      durDesc.textContent = i18nT("settings.maxDuration.desc", {
        max: Math.round(d.max_duration_max_sec / 60),
      });
    }
    if (sizeInput && d.max_upload_mb) {
      sizeInput.value = String(d.max_upload_mb);
      // main.js screens files against this, so tell it the value now in force.
      window.dispatchEvent(new CustomEvent("stemdeck:upload-limit", { detail: { mb: d.max_upload_mb } }));
    }
    if (sizeDesc && d.max_upload_max_mb) {
      sizeDesc.textContent = i18nT("settings.maxUpload.desc", { max: d.max_upload_max_mb });
    }
    if (playlistInput && d.playlist_max_items) playlistInput.value = String(d.playlist_max_items);
    if (heightSel && d.video_max_height) heightSel.value = String(d.video_max_height);
    if (sampleRateSel && d.export_sample_rate) sampleRateSel.value = String(d.export_sample_rate);
    if (portInput && d.port) portInput.value = String(d.port);
    if (qualitySel && d.separation_quality) qualitySel.value = d.separation_quality;
    // Best changes the Demucs passes only (#1456): with no Demucs stem in the
    // plan the control is off and says why. The saved value is kept.
    if (qualitySel && typeof d.separation_quality_applies === "boolean") {
      qualitySel.disabled = !d.separation_quality_applies;
      if (qualityOff) qualityOff.hidden = d.separation_quality_applies;
    }
    // Read the key, not truthiness: 0 (never unload) is a real value.
    if (idleUnloadInput && Number.isInteger(d.idle_unload_minutes)) {
      lastIdleUnload = d.idle_unload_minutes;
      if (document.activeElement !== idleUnloadInput) idleUnloadInput.value = String(d.idle_unload_minutes);
    }
    if (Number.isInteger(d.idle_unload_minutes_max)) {
      idleUnloadMax = d.idle_unload_minutes_max;
      // Filled here, not through data-i18n, so the ceiling is the server's.
      if (idleUnloadDesc) idleUnloadDesc.textContent = i18nT("settings.idleUnload.desc", { max: idleUnloadMax });
    }
    if (transcribeSel && d.transcribe_lyrics) transcribeSel.value = d.transcribe_lyrics;
    // A ROCm build of torch serves an AMD GPU as "cuda", and Auto transcribes
    // on it too (#825). Only there: elsewhere an AMD card never runs it.
    // Through data-i18n, so a language switch keeps the right sentence.
    const rocm = d.gpu_backend === "rocm";
    const transcribeText = [
      [transcribeDesc, rocm ? "settings.transcribe.descRocm" : "settings.transcribe.desc"],
      [transcribeSel?.querySelector('option[value="auto"]'), rocm ? "settings.transcribe.autoRocm" : "settings.transcribe.auto"],
    ];
    for (const [el, key] of transcribeText) {
      if (!el) continue;
      el.dataset.i18n = key;
      el.textContent = i18nT(key);
    }
    if ("stem_opus_available" in d) stemOpusAvailable = d.stem_opus_available !== false;
    if (stemFormatSel && d.stem_format) {
      stemFormatSel.value = d.stem_format;
    }
    syncStemKbps();
    if (stemKbpsSel && d.stem_mp3_kbps) stemKbpsSel.value = String(d.stem_mp3_kbps);
    // Unset is the normal case, so read the key rather than truthiness --
    // clearing the field must survive the round trip and not be repopulated.
    if (cookiesInput && "cookies_file" in d) cookiesInput.value = d.cookies_file || "";
    // Read the key, not truthiness: false is the normal value here and the
    // whole point of the setting, so `d.auto_delete_jobs &&` would leave the
    // switch showing whatever it showed last.
    if (autoDeleteInput && "auto_delete_jobs" in d) {
      autoDeleteInput.checked = d.auto_delete_jobs === true;
      setDaysEnabled(autoDeleteInput.checked);
    }
    // Never overwrite a field the user is currently in. Flipping the switch
    // POSTs, and that response used to land on top of whatever they had just
    // started typing into the field the switch had only just enabled. The
    // days handler below writes its own result back explicitly, so the
    // server still owns the ceiling.
    if (autoDeleteDays && d.auto_delete_days && document.activeElement !== autoDeleteDays) {
      autoDeleteDays.value = String(d.auto_delete_days);
    }
    if (autoDeleteDaysDesc && d.auto_delete_days_max) {
      autoDeleteDaysDesc.textContent = i18nT("settings.autoDelete.daysDesc", {
        max: d.auto_delete_days_max,
      });
    }
    if (deviceSel) {
      // Gray out devices this machine can't use (Auto and CPU are always
      // available). Label disabled options so it's clear WHY they're greyed.
      // The base label is captured into a data attribute the first time this
      // runs (before any "not available" suffix is ever appended), rather
      // than stripped back out of a previous textContent each call -- a
      // regex keyed to the English suffix would silently stop matching once
      // that suffix is translated, leaving the untranslated suffix appended
      // forever on every subsequent apply().
      const avail = new Set(d.demucs_devices_available || []);
      for (const opt of deviceSel.options) {
        if (opt.dataset.baseLabel === undefined) opt.dataset.baseLabel = opt.textContent;
        const base = opt.value === "cuda" && rocm ? "ROCm (AMD)" : opt.dataset.baseLabel;
        const ok = opt.value === "auto" || avail.has(opt.value);
        opt.disabled = !ok;
        opt.textContent = ok ? base : `${base}${i18nT("settings.device.notAvailable")}`;
      }
      if (d.demucs_device) {
        deviceSel.value = d.demucs_device;
        lastDevice = d.demucs_device;
      }
    }
    if (deviceDesc) {
      const device = d.demucs_device_resolved === "cuda" && rocm ? "cuda, ROCm" : d.demucs_device_resolved;
      const resolved = device ? i18nT("settings.device.currently", { device }) : "";
      // torch installed but unloadable stops separation on every device, CPU
      // included, so this replaces the usual line rather than sitting under a
      // device list that looks healthy (#730).
      deviceDesc.textContent = d.torch_error
        ? i18nT("settings.device.torchBroken")
        : i18nT("settings.device.desc", { resolved });
      deviceDesc.classList.toggle("is-broken", !!d.torch_error);
    }
    // Why an NVIDIA GPU is not used, from the server's one code (#247), so a
    // missing GPU, a CPU-only build and a CUDA that cannot start no longer all
    // read as "currently: cpu". Absent while the GPU works or there is none.
    if (deviceWhyRow && deviceWhy) {
      const why = d.demucs_device_why;
      deviceWhyRow.hidden = !why;
      deviceWhy.textContent = why ? i18nT(`settings.device.why.${why}`) : "";
      deviceDiagnostics = d.device_diagnostics || "";
      if (deviceCopyStatus) deviceCopyStatus.textContent = "";
    }
    // The per-stem models follow the device and the quality: separationSettings.js
    // repaints from every answer applied here.
    overlay.dispatchEvent(new CustomEvent(SETTINGS_APPLIED_EVENT, { detail: d }));
  };
  // A settings answer separationSettings.js got (the speed test's Apply): the
  // device row shows what it saved.
  overlay.addEventListener(SETTINGS_ANSWER_EVENT, (e) => {
    if (e.detail && typeof e.detail === "object") apply(e.detail);
  });
  deviceCopy?.addEventListener("click", async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(deviceDiagnostics);
      copied = true;
    } catch (err) {
      console.warn("[settings] clipboard write failed:", err);
    }
    if (deviceCopyStatus) {
      deviceCopyStatus.textContent = i18nT(copied ? "settings.export.encoder.copied" : "settings.export.encoder.copyFailed");
    }
  });

  // Keep the text inputs digit-only as the user types (maxlength caps the rest).
  const digitsOnly = (input) => input?.addEventListener("input", () => {
    const cleaned = input.value.replace(/\D/g, "");
    if (cleaned !== input.value) input.value = cleaned;
  });
  digitsOnly(durInput);
  digitsOnly(sizeInput);
  digitsOnly(playlistInput);
  digitsOnly(portInput);
  digitsOnly(autoDeleteDays);
  digitsOnly(idleUnloadInput);

  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (r.ok) apply(await r.json());
  } catch { /* leave blank */ }

  const post = async (patch) => {
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (r.ok) {
        const data = await r.json();
        apply(data); // reflect the server's clamped value
        return data;
      }
    } catch { /* ignore */ }
    return null;
  };

  durInput?.addEventListener("change", () => {
    // No ceiling of its own. This used to clamp to 20 while the backend
    // allowed 60, so typing 60 silently posted 20 and the field snapped back
    // with no explanation. The server clamps and returns the value it kept,
    // and apply() writes that back, so it stays the single authority.
    const mins = Math.max(1, parseInt(durInput.value, 10) || 20);
    post({ max_duration_sec: mins * 60 });
  });
  sizeInput?.addEventListener("change", () => {
    // The server clamps (50 MB to 2048 MB) and apply() writes back what it kept.
    const mb = Math.max(1, parseInt(sizeInput.value, 10) || 400);
    post({ max_upload_mb: mb });
  });
  playlistInput?.addEventListener("change", () => {
    const items = Math.max(1, Math.min(200, parseInt(playlistInput.value, 10) || 50));
    post({ playlist_max_items: items });
  });
  // Not routed through post(): that helper drops a non-ok response silently,
  // which is exactly the wrong behaviour for a path the user typed. A bad path
  // has to say so, or the user retypes it and never learns why nothing
  // happened.
  cookiesInput?.addEventListener("change", async () => {
    if (cookiesMsg) cookiesMsg.textContent = "";
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies_file: cookiesInput.value.trim() }),
      });
      if (r.ok) {
        apply(await r.json());
      } else if (cookiesMsg) {
        // The server's detail is an English string; show the translated key
        // instead so this reads correctly in every locale.
        cookiesMsg.textContent = i18nT("settings.cookies.invalid");
      }
    } catch { /* offline: leave the field as typed */ }
  });
  heightSel?.addEventListener("change", () => {
    post({ video_max_height: parseInt(heightSel.value, 10) });
  });
  sampleRateSel?.addEventListener("change", () => {
    post({ export_sample_rate: parseInt(sampleRateSel.value, 10) });
  });
  portInput?.addEventListener("change", () => {
    const port = Math.max(1024, Math.min(65535, parseInt(portInput.value, 10) || 8000));
    post({ port });
  });
  qualitySel?.addEventListener("change", () => {
    post({ separation_quality: qualitySel.value });
  });
  const showIdleUnloadMsg = (key, vars, isError) => {
    if (!idleUnloadMsg) return;
    idleUnloadMsg.textContent = key ? i18nT(key, vars) : "";
    idleUnloadMsg.classList.toggle("error", Boolean(isError));
  };
  const commitIdleUnload = async (mins) => {
    showIdleUnloadMsg(null);
    // The server clamps (0 to its maximum) and returns what it kept. Written
    // back here because apply() skips a focused field, as for "Delete after".
    const data = await post({ idle_unload_minutes: mins });
    if (!data || !Number.isInteger(data.idle_unload_minutes)) {
      // Not saved: show the value still in use, and say so, rather than
      // leaving a number that a reload would quietly take back.
      // With no value ever loaded there is nothing in use to show: empty the
      // field rather than leave the number that was not saved.
      idleUnloadInput.value = lastIdleUnload !== null ? String(lastIdleUnload) : "";
      showIdleUnloadMsg("settings.idleUnload.saveFailed", {}, true);
      return;
    }
    idleUnloadInput.value = String(data.idle_unload_minutes);
    if (data.idle_unload_minutes !== mins) showIdleUnloadMsg("settings.idleUnload.clamped", { max: data.idle_unload_minutes });
  };
  idleUnloadInput?.addEventListener("input", () => showIdleUnloadMsg(null));
  idleUnloadInput?.addEventListener("change", () => {
    const mins = parseInt(idleUnloadInput.value, 10);
    if (Number.isNaN(mins)) {
      // Emptied: keep what the server has rather than guessing a number.
      if (lastIdleUnload !== null) idleUnloadInput.value = String(lastIdleUnload);
      return;
    }
    commitIdleUnload(mins);
  });
  // No sibling field handles a paste: maxlength cuts the text before the
  // digits filter sees it, so "1,440" became "1,44" and then 144. Here the
  // pasted text is read whole: a number with thousands separators becomes its
  // digits, the ceiling applies (and says so), and anything else ("-5",
  // "ten") is refused rather than turned into a different number. A paste
  // replaces the field: it holds one short number.
  idleUnloadInput?.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") ?? "";
    e.preventDefault();
    if (!/^\s*(?:\d+|\d{1,3}(?:[,.'\s]\d{3})+)\s*$/.test(text)) {
      showIdleUnloadMsg("settings.idleUnload.notNumber", {}, true);
      return;
    }
    // Sent as pasted: the server applies the ceiling and the message says so.
    const mins = parseInt(text.replace(/\D/g, ""), 10);
    idleUnloadInput.value = String(Math.min(mins, idleUnloadMax));
    commitIdleUnload(mins);
  });
  transcribeSel?.addEventListener("change", () => {
    post({ transcribe_lyrics: transcribeSel.value });
  });
  // Read when a song finishes, so the next one is stored this way: no restart.
  stemFormatSel?.addEventListener("change", () => {
    syncStemKbps();
    post({ stem_format: stemFormatSel.value });
  });
  stemKbpsSel?.addEventListener("change", () => {
    post({ stem_mp3_kbps: parseInt(stemKbpsSel.value, 10) });
  });
  autoDeleteInput?.addEventListener("change", () => {
    // Enable the days field immediately rather than waiting for the round
    // trip, so the switch does not appear to do nothing on a slow response.
    // apply() sets it again from the server's answer either way.
    setDaysEnabled(autoDeleteInput.checked);
    post({ auto_delete_jobs: autoDeleteInput.checked });
  });
  autoDeleteDays?.addEventListener("change", async () => {
    // Floor of 1 only. The server owns the ceiling and returns what it kept,
    // the same arrangement as max track length, so the two cannot drift.
    const days = Math.max(1, parseInt(autoDeleteDays.value, 10) || 30);
    const data = await post({ auto_delete_days: days });
    // Written back here rather than left to apply(), which skips a focused
    // field: committing with Enter keeps focus, and the user still has to see
    // the number the server actually kept.
    if (data?.auto_delete_days) autoDeleteDays.value = String(data.auto_delete_days);
  });
  // Compute device needs its own POST path: unlike the clamped numeric
  // settings, the server can REJECT a forced device (422 with a reason, e.g.
  // "cuda is not available on this machine") -- surface that and revert.
  deviceSel?.addEventListener("change", async () => {
    try {
      const r = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ demucs_device: deviceSel.value }),
      });
      if (r.ok) {
        apply(await r.json());
        return;
      }
      let detail = i18nT("settings.device.changeFailed");
      try {
        detail = (await r.json()).detail || detail;
      } catch (err) {
        console.warn("settings error body parse failed:", err);
      }
      showError(detail);
      deviceSel.value = lastDevice;
    } catch (err) {
      console.warn("compute device update failed:", err);
      deviceSel.value = lastDevice;
    }
  });
}

async function wireNetworkSetting(overlay) {
  const input = overlay.querySelector(".net-access-input");
  const netWrap = overlay.querySelector(".settings-net");
  const qrWrap = overlay.querySelector(".settings-net-qr");
  if (!input) return;

  // Server mode (no Tauri shell): network availability is governed by the server
  // deployment, not this toggle. A headless server exists to be reached over the
  // network, so present the switch as on and read-only (the "read-only in server
  // mode" note explains how to change it via server config).
  const serverMode = !window.__TAURI__?.core?.invoke;

  let enabled = false;
  let addresses = [];
  try {
    const r = await fetch("/api/settings", { cache: "no-store" });
    if (r.ok) {
      const data = await r.json();
      // On desktop, on only when it is both saved and listening: a restart
      // that has not happened yet must not leave the switch saying otherwise
      // in either direction. A server reports null for network_listening.
      enabled = data.allow_network === true && data.network_listening !== false;
      addresses = Array.isArray(data.lan_addresses) ? data.lan_addresses : [];
    }
  } catch { /* leave defaults */ }
  if (serverMode) enabled = true;

  // QR codes: one per LAN address, each encodes the /mobile/ URL so the
  // phone camera opens StemDeck directly. Cards start blurred so an open
  // camera app on a nearby device doesn't scan them before you're ready.
  // Transpose is an AudioWorklet, which browsers hand out only on a secure
  // origin, so what this warning has to say depends on whether the addresses
  // below are https. Getting it wrong in either direction is worse than saying
  // nothing: over http the key control is simply dead with no reason given,
  // and over https the phone throws a "not private" page that looks like the
  // app is broken or unsafe when it is neither.
  const warnEl = overlay.querySelector(".settings-net-warn");
  if (warnEl) {
    const secure = addresses.length > 0 && addresses.every((a) => a.startsWith("https://"));
    warnEl.textContent = i18nT(
      secure ? "settings.network.transposeCertPrompt" : "settings.network.transposeNeedsHttps",
    );
    warnEl.classList.toggle("hidden", addresses.length === 0);
  }

  if (qrWrap) {
    qrWrap.textContent = "";
    if (addresses.length) {
      const hint = document.createElement("p");
      hint.className = "qr-hint";
      hint.textContent = i18nT("settings.network.qrHint");
      qrWrap.appendChild(hint);
      const row = document.createElement("div");
      row.className = "qr-cards-row";
      for (const a of addresses) {
        const mobileUrl = `${a}/mobile/`;
        const card = document.createElement("div");
        card.className = "qr-card qr-blurred";
        card.title = i18nT("settings.network.tapToUnblur");
        card.addEventListener("click", () => card.classList.toggle("qr-blurred"));
        const img = document.createElement("img");
        img.src = `/api/qr?url=${encodeURIComponent(mobileUrl)}`;
        img.alt = i18nT("settings.network.qrCodeFor", { url: mobileUrl });
        img.width = 130;
        img.height = 130;
        const label = document.createElement("div");
        label.className = "qr-label";
        label.textContent = mobileUrl;
        const imgWrap = document.createElement("div");
        imgWrap.className = "qr-img-wrap";
        imgWrap.appendChild(img);
        card.append(imgWrap, label);
        row.appendChild(card);
      }
      qrWrap.appendChild(row);
    } else {
      const span = document.createElement("span");
      span.className = "settings-net-empty";
      span.textContent = i18nT("settings.network.noConnection");
      qrWrap.appendChild(span);
    }
  }

  input.checked = enabled;
  const refresh = () => netWrap?.classList.toggle("hidden", !input.checked);
  refresh();

  // Only ever fires on desktop: in server mode the switch is disabled
  // (openSettings). It moves only once the restart has applied the change,
  // and stays disabled while the dialog is open, so one change is one restart.
  input.addEventListener("change", async () => {
    const want = input.checked;
    input.checked = !want;
    input.disabled = true;
    const saved = await restartForNetwork(want);
    // Reached only when the dialog closed without a reload. A saved "off"
    // already refuses other devices, so the switch says off.
    input.checked = !want && !saved;
    input.disabled = false;
    refresh();
    input.focus();
  });
}

/** Whether a separation is running. Unknown counts as running, so a restart
 *  never stops one without asking. */
async function separationRunning() {
  try {
    const r = await fetch("/api/queue", { cache: "no-store" });
    if (r.ok) return (await r.json()).running != null;
    console.warn("queue check failed:", r.status);
  } catch (err) {
    console.warn("queue check failed:", err);
  }
  return true;
}

/** Desktop: save the network choice and restart the backend so it listens
 *  where the choice says, then reload on the URL it answers on (#859).
 *
 *  Turning it off is saved first, so other devices are refused at once even
 *  if the restart waits. Turning it on is saved only once the restart goes
 *  ahead. A restart stops a running separation, which then waits in the
 *  queue, paused, to start again from the beginning, so that is asked first.
 *  A failure says why, with Try again; Not now (or Escape) closes the dialog
 *  in every state but the restart itself. Resolves, when it closes without a
 *  reload, with whether the choice was saved. */
function restartForNetwork(want) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "reset-confirm-backdrop";
    overlay.innerHTML = `
      <div class="reset-confirm-card" role="dialog" aria-modal="true" tabindex="-1" aria-label="Restart StemDeck" data-i18n-aria-label="settings.network.restartAria">
        <div class="reset-confirm-title" data-i18n="settings.network.restartTitle">Restart StemDeck now?</div>
        <p class="reset-confirm-body net-restart-body" role="status" aria-live="polite"></p>
        <div class="reset-confirm-msg" role="alert" aria-live="polite"></div>
        <div class="reset-confirm-actions">
          <button class="reset-confirm-cancel net-restart-cancel" type="button" data-i18n="settings.network.restartCancel">Not now</button>
          <button class="reset-confirm-go net-restart-go" type="button" data-i18n="settings.network.restartNow">Restart now</button>
          <button class="reset-confirm-go net-restart-retry" type="button" data-i18n="settings.network.tryAgain">Try again</button>
        </div>
      </div>
    `;
    applyTranslations(overlay);
    const card = overlay.querySelector(".reset-confirm-card");
    const title = overlay.querySelector(".reset-confirm-title");
    const body = overlay.querySelector(".net-restart-body");
    const msg = overlay.querySelector(".reset-confirm-msg");
    const cancelBtn = overlay.querySelector(".net-restart-cancel");
    const goBtn = overlay.querySelector(".net-restart-go");
    const retryBtn = overlay.querySelector(".net-restart-retry");
    let saved = false;
    // Whether the restart may go ahead: nothing was running, or the user said so.
    let confirmed = false;

    // The attribute, not the class: .hidden only applies inside .daw, and
    // this dialog sits on body, above Settings.
    const show = ({ text = "", error = "", ask = false, retry = false }) => {
      title.hidden = !ask;
      goBtn.hidden = !ask;
      retryBtn.hidden = !retry;
      cancelBtn.hidden = !ask && !retry;
      body.textContent = text;
      msg.textContent = error;
      (ask ? goBtn : retry ? retryBtn : card).focus();
    };
    let onKey = null;
    const close = () => {
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(saved);
    };
    const save = async () => {
      try {
        const r = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ allow_network: want }),
        });
        if (!r.ok) throw new Error(`status ${r.status}`);
        saved = true;
      } catch (err) {
        console.warn("network setting save failed:", err);
        show({ error: i18nT("settings.network.saveFailed", { error: String(err?.message || err) }), retry: true });
      }
      return saved;
    };
    const restart = async () => {
      show({ text: i18nT("settings.network.restarting") });
      if (!saved && !(await save())) return;
      try {
        const { url } = await window.__TAURI__.core.invoke("restart_backend");
        window.location.replace(url);
      } catch (err) {
        console.warn("network restart failed:", err);
        show({ error: i18nT("settings.network.restartFailed", { error: String(err?.message || err) }), retry: true });
      }
    };

    const begin = async () => {
      // Nothing to say until it is known whether to ask.
      show({});
      if (!want && !saved && !(await save())) return;
      if (await separationRunning()) {
        const key = want ? "settings.network.restartJobConfirm" : "settings.network.restartJobConfirmOff";
        show({ text: i18nT(key), ask: true });
      } else {
        confirmed = true;
        await restart();
      }
    };

    cancelBtn.addEventListener("click", close);
    goBtn.addEventListener("click", () => {
      confirmed = true;
      restart();
    });
    retryBtn.addEventListener("click", () => (confirmed ? restart() : begin()));
    // Escape belongs to this dialog while it is open, not to Settings below,
    // whose handler is on document: capture runs first, wherever focus is.
    onKey = (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (!cancelBtn.hidden) close();
    };
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(overlay);
    begin();
  });
}

async function loadRegistryView(overlay) {
  // Scoped to the registry pane: the log viewers reuse .settings-registry-view
  // for its read-only-textarea styling and sit earlier in the markup, so a bare
  // class lookup returned the *application log* box. The registry JSON was
  // being written into a hidden textarea while the registry pane sat on its
  // literal "Loading…" placeholder for ever.
  const view = overlay.querySelector('[data-pane="registry"] .settings-registry-view');
  if (!view) return;
  view.value = "Loading…";
  try {
    const r = await fetch("/api/registry", { cache: "no-store" });
    view.value = r.ok ? await r.text() : `Failed to load registry (status ${r.status}).`;
  } catch {
    view.value = "Failed to load registry — check your connection.";
  }
}

function _fmtBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

/** Read-only listing of the log files: paths, sizes and what writes each one.
 *  Contents are deliberately not served -- a traceback can capture anything,
 *  and the files are on the machine the user is already sitting at. */
async function loadLogsView(overlay) {
  const pathEl = overlay.querySelector(".settings-logs-path");
  const listEl = overlay.querySelector(".settings-logs-list");
  if (!pathEl || !listEl) return;
  listEl.textContent = i18nT("settings.logs.loading");
  try {
    const r = await fetch("/api/logs", { cache: "no-store" });
    if (!r.ok) throw new Error(`status ${r.status}`);
    const info = await r.json();
    pathEl.textContent = info.dir;
    const present = (info.files || []).filter((f) => f.exists);
    if (!present.length) {
      listEl.innerHTML = `<div class="settings-logs-empty">${esc(i18nT("settings.logs.noFilesYet", {
        folderNote: info.dir_exists ? "" : i18nT("settings.logs.folderNotCreated"),
      }))}</div>`;
      return;
    }
    listEl.innerHTML = present
      .map((f) => {
        const when = f.modified
          ? new Date(f.modified * 1000).toLocaleString()
          : "";
        return `<div class="settings-log-row">
            <div class="settings-log-main">
              <code class="settings-log-name">${f.name}</code>
              <span class="settings-log-meta">${_fmtBytes(f.size)}${when ? ` · ${when}` : ""}</span>
            </div>
            <div class="settings-log-desc">${f.description}</div>
          </div>`;
      })
      .join("");
  } catch (e) {
    console.warn("[settings] failed to load log info:", e);
    pathEl.textContent = i18nT("status.unavailable");
    listEl.textContent = i18nT("settings.logs.failedToLoad");
  }
}

/** Recent lines from one log, read-only. The window is applied server-side so
 *  a large file is never shipped in full. */
async function loadLogTail(overlay, view) {
  const el = overlay.querySelector(`.settings-logtail-view[data-view="${view}"]`);
  if (!el) return;
  el.value = "Loading…";
  try {
    const r = await fetch(`/api/logs/${view}?minutes=60`, { cache: "no-store" });
    el.value = r.ok ? await r.text() : `Failed to load the log (status ${r.status}).`;
  } catch (e) {
    console.warn("[settings] failed to load log tail:", e);
    el.value = "Failed to load the log — check your connection.";
  }
  // Newest entries are the interesting ones.
  el.scrollTop = el.scrollHeight;
}

/** Download every log file as one zip, for attaching to a bug report. */
async function exportLogs(btn) {
  const preparing = () => { if (btn) btn.textContent = i18nT("settings.exportLogs.preparing"); };
  if (btn) btn.disabled = true;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
  const filename = `stemdeck-logs-${stamp}.zip`;
  try {
    // False when the user cancels the save dialog.
    let saved = true;
    if (window.__TAURI__?.core?.invoke) {
      // Through the save dialog, like every other desktop export: a download
      // inside the window is saved by WebView2 to the Downloads folder without
      // asking, outside a portable StemDeck's folder.
      saved = await triggerDownload("/api/logs.zip", filename, preparing);
    } else {
      preparing();
      const r = await fetch("/api/logs.zip", { cache: "no-store" });
      if (!r.ok) throw new Error(`status ${r.status}`);
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
    // Log export isn't tied to a track/job, so a plain by-kind dismiss is the
    // right granularity — it never touches a per-track export failure (#401).
    if (saved) dismissFailuresByKind("export");
  } catch (e) {
    console.warn("[settings] log export failed:", e);
    showError(i18nT("settings.exportLogs.error"), null, { retry: false });
    notifyFailure({
      kind: "export",
      message: i18nT("settings.exportLogs.error"),
      detail: String(e?.message || e),
      context: { stage: "Exporting logs" },
    });
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = i18nT("settings.exportLogs.button"); }
  }
}

let resetConfirmOverlay = null;
// What the Reset dialog asks to be typed. The same in every language, because
// the check below compares against it.
const RESET_WORD = "RESET";

function closeResetConfirm() {
  resetConfirmOverlay?.remove();
  resetConfirmOverlay = null;
}

function openResetConfirm() {
  closeResetConfirm();
  const overlay = document.createElement("div");
  overlay.className = "reset-confirm-backdrop";
  overlay.innerHTML = `
    <div class="reset-confirm-card" role="dialog" aria-modal="true" aria-label="Reset app data" data-i18n-aria-label="resetConfirm.ariaLabel">
      <div class="reset-confirm-title" data-i18n="resetConfirm.title">Reset app data?</div>
      <p class="reset-confirm-body" data-i18n="resetConfirm.body">This permanently deletes every song and recording, and empties your library. On a shared server this affects everyone who uses it. This cannot be undone. "Reset app data" and "Empty trash" do not delete files you exported. Those stay where they were saved, for example in your Exports folder, until you delete them yourself.</p>
      <p class="reset-confirm-hint"></p>
      <input class="reset-confirm-input" type="text" autocomplete="off" spellcheck="false" aria-label="Type RESET to confirm" data-i18n-aria-label="resetConfirm.typeToConfirmAria" />
      <div class="reset-confirm-msg" role="alert" aria-live="polite"></div>
      <div class="reset-confirm-actions">
        <button class="reset-confirm-cancel" type="button" data-i18n="resetConfirm.cancel">Cancel</button>
        <button class="reset-confirm-go" type="button" disabled data-i18n="resetConfirm.go">Reset app data</button>
      </div>
    </div>
  `;
  applyTranslations(overlay);
  // The word to type, in bold inside the translated sentence. Built as an
  // element, not markup in the string: applyTranslations writes text, so a tag
  // in a table showed as literal <strong>RESET</strong> (#1289).
  const word = document.createElement("strong");
  word.textContent = RESET_WORD;
  fillTranslation(overlay.querySelector(".reset-confirm-hint"), "resetConfirm.hint", { word });

  const input = overlay.querySelector(".reset-confirm-input");
  const goBtn = overlay.querySelector(".reset-confirm-go");
  const msg = overlay.querySelector(".reset-confirm-msg");

  input.addEventListener("input", () => {
    goBtn.disabled = input.value.trim() !== RESET_WORD;
  });
  overlay.querySelector(".reset-confirm-cancel").addEventListener("click", closeResetConfirm);
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closeResetConfirm(); });
  const onKey = (e) => { if (e.code === "Escape") closeResetConfirm(); };
  document.addEventListener("keydown", onKey, { once: true });

  goBtn.addEventListener("click", async () => {
    goBtn.disabled = true;
    input.disabled = true;
    msg.textContent = i18nT("resetConfirm.resetting");
    try {
      const r = await fetch("/api/reset", { method: "POST" });
      if (!r.ok) {
        let detail = i18nT("resetConfirm.failed");
        try {
          const body = await r.json();
          detail = codeMessage(body) || body.detail || detail;
        } catch (err) { console.warn("reset error body parse failed:", err); }
        msg.textContent = detail;
        goBtn.disabled = false;
        input.disabled = false;
        return;
      }
      // Backend job/registry data is gone. The browser-side library index
      // (folders, tracks, per-job mixer state, trash) is a separate store
      // the API call above doesn't touch -- clear it too, then reload so
      // every in-memory JS structure re-initializes from the now-empty state
      // instead of trying to reconcile itself piecemeal.
      if (window.__TAURI__?.core?.invoke) {
        try {
          await window.__TAURI__.core.invoke("reset_user_data");
        } catch (err) {
          // The library list is as it was, and would come back on the next
          // start (#1168). Say the reset is not finished and keep it on
          // offer: run again, the server half has nothing left to delete and
          // the list is cleared then. Nothing else is cleared and the page
          // does not load again, which would look like a reset that worked.
          console.warn("reset_user_data failed:", err);
          msg.textContent = i18nT("resetConfirm.libraryNotCleared");
          goBtn.disabled = false;
          input.disabled = false;
          return;
        }
      }
      try { localStorage.clear(); } catch (err) { console.warn("localStorage.clear failed:", err); }
      window.location.reload();
    } catch (err) {
      console.warn("reset failed:", err);
      msg.textContent = i18nT("resetConfirm.failedConnection");
      goBtn.disabled = false;
      input.disabled = false;
    }
  });

  document.body.appendChild(overlay);
  resetConfirmOverlay = overlay;
  input.focus();
}

// The sections of the Settings dialog, in the order of its left navigation.
// `id` is the data-tab / data-pane name every caller and test uses to open a
// section (openRecordingSettings, the Discogs note, the e2e specs), so it never
// changes even when a label does. Logs and Registry are for when something has
// gone wrong, so they sit apart under their own heading.
const SETTINGS_ICON = {
  general: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  separation: '<path d="M3 12h5M8 12c3 0 4-6 8-6h5M8 12c3 0 4 6 8 6h5M8 12h13"/>',
  // A piano roll: the notes a transcription writes, as bars on a grid.
  transcription: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h4M10 13h7M6 17h5"/>',
  // A package: the models StemDeck downloads, and the ones a person adds.
  models: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><path d="M3.27 6.96 12 12.01l8.73-5.05M12 22.08V12"/>',
  library: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>',
  details: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  export: '<path d="M12 3v12M7 8l5-5 5 5"/><path d="M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/>',
  recording: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0 0 14 0v-1M12 18v4M8 22h8"/>',
  // A MIDI controller: three faders on a box (#1153).
  controllers: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 9v6M12 9v6M17 9v6"/><path d="M6 11h2M11 14h2M16 10h2"/>',
  network: '<path d="M5 12.55a11 11 0 0 1 14 0M1.42 9a16 16 0 0 1 21.16 0M8.53 16.11a6 6 0 0 1 6.95 0"/><circle cx="12" cy="20" r="1"/>',
  experimental: '<path d="M9 3h6M10 3v6.5L4.6 18.4A1.7 1.7 0 0 0 6.1 21h11.8a1.7 1.7 0 0 0 1.5-2.6L14 9.5V3"/><path d="M7.2 15h9.6"/>',
  privacy: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6z"/><path d="M9 12l2 2 4-4"/>',
  logs: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h8M8 9h2"/>',
  registry: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/>',
};
const SETTINGS_SECTIONS = [
  { id: "general", label: "settings.tab.general", text: "General", desc: "settings.desc.general" },
  { id: "separation", label: "settings.tab.separation", text: "Separation", desc: "settings.desc.separation" },
  { id: "transcription", label: "settings.tab.transcription", text: "Transcription", desc: "settings.desc.transcription" },
  { id: "models", label: "settings.tab.models", text: "Models", desc: "settings.desc.models" },
  { id: "library", label: "settings.tab.library", text: "Library", desc: "settings.desc.library" },
  { id: "details", label: "settings.tab.songDetails", text: "Song details", desc: "settings.desc.details" },
  { id: "export", label: "settings.tab.export", text: "Export", desc: "settings.desc.export" },
  { id: "recording", label: "settings.tab.recording", text: "Recording", desc: "settings.desc.recording" },
  { id: "controllers", label: "settings.tab.controllers", text: "Controllers", desc: "settings.desc.controllers" },
  { id: "network", label: "settings.tab.network", text: "Network", desc: "settings.desc.network" },
  { id: "experimental", label: "settings.tab.experimental", text: "Experimental", desc: "settings.desc.experimental" },
  { id: "privacy", label: "settings.tab.privacy", text: "Privacy", desc: "settings.desc.privacy" },
  { id: "logs", label: "settings.tab.logs", text: "Logs", desc: "settings.desc.logs", group: "troubleshooting" },
  { id: "registry", label: "settings.tab.registry", text: "Registry", desc: "settings.desc.registry", group: "troubleshooting" },
];
// The Recording pane is built the first time it opens, so until then search
// finds its settings from this list instead of from the page.
const RECORDING_SEARCH_ROWS = ["mic", "iface", "latency", "camera", "quality", "mirror"];
// Low latency monitoring too, where the desktop app has an audio engine.
if (window.__TAURI__?.core?.invoke && !/Linux/.test(navigator.userAgent)) RECORDING_SEARCH_ROWS.push("native.mode");
// The same for the Controllers pane (controller/controllersSettings.js): its
// rows' title and description keys, without loading the module.
const CONTROLLERS_SEARCH_ROWS = [
  ["controllers.status.title", "controllers.search.status"],
  ["controllers.devices.title", "controllers.devices.desc"],
  ["controllers.actions.learn", "controllers.actions.learnDesc"],
  ["controllers.actions.exportTitle", "controllers.actions.exportDesc"],
  ["controllers.actions.importTitle", "controllers.actions.importDesc"],
  ["controllers.actions.removeAllTitle", "controllers.actions.removeAllDesc"],
];

const settingsIcon = (id) =>
  `<svg class="settings-tab-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SETTINGS_ICON[id]}</svg>`;

function settingsNavHtml() {
  let html = "";
  let group = null;
  for (const s of SETTINGS_SECTIONS) {
    if (s.group && s.group !== group) {
      html += `<div class="settings-nav-group" role="presentation" data-i18n="settings.nav.${s.group}">Troubleshooting</div>`;
    }
    group = s.group || null;
    const on = s.id === "general";
    html += `<button class="settings-tab${on ? " active" : ""}" type="button" role="tab" data-tab="${s.id}" id="settings-tab-${s.id}" aria-controls="settings-pane-${s.id}" aria-selected="${on}" tabindex="${on ? 0 : -1}">${settingsIcon(s.id)}<span class="settings-tab-label" data-i18n="${s.label}">${s.text}</span><span class="settings-tab-badge" hidden></span><span class="settings-tab-dot" hidden></span></button>`;
  }
  return html;
}

// A setting with a number and its unit ("20 min"). The unit sits outside the
// field so the field keeps the digits-only filter it has always had.
// The idle-unload ceiling until /api/settings says otherwise (the server's
// IDLE_UNLOAD_MINUTES_MAX). The description is written translated when the
// dialog is built, so it is in the user's language before the settings load,
// and stays so if they never do; a language switch rebuilds the dialog.
const IDLE_UNLOAD_MAX_DEFAULT = 1440;

// Settings > Transcription: a row per lane (laneMidiView.MIDI_LANES) with its
// Auto or Off and its engine. Every built-in engine is an option;
// transcriptionSettings.js leaves only those that can take the lane, and
// writes each lane's sentence and the engine select's name with the lane in it.
function transcriptionLaneRows() {
  const engines = ENGINES.map((id) => `<option value="${id}" data-i18n="settings.midi.engineName.${id}">${id}</option>`).join("");
  return MIDI_LANES.map((lane) => `
            <div class="settings-row transcription-lane" data-lane="${lane}">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="stem.${lane}">${lane}</div>
                <div class="settings-row-desc transcription-lane-desc" data-lane="${lane}"></div>
                <p class="settings-row-desc transcription-engine-note" data-lane="${lane}" role="status" hidden></p>
              </div>
              <div class="transcription-lane-controls">
                <select class="settings-select set-transcribe-lane" data-field="transcribe_${lane}" aria-label="${lane}" data-i18n-aria-label="stem.${lane}">
                  <option value="auto" data-i18n="settings.midi.auto">Auto</option>
                  <option value="off" data-i18n="settings.midi.off">Off</option>
                </select>
                <select class="settings-select settings-select-wide set-transcribe-engine" data-field="transcribe_${lane}_engine" aria-label="${lane} engine">${engines}</select>
              </div>
            </div>`).join("");
}

const unitField = (input, unitKey, unitText) =>
  `<span class="settings-unit-field">${input}<span class="settings-unit" data-i18n="${unitKey}">${unitText}</span></span>`;

// Focus goes back here when Settings closes.
let settingsOpener = null;
// The section showing, and whether the search results are showing instead.
let settingsActiveTab = "general";
let settingsSearching = false;

function openLibraryEditor() {
  // Already open: this is the rebuild after a language change. Keep the
  // section, the element focus returns to, and focus on the language picker.
  const rebuilding = Boolean(libraryEditor);
  const keepTab = rebuilding ? settingsActiveTab : "general";
  const refocusLanguage = rebuilding && document.activeElement?.classList?.contains("set-language");
  if (!rebuilding) settingsOpener = document.activeElement;
  closeFolderEditor();
  closeLibraryEditor({ restoreFocus: false });
  settingsActiveTab = "general";
  settingsSearching = false;

  const overlay = document.createElement("div");
  overlay.className = "library-editor-backdrop";
  overlay.innerHTML = `
    <div class="library-editor" role="dialog" aria-modal="true" aria-labelledby="settingsDialogTitle">
      <aside class="settings-side">
        <h2 class="settings-side-title" id="settingsDialogTitle" data-i18n="settings.title">Settings</h2>
        <div class="settings-search">
          <svg class="settings-search-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg>
          <input type="search" class="settings-search-input" autocomplete="off" spellcheck="false" placeholder="Search settings" data-i18n-placeholder="settings.search.placeholder" aria-label="Search settings" data-i18n-aria-label="settings.search.placeholder" aria-controls="settingsResults" />
          <button class="settings-search-clear" type="button" hidden aria-label="Clear search" data-i18n-aria-label="settings.search.clear">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>
          </button>
        </div>
        <div class="settings-tabs" role="tablist" aria-orientation="vertical" aria-label="Settings sections" data-i18n-aria-label="settings.nav.aria">
          ${settingsNavHtml()}
        </div>
      </aside>
      <section class="settings-main">
        <header class="settings-main-head">
          <div class="settings-main-text">
            <h3 class="settings-main-title" id="settingsMainTitle"></h3>
            <p class="settings-main-desc"></p>
          </div>
          <button class="library-editor-close" type="button" aria-label="Close" data-i18n-aria-label="settings.closeAria">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>
          </button>
        </header>
        <div class="settings-results" id="settingsResults" hidden>
          <p class="settings-results-status" role="status" aria-live="polite"></p>
          <ul class="settings-results-list"></ul>
        </div>
      <div class="settings-pane" data-pane="general" id="settings-pane-general" role="tabpanel" aria-labelledby="settings-tab-general">
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.interface">Interface</h4>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.language.title">Language</div>
                <div class="settings-row-desc" data-i18n="settings.language.desc">Display language for this app.</div>
              </div>
              <select class="settings-select settings-select-wide set-language" aria-label="Language" data-i18n-aria-label="settings.language.title"></select>
            </div>
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.waveDetail.title">Waveform detail</div>
                <div class="settings-row-desc" data-i18n="settings.waveDetail.desc">How finely the waveforms are drawn. Higher levels show each hit more clearly, which helps when you line up the beat grid or the lyrics. A song too long to open in memory keeps its stored detail and only gets narrower bars.</div>
              </div>
              <div class="settings-range">
                <input type="range" class="set-wave-detail" min="0" max="${MAX_DETAIL}" step="1" aria-label="Waveform detail" data-i18n-aria-label="settings.waveDetail.title" />
                <span class="settings-range-value set-wave-detail-value" aria-hidden="true"></span>
              </div>
            </div>
          </div>
        </div>
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.imports">Imports</h4>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.maxDuration.title">Max track length</div>
                <div class="settings-row-desc set-max-duration-desc">Longest track accepted for processing, in minutes (max 60).</div>
              </div>
              ${unitField('<input type="text" class="settings-num-input set-max-duration" inputmode="numeric" maxlength="2" aria-label="Max track length in minutes" data-i18n-aria-label="settings.maxDuration.title" />', "settings.unit.minutes", "min")}
            </div>
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.maxUpload.title">Max file size</div>
                <div class="settings-row-desc set-max-upload-desc">Largest file accepted for import, in MB (max 2048).</div>
              </div>
              ${unitField('<input type="text" class="settings-num-input set-max-upload" inputmode="numeric" maxlength="4" aria-label="Max file size in MB" data-i18n-aria-label="settings.maxUpload.title" />', "settings.unit.mb", "MB")}
            </div>
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.playlistLimit.title">Playlist import limit</div>
                <div class="settings-row-desc" data-i18n="settings.playlistLimit.desc">Most tracks one playlist import will queue (max 200).</div>
              </div>
              ${unitField('<input type="text" class="settings-num-input set-playlist-max" inputmode="numeric" maxlength="3" aria-label="Playlist import limit" data-i18n-aria-label="settings.playlistLimit.title" />', "settings.unit.tracks", "tracks")}
            </div>
          </div>
        </div>
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.playback">Playback</h4>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.skipSilence.title">Skip silence at the start</div>
                <div class="settings-row-desc" data-i18n="settings.skipSilence.desc">Play starts at the first sound instead of the silence before it, so a count-in leads straight into the song. The audio is not changed.</div>
              </div>
              <label class="settings-switch">
                <input type="checkbox" class="set-skip-silence" role="switch" aria-label="Skip silence at the start" data-i18n-aria-label="settings.skipSilence.title" />
                <span class="settings-switch-track"><span class="settings-switch-thumb"></span></span>
              </label>
            </div>
          </div>
        </div>
      </div>
      <div class="settings-pane hidden" data-pane="separation" id="settings-pane-separation" role="tabpanel" aria-labelledby="settings-tab-separation">
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.speed">Device and speed</h4>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.device.title">Compute device</div>
                <div class="settings-row-desc set-demucs-desc">Device used for stem separation. Applies to the next track.</div>
              </div>
              <select class="settings-select settings-select-wide set-demucs-device" aria-label="Compute device" data-i18n-aria-label="settings.device.title">
                <option value="auto" data-i18n="settings.device.auto">Auto</option>
                <option value="cuda">CUDA (NVIDIA)</option>
                <option value="mps">MPS (Apple Silicon)</option>
                <option value="cpu">CPU</option>
              </select>
            </div>
            <div class="device-why" hidden>
              <span class="settings-row-desc set-demucs-why"></span>
              <button class="settings-btn settings-registry-refresh set-device-copy" type="button" data-i18n="settings.device.copyDetails">Copy GPU details</button>
              <span class="settings-row-desc set-device-copy-status" role="status"></span>
            </div>
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.quality.title">Separation quality</div>
                <div class="settings-row-desc" data-i18n="settings.quality.desc">Best runs the separator twice with randomized shifts and averages the result, for cleaner stems in twice the time.</div>
                <div class="settings-row-desc set-quality-note"><strong data-i18n="settings.quality.demucsOnly">Best only applies when Demucs models are selected. Stems made by other models (Stem Fission, Kim, DeFormer) are not changed by it.</strong></div>
                <div class="settings-row-desc set-quality-off" role="status" hidden data-i18n="settings.quality.off">Not used: no stem in the current plan uses Demucs.</div>
              </div>
              <select class="settings-select settings-select-wide set-separation-quality" aria-label="Separation quality" data-i18n-aria-label="settings.quality.title">
                <option value="standard" data-i18n="settings.quality.standard">Standard</option>
                <option value="best" data-i18n="settings.quality.best">Best (2× slower)</option>
              </select>
            </div>
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.idleUnload.title">Free memory when idle</div>
                <div class="settings-row-desc set-idle-unload-desc">${esc(i18nT("settings.idleUnload.desc", { max: IDLE_UNLOAD_MAX_DEFAULT }))}</div>
              </div>
              ${unitField('<input type="text" class="settings-num-input set-idle-unload" inputmode="numeric" maxlength="4" aria-label="Free memory when idle" data-i18n-aria-label="settings.idleUnload.title" />', "settings.unit.minutes", "min")}
            </div>
            <div class="idle-unload-msg" role="status" aria-live="polite"></div>
          </div>
        </div>
        <!-- Filled by static/js/separationSettings.js from /api/settings. An
             older server sends no per-stem model fields, and the group stays hidden. -->
        <div class="settings-group stem-models-group" hidden>
          <h4 class="settings-group-title" data-i18n="settings.group.stemModels">Model for each stem</h4>
          <p class="settings-group-desc" data-i18n="settings.stemModels.desc">Which model separates each stem. A change applies to the next track. Best quality applies to the Demucs models only.</p>
          <p class="settings-group-desc models-open-line"><button class="models-open" type="button" data-open-tab="models" data-i18n="settings.models.open">Add or remove models in Models</button></p>
          <div class="settings-section">
            <div class="stem-models-summary">
              <p class="settings-row-desc set-stem-models-hardware" hidden></p>
              <p class="settings-row-desc set-stem-models-why" hidden></p>
              <p class="settings-row-desc set-stem-models-estimate" hidden></p>
              <div class="stem-models-actions">
                <button class="settings-btn set-stem-models-reset" type="button" data-i18n="settings.stemModels.reset">Use recommended</button>
                <!-- Shown when the server lists DeFormer (separationSettings.js); the note
                     below says why it cannot be pressed, or what the plan lacks. -->
                <button class="settings-btn set-stem-models-deformer" type="button" hidden aria-describedby="stemModelsDeformerNote" data-i18n="settings.stemModels.deformerAll">Use DeFormer for all stems</button>
                <span class="settings-row-desc stem-models-msg" role="status" aria-live="polite"></span>
              </div>
              <p class="settings-row-desc set-stem-models-deformer-hw" data-i18n="settings.stemModels.hw.deformer" hidden>DeFormer-S runs on a GPU with 16 GB of memory or more, DeFormer-M on one with 24 GB or more. They run on the processor only when you turn that on below, on a computer with 48 GB of system memory or more. Otherwise the next track uses the recommended model.</p>
              <p class="settings-row-desc set-stem-models-deformer-note" id="stemModelsDeformerNote" hidden></p>
            </div>
            <div class="stem-models-rows"></div>
            <!-- What the person lets DeFormer use; shown with the button above
                 (separationSettings.js). -->
            <div class="set-deformer-limits" hidden>
              <div class="settings-row">
                <div class="settings-row-text">
                  <div class="settings-row-title" data-i18n="settings.deformer.cpu.title">Run DeFormer on the processor</div>
                  <div class="settings-row-desc" data-i18n="settings.deformer.cpu.desc">Very slow, and it needs more than 34 GB of free memory. In a test, a 30 second clip was 7% done after about 7 minutes. Off: without a large enough GPU, the recommended model is used instead.</div>
                </div>
                <label class="settings-switch">
                  <input type="checkbox" class="set-deformer-cpu" aria-label="Run DeFormer on the processor" data-i18n-aria-label="settings.deformer.cpu.title" />
                  <span class="settings-switch-track"><span class="settings-switch-thumb"></span></span>
                </label>
              </div>
              <div class="settings-row">
                <div class="settings-row-text">
                  <div class="settings-row-title" data-i18n="settings.deformer.vram.title">GPU memory DeFormer may use</div>
                  <div class="settings-row-desc set-deformer-vram-desc"></div>
                </div>
                ${unitField('<input type="text" class="settings-num-input set-deformer-vram" inputmode="numeric" maxlength="4" aria-label="GPU memory DeFormer may use" data-i18n-aria-label="settings.deformer.vram.title" data-i18n-placeholder="settings.deformer.limit.auto" placeholder="Automatic" />', "settings.unit.gb", "GB")}
              </div>
              <div class="settings-row">
                <div class="settings-row-text">
                  <div class="settings-row-title" data-i18n="settings.deformer.ram.title">System memory DeFormer may use</div>
                  <div class="settings-row-desc set-deformer-ram-desc"></div>
                </div>
                ${unitField('<input type="text" class="settings-num-input set-deformer-ram" inputmode="numeric" maxlength="4" aria-label="System memory DeFormer may use" data-i18n-aria-label="settings.deformer.ram.title" data-i18n-placeholder="settings.deformer.limit.auto" placeholder="Automatic" />', "settings.unit.gb", "GB")}
              </div>
            </div>
          </div>
        </div>
        <!-- Speed test, drawn by static/js/separationSettings.js. Shown only
             when the server answers GET /api/speed-test. -->
        <div class="settings-group speed-test-group" hidden>
          <h4 class="settings-group-title" data-i18n="settings.speedTest.title">Benchmark</h4>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.speedTest.run">Run benchmark</div>
                <div class="settings-row-desc" data-i18n="settings.speedTest.desc">About a minute. It separates a short generated clip on each device and writes one test file to the StemData folder, then deletes it. Nothing is downloaded, and it runs only while no track is being separated.</div>
              </div>
              <button class="settings-btn settings-btn-accent set-speedtest-run" type="button" data-i18n="settings.speedTest.run">Run benchmark</button>
              <button class="settings-btn set-speedtest-cancel" type="button" hidden data-i18n="settings.speedTest.cancel">Cancel</button>
            </div>
            <div class="set-speedtest-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Benchmark" data-i18n-aria-label="settings.speedTest.title" hidden><span class="speed-test-bar"></span></div>
            <div class="settings-row-desc set-speedtest-msg" role="status" aria-live="polite"></div>
            <div class="set-speedtest-result" hidden>
              <div class="settings-row-title" data-i18n="settings.speedTest.result.title">Last result</div>
              <p class="settings-row-desc set-speedtest-stale" hidden data-i18n="settings.speedTest.stale">This result is from different hardware. Run the benchmark again.</p>
              <p class="settings-row-desc speed-test-reason" hidden></p>
              <p class="settings-row-desc speed-test-why" hidden></p>
              <p class="settings-row-desc speed-test-disk" hidden></p>
              <!-- Not a scroll box: the pane scrolls, the table grows with it. -->
              <div class="speed-test-table-wrap">
                <table class="library-editor-table set-speedtest-table" id="settings-speedtest-table">
                  <thead><tr>
                    <th scope="col" data-i18n="settings.speedTest.col.device">Device</th>
                    <th scope="col" data-i18n="settings.speedTest.col.model">Model</th>
                    <th scope="col" data-i18n="settings.speedTest.col.minutesHead">Time for a typical 4-minute song</th>
                  </tr></thead>
                  <tbody></tbody>
                </table>
              </div>
              <p class="settings-row-desc speed-test-estimate-note" hidden data-i18n="settings.speedTest.estimateNote">Estimate: not measured on your computer, calculated from the measured one.</p>
              <div class="speed-test-actions">
                <button class="settings-btn set-speedtest-devices" type="button" hidden aria-expanded="false" aria-controls="settings-speedtest-table">Show all devices</button>
                <button class="settings-btn settings-btn-accent set-speedtest-apply" type="button" hidden data-i18n="settings.speedTest.apply">Apply recommendation</button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <!-- MIDI from every lane, wired by static/js/transcriptionSettings.js.
           The notice is always on show. The engine lines, the reason it cannot
           run here and each lane's engine list come from GET /api/transcribe/status. -->
      <div class="settings-pane hidden" data-pane="transcription" id="settings-pane-transcription" role="tabpanel" aria-labelledby="settings-tab-transcription">
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.midi">MIDI from the lanes</h4>
          <p class="settings-group-desc" data-i18n="settings.midi.enginesDesc">Each lane has its own engine. Basic Pitch comes with StemDeck and is quick. YourMT3+ hears which instrument plays each note and keeps only the lane's own: it was the most accurate on the drums, bass, piano and other lanes, and downloads its model the first time. ByteDance Piano Transcription is best for solo piano. MuScriptor can take every lane, with weights you download yourself and set up in Settings, Models.</p>
          <p class="settings-group-desc models-open-line"><button class="models-open" type="button" data-open-tab="models" data-i18n="settings.models.openTranscription">See the transcription models in Models</button></p>
          <div class="settings-section">
            <div class="settings-row settings-row-stack transcription-notice">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.midi.noticeTitle">Your responsibility</div>
                <p class="settings-row-desc transcription-notice-text" data-i18n="settings.midi.notice">Transcription runs on this computer and sends nothing anywhere. You alone are responsible for having the rights to what you transcribe.</p>
                <p class="settings-row-desc transcription-engine" hidden></p>
                <p class="settings-row-desc transcription-unavailable" role="status" hidden></p>
              </div>
            </div>
${transcriptionLaneRows()}
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.midi.detail.title">Detail</div>
                <p class="settings-row-desc transcription-detail-desc" data-detail="balanced" data-i18n="settings.midi.detail.balancedDesc">Balanced: the notes most songs need, with few stray ones.</p>
                <p class="settings-row-desc transcription-detail-desc" data-detail="detailed" data-i18n="settings.midi.detail.detailedDesc">Detailed: quiet and short notes too, with more stray ones to delete.</p>
                <p class="settings-row-desc transcription-detail-desc" data-detail="clean" data-i18n="settings.midi.detail.cleanDesc">Clean: only clear notes, so some quiet ones are left out.</p>
                <p class="settings-row-desc transcription-detail-not-for" hidden></p>
              </div>
              <select class="settings-select settings-select-wide set-transcribe-detail" data-field="transcribe_detail" aria-label="Detail" data-i18n-aria-label="settings.midi.detail.title">
                <option value="balanced" data-i18n="settings.midi.detail.balanced">Balanced</option>
                <option value="detailed" data-i18n="settings.midi.detail.detailed">Detailed</option>
                <option value="clean" data-i18n="settings.midi.detail.clean">Clean</option>
              </select>
            </div>
            <div class="transcription-msg" role="status" aria-live="polite"></div>
          </div>
        </div>
      </div>
      <!-- Models: every supported model by purpose, drawn by static/js/modelsSettings.js
           from GET /api/models (hidden on a server without the route), then My models. -->
      <div class="settings-pane hidden" data-pane="models" id="settings-pane-models" role="tabpanel" aria-labelledby="settings-tab-models">
        <!-- Where the models are kept (#1252), wired by wireModelsLocation.
             Removed unless the desktop app's backend says it may move them. -->
        <div class="settings-group models-location-group" hidden>
          <div class="settings-section">
            <div class="settings-row settings-row-stack">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.modelsLocation.title">Models location</div>
                <div class="settings-row-desc" data-i18n="settings.modelsLocation.desc">Where the models are kept. Change moves them to a folder you choose, for example on a drive with more room. StemDeck uses the new folder after a restart.</div>
              </div>
              <div class="models-location">
                <code class="models-location-path" title=""></code>
                <span class="models-location-size"></span>
                <button class="settings-btn set-models-location" type="button" data-i18n="settings.stemsLocation.change">Change…</button>
              </div>
              <div class="models-location-msg" role="status" aria-live="polite"></div>
            </div>
          </div>
        </div>
        <div class="settings-group models-builtin-group" hidden>
          <h4 class="settings-group-title" data-i18n="settings.models.builtIn.title">Supported models</h4>
          <p class="settings-group-desc" data-i18n="settings.models.builtIn.desc">These are the models StemDeck can work with. Apart from the small Basic Pitch model, StemDeck does not ship them. They are listed here as a convenience: most are downloaded from their publisher the first time you need them, and a few use weights you bring yourself. Each model comes under its own licence, and how you use them is your own responsibility, so take a moment to read the licence shown on each row.</p>
          <div class="models-inventory"></div>
          <p class="settings-row-desc models-remove-note" data-i18n="settings.models.removeNote">Supported models cannot be removed here: a separation that is running may be reading one, and the next track would download it again.</p>
        </div>
        <!-- My models, wired by static/js/myModels.js (from separationSettings.js,
             whose stem selects offer them). Shown only when the server answers
             GET /api/my-models; an older server has no route. -->
        <div class="settings-group my-models-group" hidden>
          <h4 class="settings-group-title my-models-head">
            <button class="my-models-toggle" type="button" aria-expanded="false" aria-controls="myModelsBody"><span class="my-models-chevron" aria-hidden="true"></span><span data-i18n="settings.myModels.title">Advanced: My models</span></button>
          </h4>
          <div class="my-models-body" id="myModelsBody" hidden>
            <p class="my-models-notice" id="myModelsNotice" data-i18n="settings.myModels.notice">These models come from third parties. Models you load are your own responsibility, including their licence and your right to use them.</p>
            <p class="settings-row-desc my-models-pinned" hidden data-i18n="settings.myModels.pinned">This install uses one fixed model for every stem, so the models you add here are not used.</p>
            <p class="settings-row-desc my-models-unavailable" hidden data-i18n="settings.myModels.reason.unavailable">Models you add cannot run on this install.</p>
            <p class="settings-row-desc my-models-registry-reset" hidden data-i18n="settings.myModels.registryReset">The list of your models could not be read and was started again. The old file was kept beside it.</p>
            <form class="settings-section my-models-form" novalidate aria-labelledby="myModelsAddTitle">
              <div class="settings-row-title my-models-subtitle" id="myModelsAddTitle" data-i18n="settings.myModels.add.title">Add a model</div>
              <div class="my-models-field">
                <label class="my-models-label" for="myModelsLink" data-i18n="settings.myModels.link.label">Option 1: a Hugging Face link</label>
                <p class="settings-row-desc my-models-hint" id="myModelsLinkHint" data-i18n="settings.myModels.link.hint">Paste the address of the model's page. StemDeck downloads the model file and its config file for you.</p>
                <input class="settings-text-input my-models-link" id="myModelsLink" type="url" inputmode="url" autocomplete="off" spellcheck="false" maxlength="300" placeholder="https://huggingface.co/owner/repo" aria-describedby="myModelsLinkHint" />
              </div>
              <div class="my-models-or" aria-hidden="true" data-i18n="settings.myModels.or">or</div>
              <div class="my-models-label" data-i18n="settings.myModels.disk.label">Option 2: files from your computer</div>
              <p class="settings-row-desc my-models-hint" data-i18n="settings.myModels.disk.hint">Use this if you already downloaded the model.</p>
              <div class="my-models-field my-models-pick">
                <button class="settings-btn my-models-file-btn" type="button" aria-describedby="myModelsFileName myModelsFileHint" data-i18n="settings.myModels.file.choose">Choose model file...</button>
                <span class="my-models-file-name" id="myModelsFileName" data-i18n="settings.myModels.file.none">No model file chosen</span>
                <input class="my-models-file-input" id="myModelsFile" type="file" accept=".safetensors,.ckpt,.pth,.pt" hidden />
              </div>
              <p class="settings-row-desc my-models-hint" id="myModelsFileHint" data-i18n="settings.myModels.file.hint">The model itself, usually a .safetensors or .ckpt file, often several hundred MB.</p>
              <div class="my-models-field my-models-pick">
                <button class="settings-btn my-models-config-btn" type="button" aria-describedby="myModelsConfigName myModelsConfigHint" data-i18n="settings.myModels.config.choose">Choose config file...</button>
                <span class="my-models-file-name my-models-config-name" id="myModelsConfigName" data-i18n="settings.myModels.config.none">No config file chosen</span>
                <input class="my-models-config-input" id="myModelsConfig" type="file" accept=".yaml,.yml,.json" hidden />
              </div>
              <p class="settings-row-desc my-models-hint" id="myModelsConfigHint" data-i18n="settings.myModels.config.hint">The small .yaml or .json file published with the model. It is required: it describes how the model is built.</p>
              <fieldset class="my-models-stems">
                <legend class="my-models-label" data-i18n="settings.myModels.stems.legend">Which stems does this model separate?</legend>
                <p class="settings-row-desc my-models-stems-hint" data-i18n="settings.myModels.stems.hint">Tap every stem the model can extract.</p>
                <div class="my-models-stem-boxes">
                  <label class="my-models-chip"><input type="checkbox" class="my-models-stem" value="vocals" /><span class="my-models-chip-text" data-i18n="stem.vocals">Vocals</span></label>
                  <label class="my-models-chip"><input type="checkbox" class="my-models-stem" value="drums" /><span class="my-models-chip-text" data-i18n="stem.drums">Drums</span></label>
                  <label class="my-models-chip"><input type="checkbox" class="my-models-stem" value="bass" /><span class="my-models-chip-text" data-i18n="stem.bass">Bass</span></label>
                  <label class="my-models-chip"><input type="checkbox" class="my-models-stem" value="guitar" /><span class="my-models-chip-text" data-i18n="stem.guitar">Guitar</span></label>
                  <label class="my-models-chip"><input type="checkbox" class="my-models-stem" value="piano" /><span class="my-models-chip-text" data-i18n="stem.piano">Piano</span></label>
                </div>
              </fieldset>
              <label class="my-models-check my-models-licence"><input type="checkbox" class="my-models-licence-input" aria-describedby="myModelsNotice" /><span data-i18n="settings.myModels.licence">I have read this model's licence and I am allowed to use it</span></label>
              <div class="my-models-actions">
                <button class="settings-btn settings-btn-accent my-models-add" type="submit" disabled aria-describedby="myModelsMissing" data-i18n="settings.myModels.add">Add model</button>
                <button class="settings-btn my-models-upload-cancel" type="button" hidden data-i18n="settings.myModels.cancel">Cancel</button>
                <span class="settings-row-desc my-models-missing" id="myModelsMissing"></span>
              </div>
              <div class="my-models-upload" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Upload" data-i18n-aria-label="settings.myModels.upload.label" hidden><span class="my-models-upload-bar"></span></div>
              <p class="settings-row-desc my-models-msg" role="status" aria-live="polite"></p>
            </form>
            <div class="settings-section my-models-list-wrap">
              <div class="settings-row-title my-models-subtitle my-models-list-title" id="myModelsListTitle" tabindex="-1" data-i18n="settings.myModels.list.title">Your models</div>
              <ul class="my-models-list" aria-labelledby="myModelsListTitle" hidden></ul>
              <p class="settings-row-desc my-models-empty" data-i18n="settings.myModels.list.empty">No models yet. Add one above.</p>
              <p class="my-models-live" role="status" aria-live="polite"></p>
            </div>
          </div>
        </div>
      </div>
      <div class="settings-pane hidden" data-pane="library" id="settings-pane-library" role="tabpanel" aria-labelledby="settings-tab-library">
        <div class="settings-group settings-group-storage">
          <h4 class="settings-group-title" data-i18n="settings.group.storage">Storage</h4>
          <div class="settings-section">
            <div class="settings-row settings-row-stack">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.stemsLocation.title">StemData location</div>
              </div>
              <div class="stems-location">
                <code class="stems-location-path" title=""></code>
                <span class="stems-location-size"></span>
                <button class="settings-btn set-stems-location" type="button" data-i18n="settings.stemsLocation.change">Change…</button>
                <button class="settings-btn cancel-stems-move" type="button" hidden data-i18n="settings.stemsLocation.cancelMove">Cancel the move</button>
              </div>
              <div class="stems-location-msg" role="status" aria-live="polite"></div>
            </div>
            <div class="settings-row settings-row-stack exports-location-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.exportsLocation.title">Exports folder</div>
                <div class="settings-row-desc" data-i18n="settings.exportsLocation.desc">Where audio goes when you drag a stem or a loop out of StemDeck. Nothing here is ever deleted automatically, because a project that references a dragged file needs it to stay put.</div>
              </div>
              <div class="stems-location">
                <code class="exports-location-path" title=""></code>
                <button class="settings-btn set-exports-location" type="button" data-i18n="settings.exportsLocation.change">Change…</button>
              </div>
              <div class="exports-location-msg" role="status" aria-live="polite"></div>
            </div>
          </div>
        </div>
        <div class="settings-group settings-group-external-editors">
          <h4 class="settings-group-title" data-i18n="settings.group.externalEditors">External editors</h4>
          <div class="settings-section">
            <div class="settings-row settings-row-stack reaper-app-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.reaper.title">REAPER</div>
                <div class="settings-row-desc" data-i18n="settings.reaper.desc">Used by Open in REAPER in the Export menu. StemDeck finds REAPER where its installer puts it; choose it here if yours is somewhere else.</div>
              </div>
              <div class="stems-location">
                <code class="reaper-app-path" title=""></code>
                <button class="settings-btn set-reaper-app" type="button" data-i18n="settings.reaper.choose">Choose…</button>
                <button class="settings-btn reset-reaper-app" type="button" data-i18n="settings.reaper.reset" hidden>Find automatically</button>
              </div>
              <div class="reaper-app-msg" role="status" aria-live="polite"></div>
            </div>
          </div>
        </div>
        <div class="settings-group settings-group-stem-files">
          <h4 class="settings-group-title" data-i18n="settings.group.stemFiles">Stem files</h4>
          <div class="settings-section">
            <div class="settings-row stem-format-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.stemFormat.title">Stem storage format</div>
                <div class="settings-row-desc" data-i18n="settings.stemFormat.desc">How the stems of songs you add from now on are stored. New songs are stored as MP3 unless you choose Opus or WAV. Songs you already have keep their format. Opus files are about a quarter smaller than MP3 and sound as good; both are lossy. WAV is lossless and takes about ten times the space of MP3.</div>
                <div class="settings-row-desc stem-opus-unavailable" role="status" hidden data-i18n="settings.stemFormat.opusUnavailable">The FFmpeg StemDeck uses cannot write Opus, so songs are stored as MP3 at 128 kbps instead.</div>
              </div>
              <select class="settings-select settings-select-wide set-stem-format" aria-label="Stem storage format" data-i18n-aria-label="settings.stemFormat.title">
                <option value="mp3" selected data-i18n="settings.stemFormat.mp3">MP3 (default)</option>
                <option value="opus" data-i18n="settings.stemFormat.opus">Opus (smallest)</option>
                <option value="wav" data-i18n="settings.stemFormat.wav">WAV (lossless)</option>
              </select>
            </div>
            <div class="settings-row stem-bitrate-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.stemBitrate.title">MP3 bitrate</div>
                <div class="settings-row-desc" data-i18n="settings.stemBitrate.desc">Higher sounds closer to the original and takes more space. Applies to songs added from now on.</div>
              </div>
              <select class="settings-select set-stem-kbps" aria-label="MP3 bitrate" data-i18n-aria-label="settings.stemBitrate.title">
                ${[128, 192, 256].map((k) => `<option value="${k}"${k === 128 ? " selected" : ""}>${i18nT("settings.stemBitrate.option", { kbps: k })}</option>`).join("")}
              </select>
            </div>
          </div>
        </div>
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.cleanup">Automatic cleanup</h4>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.autoDelete.title">Automatically delete finished tracks</div>
                <div class="settings-row-desc" data-i18n="settings.autoDelete.desc">Off unless you turn it on. Separated tracks are kept forever by default. Deleting them cannot be undone.</div>
              </div>
              <label class="settings-switch">
                <input type="checkbox" class="auto-delete-input" aria-label="Automatically delete finished tracks" data-i18n-aria-label="settings.autoDelete.title" />
                <span class="settings-switch-track"><span class="settings-switch-thumb"></span></span>
              </label>
            </div>
            <div class="settings-row auto-delete-days-row disabled">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.autoDelete.daysTitle">Delete after</div>
                <div class="settings-row-desc auto-delete-days-desc">Days a finished track is kept before it is deleted.</div>
              </div>
              ${unitField('<input type="text" class="settings-num-input set-auto-delete-days" inputmode="numeric" maxlength="3" aria-label="Days a track is kept" data-i18n-aria-label="settings.autoDelete.daysTitle" />', "settings.unit.days", "days")}
            </div>
          </div>
        </div>
        <div class="settings-group">
          <div class="settings-section settings-section-table">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.outOfSync.subhead">Out of sync tracks</div>
                <div class="settings-row-desc library-editor-status" aria-live="polite"></div>
              </div>
              <button class="settings-btn settings-btn-accent library-editor-sync" type="button" data-i18n="settings.outOfSync.resync">Resync out of sync tracks</button>
            </div>
            <div class="library-editor-table-wrap">
              <table class="library-editor-table library-editor-sync-table">
                <colgroup><col class="le-col-name" /><col class="le-col-source" /><col class="le-col-loc" /></colgroup>
                <thead><tr><th data-i18n="settings.outOfSync.colName">Name</th><th data-i18n="settings.outOfSync.colSource">Source</th><th data-i18n="settings.outOfSync.colLocation">Location</th></tr></thead>
                <tbody class="library-editor-body"></tbody>
              </table>
            </div>
          </div>
        </div>
        <div class="settings-group settings-danger-zone">
          <h4 class="settings-group-title settings-danger-subhead" data-i18n="settings.dangerZone">Danger zone</h4>
          <p class="settings-group-desc" data-i18n="settings.dangerZone.desc">Actions here cannot be undone.</p>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.resetData.title">Reset app data</div>
                <div class="settings-row-desc" data-i18n="settings.resetData.desc">Permanently deletes every song and recording, and empties your library. On a shared server this affects everyone who uses it. Cannot be undone. "Reset app data" and "Empty trash" do not delete files you exported. Those stay where they were saved, for example in your Exports folder, until you delete them yourself.</div>
              </div>
              <button class="settings-reset-btn" type="button" data-i18n="settings.resetData.button">Reset app data…</button>
            </div>
          </div>
        </div>
      </div>
      <div class="settings-pane hidden" data-pane="details" id="settings-pane-details" role="tabpanel" aria-labelledby="settings-tab-details">
        <div class="settings-section">
          <div class="settings-row settings-row-stack acoustid-row">
            <div class="settings-row-text">
              <div class="settings-row-title" data-i18n="settings.acoustid.title">Song identification</div>
              <div class="settings-row-desc" data-i18n="settings.acoustid.desc">Optional. With a free AcoustID key, each import is identified by its audio fingerprint. Only the fingerprint is sent to AcoustID, never the audio. Without a key, tracks are identified by their tags on MusicBrainz.</div>
            </div>
            <div class="acoustid-key">
              <input type="password" class="settings-text-input set-acoustid-key" spellcheck="false" autocomplete="off" maxlength="64" placeholder="AcoustID API key" data-i18n-placeholder="settings.acoustid.placeholder" aria-label="AcoustID API key" data-i18n-aria-label="settings.acoustid.placeholder" />
              <button class="settings-btn set-acoustid-save" type="button" data-i18n="settings.acoustid.save">Save</button>
              <button class="settings-btn set-acoustid-clear" type="button" data-i18n="settings.acoustid.clear">Clear</button>
            </div>
            <div class="acoustid-key-msg" role="status" aria-live="polite"></div>
            <a class="acoustid-register" href="https://acoustid.org/new-application" target="_blank" rel="noopener noreferrer" data-i18n="settings.acoustid.register">Register a free key at acoustid.org</a>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-row settings-row-stack discogs-row">
            <div class="settings-row-text">
              <div class="settings-row-title" data-i18n="settings.discogs.title">Discogs</div>
              <div class="settings-row-desc" data-i18n="settings.discogs.desc">Band profiles, members and releases for bands Wikipedia does not cover, from Discogs. Optional.</div>
              <div class="settings-row-desc discogs-privacy" data-i18n="settings.discogs.privacy">Band names are sent to Discogs only when a token is saved, and only for a band Wikipedia has no history, members or albums for, or a name you search for that Wikipedia does not have.</div>
            </div>
            <div class="discogs-token">
              <input type="password" class="settings-text-input set-discogs-token" spellcheck="false" autocomplete="off" maxlength="80" placeholder="Discogs personal access token" data-i18n-placeholder="settings.discogs.placeholder" aria-label="Discogs personal access token" data-i18n-aria-label="settings.discogs.placeholder" />
              <button class="settings-btn set-discogs-save" type="button" data-i18n="settings.discogs.save">Save</button>
              <button class="settings-btn set-discogs-clear" type="button" data-i18n="settings.discogs.clear">Clear</button>
            </div>
            <div class="discogs-token-msg" role="status" aria-live="polite"></div>
            <a class="discogs-register" href="https://www.discogs.com/settings/developers" target="_blank" rel="noopener noreferrer" data-i18n="settings.discogs.register">Get a free token at discogs.com</a>
          </div>
        </div>
        <div class="settings-section">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-row-title" data-i18n="settings.transcribe.title">Transcribe lyrics</div>
              <div class="settings-row-desc set-transcribe-desc" data-i18n="settings.transcribe.desc">When no lyrics are found for a track, transcribe them from its vocals locally with Whisper. Auto does this only on an NVIDIA GPU. The first run downloads a speech model (1.6 GB for an NVIDIA GPU, 0.5 GB otherwise). Applies to the next track.</div>
            </div>
            <select class="settings-select settings-select-wide set-transcribe-lyrics" aria-label="Transcribe lyrics" data-i18n-aria-label="settings.transcribe.title">
              <option value="auto" data-i18n="settings.transcribe.auto">Auto (NVIDIA GPU only)</option>
              <option value="on" data-i18n="settings.transcribe.on">On</option>
              <option value="off" data-i18n="settings.transcribe.off">Off</option>
            </select>
          </div>
        </div>
      </div>
      <div class="settings-pane hidden" data-pane="export" id="settings-pane-export" role="tabpanel" aria-labelledby="settings-tab-export">
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.audio">Audio</h4>
          <div class="settings-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.export.sampleRate.title">Sample rate</div>
                <div class="settings-row-desc" data-i18n="settings.export.sampleRate.desc">Sample rate for exported mixes and regions (WAV, FLAC, MP3). 44.1 kHz suits most DAWs and samplers; pick another if your hardware needs it.</div>
              </div>
              <select class="settings-select set-export-samplerate" aria-label="Export sample rate" data-i18n-aria-label="settings.export.sampleRate.title">
                <option value="22050">22.05 kHz</option>
                <option value="32000">32 kHz</option>
                <option value="44100">44.1 kHz</option>
                <option value="48000">48 kHz</option>
              </select>
            </div>
          </div>
        </div>
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.video">Video</h4>
          <div class="settings-section video-encoder-section">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.export.videoQuality.title">MP4 video quality</div>
                <div class="settings-row-desc" data-i18n="settings.export.videoQuality.desc">Max resolution for MP4 export and YouTube video.</div>
              </div>
              <select class="settings-select set-video-height" aria-label="MP4 video quality" data-i18n-aria-label="settings.export.videoQuality.title">
                <option value="360">360p</option>
                <option value="480">480p</option>
                <option value="720">720p</option>
                <option value="1080">1080p</option>
              </select>
            </div>
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.export.encoder.title">Video encoder</div>
                <div class="settings-row-desc set-video-encoder-desc" data-i18n="settings.export.encoder.desc">Encoder for the Performance MP4 export. Auto uses the GPU only with NVIDIA on Windows, the one GPU tested so far, and the CPU everywhere else. To use another GPU, press Test encoders, then pick one that works in this list. A GPU file that fails its check is made again on the CPU.</div>
              </div>
              <select class="settings-select settings-select-wide set-video-encoder" aria-label="Video encoder" data-i18n-aria-label="settings.export.encoder.title">
                <option value="auto" data-i18n="settings.export.encoder.auto">Auto</option>
                <option value="cpu" data-i18n="settings.export.encoder.cpu">CPU only</option>
              </select>
            </div>
            <div class="video-encoder-actions">
              <button class="settings-btn settings-registry-refresh video-encoder-test" type="button" data-i18n="settings.export.encoder.test">Test encoders</button>
              <button class="settings-btn settings-registry-refresh video-encoder-copy" type="button" data-i18n="settings.export.encoder.copy" hidden>Copy</button>
              <span class="settings-row-desc video-encoder-status" role="status"></span>
            </div>
            <div class="library-editor-table-wrap video-encoder-table-wrap" hidden></div>
          </div>
        </div>
      </div>
      <!-- Filled by static/js/capture/recordingSettings.js the first time the tab opens. -->
      <div class="settings-pane hidden" data-pane="recording" id="settings-pane-recording" role="tabpanel" aria-labelledby="settings-tab-recording"></div>
      <!-- Filled by static/js/controller/controllersSettings.js the first time the tab opens. -->
      <div class="settings-pane hidden" data-pane="controllers" id="settings-pane-controllers" role="tabpanel" aria-labelledby="settings-tab-controllers"></div>
      <div class="settings-pane hidden" data-pane="network" id="settings-pane-network" role="tabpanel" aria-labelledby="settings-tab-network">
        ${networkSettingsHtml()}
        <div class="settings-section">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-row-title" data-i18n="settings.network.port.title">Port</div>
              <div class="settings-row-desc" data-i18n="settings.network.port.desc">Port StemDeck runs on. Restart to apply.</div>
            </div>
            <input type="text" class="settings-num-input set-port" inputmode="numeric" maxlength="5" aria-label="Port" data-i18n-aria-label="settings.network.port.title" />
          </div>
        </div>
      </div>
      <!-- Online sources (#1089). The responsibility text is always on show,
           not only at the moment of turning them on, and the box under it is
           ticked before the switch can turn on (wireOnlineSources). YouTube
           cookies sit here because they only matter while the switch is on. -->
      <div class="settings-pane hidden" data-pane="experimental" id="settings-pane-experimental" role="tabpanel" aria-labelledby="settings-tab-experimental">
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.onlineSources">Online sources</h4>
          <div class="settings-section">
            <div class="settings-row settings-row-stack online-sources-terms">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.onlineSources.termsTitle">Your responsibility</div>
                <p class="settings-row-desc online-sources-disclaimer" id="onlineSourcesDisclaimer" data-i18n="settings.onlineSources.disclaimer">You alone are responsible for what you search for and download, and for following the terms of each service and copyright law. StemDeck only provides a connection to the open source tool yt-dlp and has no responsibility for how it is used.</p>
              </div>
              <label class="online-sources-accept">
                <input type="checkbox" class="online-sources-accept-input" aria-describedby="onlineSourcesDisclaimer" />
                <span data-i18n="settings.onlineSources.accept">I have read this and I accept it</span>
              </label>
            </div>
            <div class="settings-row online-sources-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.onlineSources.title">Online search and link import</div>
                <div class="settings-row-desc" data-i18n="settings.onlineSources.desc">Off by default. When on, the box at the top searches YouTube and SoundCloud, and a link from either one is imported through yt-dlp. Files you upload work either way.</div>
              </div>
              <label class="settings-switch">
                <input type="checkbox" role="switch" class="online-sources-input" aria-label="Online search and link import" data-i18n-aria-label="settings.onlineSources.title" aria-describedby="onlineSourcesMsg" />
                <span class="settings-switch-track"><span class="settings-switch-thumb"></span></span>
              </label>
            </div>
            <div class="online-sources-msg" id="onlineSourcesMsg" role="status" aria-live="polite"></div>
            <div class="settings-row settings-row-stack">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.cookies.title">YouTube cookies</div>
                <div class="settings-row-desc" data-i18n="settings.cookies.desc">Optional. A cookies.txt file in the StemDeck data folder, used only when YouTube asks StemDeck to confirm it is not a bot. Leave this empty unless imports are failing.</div>
              </div>
              <input type="text" class="settings-text-input set-cookies-file" spellcheck="false" autocomplete="off" placeholder="Path to cookies.txt" data-i18n-placeholder="settings.cookies.placeholder" aria-label="YouTube cookies" data-i18n-aria-label="settings.cookies.title" />
              <div class="cookies-file-msg" role="status" aria-live="polite"></div>
            </div>
          </div>
        </div>
      </div>
      <!-- Crash reports (desktop only, off by default; docs/privacy.md). The
           switch is the only way in, nothing is pre-ticked, and every feature
           works the same with it off. wirePrivacySettings asks the shell for
           the state: the page never decides it. -->
      <div class="settings-pane hidden" data-pane="privacy" id="settings-pane-privacy" role="tabpanel" aria-labelledby="settings-tab-privacy">
        <!-- A server shows this sentence and nothing else: the pane gets
             .privacy-server (wirePrivacySettings), which hides every sibling. -->
        <p class="settings-server-note crash-reports-server-note" data-i18n="settings.crashReports.serverNote">This StemDeck runs as a server, and a server never sends crash reports. They exist only in the desktop app, and only once they are turned on there.</p>
        <div class="settings-group">
          <h4 class="settings-group-title" data-i18n="settings.group.crashReports">Crash reports</h4>
          <div class="settings-section">
            <div class="settings-row crash-reports-row crash-desktop-only">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.crashReports.title">Send crash reports</div>
                <div class="settings-row-desc" id="crashReportsDesc" data-i18n="settings.crashReports.desc">Off unless you turn it on. When on, the desktop app sends a short report to StemDeck's developer each time it crashes or hits an error, so the problem can be found and fixed. Turning it off stops reports at once. Every feature works the same either way.</div>
              </div>
              <label class="settings-switch">
                <input type="checkbox" role="switch" class="crash-reports-input" aria-label="Send crash reports" data-i18n-aria-label="settings.crashReports.title" aria-describedby="crashReportsDesc crashReportsMsg" />
                <span class="settings-switch-track"><span class="settings-switch-thumb"></span></span>
              </label>
            </div>
            <p class="settings-server-note crash-reports-unavailable" hidden data-i18n="settings.crashReports.unavailable">Crash reports are not available in this build. Nothing is ever sent from it.</p>
            <div class="crash-reports-msg crash-desktop-only" id="crashReportsMsg" role="status" aria-live="polite"></div>
            <div class="settings-row settings-row-stack">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.crashReports.sentTitle">What a report holds</div>
                <p class="crash-reports-promise" data-i18n="settings.crashReports.promise">Nothing personal is sent. A report never holds your name, email address, file or song names, folder paths, or any ID that points to you. Personal details are removed on your computer, before anything is sent, and you can read the exact report below.</p>
                <ul class="crash-reports-list">
                  <li data-i18n="settings.crashReports.sentError">The error message, and the names of the functions in StemDeck's code that were running, with their line numbers. Never a file name or a folder path. Folder paths, file and song names, web addresses, email addresses, IP addresses and long ID numbers are taken out of the message first.</li>
                  <li data-i18n="settings.crashReports.sentVersion">The StemDeck version, and whether it is a release or a test build.</li>
                  <li data-i18n="settings.crashReports.sentSystem">The operating system (Windows, macOS or Linux) and the processor type, such as x86_64.</li>
                  <li data-i18n="settings.crashReports.sentGpu">How stems are separated here: CUDA, Apple MPS or the CPU. Never the graphics card's name.</li>
                  <li data-i18n="settings.crashReports.sentPart">Whether the error came from the app window or from the part of the app that starts it.</li>
                </ul>
              </div>
            </div>
            <!-- Made-up data, built in Rust by the real scrubbing (crash_report_example),
                 so it cannot drift from what a real report holds. Static once loaded. -->
            <div class="settings-row settings-row-stack crash-reports-example-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.crashReports.exampleTitle">Example report</div>
                <div class="settings-row-desc crash-desktop-only" id="crashReportsExampleDesc" data-i18n="settings.crashReports.exampleDesc">Made-up sample data, not taken from your computer. It shows the exact shape a real report has. The fake folder path, song file name, email address and web address in the sample error are already replaced, as they would be in a real report.</div>
              </div>
              <textarea class="settings-registry-view crash-reports-example crash-desktop-only" readonly spellcheck="false" aria-label="Example report (read only)" data-i18n-aria-label="settings.crashReports.exampleAria" aria-describedby="crashReportsExampleDesc" data-i18n="settings.logs.loading">Loading…</textarea>
            </div>
            <div class="settings-row settings-row-stack">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.crashReports.neverTitle">What is never sent</div>
                <ul class="crash-reports-list">
                  <li data-i18n="settings.crashReports.neverPerson">Your name, user name, email address, computer name, or any ID that could link one report to another or to you.</li>
                  <li data-i18n="settings.crashReports.neverFiles">Your songs, stems, recordings, lyrics, or the names of any file or folder.</li>
                  <li data-i18n="settings.crashReports.neverActivity">What you click, play or search for. StemDeck does not track how you use it.</li>
                  <li data-i18n="settings.crashReports.neverIp">Your IP address is not put in a report. Like any connection, the report server sees it while the report arrives, and it is set not to store it.</li>
                </ul>
              </div>
            </div>
            <div class="settings-row settings-row-stack">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.crashReports.whereTitle">Where reports go</div>
                <div class="settings-row-desc" data-i18n="settings.crashReports.where">To Sentry, a crash reporting service, which stores them in the European Union. Only StemDeck's developer can read them. They are never sold or shared, and they are deleted after a fixed time.</div>
                <a class="crash-reports-notice" href="https://github.com/stemdeckapp/stemdeck/blob/main/docs/privacy.md" target="_blank" rel="noopener noreferrer" data-i18n="settings.crashReports.notice">Read the privacy notice</a>
              </div>
            </div>
            <div class="settings-row settings-row-stack crash-desktop-only">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.crashReports.deleteTitle">Delete what was sent</div>
                <div class="settings-row-desc" data-i18n="settings.crashReports.delete">A report carries nothing that points to you, so nobody can look your reports up by name. To have a report deleted, copy its event_id from Last report below and send it to the developer, using the contact in the privacy notice. For an older report, give the date and time of the crash.</div>
              </div>
            </div>
          </div>
        </div>
        <div class="settings-section settings-section-fill crash-desktop-only">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-row-title" data-i18n="settings.crashReports.lastTitle">Last report</div>
              <div class="settings-row-desc" data-i18n="settings.crashReports.lastDesc">The exact report sent most recently, as it was sent. Kept in memory only, and gone when StemDeck closes.</div>
            </div>
            <button class="settings-btn crash-reports-refresh" type="button" data-i18n="settings.logs.refresh">Refresh</button>
          </div>
          <textarea class="settings-registry-view crash-reports-last" readonly spellcheck="false" aria-label="Last report (read only)" data-i18n-aria-label="settings.crashReports.lastAria" data-i18n="settings.crashReports.lastEmpty">Nothing has been sent yet.</textarea>
        </div>
      </div>
      <div class="settings-pane hidden" data-pane="logs" id="settings-pane-logs" role="tabpanel" aria-labelledby="settings-tab-logs">
        <div class="settings-section">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-row-title" data-i18n="settings.exportLogs.title">Export logs</div>
              <div class="settings-row-desc" data-i18n="settings.exportLogs.descLogs">Download every log file as one zip file, ready to attach to a bug report.</div>
            </div>
            <button class="settings-btn settings-btn-accent settings-export-logs" type="button" data-i18n="settings.exportLogs.button">Export logs</button>
          </div>
        </div>
        <div class="settings-section settings-section-fill">
          <div class="settings-subtabs" role="tablist" aria-label="Logs" data-i18n-aria-label="settings.tab.logs">
            <button class="settings-subtab active" type="button" data-sub="location" role="tab" aria-selected="true" data-i18n="settings.logs.locationTab">Location</button>
            <button class="settings-subtab" type="button" data-sub="application" role="tab" aria-selected="false" data-i18n="settings.logs.applicationTab">Application log</button>
            <button class="settings-subtab" type="button" data-sub="backend" role="tab" aria-selected="false" data-i18n="settings.logs.backendTab">Backend log</button>
            <button class="settings-subtab" type="button" data-sub="setup" role="tab" aria-selected="false" data-i18n="settings.logs.setupTab">Setup log</button>
          </div>
          <div class="settings-subpane" data-subpane="location">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.logs.location.title">Log location</div>
                <div class="settings-row-desc" data-i18n="settings.logs.location.desc">Where StemDeck writes its logs on this machine. Read-only. Open them in a file manager or use Export logs.</div>
              </div>
              <button class="settings-btn settings-logs-refresh" type="button" data-i18n="settings.logs.refresh">Refresh</button>
            </div>
            <div class="settings-logs-dir"><code class="settings-logs-path" data-i18n="settings.logs.loading">Loading…</code></div>
            <div class="settings-logs-list" data-i18n="settings.logs.loading">Loading…</div>
          </div>
          <div class="settings-subpane hidden" data-subpane="application">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.logs.application.title">Application log</div>
                <div class="settings-row-desc" data-i18n="settings.logs.application.desc">The last hour from <code>stemdeck.log</code>: pipeline, API and job activity. Read-only.</div>
              </div>
              <button class="settings-btn settings-logtail-refresh" type="button" data-view="application" data-i18n="settings.logs.refresh">Refresh</button>
            </div>
            <textarea class="settings-registry-view settings-logtail-view" data-view="application" readonly spellcheck="false" aria-label="Application log (read only)" data-i18n-aria-label="settings.logs.applicationAria" data-i18n="settings.logs.loading">Loading…</textarea>
          </div>
          <div class="settings-subpane hidden" data-subpane="backend">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.logs.backend.title">Backend log</div>
                <div class="settings-row-desc" data-i18n="settings.logs.backend.desc">The last hour from <code>backend.log</code>: raw output of the bundled Python process, including anything that crashed it before the application log could record it. Desktop app only. Read-only.</div>
              </div>
              <button class="settings-btn settings-logtail-refresh" type="button" data-view="backend" data-i18n="settings.logs.refresh">Refresh</button>
            </div>
            <textarea class="settings-registry-view settings-logtail-view" data-view="backend" readonly spellcheck="false" aria-label="Backend log (read only)" data-i18n-aria-label="settings.logs.backendAria" data-i18n="settings.logs.loading">Loading…</textarea>
          </div>
          <div class="settings-subpane hidden" data-subpane="setup">
            <div class="settings-row">
              <div class="settings-row-text">
                <div class="settings-row-title" data-i18n="settings.logs.setup.title">Setup log</div>
                <div class="settings-row-desc" data-i18n="settings.logs.setup.desc">The last hour from <code>setup.log</code>: first-run setup and GPU runtime installation. Desktop app only. Read-only.</div>
              </div>
              <button class="settings-btn settings-logtail-refresh" type="button" data-view="setup" data-i18n="settings.logs.refresh">Refresh</button>
            </div>
            <textarea class="settings-registry-view settings-logtail-view" data-view="setup" readonly spellcheck="false" aria-label="Setup log (read only)" data-i18n-aria-label="settings.logs.setupAria" data-i18n="settings.logs.loading">Loading…</textarea>
          </div>
        </div>
      </div>
      <div class="settings-pane hidden" data-pane="registry" id="settings-pane-registry" role="tabpanel" aria-labelledby="settings-tab-registry">
        <div class="settings-section settings-section-fill">
          <div class="settings-row">
            <div class="settings-row-text">
              <div class="settings-row-title" data-i18n="settings.registry.title">Job registry</div>
              <div class="settings-row-desc" data-i18n="settings.registry.desc">Read-only view of <code>registry.json</code>, the persisted list of completed jobs on disk.</div>
            </div>
            <button class="settings-btn settings-registry-reload" type="button" data-i18n="settings.logs.refresh">Refresh</button>
          </div>
          <textarea class="settings-registry-view" readonly spellcheck="false" aria-label="Job registry (read only)" data-i18n-aria-label="settings.registry.aria" data-i18n="settings.logs.loading">Loading…</textarea>
        </div>
      </div>
        <footer class="settings-foot">
          <span class="settings-foot-note" data-i18n="settings.foot.note">Most changes save as soon as you make them.</span>
          <button class="settings-done" type="button" data-i18n="settings.done">Done</button>
        </footer>
      </section>
    </div>
  `;
  applyTranslations(overlay);
  renderInlineCode(overlay);

  renderLibraryRows(overlay.querySelector(".library-editor-body"));

  const dialog = overlay.querySelector(".library-editor");
  const tabs = [...overlay.querySelectorAll(".settings-tab")];
  tabs.forEach((tab) => {
    // Deep links (openRecordingSettings, the Discogs note) click the tab, so
    // the click is the one way into a section.
    tab.addEventListener("click", () => selectSettingsTab(overlay, tab.dataset.tab));
  });
  overlay.querySelector(".settings-tabs")?.addEventListener("keydown", (e) => {
    const at = tabs.indexOf(document.activeElement);
    if (at < 0) return;
    const next = nextTabIndex(at, e.key, tabs.length);
    if (next === null) return;
    e.preventDefault();
    tabs[next].focus();
    // Selection follows focus, except that the Recording section opens the
    // microphone and camera: arrowing past it must not start them, so it
    // waits until focus has rested on it for a moment.
    selectSettingsTab(overlay, tabs[next].dataset.tab, { deferRecording: true });
  });

  // "Add or remove models in Models" and the like: open that section, with
  // focus on its tab, as a click on the tab would.
  overlay.querySelectorAll("[data-open-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectSettingsTab(overlay, btn.dataset.openTab);
      overlay.querySelector(`.settings-tab[data-tab="${btn.dataset.openTab}"]`)?.focus();
    });
  });
  overlay.querySelector('[data-pane="registry"] .settings-registry-reload')
    ?.addEventListener("click", () => loadRegistryView(overlay));
  overlay.querySelector(".settings-logs-refresh")?.addEventListener("click", () => loadLogsView(overlay));
  overlay.querySelectorAll(".settings-subtab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const name = tab.dataset.sub;
      overlay.querySelectorAll(".settings-subtab").forEach((t) => {
        t.classList.toggle("active", t === tab);
        t.setAttribute("aria-selected", String(t === tab));
      });
      overlay.querySelectorAll(".settings-subpane").forEach((p) => p.classList.toggle("hidden", p.dataset.subpane !== name));
      if (name === "location") loadLogsView(overlay);
      else loadLogTail(overlay, name);
    });
  });
  overlay.querySelectorAll(".settings-logtail-refresh").forEach((b) =>
    b.addEventListener("click", () => loadLogTail(overlay, b.dataset.view)));
  overlay.querySelector(".settings-export-logs")?.addEventListener("click", (e) => exportLogs(e.currentTarget));

  wireSettingsSearch(overlay);

  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closeLibraryEditor(); });
  overlay.querySelector(".library-editor-close")?.addEventListener("click", closeLibraryEditor);
  overlay.querySelector(".settings-done")?.addEventListener("click", closeLibraryEditor);
  overlay.querySelector(".library-editor-sync")?.addEventListener("click", () => resyncLibrary());
  // Escape closes from anywhere (the overlay isn't focused, so listen on
  // document). The reset confirmation sits above Settings: Escape closes that
  // one alone, and a search being typed is cleared before Settings closes.
  libraryEditorOnKey = (e) => {
    if (e.code !== "Escape") return;
    if (resetConfirmOverlay) {
      closeResetConfirm();
      overlay.querySelector(".settings-reset-btn")?.focus();
      return;
    }
    const search = overlay.querySelector(".settings-search-input");
    if (e.target === search && search.value) {
      e.preventDefault();
      clearSettingsSearch(overlay);
      return;
    }
    closeLibraryEditor();
  };
  document.addEventListener("keydown", libraryEditorOnKey);
  // Keep Tab inside the dialog while it is open.
  dialog.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const items = settingsFocusables(dialog);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  document.body.appendChild(overlay);
  libraryEditor = overlay;
  refreshLibrarySyncSummary();
  selectSettingsTab(overlay, keepTab);
  const isDesktop = Boolean(window.__TAURI__?.core?.invoke);
  wireLanguageSetting(overlay);
  wireWaveDetailSetting(overlay);
  wireGeneralSettings(overlay);
  wirePlaybackSettings(overlay);
  wireSeparationSettings(overlay);
  wireTranscriptionSettings(overlay);
  wireModelsSettings(overlay);
  wireModelsLocation(overlay);
  wireOnlineSources(overlay);
  wirePrivacySettings(overlay);
  wireVideoEncoderSetting(overlay, showError);
  wireAcoustidSetting(overlay);
  wireDiscogsSetting(overlay);
  // A Storage card whose two rows both went (a server or a browser has
  // neither) would be a heading over an empty box.
  Promise.allSettled([wireStemsLocation(overlay), wireExportsLocation(overlay)]).then(() => {
    const storage = overlay.querySelector(".settings-group-storage");
    if (storage && !storage.querySelector(".settings-row")) storage.remove();
  });
  wireExternalEditors(overlay);
  wireNetworkSetting(overlay).then(() => watchNetworkStatus(overlay));
  if (!isDesktop) {
    overlay.querySelector(".net-access-input")?.setAttribute("disabled", "");
    overlay.querySelector(".set-port")?.setAttribute("readonly", "");
    overlay.querySelector(".set-port")?.setAttribute("disabled", "");
    const note = document.createElement("p");
    note.className = "settings-server-note";
    note.textContent = i18nT("settings.readOnlyServer");
    overlay.querySelector("[data-pane='network']")?.prepend(note);
  }
  // Reset app data (#312): originally a "session keeps coming back across
  // desktop reinstalls" fix (the real persisted state lives in
  // ~/Documents/StemDeck, not the extracted package's own bundled data/
  // folder), available in server mode too -- same network_gate trust
  // boundary as every other settings-mutating endpoint, enforced
  // server-side (not just hidden here). On a shared server this deletes
  // every user's library, which the confirm dialog says explicitly.
  overlay.querySelector(".settings-reset-btn")?.addEventListener("click", () => {
    openResetConfirm();
  });

  if (refocusLanguage) overlay.querySelector(".set-language")?.focus();
  else overlay.querySelector(".settings-tab.active")?.focus();
}

// A few help lines name a file as <code>name</code> inside the translated
// string, and applyTranslations writes text, so the tags showed as typed.
// Rebuilt as elements here; the strings are the app's own, and the file name
// still goes in as text.
function renderInlineCode(root) {
  for (const el of root.querySelectorAll(".settings-row-desc[data-i18n]")) {
    const text = el.textContent;
    if (!text.includes("<code>")) continue;
    el.textContent = "";
    for (const part of text.split(/(<code>.*?<\/code>)/)) {
      const m = /^<code>(.*)<\/code>$/.exec(part);
      if (m) {
        const code = document.createElement("code");
        code.textContent = m[1];
        el.appendChild(code);
      } else if (part) {
        el.appendChild(document.createTextNode(part));
      }
    }
  }
}

/** What Tab can reach in the dialog, in order. */
function settingsFocusables(root) {
  return [...root.querySelectorAll("button, [href], input, select, textarea, [tabindex]")].filter(
    (el) => el.tabIndex >= 0 && !el.disabled && !el.closest("[hidden], .hidden") && el.getClientRects().length > 0,
  );
}

/** Show one section: its tab, its pane, its title and description. */
function selectSettingsTab(overlay, name, { deferRecording = false } = {}) {
  const section = SETTINGS_SECTIONS.find((s) => s.id === name);
  if (!section) return;
  if (settingsSearching) clearSettingsSearch(overlay, { restore: false });
  const changed = settingsActiveTab !== name;
  settingsActiveTab = name;
  overlay.querySelectorAll(".settings-tab").forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", String(on));
    t.tabIndex = on ? 0 : -1;
    // In a narrow window the sections are a row that scrolls sideways.
    if (on && changed) t.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  overlay.querySelectorAll(".settings-pane").forEach((p) => p.classList.toggle("hidden", p.dataset.pane !== name));
  if (changed) {
    const pane = overlay.querySelector(`.settings-pane[data-pane="${name}"]`);
    if (pane) pane.scrollTop = 0;
  }
  setSettingsHead(overlay, i18nT(section.label), i18nT(section.desc));
  if (name === "registry") loadRegistryView(overlay);
  if (name === "logs") loadLogsView(overlay);
  if (name === "privacy") loadCrashReportsView(overlay);
  // The Recording tab holds the microphone and camera open while it shows.
  if (name === "recording") {
    if (!deferRecording) enterRecordingPane(overlay);
    else {
      setTimeout(() => {
        if (libraryEditor === overlay && settingsActiveTab === "recording" && !settingsSearching) {
          enterRecordingPane(overlay);
        }
      }, 450);
    }
  } else {
    recordingPane?.leave();
  }
  if (name === "controllers") enterControllersPane(overlay);
  else controllersPane?.leave();
}

function setSettingsHead(overlay, title, desc) {
  const t = overlay.querySelector(".settings-main-title");
  const d = overlay.querySelector(".settings-main-desc");
  if (t) t.textContent = title;
  if (d) d.textContent = desc;
}

// ── Settings search ──
// Matches the label and help text of every setting, across all sections,
// and lists the matches in place of the section. Picking one opens its
// section with the setting scrolled to and briefly marked. The controls are
// never moved or copied: each still lives, and is wired, in its own pane.

function settingsSearchEntries(overlay) {
  const entries = [];
  for (const s of SETTINGS_SECTIONS) {
    const pane = overlay.querySelector(`.settings-pane[data-pane="${s.id}"]`);
    if (!pane) continue;
    const section = i18nT(s.label);
    const rows = [...pane.querySelectorAll(".settings-row")];
    if (s.id === "recording" && !rows.length) {
      for (const key of RECORDING_SEARCH_ROWS) {
        entries.push({
          pane: s.id, section, group: "", el: null,
          title: i18nT(`settings.rec.${key}.title`),
          desc: i18nT(`settings.rec.${key}.desc`),
        });
      }
      continue;
    }
    if (s.id === "controllers" && !rows.length) {
      for (const [title, desc] of CONTROLLERS_SEARCH_ROWS) {
        entries.push({ pane: s.id, section, group: "", el: null, title: i18nT(title), desc: i18nT(desc) });
      }
      continue;
    }
    for (const row of rows) {
      // A row its own section is hiding (the MP3 bitrate while WAV is chosen),
      // or one inside a hidden group (the speed test on a server without it),
      // would be a result that opens on nothing.
      if (row.hidden || row.parentElement?.closest("[hidden]")) continue;
      const title = row.querySelector(".settings-row-title")?.textContent.trim();
      if (!title) continue;
      const desc = [...row.querySelectorAll(".settings-row-desc")]
        .map((d) => d.textContent.trim())
        .filter(Boolean)
        .join(" ");
      const group = row.closest(".settings-group")?.querySelector(".settings-group-title")?.textContent.trim() || "";
      entries.push({ pane: s.id, section, group, title, desc, el: row });
    }
  }
  return entries;
}

function appendHighlighted(parent, text, ranges) {
  for (const part of highlightParts(text, ranges)) {
    if (part.match) {
      const mark = document.createElement("mark");
      mark.textContent = part.text;
      parent.appendChild(mark);
    } else {
      parent.appendChild(document.createTextNode(part.text));
    }
  }
}

function wireSettingsSearch(overlay) {
  const input = overlay.querySelector(".settings-search-input");
  const clearBtn = overlay.querySelector(".settings-search-clear");
  const list = overlay.querySelector(".settings-results-list");
  if (!input || !list) return;
  input.addEventListener("input", () => runSettingsSearch(overlay, input.value));
  input.addEventListener("keydown", (e) => {
    const first = list.querySelector(".settings-result");
    if (e.key === "ArrowDown" && first) {
      e.preventDefault();
      first.focus();
    } else if (e.key === "Enter" && first) {
      e.preventDefault();
      first.click();
    }
  });
  clearBtn?.addEventListener("click", () => {
    clearSettingsSearch(overlay);
    input.focus();
  });
  list.addEventListener("keydown", (e) => {
    const items = [...list.querySelectorAll(".settings-result")];
    const at = items.indexOf(document.activeElement);
    if (at < 0) return;
    if (e.key === "ArrowDown" && at < items.length - 1) {
      e.preventDefault();
      items[at + 1].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      (at > 0 ? items[at - 1] : input).focus();
    }
  });
}

function runSettingsSearch(overlay, query) {
  const results = overlay.querySelector(".settings-results");
  const list = overlay.querySelector(".settings-results-list");
  const status = overlay.querySelector(".settings-results-status");
  const clearBtn = overlay.querySelector(".settings-search-clear");
  const q = String(query || "").trim();
  if (!q) {
    clearSettingsSearch(overlay);
    return;
  }
  if (!settingsSearching) {
    settingsSearching = true;
    // Results replace the section: the Recording one lets go of the
    // microphone and camera while it is out of sight.
    recordingPane?.leave();
    controllersPane?.leave();
    overlay.querySelectorAll(".settings-pane").forEach((p) => p.classList.add("hidden"));
    results.hidden = false;
    overlay.querySelector(".library-editor")?.classList.add("is-searching");
  }
  if (clearBtn) clearBtn.hidden = false;
  const found = searchSettings(settingsSearchEntries(overlay), q);
  const counts = countBySection(found);
  overlay.querySelectorAll(".settings-tab").forEach((t) => {
    t.classList.toggle("no-match", !counts[t.dataset.tab]);
  });
  setSettingsHead(overlay, i18nT("settings.search.title"), i18nT("settings.search.for", { query: q }));
  list.textContent = "";
  status.textContent = found.length ? "" : i18nT("settings.search.noResults", { query: q });
  status.classList.toggle("is-empty", !found.length);
  for (const { entry, titleRanges, descRanges } of found) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "settings-result";
    const path = document.createElement("span");
    path.className = "settings-result-path";
    path.textContent = entry.group ? `${entry.section} / ${entry.group}` : entry.section;
    const title = document.createElement("span");
    title.className = "settings-result-title";
    appendHighlighted(title, entry.title, titleRanges);
    btn.append(path, title);
    if (entry.desc) {
      const desc = document.createElement("span");
      desc.className = "settings-result-desc";
      appendHighlighted(desc, entry.desc, descRanges);
      btn.append(desc);
    }
    btn.addEventListener("click", () => openSettingsResult(overlay, entry));
    li.appendChild(btn);
    list.appendChild(li);
  }
}

function clearSettingsSearch(overlay, { restore = true } = {}) {
  const input = overlay.querySelector(".settings-search-input");
  if (input) input.value = "";
  const clearBtn = overlay.querySelector(".settings-search-clear");
  if (clearBtn) clearBtn.hidden = true;
  overlay.querySelectorAll(".settings-tab.no-match").forEach((t) => t.classList.remove("no-match"));
  if (!settingsSearching) return;
  settingsSearching = false;
  const results = overlay.querySelector(".settings-results");
  if (results) results.hidden = true;
  overlay.querySelector(".settings-results-list")?.replaceChildren();
  overlay.querySelector(".library-editor")?.classList.remove("is-searching");
  if (restore) selectSettingsTab(overlay, settingsActiveTab);
}

function openSettingsResult(overlay, entry) {
  clearSettingsSearch(overlay, { restore: false });
  selectSettingsTab(overlay, entry.pane);
  const row = entry.el;
  if (!row?.isConnected) {
    overlay.querySelector(".settings-tab.active")?.focus();
    return;
  }
  // A log row lives in one of the Logs sub-tabs.
  const sub = row.closest(".settings-subpane")?.dataset.subpane;
  if (sub) overlay.querySelector(`.settings-subtab[data-sub="${sub}"]`)?.click();
  row.scrollIntoView({ block: "center" });
  row.classList.remove("settings-row-flash");
  void row.offsetWidth; // restart the mark if the same row is picked twice
  row.classList.add("settings-row-flash");
  setTimeout(() => row.classList.remove("settings-row-flash"), 1800);
  const control = settingsFocusables(row).find((el) => !el.matches("a"));
  (control || overlay.querySelector(".settings-tab.active"))?.focus({ preventScroll: true });
}

/** The dot on Network while the app is open to other devices. */
function watchNetworkStatus(overlay) {
  const input = overlay.querySelector(".net-access-input");
  const net = overlay.querySelector(".settings-net");
  const dot = overlay.querySelector('.settings-tab[data-tab="network"] .settings-tab-dot');
  if (!input || !net || !dot) return;
  const show = () => {
    const on = input.checked;
    dot.hidden = !on;
    dot.title = on ? i18nT("settings.nav.networkOn") : "";
  };
  show();
  // The switch settles after its POST answers, which ends by showing or
  // hiding the addresses; follow that rather than the click.
  new MutationObserver(show).observe(net, { attributes: true, attributeFilter: ["class"] });
}

// Poll a job until it reaches a terminal state, so auto-restores run one at a
// time (applyState/connectEvents drive a single active studio job — overlapping
// restores would fight over the studio). Caps at 30 min as a safety net.
// Resolves the job's final state, or null when it is gone or never ended.
async function waitForJobTerminal(jobId) {
  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const r = await fetch(`/api/jobs/${jobId}`, { cache: "no-store" });
      if (r.status === 404) return null;
      const s = await r.json();
      if (["done", "error", "cancelled", "stopped"].includes(s.status)) return s;
    } catch { /* transient — keep waiting */ }
  }
  return null;
}

// What a Resync did, in one line (#175): it used to end with nothing said, so
// it looked as if nothing had happened. A count of zero is left out.
function resyncSummary(restored, failed, localOnly) {
  return [
    restored ? i18nPlural("settings.outOfSync.restored", restored) : "",
    failed ? i18nPlural("settings.outOfSync.failed", failed) : "",
    localOnly ? i18nPlural("settings.outOfSync.localOnly", localOnly) : "",
  ].filter(Boolean).join(" ");
}

// "Sync again": reconcile the library with the backend, then auto-restore the
// tracks that fell out of sync.
//   forward  — add server jobs missing locally (syncWithServer)
//   reverse  — flag local "done" tracks the server no longer has as
//              "unavailable"; restore ones that reappeared on the server.
//   restore  — re-import every currently-unavailable URL-sourced track
//              (re-download + re-separate). Local-file tracks can't be
//              auto-restored (the original file isn't kept) — they stay flagged.
// Only done↔unavailable are reconciled, so in-progress imports are never
// mis-flagged (they aren't on the server's done-list yet).
async function resyncLibrary() {
  const statusEl = libraryEditor?.querySelector(".library-editor-status");
  const syncBtn = libraryEditor?.querySelector(".library-editor-sync");
  if (statusEl) statusEl.textContent = i18nT("library.syncing");
  if (syncBtn) syncBtn.disabled = true;

  try {
    const res = await fetch("/api/jobs", { cache: "no-store" });
    if (!res.ok) throw new Error(`status ${res.status}`);

    await syncWithServer(); // pulls in new server jobs, reconciles done <-> unavailable
    if (libraryEditor) renderLibraryRows(libraryEditor.querySelector(".library-editor-body"));

    // Collect what's still unavailable; auto-restore the ones with a URL source.
    const trashIds = new Set(getTrashFolder()?.items || []);
    const unavailable = Object.entries(tracks)
      .filter(([id, t]) => !trashIds.has(id) && t.status === "unavailable")
      .map(([id, t]) => ({ ...t, id }));
    const restorable = unavailable.filter((t) => isReimportableSource(t.sourceUrl));
    const localOnly = unavailable.length - restorable.length;

    if (restorable.length) {
      // Re-import each from its source. Close the editor so the studio overlay
      // shows progress; restore sequentially (single active studio job).
      closeLibraryEditor();
      let restored = 0;
      const failed = [];
      for (const t of restorable) {
        let refused = "";
        const jobId = await importFromUrl(t.sourceUrl, {
          title: t.title,
          stems: songChoice(t),
          vocalSplit: hadVocalSplit(t),
          replaces: t.id,
          onRefused: (message) => { refused = message; },
        });
        const end = jobId ? await waitForJobTerminal(jobId) : null;
        if (end?.status === "done") {
          restored += 1;
          continue;
        }
        // A job that was cancelled, vanished or never ended has no reason to give.
        const reason = end?.status === "error" ? importFailure(end).message : refused;
        failed.push(reason ? i18nT("settings.outOfSync.failedTrack", { title: displayTitle(t.title), reason }) : displayTitle(t.title));
      }
      // The editor is closed, so the result goes where the restores ran: the
      // error box with each failure and its reason, or a note when all came back.
      const summary = resyncSummary(restored, failed.length, localOnly);
      if (failed.length) showError(summary, failed.join("\n"), { retry: false });
      else showTrackNote(summary);
      return;
    }

    // Nothing a link can bring back: the out-of-sync count, or why each of
    // those tracks stays as it is (a file has to be added again).
    refreshLibrarySyncSummary();
    if (localOnly && statusEl) statusEl.textContent = resyncSummary(0, 0, localOnly);
  } catch (e) {
    console.warn("[catalog] resync failed:", e);
    if (statusEl) statusEl.textContent = i18nT("library.syncFailed");
  } finally {
    if (syncBtn) syncBtn.disabled = false;
  }
}

function wireSettingsMenu() {
  const btn = document.getElementById("settingsBtn");
  if (!btn || btn.dataset.menuReady === "1") return;
  btn.dataset.menuReady = "1";
  // The only setting today is the library, so Settings opens the Edit Library
  // window directly (a centered modal, like the About dialog).
  // It counts and resyncs the library's out-of-sync songs, so a press before
  // the library has loaded opens it once it has. After that it opens at once,
  // not a promise later: artistInfo.js and recordingSettings.js press Settings
  // and reach into the dialog on the next line, which works only then.
  btn.addEventListener("click", () => {
    if (libraryLoaded) openLibraryEditor();
    else libraryReady.then(openLibraryEditor);
  });
}

/** The library's controls, wired by main.js with the rest of the page, before
 *  the start reads anything from the store (#1010). `languageReady` resolves
 *  once the language has been read. */
export function wireCatalogControls({ languageReady }) {
  wireCatalogToggle();
  wireCatalogRailViews();
  wireCatalogSearch();
  wireMainPanelDrop();
  wireRailTrashDrop();
  wireRailLibraryDrop();
  wireLostDragEndRecovery();
  wireLibraryDeleteKeys();
  wireAboutDialog();
  wireSupportersDialog(languageReady);
  wireReleaseDialog();
  wireSettingsMenu();
}

export async function initCatalog() {
  try {
    await loadState();
  } catch (e) {
    // Reached only by a stored library in a shape loadState does not expect:
    // it reads the store through storeGet, which never throws.
    console.warn("[catalog] failed to read the library:", e);
    showError(i18nT("library.loadFailed"), String(e?.message || e), { retry: false });
  }
  libraryLoaded = true;
  // What waits runs after the rest of this function, so on a drawn library.
  markLibraryLoaded();
  wireLoudnessNote(keepLoudnessNoteSeen);
  // Not with the other controls: its button stays hidden until this runs, and
  // its labels need the language, which has been read by now.
  wireDonateDialog();
  // A take was kept, nudged, renamed or deleted: the server re-rendered, so
  // the open job's lanes are rebuilt from fresh state, as after a vocal split.
  document.addEventListener("stemdeck:takes-changed", (e) => {
    const id = e.detail?.jobId;
    if (id && id === _currentTrackId) loadTrackIntoStudio(id);
  });
  // A version made, renamed, deleted or opened (versions.js, #804): the
  // song's rows follow.
  document.addEventListener("stemdeck:versions-changed", (e) => {
    const id = e.detail?.jobId;
    const track = id ? tracks[id] : null;
    if (!track) return;
    const versions = songVersions(id).filter((v) => v.stems);
    if (!versions.length) return;
    const active = activeVersionId(id);
    const sameList = JSON.stringify(track.versions) === JSON.stringify(versions);
    if (sameList && track.activeVersion === active) {
      paintActiveVersionRows();
      return;
    }
    track.versions = versions;
    track.activeVersion = active;
    saveState();
    // The same rows with another one open need no rebuilt sidebar.
    if (sameList) paintActiveVersionRows();
    else render();
  });
  setDisplayedVersion(currentVersion);
  render();

  // Patch rows in place on every queue frame. A full render() here would
  // rebuild the sidebar several times a second.
  onQueueChange(onQueueFrame);
  onJobSettled(completeSettledJob);
  startQueueStream();

  loadCurrentVersion().finally(checkForUpdate);
  syncWithServer();
  // A heart pressed on the phone (#734) shows here the next time this window
  // is looked at, rather than only after a reload. At most every 15 seconds,
  // since switching windows back and forth is not new information.
  let lastFocusSync = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || Date.now() - lastFocusSync < 15_000) return;
    lastFocusSync = Date.now();
    syncWithServer();
  });
}
