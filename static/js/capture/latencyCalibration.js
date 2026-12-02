// Loopback latency calibration (05 section 5.5).
//
// Five 100 ms sweeps (200 Hz to 10 kHz), 600 ms apart, go straight to
// ctx.destination (past the tempo worklet, whose latency the engine reports
// separately). The same recorder that records takes captures them; each sweep
// is found by matched filter, and the round trip is the median of the sweeps
// that agree within 2 ms. latencyMath.js holds the arithmetic and why it is a
// sweep (#1102). About 4 seconds of sound; about 20 seconds for the user with
// the instructions.
//
// Results are kept per input device and context rate in localStorage, with
// `source` "measured" (or none, from before #1102) or "manual" when the
// figure was set by hand in Settings. The browser's own latency figures are
// optimistic by tens of milliseconds (Kaufman's measurements, MDN), which is
// why this exists.

import {
  CAL_SWEEPS, CAL_SPACING_SEC, CAL_LISTEN_AFTER_SEC, makeSweep, analyseCalibration,
} from "./latencyMath.js";

const KEY_PREFIX = "stemdeck:capture:latency:";
const LEAD_SEC = 0.3;
// The last sweep's search window, the silent slot after it that catches an
// echo too late to measure, and a margin (latencyMath.CAL_LISTEN_AFTER_SEC).
const TAIL_SEC = CAL_LISTEN_AFTER_SEC;

export function calibrationKey(deviceId, rate) {
  return `${KEY_PREFIX}${deviceId || "default"}@${rate}`;
}

export function loadCalibration(deviceId, rate) {
  try {
    const raw = localStorage.getItem(calibrationKey(deviceId, rate));
    if (!raw) return null;
    const cal = JSON.parse(raw);
    return Number.isFinite(cal?.roundTripMs) ? cal : null;
  } catch (e) {
    console.warn("[capture] could not read the stored calibration:", e);
    return null;
  }
}

export function saveCalibration(deviceId, rate, cal) {
  try {
    localStorage.setItem(calibrationKey(deviceId, rate), JSON.stringify(cal));
    return true;
  } catch (e) {
    console.warn("[capture] could not store the calibration:", e);
    return false;
  }
}

/** Forget the stored figure: the browser's estimate is used again. */
export function clearCalibration(deviceId, rate) {
  try {
    localStorage.removeItem(calibrationKey(deviceId, rate));
    return true;
  } catch (e) {
    console.warn("[capture] could not remove the stored calibration:", e);
    return false;
  }
}

// Every open input (captureGraph.openCapture) reads the stored figure once,
// as it opens, and keeps it. Several can be open on one device at once: the
// recording panel's, Streamer's, and Settings' own two (a microphone and an
// interface can be the same device). This module is the only writer, so a
// new figure is applied here to every open input of that device and rate,
// before Settings announces it. Without this, Streamer kept recording takes
// placed with the figure from before the change.
const followers = new Set();

/** Keep `capture` on the stored figure for its device and rate until the returned function runs. */
export function followStoredLatency(capture) {
  followers.add(capture);
  return () => { followers.delete(capture); };
}

/** Use `cal` (or the estimate, for null) on `capture` and every open input of its device and rate. */
function applyEverywhere(capture, deviceId, rate, cal) {
  capture.applyCalibration(cal);
  const key = calibrationKey(deviceId, rate);
  for (const c of followers) {
    if (c !== capture && !c.closed && calibrationKey(c.deviceId, c.sampleRate) === key) c.applyCalibration(cal);
  }
}

/**
 * Store a round trip set by hand for an open capture's device and rate, and
 * use it now. `ms` is already checked (latencyMath.parseManualLatencyMs).
 */
export function setManualLatency(capture, ms) {
  const cal = { roundTripMs: ms, source: "manual", rate: capture.sampleRate, measuredAt: Date.now() };
  const saved = saveCalibration(capture.deviceId, capture.sampleRate, cal);
  applyEverywhere(capture, capture.deviceId, capture.sampleRate, cal);
  return saved;
}

/** Drop a hand-set or measured figure for an open capture's device and rate. */
export function clearManualLatency(capture) {
  const cleared = clearCalibration(capture.deviceId, capture.sampleRate);
  applyEverywhere(capture, capture.deviceId, capture.sampleRate, null);
  return cleared;
}

const CANCEL = Symbol("cancelled");

/**
 * A promise that resolves CANCEL once `cancelled()` turns true or `signal`
 * aborts, checked every 100 ms: a closed AudioContext's clock stops and
 * fires nothing, so it cannot be waited on. `stop()` ends the watch.
 */
