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
} from "../../static/js/capture/latencyMath.js";
import { monitorLatency } from "../../static/js/fx/inputChainModel.js";
import { buildSidecar } from "../../static/js/capture/takeRecorder.js";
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
  const len = Math.round((0.3 + (CAL_SWEEPS - 1) * CAL_SPACING_SEC + 0.7) * rate);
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
  // A Bluetooth headset's 300 ms, the longest round trip searched is 500 ms.
  const c = capture({ delaySec: 0.3, gain: 0.3, noise: 0.005, channel: telephoneBand });
  const res = analyse(c);
  check("300 ms Bluetooth delay: within 1 ms", res.ok && Math.abs(res.roundTripSec - 0.3) <= 0.001, ms(res.roundTripSec));
  const far = analyse(capture({ delaySec: 0.45 }));
  check("450 ms, near the search limit: within 0.05 ms", far.ok && Math.abs(far.roundTripSec - 0.45) <= 0.00005, ms(far.roundTripSec));
  check("the search limit is 500 ms", CAL_MAX_RT_SEC === 0.5);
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
for (const [name, sound, channel] of impostors) {
  const c = capture({ sound, channel, noise: 0.002 });
  const res = analyse(c);
  worstShape = Math.max(worstShape, ...res.matches);
  check(`${name} five times on time: rejected`, !res.ok && res.found === 0, JSON.stringify(res));
  check(`${name}: says sound was heard but did not match`, res.reason === "no-match" && res.heard, JSON.stringify(res));
  check(`${name}: never the sweep's shape`, res.matches.every((m) => m < CAL_MIN_MATCH), res.matches.join(", "));
  console.log(`      ${name}: scores ${res.scores.join(", ")}, shape ${res.matches.join(", ")}`);
}
{
  // A noise burst as long as the sweep, on time, stands out as much as a
  // faint sweep does: the peak-to-noise check alone would take it. The shape
  // check is what stops it, so it must never be loosened on its own.
  const res = analyse(capture({ sound: noiseBurst, noise: 0.002 }));
  check("a noise burst passes the stand-out check alone", res.scores.every((s) => s >= CAL_MIN_SCORE), res.scores.join(", "));
  check("and fails the shape check", res.found === 0 && res.matches.every((m) => m < CAL_MIN_MATCH), res.matches.join(", "));
  check("the thresholds are 6 and 0.25", CAL_MIN_SCORE === 6 && CAL_MIN_MATCH === 0.25);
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
  check("negative is clamped to 0", parseManualLatencyMs("-5").ms === 0);
  check(`over ${MANUAL_MAX_MS} ms is clamped`, parseManualLatencyMs("5000").ms === MANUAL_MAX_MS);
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
  }
  for (const lang of Object.keys(TRANSLATIONS)) {
    const stale = ["rec.cal.tooQuiet", "rec.latency.calibrated", "rec.monitorDelay"].filter((k) => k in TRANSLATIONS[lang]);
    check(`${lang} has no key the change replaced`, stale.length === 0, stale.join(", "));
  }
  const here = fileURLToPath(new URL(".", import.meta.url));
  const help = readFileSync(`${here}../../static/js/helpMode.js`, "utf8");
  check("the Guide lists the hand-set latency", help.includes('["settings.rec.latency.manual.title", "help.set.recLatencyManual"]'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
