// DJ Mode's calls to the server: a song's beat grid, its cue points, the
// lists made in DJ Mode and Recently played (shown in the side library),
// and the Queue. Every call resolves
// (never throws): a failure is logged and handed back as a value the view
// can show, so a server that is restarting never breaks a set.
//
//   GET    /api/jobs/{id}/beats                   the beat grid (app/api/jobs.py)
//   GET    /api/dj/cues/{id}, PUT                  a song's cue points (app/api/dj.py)
//   GET    /api/dj/crates                          the lists and Recently played
//   POST   /api/dj/crates/recent/songs             a song played on a deck
//   GET    /api/dj/queue, PUT                      the Queue

const JSON_HEADERS = { "Content-Type": "application/json" };
const enc = encodeURIComponent;

async function call(method, url, body) {
  try {
    const res = await fetch(url, {
      method,
      cache: "no-store",
      headers: body === undefined ? undefined : JSON_HEADERS,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      console.warn(`[dj] ${method} ${url} -> ${res.status}`, data?.detail || "");
      return { ok: false, status: res.status, data };
    }
    return { ok: true, status: res.status, data };
  } catch (err) {
    console.warn(`[dj] ${method} ${url} failed:`, err);
    return { ok: false, status: 0, data: null };
  }
}

/** The beat grid {beats, bars, bpm}, or null when the song has none. */
export async function fetchBeats(jobId) {
  const r = await call("GET", `/api/jobs/${enc(jobId)}/beats`);
  if (!r.ok || !Array.isArray(r.data?.beats)) return null;
  const beats = r.data.beats.filter((b) => Number.isFinite(b));
  return { beats, bars: Array.isArray(r.data.bars) ? r.data.bars : [], bpm: Number(r.data.bpm) || null };
}

/** A song's cue points, in song seconds; [] when it has none. */
export async function fetchCues(jobId) {
  const r = await call("GET", `/api/dj/cues/${enc(jobId)}`);
  return r.ok && Array.isArray(r.data?.cues) ? r.data.cues.filter((c) => Number.isFinite(c)) : [];
}

export async function saveCues(jobId, cues) {
  return (await call("PUT", `/api/dj/cues/${enc(jobId)}`, { cues })).ok;
}

/** The saved lists: [{id, name, kind: "list"|"recent", songs: [jobId]}]. */
export async function fetchCrates() {
  const r = await call("GET", "/api/dj/crates");
  return r.ok && Array.isArray(r.data?.crates) ? r.data.crates : null;
}

/** A song started on a deck: first in Recently played. */
export async function notePlayed(jobId) {
  return (await call("POST", "/api/dj/crates/recent/songs", { job_id: jobId })).ok;
}

// The Queue as the server answers it: {songs, rev}, or null when it is not one.
function queueOf(data) {
  if (!Array.isArray(data?.songs) || !Number.isInteger(data?.rev)) return null;
  return { songs: data.songs.filter((id) => typeof id === "string"), rev: data.rev };
}

/** The Queue: {songs (ids in order), rev (its revision)}, or null when it could not be read. */
export async function fetchQueue() {
  const r = await call("GET", "/api/dj/queue");
  return r.ok ? queueOf(r.data) : null;
}

/**
 * Keep the Queue: the whole list, in order, built on revision `rev` (null:
 * whatever is there). Resolves {ok: true, songs, rev} with the list the
 * server kept (it leaves out a song that cannot play any more: deleted, in
 * the Trash) and its new revision; {conflict: true, songs, rev} when
 * another tab saved since `rev`, with the Queue as it is now; or {} when it
 * could not be saved.
 */
export async function saveQueue(ids, rev = null) {
  const r = await call("PUT", "/api/dj/queue", rev === null ? { songs: ids } : { songs: ids, rev });
  const q = queueOf(r.data);
  if (r.ok && q) return { ok: true, ...q };
  if (r.status === 409 && r.data?.code === "queue_changed" && q) return { conflict: true, ...q };
  return {};
}
