// DJ Mode: one deck's audio. Two of these share one AudioContext (djMixer.js).
//
// Built from the Studio engines' parts, not on their scheduling. The Studio
// engines restart their sources and reset the stretch worklet on every speed
// change, seek and loop pass, and with the worklet loaded they read their
// sources at 1x: above 1x the worklet runs dry (measured at 1.08x: 7.4% of
// the output was zeros), and every restart with the stretch running is a
// gap of the worklet's latency (about 190 ms). A deck changes speed while it
// plays, loops a few beats for minutes and jumps on the beat, so it keeps:
//
//   - the same files, read the same way: a WAV in five second chunks by
//     Range request (chunkedAudioEngine.js fetchWavHeader, pcmToAudioBuffer),
//     a song stored as MP3 decoded whole, as player.js decides (#783)
//   - the same worklet, held in the path and fed at the deck's rate
//     (soundtouch-processor.js `feed`, FeedResampler), so the key is kept
//     at every speed and a speed change is a glide
//   - the tick loop that keeps scheduling in a hidden tab (tickLoop.js)
//
// and schedules with an anchored clock (djDeckClock.js): each change starts a
// new anchor at a known context time, and every piece of audio is started at
// the exact time its anchor gives it, so a loop pass is as long as its beats
// on the grid and two decks at matched rates stay in phase.
//
// Graph: per stem, buffer sources -> its part's gain (vocals, drums, bass,
// other) -> the deck's input -> worklet -> `output`.

import { fetchWavHeader, pcmToAudioBuffer, CHUNK_SEC } from "../chunkedAudioEngine.js";
import { loadStretchWorklet, deckLatencySeconds, disposeStretchNode } from "../tempoStage.js";
import { INPUT_COUNT, ZERO_INPUT } from "../pitchBus.js";
import { createTickLoop } from "../tickLoop.js";
import { hasCompressedStems } from "../playbackStems.js";
import { sourceAt, anchorAt, planPieces } from "./djDeckClock.js";
import { createOutputClock } from "./djWave.js";
import { deckAudio, buffersBytes } from "./djAudioShare.js";

export const PARTS = Object.freeze(["vocals", "drums", "bass", "other"]);

// Audio is scheduled this far ahead of the context clock. A hidden tab ticks
// about once a second (tickLoop.js), so this has to outlast that; a speed
// change or a jump stops what is queued past it and plans again.
const SCHEDULE_AHEAD = 3;
// Chunks are fetched this far ahead of what is scheduled.
const FETCH_AHEAD = 12;
// A change takes effect this far ahead of now, so the worklet's parameters
// and the sources move in the same render quantum: the next render the
// main thread can still reach. The context renders a callback of
// baseLatency at a time (10 ms on Windows here), and two quanta past that
// leave room for the message to cross to the audio thread. It was a flat
// 30 ms, which every Play, Cue and jump waited out on top of the audio's
// own way to the speakers.
const leadOf = (ctx) => Math.max(2 * 128 / ctx.sampleRate, ctx.baseLatency || 0) + 2 * 128 / ctx.sampleRate;
// A part switched on or off fades over this time constant, so it does not click.
const PART_FADE = 0.008;

/**
 * Which stems feed each part. "other" is everything the separation made
 * besides vocals, drums and bass (guitar and piano on a six stem model), and
 * the lead and backing split replaces the vocals only when the vocals stem is
 * missing, so nothing is played twice.
 * @param {{name:string,url:string}[]} stems the job's stems
 * @returns {{name:string,url:string,part:string}[]}
 */
export function deckStems(stems) {
  const list = (stems || []).filter((s) => s?.name && s?.url);
  const has = new Set(list.map((s) => s.name));
  const out = [];
  for (const s of list) {
    if (s.name === "original") continue;
    if (s.name === "vocals" || s.name === "drums" || s.name === "bass") out.push({ ...s, part: s.name });
    else if (s.name === "lead_vocals" || s.name === "backing_vocals") {
      if (!has.has("vocals")) out.push({ ...s, part: "vocals" });
    } else out.push({ ...s, part: "other" });
  }
  // A song that was never split plays whole, as its "other" part.
  if (!out.length) {
    const original = list.find((s) => s.name === "original");
    if (original) out.push({ ...original, part: "other" });
  }
  return out;
}

