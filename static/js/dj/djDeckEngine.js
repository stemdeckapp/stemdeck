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
// other: the mute and solo) -> its part's style gain (a transition's stems,
// scheduled ahead: setStyleParts) -> the dry or the fx bus (setFxParts) ->
// that bus's worklet -> its gate (eject's fade) -> `output` or `fxOutput`
// (the mixer's effect).
//
// Auto-mix plays a transition on the audio clock: the speed steps of its
// tempo glide (scheduleRates) and the stems its style silences
// (setStyleParts) are put on the AudioContext's timeline when it is armed,
// seconds ahead, so a hidden tab whose timers run once a second plays them
// on time.

import { fetchWavHeader, pcmToAudioBuffer, CHUNK_SEC } from "../chunkedAudioEngine.js";
import { loadStretchWorklet, deckLatencySeconds, deckPrefeedFrames, deckWarmFrames, disposeStretchNode } from "../tempoStage.js";
import { INPUT_COUNT, ZERO_INPUT } from "../pitchBus.js";
import { createTickLoop } from "../tickLoop.js";
import { hasCompressedStems } from "../playbackStems.js";
import { stemFetchUrl } from "../stemDecode.js";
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
// How long a new deck waits for its worklet to settle its tempo stage. The
// Signalsmith core instantiates in tens of milliseconds; a context that is
// not running yet renders nothing, so nothing settles, and the deck then
// starts on what it has.
const STAGE_WAIT_MS = 2000;
// A chunk that could not be read is asked for again after these waits, one
// per failed try; past the last the deck stops and says the song cannot be
// read. A file the server says is not there (404, 410, 416: the song was
// deleted) is not asked for again at all. Without them a failed chunk was
// asked for again the moment it failed: measured, 512 requests a second,
// with the deck shown playing and silent.
const CHUNK_RETRY_MS = [250, 500, 1000, 2000, 4000];
const GONE_STATUS = new Set([404, 410, 416]);
// A deck that stops while it is heard (Pause, Cue, a hand on the disc, a new
// song, eject, a read that failed) fades to silence on this time constant
// (fadeOut), and its sources stop and its worklet forgets what it held this
// long after: 7.5 time constants, 65 dB down, so the stop is not heard as a
// click. The worklet's reset cut what it held at once.
const STOP_TAU = 0.004;
const STOP_SEC = 0.03;
// A start opens the deck's gates over this long, from the frame its audio
// is first heard (startHeard): the song comes in on any sample without a
// step, and no later than it did.
const START_RAMP = 0.003;

/** What a stem's failed read says: gone (the server has no such file) or not. */
class ChunkReadError extends Error {
  constructor(gone) {
    super(gone ? "the stem's file is not on the server" : "a stem could not be read");
    this.gone = gone;
  }
}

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
 * @param {{output: AudioNode, fxOutput?: AudioNode, onEnded?: () => void, onError?: (key: string) => void}} opts
 *   `fxOutput`, when given, is where the parts chosen for the deck's effect
 *   play (setFxParts); the rest play into `output`. `onError` is told (an
 *   i18n key, also getLoadError()) when the song stops because its audio
 *   could not be read while it played.
 */
