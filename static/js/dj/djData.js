// DJ Mode (preview mockup): where the data comes from.
//
// REAL: the songs of the library (GET /api/jobs: title, artist, BPM, key,
// length, loudness, stems, cover) and their waveforms (GET
// /api/jobs/{id}/peaks, one [min, max] pair per point per stem).
//
// FAKE: everything else, marked FAKE where it is made up. A library this
// small cannot make a set, so invented songs pad it, with waveforms drawn
// from a seeded random shape. The set's order, transitions, tempo curve and
// envelopes are a made-up starting point; nothing is saved anywhere.

import { fetchJobs } from "../shared/jobs.js";
import { TRANSITION_STEMS } from "./djModel.js";

// How many points a waveform keeps: the library's peaks.json resolution, so
// the Decks view's zoomed waveforms keep every point it has.
export const PEAK_POINTS = 3000;

// FAKE: invented songs (no such artists or titles), to pad the library.
const FAKE_SONGS = [
  { title: "Harbour Lights", artist: "Low Tide", bpm: 118, key: "F# min", duration: 312, lufs: -9.6 },
  { title: "Second Wind", artist: "Copperline", bpm: 124, key: "B min", duration: 288, lufs: -8.9 },
  { title: "Glass Rooms", artist: "Mira Vale", bpm: 128, key: "D maj", duration: 301, lufs: -8.4 },
  { title: "Paper Satellites", artist: "Kite Season", bpm: 126, key: "A min", duration: 238, lufs: -9.1 },
  { title: "Slow Burn Avenue", artist: "The Night Shift", bpm: 100, key: "C maj", duration: 245, lufs: -10.2 },
  { title: "Undertow", artist: "Kessa", bpm: 140, key: "G min", duration: 330, lufs: -7.8 },
  { title: "Saltwater Static", artist: "Low Tide", bpm: 122, key: "E maj", duration: 297, lufs: -9.0 },
  { title: "Lantern Field", artist: "Aurel & Fenn", bpm: 130, key: "D min", duration: 318, lufs: -8.2 },
];

function realTrack(job) {
  const names = (job.stems || []).map((s) => (typeof s === "string" ? s : s?.name)).filter(Boolean);
  return {
    id: job.job_id,
    real: true,
    // The identified title first: the file's own tag often carries
    // "(Official Video)" and the like.
    title: job.identity?.title || job.audio_tags?.title || job.title || job.job_id,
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
    // The link it was imported from, so an online search result the library
    // already has is not offered again (djModel.songSearchGroups).
    source: job.source_url || "",
    favorite: Boolean(job.favorite),
    peaks: null,
  };
}

function fakeTrack(song, i) {
  return {
    id: `fake-${i + 1}`,
    real: false,
    ...song,
    stems: ["vocals", "drums", "bass", "other"],
    thumb: null,
    favorite: false,
    peaks: null,
  };
}

/** One finished song of the library by its job id, or null (not there, not done, or unreadable). */
export async function loadSong(id) {
  try {
    const job = (await fetchJobs()).find((j) => j.job_id === id);
    if (!job || job.status !== "done" || job.trashed_at) return null;
    const tr = realTrack(job);
    return tr.duration > 0 ? tr : null;
  } catch (err) {
    console.warn("[dj] reading a song failed:", err);
    return null;
  }
}

/** The library: real songs first, then the invented ones. Never throws. */
export async function loadLibrary() {
  let real = [];
  try {
    real = (await fetchJobs()).filter((job) => job.status === "done" && !job.trashed_at).map(realTrack).filter((tr) => tr.duration > 0);
  } catch (err) {
    console.warn("[dj] reading the library failed, showing invented songs only:", err);
  }
  return [...real, ...FAKE_SONGS.map(fakeTrack)];
}

/**
 * FAKE: the opening set. Real songs, slowest first, interleaved with
 * invented ones so the hints show every case: fits, a tempo stretch, a key
 * clash. The rest stays in the library column to add.
 */
export function defaultSet(library) {
  const real = library.filter((tr) => tr.real).sort((a, b) => (a.bpm || 0) - (b.bpm || 0)).slice(0, 3);
  const fake = library.filter((tr) => !tr.real);
  const order = [fake[0], real[0], fake[1], fake[2], real[1], real[2]].filter(Boolean);
  for (const tr of fake.slice(3)) if (order.length < 6) order.push(tr);
  return order;
}

// FAKE: the transition each join starts with.
const OPENING = [
  { bars: 16, preset: "blend" },
  { bars: 32, preset: "bassSwap" },
  { bars: 16, preset: "vocalDrop" },
  { bars: 8, preset: "echoOut" },
  { bars: 16, preset: "bassSwap" },
];

/** A transition for each join: its length in bars and its preset. */
export function defaultTransition(i) {
  const o = OPENING[i % OPENING.length];
  return { bars: o.bars, preset: o.preset };
}