/** Bytes a decoded song takes: stems x seconds x channels x 4 bytes. */
export function decodedBytes(seconds, stemCount, sampleRate, channels = 2) {
  return Math.round(seconds * sampleRate) * channels * 4 * stemCount;
}

/**
 * @param {AudioContext} ctx  shared by both decks
 * @param {{output: AudioNode, onEnded?: () => void}} opts
 */
export function createDeckEngine(ctx, { output, onEnded } = {}) {
  const LEAD = leadOf(ctx);
  const input = ctx.createGain();
  const parts = Object.fromEntries(PARTS.map((p) => {
    const g = ctx.createGain();
    g.connect(input);
    return [p, g];
  }));
  const partOn = Object.fromEntries(PARTS.map((p) => [p, true]));

  let stNode = null;
  let latencyFrames = 0;
  let stage = null;
  let destroyed = false;
  const worklet = (ctx.audioWorklet
    ? loadStretchWorklet(ctx.audioWorklet).then(() => {
        if (destroyed) return;
        stNode = new AudioWorkletNode(ctx, "soundtouch-processor", {
          numberOfInputs: INPUT_COUNT,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        stNode.port.onmessage = (event) => {
          const d = event?.data;
          if (d?.type === "latency") latencyFrames = d.frames || 0;
          else if (d?.type === "tempoStage") stage = d;
        };
        stNode.port.postMessage({ type: "hold", on: true });
        setRateParams(rate, ctx.currentTime);
        input.connect(stNode, 0, ZERO_INPUT);
        stNode.connect(output);
      }).catch((err) => {
        console.warn("[dj] the stretch worklet did not load; the deck's key follows its speed:", err);
        input.connect(output);
      })
    : Promise.resolve().then(() => { input.connect(output); }));

  // ── The song ──
  let stems = [];
  let duration = 0;
  let chunkSec = CHUNK_SEC;
  let whole = false; // decoded whole (MP3): one chunk, never evicted
  // The decoded audio is kept in deckAudio (djAudioShare.js), shared with
  // the other deck when it plays the same song: `mine` are the chunks this
  // deck holds there, under keys made from the song's stems.
  const me = {};
  const mine = new Set();
  let songKey = "";
  const keyOf = (k) => `${songKey}#${k}`;
  const chunkAt = (k) => (mine.has(k) ? deckAudio.peek(keyOf(k)) : null);
  function releaseAll() {
    for (const k of mine) deckAudio.release(keyOf(k), me);
    mine.clear();
  }
  let loadError = null;
  let downloads = new AbortController();
  let decodedSize = 0;
  // Song seconds a jump may land on (the cue point, sections, cue points):
  // their chunks are fetched once and kept, so a jump there starts at once.
  let pinned = [];

  // ── The clock ──
  let rate = 1;
  let playing = false;
  let paused = 0; // song second while stopped
  // The song second a hand holds the disc at while the deck plays (null: not
  // held). Held, nothing sounds and the song stays where the hand puts it;
  // let go, it plays on from there. The deck stays playing throughout.
  let held = null;
  let loop = null;
  let anchors = [];
  let sched = null; // {c, p}: planned up to context time c, song second p
  let endsAt = Infinity; // context time the last piece ends (heard later by the latency)
  const nodes = new Set(); // {node, when}
  let waiting = null; // a chunk the plan is waiting for

  const latency = () => (stNode ? deckLatencySeconds({ workletFrames: latencyFrames, stage, rate, sampleRate: ctx.sampleRate }) : 0);
  const srcRate = () => rate; // sources are read at the deck's rate, worklet or not

  function setRateParams(r, at) {
    if (!stNode) return;
    stNode.parameters.get("tempo").setValueAtTime(r, at);
    stNode.parameters.get("feed").setValueAtTime(r, at);
  }

  // ── Loading ──

  /**
   * Load a song: `jobStems` are the job's stems ({name, url}). Resolves true
   * once the first chunk can play, false with getLoadError() set otherwise.
   */
  async function load(jobStems) {
    stopNodes(0);
    downloads.abort();
    downloads = new AbortController();
    const signal = downloads.signal;
    // The song this deck had: let go of its audio. The other deck keeps
    // what it holds of it, so a song on both decks plays on there.
    releaseAll();
    playing = false;
    paused = 0;
    held = null;
    loop = null;
    anchors = [];
    sched = null;
    pinned = [];
    loadError = null;
    duration = 0;
    decodedSize = 0;
    stems = deckStems(jobStems).map((s) => ({ ...s, header: null }));
    if (!stems.length) { loadError = "dj.err.noStems"; return false; }
    await worklet;
    if (signal.aborted || destroyed) return false;
    whole = hasCompressedStems(stems);
    // The song's audio is shared by its stems' files: the same song on the
    // other deck reads the same entries.
    songKey = `${stems.map((s) => s.url).join("|")}|${whole ? "whole" : CHUNK_SEC}`;
    if (whole) {
      const list = stems;
      mine.add(0);
      const buffers = await deckAudio.acquire(keyOf(0), me, async (shared) => {
        const out = new Map();
        await Promise.all(list.map(async (s) => {
          try {
            const res = await fetch(s.url, { signal: shared });
            if (!res.ok) throw new Error(`fetch ${res.status}`);
            out.set(s.name, await ctx.decodeAudioData(await res.arrayBuffer()));
          } catch (err) {
            if (!shared.aborted) console.warn(`[dj] ${s.name} could not be read:`, err);
          }
        }));
        return out;
      });
      if (signal.aborted || destroyed) return false;
      if (!buffers?.size) { mine.delete(0); loadError = "dj.err.unreadable"; return false; }
      for (const buf of buffers.values()) duration = Math.max(duration, buf.duration);
      decodedSize = buffersBytes(buffers);
      chunkSec = duration + 1;
      return true;
    }
    chunkSec = CHUNK_SEC;
    await Promise.all(stems.map(async (s) => {
      try {
        s.header = await fetchWavHeader(s.url);
        if (s.header) duration = Math.max(duration, s.header.duration);
      } catch (err) {
        console.warn(`[dj] ${s.name} header could not be read:`, err);
      }
    }));
    if (signal.aborted || destroyed) return false;
    if (!duration) { loadError = "dj.err.unreadable"; return false; }
    await fetchChunk(0);
    fetchChunk(1);
    return !destroyed && !signal.aborted;
  }

  // Chunk k of every stem, held for this deck in deckAudio: read once by
  // Range request when no deck has it, else the copy the other deck holds.
  function fetchChunk(k) {
    if (k < 0 || k * chunkSec >= duration) return Promise.resolve(null);
    mine.add(k);
    const list = stems;
    return deckAudio.acquire(keyOf(k), me, async (signal) => {
      const pairs = await Promise.all(list.filter((s) => s.header).map(async (s) => {
        const { dataOffset, dataSize, bytesPerFrame, sampleRate } = s.header;
        const bytes = Math.floor(chunkSec * sampleRate) * bytesPerFrame;
        const from = dataOffset + k * bytes;
        if (from >= dataOffset + dataSize) return [s.name, null];
        const to = Math.min(from + bytes, dataOffset + dataSize) - 1;
        try {
          const res = await fetch(s.url, { headers: { Range: `bytes=${from}-${to}` }, signal });
          if (!res.ok && res.status !== 206) throw new Error(`range ${res.status}`);
          return [s.name, pcmToAudioBuffer(ctx, await res.arrayBuffer(), s.header)];
        } catch (err) {
          if (!signal.aborted) console.warn(`[dj] chunk ${k} of ${s.name}:`, err);
          return [s.name, null];
        }
      }));
      // Nothing arrived: the share forgets it, so the next plan asks again.
      return new Map(pairs.filter(([, b]) => b));
    });
  }

  // Chunks kept: round the one heard, from the one being read to the ones
  // fetched ahead of it (after a jump these are far apart, and both are
  // needed until the jump is heard), the loop's, and the first (Cue goes back
  // to the start). A decoded song keeps its one.
  function evict() {
    if (whole) return;
    const keep = new Set([0]);
    const heard = Math.floor(position() / chunkSec);
    for (let k = heard - 1; k <= heard + 1; k++) keep.add(k);
    const read = Math.floor((sched?.p ?? position()) / chunkSec);
    const ahead = Math.floor(((sched?.p ?? position()) + FETCH_AHEAD) / chunkSec);
    for (let k = read - 1; k <= ahead; k++) keep.add(k);
    if (loop) for (let k = Math.floor(loop.start / chunkSec); k <= Math.floor(loop.end / chunkSec); k++) keep.add(k);
    for (const sec of pinned) keep.add(Math.floor(sec / chunkSec));
    for (const k of [...mine]) {
      if (keep.has(k)) continue;
      deckAudio.release(keyOf(k), me);
      mine.delete(k);
    }
  }

  // ── Scheduling ──

  function stopNodes(at) {
    for (const n of [...nodes]) {
      try {
        if (n.when >= at) n.node.stop();
        else n.node.stop(at);
      } catch { /* already stopped */ }
      if (n.when >= at) {
        try { n.node.disconnect(); } catch { /* gone */ }
        nodes.delete(n);
      }
    }
  }

  function startPiece(piece) {
    const buffers = chunkAt(piece.chunk);
    if (!buffers) return;
    for (const s of stems) {
      const buf = buffers.get(s.name);
      if (!buf) continue;
      const offset = Math.min(piece.offset, Math.max(0, buf.duration - 1e-4));
      const dur = Math.min(piece.dur, buf.duration - offset);
      if (!(dur > 0)) continue;
      const node = ctx.createBufferSource();
      node.buffer = buf;
      node.playbackRate.value = srcRate();
      node.connect(parts[s.part]);
      node.start(piece.when, offset, dur);
      const entry = { node, when: piece.when };
      nodes.add(entry);
      node.onended = () => {
        nodes.delete(entry);
        try { node.disconnect(); } catch { /* gone */ }
      };
    }
  }

  // Start a new anchor at context time `c`, reading song second `p`.
  function anchor(c, p) {
    const a = { c, p, rate, loop };
    anchors.push(a);
    // Anchors older than the latency before the newest one can no longer be heard.
    while (anchors.length > 2 && anchors[1].c < c - 2) anchors.shift();
    sched = { c, p };
    endsAt = Infinity;
    waiting = null;
    return a;
  }

  function plan() {
    if (!playing || held !== null || !sched) return;
    const has = (k) => !!chunkAt(k);
    const out = planPieces({ c: sched.c, p: sched.p, untilC: ctx.currentTime + SCHEDULE_AHEAD, rate, loop, chunkSec, duration, has });
    for (const piece of out.pieces) startPiece(piece);
    sched = { c: out.c, p: out.p };
    if (out.ended) endsAt = Math.min(endsAt, out.c);
    if (out.waitingFor !== null && waiting !== out.waitingFor) {
      const k = out.waitingFor;
      waiting = k;
      fetchChunk(k).then(() => {
        if (waiting !== k) return;
        waiting = null;
        if (!playing) return;
        // Late: the song waits where it was, rather than skipping what was missed.
        if (sched.c < ctx.currentTime + 0.005) anchor(ctx.currentTime + LEAD, sched.p);
        plan();
      });
    }
    // Fetch ahead of what is planned (a loop's chunks are kept, see evict).
    const k = Math.floor(sched.p / chunkSec);
    for (let j = 1; j * chunkSec <= FETCH_AHEAD; j++) fetchChunk(k + j);
    evict();
  }

  const tick = createTickLoop(() => {
    if (!playing) return;
    if (held !== null) { tick.schedule(); return; }
    if (ctx.currentTime - latency() >= endsAt) {
      playing = false;
      paused = duration;
      stopNodes(0);
      onEnded?.();
      return;
    }
    plan();
    tick.schedule();
  });

  // ── Position ──

  /** The song second heard now. */
  function position() {
    if (held !== null) return held;
    if (!playing || !anchors.length) return paused;
    return heardAt(ctx.currentTime);
  }

  /**
   * The song second the speakers play at `perfNow` (an animation frame's
   * timestamp): for drawing, smooth from frame to frame and on the audio
   * (djWave.outputContextTime). Scheduling stays on currentTime.
   */
  let lastShown = 0;
  const outputClock = createOutputClock();
  function positionAt(perfNow = performance.now()) {
    // Stopped or held, the place is exact; it is also where the smoothing
    // below starts again, so a hand's small step back is drawn.
    if (held !== null || !playing || !anchors.length) {
      lastShown = held ?? paused;
      return lastShown;
    }
    const ts = typeof ctx.getOutputTimestamp === "function" ? ctx.getOutputTimestamp() : null;
    const p = heardAt(outputClock.at(ts, perfNow, ctx.currentTime));
    // The output pair is re-taken each audio callback; a correction never
    // runs the drawing backwards, except across a jump or a loop pass.
    if (p < lastShown && lastShown - p < 0.05) return lastShown;
    lastShown = p;
    return p;
  }

  /** The song second heard at context time `c` (on the anchors as they are). */
  function heardAt(c) {
    const t = c - latency();
    const a = anchorAt(anchors, t);
    if (!a || t < a.c) return a ? a.p : paused;
    return Math.min(duration, sourceAt(a, t));
  }

  // The earliest context time a change can take effect: `at` when it is
  // far enough ahead, else now + LEAD.
  const startAt = (at) => Math.max(ctx.currentTime + LEAD, Number(at) || 0);

  // Re-anchor at `at` (or now + LEAD) at song second `p` (or where the
  // sources are then).
  function reanchor(p, at) {
    const c = startAt(at);
    const last = anchors.at(-1);
    const from = p ?? (last ? sourceAt(last, c) : paused);
    stopNodes(c);
    anchor(c, from);
    plan();
  }

  // ── Transport ──

  /**
   * Start reading at song second `from` (default: where it stopped) at
   * context time `at` (default: now). Heard one latency later.
   */
  function play({ from, at } = {}) {
    if (playing || destroyed || !duration) return false;
    held = null;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    if (Number.isFinite(from)) paused = Math.max(0, Math.min(duration, from));
    if (paused >= duration - 0.05) paused = 0;
    playing = true;
    // Start clean: nothing of the last stop is still in the worklet.
    try { stNode?.port.postMessage({ type: "reset" }); } catch { /* gone */ }
    anchors = [];
    const c = startAt(at);
    setRateParams(rate, c);
    anchor(c, paused);
    plan();
    tick.schedule();
    return true;
  }

  function pause() {
    if (!playing) return;
    paused = position();
    held = null;
    playing = false;
    tick.cancel();
    stopNodes(0);
    try { stNode?.port.postMessage({ type: "reset" }); } catch { /* gone */ }
  }

  /**
   * Read song second `sec` from context time `at` (default: now): a jump,
   * Cue, a scrub. While playing, what the worklet already holds plays out
   * first, so the jump is heard one latency later, with no gap.
   */
  function seek(sec, { at } = {}) {
    const t = Math.max(0, Math.min(duration || 0, Number(sec) || 0));
    if (!playing) { paused = t; return; }
    if (held !== null) {
      held = t;
      // Ready where the hand lets go.
      fetchChunk(Math.floor(t / chunkSec));
      return;
    }
    reanchor(t, at);
  }

  /**
   * A hand on the disc while the deck plays: `on` holds the song where it is
   * heard now, silent, and seek() then moves it; off plays on from where the
   * hand left it, heard one latency later, as after play(). The deck stays
   * playing (isPlaying) throughout, as a turntable's motor does.
   */
  function hold(on) {
    if (!playing) return;
    if (on) {
      if (held !== null) return;
      held = position();
      stopNodes(0);
      try { stNode?.port.postMessage({ type: "reset" }); } catch { /* gone */ }
      anchors = [];
      sched = null;
      endsAt = Infinity;
      waiting = null;
      return;
    }
    if (held === null) return;
    const from = held >= duration - 0.05 ? Math.max(0, duration - 0.05) : held;
    held = null;
    try { stNode?.port.postMessage({ type: "reset" }); } catch { /* gone */ }
    const c = startAt();
    setRateParams(rate, c);
    anchor(c, from);
    plan();
  }

  /** The deck's speed, as a rate (0.92 to 1.08 on the fader). A glide. */
  function setRate(r) {
    const next = Math.max(0.5, Math.min(1.5, Number(r) || 1));
    if (next === rate) return;
    if (!playing || held !== null) {
      rate = next;
      setRateParams(rate, ctx.currentTime);
      return;
    }
    const c = ctx.currentTime + LEAD;
    const last = anchors.at(-1);
    const p = last ? sourceAt(last, c) : paused;
    rate = next;
    setRateParams(rate, c);
    stopNodes(c);
    anchor(c, p);
    plan();
  }

  /** Loop song seconds start to end (null: no loop, carry on from here). */
  function setLoop(next) {
    loop = next && next.end > next.start ? { start: next.start, end: next.end } : null;
    if (playing && held === null) reanchor();
  }

  /** Keep the audio at these song seconds ready for a jump. */
  function pin(seconds) {
    pinned = (seconds || []).filter((x) => Number.isFinite(x) && x >= 0 && x < duration);
    for (const sec of pinned) fetchChunk(Math.floor(sec / chunkSec));
  }

  function setPart(part, on) {
    if (!parts[part]) return;
    partOn[part] = !!on;
    parts[part].gain.setTargetAtTime(on ? 1 : 0, ctx.currentTime, PART_FADE);
  }

  function destroy() {
    destroyed = true;
    playing = false;
    downloads.abort();
    tick.dispose();
    stopNodes(0);
    releaseAll();
    for (const g of Object.values(parts)) { try { g.disconnect(); } catch { /* gone */ } }
    try { input.disconnect(); } catch { /* gone */ }
    const node = stNode;
    stNode = null;
    disposeStretchNode(node, ctx, false);
  }

  return {
    load,
    play,
    pause,
    seek,
    setRate,
    setLoop,
    setPart,
    pin,
    destroy,
    hold,
    isHeld: () => held !== null,
    isPlaying: () => playing,
    getRate: () => rate,
    getDuration: () => duration,
    getPosition: position,
    positionAt,
    heardAt,
    getLoop: () => loop,
    getLatency: latency,
    /** The earliest context time a play, seek or speed change can start at. */
    earliest: () => ctx.currentTime + LEAD,
    getLoadError: () => loadError,
    partOn: (p) => partOn[p],
    /** True when the key stays put at every speed (the worklet loaded). */
    keepsKey: () => !!stNode,
    /** Bytes held by decoded audio now: the cached chunks, or the whole song. */
    memoryBytes() {
      if (whole) return decodedSize;
      let n = 0;
      for (const k of mine) n += buffersBytes(chunkAt(k));
      return n;
    },
    isWhole: () => whole,
    /** What both decks keep decoded together (djAudioShare.js): {entries, decoded, bytes}. */
    sharedAudio: () => deckAudio.stats(),
    /** For measurement: the anchors and the sources queued. */
    debug: () => ({ anchors: anchors.map((a) => ({ ...a })), queued: nodes.size, latency: latency(), stage: stage?.stage || null }),
  };
}
