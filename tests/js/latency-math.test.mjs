// The loopback latency test's detection (static/js/capture/latencyMath.js,
// #1102), on synthetic captures with a known delay.
//
// What it proves:
//   - a clean sweep, a telephone-band sweep (high-passed at 300 Hz and
//     low-passed at 3.4 kHz, as a headset or a Bluetooth link hears it), an
//     attenuated sweep under noise, a sweep whose start was cut by a noise
//     gate, and a polarity-inverted one are all found, and the delay read
//     from them is right within the tolerance stated at each check;
//   - room noise, noise bursts, tone bursts and single clicks, even when
//     they arrive at exactly the right moments five times over, are
//     rejected: the check that stops a room sound from being taken for the
//     test sound is as strict as it was;
//   - a failed test says what was heard: nothing, or sound with no clear
//     match, or matches that disagree;
//   - the old 2 ms burst is not found through the telephone-band channel
//     that the sweep is found through (the bug itself).
//
// Run:  node tests/js/latency-math.test.mjs

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  makeSweep, fft, measureRoundTrips, heardDuringTest, summariseCalibration, analyseCalibration,
  parseManualLatencyMs, latencySourceOf, sidecarLatencySource,
  CAL_SWEEPS, CAL_SPACING_SEC, CAL_SWEEP_SEC, CAL_MIN_SCORE, CAL_MIN_MATCH, CAL_MAX_RT_SEC, MANUAL_MAX_MS,
  CAL_LISTEN_AFTER_SEC, monitorDelayView, CAL_MAX_PART_SHARE,
} from "../../static/js/capture/latencyMath.js";
import { monitorLatency } from "../../static/js/fx/inputChainModel.js";
import { buildSidecar, startTake, onTakeAudio } from "../../static/js/capture/takeRecorder.js";
import { runCalibration } from "../../static/js/capture/latencyCalibration.js";
import { TRANSLATIONS } from "../../static/js/i18n.js";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};

// ─── Synthetic channel ───

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s / 0xffffffff) * 2 - 1; };
}

