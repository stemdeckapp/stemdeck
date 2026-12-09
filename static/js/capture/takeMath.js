// Pure arithmetic for recording a take: no DOM, no Web Audio, so node tests
// can pin every number (tests/js/take-math.test.mjs).
//
// Latency sign convention, shared with the backend and the video recorder:
// positive means "arrives late", and it is subtracted to align.

/**
 * Song time of a captured input frame (05 section 5.4).
 *
 * The engine's heard playhead is
 *   song = (ctx - startCtxTime - pipelineLatencySeconds) * rate + startOffset
 * (audioEngine.now, chunkedAudioEngine._getCurrentTime). A frame captured at
 * context time `ctxTime` is what the player did in answer to audio they heard
 * one round trip earlier, so the formula is evaluated at ctxTime - roundTrip.
 * Unlike the engine's now(), this is not clamped: frames recorded during the
 * count-in get a negative song time, which is how pickup notes are kept.
 */
export function songTimeAtCtx(ctxTime, mapping, roundTripSec) {
  const heard = ctxTime - (roundTripSec || 0);
  return (heard - mapping.startCtxTime - (mapping.pipelineLatencySeconds || 0))
    * (mapping.rate || 1) + mapping.startOffset;
}

/** `timeline.first_sample_song_sec` for the sidecar: song time of raw frame 0. */
export function firstSampleSongSec(ctxTimeAtFrame0, mapping, roundTripSec) {
  return songTimeAtCtx(ctxTimeAtFrame0, mapping, roundTripSec);
}

/** Song time where the take's audio stops (the last captured frame). */
export function endSongSec(firstSongSec, frames, sampleRate, rate = 1) {
  return firstSongSec + (frames / sampleRate) * rate;
}

/**
 * Shortest take kept when it never read the song's clock. Below this, Stop
 * came before anything worth keeping was captured (a double click on Record).
 * Above it the take holds real audio, and real audio is never thrown away.
 */
export const KEEP_UNPLACED_MIN_SEC = 0.5;

/** True when a take with no clock mapping still holds audio worth keeping. */
export function keepUnplacedTake(frames, sampleRate) {
  return sampleRate > 0 && frames / sampleRate >= KEEP_UNPLACED_MIN_SEC;
}

/**
 * The mapping for a take that recorded but never read the engine's clock
 * (the engine it was bound to went away before playing). Frame 0 is put
 * where the playhead stood when Record was pressed: the transport starts a
 * moment after frame 0, so this is right to within that moment plus any
 * count-in, and the user is told to check it and nudge.
 */
export function estimatedMapping(ctxTimeAtFrame0, startSongSec, roundTripSec) {
  return {
    startCtxTime: ctxTimeAtFrame0 - (roundTripSec || 0),
    startOffset: Number.isFinite(startSongSec) ? Math.max(0, startSongSec) : 0,
    rate: 1,
    pipelineLatencySeconds: 0,
    epoch: null,
    estimated: true,
  };
}

/**
 * Where the backend puts raw frame 0 once a nudge is applied. The server is
 * the one place the nudge is folded in; this mirrors it for the UI readout.
 */
export function placementSec(firstSongSec, userNudgeMs) {
  return firstSongSec - (userNudgeMs || 0) / 1000;
}

/**
 * `performance.now()` time of a context time, from one getOutputTimestamp()
 * reading. Lets the camera recorder put its frames on the audio clock.
 */
export function perfMsAtCtx(ctxTime, outputTimestamp) {
  if (!outputTimestamp || !Number.isFinite(outputTimestamp.contextTime)
      || !Number.isFinite(outputTimestamp.performanceTime)) return null;
  return outputTimestamp.performanceTime + (ctxTime - outputTimestamp.contextTime) * 1000;
}

/**
 * Round trip to use before a calibration exists (05 section 4.3). Every input
 * is a browser report that is known to be optimistic, so the result is
 * labelled "estimated" and the nudge stays available.
 */
export function estimateRoundTripSec({ outputLatency, baseLatency, trackLatency } = {}) {
  const fin = (v, d) => (Number.isFinite(v) && v >= 0 ? v : d);
  return fin(outputLatency, 0) + fin(baseLatency, 0) + fin(trackLatency, 0.01);
}

export function median(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return NaN;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

// The loopback latency test's arithmetic is in latencyMath.js.

// ─── PCM packing ───

/** Interleave per-channel blocks into one float32 run (the part body format). */
export function interleave(channels, frames) {
  const ch = channels.length;
  if (ch === 1) return channels[0].slice(0, frames);
  const out = new Float32Array(frames * ch);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) out[i * ch + c] = channels[c][i];
  }
  return out;
}

// Parts are capped at 4 MB by the server. A whole number of frames per part
// keeps every part independently meaningful.
export const PART_MAX_BYTES = 4 * 1024 * 1024;

export function maxFramesPerPart(channels) {
  return Math.floor(PART_MAX_BYTES / (4 * channels));
}

/**
 * Why Record cannot start, or null. The MVP records at tempo 1.0 only, and
 * only on the Web Audio engine, whose clock the take is placed against.
 */
export function recordBlockReason({ hasEngine, rate }) {
  if (!hasEngine) return "no-engine";
  if (Math.abs((rate ?? 1) - 1) > 1e-6) return "tempo";
  return null;
}
