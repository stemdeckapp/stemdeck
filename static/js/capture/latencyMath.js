// Pure arithmetic for the loopback latency test (05 section 5.5): the test
// sound, how it is found in a capture, and what the result means. No DOM and
// no Web Audio, so node tests can pin every number
// (tests/js/latency-math.test.mjs). latencyCalibration.js plays and records.
//
// Why a sweep (#1102). The test used to play a 2 ms white-noise burst. Five
// sixths of its energy is above 4 kHz, where a headset microphone, a
// Bluetooth headset link (8 or 16 kHz) or Windows voice processing hears
// little, and 2 ms carries little energy to begin with. A user's level meter
// moved while the test said no click was heard (not reproduced on that
// headset). On a synthetic telephone-band channel (300 Hz to 3.4 kHz, 30 dB
// down, in noise) the burst scored 3.8 to 4.3 against the threshold of 6,
// while the sweep scores 15 to 16 on the same channel. A 100 ms exponential
// sweep from 200 Hz to 10 kHz spends the same time in every octave, so the
// telephone band still holds 52% of its energy, and it is 50 times longer.
// Found by matched filter (cross-correlation with the sweep), its peak is as
// narrow as the band that survived allows (about 0.3 ms for 300 Hz to
// 3.4 kHz), so the delay is still read to well under the 2 ms the sweeps
// must agree within.
//
// The peak is read on the envelope of the correlation (its analytic signal),
// not on the raw correlation. A microphone or a codec that shifts the phase
// or inverts the polarity moves the carrier under the envelope but not the
// envelope itself.

import { median } from "./takeMath.js";

export const CAL_SWEEPS = 5;
export const CAL_SPACING_SEC = 0.6;
export const CAL_SWEEP_SEC = 0.1;
export const CAL_SWEEP_F1 = 200;
export const CAL_SWEEP_F2 = 10000;
// Peak level of the sweep (-8 dBFS). A sweep is louder to the ear than a
// click of the same peak, and the matched filter's gain makes up the rest.
export const CAL_SWEEP_GAIN = 0.4;
const FADE_SEC = 0.005;

// Longest round trip searched for. Bluetooth can reach 300 ms; anything past
// this is not a loopback that can be trusted. Lag window plus sweep must stay
// within the spacing, so two sweeps never share a search window.
export const CAL_MAX_RT_SEC = 0.5;
export const CAL_AGREE_SEC = 0.002;
export const CAL_MIN_AGREE = 4;

// A sweep counts only when it passes two checks.
//
// It stands out: the envelope's peak is at least 6 times its RMS over the
// search window (the same peak-to-noise ratio of 6 the 2 ms burst used).
// It has the sweep's shape: the envelope at the peak is at least 0.25 of the
// product of the sweep's energy and the energy that arrived under it.
//
// Measured on the synthetic captures in latency-math.test.mjs:
//   clean sweep                              score 40,      shape 1.0
//   telephone band (300 Hz to 3.4 kHz)       score 28,      shape 0.74
//   telephone band, 30 dB down, in noise     score 15 to 16, shape 0.32 to 0.36
//   steady room noise, no sweep              score 3,       shape 0.06 to 0.15
//   a voiced sound on time, five times       score 4,       shape 0.12 to 0.14
//   a single click on time, five times       score 5 to 6,  shape 0.03 to 0.07
//   a 1 kHz tone burst on time               score 3,       shape 0.09
//   a 100 ms noise burst on time             score 6.2 to 6.4, shape 0.05 to 0.13
// The noise burst is why the shape check exists: a sound as long as the
// sweep, arriving five times at exactly the right moment, can stand out
// as much as a faint sweep does, but it never has the sweep's shape.
export const CAL_MIN_SCORE = 6;
export const CAL_MIN_MATCH = 0.25;

// "Something was heard": the loudest 20 ms of the listening windows is at
// least 6 dB over the loudest 20 ms before the first sweep could arrive, and
// over -80 dBFS so dither on a muted input is not sound.
export const CAL_HEARD_FRAME_SEC = 0.02;
export const CAL_HEARD_RATIO = 4; // power, 6 dB
export const CAL_HEARD_MIN_RMS = 1e-4;

// A latency set by hand: 0 to 1 s, to a tenth of a millisecond.
export const MANUAL_MAX_MS = 1000;

/** The sweep's top frequency at a rate: under its Nyquist frequency. */
function sweepTop(sampleRate) {
  return Math.min(CAL_SWEEP_F2, 0.45 * sampleRate);
}

/**
 * The test sound: an exponential sine sweep, CAL_SWEEP_F1 to CAL_SWEEP_F2
 * (or 0.45 of the rate, if lower), with 5 ms raised-cosine fades so it starts
 * and stops without a click of its own. Deterministic.
 */
export function makeSweep(sampleRate, seconds = CAL_SWEEP_SEC) {
  const n = Math.max(64, Math.round(sampleRate * seconds));
  const out = new Float32Array(n);
  const f1 = CAL_SWEEP_F1;
  const f2 = sweepTop(sampleRate);
  const T = n / sampleRate;
  const k = Math.log(f2 / f1);
  const fade = Math.max(1, Math.round(FADE_SEC * sampleRate));
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phase = ((2 * Math.PI * f1 * T) / k) * (Math.exp((t / T) * k) - 1);
    let w = 1;
    if (i < fade) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
    else if (i >= n - fade) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fade);
    out[i] = Math.sin(phase) * w * CAL_SWEEP_GAIN;
  }
  return out;
}