// RBJ biquad, Butterworth Q. Two in a row make a 4th-order filter, which is
// steeper than a headset microphone's own roll-off.
function biquad(x, rate, type, f0) {
  const w = (2 * Math.PI * f0) / rate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  let b0, b1, b2;
  if (type === "lp") { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; }
  else { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; }
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
const telephoneBand = (x, rate) =>
  biquad(biquad(biquad(biquad(x, rate, "hp", 300), rate, "hp", 300), rate, "lp", 3400), rate, "lp", 3400);

/**
 * A capture of the test: the capture starts at context frame 1000, the
 * first sound is played 0.3 s later, then every CAL_SPACING_SEC. `sound` is
 * what arrives (the sweep, or an impostor), `delaySec` after it was played,
 * through `channel` (a filter on the arriving sound only), times `gain`,
 * over uniform noise of peak `noise`.
 */
function capture({
  rate = 48000, delaySec = 0.0234, gain = 1, noise = 0.003, sound = null, channel = null,
  missing = [], seed = 7, roomNoise = null,
} = {}) {
  const sweep = makeSweep(rate);
  const arriving = sound ? sound(rate) : sweep;
  const startFrame = 1000;
  const t0 = startFrame + Math.round(0.3 * rate);
  const sweepFrames = Array.from({ length: CAL_SWEEPS }, (_, k) => t0 + Math.round(k * CAL_SPACING_SEC * rate));
  const len = Math.round((0.3 + (CAL_SWEEPS - 1) * CAL_SPACING_SEC + CAL_LISTEN_AFTER_SEC) * rate);
  let arrived = new Float32Array(len);
  sweepFrames.forEach((sf, k) => {
    if (missing.includes(k)) return;
    const at = sf - startFrame + Math.round(delaySec * rate);
    for (let i = 0; i < arriving.length && at + i < len; i++) arrived[at + i] += arriving[i] * gain;
  });
  if (channel) arrived = channel(arrived, rate);
  const rnd = rng(seed);
  for (let i = 0; i < len; i++) arrived[i] += rnd() * noise;
  if (roomNoise) roomNoise(arrived, rate, startFrame, sweepFrames);
  return { sig: arrived, rate, startFrame, sweepFrames, sweep };
}

const analyse = (c) => analyseCalibration(c.sig, c.rate, c.startFrame, c.sweepFrames, c.sweep);
const ms = (s) => (s * 1000).toFixed(3);

// ─── The sweep ───
{
  const s = makeSweep(48000);
  check("sweep is 100 ms", s.length === Math.round(48000 * CAL_SWEEP_SEC), String(s.length));
  check("sweep is deterministic", makeSweep(48000)[1234] === s[1234]);
  check("sweep starts and ends silent (faded)", Math.abs(s[0]) < 1e-6 && Math.abs(s[s.length - 1]) < 1e-3);
  let peak = 0;
  for (const v of s) peak = Math.max(peak, Math.abs(v));
  check("sweep peaks at -8 dBFS", Math.abs(peak - 0.4) < 0.01, String(peak));
  // Energy in the telephone band: an exponential sweep spends equal time per
  // octave, so 300 Hz to 3.4 kHz (3.5 of 5.6 octaves) holds most of it.
  const band = telephoneBand(s, 48000);
  const e = (x) => x.reduce((a, v) => a + v * v, 0);
  const share = e(band) / e(s);
  check("over 45% of the sweep's energy survives a telephone band", share > 0.45, share.toFixed(3));
  console.log(`      telephone-band share of the sweep's energy: ${(share * 100).toFixed(1)}%`);
}

// ─── FFT ───
{
  const re = Float64Array.from([1, 2, 3, 4, 0, 0, 0, 0]);
  const im = new Float64Array(8);
  fft(re, im);
  check("FFT DC bin is the sum", Math.abs(re[0] - 10) < 1e-12 && Math.abs(im[0]) < 1e-12);
  fft(re, im, true);
  check("inverse FFT gives the input back", [1, 2, 3, 4, 0, 0, 0, 0].every((v, i) => Math.abs(re[i] - v) < 1e-12));
}

// ─── Found, and the delay is right ───
{
  const c = capture({ delaySec: 0.0234 });
  const res = analyse(c);
  check("clean sweep: calibrates", res.ok && res.agreeing === 5, JSON.stringify(res));
  // Tolerance 0.05 ms: the envelope's peak is interpolated to a fraction of
  // a frame (one frame is 0.021 ms at 48 kHz).
  check("clean sweep: 23.4 ms within 0.05 ms", Math.abs(res.roundTripSec - 0.0234) <= 0.00005, ms(res.roundTripSec));
  check("clean sweep: no drift", res.driftPpm === 0, String(res.driftPpm));
  console.log(`      clean sweep scores ${res.scores.join(", ")}`);
}
{
  // The bug's channel: a headset microphone or a Bluetooth link. The 4th
  // order filters add their own group delay (a fraction of a millisecond),
  // which is real latency too, so the tolerance is 1 ms against the pure
  // delay, half of the 2 ms the sweeps must agree within.
  const c = capture({ rate: 44100, delaySec: 0.0612, gain: 0.5, noise: 0.01, channel: telephoneBand });
  const res = analyse(c);
  check("telephone band: calibrates", res.ok && res.agreeing === 5, JSON.stringify(res));
  check("telephone band: 61.2 ms within 1 ms", res.ok && Math.abs(res.roundTripSec - 0.0612) <= 0.001, ms(res.roundTripSec));
  console.log(`      telephone band: read ${ms(res.roundTripSec)} ms for 61.200, scores ${res.scores.join(", ")}`);
}
{
  // Attenuated 30 dB under noise of about the same level as the sweep: the
  // 100 ms sweep's processing gain still finds every one.
  const c = capture({ delaySec: 0.0415, gain: 0.03, noise: 0.02, channel: telephoneBand, seed: 11 });
  const res = analyse(c);
  check("attenuated under noise: calibrates", res.ok, JSON.stringify(res));
  check("attenuated under noise: 41.5 ms within 1 ms", res.ok && Math.abs(res.roundTripSec - 0.0415) <= 0.001, ms(res.roundTripSec));
  console.log(`      attenuated: read ${ms(res.roundTripSec)} ms for 41.500, scores ${res.scores.join(", ")}`);
}
{
  // A Bluetooth headset's 300 ms.
  const c = capture({ delaySec: 0.3, gain: 0.3, noise: 0.005, channel: telephoneBand });
  const res = analyse(c);
  check("300 ms Bluetooth delay: within 1 ms", res.ok && Math.abs(res.roundTripSec - 0.3) <= 0.001, ms(res.roundTripSec));
  // The search covers the whole 600 ms spacing (it stopped at 500 ms, and
  // 500.5 to 520 ms read as "no clear match, hold the microphone closer").
  check("the search covers the whole spacing", CAL_MAX_RT_SEC === CAL_SPACING_SEC && CAL_MAX_RT_SEC === 0.6);
  for (const d of [0.45, 0.5005, 0.51, 0.52, 0.55, 0.59, 0.5995]) {
    const r = analyse(capture({ delaySec: d, gain: 0.3, noise: 0.005, channel: telephoneBand }));
    check(`${(d * 1000).toFixed(1)} ms: measured within 1 ms`, r.ok && Math.abs(r.roundTripSec - d) <= 0.001, JSON.stringify(r));
  }
  // Later than the spacing, each window holds the previous sweep's echo and
  // the four would agree on a short, wrong delay. The silent slot after the
  // last sweep catches it.
  for (const d of [0.605, 0.65, 0.75, 1.0, 1.5]) {
    const r = analyse(capture({ delaySec: d, gain: 0.3, noise: 0.005, channel: telephoneBand }));
    check(`${(d * 1000).toFixed(0)} ms: too late, never a short delay`, !r.ok && r.reason === "too-late", JSON.stringify(r));
  }
}
{
  // A cheap USB headset with processing off: a DC offset or mains hum under
  // a faint telephone-band sweep. The matched filter ignores both; the shape
  // check must too, and so must the "something was heard" check.
  const faint = { delaySec: 0.0415, gain: 0.03, noise: 0.02, channel: telephoneBand, seed: 11 };
  const addDc = (v) => (x) => { for (let i = 0; i < x.length; i++) x[i] += v; };
  const addHum = (v) => (x, rate) => { for (let i = 0; i < x.length; i++) x[i] += v * Math.sin((2 * Math.PI * 50 * i) / rate); };
  for (const [name, extra] of [
    ["DC offset 0.02", { roomNoise: addDc(0.02) }],
    ["DC offset 0.1", { roomNoise: addDc(0.1) }],
    ["50 Hz hum 0.02", { roomNoise: addHum(0.02) }],
    ["50 Hz hum 0.1", { roomNoise: addHum(0.1) }],
    ["twice the noise (0.04)", { noise: 0.04 }],
  ]) {
    const r = analyse(capture({ ...faint, ...extra }));
    check(`faint sweep with ${name}: calibrates, 41.5 ms within 1 ms`, r.ok && Math.abs(r.roundTripSec - 0.0415) <= 0.001, JSON.stringify(r));
    console.log(`      faint sweep with ${name}: scores ${r.scores.join(", ")}, shape ${r.matches.join(", ")}`);
  }
  // Weaker still: some windows stand out but too few pass the shape check.
  // The sweep was heard, so the answer is "no clear match", never "nothing
  // was heard".
  const weak = analyse(capture({ ...faint, noise: 0.06, roomNoise: addDc(0.05) }));
  check("windows that stood out: no-match, not nothing-heard",
    !weak.ok && weak.reason === "no-match" && weak.heard && weak.scores.some((s) => s >= CAL_MIN_SCORE), JSON.stringify(weak));
}
{
  // A noise gate or voice processing that eats the first 30 ms of every
  // sound: the rest of the sweep still lines up at the same lag.
  const gate = (x, rate) => {
    const out = telephoneBand(x, rate);
    let quiet = 0;
    const cut = Math.round(0.03 * rate);
    for (let i = 0; i < out.length; i++) {
      quiet = Math.abs(x[i]) > 1e-6 ? quiet + 1 : 0;
      if (quiet > 0 && quiet <= cut) out[i] = 0;
    }
    return out;
  };
  const res = analyse(capture({ delaySec: 0.0333, gain: 0.5, noise: 0.005, channel: gate }));
  check("onset cut by a gate: 33.3 ms within 1 ms", res.ok && Math.abs(res.roundTripSec - 0.0333) <= 0.001, JSON.stringify(res));
}
{
  // Some headsets invert polarity; the envelope does not care.
  const invert = (x, rate) => telephoneBand(x, rate).map((v) => -v);
  const res = analyse(capture({ delaySec: 0.0278, gain: 0.5, noise: 0.005, channel: invert }));
  check("inverted polarity: 27.8 ms within 1 ms", res.ok && Math.abs(res.roundTripSec - 0.0278) <= 0.001, JSON.stringify(res));
}
{
  const res = analyse(capture({ missing: [2] }));
  check("one sweep lost: four still calibrate", res.ok && res.agreeing === 4 && res.found === 4, JSON.stringify(res));
}

// ─── Room sounds are not the test sound ───
// Each arrives five times at exactly the moment the sweep would, the worst
// case for the 4-of-5 agreement: only the shape check can stop them.
const noiseBurst = (rate) => {
  const n = Math.round(CAL_SWEEP_SEC * rate);
  const r = rng(99);
  return Float32Array.from({ length: n }, () => r() * 0.4);
};
const toneBurst = (rate) => Float32Array.from({ length: Math.round(CAL_SWEEP_SEC * rate) }, (_, i) => 0.4 * Math.sin((2 * Math.PI * 1000 * i) / rate));
// The old test sound: a 2 ms Hann-windowed noise burst, like a knock.
const click = (rate) => {
  const n = Math.max(8, Math.round(rate * 0.002));
  let s = 0x9e3779b9;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    out[i] = ((s / 0xffffffff) * 2 - 1) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))) * 0.9;
  }
  return out;
};
// A voiced sound: a 150 Hz pulse train through a 200 Hz to 900 Hz formant.
const voiced = (rate) => {
  const n = Math.round(CAL_SWEEP_SEC * rate);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i += Math.round(rate / 150)) x[i] = 2;
  return biquad(biquad(x, rate, "lp", 900), rate, "hp", 200);
};
const impostors = [
  ["a noise burst", noiseBurst, null],
  ["a telephone-band noise burst", noiseBurst, telephoneBand],
  ["a 1 kHz tone burst", toneBurst, null],
  ["a voiced sound", voiced, null],
  ["a single click", click, null],
  ["a telephone-band click", click, telephoneBand],
];
let worstShape = 0;
let worstStandingShape = 0;
const addDcHum = (x, rate) => {
  for (let i = 0; i < x.length; i++) x[i] += 0.05 + 0.05 * Math.sin((2 * Math.PI * 50 * i) / rate);
};
for (const [name, sound, channel] of impostors) {
  for (const [how, extra] of [["", {}], [" over DC and hum", { roomNoise: addDcHum }]]) {
    const res = analyse(capture({ sound, channel, noise: 0.002, ...extra }));
    worstShape = Math.max(worstShape, ...res.matches);
    res.scores.forEach((s, i) => { if (s >= CAL_MIN_SCORE) worstStandingShape = Math.max(worstStandingShape, res.matches[i]); });
    check(`${name}${how} five times on time: rejected`, !res.ok && res.found === 0, JSON.stringify(res));
    check(`${name}${how}: says sound was heard but did not match`, res.reason === "no-match" && res.heard, JSON.stringify(res));
    check(`${name}${how}: never the sweep's shape`, res.matches.every((m) => m < CAL_MIN_MATCH), res.matches.join(", "));
    console.log(`      ${name}${how}: scores ${res.scores.join(", ")}, shape ${res.matches.join(", ")}`);
  }
}
// Margin: a room sound that stands out stays well under the shape threshold.
check("room sounds that stand out: shape at least 0.05 under the threshold",
  worstStandingShape <= CAL_MIN_MATCH - 0.05, worstStandingShape.toFixed(2));
