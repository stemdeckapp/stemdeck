// ─── Persistent store (user-data.json, through the shell's store_* commands) ───
//
// Falls back to localStorage when running outside Tauri (browser dev mode).
// The store is backed by ~/Library/Application Support/app.stemdeck.desktop/user-data.json
// on macOS — outside WebKit's reach, so WebView resets can never destroy user data.

// The desktop store is opened once, before the first read or write (#1023):
// store_ready waits up to ten seconds for a user-data.json that a virus
// scanner or a sync client is holding. When it cannot be opened, or a later
// command finds it out of reach, every store command fails with this prefix,
// and the page stops instead of going on with stand-ins for what it could not
// read: onStoreUnavailable reports it once, and the read or write never
// settles. The shell refuses every write until the page loads again, so a
// stand-in is never saved over the real record.
const STORE_UNAVAILABLE = "user-data-unavailable";
const NEVER = new Promise(() => {});
let storeReadyPromise = null;
let unavailableError = null;
let unavailableHandler = null;

/** Whether the store is the desktop shell's user-data.json, not this
 * browser's localStorage. */
export function usesDesktopStore() {
  return Boolean(window.__TAURI__?.core?.invoke);
}

export function isStoreUnavailable(err) {
  return String(err?.message ?? err).startsWith(STORE_UNAVAILABLE);
}

/** Whether the store has been found out of reach since the page loaded. */
export function storeIsUnavailable() {
  return unavailableError !== null;
}

/** Which sentence the stop shows (main.js, storeStop.js). An error with the
 * unavailable prefix is the shell saying user-data.json is there but cannot be
 * read now, the case a virus scanner or a sync app causes. Anything else from
 * store_ready (a shell that does not know the command, a failed thread) must
 * not blame them, so it gets the plain sentence. */
export function storeStopMessageKey(err) {
  return isStoreUnavailable(err) ? "store.unavailable" : "store.failed";
}

/** What the page does when the store cannot be reached (main.js shows the
 * stop overlay with Try again). One reported before this is registered is
 * handed over on registration. */
export function onStoreUnavailable(handler) {
  unavailableHandler = handler;
  if (unavailableError !== null) handler(unavailableError);
}

/** For a shell command that saves to the store itself (the exports and
 * REAPER pickers, crash report consent, reset): when its error says the store
 * cannot be reached, report it as storeGet and storeSet do and return true, so
 * the caller does not show the shell's own words for it. */
export function noteStoreUnavailable(err) {
  if (!isStoreUnavailable(err)) return false;
  reportUnavailable(err);
  return true;
}

function reportUnavailable(err) {
  if (unavailableError !== null) return;
  unavailableError = err;
  console.warn("[store] the library list cannot be reached:", err);
  if (unavailableHandler) unavailableHandler(err);
}

// What store_ready said about the open (#1169): { kind: "restored" | "empty",
// kept: [full paths] } when the library list came back from its backup or
// started empty, null otherwise. main.js shows it (storeNotice.js).
let openNotice = null;

/** The notice store_ready handed over, or null. Read once the store is ready. */
export function storeOpenNotice() {
  return openNotice;
}

/** The person closed the notice: the shell forgets it, so a page that loads
 * again does not show it again. */
export function dismissStoreNotice() {
  openNotice = null;
  if (!window.__TAURI__?.core?.invoke) return Promise.resolve();
  return Promise.resolve(window.__TAURI__.core.invoke("store_notice_seen")).catch((e) =>
    console.warn("[store] store_notice_seen failed:", e),
  );
}

/** Resolves once the desktop store is open; never, when it cannot be. */
export function storeReady() {
  if (!window.__TAURI__?.core?.invoke) return Promise.resolve();
  if (!storeReadyPromise) {
    storeReadyPromise = window.__TAURI__.core.invoke("store_ready").then(
      (notice) => {
        openNotice = notice && typeof notice === "object" ? notice : null;
      },
      (err) => {
        reportUnavailable(err);
        return NEVER;
      },
    );
  }
  return storeReadyPromise;
}

