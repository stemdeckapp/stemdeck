// Web Audio decode-and-mix playback engine.
//
// Safari/WKWebView goes choppy when playing N streaming <audio> elements (one per
// stem) over HTTP/1.1: the 6-connection-per-origin cap + small media buffers + the
// multitrack's per-element currentTime nudging cause underruns. This engine instead
// decodes each active stem once into an AudioBuffer and plays them all from a single
// AudioContext clock — sample-accurate, zero streaming connections during playback,
// no drift. Works identically on WKWebView, Safari, and Chrome.
//
// Graph:  per-stem AudioBufferSourceNode -> GainNode (vol/mute/solo) -> fx slot (EQ, fxChain.js)
//          -> AnalyserNode (VU) -> pitch bus -> SoundTouchNode -> masterGain -> master fx slot
//          -> destination
//
// Used behind a feature flag (see player.js) so it can be A/B'd against the legacy
// streaming path before cutover.

const AudioCtx = window.AudioContext || window.webkitAudioContext;

/**
 * @param {{name:string,url:string,controlName?:string,pitched?:boolean,visualOnly?:boolean}[]} stems
 * @param {{onTime?:(t:number)=>void, onEnded?:()=>void}} cbs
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
import { stemFetchUrl } from "./stemDecode.js";

export function createAudioEngine(stems, { onTime, onEnded, onAudioStalled, context } = {}) {
  // Mobile/iOS only starts audio from a context resumed inside a user gesture.
  // Callers can pass a shared, gesture-unlocked `context` (the mobile UI does);
  // desktop passes none and we own a fresh one. We only close contexts we own.
  const ctx = context || createPlaybackContext(AudioCtx);
  const ownsCtx = !context;
  const master = ctx.createGain();
  // One bus per semitone the worklet offers. A lane's transpose is expressed
  // as which bus it is connected to, so several lanes can sit in different
  // keys at once while still sharing the worklet's single tempo stage.
  const buses = Array.from({ length: INPUT_COUNT }, () => ctx.createGain());
  // How many tracks sit on each bus. A pitch bus is wired into the worklet only
  // while this is non-zero; the unpitched bus is wired for good. See the same
  // field in chunkedAudioEngine.js for why: a bus wired with nothing playing
  // into it still reaches the processor as a channel of silence, which it took
  // as a lane to transpose, so twelve pitch chains ran on silence for every
  // track at zero transpose (#576, #575).
  const busLanes = new Array(INPUT_COUNT).fill(0);
  /** @type {Map<string,object>} playback tracks by stem name (filled while decoding) */
  const tracks = new Map();
  // A lane's alternate source (addAltSource): a second track of the lane, its
  // controlName the lane's, so it takes the lane's volume, mute, solo, EQ,
  // effects chain, key and the shared tempo stage exactly as the stem does.
  // Which of the two sound is the lane's source (setLaneSource): "stem",
  // "alt" or "both", by controlName; a track's `srcOn` is 1 or 0 from it.
  // chunkedAudioEngine.js does the same with the same helpers (altSource.js).
  const laneSource = new Map();
  const srcOnFor = (controlName, alt) => sourceOn(laneSource.get(controlName), alt);
  // The gain a track's node is set to: the lane's level, unless the lane's
  // source switch has its source off.
  const levelOf = (t) => t.level * t.srcOn;
  // Effects: a slot per track between its gain and its analyser, and the
  // master slot between master and the destination (fxChain.js).
  // The effects chain of a lane (Advanced mode only) goes between its source
  // and its gain; a lane without one is wired exactly as before (fx/chainHost.js).
  const fx = createEngineFx(ctx, (name) => [...tracks.values()]
    .filter((t) => !t.visualOnly && t.controlName === name), {
    members: () => [...tracks.values()].filter((t) => !t.visualOnly),
    liveNodes: (t) => (t.source ? [t.source] : []),
    onLatencyChange: () => { _epoch++; },
  });
  master.connect(fx.masterInput);

  let _playbackRate = 1.0;

  // SoundTouch takes one input per semitone. Input ZERO_INPUT is the plain
  // delay line: drums, the click, and any lane sitting at its own key.
  let stNode = null;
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
        stNode.parameters.get('feed').value = feedRate();
        fx.setSourceScale(feedRate());
        // Tracks decoded before the worklet arrived are already routed, so
        // wire whichever pitch buses they occupy.
        buses[ZERO_INPUT].connect(stNode, 0, ZERO_INPUT);
        for (let k = 0; k < INPUT_COUNT; k++) {
          if (k !== ZERO_INPUT && busLanes[k] > 0) buses[k].connect(stNode, 0, k);
        }
        stNode.connect(master);
      }).catch((err) => {
        console.warn('[audioEngine] SoundTouch worklet load failed, using tape-effect fallback:', err);
        for (const bus of buses) bus.connect(master);
      })
    : Promise.resolve().then(() => {
        for (const bus of buses) bus.connect(master);
      }));

  let duration = 0;
  let playing = false;
  let startCtxTime = 0; // ctx.currentTime at playback start
  let startOffset = 0; // media offset at that moment
  // `tick` is a hoisted function declaration below. Driving it through a tick
  // loop rather than requestAnimationFrame directly keeps loop ends and
  // end-of-track firing while the tab is hidden; see tickLoop.js (#600).
  const tickLoop = createTickLoop(tick);
  let destroyed = false;
  let loop = { enabled: false, start: 0, end: 0 };
  // True once ready() has settled, either way. Tracks arrive one by one as
  // each decodes, so before that a start would play whichever stems happened
  // to be in; see play().
  let _loaded = false;
  // Non-zero while a play() pressed before ready() waits for it: the id of
  // that wait, so one overtaken by a pause and a new play starts nothing.
  let _pending = 0;
  let _pendingSeq = 0;

  // A backgrounded tab can have its context suspended out from under it. The
  // sources stay scheduled, so nothing here notices; the audio just stops. Ask
  // for it back whenever that happens mid-playback.
  //
  // Held in a named function because the listener has to come off again in
  // destroy(): when the caller passed a shared context (the mobile UI does),
  // that context outlives this engine and would otherwise accumulate one dead
  // listener per track the user opens.
  const onCtxStateChange = () => {
    if (playing) wakeContext(ctx);
  };
  ctx.addEventListener("statechange", onCtxStateChange);
  // The playhead runs on ctx.currentTime, so a context that stays down or a
  // clock that stands still ends playback with nothing to say so. Checked on
  // the tick; the caller rebuilds the engine (audioHealth.js, #1379).
  const watchdog = createAudioWatchdog(ctx, (why) => onAudioStalled?.(why));

  // Bumped whenever the media-time -> ctx-time mapping below changes (start,
  // seek, loop jump, rate change, pause). The metronome watches this to know
  // when its already-scheduled clicks are stale and must be torn down.
  let _epoch = 0;
  // destroy() aborts the stem downloads still running: an engine replaced
  // before it loaded (another song or version opened) would otherwise
  // download and decode every stem only to drop them.
  const downloads = new AbortController();
  // Why ready() resolved false, as an i18n key the caller shows with t(). A key
  // and not text, so the phone page, which shares this engine, never loads the
  // string tables. Mirrors the same accessor on the chunked engine so callers
  // need not know which one they hold.
  let _loadError = null;

  // Decode all stems up front AND load the SoundTouch worklet in parallel.
  // Resolves true once at least one stem is ready (worklet load is best-effort).
  const ready = (async () => {
    // Set before the result is handed on, so a play() waiting on it takes the
    // loaded path.
    try {
      return await _load();
    } finally {
      _loaded = true;
    }
  })();

  async function _load() {
    // Counted so the failure can name a cause rather than arriving as a silent
    // console warning (#359). A fetch that never landed and a file the decoder
    // rejected are different problems for the user.
    let unreachable = 0;
    let undecodable = 0;

    await Promise.all([
      _workletReady,
      ...stems.map(async (s) => {
        if (!s?.url) return;
        let bytes;
        try {
          // An Opus stem's WAV rendition where this browser cannot decode
          // Opus exactly (stemDecode.js, #1178).
          const res = await fetch(await stemFetchUrl(s.url), { signal: downloads.signal });
          if (!res.ok) throw new Error(`fetch ${res.status}`);
          bytes = await res.arrayBuffer();
        } catch (e) {
          if (destroyed) return;
          unreachable++;
          console.warn(`[audioEngine] fetch failed for ${s.name}:`, e);
          return;
        }
        if (destroyed) return;
        try {
          const buffer = await ctx.decodeAudioData(bytes);
          if (destroyed) return;
          const visualOnly = s.visualOnly === true;
          const pitchable = s.name !== "drums" && s.pitched !== false;
          const gain = ctx.createGain();
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 1024;
          const track = {
            buffer,
            gain,
            analyser,
            source: null,
            name: s.name,
            controlName: s.controlName || s.name,
            pitchable,
            pitched: pitchable,
            pitch: 0,
            bus: null,
            level: 1,
            visualOnly,
            fx: null,
            alt: false,
            srcOn: srcOnFor(s.controlName || s.name, false),
          };
          gain.gain.value = levelOf(track);
          tracks.set(s.name, track);
          // gain -> fx slot (EQ) -> analyser; the VU reads post-EQ.
          if (!visualOnly) fx.attachSource(track, gain, analyser);
          routeTrack(track, true);
          duration = Math.max(duration, buffer.duration);
        } catch (e) {
          if (destroyed) return;
          undecodable++;
          console.warn(`[audioEngine] decode failed for ${s.name}:`, e);
        }
      }),
    ]);

    const hasPlaybackTrack = [...tracks.values()].some((track) => !track.visualOnly);
    if (!hasPlaybackTrack) {
      _loadError = undecodable
        ? "player.loadError.undecodable"
        : unreachable
          ? "player.loadError.unreachable"
          : "player.loadError.noStems";
    }
    // A seek made while loading kept its position unclamped (see seek).
    if (startOffset > duration) startOffset = duration;
    return hasPlaybackTrack;
  }

  // Clamped so the reported playhead never reads before the start position.
  // During a count-in the sources are scheduled to begin in the future
  // (startCtxTime > ctx.currentTime), which would otherwise make this go
  // negative -- the playhead must sit still at the start until the audio enters.
  // A no-op for a normal start, where startCtxTime == the moment play() ran.
  const anyLaneTransposed = () => {
    for (const t of tracks.values()) {
      if (t.visualOnly) continue;
      if (effectivePitch(t.name, t.pitch, t.pitchable) !== 0) return true;
    }
    return false;
  };
  const pipelineLatencySeconds = () => {
    if (!stNode) return 0;
    return stretchLatency({
      workletFrames: _workletLatencyFrames,
      stage: _tempoStage,
      rate: _playbackRate,
      transposed: anyLaneTransposed(),
      sampleRate: ctx.sampleRate,
    });
  };
  const now = () => playing
    ? Math.max(
        startOffset,
        Math.max(0, ctx.currentTime - startCtxTime - pipelineLatencySeconds())
          * _playbackRate + startOffset,
      )
    : startOffset;

  // Extra headroom folded into a count-in's lead so every count click lands
  // safely in the future even after the small gap between scheduling the
  // sources and handing the clicks to the audio clock.
  const COUNT_IN_MARGIN = 0.06;

  function stopSources() {
    for (const t of tracks.values()) {
      if (t.source) {
        try { t.source.stop(); } catch { /* already stopped */ }
        try { t.source.disconnect(); } catch { /* noop */ }
        t.source = null;
      }
    }
  }

  function resetProcessor() {
    try { stNode?.port?.postMessage({ type: "reset" }); } catch { /* processor is gone */ }
  }

  function startSources(offset, when = ctx.currentTime) {
    resetProcessor();
    for (const t of tracks.values()) {
      if (t.visualOnly) continue;
      const src = ctx.createBufferSource();
      src.buffer = t.buffer;
      // SoundTouch handles time-stretch: playbackRate stays 1.0 at 1x and
      // below, and is the rate above it, where the worklet has to be fed
      // what it consumes (srcRate). The tape-effect fallback, without a
      // worklet, resamples the sources themselves.
      const rate = srcRate();
      if (rate !== 1) src.playbackRate.value = rate;
      src.connect(fx.sourceInput(t));
      src.start(when, Math.max(0, Math.min(offset, t.buffer.duration)));
      t.source = src;
    }
    startCtxTime = when;
    startOffset = offset;
    _epoch++;
    fx.transportStart(offset, when);
  }

  // How fast the worklet is fed (its `feed`, tempoStage.sourceRate): 1 at
  // 1x and below, the rate above it. Also how many times faster than it
  // sounds the song runs through the lanes' effects (fx.setSourceScale).
  // Without a worklet nothing is stretched, so nothing is scaled.
  function feedRate() {
    return stNode ? sourceRate(_playbackRate) : 1;
  }

  // Rate at which the source nodes consume their buffers. With SoundTouch
  // mounted, feedRate: the worklet does the stretching. The tape-effect
  // fallback resamples the sources themselves.
  const srcRate = () => (stNode ? feedRate() : _playbackRate);

  // Inverse of the scheduling in startSources: the AudioContext time at which
  // media time `t` is fed into the graph. Scheduling a click here puts it in
  // the same sample frame as the stems. The click uses the unpitched input and
  // shares the worklet's tempo stage with the combined audio.
  const sourceTimeToCtxTime = (t) => startCtxTime + (t - startOffset) / srcRate();

  // True inverse of the above. The metronome re-anchors with this rather than
  // getCurrentTime(): that reports the *output* playhead for the UI, which with
  // SoundTouch mounted is a different quantity from where the sources have
  // actually been read to. Anchoring the click cursor in the source domain
  // keeps it consistent with the times it schedules against.
  const ctxTimeToSourceTime = (c) => startOffset + (c - startCtxTime) * srcRate();

  function tick() {
    if (!playing) return;
    watchdog.check();
    let t = now();
    if (loop.enabled && loop.end > loop.start && t >= loop.end) {
      seek(loop.start);
      t = loop.start;
    } else if (reachedEnd(t, duration)) {
      pause();
      startOffset = duration;
      onTime?.(duration);
      onEnded?.();
      return;
    } else if (!(duration > 0)) {
      // A track of no length has no end to report. Stop rather than tick on
      // every frame.
      pause();
      return;
    }
    onTime?.(t);
    tickLoop.schedule();
  }

  // `leadIn` (source seconds, default 0) delays the moment the stems begin so a
  // count-in can sound in the gap first. The sources are scheduled at a future
  // ctx time; the count-in clicks (negative source time) map into `[now, when]`
  // through the same sourceTimeToCtxTime the metronome uses, so they stay locked
  // to the audio. See transport.togglePlayPause + metronome.playCountIn.
  //
  // Resolves true once that mapping describes this start, false if nothing was
  // started. Here that is always before play() returns, but the streaming
  // engine can only say so after a fetch, and callers are written against the
  // promise so the two engines keep one contract.
  //
  // Pressed before ready() has settled, the start waits for it. The stems
  // decode one by one, so starting at once played only those already in and
  // never added the rest. A pause, or destroy() on a song change, drops the
  // wait; a stale wait starts nothing. isPlaying() reads true meanwhile, as on
  // the streaming engine during its first fetch, so a second press pauses.
  function play(leadIn = 0) {
    if (playing || _pending || destroyed) return Promise.resolve(false);
    // Safari: resume the context fire-and-forget within the user-gesture tick.
    wakeContext(ctx);
    if (!_loaded) {
      const seq = _pending = ++_pendingSeq;
      const settle = (ok) => {
        if (_pending !== seq || destroyed) return false;
        _pending = 0;
        return ok ? play(leadIn) : false;
      };
      return ready.then(settle, () => settle(false));
    }
    if (!tracks.size) return Promise.resolve(false);
    let off = startOffset;
    if (off >= duration) off = 0;
    const lead = Math.max(0, leadIn);
    const when = ctx.currentTime + (lead > 0 ? (lead + COUNT_IN_MARGIN) / srcRate() : 0);
    startSources(off, when);
    playing = true;
    tickLoop.schedule();
    return Promise.resolve(true);
  }

  function pause() {
    _pending = 0; // a start still waiting for ready() is dropped
    if (!playing) return;
    const t = now();
    stopSources();
    resetProcessor();
    playing = false;
    startOffset = Math.max(0, Math.min(t, duration));
    _epoch++;
    tickLoop.cancel();
    // The chains' tails ring on after a stop (report D7).
    fx.transportStop(startOffset);
  }

  function seek(t) {
    // Before ready() the length is still growing as stems decode, so the
    // position is kept as asked and clamped once it is known.
    const clamped = Math.max(0, _loaded ? Math.min(t, duration || 0) : t);
    // An echo of the old place never plays over the new one.
    fx.transportSeek(clamped);
    if (playing) {
      stopSources();
      startSources(clamped); // bumps _epoch
    } else {
      resetProcessor();
      startOffset = clamped;
      _epoch++;
    }
    onTime?.(clamped);
  }

  function setGain(name, v) {
    for (const t of tracks.values()) {
      if (!t.visualOnly && t.controlName === name) {
        t.level = Math.max(0, v);
        t.gain.gain.setTargetAtTime(levelOf(t), ctx.currentTime, 0.01);
      }
    }
  }

  // Ducking either side of a bus change (laneDip.js). Both buses are delayed
  // by the same amount, so a dip scheduled at the source lands at the output
  // as one short dip rather than as a click from splicing two different keys
  // together.

  // A track arriving on, or leaving, a bus. Mirrors chunkedAudioEngine.js:
  // only the first arrival and the last departure touch the worklet, the
  // unpitched bus stays wired whatever its count because the click is
  // scheduled onto it directly, and arrival is announced before the track
  // connects so the bus is live by the time anything reaches it. No worklet
  // means the tape-effect fallback, where every bus already feeds master.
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

  /** Connect a track to the bus for its current transpose. */
  function routeTrack(t, immediate = false) {
    if (t.visualOnly) return;
    const target = buses[inputForPitch(effectivePitch(t.name, t.pitch, t.pitchable))];
    if (t.bus === target) return;
    const swap = () => {
      if (destroyed) return;
      const previous = t.bus;
      _laneArriving(target);
      try { t.analyser.disconnect(); } catch { /* was not connected yet */ }
      t.analyser.connect(target);
      t.bus = target;
      _laneLeft(previous);
    };
    if (immediate || !playing) { swap(); return; }
    // On the track's dip node, not its gain: a volume, mute or Sound change
    // inside the dip is then not undone by it.
    setTimeout(swap, scheduleDip(t.dip.gain, ctx.currentTime) * 1000);
  }

  /**
   * A second source for lane `controlName`: `buffer` (a MIDI rendering, say)
   * plays in step with the stems through the lane's own gain, effects, EQ,
   * pitch bus and the tempo stage. It replaces the lane's earlier one. It
   * sounds only while setLaneSource says so, and it never changes the song's
   * length or what getBuffers() hands the visuals. Joins a running playback
   * at the place the other sources have reached. False when the lane has no
   * track to follow.
   */
  function addAltSource(controlName, buffer) {
    if (destroyed || !buffer) return false;
    const lead = [...tracks.values()].find((t) => !t.visualOnly && !t.alt && t.controlName === controlName);
    if (!lead) return false;
    removeAltSource(controlName);
    const gain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const track = {
      buffer,
      gain,
      analyser,
      source: null,
      name: `${controlName}::alt`,
      controlName,
      pitchable: lead.pitchable,
      pitched: lead.pitched,
      pitch: lead.pitch,
      bus: null,
      level: lead.level,
      visualOnly: false,
      fx: null,
      alt: true,
      srcOn: srcOnFor(controlName, true),
    };
    gain.gain.value = levelOf(track);
    tracks.set(track.name, track);
    fx.attachSource(track, gain, analyser);
    routeTrack(track, true);
    if (playing) {
      // Just ahead of now, at the place the running sources will have
      // reached by then (altSource.js); during a count-in, their start.
      const at = altSourceStart({
        startCtxTime, startOffset, srcRate: srcRate(), ctxNow: ctx.currentTime,
        bufferDuration: buffer.duration, join: true,
      });
      if (at) {
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        const rate = srcRate();
        if (rate !== 1) src.playbackRate.value = rate;
        src.connect(fx.sourceInput(track));
        src.start(at.when, at.offset);
        track.source = src;
      }
    }
    return true;
  }

  /** Take lane `controlName`'s alternate source out of the graph. */
  function removeAltSource(controlName) {
    for (const [key, t] of tracks) {
      if (!t.alt || t.controlName !== controlName) continue;
      if (t.source) {
        try { t.source.stop(); } catch { /* already stopped */ }
        try { t.source.disconnect(); } catch { /* noop */ }
        t.source = null;
      }
      // Its effects chain, if the lane has one (fx/chainHost.js), goes with it.
      try { t.chainHost?.dispose(); } catch { /* already gone */ }
      t.chainHost = null;
      try { t.gain.disconnect(); } catch { /* noop */ }
      try { t.dip?.disconnect(); } catch { /* noop */ }
      // Its EQ slot, with any EQ branch still fading out on a timer.
      try { t.fx?.dispose(); } catch { /* noop */ }
      t.fx = null;
      try { t.analyser.disconnect(); } catch { /* noop */ }
      _laneLeft(t.bus);
      t.bus = null;
      tracks.delete(key);
    }
  }

  /**
   * Which source lane `controlName` sounds: "stem" (the default), "alt" or
   * "both". A short ramp, so a switch while playing does not click.
   */
  function setLaneSource(controlName, mode) {
    laneSource.set(controlName, laneSourceMode(mode));
    for (const t of tracks.values()) {
      if (t.visualOnly || t.controlName !== controlName) continue;
      t.srcOn = srcOnFor(controlName, t.alt);
      t.gain.gain.setTargetAtTime(levelOf(t), ctx.currentTime, 0.01);
    }
  }

  function setMasterGain(v) {
    master.gain.setTargetAtTime(Math.max(0, v), ctx.currentTime, 0.01);
  }

  function destroy() {
    destroyed = true;
    downloads.abort();
    stopSources();
    resetProcessor();
    // destroyPlayer() tears the engine down without pausing first, so an engine
    // destroyed mid-playback used to leave `playing` true forever. isPlaying()
    // then lied about a dead engine, and anything still holding a reference to
    // the tick would have kept it alive on that stale flag.
    playing = false;
    _pending = 0;
    tickLoop.dispose();
    ctx.removeEventListener("statechange", onCtxStateChange);
    tracks.clear();
    // The node stops before its context closes (tempoStage.js): an active
    // processor keeps the node, the closed context and this engine alive.
    const node = stNode;
    stNode = null;
    fx.dispose();
    disposeStretchNode(node, ctx, ownsCtx);
  }

  return {
    ready,
    getLoadError: () => _loadError,
    play,
    pause,
    seek,
    setTime: seek, // alias to match the multitrack interface used by transport.js
    isPlaying: () => playing || _pending !== 0,
    // This engine honours play(leadIn) for a count-in; the streaming/chunked
    // paths do not, so the transport checks this before scheduling one.
    supportsCountIn: true,
    getCurrentTime: now,
    getDuration: () => duration,
    setLoop: (enabled, start, end) => { loop = { enabled, start, end }; },
    // Metronome support. sourceTimeToCtxTime is the contract that keeps the
    // click locked to the stems; the epoch tells the scheduler when to discard
    // clicks it already queued, and isClockReady guards the window where
    // `playing` is set but the mapping is not yet valid.
    // The click joins after the lanes, so it is put as late as the effects
    // chains' lane alignment puts them (0 without a chain that has latency).
    sourceTimeToCtxTime: (t) => sourceTimeToCtxTime(t) + fx.chainLatency(),
    ctxTimeToSourceTime: (c) => ctxTimeToSourceTime(c - fx.chainLatency()),
    getScheduleEpoch: () => _epoch,
    // A take recording into this engine stops when it goes (takeRecorder.js).
    isDestroyed: () => destroyed,
    isClockReady: () => playing,
    // The heard-playhead mapping, frozen at one instant, so a recorder can
    // place a captured frame in song time with the same formula as now():
    // song = (ctx - startCtxTime - pipelineLatencySeconds) * rate + startOffset.
    // Read once isClockReady() is true; the epoch says when it stops holding.
    // The live master's look-ahead is in it too: with the master on, the song
    // reaches the speakers 12 ms later, and a take played against what was
    // heard would land 12 ms late without it (the export's master has none).
    getOutputMapping: () => ({
      startCtxTime,
      startOffset,
      rate: _playbackRate,
      // The effects chains' lane alignment delays every lane alike (D8).
      pipelineLatencySeconds: pipelineLatencySeconds() + fx.masterFxLatency() + fx.chainLatency(),
      epoch: _epoch,
      playing,
    }),
    // The click shares the unpitched input with drums. It still passes through
    // the common tempo stage and master gain.
    getMasterNode: () => buses[ZERO_INPUT],
    /**
     * Put one mixer lane in a given key.
     *
     * Nothing restarts and nothing is flushed. Every bus is delayed by the same
     * amount, so the lane's old bus plays out the couple of hundred
     * milliseconds it has already buffered while its new bus, primed with
     * exactly that much silence, takes over at the instant the old one runs
     * dry. The handover is a duck, not a gap.
     */
    setStemPitch(name, semitones) {
      if (!stNode) return false;
      const next = clampPitch(semitones);
      let found = false;
      for (const t of tracks.values()) {
        if (t.visualOnly || t.controlName !== name) continue;
        found = true;
        if (t.pitch === next) continue;
        t.pitch = next;
        routeTrack(t);
      }
      return found;
    },
    getStemPitch(name) {
      for (const t of tracks.values()) {
        if (!t.visualOnly && t.controlName === name) return t.pitch;
      }
      return 0;
    },
    /** False for lanes that must never be resampled, so the UI can say so. */
    isStemPitchable(name) {
      for (const t of tracks.values()) {
        if (!t.visualOnly && t.controlName === name) return t.pitchable;
      }
      return false;
    },
    supportsPitchShift: () => !!stNode,
    setPlaybackRate(rate) {
      if (stNode) {
        const t = now();
        _playbackRate = rate;
        stNode.parameters.get('tempo').value = rate;
        stNode.parameters.get('feed').value = feedRate();
        // Before the sources restart, so they start into effects already
        // set for the speed they are read at.
        fx.setSourceScale(feedRate());
        if (playing) {
          stopSources();
          startSources(Math.max(0, Math.min(t, duration)));
        } else {
          resetProcessor();
          _epoch++;
        }
        return;
      }
      // Tape-effect fallback: the sources themselves resample, so the new rate
      // only applies from this instant -- but startCtxTime/startOffset still
      // describe the old one. Re-anchoring at the current position keeps
      // sourceTimeToCtxTime a true inverse of the running sources; without it
      // every click scheduled after a speed change drifts. chunkedAudioEngine
      // re-seeks here for exactly the same reason.
      const t = now();
      _playbackRate = rate;
      if (playing) {
        stopSources();
        startSources(Math.max(0, Math.min(t, duration))); // bumps _epoch
      } else {
        startOffset = t;
        _epoch++;
      }
    },
    setGain,
    setMasterGain,
    // A lane's alternate source (the MIDI of a lane, laneMidiPlay.js). The
    // chunked engine has the same; the legacy <audio> path has none.
    supportsAltSource: true,
    addAltSource,
    removeAltSource,
    setLaneSource,
    getAnalysers: (name) => [...tracks.values()]
      .filter((track) => !track.visualOnly && track.controlName === name)
      .map((track) => track.analyser),
    getAnalyser: (name) => [...tracks.values()]
      .find((track) => !track.visualOnly && track.controlName === name)?.analyser ?? null,
    // Decoded AudioBuffers keyed by stem name — reused by the visuals (overview
    // waveforms, mini-waves, VU envelopes, energy bars) so they don't need the
    // multitrack to also decode the audio. Map<name, AudioBuffer>.
    getBuffers: () => {
      const m = new Map();
      for (const [name, t] of tracks) if (!t.alt) m.set(name, t.buffer);
      return m;
    },
    ...engineFxApi(fx),
    destroy,
    audioContext: ctx,
  };
}

// Rough decoded-PCM memory estimate (Float32 = 4 bytes/sample/channel) used by the
// caller's guard to fall back to streaming for very long / many-stem tracks.
export function estimateDecodedBytes(durationSec, stemCount, channels = 2, sampleRate = 44100) {
  return Math.round(durationSec * stemCount * channels * sampleRate * 4);
}