console.log(`      worst shape of a room sound that stood out: ${worstStandingShape.toFixed(2)} (threshold ${CAL_MIN_MATCH})`);
{
  // A noise burst as long as the sweep, on time, stands out as much as a
  // faint sweep does: the peak-to-noise check alone would take it. The shape
  // check is what stops it, so it must never be loosened on its own.
  const res = analyse(capture({ sound: noiseBurst, noise: 0.002 }));
  check("a noise burst passes the stand-out check alone", res.scores.every((s) => s >= CAL_MIN_SCORE), res.scores.join(", "));
  check("and fails the shape check", res.found === 0 && res.matches.every((m) => m < CAL_MIN_MATCH), res.matches.join(", "));
  check("the thresholds are 6 and 0.2", CAL_MIN_SCORE === 6 && CAL_MIN_MATCH === 0.2);
}
{
  // Room noise all along (a fan, traffic) and no sweep at all.
  const res = analyse(capture({ gain: 0, noise: 0.05 }));
  check("steady room noise and no sweep: nothing heard", !res.ok && res.reason === "nothing-heard" && !res.heard, JSON.stringify(res));
  check("steady room noise: never stands out", Math.max(...res.scores) < CAL_MIN_SCORE, res.scores.join(", "));
  worstShape = Math.max(worstShape, ...res.matches);
  // Telephone-band room noise correlates more with the sweep by chance
  // (fewer independent frequencies): the worst case for the shape check.
  const band = capture({
    gain: 0, noise: 0,
    roomNoise: (x, rate) => {
      const r = rng(3);
      const n = telephoneBand(Float32Array.from({ length: x.length }, () => r() * 0.2), rate);
      for (let i = 0; i < x.length; i++) x[i] += n[i];
    },
  });
  const rb = analyse(band);
  check("telephone-band room noise: rejected", !rb.ok && rb.found === 0, JSON.stringify(rb));
  check("telephone-band room noise: never stands out", Math.max(...rb.scores) < CAL_MIN_SCORE, rb.scores.join(", "));
  worstShape = Math.max(worstShape, ...rb.matches);
  // Room sounds at random moments (speech, a door): heard, never matched.
  const knocks = (x, rate) => {
    const r = rng(5);
    for (let k = 0; k < 40; k++) {
      const at = Math.floor(((r() + 1) / 2) * (x.length - rate * 0.05));
      const len = Math.round(rate * (0.005 + ((r() + 1) / 2) * 0.04));
      for (let i = 0; i < len; i++) x[at + i] += r() * 0.3;
    }
  };
  const res2 = analyse(capture({ gain: 0, noise: 0.002, roomNoise: knocks }));
  check("random room sounds and no sweep: rejected", !res2.ok && res2.found === 0, JSON.stringify(res2));
  worstShape = Math.max(worstShape, ...res2.matches);
  console.log(`      worst room-sound shape: ${worstShape.toFixed(2)} (threshold ${CAL_MIN_MATCH})`);
}

