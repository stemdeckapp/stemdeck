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
// down, in noise) the burst scored 3.8 to 4.6 against the threshold of 6,
// while the sweep scores 15 to 17 on the same channel. A 100 ms exponential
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

// Longest round trip measured: the whole spacing. Each sweep's search
// window is the lags [0, spacing) after it was played. The next sweep's
// echo cannot peak inside it (its peak is at a lag of at least the spacing);
// at most its first part overlaps the window's end, where a sweep that is
// misaligned with itself correlates only weakly. Bluetooth reaches 300 ms.
export const CAL_MAX_RT_SEC = CAL_SPACING_SEC;
// An echo later than the spacing would land in the next sweep's window and
// read as a short delay. So the test listens through one more, silent slot
// after the last sweep: a sweep found there came back too late to measure.
// It needs the slot, its search window and a sweep's length after the last
// sweep, plus a margin for the recorder's last batch.
export const CAL_LISTEN_AFTER_SEC = CAL_SPACING_SEC + CAL_MAX_RT_SEC + CAL_SWEEP_SEC + 0.05;
export const CAL_AGREE_SEC = 0.002;
export const CAL_MIN_AGREE = 4;

// A sweep counts only when it passes three checks, all made inside the
// sweep's band (bandLimit): the capture and the sweep are both limited to
// it before they are compared, so a DC offset, mains hum or hiss above the
// band plays no part (a cheap USB headset has DC or hum, and the capture
// turns no processing on to remove it).
//
// It stands out (score): the correlation envelope's peak is at least 6
// times its RMS over the search window (the same peak-to-noise ratio of 6
// the 2 ms burst used).
// It has the sweep's shape (shape): the envelope at the peak is at least 0.2
// of the product of the sweep's norm and the norm of the 100 ms of capture
// under it. It is at most 1 for any sound (sweepTemplate).
// It is spread over the whole sweep (part share): cut the sweep into 16
// stretches of time, each a band of about a third of an octave; the largest
// stretch's part of the correlation is at most 0.25 of the sum of all
// parts. A low thump or a kick drum correlates with the sweep's first,
// lowest stretch only, and stands out with a fair shape doing so; a sweep
// heard through even a narrow microphone fills several stretches.
//
// Measured on synthetic captures (latency-math.test.mjs, and the wider
// table the review of #1102 used):
//                                         score         shape         part share
//   clean sweep                           44            1.0           0.07
//   telephone band (300 Hz to 3.4 kHz)    31            0.74          0.11
//   16 kHz Bluetooth band (100 Hz to 7 kHz) 40          0.96          0.08
//   500 Hz to 2.5 kHz                     30            0.65          0.15
//   800 Hz to 2 kHz                       30            0.60          0.20
//   telephone band, 30 dB down, in noise  15 to 17      0.44 to 0.49  0.10 to 0.12
//     the same in twice the noise         8 to 9.9      0.25 to 0.31  0.10 to 0.13
//   steady room noise, no sweep           2.7 to 4.2    0.09 to 0.20
//   a voiced sound on time, five times    4.1 to 4.3    0.12 to 0.19
//   a single click on time, five times    4.3 to 6.6    0.04 to 0.09
//   a 1 kHz tone burst on time            2.9 to 3.1    0.08 to 0.09
//   a 100 ms noise burst on time          6 to 7.1      0.08 to 0.12
//   low thumps (40 to 220 Hz) on time     6 to 8.1      0.20 to 0.24  0.45 to 0.87
//   a 100 BPM kick drum                   6.9 to 7.9    0.17 to 0.24  0.50 to 0.75
//   a linear chirp over the same band     13            0.20 to 0.24  0.31
//   a phone chime, a 220 Hz ring, other exponential chirps: never both
//   score and shape.
// Margins: no room sound passes all three. Of the room sounds that pass the
// first two, the lowest part share is 0.31 (the linear chirp), 0.06 over
// the threshold; the highest part share of a real sweep is 0.20 (800 Hz to
// 2 kHz), 0.05 under it. Of room sounds that stand out, the highest shape
// is 0.24, so the shape check alone would not stop thumps: the part share
// does. A sweep identical to this one would pass, as it should.
export const CAL_MIN_SCORE = 6;
export const CAL_MIN_MATCH = 0.2;
export const CAL_SPREAD_PARTS = 16;
export const CAL_MAX_PART_SHARE = 0.25;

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