export async function storeGet(key, fallback = null) {
  if (window.__TAURI__?.core?.invoke) {
    await storeReady();
    try {
      const val = await window.__TAURI__.core.invoke("store_get", { key });
      return val ?? fallback;
    } catch (e) {
      if (isStoreUnavailable(e)) {
        reportUnavailable(e);
        return NEVER;
      }
      console.warn("[store] get failed for", key, e);
      return fallback;
    }
  }
  try {
    const raw = localStorage.getItem(key);
    return raw !== null ? JSON.parse(raw) : fallback;
  } catch (e) { console.warn("[store] localStorage get failed for", key, e); return fallback; }
}

/** Resolves true once written, false when the write failed (logged, or
 * reported through onStoreUnavailable). Never throws. */
export async function storeSet(key, value) {
  if (window.__TAURI__?.core?.invoke) {
    await storeReady();
    try {
      await window.__TAURI__.core.invoke("store_set", { key, value });
      return true;
    } catch (e) {
      if (isStoreUnavailable(e)) reportUnavailable(e);
      else console.warn("[store] set failed for", key, e);
      return false;
    }
  }
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    console.warn("[store] localStorage set failed", e);
    return false;
  }
}

/** Write several keys at once: `entries` is { key: value }, null clearing a
 * record as storeSet does. On the desktop it is one store_set_many, which
 * saves the store file once (#996): every store_set saves the whole file,
 * which holds every song's mixes, and all of the keys are saved or none is.
 * In a browser each key is written, and one that cannot be does not stop the
 * others. Resolves true when every key was written. Never throws; failures
 * are logged. */
export async function storeSetMany(entries) {
  const keys = Object.keys(entries || {});
  if (!keys.length) return true;
  if (window.__TAURI__?.core?.invoke) {
    await storeReady();
    try {
      await window.__TAURI__.core.invoke("store_set_many", { entries });
      return true;
    } catch (e) {
      if (isStoreUnavailable(e)) reportUnavailable(e);
      else console.warn("[store] set failed for", keys.join(", "), e);
      return false;
    }
  }
  let all = true;
  for (const key of keys) {
    try { localStorage.setItem(key, JSON.stringify(entries[key])); } catch (e) {
      console.warn("[store] localStorage set failed for", key, e);
      all = false;
    }
  }
  return all;
}

// Debounced variant — coalesces rapid writes (e.g. mixer slider moves) into
// a single store write ~300ms after the last call. Each call snapshots the
// value so no mutation races occur.
const _storePending = new Map();
export function storeSetDebounced(key, value, delayMs = 300) {
  const prev = _storePending.get(key);
  if (prev) clearTimeout(prev.timer);
  const snapshot = structuredClone(value);
  const timer = setTimeout(() => {
    _storePending.delete(key);
    storeSet(key, snapshot);
  }, delayMs);
  _storePending.set(key, { timer, snapshot });
}

/** Write a debounced value now, if one is waiting for `key`: before something
 * that reads or replaces that record (a mode switch), so a late write cannot
 * land after it. Resolves when it is written (at once when nothing waits). */
export function storeFlushPending(key) {
  const pending = _storePending.get(key);
  if (!pending) return Promise.resolve();
  clearTimeout(pending.timer);
  _storePending.delete(key);
  return storeSet(key, pending.snapshot);
}

// Keys that hold critical user data and must be migrated from localStorage
// to the store on first launch after this feature ships.
const _MIGRATE_KEYS = [
  "stemdeck.folders",
  "stemdeck.deleted_jobs",
  "stemdeck:selected-stems",
];