// ─── Review of 5b8dab3: thumps, the late-echo slot, band-limit edges ───
const addAt = (x, snd, at) => { for (let i = 0; i < snd.length && at + i < x.length; i++) if (at + i >= 0) x[at + i] += snd[i]; };
const thump = (f, tau, A = 0.5) => (rate) =>
  Float32Array.from({ length: Math.round(0.3 * rate) }, (_, i) => A * Math.exp(-i / rate / tau) * Math.sin((2 * Math.PI * f * i) / rate));
const expChirp = (f1, f2, T, A = 0.4) => (rate) => {
  const n = Math.round(T * rate);
  const k = Math.log(f2 / f1);
  return Float32Array.from({ length: n }, (_, i) => {
    const t = i / rate;
    return A * Math.sin(((2 * Math.PI * f1 * T) / k) * (Math.exp((t / T) * k) - 1)) * Math.min(1, i / 200, (n - i) / 200);
  });
};
const linChirp = (f1, f2, T, A = 0.4) => (rate) => {
  const n = Math.round(T * rate);
  return Float32Array.from({ length: n }, (_, i) => {
    const t = i / rate;
    return A * Math.sin(2 * Math.PI * (f1 * t + ((f2 - f1) * t * t) / (2 * T))) * Math.min(1, i / 200, (n - i) / 200);
  });
};
const chime = (rate) => Float32Array.from({ length: Math.round(0.4 * rate) }, (_, i) => {
  const t = i / rate;
  return 0.4 * Math.exp(-t / 0.12) * (Math.sin(2 * Math.PI * 1318 * t) + 0.5 * Math.sin(2 * Math.PI * 2637 * t) + 0.3 * Math.sin(2 * Math.PI * 1760 * t));
});
const ring220 = (rate) => Float32Array.from({ length: Math.round(0.3 * rate) }, (_, i) => 0.5 * Math.exp(-i / rate / 0.1) * Math.sin((2 * Math.PI * 220 * i) / rate));
const bandPass = (lo, hi) => (x, rate) => biquad(biquad(biquad(biquad(x, rate, "hp", lo), rate, "hp", lo), rate, "lp", hi), rate, "lp", hi);
{
  // 1. One thump after the last sweep, from handling the microphone as the
  // instructions say: the late-echo slot is read at the lag the sweeps agree
  // on, where the thump is not, so a good measurement stands.
  for (const [f, tau, A] of [[90, 0.01, 0.5], [150, 0.02, 0.2], [220, 0.01, 0.1], [90, 0.01, 0.05]]) {
    for (const tel of [true, false]) {
      const r = analyse(capture({
        delaySec: 0.0415, gain: tel ? 0.03 : 0.3, noise: 0.005, channel: tel ? telephoneBand : null,
        roomNoise: (x, rate, start, frames) => addAt(x, thump(f, tau, A)(rate), frames[4] - start + Math.round(0.85 * rate)),
      }));
      check(`one ${f} Hz thump after the last sweep (${tel ? "telephone band" : "full band"}): still measured, 41.5 ms within 1 ms`,
        r.ok && Math.abs(r.roundTripSec - 0.0415) <= 0.001, JSON.stringify(r));
    }
  }
  // A round trip over the spacing never saves a figure, even when the slot's
  // sweep is too noisy to pass the checks on its own (it used to save
  // d - 600 ms in 3 of 40 noisy runs at 650 ms).
  let wrong = 0;
  for (const d of [0.65, 0.9]) {
    for (let s = 1; s <= 40; s++) {
      const r = analyse(capture({ delaySec: d, gain: 0.03, noise: 0.055, channel: telephoneBand, seed: s * 7919 }));
      if (r.ok) wrong++;
    }
  }
  check("80 noisy runs at 650 and 900 ms: no figure saved", wrong === 0, `${wrong} saved`);
}
{
  // 2. Low thumps and a kick drum, on time five times: they stand out and
  // can have a fair shape, but only in the sweep's lowest stretch.
  for (const [f, tau] of [[40, 0.005], [40, 0.06], [90, 0.02], [150, 0.005], [220, 0.01]]) {
    const r = analyse(capture({ sound: thump(f, tau), gain: 1, noise: 0.002 }));
    check(`a ${f} Hz thump (${tau * 1000} ms) five times on time: rejected`, !r.ok && r.found === 0, JSON.stringify(r));
    check(`a ${f} Hz thump: shape never over 1`, r.matches.every((m) => m <= 1), r.matches.join(","));
  }
  for (const [f, tau] of [[60, 0.01], [90, 0.02], [150, 0.02]]) {
    // At 100 BPM (one beat every 600 ms), through every window and the slot.
    const r = analyse(capture({
      gain: 0, noise: 0.002,
      roomNoise: (x, rate, start, frames) => {
        for (let k = -1; k < 8; k++) addAt(x, thump(f, tau)(rate), frames[0] - start + Math.round((0.12 + k * 0.6) * rate));
      },
    }));
    check(`a ${f} Hz kick drum at 100 BPM: rejected`, !r.ok && r.found === 0, JSON.stringify(r));
  }
  const others = [
    ["a linear chirp over the same band", linChirp(200, 10000, 0.1)],
    ["a linear chirp, 800 Hz to 2.5 kHz", linChirp(800, 2500, 0.15)],
    ["an exponential chirp, 500 Hz to 5 kHz", expChirp(500, 5000, 0.08)],
    ["a falling exponential chirp", (rate) => expChirp(500, 5000, 0.08)(rate).reverse()],
    ["a slow exponential chirp, 300 Hz to 6 kHz", expChirp(300, 6000, 0.3)],
    ["a phone chime", chime],
    ["a 220 Hz ring", ring220],
  ];
  for (const [name, sound] of others) {
    for (const channel of [null, telephoneBand]) {
      const r = analyse(capture({ sound, channel, noise: 0.002 }));
      check(`${name}${channel ? " (telephone band)" : ""} five times on time: rejected`, !r.ok && r.found === 0, JSON.stringify(r));
    }
  }
  // Real sweeps through narrow microphones keep passing the part-share check,
  // with a margin.
  let worstReal = 0;
  for (const [name, lo, hi] of [["800 Hz to 2 kHz", 800, 2000], ["500 Hz to 2.5 kHz", 500, 2500],
    ["200 Hz to 1 kHz", 200, 1000], ["2 to 8 kHz", 2000, 8000], ["100 Hz to 7 kHz", 100, 7000]]) {
    const r = analyse(capture({ delaySec: 0.0415, channel: bandPass(lo, hi), gain: 0.5, noise: 0.01 }));
    worstReal = Math.max(worstReal, ...(r.shares || [1]));
    check(`a sweep heard only from ${name}: measured, 41.5 ms within 1 ms`, r.ok && Math.abs(r.roundTripSec - 0.0415) <= 0.001, JSON.stringify(r));
  }
  check("real sweeps: part share at least 0.04 under the threshold", worstReal <= CAL_MAX_PART_SHARE - 0.04, worstReal.toFixed(2));
  // The linear chirp passes score and shape: it is the closest room sound to
  // the part-share threshold.
  const lin = analyse(capture({ sound: linChirp(200, 10000, 0.1), noise: 0.002 }));
  const passTwo = lin.scores.map((s, i) => i).filter((i) => lin.scores[i] >= CAL_MIN_SCORE && lin.matches[i] >= CAL_MIN_MATCH);
  check("a linear chirp passes score and shape, and is stopped by the part share with a margin",
    passTwo.length >= 4 && passTwo.every((i) => (lin.shares || [])[i] >= CAL_MAX_PART_SHARE + 0.05) && lin.found === 0, JSON.stringify(lin));
  console.log(`      part share: worst real sweep ${worstReal.toFixed(2)}, linear chirp ${Math.min(...passTwo.map((i) => (lin.shares || [])[i])).toFixed(2)}, threshold ${CAL_MAX_PART_SHARE}`);
}
{
  // 3. A DC offset with a faint tone in each window and no sweep: the tone
  // was heard, so "no clear match", not "nothing was heard". The band limit
  // used to ring from the DC step at the capture's start and raise the
  // lead-in's level above the tone.
  for (const dc of [0.02, 0.05]) {
    const r = analyse(capture({
      gain: 0, noise: 0.001,
      roomNoise: (x, rate, start, frames) => {
        for (let i = 0; i < x.length; i++) x[i] += dc;
        for (const sf of frames) {
          addAt(x, Float32Array.from({ length: Math.round(0.1 * rate) }, (_, i) => 0.003 * Math.sin((2 * Math.PI * 1000 * i) / rate)), sf - start + Math.round(0.05 * rate));
        }
      },
    }));
    check(`DC ${dc} and a faint tone in each window: heard, no clear match`, !r.ok && r.reason === "no-match" && r.heard, JSON.stringify(r));
  }
}