// How long the capture's first and last moments are faded before it is
// band-limited (bandLimit).
const EDGE_FADE_SEC = 0.01;

/**
 * `signal` with everything outside the sweep's band (CAL_SWEEP_F1 to its top
 * frequency) removed, by FFT. Both the capture and the sweep are compared
 * inside this band only, so a DC offset, mains hum or hiss above the band
 * plays no part in any check (a cheap headset has DC or hum, and the capture
 * turns no processing on to remove it).
 *
 * The mean is removed and the first and last 10 ms are faded in and out
 * first. A DC offset or hum cut off at the capture's edges is a step there,
 * and a step rings through a brick-wall band limit: it raised the lead-in's
 * level, the floor the "something was heard" check compares against. The
 * frame is zero-padded by at least 4096 frames so the filter's ringing does
 * not wrap onto the start.
 */
export function bandLimit(signal, sampleRate) {
  const n = signal.length;
  const size = nextPow2(n + 4096);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let mean = 0;
  for (let i = 0; i < n; i++) mean += signal[i];
  mean = n ? mean / n : 0;
  const fade = Math.min(n >> 1, Math.round(EDGE_FADE_SEC * sampleRate));
  for (let i = 0; i < n; i++) {
    let w = 1;
    if (i < fade) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
    else if (i >= n - fade) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fade);
    re[i] = (signal[i] - mean) * w;
  }
  fft(re, im);
  const half = size >> 1;
  const lo = Math.ceil((CAL_SWEEP_F1 * size) / sampleRate);
  const hi = Math.floor((sweepTop(sampleRate) * size) / sampleRate);
  for (let k = 0; k <= half; k++) {
    if (k >= lo && k <= hi) continue;
    re[k] = 0; im[k] = 0;
    if (k > 0 && k < half) { re[size - k] = 0; im[size - k] = 0; }
  }
  fft(re, im, true);
  return Float32Array.from(re.subarray(0, n));
}

/**
 * What the capture is correlated with, at FFT size `size`: the sweep limited
 * to its band (`s`, n frames), and its quadrature (`q`: the Hilbert transform
 * of `s`, cut to the same n frames, made exactly orthogonal to `s` and given
 * the same energy). Correlating with s + jq gives the correlation's envelope
 * at any phase, so a microphone or codec that shifts the phase or inverts
 * the polarity does not move the peak. Because s and q are orthogonal, of
 * equal energy and both n frames long, the envelope at a lag is at most the
 * product of the norms of s and of the n frames of capture under it, so the
 * shape check (CAL_MIN_MATCH) is at most 1 for any sound at all.
 */
export function sweepTemplate(sweep, sampleRate, size) {
  const n = sweep.length;
  const pad = 4096;
  const padded = new Float32Array(n + 2 * pad);
  padded.set(sweep, pad);
  const banded = bandLimit(padded, sampleRate);
  const s = Float64Array.from(banded.subarray(pad, pad + n));
  // Hilbert transform of the band-limited sweep: -j on positive
  // frequencies, +j on negative ones.
  const m = nextPow2(banded.length);
  const hr = new Float64Array(m);
  const hi = new Float64Array(m);
  hr.set(banded);
  fft(hr, hi);
  const half = m >> 1;
  for (let k = 0; k < m; k++) {
    const r = hr[k];
    const i = hi[k];
    if (k === 0 || k === half) { hr[k] = 0; hi[k] = 0; }
    else if (k < half) { hr[k] = i; hi[k] = -r; }
    else { hr[k] = -i; hi[k] = r; }
  }
  fft(hr, hi, true);
  const q = Float64Array.from(hr.subarray(pad, pad + n));
  let ss = 0;
  let qs = 0;
  for (let i = 0; i < n; i++) { ss += s[i] * s[i]; qs += q[i] * s[i]; }
  let qq = 0;
  for (let i = 0; i < n; i++) { q[i] -= (qs / ss) * s[i]; qq += q[i] * q[i]; }
  const scale = qq > 0 ? Math.sqrt(ss / qq) : 0;
  for (let i = 0; i < n; i++) q[i] *= scale;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < n && i < size; i++) { re[i] = s[i]; im[i] = q[i]; }
  fft(re, im);
  return { size, n, re, im, energy: ss, s, q };
}