/** FAKE: a volume envelope per track: full, with a small lift into the drop. */
export function defaultVolume() {
  return [{ x: 0, v: 0.85 }, { x: 0.18, v: 0.85 }, { x: 0.22, v: 1 }, { x: 0.9, v: 1 }, { x: 1, v: 0.9 }];
}

/** FAKE: per-stem envelopes per track, flat except a vocal dip in the middle. */
export function defaultStemEnvelopes() {
  const out = {};
  for (const s of TRANSITION_STEMS) out[s] = [{ x: 0, v: 1 }, { x: 1, v: 1 }];
  out.vocals = [{ x: 0, v: 1 }, { x: 0.45, v: 1 }, { x: 0.5, v: 0.35 }, { x: 0.62, v: 0.35 }, { x: 0.67, v: 1 }, { x: 1, v: 1 }];
  return out;
}

/** FAKE: a tempo curve that climbs through the set, from its first tracks' tempos. */
export function defaultTempo(set) {
  const bpms = set.map((tr) => tr.bpm || 120);
  const first = bpms[0] || 120;
  const peak = Math.max(...bpms.slice(0, 4), first + 6);
  return [
    { x: 0, v: first },
    { x: 0.3, v: Math.round((first + peak) / 2) },
    { x: 0.62, v: peak },
    { x: 0.8, v: peak + 4 },
    { x: 1, v: peak + 2 },
  ];
}

// ── Waveforms ──

const cache = new Map();

/**
 * One track's waveform per transition stem (drums, bass, vocals, other) and
 * the whole song (all), each PEAK_POINTS values from 0 to 1.
 * REAL for library songs: their peaks.json. FAKE for invented songs.
 */
export async function loadPeaks(track) {
  if (cache.has(track.id)) return cache.get(track.id);
  let out = null;
  if (track.real) {
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(track.id)}/peaks`);
      if (!res.ok) throw new Error(`GET peaks -> ${res.status}`);
      out = fromPeaks(await res.json());
    } catch (err) {
      console.warn(`[dj] reading the waveform of ${track.id} failed, drawing a stand-in:`, err);
    }
  }
  if (!out) out = synthPeaks(track);
  cache.set(track.id, out);
  return out;
}

/** A cached waveform, or null until loadPeaks has finished. */
export function peaksOf(track) {
  return cache.get(track.id) || null;
}

// Which stems of a separation feed each transition lane.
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

// A small seeded random generator, so an invented song draws the same
// waveform every time.
function rng(seedText) {
  let h = 2166136261;
  for (const c of String(seedText)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// FAKE: the level of each stem through an invented dance track's sections
// (intro, build, drop, break, drop, outro), as fractions of its length.
const SECTIONS = [
  { to: 0.12, drums: 0.55, bass: 0.1, vocals: 0, other: 0.3 },
  { to: 0.25, drums: 0.7, bass: 0.6, vocals: 0.4, other: 0.5 },
  { to: 0.48, drums: 1, bass: 0.95, vocals: 0.8, other: 0.75 },
  { to: 0.58, drums: 0.15, bass: 0.2, vocals: 0.6, other: 0.85 },
  { to: 0.86, drums: 1, bass: 1, vocals: 0.85, other: 0.8 },
  { to: 1, drums: 0.6, bass: 0.3, vocals: 0, other: 0.35 },
];

function synthPeaks(track) {
  const rand = rng(track.id);
  const out = {};
  for (const lane of Object.keys(FEEDS)) out[lane] = new Float32Array(PEAK_POINTS);
  // Points per beat at the song's tempo, so a zoomed waveform shows beats.
  const perBeat = track.duration > 0 && track.bpm > 0 ? (PEAK_POINTS * 60) / (track.duration * track.bpm) : 2;
  for (let i = 0; i < PEAK_POINTS; i++) {
    const f = i / PEAK_POINTS;
    const sec = SECTIONS.find((s) => f <= s.to) || SECTIONS[SECTIONS.length - 1];
    const phase = (i / perBeat) % 1;
    const pulse = phase < 0.3 ? 1 : 0.55;
    out.drums[i] = sec.drums * (0.6 + 0.4 * rand()) * pulse;
    out.bass[i] = sec.bass * (0.7 + 0.3 * rand()) * (phase < 0.5 ? 1 : 0.8);
    out.vocals[i] = sec.vocals * (0.4 + 0.6 * rand()) * (rand() > 0.15 ? 1 : 0.2);
    out.other[i] = sec.other * (0.6 + 0.4 * rand());
  }
  out.all = new Float32Array(PEAK_POINTS);
  for (let i = 0; i < PEAK_POINTS; i++) {
    out.all[i] = Math.min(1, Math.max(out.drums[i], out.bass[i], out.vocals[i], out.other[i]) * 0.9 + 0.1 * (out.drums[i] + out.bass[i]) / 2);
  }
  return out;
}