// ─── What was heard ───
{
  const silent = capture({ gain: 0, noise: 0 });
  const res = analyse(silent);
  check("digital silence: nothing heard", !res.ok && res.reason === "nothing-heard" && res.found === 0, JSON.stringify(res));
  const h = heardDuringTest(silent.sig, silent.rate, silent.startFrame, silent.sweepFrames, silent.sweep.length);
  check("digital silence: ratio 0", !h.heard && h.ratio === 0, JSON.stringify(h));
  // A sweep that arrives far too quietly to measure, but makes the level move.
  const faint = capture({ sound: noiseBurst, gain: 0.05, noise: 0.002 });
  const hf = heardDuringTest(faint.sig, faint.rate, faint.startFrame, faint.sweepFrames, faint.sweep.length);
  check("a faint sound over a quiet room is heard", hf.heard && hf.ratio > 4, JSON.stringify(hf));
  check("summary: nothing found, nothing heard", summariseCalibration([null, null, null, null, null]).reason === "nothing-heard");
  const nm = summariseCalibration([null, null, null, null, null], { heard: true });
  check("summary: heard but no match, with the count", nm.reason === "no-match" && nm.found === 0 && nm.total === 5, JSON.stringify(nm));
  const two = summariseCalibration([0.02, null, 0.02, null, null]);
  check("summary: two of five matched is no-match even if the level did not rise", two.reason === "no-match" && two.found === 2, JSON.stringify(two));
  const spread = summariseCalibration([0.020, 0.030, 0.040, 0.050, 0.060]);
  check("summary: found but disagreeing is inconsistent", spread.reason === "inconsistent" && spread.found === 5, JSON.stringify(spread));
  const ok = summariseCalibration([0.0230, 0.0231, 0.0229, 0.0230, 0.0400]);
  check("summary: an outlier is dropped", ok.ok && Math.abs(ok.roundTripSec - 0.0230) < 1e-9, JSON.stringify(ok));
  const drift = summariseCalibration([0.0230, 0.02301, 0.02302, 0.02303, 0.02304]);
  check("summary: drift is the slope in ppm", drift.ok && drift.driftPpm === 17, String(drift.driftPpm));
}

