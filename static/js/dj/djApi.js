// DJ Mode's calls to the server: a song's beat grid, its cue points, the
// saved lists in the library sidebar, and favourites. Every call resolves
// (never throws): a failure is logged and handed back as a value the view
// can show, so a server that is restarting never breaks a set.
//
//   GET    /api/jobs/{id}/beats                   the beat grid (app/api/jobs.py)
//   PUT    /api/jobs/{id}/favorite                a favourite (app/api/jobs.py)
//   GET    /api/dj/cues/{id}, PUT                  a song's cue points (app/api/dj.py)
//   GET    /api/dj/crates, POST                    the lists, a new list
//   PATCH  /api/dj/crates/{crate}, DELETE          rename, delete a list
//   POST   /api/dj/crates/{crate}/songs            add a song
//   DELETE /api/dj/crates/{crate}/songs/{id}       take a song out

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

/** A new list; resolves the list, or {error} with the server's code. */
export async function createCrate(name) {
  const r = await call("POST", "/api/dj/crates", { name });
  return r.ok ? r.data : { error: r.data?.detail?.code || "failed" };
}

export async function renameCrate(id, name) {
  const r = await call("PATCH", `/api/dj/crates/${enc(id)}`, { name });
  return r.ok ? r.data : { error: r.data?.detail?.code || "failed" };
}

export async function deleteCrate(id) {
  return (await call("DELETE", `/api/dj/crates/${enc(id)}`)).ok;
}

export async function addToCrate(id, jobId) {
  return (await call("POST", `/api/dj/crates/${enc(id)}/songs`, { job_id: jobId })).ok;
}

export async function removeFromCrate(id, jobId) {
  return (await call("DELETE", `/api/dj/crates/${enc(id)}/songs/${enc(jobId)}`)).ok;
}

/** A song started on a deck: first in Recently played. */
export async function notePlayed(jobId) {
  return addToCrate("recent", jobId);
}

export async function setFavorite(jobId, favorite) {
  return (await call("PUT", `/api/jobs/${enc(jobId)}/favorite`, { favorite: !!favorite })).ok;
}