function watchCancel(cancelled, signal) {
  let timer = 0;
  let resolveFn = null;
  const promise = new Promise((resolve) => { resolveFn = resolve; });
  const done = () => { stop(); resolveFn(CANCEL); };
  const onAbort = () => done();
  function stop() {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
  signal?.addEventListener?.("abort", onAbort);
  const tick = () => { if (cancelled()) done(); else timer = setTimeout(tick, 100); };
  tick();
  return { promise, stop };
}

/**
 * Run one calibration on an open capture. Playback must be stopped first.
 * Resolves { ok: true, roundTripMs, driftPpm, ... } and stores it, or
 * { ok: false, reason, found, total } with reason "nothing-heard",
 * "no-match", "inconsistent", "too-late" (latencyMath.analyseCalibration),
 * "busy" (the recorder would not start) or "cancelled": `signal` aborted, or
 * the capture or its context closed (Settings was left mid-test). It always
 * ends, and always stops the recorder it started and the sweeps it scheduled.
 */
export async function runCalibration(capture, { onProgress, signal } = {}) {
  const ctx = capture.ctx;
  const cancelled = () => !!signal?.aborted || ctx.state === "closed" || capture.closed === true;
  if (cancelled()) return { ok: false, reason: "cancelled" };
  if (ctx.state === "suspended") {
    try { await ctx.resume(); } catch (e) { console.warn("[capture] resume failed:", e); }
  }
  const rate = ctx.sampleRate;
  const sweep = makeSweep(rate);

  const blocks = [];
  const sources = [];
  let frame0;
  const sweepFrames = [];
  // Set once start() was called and did not fail: the recorder may be
  // running and must be stopped, even when the start was cancelled.
  let recorderStarted = false;
  const watch = watchCancel(cancelled, signal);
  try {
    let started;
    try {
      const startP = capture.recorder.start((m) => {
        const chs = m.channels;
        if (chs.length === 1) { blocks.push(chs[0]); return; }
        const mono = new Float32Array(chs[0].length);
        for (let i = 0; i < mono.length; i++) mono[i] = (chs[0][i] + chs[1][i]) / 2;
        blocks.push(mono);
      });
      recorderStarted = true;
      // A start that fails after a cancel won the race is not unhandled.
      startP.catch(() => {});
      started = await Promise.race([startP, watch.promise]);
    } catch (e) {
      recorderStarted = false;
      console.warn("[capture] calibration could not start the recorder:", e);
      return { ok: false, reason: "busy" };
    }
    if (started === CANCEL) return { ok: false, reason: "cancelled" };
    frame0 = started.frame;

    const buf = ctx.createBuffer(1, sweep.length, rate);
    buf.copyToChannel(sweep, 0);
    const t0 = ctx.currentTime + LEAD_SEC;
    for (let k = 0; k < CAL_SWEEPS; k++) {
      const when = t0 + k * CAL_SPACING_SEC;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(when);
      sources.push(src);
      sweepFrames.push(Math.round(when * rate));
    }
    const endAt = t0 + (CAL_SWEEPS - 1) * CAL_SPACING_SEC + TAIL_SEC;
    const finished = new Promise((resolve) => {
      const tick = () => {
        if (cancelled()) return; // the watch answers
        const left = endAt - ctx.currentTime;
        onProgress?.(Math.max(0, Math.min(1, 1 - left / (endAt - t0 + LEAD_SEC))));
        if (left <= 0) resolve(true);
        else setTimeout(tick, 100);
      };
      tick();
    });
    if ((await Promise.race([finished, watch.promise])) === CANCEL) {
      return { ok: false, reason: "cancelled" };
    }
  } finally {
    watch.stop();
    for (const src of sources) {
      try { src.stop(); } catch { /* already ended, or its context closed */ }
    }
    if (recorderStarted) {
      try { await capture.recorder.stop(); } catch (e) { console.warn("[capture] calibration could not stop the recorder:", e); }
    }
  }

  let total = 0;
  for (const b of blocks) total += b.length;
  const captured = new Float32Array(total);
  let off = 0;
  for (const b of blocks) { captured.set(b, off); off += b.length; }

  const summary = analyseCalibration(captured, rate, frame0, sweepFrames, sweep);
  if (!summary.ok) {
    // What the detector saw, for a report from a headset that still fails.
    console.info("[capture] latency test failed:", summary.reason,
      "scores", summary.scores.join(","), "shape", summary.matches.join(","),
      "part share", summary.shares.join(","), "heard", summary.heard);
    return summary;
  }
  const cal = {
    roundTripMs: summary.roundTripMs,
    driftPpm: summary.driftPpm,
    source: "measured",
    rate,
    measuredAt: Date.now(),
  };
  saveCalibration(capture.deviceId, rate, cal);
  applyEverywhere(capture, capture.deviceId, rate, cal);
  return { ...summary, ...cal };
}
