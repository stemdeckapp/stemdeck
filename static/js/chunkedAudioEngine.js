// Chunked audio engine for the mobile player.
//
// Fetches WAV stems in fixed-size windows via HTTP Range requests and chains
// AudioBufferSourceNodes back-to-back for gapless playback. Compared to the
// full-decode engine (audioEngine.js):
//   - First audio after ~7 MB download (one 10-second chunk per 4 stems on WiFi)
//     instead of waiting for the complete file
//   - Peak RAM ~28 MB vs ~420 MB for a 5-minute 4-stem track
//   - No track-length cap
//   - Same glitch-free behavior on Safari/WKWebView: AudioBufferSourceNode,
//     no streaming elements, no HTTP/1.1 connection-cap underruns
//
// The backend's FileResponse already handles Range requests natively (Starlette
// 1.3.x), so no server-side changes are needed.
//
// Graph: per-stem AudioBufferSourceNode -> GainNode -> fx slot (EQ, fxChain.js)
//        -> AnalyserNode -> pitch bus -> SoundTouchNode -> masterGain
//        -> master fx slot -> destination
// A lane's alternate source (its MIDI sound, addAltSource) is one more member
// of the lane with the same chain, fed by one source node per start.

const CHUNK_SEC = 5;      // seconds of audio per chunk
const LOOKAHEAD_SEC = 12; // schedule next chunk this far ahead of playhead
// Extra headroom folded into a count-in's lead so every count click lands
// safely in the future even after the small gap between scheduling the first
// chunk and handing the clicks to the audio clock. Mirrors audioEngine.js.
const COUNT_IN_MARGIN = 0.06;

// First probe covers the common case: a 44-byte canonical header, or one with a
// modest LIST/INFO block. Anything larger costs a second round trip rather than
// silently failing.
const HEADER_PROBE_BYTES = 1024;
// Chase the chunk table this far before declaring the file unreadable. Writers
// pad with JUNK for sector alignment (commonly 4 KB) or embed cover art, but a
// file that has not declared `data` within 1 MB is not one we can stream.
const HEADER_MAX_BYTES = 1 << 20;
const HEADER_MAX_ATTEMPTS = 5;

// ---------------------------------------------------------------------------
// WAV parsing
// ---------------------------------------------------------------------------

/**
 * Walk the RIFF chunk table looking for `fmt ` and `data`.
 *
 * The table is a linked list, so `data` can sit behind any amount of metadata:
 * a LIST/INFO block, or a JUNK chunk written for sector alignment. Parsing a
 * fixed prefix and giving up is what disabled playback outright on files whose
 * writer emitted more than the usual 44 bytes (#358), so running off the end of
 * the buffer is reported as "need more bytes" and not as a parse failure. Only
 * the caller knows whether more bytes can be had.
 *
 * @param {ArrayBuffer} buf   A prefix of the file, starting at byte 0.
 * @param {number} fileSize   Total file length if known, else 0.
 * @returns {{header:object}|{needBytes:number}|{invalid:true}}
 */
function _parseWavHeader(buf, fileSize = 0) {
  const view = new DataView(buf);
  const tag = (off) => String.fromCharCode(...new Uint8Array(buf, off, 4));

  if (buf.byteLength < 12) return { needBytes: 12 };
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return { invalid: true };

  let audioFormat = 1, channels = 2, sampleRate = 44100, bitsPerSample = 16;
  let dataOffset = -1, dataSize = 0;
  let sawFmt = false;

  let off = 12;
  for (;;) {
    if (off + 8 > buf.byteLength) return { needBytes: off + 8 };
    const id = tag(off);
    const size = view.getUint32(off + 4, true);

    if (id === "data") {
      dataOffset = off + 8;
      dataSize = size;
      break;
    }

    if (id === "fmt ") {
      if (off + 24 > buf.byteLength) return { needBytes: off + 24 };
      audioFormat   = view.getUint16(off + 8,  true);
      channels      = view.getUint16(off + 10, true);
      sampleRate    = view.getUint32(off + 12, true);
      bitsPerSample = view.getUint16(off + 22, true);
      // WAVE_FORMAT_EXTENSIBLE keeps the real format code in the first field of
      // the SubFormat GUID. Without reading it, a float32 extensible file parses
      // cleanly and then decodes to silence, because _pcmToAudioBuffer only
      // recognises 1 (PCM) and 3 (float).
      if (audioFormat === 0xfffe && size >= 40) {
        if (off + 34 > buf.byteLength) return { needBytes: off + 34 };
        audioFormat = view.getUint16(off + 32, true);
      }
      sawFmt = true;
    }

    const next = off + 8 + size + (size & 1); // chunks are word-aligned
    // A chunk that fails to advance, or that claims to run past the end of the
    // file, means the table is corrupt. Without this the caller's widening loop
    // would keep asking for bytes that will never resolve anything.
    if (next <= off) return { invalid: true };
    if (fileSize && next > fileSize) return { invalid: true };
    off = next;
  }

  if (!sawFmt || !channels || !sampleRate || !bitsPerSample) return { invalid: true };
  const bytesPerFrame = channels * (bitsPerSample >> 3);
  if (!bytesPerFrame) return { invalid: true };

  // Reject sample formats _pcmToAudioBuffer cannot turn into samples, rather
  // than accepting the file on the strength of a readable header. Measuring a
  // file we cannot decode is worse than rejecting it: every chunk comes back
  // empty, _scheduledTo never advances, and because an empty result is treated
  // as a transient failure and evicted from the cache, the scheduler re-fetches
  // the same range on every animation frame. Rejecting hands the file to the
  // full-decode fallback, whose decoder handles 24-bit and integer formats.
  if (!(bitsPerSample === 16 || (audioFormat === 3 && bitsPerSample === 32))) {
    return { invalid: true };
  }

  // `data` may declare a size the file does not actually have: 0 and 0xffffffff
  // are both used by writers that stream to a non-seekable target and never go
  // back to patch the length. Either would yield a nonsense duration, and a
  // duration of 0 reads downstream as "no usable audio". Trust the file length.
  const available = fileSize ? Math.max(0, fileSize - dataOffset) : 0;
  if (available && (dataSize === 0 || dataSize > available)) dataSize = available;

  return {
    header: {
      audioFormat, channels, sampleRate, bitsPerSample,
      dataOffset, dataSize, bytesPerFrame,
      duration: dataSize / (bytesPerFrame * sampleRate),
    },
  };
}

