// DJ Mode: where the data comes from.
//
// The songs of the library (GET /api/jobs: title, artist, BPM, key, length,
// loudness, stems, cover) and their waveforms (GET /api/jobs/{id}/peaks, one
// [min, max] pair per point per stem). Nothing here is made up: a song DJ
// Mode cannot read is left out, and a waveform it cannot read is drawn flat.

import { fetchJobs } from "../shared/jobs.js";
import { fetchBeats } from "./djApi.js";

// How many points a waveform keeps: the library's peaks.json resolution, so
// the Decks view's zoomed waveforms keep every point it has.
export const PEAK_POINTS = 3000;

function songFromJob(job) {
  const names = (job.stems || []).map((s) => (typeof s === "string" ? s : s?.name)).filter(Boolean);
  return {
    id: job.job_id,
    // A name the user gave the song in the library always wins. Otherwise
    // the identified title first: the file's own tag often carries
    // "(Official Video)" and the like.
    title: (job.original_title && job.title) || job.identity?.title || job.audio_tags?.title || job.title || job.job_id,
    artist: job.artist?.name || job.audio_tags?.artist || job.identity?.artist || "",
    bpm: Number(job.bpm) || null,
    key: job.key || null,
    duration: Number(job.duration) || 0,
    lufs: Number.isFinite(job.lufs) ? job.lufs : null,
    stems: names.filter((n) => n !== "original"),
    // What a deck plays: the stems' files ({name, url}), and the song's
    // sections ({start, end, kind, name}) for its jump points.
    files: (job.stems || []).filter((s) => s && typeof s === "object" && s.name && s.url).map((s) => ({ name: s.name, url: s.url })),
    sections: Array.isArray(job.sections) ? job.sections.filter((s) => Number.isFinite(s?.start)) : [],
    thumb: job.thumbnail || null,
    favorite: Boolean(job.favorite),
    peaks: null,
  };
}

/** One finished song of the library by its job id, or null (not there, not done, or unreadable). */
export async function loadSong(id) {
  try {
    const job = (await fetchJobs()).find((j) => j.job_id === id);
    if (!job || job.status !== "done" || job.trashed_at) return null;
    const tr = songFromJob(job);
    return tr.duration > 0 ? tr : null;
  } catch (err) {
    console.warn("[dj] reading a song failed:", err);
    return null;
  }
}

/** The library's finished songs, or null when it could not be read. Never throws. */
export async function loadLibrary() {
  try {
    return (await fetchJobs()).filter((job) => job.status === "done" && !job.trashed_at).map(songFromJob).filter((tr) => tr.duration > 0);
  } catch (err) {
    console.warn("[dj] reading the library failed:", err);
    return null;
  }
}

// ── Waveforms ──

const cache = new Map();

/**
 * One song's waveform per stem lane (drums, bass, vocals, other) and the
 * whole song (all), each PEAK_POINTS values from 0 to 1, from its
 * peaks.json. One that cannot be read is flat (all zero), and not asked
 * for again.
 */
export async function loadPeaks(track) {
  if (cache.has(track.id)) return cache.get(track.id);
  let out = null;
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(track.id)}/peaks`);
    if (!res.ok) throw new Error(`GET peaks -> ${res.status}`);
    out = fromPeaks(await res.json());
  } catch (err) {
    console.warn(`[dj] reading the waveform of ${track.id} failed, drawing it flat:`, err);
    out = flatPeaks();
  }
  cache.set(track.id, out);
  return out;
}

/** A cached waveform, or null until loadPeaks has finished. */
export function peaksOf(track) {
  return cache.get(track.id) || null;
}

// Which stems of a separation feed each lane.
const FEEDS = {
  drums: ["drums"],
  bass: ["bass"],
  vocals: ["vocals", "lead_vocals", "backing_vocals"],
  other: ["other", "guitar", "piano"],
};

function downsample(pairs, n) {
  const out = new Float32Array(n);
  if (!Array.isArray(pairs) || !pairs.length) return out;
  const per = pairs.length / n;
  for (let i = 0; i < n; i++) {
    let m = 0;
    const a = Math.floor(i * per);
    const b = Math.max(a + 1, Math.floor((i + 1) * per));
    for (let j = a; j < b && j < pairs.length; j++) {
      const p = pairs[j];
      const v = Math.max(Math.abs(p?.[0] || 0), Math.abs(p?.[1] || 0));
      if (v > m) m = v;
    }
    out[i] = m;
  }
  return out;
}

function fromPeaks(data) {
  const out = {};
  for (const [lane, names] of Object.entries(FEEDS)) {
    const parts = names.filter((n) => Array.isArray(data?.[n])).map((n) => downsample(data[n], PEAK_POINTS));
    const sum = new Float32Array(PEAK_POINTS);
    for (const p of parts) for (let i = 0; i < PEAK_POINTS; i++) sum[i] = Math.max(sum[i], p[i]);
    out[lane] = sum;
  }
  out.all = Array.isArray(data?.original)
    ? downsample(data.original, PEAK_POINTS)
    : (() => {
      const a = new Float32Array(PEAK_POINTS);
      for (const lane of Object.keys(FEEDS)) for (let i = 0; i < PEAK_POINTS; i++) a[i] = Math.max(a[i], out[lane][i]);
      return a;
    })();
  normalise(out);
  return out;
}

function normalise(out) {
  let max = 0;
  for (const arr of Object.values(out)) for (const v of arr) if (v > max) max = v;
  if (max <= 0) return;
  for (const arr of Object.values(out)) for (let i = 0; i < arr.length; i++) arr[i] = Math.min(1, arr[i] / max);
}

function flatPeaks() {
  const out = {};
  for (const lane of [...Object.keys(FEEDS), "all"]) out[lane] = new Float32Array(PEAK_POINTS);
  return out;
}

// ── Beat grids ──

const grids = new Map();
const gridReads = new Map();

/**
 * A song's beat grid ({beats, bars, bpm}, GET /api/jobs/{id}/beats), read
 * once and kept: the set's plan (djPlan.js) and the decks read the same
 * one, so the Timeline lays out the beats Auto-mix plays on. Null when the
 * song has none.
 */
export function loadGrid(id) {
  if (grids.has(id)) return Promise.resolve(grids.get(id));
  if (!gridReads.has(id)) {
    gridReads.set(id, fetchBeats(id).then((g) => {
      gridReads.delete(id);
      const grid = g?.beats?.length >= 2 ? g : null;
      grids.set(id, grid);
      return grid;
    }));
  }
  return gridReads.get(id);
}

/** A grid read already: the grid, null when the song has none, undefined until read. */
export function gridOf(id) {
  return grids.get(id);
}