// ─── The bug: the old 2 ms burst through the same channel ───
{
  // The old detector, as it was: time-domain correlation with the burst,
  // peak over RMS, threshold 6, through the headset channel the sweep is
  // found through above at the same playback level.
  const findBurst = (signal, burst, from, to) => {
    const n = burst.length;
    const end = Math.min(signal.length - n, to);
    let best = -1, bestLag = -1, sumSq = 0, count = 0;
    for (let lag = from; lag < end; lag++) {
      let acc = 0;
      for (let i = 0; i < n; i++) acc += signal[lag + i] * burst[i];
      sumSq += acc * acc; count++;
      if (Math.abs(acc) > best) { best = Math.abs(acc); bestLag = lag; }
    }
    return { lag: bestLag, score: best / Math.sqrt(sumSq / count) };
  };
  const conditions = { rate: 48000, delaySec: 0.0415, gain: 0.03, noise: 0.02, channel: telephoneBand, seed: 11 };
  const old = capture({ ...conditions, sound: click });
  const burst = click(48000);
  const maxLag = Math.round(CAL_MAX_RT_SEC * 48000);
  const oldScores = old.sweepFrames.map((sf) => {
    const rel = sf - old.startFrame;
    return findBurst(old.sig, burst, rel, rel + maxLag).score;
  });
  const oldFound = oldScores.filter((s) => s >= 6).length;
  check("old burst through a headset channel: under 4 of 5 found (the bug)", oldFound < 4, oldScores.map((s) => s.toFixed(1)).join(", "));
  const now = analyse(capture(conditions));
  check("the sweep through the same channel: all 5 found", now.found === 5, JSON.stringify(now));
  console.log(`      same channel, old burst scores ${oldScores.map((s) => s.toFixed(1)).join(", ")}; sweep ${now.scores.join(", ")}`);
}

// ─── Measured round trips per sweep ───
{
  const c = capture({ delaySec: 0.05 });
  const hits = measureRoundTrips(c.sig, c.rate, c.startFrame, c.sweepFrames, c.sweep);
  check("one result per sweep, each with a score", hits.length === CAL_SWEEPS && hits.every((h) => h.score > CAL_MIN_SCORE));
}

// ─── A latency set by hand ───
{
  check("empty clears", parseManualLatencyMs("").clear === true && parseManualLatencyMs("  ").clear === true);
  check("a number is kept to 0.1 ms", parseManualLatencyMs("62.34").ms === 62.3);
  check("a decimal comma is read", parseManualLatencyMs("12,5").ms === 12.5);
  // Out of range is refused, never clamped and stored as if typed.
  check("negative is refused", parseManualLatencyMs("-5") === null);
  check(`over ${MANUAL_MAX_MS} ms is refused`, parseManualLatencyMs("5000") === null && parseManualLatencyMs("1000.1") === null);
  check("0 and the maximum are kept", parseManualLatencyMs("0").ms === 0 && parseManualLatencyMs(String(MANUAL_MAX_MS)).ms === MANUAL_MAX_MS);
  check("not a number is refused", parseManualLatencyMs("abc") === null);
  check("no stored figure: estimated", latencySourceOf(null) === "estimated");
  check("a stored figure from before #1102 was measured", latencySourceOf({ roundTripMs: 12.3 }) === "measured");
  check("a hand-set figure is manual", latencySourceOf({ roundTripMs: 40, source: "manual" }) === "manual");
  check("a figure that is not a number: estimated", latencySourceOf({ roundTripMs: "x", source: "manual" }) === "estimated");
  check("sidecar: measured stays 'calibrated' for the backend", sidecarLatencySource("measured") === "calibrated");
  check("sidecar: manual", sidecarLatencySource("manual") === "manual");
  check("sidecar: anything else is estimated", sidecarLatencySource(undefined) === "estimated");
  const sc = buildSidecar({
    mapping: { startCtxTime: 1, startOffset: 0, rate: 1, pipelineLatencySeconds: 0 },
    ctxTimeAtFrame0: 1, perfMsAtFrame0: 0, frames: 4800,
    capture: { sampleRate: 48000, channels: 1, roundTripSeconds: 0.04, latencySource: "manual", calibration: { roundTripMs: 40, source: "manual" }, estimate: {} },
    dropped: 0,
  });
  check("a take recorded on a hand-set latency says manual", sc.latency.source === "manual" && sc.latency.round_trip_ms === 40, JSON.stringify(sc.latency));
  const m = monitorLatency({ roundTripSec: 0.04, source: "manual" });
  check("the monitor line knows a hand-set latency", m.source === "manual" && m.measured === false, JSON.stringify(m));
  check("the monitor line knows a measured one", monitorLatency({ roundTripSec: 0.01, source: "measured" }).measured === true);
}