// Convert raw interleaved PCM bytes to an AudioBuffer.
// Fast paths for the common cases (stereo 16-bit, stereo float32).
function _pcmToAudioBuffer(ctx, pcmData, header) {
  const { channels, sampleRate, bitsPerSample, audioFormat } = header;
  const totalSamples = Math.floor(pcmData.byteLength / (channels * (bitsPerSample >> 3)));
  if (totalSamples === 0) return null;

  const ab = ctx.createBuffer(channels, totalSamples, sampleRate);

  if (bitsPerSample === 16) {
    const src = new Int16Array(pcmData);
    const scale = 1 / 32768;
    if (channels === 2) {
      const ch0 = ab.getChannelData(0);
      const ch1 = ab.getChannelData(1);
      for (let i = 0, j = 0; i < totalSamples; i++, j += 2) {
        ch0[i] = src[j] * scale;
        ch1[i] = src[j + 1] * scale;
      }
    } else {
      for (let ch = 0; ch < channels; ch++) {
        const out = ab.getChannelData(ch);
        for (let i = 0; i < totalSamples; i++) out[i] = src[i * channels + ch] * scale;
      }
    }
  } else if (audioFormat === 3 && bitsPerSample === 32) {
    const src = new Float32Array(pcmData);
    if (channels === 2) {
      const ch0 = ab.getChannelData(0);
      const ch1 = ab.getChannelData(1);
      for (let i = 0, j = 0; i < totalSamples; i++, j += 2) {
        ch0[i] = src[j];
        ch1[i] = src[j + 1];
      }
    } else {
      for (let ch = 0; ch < channels; ch++) {
        const out = ab.getChannelData(ch);
        for (let i = 0; i < totalSamples; i++) out[i] = src[i * channels + ch];
      }
    }
  } else {
    return null; // unsupported format
  }

  return ab;
}

// Read enough of the file to locate the `data` chunk, widening the request
// when the chunk table runs past what we asked for. Returns null when the file
// is not readable as a WAV, which the caller reports rather than swallows.
async function _fetchHeader(url) {
  let want = HEADER_PROBE_BYTES;
  let fileSize = 0;

  for (let attempt = 0; attempt < HEADER_MAX_ATTEMPTS; attempt++) {
    const res = await fetch(url, { headers: { Range: `bytes=0-${want - 1}` } });
    if (!res.ok && res.status !== 206) throw new Error(`header fetch ${res.status}`);

    // "bytes 0-1023/5242880" gives us the real length without a second request.
    const total = Number(/\/(\d+)\s*$/.exec(res.headers.get("Content-Range") || "")?.[1]);
    if (Number.isFinite(total) && total > 0) fileSize = total;

    const buf = await res.arrayBuffer();
    const out = _parseWavHeader(buf, fileSize);
    if (out.header) return out.header;
    if (out.invalid) return null;

    // A 200 means the server ignored Range and already sent the whole file, so
    // asking for a wider window cannot produce anything new.
    if (res.status === 200 || (fileSize && buf.byteLength >= fileSize)) return null;

    // Grow past what the table says it needs, geometrically, so a file with
    // several metadata chunks converges in a couple of round trips instead of
    // one per chunk.
    const next = Math.min(
      Math.max(out.needBytes, buf.byteLength * 4),
      HEADER_MAX_BYTES,
      fileSize || HEADER_MAX_BYTES,
    );
    if (next <= buf.byteLength) return null; // cannot grow; give up
    want = next;
  }
  return null;
}

// The WAV reading above, for DJ Mode's decks (dj/djDeckEngine.js), which
// stream the same files by the same Range requests.
export { _fetchHeader as fetchWavHeader, _pcmToAudioBuffer as pcmToAudioBuffer, CHUNK_SEC };

// ---------------------------------------------------------------------------
// Engine factory
// ---------------------------------------------------------------------------

/**
 * @param {{name:string,url:string,controlName?:string,pitched?:boolean}[]} stems
 * @param {{onTime?:(t:number)=>void, onEnded?:()=>void, context?:AudioContext}} opts
 */
import {
  INPUT_COUNT, ZERO_INPUT, clampPitch, effectivePitch, inputForPitch,
} from "./pitchBus.js";
import { createPlaybackContext } from "./audioContext.js";
import { wakeContext, createAudioWatchdog } from "./audioHealth.js";
import { createTickLoop } from "./tickLoop.js";
import { loadStretchWorklet, disposeStretchNode, pipelineLatencySeconds as stretchLatency, sourceRate } from "./tempoStage.js";
import { createEngineFx, engineFxApi } from "./fxChain.js";
import { reachedEnd } from "./playbackEnd.js";
import { altSourceStart, laneSourceMode, sourceOn } from "./altSource.js";
import { scheduleDip } from "./laneDip.js";