/**
 * The correlation envelope of the band-limited capture `banded` with the
 * template over lags [from, to) (a window), or null when there is none.
 */
function correlateWindow(banded, tpl, from, to) {
  const start = Math.max(0, from | 0);
  const lags = Math.min(to | 0, banded.length - tpl.n + 1) - start;
  if (lags <= 1) return null;
  const size = tpl.size;
  const segLen = Math.min(lags - 1 + tpl.n, size, banded.length - start);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < segLen; i++) re[i] = banded[start + i];
  fft(re, im);
  // X * conj(T): its inverse is sum over i of x[l + i] * conj(t[i]).
  for (let k = 0; k < size; k++) {
    const xr = re[k];
    const xi = im[k];
    const tr = tpl.re[k];
    const ti = tpl.im[k];
    re[k] = xr * tr + xi * ti;
    im[k] = xi * tr - xr * ti;
  }
  fft(re, im, true);
  const count = Math.min(lags, size);
  const env = new Float64Array(count);
  for (let l = 0; l < count; l++) env[l] = Math.hypot(re[l], im[l]);
  return { banded, tpl, start, env };
}

/** The shape check's value at a window's lag index `l` (0 to 1). */
function shapeAt(win, l) {
  const { banded, tpl, start, env } = win;
  let seg = 0;
  const at = start + l;
  for (let i = 0; i < tpl.n && at + i < banded.length; i++) seg += banded[at + i] * banded[at + i];
  const norm = Math.sqrt(seg * tpl.energy);
  return norm > 0 ? Math.min(1, env[l] / norm) : 0;
}

/**
 * How much of the correlation at a window's lag index `l` comes from its
 * largest part, the sweep cut into CAL_SPREAD_PARTS equal stretches of time
 * (each one a band of frequencies, the sweep being a sweep): the largest
 * part's magnitude over the sum of all parts' magnitudes, 1 / parts for a
 * sweep heard evenly, 1 for a sound that matches one stretch only.
 */
function partShareAt(win, l) {
  const { banded, tpl, start } = win;
  const at = start + l;
  const len = Math.floor(tpl.n / CAL_SPREAD_PARTS);
  let total = 0;
  let largest = 0;
  for (let p = 0; p < CAL_SPREAD_PARTS; p++) {
    let cr = 0;
    let ci = 0;
    const end = p === CAL_SPREAD_PARTS - 1 ? tpl.n : (p + 1) * len;
    for (let i = p * len; i < end && at + i < banded.length; i++) {
      const x = banded[at + i];
      cr += x * tpl.s[i];
      ci += x * tpl.q[i];
    }
    const m = Math.hypot(cr, ci);
    total += m;
    if (m > largest) largest = m;
  }
  return total > 0 ? largest / total : 1;
}

/** The highest shape value within `tol` frames of a lag index (shapeAt). */
function shapeNear(win, l, tol) {
  if (!win) return 0;
  let best = 0;
  const a = Math.max(0, Math.round(l - tol));
  const b = Math.min(win.env.length - 1, Math.round(l + tol));
  for (let i = a; i <= b; i++) best = Math.max(best, shapeAt(win, i));
  return best;
}

/**
 * Find where the sweep starts in the band-limited capture `banded`,
 * searching lags [from, to). Returns { lag, score, match, edge, win }:
 * `lag` in frames (to a fraction, by a parabola through the envelope's
 * peak), `score` the envelope's peak over its RMS across the window (a
 * peak-to-noise ratio), `match` the shape check at the peak (see
 * CAL_MIN_MATCH), `edge` true when the peak is the window's first or last
 * lag, `win` the window for later reads. Null when there is no window.
 */