// ─── FFT ───

function nextPow2(n) {
  let m = 1;
  while (m < n) m <<= 1;
  return m;
}

/** In-place iterative radix-2 FFT; `inverse` also divides by the length. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (sign * 2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

/** A sweep's spectrum at FFT size `size`, made once per measurement. */
export function sweepSpectrum(sweep, size) {
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(sweep.subarray(0, Math.min(sweep.length, size)));
  let energy = 0;
  for (let i = 0; i < sweep.length; i++) energy += sweep[i] * sweep[i];
  fft(re, im);
  return { size, n: sweep.length, re, im, energy };
}

/**
 * Find where the sweep starts in `signal`, searching lags [from, to).
 * Returns { lag, score }: `lag` in frames (to a fraction, by a parabola
 * through the envelope's peak), `score` the envelope's peak over its RMS
 * across the window (a peak-to-noise ratio). Null when there is no window.
 */
export function findSweep(signal, spec, from, to) {
  const start = Math.max(0, from | 0);
  const lags = Math.min(to | 0, signal.length - spec.n + 1) - start;
  if (lags <= 1) return null;
  const size = spec.size;
  const segLen = Math.min(lags - 1 + spec.n, size, signal.length - start);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < segLen; i++) re[i] = signal[start + i];
  fft(re, im);
  // Cross-spectrum X * conj(S), kept for positive frequencies only and
  // doubled: its inverse is the correlation's analytic signal, whose
  // magnitude is the envelope.
  const half = size >> 1;
  for (let k = 0; k < size; k++) {
    const xr = re[k];
    const xi = im[k];
    const sr = spec.re[k];
    const si = spec.im[k];
    let g = 2;
    if (k === 0 || k === half) g = 1;
    else if (k > half) g = 0;
    re[k] = (xr * sr + xi * si) * g;
    im[k] = (xi * sr - xr * si) * g;
  }
  fft(re, im, true);
  const count = Math.min(lags, size);
  const env = new Float64Array(count);
  let best = -1;
  let bestLag = -1;
  let sumSq = 0;
  for (let l = 0; l < count; l++) {
    const e = Math.hypot(re[l], im[l]);
    env[l] = e;
    sumSq += e * e;
    if (e > best) { best = e; bestLag = l; }
  }
  if (bestLag < 0 || !(best > 0)) return null;
  let frac = 0;
  if (bestLag > 0 && bestLag < count - 1) {
    const a = env[bestLag - 1];
    const c = env[bestLag + 1];
    const d = a - 2 * best + c;
    if (d < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / d));
  }
  const rms = Math.sqrt(sumSq / count);
  // How much of what arrived under the peak has the sweep's shape: the
  // envelope there over the product of the two energies (1 for an exact
  // copy at any level, near 0 for a sound of another shape).
  let segSq = 0;
  const at = start + bestLag;
  for (let i = 0; i < spec.n && at + i < signal.length; i++) segSq += signal[at + i] * signal[at + i];
  const norm = Math.sqrt(segSq * spec.energy);
  return {
    lag: at + frac,
    score: rms > 0 ? best / rms : Infinity,
    match: norm > 0 ? best / norm : 0,
  };
}

/**
 * Measure each sweep's round trip in a capture.
 *
 * `signal` is mono, starting at context frame `signalStartFrame`;
 * `sweepFrames` are the context frames each sweep was scheduled at.
 * Returns one entry per sweep: { rt, score }, `rt` in seconds or null when
 * the sweep was not found clearly enough (score under CAL_MIN_SCORE).
 */
export function measureRoundTrips(signal, sampleRate, signalStartFrame, sweepFrames, sweep) {
  const maxLag = Math.round(CAL_MAX_RT_SEC * sampleRate);
  const spec = sweepSpectrum(sweep, nextPow2(maxLag + sweep.length));
  return sweepFrames.map((sf) => {
    const rel = sf - signalStartFrame;
    const hit = findSweep(signal, spec, rel, rel + maxLag);
    if (!hit) return { rt: null, score: 0, match: 0 };
    const clear = hit.score >= CAL_MIN_SCORE && hit.match >= CAL_MIN_MATCH;
    return { rt: clear ? (hit.lag - rel) / sampleRate : null, score: hit.score, match: hit.match };
  });
}

/**
 * Was any sound heard while the sweeps played? Compares the loudest 20 ms of
 * the listening windows with the loudest 20 ms before the first sweep was
 * played (nothing the test played can be in it). Returns { heard, ratio },
 * `ratio` the power ratio (Infinity over a silent lead-in).
 */