export function createChunkedAudioEngine(stems, { onTime, onEnded, onAudioStalled, context } = {}) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = context || createPlaybackContext(AC);
  const ownsCtx = !context;
  const master = ctx.createGain();
  // One bus per semitone the worklet offers. A lane's transpose is expressed
  // as which bus it is connected to, so several lanes can sit in different
  // keys at once while still sharing the worklet's single tempo stage.
  const buses = Array.from({ length: INPUT_COUNT }, () => ctx.createGain());
  // How many lanes sit on each bus. A pitch bus is wired into the worklet only
  // while this is non-zero; the unpitched bus is wired for good.
  //
  // The processor decides whether a semitone is in use by whether its input has
  // any channels, and takes its bypass path (a straight copy) only when none
  // do. Wiring every bus up front defeated that: a bus with nothing playing
  // into it still arrives as one channel of silence in Chrome, so the processor
  // built a pitch chain for all twelve semitones and ran WSOLA, the anti-alias
  // cascade and the resampler on silence for the whole track, at zero transpose
  // (#576).
  //
  // The windows are set in milliseconds, so the wasted work per second of audio
  // scales with the AudioContext's rate, which follows the system output device.
  // Measured offline, seven stems, no transpose: 0.2% of real time with only
  // the unpitched input wired against 17.8% with all thirteen at 44.1 kHz, 0.8%
  // against 78% at 96 kHz, and over real time at 192 kHz. That is the crackle
  // on a laptop and the silence at 192 kHz in #575. Connecting a bus only while
  // a lane is on it hands the processor the empty input its contract describes.
  const busLanes = new Array(INPUT_COUNT).fill(0);
  // Effects: a slot per stem between its gain and its analyser, and the
  // master slot between master and the destination (fxChain.js). Declared
  // before the stem loop, which attaches each stem's slot.
  //
  // The map also holds each lane's alternate source (addAltSource): an
  // in-memory buffer as long as the song (a MIDI rendering), with `alt` set,
  // no url and no header, its controlName the lane's. Being a member like the
  // stems is what gives it the lane's volume, mute, solo, EQ, effects chain
  // and key. The chunk fetch and scheduling skip it; it has one source node
  // per start, put on the chunks' clock by _startAlt.
  const stemMap = new Map();
  // Which of a lane's two sources sound (setLaneSource): "stem", "alt" or
  // "both", by controlName; a member's `srcOn` is 1 or 0 from it, and its
  // gain is its lane level times that (_levelOf). Same as audioEngine.js.
  const laneSource = new Map();
  const _srcOnFor = (controlName, alt) => sourceOn(laneSource.get(controlName), alt);
  const _levelOf = (s) => s.level * s.srcOn;
  // The effects chain of a lane (Advanced mode only) goes between its chunk
  // sources and its gain; a lane without one is wired exactly as before
  // (fx/chainHost.js).
  const fx = createEngineFx(ctx, (name) => [...stemMap.values()].filter((s) => s.controlName === name), {
    members: () => [...stemMap.values()],
    liveNodes: (s) => s.activeNodes,
    onLatencyChange: () => { _epoch++; },
  });
  master.connect(fx.masterInput);

  let stNode = null;
  let _playbackRate = 1.0;
  // Reported by the processor, because deriving it here would mean keeping a
  // copy of its buffering constants in sync by hand.
  let _workletLatencyFrames = 0;
  // Which tempo stage the processor is running, and its latency (#729).
  let _tempoStage = null;
  const _workletReady = (ctx.audioWorklet
    ? loadStretchWorklet(ctx.audioWorklet).then(() => {
        // Destroyed while the module loaded: no node, or nothing would close its port.
        if (destroyed) return;
        stNode = new AudioWorkletNode(ctx, 'soundtouch-processor', {
          numberOfInputs: INPUT_COUNT,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });
        stNode.port.onmessage = (event) => {
          const data = event?.data;
          if (data?.type === 'latency') _workletLatencyFrames = data.frames || 0;
          else if (data?.type === 'tempoStage') _tempoStage = data;
          else if (data?.type === 'tempoStageFailed') {
            console.warn('[tempoStage] Signalsmith core failed to start, keeping WSOLA:', data.message);
          }
        };
        // The worklet loads asynchronously, so anything set before it arrived
        // would otherwise be dropped. Re-apply the current value now.
        stNode.parameters.get('tempo').value = _playbackRate;
        stNode.parameters.get('feed').value = _feedRate();
        fx.setSourceScale(_feedRate());
        // Lanes were routed before the worklet arrived (see the stem loop
        // below), so wire whichever pitch buses they already occupy.
        buses[ZERO_INPUT].connect(stNode, 0, ZERO_INPUT);
        for (let k = 0; k < INPUT_COUNT; k++) {
          if (k !== ZERO_INPUT && busLanes[k] > 0) buses[k].connect(stNode, 0, k);
        }
        stNode.connect(master);
      }).catch((err) => {
        console.warn('[chunkedEngine] SoundTouch worklet failed, tape-effect fallback:', err);
        for (const bus of buses) bus.connect(master);
      })
    : Promise.resolve().then(() => {
        for (const bus of buses) bus.connect(master);
      }));

  // Declared ahead of the stem loop below, which routes each stem to its bus
  // as it is built and would otherwise read these before initialisation.
  let playing = false;
  let destroyed = false;
  // True once ready() has settled, either way. Before that there is no
  // duration and no chunk to start from; see _playWhenLoaded.
  let _loaded = false;
  // Which play() pressed before ready() is the live one. Bumped by each, so a
  // wait overtaken by a pause and a new play starts nothing.
  let _pendingSeq = 0;

  // Per-stem state: url, parsed WAV header, gain node, analyser (VU tap), and
  // currently playing nodes. Graph per stem: sources -> gain -> fx slot (EQ)
  // -> analyser -> pitch bus. The analyser sits post-gain and post-EQ so VU
  // meters reflect volume/mute/solo and the EQ.
  for (const s of stems) {
    if (!s?.url || s.visualOnly) continue;
    const pitchable = s.name !== "drums" && s.pitched !== false;
    const gain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const stem = {
      url: s.url,
      header: null,
      gain,
      analyser,
      activeNodes: [],
      name: s.name,
      controlName: s.controlName || s.name,
      pitchable,
      pitched: pitchable,
      pitch: 0,
      bus: null,
      level: 1,
      fx: null,
      alt: false,
      srcOn: 1,
    };
    stemMap.set(s.name, stem);
    fx.attachSource(stem, gain, analyser);
    routeStem(stem, true);
  }

  let _duration = 0;
  // `_tick` is a hoisted function declaration below. It is the only caller of
  // _maybeSchedule(), so this loop stopping means chunk scheduling stops: the
  // LOOKAHEAD_SEC already queued plays out and then the track goes silent with
  // no error. requestAnimationFrame does exactly that to a hidden tab, which is
  // the whole of #600. See tickLoop.js.
  const tickLoop = createTickLoop(_tick);

  // A backgrounded tab can have its context suspended out from under it. Ask
  // for it back whenever that happens mid-playback. Named so destroy() can take
  // the listener off again: a caller-supplied context (the mobile UI passes
  // one) outlives this engine and would otherwise collect one dead listener per
  // track the user opens.
  const onCtxStateChange = () => {
    if (playing) wakeContext(ctx);
  };
  ctx.addEventListener("statechange", onCtxStateChange);
  // See audioEngine.js: the playhead runs on ctx.currentTime (#1379).
  const watchdog = createAudioWatchdog(ctx, (why) => onAudioStalled?.(why));

  // Why ready() resolved false, as an i18n key (see audioEngine.js). Read via
  // getLoadError() by the caller that decides what to put on screen.
  let _loadError = null;

  // Playback clock: getCurrentTime = ctx.currentTime - _startCtxTime + _startOffset
  let _startCtxTime = 0;
  let _startOffset = 0;
  // _scheduledTo: track position (seconds) up to which AudioBufferSourceNodes
  // have already been scheduled. Always sits at a chunk boundary after play().
  let _scheduledTo = 0;
  // True once the first AudioBufferSourceNode is actually queued; guards
  // getCurrentTime() from advancing during an async chunk fetch.
  let _audioStarted = false;
  let _filling = false; // prevents concurrent _scheduleNext() calls
  // Bumped whenever the media-time -> ctx-time mapping changes (start, seek,
  // loop jump, rate change, pause), so the metronome knows its queued clicks
  // are stale. See sourceTimeToCtxTime below.
  let _epoch = 0;
  let loop = { enabled: false, start: 0, end: 0 };
  // Chunk index that must survive cache eviction while looping (the loop-start
  // chunk), so every pass around the loop replays from cache with no refetch.
  const _loopPinChunk = () =>
    (loop.enabled && loop.end > loop.start) ? Math.floor(loop.start / CHUNK_SEC) : -1;

  // Chunk cache: chunkIdx -> { promise: Promise<Map>, result: Map|null }
  // result is set synchronously once the promise resolves so play() can
  // schedule chunk 0 without an async await after ready() completes.
  const _cache = new Map();

  const _anyLaneTransposed = () => {
    for (const stem of stemMap.values()) {
      if (effectivePitch(stem.name, stem.pitch, stem.pitchable) !== 0) return true;
    }
    return false;
  };
  const _pipelineLatencySeconds = () => {
    if (!stNode) return 0;
    return stretchLatency({
      workletFrames: _workletLatencyFrames,
      stage: _tempoStage,
      rate: _playbackRate,
      transposed: _anyLaneTransposed(),
      sampleRate: ctx.sampleRate,
    });
  };

  // Ducking either side of a bus change (laneDip.js). Both buses are delayed
  // by the same amount, so a dip scheduled at the source lands at the output
  // as one short dip rather than as a click from splicing two different keys
  // together.

  // A lane arriving on, or leaving, a bus. Only the first arrival and the last
  // departure touch the worklet: the bus is wired in while occupied and taken
  // out again once empty, so the processor sees exactly the inputs that carry a
  // lane. The unpitched bus stays wired whatever its count, because the click is
  // scheduled onto it directly. In the tape-effect fallback there is no worklet
  // and every bus already feeds master, so there is nothing to do.
  //
  // Arrival is announced before the lane connects, so a bus is live in the
  // worklet by the time anything reaches it, and a lane never lands on a bus
  // that leads nowhere. A chain whose input goes empty is fed silence and kept
  // for CHAIN_LINGER_BLOCKS by the processor, which is how its tail drains.
  function _laneArriving(bus) {
    const k = buses.indexOf(bus);
    if (busLanes[k]++ === 0 && k !== ZERO_INPUT && stNode) buses[k].connect(stNode, 0, k);
  }
  function _laneLeft(bus) {
    if (!bus) return;
    const k = buses.indexOf(bus);
    if (--busLanes[k] === 0 && k !== ZERO_INPUT && stNode) {
      try { buses[k].disconnect(stNode, 0, k); } catch { /* worklet already gone */ }
    }
  }

  /** Connect a stem to the bus for its current transpose. */
  function routeStem(stem, immediate = false) {
    const target = buses[inputForPitch(effectivePitch(stem.name, stem.pitch, stem.pitchable))];
    if (stem.bus === target) return;
    const swap = () => {
      if (destroyed) return;
      const previous = stem.bus;
      _laneArriving(target);
      try { stem.analyser.disconnect(); } catch { /* was not connected yet */ }
      stem.analyser.connect(target);
      stem.bus = target;
      _laneLeft(previous);
    };
    if (immediate || !playing) { swap(); return; }
    // On the stem's dip node, not its gain: a volume, mute or Sound change
    // inside the dip is then not undone by it.
    setTimeout(swap, scheduleDip(stem.dip.gain, ctx.currentTime) * 1000);
  }

  function _getCurrentTime() {
    if (!playing || !_audioStarted) return _startOffset;
    // Clamped to >= _startOffset: during a count-in the first chunk is
    // scheduled at a future ctx time (_startCtxTime > ctx.currentTime), which
    // would otherwise read as negative before the audio actually starts.
    return Math.max(
      _startOffset,
      Math.min(
        Math.max(0, ctx.currentTime - _startCtxTime - _pipelineLatencySeconds())
          * _playbackRate + _startOffset,
        _duration,
      ),
    );
  }

  // How fast the worklet is fed (its `feed`, tempoStage.sourceRate): 1 at 1x
  // and below, the rate above it, and how many times faster than it sounds
  // the song runs through the lanes' effects (fx.setSourceScale). Without a
  // worklet nothing is stretched, so nothing is scaled. A declaration, as the
  // worklet's load reads it.
  function _feedRate() {
    return stNode ? sourceRate(_playbackRate) : 1;
  }

  // Rate at which source nodes consume their buffers: _feedRate whenever
  // SoundTouch is doing the stretching, _playbackRate in the tape-effect
  // fallback. _scheduleNext, _startNode and the count-in lead all use it.
  const _srcRate = () => (stNode ? _feedRate() : _playbackRate);

  // Inverse of the chunk scheduling: the AudioContext time at which media time
  // `t` enters the graph. A click scheduled here shares a sample frame with the
  // stems. The click uses the unpitched input and shares the worklet's tempo
  // stage with the combined audio.
  const sourceTimeToCtxTime = (t) => _startCtxTime + (t - _startOffset) / _srcRate();

  // True inverse of the above -- see the matching note in audioEngine.js. The
  // metronome anchors its cursor here rather than on _getCurrentTime, which
  // reports the output playhead for the UI.
  const ctxTimeToSourceTime = (c) => _startOffset + (c - _startCtxTime) * _srcRate();

  // --- fetch helpers ---

  async function _fetchPcm(stem, chunkIdx) {
    const { url, header } = stem;
    const { dataOffset, dataSize, bytesPerFrame, sampleRate } = header;
    const chunkBytes = Math.floor(CHUNK_SEC * sampleRate) * bytesPerFrame;
    const byteStart = dataOffset + chunkIdx * chunkBytes;
    if (byteStart >= dataOffset + dataSize) return null; // past end of file
    const byteEnd = Math.min(byteStart + chunkBytes, dataOffset + dataSize) - 1;
    const res = await fetch(url, { headers: { Range: `bytes=${byteStart}-${byteEnd}` } });
    if (!res.ok && res.status !== 206) throw new Error(`Range fetch ${res.status}`);
    return res.arrayBuffer();
  }

  // Returns a Promise<Map<name, AudioBuffer>>. Deduplicates: if a fetch for
  // chunkIdx is already in flight, returns the same promise.
  function _fetchChunk(chunkIdx) {
    const hit = _cache.get(chunkIdx);
    if (hit) return hit.promise;

    const entry = { promise: null, result: null };
    entry.promise = (async () => {
      const pairs = await Promise.all(
        [...stemMap.entries()]
          .filter(([, s]) => !s.alt && s.header)
          .map(async ([name, stem]) => {
            try {
              const pcm = await _fetchPcm(stem, chunkIdx);
              if (!pcm) return [name, null];
              return [name, _pcmToAudioBuffer(ctx, pcm, stem.header)];
            } catch (e) {
              console.warn(`[chunked] chunk ${chunkIdx} stem ${name}:`, e);
              return [name, null];
            }
          })
      );
      const map = new Map(pairs.filter(([, b]) => b));
      entry.result = map;
      // Keep at most the previous chunk + current in cache to bound memory.
      // The loop-start chunk is pinned so loop passes replay from cache.
      const pin = _loopPinChunk();
      for (const k of _cache.keys()) {
        if (k < chunkIdx - 1 && k !== pin) _cache.delete(k);
      }
      // An all-stems-empty result means every fetch failed (e.g. a transient
      // network drop) — drop the entry so a later scheduler pass retries
      // instead of caching permanent silence. Past-EOF chunks are never
      // re-requested: _maybeSchedule stops at duration.
      if (map.size === 0) _cache.delete(chunkIdx);
      return map;
    })();

    _cache.set(chunkIdx, entry);
    return entry.promise;
  }

  // --- node lifecycle ---

  function _stopNodes() {
    for (const stem of stemMap.values()) {
      for (const node of stem.activeNodes) {
        try { node.stop(); } catch { /* already stopped */ }
        try { node.disconnect(); } catch { /* noop */ }
      }
      stem.activeNodes = [];
    }
  }

  function _resetProcessor() {
    try { stNode?.port?.postMessage({ type: "reset" }); } catch { /* processor is gone */ }
  }

  // A source node of `member`, connected and started: kept in its
  // activeNodes (what _stopNodes stops and an effects chain rewires) until
  // it ends.
  function _startNode(member, buffer, when, offset) {
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    // Above 1x, or the tape-effect fallback (_srcRate).
    const rate = _srcRate();
    if (rate !== 1) node.playbackRate.value = rate;
    node.connect(fx.sourceInput(member));
    node.start(when, offset);
    member.activeNodes.push(node);
    // A played node lets go of itself, and so of its five second buffer.
    // The list was only emptied by pause, seek and destroy, so one buffer
    // per stem stayed alive for every chunk played since Play: 2.1 MB/s on
    // a six stem song, 1.3 GB over ten minutes, all of it freed at once on
    // Stop. Stopped nodes end too; by then _stopNodes has emptied the list.
    node.onended = () => {
      const i = member.activeNodes.indexOf(node);
      if (i >= 0) member.activeNodes.splice(i, 1);
      try { node.disconnect(); } catch { /* already disconnected */ }
    };
    return node;
  }

  // Schedule all stems' AudioBufferSourceNodes to start at `when` (AudioContext
  // time), beginning `startSecs` into each buffer. Returns the duration of audio
  // that will play (max over stems of buffer.duration - startSecs).
  function _scheduleChunk(buffers, when, startSecs) {
    let playDur = 0;
    for (const [name, stem] of stemMap) {
      if (stem.alt) continue;
      const buf = buffers.get(name);
      if (!buf) continue;
      const offset = Math.max(0, Math.min(startSecs, buf.duration - 0.001));
      _startNode(stem, buf, when, offset);
      playDur = Math.max(playDur, buf.duration - offset);
    }
    return playDur;
  }

  // Start a lane's alternate source on the chunks' clock (altSource.js): at
  // a start, at _startCtxTime and _startOffset in, as the first chunk is;
  // joining a running playback (`join`), just ahead of now at the place the
  // chunks will have reached. One node runs the whole buffer, so nothing
  // more is scheduled for it until the next start: a pause, a seek, a loop
  // jump and a speed change all stop every node and start again (play()).
  function _startAlt(member, join) {
    const at = altSourceStart({
      startCtxTime: _startCtxTime,
      startOffset: _startOffset,
      srcRate: _srcRate(),
      ctxNow: ctx.currentTime,
      bufferDuration: member.buffer.duration,
      join,
    });
    if (at) _startNode(member, member.buffer, at.when, at.offset);
  }

  // --- lookahead scheduler ---

  async function _scheduleNext() {
    const chunkIdx = Math.floor(_scheduledTo / CHUNK_SEC);
    _fetchChunk(chunkIdx + 1); // fire-and-forget pre-fetch of the chunk after

    // Use the synchronous result if already decoded, otherwise await.
    const hit = _cache.get(chunkIdx);
    const buffers = hit?.result ?? await _fetchChunk(chunkIdx);
    if (!playing || destroyed) return;
    if (!buffers || buffers.size === 0) return; // past end; tick() handles onEnded

    // Sources play at _srcRate, so wall-clock time = audio seconds / _srcRate:
    // 1 with SoundTouch at 1x and below, the rate above it (the worklet is fed
    // what it consumes) and in the tape-effect fallback.
    const playFactor = _srcRate();
    const idealWhen = _startCtxTime + (_scheduledTo - _startOffset) / playFactor;
    const when = Math.max(idealWhen, ctx.currentTime + 0.01);
    // If we're late (slow network), skip the audio portion that already "passed".
    const firstBuf = buffers.values().next().value;
    const maxSkip = firstBuf ? Math.max(0, firstBuf.duration - 0.001) : 0;
    const bufOffset = Math.min(Math.max(0, when - idealWhen) * playFactor, maxSkip);

    const dur = _scheduleChunk(buffers, when, bufOffset);
    _scheduledTo += bufOffset + dur; // always advances by ~CHUNK_SEC
  }

  function _maybeSchedule() {
    if (_filling || !playing || destroyed) return;
    // While looping, don't schedule past loop.end — _tick jumps back to
    // loop.start when the playhead crosses it (bounded by one rAF frame).
    const limit = (loop.enabled && loop.end > loop.start) ? loop.end : _duration;
    if (_scheduledTo >= limit) return;
    // Measured against the sources, not the output playhead. With SoundTouch
    // stretching, sources play at 1x and the worklet buffers the surplus, so
    // below 1x the output playhead falls behind what the sources have used up.
    // Gating on it overstated the margin by (1 - rate) seconds every second
    // until the sources ran dry and the next chunk landed late and skipped
    // (#722). In the tape-effect fallback the two clocks agree.
    if (_scheduledTo - ctxTimeToSourceTime(ctx.currentTime) < LOOKAHEAD_SEC) {
      _filling = true;
      _scheduleNext().finally(() => { _filling = false; });
    }
  }

  function _tick() {
    if (!playing) return;
    watchdog.check();
    const t = _getCurrentTime();
    if (loop.enabled && loop.end > loop.start) {
      // Warm the loop-start chunk while approaching the end so the jump back
      // schedules from cache instead of paying a fetch (deduped by _cache and
      // pinned against eviction while the loop stays active).
      if (loop.end - t < LOOKAHEAD_SEC) _fetchChunk(_loopPinChunk());
      if (t >= loop.end) {
        seek(loop.start); // re-arms playback + tick from the loop start
        return;
      }
    }
    if (reachedEnd(t, _duration)) {
      playing = false;
      _audioStarted = false;
      _startOffset = _duration;
      tickLoop.cancel();
      onTime?.(_duration);
      onEnded?.();
      return;
    }
    if (!(_duration > 0)) {
      // No known length: no end to report and nothing to schedule against.
      // Stop rather than tick on every frame. play() waits for ready(), so
      // this is a guard, not a path.
      playing = false;
      _audioStarted = false;
      tickLoop.cancel();
      return;
    }
    _maybeSchedule();
    onTime?.(t);
    tickLoop.schedule();
  }

  // --- public API ---

  // `leadIn` (source seconds, default 0) delays the moment the stems begin so
  // a count-in can sound in the gap first -- see audioEngine.js's play() for
  // the full contract. Only takes effect on the common cached-chunk-0 path
  // (see the sync/async branch below); by the time count-in can even be
  // armed the track has been loaded long enough that chunk 0 is virtually
  // always already cached.
  //
  // That last assumption held for the first play and not after it. Chunks
  // behind the playhead are evicted, so Stop and play again goes back to a
  // chunk that is gone and takes the fetch path, where the mapping is only
  // set once the fetch lands. The count-in was being scheduled straight after
  // play() returned, against the previous start's mapping, which put every
  // click in the past, and Web Audio drops those silently (#655).
  //
  // So play() resolves true once sourceTimeToCtxTime describes this start,
  // and false if the start was abandoned (paused first, or the fetch failed).
  // The count-in waits for it, and a count-in lead is honoured on either path.
  function play(leadIn = 0) {
    if (playing || destroyed) return Promise.resolve(false);
    wakeContext(ctx);
    if (!_loaded) return _playWhenLoaded(leadIn);
    // Play from the end starts again from the top, as the buffered engine's
    // play() does. The transport places a count-in on that assumption; without
    // this the count-in led into 0 while the audio started at the end.
    if (_startOffset >= _duration) {
      _startOffset = 0;
      _scheduledTo = 0;
    }
    playing = true;

    const chunkIdx = Math.floor(_startOffset / CHUNK_SEC);
    const offsetWithin = _startOffset - chunkIdx * CHUNK_SEC;
    const countInLead = leadIn > 0 ? leadIn / _srcRate() + COUNT_IN_MARGIN : 0;

    // `lead` = scheduling safety margin. The cached (sync) path uses 10 ms —
    // tight enough that loop jumps are near-seamless — while the async path
    // keeps 50 ms headroom since a fetch/decode just finished. A count-in's
    // lead overrides either when it asks for more room than that.
    const startWith = (buffers, lead) => {
      if (!playing || destroyed) return false;
      _resetProcessor();
      const when = ctx.currentTime + Math.max(lead, countInLead);
      _startCtxTime = when;
      const dur = _scheduleChunk(buffers, when, offsetWithin);
      _scheduledTo = _startOffset + dur;
      // Each lane's alternate source starts in the same frame as the chunk.
      for (const member of stemMap.values()) if (member.alt) _startAlt(member, false);
      _audioStarted = true;
      _epoch++; // mapping is valid from here; see isClockReady
      fx.transportStart(_startOffset, when);
      _fetchChunk(chunkIdx + 1); // pre-fetch next chunk
      tickLoop.schedule();
      return true;
    };

    // chunk 0 is pre-decoded during ready(), so the sync path is the hot path.
    const hit = _cache.get(chunkIdx);
    if (hit?.result) {
      return Promise.resolve(startWith(hit.result, 0.01));
    }
    return _fetchChunk(chunkIdx)
      .then((buffers) => startWith(buffers, 0.05))
      .catch((e) => {
        console.warn("[chunked] play fetch failed:", e);
        playing = false;
        _audioStarted = false;
        return false;
      });
  }

  // Play pressed before ready() has settled. The transport shows the song's
  // length from its peaks before the headers are read, so Play works in that
  // window, and starting then ran one tick at position 0 of a 0 second track:
  // its end. Nothing played and onEnded fired, which in Karaoke moved the
  // queue on. Instead the start waits for ready() and then goes the usual way,
  // under the contract above: true once started, false if abandoned.
  //
  // `playing` is set meanwhile, as it already is while a first chunk is
  // fetched, so the button shows Play pressed and a second press pauses. A
  // pause, a seek (which plays again with a new wait) or destroy() leaves
  // this wait stale, and a stale wait starts nothing. A song change destroys
  // the engine, so a wait can never start the previous song.
  function _playWhenLoaded(leadIn) {
    playing = true;
    const seq = ++_pendingSeq;
    const settle = (ok) => {
      if (seq !== _pendingSeq || !playing || destroyed) return false;
      playing = false;
      return ok ? play(leadIn) : false;
    };
    return ready.then(settle, () => settle(false));
  }

  function pause() {
    if (!playing) return;
    _startOffset = _getCurrentTime();
    _stopNodes();
    _resetProcessor();
    playing = false;
    _audioStarted = false;
    _epoch++;
    _scheduledTo = _startOffset;
    tickLoop.cancel();
    // The chains' tails ring on after a stop (report D7).
    fx.transportStop(_startOffset);
  }

  function seek(t) {
    // Before ready() the length is not known, so the position is kept as asked
    // and clamped once it is. Clamping to 0 there lost a Play's snap to the
    // loop start, and any seek made while the stems loaded.
    const clamped = Math.max(0, _loaded ? Math.min(t, _duration || 0) : t);
    // An echo of the old place never plays over the new one.
    fx.transportSeek(clamped);
    const wasPlaying = playing;
    if (wasPlaying) {
      _stopNodes();
      playing = false;
      _audioStarted = false;
      tickLoop.cancel();
    }
    _resetProcessor();
    _startOffset = clamped;
    _scheduledTo = clamped;
    _epoch++;
    // Evict cache for chunks before the new position (except the pinned
    // loop-start chunk — a loop jump seeks backward *to* that chunk).
    const newIdx = Math.floor(clamped / CHUNK_SEC);
    const pin = _loopPinChunk();
    for (const k of _cache.keys()) {
      if (k < newIdx && k !== pin) _cache.delete(k);
    }
    onTime?.(clamped);
    if (wasPlaying) play();
  }

  // --- a lane's alternate source ---

  /**
   * A second source for lane `controlName`, with audioEngine.js's contract:
   * `buffer` (a MIDI rendering, as long as the song) plays in step with the
   * stem chunks through the lane's own gain, effects, EQ, pitch bus and the
   * tempo stage. It replaces the lane's earlier one, sounds only while
   * setLaneSource says so, and never changes the song's length. Joins a
   * running playback at the place the chunks have reached. False when the
   * lane has no readable stem to follow.
   */
  function addAltSource(controlName, buffer) {
    if (destroyed || !buffer) return false;
    const lead = [...stemMap.values()].find((s) => !s.alt && s.header && s.controlName === controlName);
    if (!lead) return false;
    removeAltSource(controlName);
    const gain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const member = {
      url: null,
      header: null,
      buffer,
      gain,
      analyser,
      activeNodes: [],
      name: `${controlName}::alt`,
      controlName,
      pitchable: lead.pitchable,
      pitched: lead.pitched,
      pitch: lead.pitch,
      bus: null,
      level: lead.level,
      fx: null,
      alt: true,
      srcOn: _srcOnFor(controlName, true),
    };
    gain.gain.value = _levelOf(member);
    stemMap.set(member.name, member);
    fx.attachSource(member, gain, analyser);
    routeStem(member, true);
    // While the first chunk is still being fetched, play()'s start puts it
    // in with the chunk.
    if (playing && _audioStarted) _startAlt(member, true);
    return true;
  }

  // Stop an alternate source and take it out of the graph and the map.
  function _dropAlt(member) {
    for (const node of member.activeNodes) {
      try { node.stop(); } catch { /* already stopped */ }
      try { node.disconnect(); } catch { /* noop */ }
    }
    member.activeNodes = [];
    // Its effects chain, if the lane has one (fx/chainHost.js), goes with it.
    try { member.chainHost?.dispose(); } catch { /* already gone */ }
    member.chainHost = null;
    try { member.gain.disconnect(); } catch { /* noop */ }
    try { member.dip?.disconnect(); } catch { /* noop */ }
    // Its EQ slot, with any EQ branch still fading out on a timer.
    try { member.fx?.dispose(); } catch { /* noop */ }
    member.fx = null;
    try { member.analyser.disconnect(); } catch { /* noop */ }
    _laneLeft(member.bus);
    member.bus = null;
    member.buffer = null;
    stemMap.delete(member.name);
  }

  /** Take lane `controlName`'s alternate source out of the graph. */
  function removeAltSource(controlName) {
    for (const member of [...stemMap.values()]) {
      if (member.alt && member.controlName === controlName) _dropAlt(member);
    }
  }

  /**
   * Which source lane `controlName` sounds: "stem" (the default), "alt" or
   * "both". A short ramp, so a switch while playing does not click. The stem
   * keeps streaming while it is off, so switching back is instant.
   */
  function setLaneSource(controlName, mode) {
    laneSource.set(controlName, laneSourceMode(mode));
    for (const member of stemMap.values()) {
      if (member.controlName !== controlName) continue;
      member.srcOn = _srcOnFor(controlName, member.alt);
      member.gain.gain.setTargetAtTime(_levelOf(member), ctx.currentTime, 0.01);
    }
  }

  // Initialize: fetch all WAV headers in parallel and load the SoundTouch worklet.
  // Chunk 0 is kicked off in the background so ready() resolves quickly (headers
  // only, ~6 x 1 KB) instead of blocking on the full first-chunk download (~5 MB).
  // play() handles the case where chunk 0 is not yet cached.
  const ready = (async () => {
    // Set before the result is handed on, so a play() waiting on it
    // (_playWhenLoaded) takes the loaded path.
    try {
      return await _load();
    } finally {
      _loaded = true;
    }
  })();

  async function _load() {
    if (!stemMap.size) {
      _loadError = "player.loadError.noStems";
      return false;
    }

    // Counted so the failure can name a cause. "Could not download" and "could
    // not read" send the user somewhere completely different, and until #359
    // both arrived as the same silent console warning.
    let unreachable = 0;
    let unreadable = 0;

    await Promise.all([
      _workletReady,
      ...[...stemMap.entries()].map(async ([name, stem]) => {
        try {
          stem.header = await _fetchHeader(stem.url);
          if (!stem.header) {
            unreadable++;
            console.warn(`[chunked] unreadable WAV header for stem "${name}"`);
          }
        } catch (e) {
          unreachable++;
          console.warn(`[chunked] header fetch failed for stem "${name}":`, e);
        }
      }),
    ]);

    for (const stem of stemMap.values()) {
      if (stem.header) _duration = Math.max(_duration, stem.header.duration);
    }
    if (!_duration) {
      _loadError = unreadable
        ? "player.loadError.undecodable"
        : unreachable
          ? "player.loadError.unreachable"
          : "player.loadError.noAudio";
      return false;
    }

    // A seek made while loading kept its position unclamped (see seek).
    if (_startOffset > _duration) _startOffset = _scheduledTo = _duration;

    // Kick off chunk 0 and 1 in the background; play() picks up the cached result.
    _fetchChunk(0);
    _fetchChunk(1);
    return true;
  }

  return {
    ready,
    getLoadError: () => _loadError,
    play,
    pause,
    seek,
    setTime: seek,
    isPlaying: () => playing,
    // This engine honours play(leadIn) for a count-in (see play() above); the
    // transport checks this before scheduling one.
    supportsCountIn: true,
    getCurrentTime: _getCurrentTime,
    getDuration: () => _duration,
    setLoop: (enabled, start, end) => { loop = { enabled, start, end }; },
    setGain(name, v) {
      for (const stem of stemMap.values()) {
        if (stem.controlName === name) {
          stem.level = Math.max(0, v);
          stem.gain.gain.setTargetAtTime(_levelOf(stem), ctx.currentTime, 0.01);
        }
      }
    },
    // A lane's alternate source (the MIDI of a lane, laneMidiPlay.js), with
    // the contract of audioEngine.js's.
    supportsAltSource: true,
    addAltSource,
    removeAltSource,
    setLaneSource,
    setMasterGain(v) {
      master.gain.setTargetAtTime(Math.max(0, v), ctx.currentTime, 0.01);
    },
    // The click shares the unpitched input with drums while still using the
    // common tempo stage and master gain. It joins after the lanes, so it is
    // put as late as the effects chains' lane alignment puts them (0 without
    // a chain that has latency).
    sourceTimeToCtxTime: (t) => sourceTimeToCtxTime(t) + fx.chainLatency(),
    ctxTimeToSourceTime: (c) => ctxTimeToSourceTime(c - fx.chainLatency()),
    getScheduleEpoch: () => _epoch,
    // A take recording into this engine stops when it goes (takeRecorder.js).
    isDestroyed: () => destroyed,
    // `playing` flips before the async chunk fetch resolves, so the clock is
    // only trustworthy once _audioStarted is set.
    isClockReady: () => playing && _audioStarted,
    // Same contract as audioEngine.getOutputMapping: the inputs of
    // _getCurrentTime, frozen at one instant, for placing recorded frames,
    // with the live master's look-ahead (audioEngine.js says why).
    getOutputMapping: () => ({
      startCtxTime: _startCtxTime,
      startOffset: _startOffset,
      rate: _playbackRate,
      pipelineLatencySeconds: _pipelineLatencySeconds() + fx.masterFxLatency() + fx.chainLatency(),
      epoch: _epoch,
      playing: playing && _audioStarted,
    }),
    getMasterNode: () => buses[ZERO_INPUT],
    /**
     * Put one mixer lane in a given key.
     *
     * Nothing seeks and nothing is flushed. Every bus is delayed by the same
     * amount, so the lane's old bus plays out the couple of hundred
     * milliseconds it has already buffered while its new bus, primed with
     * exactly that much silence, takes over at the instant the old one runs
     * dry. The handover is a duck, not a gap.
     */
    setStemPitch(name, semitones) {
      if (!stNode) return false;
      const next = clampPitch(semitones);
      let found = false;
      for (const stem of stemMap.values()) {
        if (stem.controlName !== name) continue;
        found = true;
        if (stem.pitch === next) continue;
        stem.pitch = next;
        routeStem(stem);
      }
      return found;
    },
    getStemPitch(name) {
      for (const stem of stemMap.values()) {
        if (stem.controlName === name) return stem.pitch;
      }
      return 0;
    },
    /** False for lanes that must never be resampled, so the UI can say so. */
    isStemPitchable(name) {
      for (const stem of stemMap.values()) {
        if (stem.controlName === name) return stem.pitchable;
      }
      return false;
    },
    supportsPitchShift: () => !!stNode,
    setPlaybackRate(rate) {
      const t = _getCurrentTime(); // capture before updating rate
      _playbackRate = rate;
      if (stNode) {
        stNode.parameters.get('tempo').value = rate;
        stNode.parameters.get('feed').value = _feedRate();
        // Before the sources restart, so they start into effects already set
        // for the speed they are read at. seek() flushes the chains too.
        fx.setSourceScale(_feedRate());
        if (playing) seek(t);
        else {
          _resetProcessor();
          _epoch++;
        }
      } else if (playing) {
        // Tape-effect fallback: seek to current position so new source nodes
        // are created with the updated playbackRate and scheduling math resets.
        seek(t);
      } else {
        _epoch++;
      }
    },
    getAnalysers: (name) => [...stemMap.values()]
      .filter((stem) => stem.controlName === name)
      .map((stem) => stem.analyser),
    getAnalyser: (name) => [...stemMap.values()]
      .find((stem) => stem.controlName === name)?.analyser ?? null,
    getBuffers: () => new Map(),
    ...engineFxApi(fx),
    destroy() {
      destroyed = true;
      if (playing) pause();
      else _resetProcessor();
      // pause() already cancelled the loop, but only on the playing path, and
      // cancel is not what teardown needs anyway: a loop left registered keeps
      // its closure reachable, and that closure holds every decoded chunk.
      tickLoop.dispose();
      ctx.removeEventListener("statechange", onCtxStateChange);
      // The alternate sources' nodes and buffers go while the worklet is
      // still there to leave: a caller-supplied context outlives this engine.
      for (const member of [...stemMap.values()]) if (member.alt) _dropAlt(member);
      // The node stops before its context closes (tempoStage.js): an active
      // processor keeps the node, the closed context and this engine alive.
      const node = stNode;
      stNode = null;
      fx.dispose();
      disposeStretchNode(node, ctx, ownsCtx);
      _cache.clear();
      stemMap.clear();
      laneSource.clear();
    },
    audioContext: ctx,
  };
}