// ─── Every new sentence, in every language ───
{
  const KEYS = [
    "settings.rec.latency.desc", "rec.cal.instructions", "rec.cal.nothingHeard", "rec.cal.noMatch",
    "rec.cal.inconsistent", "rec.latency.measured", "rec.latency.manual", "rec.latency.estimated",
    "settings.rec.latency.manual.title", "settings.rec.latency.manual.desc", "rec.cal.manualSaved",
    "rec.cal.manualCleared", "rec.cal.manualInvalid", "rec.monitorDelay.measured", "rec.monitorDelay.estimated",
    "rec.monitorDelay.manual", "rec.liveFx.manual", "help.set.recLatency", "help.set.recLatencyManual",
    "rec.cal.tooLate",
  ];
  const full = Object.keys(TRANSLATIONS).filter((l) => l !== "pt-PT");
  check("the tables are the ten full languages", full.length === 10, full.join(","));
  for (const lang of full) {
    const missing = KEYS.filter((k) => typeof TRANSLATIONS[lang][k] !== "string" || !TRANSLATIONS[lang][k].trim());
    check(`${lang} has every latency key`, missing.length === 0, missing.join(", "));
  }
  for (const lang of full.filter((l) => l !== "en")) {
    const same = KEYS.filter((k) => TRANSLATIONS[lang][k] === TRANSLATIONS.en[k]);
    check(`${lang} translates every latency sentence`, same.length === 0, same.join(", "));
    check(`${lang} keeps {found} and {total}`, /\{found\}/.test(TRANSLATIONS[lang]["rec.cal.noMatch"]) && /\{total\}/.test(TRANSLATIONS[lang]["rec.cal.noMatch"]));
    check(`${lang} keeps {max} in the too-late message`, /\{max\}/.test(TRANSLATIONS[lang]["rec.cal.tooLate"]));
  }
  for (const lang of Object.keys(TRANSLATIONS)) {
    const stale = ["rec.cal.tooQuiet", "rec.latency.calibrated", "rec.monitorDelay"].filter((k) => k in TRANSLATIONS[lang]);
    check(`${lang} has no key the change replaced`, stale.length === 0, stale.join(", "));
  }
  const here = fileURLToPath(new URL(".", import.meta.url));
  const help = readFileSync(`${here}../../static/js/helpMode.js`, "utf8");
  check("the Guide lists the hand-set latency", help.includes('["settings.rec.latency.manual.title", "help.set.recLatencyManual"]'));
}

// ─── The test ends when Settings is left ───
// A fake context whose clock runs until it is closed, as a real one stops.
function fakeCapture({ startThrows = false, stopThrows = false, startHangs = false } = {}) {
  const calls = { start: 0, stop: 0, srcStop: 0 };
  let t = 1;
  const ctx = {
    state: "running",
    sampleRate: 48000,
    destination: {},
    get currentTime() { if (ctx.state !== "closed") t += 0.05; return t; },
    createBuffer: () => ({ copyToChannel() {} }),
    createBufferSource: () => ({ connect() {}, start() {}, stop() { calls.srcStop++; } }),
    resume: async () => {},
  };
  const capture = {
    ctx,
    closed: false,
    deviceId: "fake",
    applyCalibration() {},
    recorder: {
      start() {
        calls.start++;
        if (startThrows) return Promise.reject(new Error("worklet gone"));
        if (startHangs) return new Promise(() => {});
        return Promise.resolve({ frame: 48000 });
      },
      stop() {
        calls.stop++;
        return stopThrows ? Promise.reject(new Error("stop failed")) : Promise.resolve({ dropped: 0 });
      },
    },
  };
  return { capture, ctx, calls };
}
const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r("TIMEOUT"), ms))]);
async function cancellation() {
  {
    // Settings left mid-test: its context closes, the clock stops.
    const { capture, ctx, calls } = fakeCapture();
    const run = runCalibration(capture);
    setTimeout(() => { ctx.state = "closed"; }, 150);
    const res = await within(run, 2000);
    check("a context closed mid-test ends the test as cancelled", res?.reason === "cancelled", JSON.stringify(res));
    check("and stops the recorder and the sweeps", calls.stop === 1 && calls.srcStop === CAL_SWEEPS, JSON.stringify(calls));
  }
  {
    const { capture, calls } = fakeCapture({ stopThrows: true });
    const abort = new AbortController();
    const run = runCalibration(capture, { signal: abort.signal });
    setTimeout(() => abort.abort(), 150);
    const res = await within(run, 2000);
    check("an abort ends the test as cancelled, even when stopping the recorder fails", res?.reason === "cancelled" && calls.stop === 1, JSON.stringify(res));
  }
  {
    // The recorder never answers "started" (its context closed first).
    const { capture, ctx, calls } = fakeCapture({ startHangs: true });
    const run = runCalibration(capture);
    setTimeout(() => { ctx.state = "closed"; }, 150);
    const res = await within(run, 2000);
    check("a start that never answers still ends as cancelled, and is stopped", res?.reason === "cancelled" && calls.stop === 1, JSON.stringify(res));
  }
  {
    const { capture, calls } = fakeCapture({ startThrows: true });
    const res = await within(runCalibration(capture), 2000);
    check("a recorder that will not start: busy, nothing to stop", res?.reason === "busy" && calls.stop === 0, JSON.stringify({ res, calls }));
  }
  {
    const { capture, ctx } = fakeCapture();
    ctx.state = "closed";
    const res = await within(runCalibration(capture), 2000);
    check("a closed context: cancelled before anything starts", res?.reason === "cancelled", JSON.stringify(res));
  }
}