export function createDeckEngine(ctx, { output, fxOutput = null, onEnded, onError } = {}) {
  const LEAD = leadOf(ctx);
  // Two buses, each through its own stretch worklet: "dry" into `output`,
  // "fx" into `fxOutput`, where the mixer puts the deck's effect. A part
  // plays into one of them (setFxParts), so an effect can be on the vocals
  // and not the drums although the stretch comes after the parts are summed.
  // The two worklets get the same tempo, the same feed and the same restart
  // on the same frame, so they run on one clock: a part moved from one to
  // the other at a source time is heard moved at that time plus the same
  // latency, with nothing lost or doubled. A bus with nothing on it costs
  // next to nothing: the core skips silence (measured in node, 0.08% of real
  // time against 2.1% for music).
  //
  // Each bus ends in a gate, its gain 1 while the deck is heard: a stop
  // fades it out before the song's sources stop and the worklet is reset
  // (fadeOut), and a start opens it again (openGates).
  const bus = (out) => {
    const gate = ctx.createGain();
    gate.connect(out);
    return { input: ctx.createGain(), node: null, gate, out };
  };
  const buses = { dry: bus(output) };
  if (fxOutput) buses.fx = bus(fxOutput);
  const busNames = Object.keys(buses);
  // Each part: on or off (setPart), then a gain into each bus (setFxParts).
  const parts = Object.fromEntries(PARTS.map((p) => [p, ctx.createGain()]));
  // A transition's stems, apart from the hand's mute and solo: the two
  // multiply, so neither undoes the other.
  const styled = Object.fromEntries(PARTS.map((p) => [p, ctx.createGain()]));
  for (const p of PARTS) parts[p].connect(styled[p]);
  const route = Object.fromEntries(PARTS.map((p) => {
    const to = {};
    for (const b of busNames) {
      const g = ctx.createGain();
      g.gain.value = b === "dry" ? 1 : 0;
      styled[p].connect(g).connect(buses[b].input);
      to[b] = g;
    }
    return [p, to];
  }));
  // When the style's gains change, per part: [{c, on}] in time order (for
  // renderSources, which mixes what a pre-fed start is heard with).
  let styleAt = Object.fromEntries(PARTS.map((p) => [p, []]));
  const styleOnAt = (p, c) => {
    let on = true;
    for (const e of styleAt[p]) if (e.c <= c) on = e.on;
    return on;
  };
  const partOn = Object.fromEntries(PARTS.map((p) => [p, true]));
  // The bus each part plays into.
  const partBus = Object.fromEntries(PARTS.map((p) => [p, "dry"]));
  const nodesOf = () => busNames.map((b) => buses[b].node).filter(Boolean);

  let stNode = null; // the dry bus's worklet: its messages speak for both
  let latencyFrames = 0;
  let stage = null;
  let destroyed = false;
  let lateRestarts = 0;
  const post = (msg, transfer) => {
    for (const n of nodesOf()) {
      try { n.port.postMessage(msg, transfer || []); } catch { /* gone */ }
    }
  };
  // Resolves once every bus's tempo stage is settled (see prefed): load()
  // waits for it, so a song never starts on a stage about to change.
  const worklet = (ctx.audioWorklet
    ? loadStretchWorklet(ctx.audioWorklet).then(() => Promise.all(busNames.map((b) => new Promise((resolve) => {
        if (destroyed) { resolve(); return; }
        const node = new AudioWorkletNode(ctx, "soundtouch-processor", {
          numberOfInputs: INPUT_COUNT,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        buses[b].node = node;
        if (b === "dry") stNode = node;
        let timer = 0;
        const settle = () => { clearTimeout(timer); resolve(); };
        timer = setTimeout(settle, STAGE_WAIT_MS);
        node.port.onmessage = (event) => {
          const d = event?.data;
          if (d?.type === "latency") { if (b === "dry") latencyFrames = d.frames || 0; }
          else if (d?.type === "tempoStage") {
            if (b === "dry") stage = d;
            if (d.settled) settle();
          } else if (d?.type === "tempoStageFailed") settle();
          else if (d?.type === "restartLate") {
            lateRestarts++;
            console.warn(`[dj] a deck's restart reached the worklet ${d.frames} frames late`);
          }
        };
        node.port.postMessage({ type: "hold", on: true });
        node.parameters.get("tempo").setValueAtTime(rate, ctx.currentTime);
        node.parameters.get("feed").setValueAtTime(rate, ctx.currentTime);
        buses[b].input.connect(node, 0, ZERO_INPUT);
        node.connect(buses[b].gate);
      })))).catch((err) => {
        console.warn("[dj] the stretch worklet did not load; the deck's key follows its speed:", err);
        for (const b of busNames) buses[b].input.connect(buses[b].gate);
      })
    : Promise.resolve().then(() => { for (const b of busNames) buses[b].input.connect(buses[b].gate); }));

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
  // The names of this song's stems that could not be read when it loaded
  // (the file is gone, or is not audio): the song plays without them, and
  // the deck names them (missingStems).
  let missing = [];
  // Moved by load() and eject(): an eject's fade that ends on another song
  // leaves that song alone.
  let songSeq = 0;
  let downloads = new AbortController();
  let decodedSize = 0;
  // Song seconds a jump may land on (the cue point, sections, cue points):
  // their chunks are fetched once and kept, so a jump there starts at once.
  let pinned = [];
  // Chunks of this song that could not be read: k -> {tries, at (when it may
  // be asked for again, performance.now() ms), gone}. See CHUNK_RETRY_MS.
  let failed = new Map();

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
  // Speed changes scheduled ahead (scheduleRates): {c, rate} at source
  // context times, in order. plan() plans up to each at the speed before it
  // and from it at its own, so it lands on its time to the sample.
  let steps = [];

  // The speed the sources are read at now: `rate` is the newest anchor's,
  // which may be a step planned seconds ahead.
  const rateNow = () => (anchors.length ? anchorAt(anchors, ctx.currentTime).rate : rate);
  const latency = () => (stNode ? deckLatencySeconds({ workletFrames: latencyFrames, stage, rate: rateNow(), sampleRate: ctx.sampleRate }) : 0);
  const srcRate = () => rate; // sources are read at the deck's rate, worklet or not

  function setRateParams(r, at) {
    for (const n of nodesOf()) {
      n.parameters.get("tempo").setValueAtTime(r, at);
      n.parameters.get("feed").setValueAtTime(r, at);
    }
  }

  // ── Loading ──

  /**
   * Load a song: `jobStems` are the job's stems ({name, url}). Resolves true
   * once the first chunk can play, false with getLoadError() set otherwise.
   */
  async function load(jobStems) {
    songSeq++;
    // A song that was playing fades out rather than being cut.
    dropSteps();
    fadeOut();
    downloads.abort();
    downloads = new AbortController();
    const signal = downloads.signal;
    // The song this deck had: let go of its audio. The other deck keeps
    // what it holds of it, so a song on both decks plays on there.
    releaseAll();
    playing = false;
    pendingStart = null;
    paused = 0;
    held = null;
    loop = null;
    anchors = [];
    sched = null;
    clearStyle();
    pinned = [];
    failed = new Map();
    clearTimeout(retryTimer);
    waiting = null;
    loadError = null;
    missing = [];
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
            // The WAV rendition of an Opus stem where this browser cannot
            // decode Opus exactly (stemDecode.js, #1178).
            const res = await fetch(await stemFetchUrl(s.url), { signal: shared });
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
      missing = list.filter((s) => !buffers.has(s.name)).map((s) => s.name);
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
    // A stem with no header is never read again (fetchChunk reads the ones that have one).
    missing = stems.filter((s) => !s.header).map((s) => s.name);
    await fetchChunk(0);
    if (signal.aborted || destroyed) return false;
    // Ready means the start can play: a first chunk that could not be read
    // is a song that cannot be, said now rather than on Play.
    if (!chunkAt(0)) { loadError = "dj.err.unreadable"; return false; }
    fetchChunk(1);
    return true;
  }

  // Chunk k of every stem, held for this deck in deckAudio: read once by
  // Range request when no deck has it, else the copy the other deck holds.
  // A chunk that failed is not asked for again before its wait is over
  // (CHUNK_RETRY_MS), nor at all once the server said its file is gone.
  function fetchChunk(k) {
    if (k < 0 || k * chunkSec >= duration) return Promise.resolve(null);
    const f = failed.get(k);
    if (f && (f.gone || performance.now() < f.at)) return Promise.resolve(null);
    mine.add(k);
    const list = stems;
    const song = songKey;
    let gone = false;
    return deckAudio.acquire(keyOf(k), me, async (signal) => {
      let errors = 0;
      const pairs = await Promise.all(list.filter((s) => s.header).map(async (s) => {
        const { dataOffset, dataSize, bytesPerFrame, sampleRate } = s.header;
        const bytes = Math.floor(chunkSec * sampleRate) * bytesPerFrame;
        const from = dataOffset + k * bytes;
        // A stem shorter than the song: nothing of it here, and nothing wrong.
        if (from >= dataOffset + dataSize) return [s.name, null];
        const to = Math.min(from + bytes, dataOffset + dataSize) - 1;
        try {
          const res = await fetch(s.url, { headers: { Range: `bytes=${from}-${to}` }, signal });
          if (!res.ok && res.status !== 206) {
            if (GONE_STATUS.has(res.status)) gone = true;
            throw new Error(`range ${res.status}`);
          }
          return [s.name, pcmToAudioBuffer(ctx, await res.arrayBuffer(), s.header)];
        } catch (err) {
          if (!signal.aborted) {
            errors++;
            console.warn(`[dj] chunk ${k} of ${s.name}:`, err);
          }
          return [s.name, null];
        }
      }));
      // A stem missing from a chunk would drop out of the song for five
      // seconds without a word: the chunk is read whole or not at all, and
      // the share forgets one that was not.
      if (errors) throw new ChunkReadError(gone);
      return new Map(pairs.filter(([, b]) => b));
    }).then((result) => {
      if (song !== songKey) return result;
      if (result?.size) failed.delete(k);
      else if (!downloads.signal.aborted) {
        // Read by the other deck, its failure is not known here: a wait,
        // and this deck's own read the next time says whether it is gone.
        const tries = (failed.get(k)?.tries || 0) + 1;
        failed.set(k, { tries, gone: gone || failed.get(k)?.gone || false, at: performance.now() + CHUNK_RETRY_MS[Math.min(tries, CHUNK_RETRY_MS.length) - 1] });
      }
      return result;
    });
  }

  // Whether chunk k will not be read: its file is gone, or it failed on
  // every try CHUNK_RETRY_MS allows.
  const givenUp = (k) => {
    const f = failed.get(k);
    return !!f && (f.gone || f.tries >= CHUNK_RETRY_MS.length);
  };
  // When chunk k may be asked for again, in ms from now.
  const retryIn = (k) => Math.max(0, (failed.get(k)?.at ?? 0) - performance.now());
  let retryTimer = 0;

  // The song stops where it is heard, with `key` to say why (getLoadError,
  // and onError for the view): its audio could not be read while it played.
  function fail(key) {
    loadError = key;
    clearTimeout(retryTimer);
    waiting = null;
    pendingStart = null;
    if (playing) {
      paused = position();
      held = null;
      playing = false;
      tick.cancel();
      fadeOut();
    }
    onError?.(key);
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

  // A stop while the deck is heard: the gates fade to silence (STOP_TAU),
  // and once they have (STOP_SEC) the worklet forgets what it holds, then
  // `after` runs. The sources stop at once: the worklet holds more of the
  // song than the fade lasts (40 ms and more), and plays it out under the
  // fade. Left to play to the fade's end, they went on feeding the worklet
  // past the flush of a start made during the fade, and that old audio was
  // played at the head of the new song. With no worklet they feed the gates
  // themselves, so they stop when the fade has. A start before then
  // (openGates) takes over: the stop's reset is not needed, the start's
  // own restart clears the worklet. The caller has already set where the
  // deck stopped.
  let quiet = 0;
  function fadeOut(after) {
    const now = ctx.currentTime;
    for (const b of busNames) {
      const g = buses[b].gate.gain;
      // From the gain heard now, also part way through a start's ramp.
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.setTargetAtTime(0, now, STOP_TAU);
    }
    stopNodes(stNode ? 0 : now + STOP_SEC);
    clearTimeout(quiet);
    quiet = setTimeout(() => {
      quiet = 0;
      post({ type: "reset" });
      after?.();
    }, STOP_SEC * 1000);
  }

  // A start whose worklet forgets the old audio at context time `at`: the
  // gates reach silence by `at`, stay shut until `heard` (later than `at`
  // only with no worklet, where it is the sources' own start), and open
  // from there over START_RAMP. A stop's fade still
  // under way (a Play pressed during Pause's fade) is taken on to silence
  // by `at`, its sources stop there and its reset is not sent: at `at` the
  // worklet changes from the old audio to the new, and it did so with the
  // old still a few percent loud, a small step. `at` is at least the
  // start's lead ahead (startAt), so this adds nothing to when the song is
  // heard.
  function openGates(at, heard = at) {
    clearTimeout(quiet);
    quiet = 0;
    stopNodes(at);
    const now = ctx.currentTime;
    for (const b of busNames) {
      const g = buses[b].gate.gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(0, at);
      if (heard > at) g.setValueAtTime(0, heard);
      g.linearRampToValueAtTime(1, heard + START_RAMP);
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
    const until = ctx.currentTime + SCHEDULE_AHEAD;
    let out;
    // Up to each speed step due before `until` at the speed before it, then
    // from the step at its own: a new anchor on its exact time.
    for (let guard = 0; guard < 1000; guard++) {
      const step = steps[0];
      const endC = step && step.c < until ? step.c : Infinity;
      out = planPieces({ c: sched.c, p: sched.p, untilC: until, endC, rate, loop, chunkSec, duration, has });
      for (const piece of out.pieces) startPiece(piece);
      sched = { c: out.c, p: out.p };
      if (out.ended || out.waitingFor !== null || endC === Infinity) break;
      steps.shift();
      // A step whose time went by unplanned (the audio waited for a chunk)
      // takes effect where the plan is.
      const c = Math.max(step.c, sched.c);
      if (step.rate !== rate) {
        rate = step.rate;
        setRateParams(rate, c);
        anchor(c, sched.p).step = true;
      }
    }
    if (out.ended) endsAt = Math.min(endsAt, out.c);
    if (out.waitingFor !== null && waiting !== out.waitingFor) {
      const k = out.waitingFor;
      waiting = k;
      fetchChunk(k).then(() => {
        if (waiting !== k || !playing) return;
        if (!chunkAt(k)) {
          // Not read: the deck stops when it will not be, else waits out the
          // retry and plans again (`waiting` holds off every plan till then).
          if (givenUp(k)) { fail("dj.err.unreadable"); return; }
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => {
            if (waiting !== k || !playing) return;
            waiting = null;
            plan();
          }, retryIn(k));
          return;
        }
        waiting = null;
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

  /**
   * The song second heard at context time `c` (on the anchors as they are).
   * Held by a hand, it is where the hand holds it: hold() clears the
   * anchors, and this read the last place the deck was paused at instead,
   * so Match beat, the lock and Auto-mix lined up with a place long gone.
   */
  function heardAt(c) {
    if (held !== null) return held;
    const t = c - latency();
    const a = anchorAt(anchors, t);
    if (!a || t < a.c) return a ? a.p : paused;
    return Math.min(duration, sourceAt(a, t));
  }

  // The earliest context time a change can take effect: `at` when it is
  // far enough ahead, else now + LEAD.
  const startAt = (at) => Math.max(ctx.currentTime + LEAD, Number(at) || 0);

  // ── Starting ──
  //
  // A deck on the Signalsmith stage starts pre-fed (soundtouch-processor.js
  // _restartDeck): the song is heard from the first render quantum its
  // sources start in, not one pipeline later. Its sources' anchor is put
  // one latency back, as if the deck had been playing all along, so every
  // sum on the clock (heardAt, a jump, a speed change, the end) is the one
  // a deck that never stopped uses; the song its sources would have read in
  // that latency is mixed here and handed over instead.
  const prefed = () => !!stNode && stage?.stage === "signalsmith";
  let restartAt = null; // context time of the last pre-fed start
  let pendingStart = null; // a start waiting for its audio: {from}
  // The last start that was planned, {from, at, t0, c}: startHeard's own
  // arguments and `c`, the render quantum its restart is posted for, the
  // first thing it schedules. While a change can still take effect before
  // `c`, everything the start scheduled can still be planned again, and a
  // change is part of the start (startsLater).
  let start = null;

  /** Seconds between a play() at `at` and `from` being heard. */
  const playDelay = () => (prefed() ? 0 : latency());

  // Whether a change taking effect at context time `c` comes before the
  // planned start. A start is planned ahead: Auto-mix waits for the playing
  // deck's next downbeat (up to a bar), Match beat and the beat-matched
  // starts by a lead. Before it, the deck's only anchor is the start's own,
  // in the future. A speed change or a loop then put a new anchor at `c`,
  // from the start's song second (sourceAt reads nothing before an anchor),
  // so the deck started at `c` instead: early, by the time left to its
  // start, and off the beat it was started on. On the Signalsmith stage the
  // start's restart, still waiting for its quantum, then put the old speed
  // back on the worklet under the new sources. In CI (#1210) a speed change
  // about 40 ms after a start planned 100 ms ahead left the deck 17 ms ahead
  // of the other deck started with it, and the golden ring stayed off.
  const startsLater = (c) => !!start && c < start.c;

  // A change's context time, `c` or the newest anchor's if that is later:
  // anchors stay in time order, as anchorAt reads them (it takes the last
  // one in the list at or before a time, so one put before a later one hid
  // it). Past startsLater the newest can still be ahead: a jump asked for a
  // later time, or WSOLA's start, by under a quantum (its restart is on the
  // quantum at or before its anchor).
  const notBefore = (last, c) => (last && last.c > c ? last.c : c);

  // The song the sources would read from context time c0 for `frames`
  // frames on anchor `a` (carried back before it, as if it had started
  // earlier), mixed as the parts are heard, one mix per bus ({dry: {l, r},
  // fx: {l, r}}); {missing: chunk} while a chunk it needs is not here.
  // Before the song's start it is silence.
  function renderSources(a, c0, frames) {
    const sr = ctx.sampleRate;
    const mixes = Object.fromEntries(busNames.map((b) => [b, { l: new Float32Array(frames), r: new Float32Array(frames) }]));
    let c = c0;
    let p = a.p + (c0 - a.c) * rate;
    if (p < 0) { c -= p / rate; p = 0; }
    else if (c0 >= a.c) p = sourceAt(a, c0);
    const out = planPieces({
      c, p, untilC: c0 + frames / sr,
      rate, loop, chunkSec, duration, has: (k) => !!chunkAt(k),
    });
    if (out.waitingFor !== null) return { missing: out.waitingFor };
    for (const piece of out.pieces) {
      const buffers = chunkAt(piece.chunk);
      // Frames of this piece, as the sources would play them: the frame at
      // context time t reads `rate * (t - when)` song seconds past `offset`,
      // between the buffer's samples as a buffer source does.
      const f0 = (piece.when - c0) * sr;
      const f1 = Math.min(frames, f0 + (piece.dur / rate) * sr);
      for (const s of stems) {
        if (!partOn[s.part] || !styleOnAt(s.part, piece.when)) continue;
        const buf = buffers?.get(s.name);
        if (!buf) continue;
        const { l, r } = mixes[partBus[s.part]];
        const br = buf.sampleRate;
        const chL = buf.getChannelData(0);
        const chR = buf.numberOfChannels > 1 ? buf.getChannelData(1) : chL;
        const last = buf.length - 1;
        for (let j = Math.max(0, Math.ceil(f0 - 1e-9)); j < f1; j++) {
          const x = (piece.offset + ((j - f0) / sr) * rate) * br;
          const i = Math.floor(x);
          if (i < 0 || i > last) continue;
          const f = x - i;
          const i1 = Math.min(last, i + 1);
          l[j] += chL[i] + (chL[i1] - chL[i]) * f;
          r[j] += chR[i] + (chR[i1] - chR[i]) * f;
        }
      }
    }
    return { mixes };
  }

  // Heard from song second `from` at context time `at` (or as soon as can
  // be), the deck playing: Play, and a hand letting go of the disc. `t0` is
  // given only to plan a start again at the time it was planned for: its
  // quantum is still ahead (startsLater), though `t0` itself may be a
  // fraction of one behind the lead by then.
  function startHeard(from, at, t0 = startAt(at)) {
    pendingStart = null;
    start = null;
    anchors = [];
    sched = null;
    endsAt = Infinity;
    paused = from;
    if (!prefed()) {
      // WSOLA, or no worklet: heard one latency after the sources start at
      // t0. The worklet forgets the old audio on the render quantum at or
      // just before t0, by when the gates have brought it to silence: a
      // restart with nothing to hand over, which on WSOLA is that flush
      // alone, on its frame (soundtouch-processor.js _restartDeck). A reset
      // sent now flushed at once, and cut the old audio while a stop's fade
      // still had it a few percent loud. The quantum is no later than t0,
      // so the new sources' first samples come after the flush, and t0
      // stays exact for a start in step with the other deck. The gates open
      // at the flush: WSOLA is silent while it primes and fades its first
      // sequence in, and its input rises into the song (below). With no
      // worklet the sources themselves start at t0, so the gates open there.
      const frame = Math.floor((t0 * ctx.sampleRate) / 128 + 1e-6) * 128;
      const flushAt = frame / ctx.sampleRate;
      setRateParams(rate, t0);
      openGates(flushAt, stNode ? flushAt : t0);
      post({ type: "restart", frame });
      // The sources start mid-wave at t0, after silence: the worklet's input
      // rises into them over START_RAMP. WSOLA places its first sequence
      // by a search against nothing, and a step in its input could land
      // inside that sequence, where nothing fades it (measured: a kink in
      // 2 starts of 6, by where the song was).
      if (stNode) {
        for (const b of busNames) {
          const g = buses[b].input.gain;
          g.cancelScheduledValues(0);
          g.setValueAtTime(0, t0);
          g.linearRampToValueAtTime(1, t0 + START_RAMP);
        }
      }
      anchor(t0, from);
      start = { from, at, t0, c: flushAt };
      plan();
      return;
    }
    const sr = ctx.sampleRate;
    // The restart lands on a render quantum, the first at or after t0. A
    // start asked for at a time (in step with the other deck) is heard where
    // the song is at that time, up to a quantum in; one asked for as soon as
    // can be starts on the quantum, at `from` itself.
    const frame = Math.ceil((t0 * sr) / 128 - 1e-6) * 128;
    const c = frame / sr;
    const heardFrom = Number.isFinite(Number(at)) && at !== null ? t0 : c;
    const n = deckPrefeedFrames({ stage, rate });
    const warm = deckWarmFrames(sr);
    const L = n / sr;
    const a = { c: heardFrom - L, p: from, rate, loop };
    const pre = renderSources(a, c - L - warm / sr, warm + n);
    if (pre.missing !== undefined) {
      // Silent until the audio is here, then started from where it was
      // asked. Faded, not cut: a stop's fade may still be under way.
      fadeOut();
      const k = pre.missing;
      const pending = { from };
      pendingStart = pending;
      fetchChunk(k).then(() => {
        if (!playing || held !== null || pendingStart !== pending) return;
        if (chunkAt(k)) { startHeard(from); return; }
        // Not read. It left the deck shown playing, silent and still for
        // good; now it is tried again after its wait, or the deck stops.
        if (givenUp(k)) { fail("dj.err.unreadable"); return; }
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (playing && held === null && pendingStart === pending) startHeard(from);
        }, retryIn(k));
      });
      return;
    }
    setRateParams(rate, c);
    // Heard from frame c, the restart's: the gates open there.
    openGates(c);
    // Every bus restarts on the same frame, each with its own parts.
    for (const b of busNames) {
      const node = buses[b].node;
      const { l, r } = pre.mixes[b];
      try {
        node?.port.postMessage({ type: "restart", frame, warm, l, r }, [l.buffer, r.buffer]);
      } catch (err) {
        console.warn("[dj] the deck's restart could not reach the worklet:", err);
      }
    }
    anchors.push(a);
    sched = { c, p: sourceAt(a, c) };
    endsAt = Infinity;
    waiting = null;
    restartAt = c;
    start = { from, at, t0, c };
    plan();
  }

  // Re-anchor at `at` (or now + LEAD) at song second `p` (or where the
  // sources are then). Before the planned start (startsLater) there is no
  // "where the sources are", and the start's restart is still to come: a
  // loop is the same start with the loop on it, and a jump is a new start
  // whose anchor is the one the jump asks for, `p` read from `asked` (a
  // start pre-fed puts its anchor one pre-feed before the time it is asked
  // for). Past it, a change is never put before the newest anchor
  // (notBefore).
  function reanchor(p, at) {
    const asked = startAt(at);
    if (startsLater(asked)) {
      if (p === undefined) startHeard(start.from, start.at, start.t0);
      else startHeard(p, asked + (prefed() ? deckPrefeedFrames({ stage, rate }) / ctx.sampleRate : 0));
      return;
    }
    const last = anchors.at(-1);
    const c = notBefore(last, asked);
    const from = p ?? (last ? sourceAt(last, c) : paused);
    stopNodes(c);
    anchor(c, from);
    plan();
  }

  // ── Transport ──

  /**
   * Play from song second `from` (default: where it stopped), heard from
   * context time `at` (default: as soon as can be) on the Signalsmith
   * stage, playDelay() later on WSOLA.
   */
  function play({ from, at } = {}) {
    if (playing || destroyed || !duration) return false;
    held = null;
    dropSteps();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    if (Number.isFinite(from)) paused = Math.max(0, Math.min(duration, from));
    if (paused >= duration - 0.05) paused = 0;
    playing = true;
    // startHeard opens the gates where the song is first heard.
    startHeard(paused, at);
    tick.schedule();
    return true;
  }

  /**
   * Stopped where it is heard now: that is where it shows and where Play
   * goes on from. What the worklet already holds fades out under it
   * (fadeOut) instead of being cut, and a Play during the fade takes over
   * from it.
   */
  function pause() {
    if (!playing) return;
    paused = position();
    held = null;
    playing = false;
    dropSteps();
    tick.cancel();
    clearTimeout(retryTimer);
    pendingStart = null;
    fadeOut();
  }

  /**
   * Take the song off the deck: shown stopped at once, a load still under
   * way given up (it resolves false), and, once the deck is silent
   * (fadeOut), the song's audio let go. The deck is heard again from the
   * next play() of a song load() puts on it.
   */
  function eject() {
    const seq = ++songSeq;
    downloads.abort();
    downloads = new AbortController();
    clearTimeout(retryTimer);
    waiting = null;
    pendingStart = null;
    if (playing) {
      playing = false;
      held = null;
      tick.cancel();
    }
    dropSteps();
    clearStyle();
    fadeOut(() => {
      if (seq !== songSeq || destroyed) return;
      stopNodes(0);
      releaseAll();
      stems = [];
      duration = 0;
      decodedSize = 0;
      songKey = "";
      paused = 0;
      loop = null;
      anchors = [];
      sched = null;
      endsAt = Infinity;
      pinned = [];
      failed = new Map();
      loadError = null;
      missing = [];
    });
  }

  /**
   * Read song second `sec` from context time `at` (default: now): a jump,
   * Cue, a scrub. While playing, what the worklet already holds plays out
   * first, so the jump is heard one latency later, with no gap.
   */
  function seek(sec, { at } = {}) {
    const t = Math.max(0, Math.min(duration || 0, Number(sec) || 0));
    cancelRates();
    if (!playing) { paused = t; return; }
    // Still waiting to start: start from here instead.
    if (pendingStart) { startHeard(t, at); return; }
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
      cancelRates();
      held = position();
      // Silent under the hand, faded rather than cut; letting go within the
      // fade takes over from it (startHeard).
      fadeOut();
      anchors = [];
      sched = null;
      endsAt = Infinity;
      waiting = null;
      return;
    }
    if (held === null) return;
    const from = held >= duration - 0.05 ? Math.max(0, duration - 0.05) : held;
    held = null;
    startHeard(from);
  }

  /**
   * The deck's speed, as a rate (0.92 to 1.08 on the fader). A glide. Before
   * the planned start (startsLater) the start is planned again at the new
   * speed, from the same song second at the same time.
   */
  function setRate(r) {
    cancelRates();
    const next = Math.max(0.5, Math.min(1.5, Number(r) || 1));
    if (next === rate) return;
    if (!playing || held !== null || pendingStart) {
      rate = next;
      setRateParams(rate, ctx.currentTime);
      return;
    }
    const soonest = ctx.currentTime + LEAD;
    if (startsLater(soonest)) {
      rate = next;
      startHeard(start.from, start.at, start.t0);
      return;
    }
    const last = anchors.at(-1);
    const c = notBefore(last, soonest);
    const p = last ? sourceAt(last, c) : paused;
    rate = next;
    setRateParams(rate, c);
    stopNodes(c);
    anchor(c, p);
    plan();
  }

  /** Loop song seconds start to end (null: no loop, carry on from here). */
  function setLoop(next) {
    cancelRates();
    loop = next && next.end > next.start ? { start: next.start, end: next.end } : null;
    if (playing && held === null && !pendingStart) reanchor();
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

  // ── A transition, scheduled ahead ──

  /**
   * Speed changes at times ahead: `list` is [{at, rate}], `at` the context
   * time each is heard from (as play's `at` plus playDelay). Each is put on
   * the source clock one latency earlier and planned as it comes (plan),
   * so the change is in the audio graph seconds before it is heard. A step
   * is part of the deck's clock like any anchor: heardAt, the end and the
   * strips follow it. Replaces any steps not played yet.
   */
  function scheduleRates(list) {
    const lat = latency();
    steps = (list || [])
      .filter((x) => Number.isFinite(x?.at) && Number(x.rate) > 0)
      .map((x) => ({ c: x.at - lat, rate: Math.max(0.5, Math.min(1.5, Number(x.rate))) }))
      .sort((a, b) => a.c - b.c);
    plan();
  }

  // The worklets' speed changes from context time `c` on are taken back.
  function cancelParams(c) {
    for (const n of nodesOf()) {
      for (const name of ["tempo", "feed"]) n.parameters.get(name).cancelScheduledValues(c);
    }
  }

  // The deck stops (pause, a new song, eject) or starts again (play):
  // speed steps not played yet are forgotten, those planned ahead too, and
  // the deck keeps the speed it has now.
  function dropSteps() {
    const had = steps.length > 0 || anchors.some((a) => a.step && a.c > ctx.currentTime);
    steps = [];
    if (!had) return;
    rate = rateNow();
    cancelParams(ctx.currentTime);
    setRateParams(rate, ctx.currentTime);
  }

  /**
   * Speed steps given up: the ones not planned yet, and those planned ahead
   * (pieces and anchors past now + LEAD at a later step's speed). The deck
   * goes on from there at the speed it has then, as if never scheduled.
   */
  function cancelRates() {
    const had = steps.length > 0;
    steps = [];
    if (!playing || held !== null || pendingStart || !anchors.length) return;
    const c = ctx.currentTime + LEAD;
    const ahead = anchors.some((a) => a.step && a.c > c);
    if (!had && !ahead) return;
    if (startsLater(c)) return;
    const now = anchorAt(anchors, c);
    const p = sourceAt(now, c);
    anchors = anchors.filter((a) => a.c <= c);
    rate = now.rate;
    cancelParams(c);
    setRateParams(rate, c);
    stopNodes(c);
    anchor(c, p);
    plan();
  }

  /**
   * The stems a transition's style silences, scheduled: `list` is [{at,
   * part, on}], `at` the context time the change is heard. Each goes on
   * the part's style gain one latency earlier (the gain is in front of the
   * worklet) over PART_FADE. Separate from the hand's mute and solo
   * (setPart): a stem the hand switches during the transition stays as
   * the hand leaves it, and the style's change still lands.
   */
  function setStyleParts(list) {
    const lat = latency();
    for (const e of list || []) {
      if (!styled[e.part] || !Number.isFinite(e.at)) continue;
      const c = Math.max(ctx.currentTime, e.at - lat);
      styled[e.part].gain.setTargetAtTime(e.on ? 1 : 0, c, PART_FADE);
      styleAt[e.part].push({ c, on: !!e.on });
      styleAt[e.part].sort((a, b) => a.c - b.c);
    }
  }

  /** Which stems the style silences now (for the deck's stem cards). */
  const styleOff = () => PARTS.filter((p) => !styleOnAt(p, ctx.currentTime - latency()));

  /**
   * The style's stems let go: changes not made yet are cancelled and every
   * style gain goes back to 1 at `at` (default now). A stem the style
   * silences now is silent until then; the caller hands it to the mute
   * first when it should stay silent (a hand takes over).
   */
  function clearStyle(at = ctx.currentTime) {
    const c = Math.max(ctx.currentTime, at);
    for (const p of PARTS) {
      const g = styled[p].gain;
      g.cancelScheduledValues(ctx.currentTime);
      g.setValueAtTime(styleOnAt(p, ctx.currentTime) ? 1 : 0, ctx.currentTime);
      g.setTargetAtTime(1, c, PART_FADE);
    }
    styleAt = Object.fromEntries(PARTS.map((p) => [p, [{ c, on: true }]]));
  }

  /**
   * The parts the deck's effect is on (`on`: {vocals: true, ...}, a part
   * missing counts as off; a new deck has every part dry): they play into the fx bus, the rest into the dry
   * one, each moved over PART_FADE so it does not click. Both buses keep the
   * same clock, so the move is heard one latency later, in time.
   */
  function setFxParts(on) {
    if (!buses.fx) return;
    for (const p of PARTS) {
      const bus = on?.[p] === true ? "fx" : "dry";
      if (partBus[p] === bus) continue;
      partBus[p] = bus;
      for (const b of busNames) route[p][b].gain.setTargetAtTime(b === bus ? 1 : 0, ctx.currentTime, PART_FADE);
    }
  }

  function destroy() {
    destroyed = true;
    playing = false;
    clearTimeout(retryTimer);
    clearTimeout(quiet);
    downloads.abort();
    tick.dispose();
    stopNodes(0);
    releaseAll();
    for (const g of Object.values(parts)) { try { g.disconnect(); } catch { /* gone */ } }
    for (const to of Object.values(route)) for (const g of Object.values(to)) { try { g.disconnect(); } catch { /* gone */ } }
    stNode = null;
    for (const b of busNames) {
      try { buses[b].input.disconnect(); } catch { /* gone */ }
      try { buses[b].gate.disconnect(); } catch { /* gone */ }
      const node = buses[b].node;
      buses[b].node = null;
      disposeStretchNode(node, ctx, false);
    }
  }

  return {
    load,
    eject,
    play,
    pause,
    seek,
    setRate,
    scheduleRates,
    cancelRates,
    setStyleParts,
    clearStyle,
    styleOff,
    setLoop,
    setPart,
    setFxParts,
    /** The bus each part plays into now: {vocals: "fx", ...}. */
    fxParts: () => ({ ...partBus }),
    pin,
    destroy,
    hold,
    isHeld: () => held !== null,
    isPlaying: () => playing,
    /** The speed the deck plays at now (a step scheduled ahead is not yet). */
    getRate: rateNow,
    /** Speed steps scheduled and not yet planned (for the tests). */
    pendingSteps: () => steps.length,
    getDuration: () => duration,
    getPosition: position,
    positionAt,
    heardAt,
    getLoop: () => loop,
    getLatency: latency,
    /** Seconds between a play() at `at` and its `from` being heard (0 pre-fed). */
    playDelay,
    /** The earliest context time a play, seek or speed change can start at. */
    earliest: () => ctx.currentTime + LEAD,
    getLoadError: () => loadError,
    /** The names of the song's stems that could not be read when it loaded, and so do not play. */
    missingStems: () => [...missing],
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
    debug: () => ({
      anchors: anchors.map((a) => ({ ...a })), queued: nodes.size, latency: latency(), stage: stage?.stage || null,
      prefed: prefed(), restartAt, lateRestarts, pending: !!pendingStart,
    }),
  };
}