export function heardDuringTest(signal, sampleRate, signalStartFrame, sweepFrames, sweepLen) {
  const frame = Math.max(1, Math.round(CAL_HEARD_FRAME_SEC * sampleRate));
  const loudest = (from, to) => {
    let peak = 0;
    const a = Math.max(0, from | 0);
    const b = Math.min(signal.length, to | 0);
    for (let s = a; s + frame <= b; s += frame) {
      let acc = 0;
      for (let i = s; i < s + frame; i++) acc += signal[i] * signal[i];
      if (acc / frame > peak) peak = acc / frame;
    }
    return peak;
  };
  const maxLag = Math.round(CAL_MAX_RT_SEC * sampleRate);
  const firstRel = sweepFrames.length ? sweepFrames[0] - signalStartFrame : 0;
  const floor = loudest(0, firstRel);
  let during = 0;
  for (const sf of sweepFrames) {
    const rel = sf - signalStartFrame;
    during = Math.max(during, loudest(rel, rel + maxLag + sweepLen));
  }
  const ratio = floor > 0 ? during / floor : (during > 0 ? Infinity : 0);
  const heard = Math.sqrt(during) >= CAL_HEARD_MIN_RMS && ratio >= CAL_HEARD_RATIO;
  return { heard, ratio };
}

/**
 * Decide a calibration from per-sweep round trips (seconds or null): accept
 * when at least four of five agree within 2 ms of their median, and report
 * the median of those. Drift is the slope of round trip over sweep time.
 *
 * When it fails, `reason` says what was heard, so the message can too:
 *   "nothing-heard"  no sweep was found and no sound rose over the room's;
 *   "no-match"       sound was heard (or a sweep or more was found), but
 *                    fewer than four sweeps were clear enough to measure;
 *   "inconsistent"   four or more were found but did not agree.
 */
export function summariseCalibration(roundTrips, { heard = false, spacingSec = CAL_SPACING_SEC } = {}) {
  const found = roundTrips
    .map((rt, i) => ({ rt, t: i * spacingSec }))
    .filter((p) => Number.isFinite(p.rt));
  const total = roundTrips.length;
  if (found.length < CAL_MIN_AGREE) {
    const reason = found.length || heard ? "no-match" : "nothing-heard";
    return { ok: false, reason, found: found.length, total };
  }
  const m = median(found.map((p) => p.rt));
  const agree = found.filter((p) => Math.abs(p.rt - m) <= CAL_AGREE_SEC);
  if (agree.length < CAL_MIN_AGREE) {
    return { ok: false, reason: "inconsistent", found: found.length, total };
  }
  const roundTripSec = median(agree.map((p) => p.rt));
  return {
    ok: true,
    roundTripSec,
    roundTripMs: Math.round(roundTripSec * 1e4) / 10,
    driftPpm: driftPpm(agree),
    agreeing: agree.length,
    found: found.length,
    total,
  };
}

function driftPpm(points) {
  if (points.length < 2) return 0;
  const n = points.length;
  const mt = points.reduce((s, p) => s + p.t, 0) / n;
  const mr = points.reduce((s, p) => s + p.rt, 0) / n;
  let num = 0;
  let den = 0;
  for (const p of points) {
    num += (p.t - mt) * (p.rt - mr);
    den += (p.t - mt) ** 2;
  }
  return den > 0 ? Math.round((num / den) * 1e6) : 0;
}

/**
 * The whole decision for one capture: find each sweep, check whether
 * anything was heard, and summarise. `scores` are kept for diagnosis.
 */
export function analyseCalibration(signal, sampleRate, signalStartFrame, sweepFrames, sweep) {
  const hits = measureRoundTrips(signal, sampleRate, signalStartFrame, sweepFrames, sweep);
  const { heard } = heardDuringTest(signal, sampleRate, signalStartFrame, sweepFrames, sweep.length);
  const summary = summariseCalibration(hits.map((h) => h.rt), { heard });
  return {
    ...summary,
    heard,
    scores: hits.map((h) => Math.round(h.score * 10) / 10),
    matches: hits.map((h) => Math.round(h.match * 100) / 100),
  };
}

// ─── Latency set by hand ───

/**
 * What the hand-set latency field holds: { clear: true } when it is empty
 * (go back to the browser's estimate), { ms } within 0 to MANUAL_MAX_MS to a
 * tenth of a millisecond, or null when it is not a number.
 */
export function parseManualLatencyMs(value) {
  const text = String(value ?? "").trim().replace(",", ".");
  if (!text) return { clear: true };
  const n = Number(text);
  if (!Number.isFinite(n)) return null;
  return { ms: Math.round(Math.max(0, Math.min(MANUAL_MAX_MS, n)) * 10) / 10 };
}

/**
 * Where a capture's round trip came from: "measured" (the latency test),
 * "manual" (set by hand) or "estimated" (the browser's own figures), from
 * the stored calibration or null. A stored figure from before hand-set
 * latencies existed has no `source` and was measured.
 */
export function latencySourceOf(cal) {
  if (!cal || !Number.isFinite(cal.roundTripMs)) return "estimated";
  return cal.source === "manual" ? "manual" : "measured";
}

/** The take sidecar's latency.source for a capture's latency source. */
export function sidecarLatencySource(source) {
  if (source === "measured") return "calibrated";
  return source === "manual" ? "manual" : "estimated";
}