export function findSweep(banded, tpl, from, to) {
  const win = correlateWindow(banded, tpl, from, to);
  if (!win) return null;
  const { env, start } = win;
  const count = env.length;
  let best = -1;
  let bestLag = -1;
  let sumSq = 0;
  for (let l = 0; l < count; l++) {
    sumSq += env[l] * env[l];
    if (env[l] > best) { best = env[l]; bestLag = l; }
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
  return {
    lag: start + bestLag + frac,
    score: rms > 0 ? best / rms : Infinity,
    match: shapeAt(win, bestLag),
    share: partShareAt(win, bestLag),
    // The highest point is the window's first or last lag: the real peak
    // may lie outside it (a sweep just before or after the window).
    edge: bestLag === 0 || bestLag === count - 1,
    win,
  };
}

/**
 * Measure each sweep's round trip in a capture.
 *
 * `signal` is mono, starting at context frame `signalStartFrame`;
 * `sweepFrames` are the context frames each sweep was scheduled at.
 * Returns one entry per sweep: { rt, score, match, stoodOut, win }, `rt` in
 * seconds or null when the sweep was not found clearly enough (both checks,
 * CAL_MIN_SCORE and CAL_MIN_MATCH, and not on the window's edge),
 * `stoodOut` true when the first check alone passed, `win` the window (null
 * when there was none). `banded` is the capture limited to the sweep's band.
 */
export function measureRoundTrips(signal, sampleRate, signalStartFrame, sweepFrames, sweep,
  banded = bandLimit(signal, sampleRate)) {
  const maxLag = Math.round(CAL_MAX_RT_SEC * sampleRate);
  const tpl = sweepTemplate(sweep, sampleRate, nextPow2(maxLag + sweep.length));
  return sweepFrames.map((sf) => {
    const rel = sf - signalStartFrame;
    const hit = findSweep(banded, tpl, rel, rel + maxLag);
    if (!hit) return { rt: null, score: 0, match: 0, share: 1, stoodOut: false, win: null, rel };
    const stoodOut = hit.score >= CAL_MIN_SCORE;
    // A peak on the window's edge is not a measurement: its sweep may sit
    // just outside the window, in the neighbouring slot's range.
    const clear = stoodOut && hit.match >= CAL_MIN_MATCH && hit.share <= CAL_MAX_PART_SHARE && !hit.edge;
    return {
      rt: clear ? (hit.lag - rel) / sampleRate : null,
      score: hit.score, match: hit.match, share: hit.share, stoodOut, win: hit.win, rel,
    };
  });
}

/**
 * Was any sound heard while the sweeps played? Compares the loudest 20 ms of
 * the listening windows with the loudest 20 ms before the first sweep was
 * played (nothing the test played can be in it). Pass the capture limited to
 * the sweep's band (bandLimit), so a DC offset or hum in both does not hide
 * the rise. Returns { heard, ratio }, `ratio` the power ratio (Infinity over
 * a silent lead-in).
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
 *   "no-match"       sound was heard (or a sweep or more was found, or a
 *                    window's peak stood out), but fewer than four sweeps
 *                    were clear enough to measure;
 *   "inconsistent"   four or more were found but did not agree.
 * analyseCalibration adds "too-late" (see CAL_LISTEN_AFTER_SEC).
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
 * Did the sweeps come back later than CAL_MAX_RT_SEC? Then each window holds
 * an earlier sweep's echo, all at the same lag L, and the windows agree on
 * L: a short delay, and a wrong one. The capture runs on through one more,
 * silent slot after the last sweep (CAL_LISTEN_AFTER_SEC), where the last
 * sweep's echo then sits at L too.
 *
 * The slot is read at L only (within CAL_AGREE_SEC), never at its own
 * loudest point: a thump in the slot, from the microphone being held to a
 * speaker as the instructions say, is not at L and does not have the
 * sweep's shape. It is an echo too late to measure when the slot has the
 * sweep's shape at L at least half as clearly as the agreeing windows do,
 * and more clearly than the first window has anything at L: in a real
 * measurement the first sweep is there, while in an echo that late it has
 * not arrived yet. Neither reading depends on the slot passing the score
 * check, so a noisy slot cannot let a late echo save a wrong figure.
 */
function lateEcho(hits, slot, sampleRate) {
  const found = hits.filter((h) => Number.isFinite(h.rt));
  if (found.length < 2 || !slot?.win || !hits[0]?.win) return false;
  const L = median(found.map((h) => h.rt));
  const agreeing = found.filter((h) => Math.abs(h.rt - L) <= CAL_AGREE_SEC);
  if (agreeing.length < 2) return false;
  const tol = CAL_AGREE_SEC * sampleRate;
  const inSlot = shapeNear(slot.win, L * sampleRate, tol);
  const inFirst = shapeNear(hits[0].win, L * sampleRate, tol);
  const typical = median(agreeing.map((h) => h.match));
  return inSlot > inFirst && inSlot >= 0.5 * typical;
}

/**
 * The whole decision for one capture: find each sweep, check whether
 * anything was heard, and summarise. The capture must run on for
 * CAL_LISTEN_AFTER_SEC after the last sweep, for the late-echo check
 * (lateEcho), which turns any answer into "too-late" when the sweeps came
 * back later than CAL_MAX_RT_SEC. `heard` is true when the level rose or any
 * window's peak stood out. `scores` and `matches` are per sweep, kept for
 * diagnosis.
 */
export function analyseCalibration(signal, sampleRate, signalStartFrame, sweepFrames, sweep) {
  const banded = bandLimit(signal, sampleRate);
  const lastFrame = sweepFrames[sweepFrames.length - 1];
  const silentSlot = lastFrame + Math.round(CAL_SPACING_SEC * sampleRate);
  const all = measureRoundTrips(signal, sampleRate, signalStartFrame, [...sweepFrames, silentSlot], sweep, banded);
  const hits = all.slice(0, sweepFrames.length);
  const late = lateEcho(hits, all[all.length - 1], sampleRate);
  const rose = heardDuringTest(banded, sampleRate, signalStartFrame, sweepFrames, sweep.length).heard;
  const heard = rose || late || hits.some((h) => h.stoodOut);
  const summary = late
    ? { ok: false, reason: "too-late", found: hits.filter((h) => Number.isFinite(h.rt)).length, total: hits.length }
    : summariseCalibration(hits.map((h) => h.rt), { heard });
  return {
    ...summary,
    heard,
    scores: hits.map((h) => Math.round(h.score * 10) / 10),
    matches: hits.map((h) => Math.round(h.match * 100) / 100),
    shares: hits.map((h) => Math.round(h.share * 100) / 100),
  };
}

// ─── Latency set by hand ───

/**
 * What the hand-set latency field holds: { clear: true } when it is empty
 * (go back to the browser's estimate), { ms } to a tenth of a millisecond,
 * or null when it is not a number or is outside 0 to MANUAL_MAX_MS. A value
 * out of range is refused, never clamped: a clamped figure would be stored
 * as if the person had typed it.
 */
export function parseManualLatencyMs(value) {
  const text = String(value ?? "").trim().replace(",", ".");
  if (!text) return { clear: true };
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > MANUAL_MAX_MS) return null;
  return { ms: Math.round(n * 10) / 10 };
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

const MONITOR_DELAY_KEY = {
  measured: "rec.monitorDelay.measured",
  manual: "rec.monitorDelay.manual",
  estimated: "rec.monitorDelay.estimated",
};

/** An open input's or a take's latency source; anything unknown is an estimate. */
function latencySourceOfCapture(src) {
  return src.latencySource === "measured" || src.latencySource === "manual" ? src.latencySource : "estimated";
}

/**
 * The recording panel's latency line: { key, ms, source }, or null with no
 * input open. During a take it shows the take's own latency (`take`, the
 * copy startTake made as the take began), since that is the figure the take
 * is placed with even if Settings changed the input's figure since; with no
 * take running it shows the input's current figure (`capture`).
 *
 * `nativeMs` is the delay of the desktop app's engine while that is what is
 * heard (nativeMonitor.js), else null. `nativeMeasured` says that it was
 * measured through a cable; otherwise it is what the buffers make. Takes are still placed with the
 * browser's round trip, so the line keeps saying when that is only an estimate.
 */
export function monitorDelayView(capture, take = null, nativeMs = null, nativeMeasured = false) {
  const src = take || capture;
  if (nativeMs !== null) {
    const estimated = !!src && latencySourceOfCapture(src) === "estimated";
    const key = nativeMeasured ? "rec.monitorDelay.nativeMeasured" : "rec.monitorDelay.native";
    return { key: estimated ? `${key}Estimated` : key, ms: nativeMs, source: "native" };
  }
  if (!src) return null;
  const source = latencySourceOfCapture(src);
  const rt = Number.isFinite(src.roundTripSeconds) ? src.roundTripSeconds : 0;
  return { key: MONITOR_DELAY_KEY[source], ms: Math.round(rt * 1000), source };
}

/** The take sidecar's latency.source for a capture's latency source. */
export function sidecarLatencySource(source) {
  if (source === "measured") return "calibrated";
  return source === "manual" ? "manual" : "estimated";
}