// One-time bootstrap: copy localStorage → store for existing users.
// On fresh installs (no localStorage data) this is a no-op that just writes
// the migration flag so future upgrades can safely clear WebKit.
export async function runStoreMigrationIfNeeded() {
  if (!window.__TAURI__?.core?.invoke) return;
  await storeReady();
  try {
    // Every key it copies: the fixed ones and each song's mix
    // (stemdeck:mix:<jobId>). Each is decided on its own, so a run stopped
    // partway (the store out of reach, a failed save) copies what is still
    // missing on the next start, rather than judging by the fixed keys alone
    // and leaving mixes behind (#1023 review).
    const keys = [..._MIGRATE_KEYS];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith("stemdeck:mix:") && !keys.includes(k)) keys.push(k);
    }

    // Whether every key that needed copying is in the store. The flag below
    // lets the next upgrade clear WebKit's data, localStorage included, so it
    // is written only then: a key that failed to copy is tried again on the
    // next start instead of being cleared away (#1023).
    let copied = true;
    for (const k of keys) {
      const raw = localStorage.getItem(k);
      if (raw === null) continue;
      // A key the store already holds is newer than this copy: never
      // replaced by it. A failed read throws, and nothing is marked done.
      const inStore = await window.__TAURI__.core.invoke("store_get", { key: k });
      if (inStore !== null && inStore !== undefined) continue;
      let value;
      try {
        value = JSON.parse(raw);
      } catch (e) {
        // Not readable as it is, so there is nothing to keep.
        console.warn("[store] migration skipped an unreadable key", k, e);
        continue;
      }
      try {
        await window.__TAURI__.core.invoke("store_set", { key: k, value });
      } catch (e) {
        copied = false;
        if (!noteStoreUnavailable(e)) console.warn("[store] migration failed for key", k, e);
      }
    }
    if (!copied) {
      console.warn("[store] migration incomplete; it runs again on the next start");
      return;
    }

    // Written whether or not migration was needed. This covers fresh installs
    // (no localStorage data) so future upgrades clear WebKit.
    await window.__TAURI__.core.invoke("mark_store_migration_done").catch((e) =>
      console.warn("[store] mark_store_migration_done failed:", e)
    );
  } catch (e) {
    if (!noteStoreUnavailable(e)) console.warn("[store] migration error:", e);
  }
}

export function fmtTime(s) {
  if (!isFinite(s) || s < 0) return "00:00";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, "0");
  return `${m.toString().padStart(2, "0")}:${sec}`;
}

// Ruler tick: M:SS with no leading zero on the minutes digit ("0:30", "1:00", "12:30").
export function fmtTickLabel(s) {
  if (!isFinite(s) || s < 0) return "0:00";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60).toString().padStart(2, "0");
  return `${m}:${sec}`;
}

// Millisecond-precise timecode "ss.mmm" for the exact-loop inputs: total
// seconds, no minutes field. The minutes were two dead characters in a footer
// that runs out of width first, and a loop bound is read as an offset anyway.
// Integer-ms math avoids a rounding carry bug (e.g. 0.9999s -> "01.000", not
// "00.1000"). parseTimecode still accepts mm:ss.mmm on the way in.
export function fmtTimeMs(s) {
  if (!isFinite(s) || s < 0) return "00.000";
  const totalMs = Math.round(s * 1000);
  const sec = Math.floor(totalMs / 1000);
  const ms = totalMs % 1000;
  return `${sec.toString().padStart(2, "0")}.${ms.toString().padStart(3, "0")}`;
}

// Parse a user-typed loop time. Accepts "mm:ss(.mmm)" (seconds field 0-59) or a
// plain decimal-seconds value ("12.48"). Returns seconds, or null if unparseable.
export function parseTimecode(str) {
  const t = String(str ?? "").trim();
  const colon = /^(\d+):([0-5]?\d(?:\.\d{1,3})?)$/.exec(t);
  if (colon) return parseInt(colon[1], 10) * 60 + parseFloat(colon[2]);
  if (/^\d+(?:\.\d+)?$/.test(t)) return parseFloat(t);
  return null;
}

// Can this track be fetched again from where it came from?
//
// "local:" is the scheme the importer gives an uploaded file: a name for
// something that was handed over once and is not reachable a second time.
// Everything else is a link the importer can act on.
//
// One predicate rather than three spellings of it. The composer arming the
// Extract stems button and the re-import of an unavailable track are asking the
// same question, and the answer stopped agreeing between them: the composer
// showed an uploaded file's bare filename as though it were a link, and the
// button then submitted it (#635).
export function isReimportableSource(sourceUrl) {
  return !!sourceUrl && !sourceUrl.startsWith("local:");
}

export const $ = (id) => document.getElementById(id);