// ─── A take keeps the latency it started with ───
async function takeSnapshot() {
  const finishes = [];
  globalThis.fetch = async (url, opts = {}) => {
    const reply = (body) => new Response(JSON.stringify(body), { status: 200 });
    if (opts.method === "POST" && /\/takes$/.test(url)) return reply({ take_id: "t0011aabb", label: "Take 1" });
    const part = /parts\/audio\?seq=(\d+)/.exec(url);
    if (part) return reply({ seq: Number(part[1]), bytes: opts.body?.byteLength ?? 0, duplicate: false });
    if (/\/finish$/.test(url)) { finishes.push(JSON.parse(opts.body)); return reply({ id: "t0011aabb" }); }
    return reply({ audio: { next_seq: 0 }, camera: { next_seq: 0 } });
  };
  let onBatch = null;
  const capture = {
    ctx: { state: "running", getOutputTimestamp: () => null },
    sampleRate: 48000, channels: 1, deviceLabel: "Fake", estimate: {},
    roundTripSeconds: 0.02, latencySource: "measured", calibration: { roundTripMs: 20, driftPpm: 0 },
    recorder: {
      channels: 1,
      start(cb) { onBatch = cb; return Promise.resolve({ frame: 48000 }); },
      stop() { return Promise.resolve({ dropped: 0 }); },
    },
  };
  const engine = {
    isClockReady: () => true,
    getOutputMapping: () => ({ startCtxTime: 1.1, startOffset: 0, rate: 1, pipelineLatencySeconds: 0, epoch: 1 }),
    getScheduleEpoch: () => 1,
    isDestroyed: () => false,
  };
  const heardRt = [];
  const off = onTakeAudio((ev) => heardRt.push(ev.roundTripSec));
  const session = startTake({
    engine, capture, jobId: "e2e0deadbeef", label: "", trackId: "k00000001",
    startPlayback() {}, stopPlayback() {},
  });
  await session.ready;
  onBatch({ channels: [new Float32Array(4800)], frame: 48000 });
  // Settings sets 300 ms by hand while the take runs: it reaches the shared
  // capture (recordUi applies the stored figure to it).
  Object.assign(capture, { roundTripSeconds: 0.3, latencySource: "manual", calibration: { roundTripMs: 300, source: "manual" } });
  // The recording panel's line, while the take runs: the take's figure and
  // source, not the input's new one.
  const during = monitorDelayView(capture, session.latency);
  check("while recording, the panel shows the take's latency, not the input's new one",
    during && during.ms === 20 && during.source === "measured" && during.key === "rec.monitorDelay.measured", JSON.stringify(during));
  onBatch({ channels: [new Float32Array(4800)], frame: 52800 });
  await session.stop();
  off();
  check("the live waveform keeps the take's starting latency", heardRt.length === 2 && heardRt.every((v) => v === 0.02), heardRt.join(","));
  const sc = finishes[0];
  check("the sidecar records the latency the take started with",
    sc && sc.latency.round_trip_ms === 20 && sc.latency.source === "calibrated", JSON.stringify(sc?.latency));
  check("and places the take with it", sc && Math.abs(sc.timeline.first_sample_song_sec - (1 - 0.02 - 1.1)) < 1e-6, JSON.stringify(sc?.timeline));
  check("the take's latency copy cannot be changed",
    !!session.latency && Object.isFrozen(session.latency) && session.latency.roundTripSeconds === 0.02, JSON.stringify(session.latency));
  // After the take, no take is running: the line shows the input's current
  // figure, the one the next take will use.
  const after = monitorDelayView(capture, null);
  check("after the take, the panel shows the input's current latency",
    after && after.ms === 300 && after.source === "manual" && after.key === "rec.monitorDelay.manual", JSON.stringify(after));
  check("no input open: no line", monitorDelayView(null, null) === null);
  check("an unknown source reads as estimated",
    monitorDelayView({ roundTripSeconds: 0.05, latencySource: "?" }).key === "rec.monitorDelay.estimated");
}

// ─── Every open input follows a new figure ───
// Settings writes the figure through its own input; the recording panel's
// and Streamer's inputs on the same device are other captures. Streamer
// never read the stored figure again, so its takes kept the old latency.
async function openInputsFollow() {
  const node = () => ({
    gain: { value: 1, setTargetAtTime() {}, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
    connect() {}, disconnect() {},
  });
  const ctxAt = (rate) => ({
    sampleRate: rate, currentTime: 0, state: "running", destination: {}, outputLatency: 0.01, baseLatency: 0.005,
    audioWorklet: { addModule: async () => {} },
    createGain: node, createChannelSplitter: node, createChannelMerger: node, createMediaStreamSource: node,
    createAnalyser: () => ({ ...node(), fftSize: 1024, getFloatTimeDomainData() {} }),
  });
  globalThis.AudioWorkletNode = class { constructor() { this.port = { postMessage() {}, onmessage: null }; } connect() {} disconnect() {} };
  const media = {
    async getUserMedia() {
      const track = {
        label: "Headset", stop() {}, addEventListener() {}, removeEventListener() {},
        getSettings: () => ({ deviceId: "headset1", channelCount: 1 }),
      };
      return { getAudioTracks: () => [track], getTracks: () => [track] };
    },
  };
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: media }, configurable: true });
  const { openCapture } = await import("../../static/js/capture/captureGraph.js");
  const { setManualLatency, clearManualLatency } = await import("../../static/js/capture/latencyCalibration.js");

  const streamer = (await openCapture({ audioContext: ctxAt(48000) }, { deviceId: "headset1" })).capture;
  const settings = (await openCapture({ audioContext: ctxAt(48000) }, { deviceId: "headset1" })).capture;
  const otherRate = (await openCapture({ audioContext: ctxAt(44100) }, { deviceId: "headset1" })).capture;
  check("three inputs open on fakes", !!streamer && !!settings && !!otherRate);
  const estimate = streamer.roundTripSeconds;

  setManualLatency(settings, 45);
  check("a figure set in Settings reaches another open input of the same device and rate",
    streamer.latencySource === "manual" && Math.abs(streamer.roundTripSeconds - 0.045) < 1e-9,
    JSON.stringify({ source: streamer.latencySource, rt: streamer.roundTripSeconds }));
  check("and not an input at another rate (stored per rate)",
    otherRate.latencySource === "estimated", otherRate.latencySource);

  clearManualLatency(settings);
  check("clearing it puts the other input back on the estimate",
    streamer.latencySource === "estimated" && streamer.roundTripSeconds === estimate, streamer.latencySource);

  streamer.close();
  setManualLatency(settings, 60);
  check("a closed input no longer follows", streamer.latencySource === "estimated", streamer.latencySource);
  settings.close();
  otherRate.close();
}

await cancellation();
await takeSnapshot();
await openInputsFollow();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
