// DJ Mode: the mixer. One AudioContext for both decks and everything after
// them: per deck the effects held on the deck, a three band EQ that can kill
// a band, the channel fader and its meter; the crossfader; the master volume,
// its meter and the recorder; and the headphone cue on a second output.
//
//   deck A ─ effects ─ EQ ─┬─ fader ─ meter ─ crossfader A ─┐
//                          └─ cue A ─┐                       ├─ master ─ meter ─ speakers
//   deck B ─ effects ─ EQ ─┬─ fader ─ meter ─ crossfader B ─┘          └─ recorder
//                          └─ cue B ─┴─ phones ─ stream ─ <audio> on the headphone output
//
// The EQ splits the deck into three bands with Linkwitz-Riley crossovers at
// 250 Hz and 4 kHz (two Butterworth sections each side), so a band at its
// lowest is gone, not 26 dB down. With every knob flat the deck goes round
// the split, so a flat EQ changes nothing.

import { createPlaybackContext } from "../audioContext.js";
import { createDelayPedal } from "../fx/delayPedal.js";
import { createReverbPedal } from "../fx/reverbPedal.js";
import { addPedal, emptyChain } from "../fx/chainModel.js";
import { BUTTERWORTH_Q_DB } from "../fx/dspBlocks.js";
import { listNamedDevices, isDesktopApp } from "../capture/captureDevices.js";
import { requestMedia } from "../capture/capturePermission.js";
import { crossfadeGains, eqGain } from "./djModel.js";

const LOW_HZ = 250;
const HIGH_HZ = 4000;
const RAMP = 0.012;
export const EQ_BANDS = Object.freeze(["treble", "mid", "bass"]);
export const EFFECTS = Object.freeze(["echo", "filter", "reverb"]);
// The filter sweeps down to here over its sweep, from the top of the band.
const FILTER_TOP_HZ = 18000;
const FILTER_LOW_HZ = 450;
const FILTER_SWEEP_SEC = 1.6;

/** A fader's 0 to 1 as a gain: squared, so the travel follows loudness. */
export function faderGain(v) {
  const x = Math.max(0, Math.min(1, Number(v) || 0));
  return x * x;
}

/** The peak of an analyser's last block, 0 to 1. */
function peakOf(analyser, buf) {
  analyser.getFloatTimeDomainData(buf);
  let m = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = Math.abs(buf[i]);
    if (v > m) m = v;
  }
  return m;
}

// A Butterworth section. A low-pass or high-pass BiquadFilterNode reads its
// Q in dB, so Butterworth is BUTTERWORTH_Q_DB (-3 dB), not 0.707: measured,
// 0.707 put the split path 2.2 dB above the flat one.
function biquad(ctx, type, f) {
  const n = ctx.createBiquadFilter();
  n.type = type;
  n.frequency.value = f;
  n.Q.value = BUTTERWORTH_Q_DB;
  return n;
}

function chain(...nodes) {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  return nodes;
}

function rampTo(param, value, ctx, time = RAMP) {
  param.cancelScheduledValues(ctx.currentTime);
  param.setValueAtTime(param.value, ctx.currentTime);
  param.linearRampToValueAtTime(value, ctx.currentTime + time);
}

// ── EQ ──

function createKillEq(ctx) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const split = ctx.createGain();
  split.gain.value = 0;
  input.connect(dry).connect(output);
  input.connect(split);
  const bass = ctx.createGain();
  const mid = ctx.createGain();
  const treble = ctx.createGain();
  chain(split, biquad(ctx, "lowpass", LOW_HZ), biquad(ctx, "lowpass", LOW_HZ), bass, output);
  chain(split, biquad(ctx, "highpass", LOW_HZ), biquad(ctx, "highpass", LOW_HZ),
    biquad(ctx, "lowpass", HIGH_HZ), biquad(ctx, "lowpass", HIGH_HZ), mid, output);
  chain(split, biquad(ctx, "highpass", HIGH_HZ), biquad(ctx, "highpass", HIGH_HZ), treble, output);
  const gains = { bass, mid, treble };
  const value = { bass: 0, mid: 0, treble: 0 };
  return {
    input,
    output,
    /** One knob, -1 (killed) to 1 (+6 dB), djModel.eqDb. */
    set(band, v) {
      if (!gains[band]) return;
      value[band] = v;
      rampTo(gains[band].gain, eqGain(v), ctx);
      const flat = EQ_BANDS.every((b) => value[b] === 0);
      rampTo(dry.gain, flat ? 1 : 0, ctx);
      rampTo(split.gain, flat ? 0 : 1, ctx);
    },
  };
}

// ── Effects held on a deck ──

function makePedal(type, inst, p) {
  const desc = addPedal(emptyChain(), type, inst, { rand: () => 0.5 });
  const pedal = desc.pedals[0];
  return { ...pedal, on: false, p: { ...pedal.p, ...p } };
}

function createDeckFx(ctx) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  // Filter: a dry path and a low-pass that sweeps down while held.
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  wet.gain.value = 0;
  const lp = biquad(ctx, "lowpass", FILTER_TOP_HZ);
  // A little resonance, in dB, so the sweep is heard.
  lp.Q.value = 6;
  input.connect(dry);
  input.connect(lp).connect(wet);
  const afterFilter = ctx.createGain();
  dry.connect(afterFilter);
  wet.connect(afterFilter);
  // Echo and reverb: the Studio's pedals, off until held. Their tails ring
  // out after the hold, as they do on a lane.
  let bpm = 120;
  const echoPedal = makePedal("delay", "guitar", { sync: "1/4", fb: 0.45, mix: 0.4, mod: 0, lowcut: 150, highcut: 6000 });
  const env = () => ({ inst: "guitar", bpm, loopExtra: { mono: 0, pingpong: 0 }, songTime: 0, when: ctx.currentTime });
  let echo = createDelayPedal(ctx, echoPedal, env());
  const reverbPedal = makePedal("reverb", "guitar", { mix: 0.45 });
  const reverb = createReverbPedal(ctx, reverbPedal, env());
  afterFilter.connect(echo.input);
  echo.output.connect(reverb.input);
  reverb.output.connect(output);
  const held = { echo: false, filter: false, reverb: false };
  return {
    input,
    output,
    /** Hold one effect on (true) or let it go. `beatsPerMin` times the echo. */
    hold(name, on, beatsPerMin) {
      held[name] = !!on;
      if (name === "filter") {
        const f = lp.frequency;
        f.cancelScheduledValues(ctx.currentTime);
        f.setValueAtTime(f.value, ctx.currentTime);
        if (on) {
          rampTo(dry.gain, 0, ctx);
          rampTo(wet.gain, 1, ctx);
          f.exponentialRampToValueAtTime(FILTER_LOW_HZ, ctx.currentTime + FILTER_SWEEP_SEC);
        } else {
          f.exponentialRampToValueAtTime(FILTER_TOP_HZ, ctx.currentTime + 0.15);
          setTimeout(() => {
            if (held.filter) return;
            rampTo(dry.gain, 1, ctx);
            rampTo(wet.gain, 0, ctx);
          }, 160);
        }
      } else if (name === "echo") {
        if (on && beatsPerMin > 0 && Math.abs(beatsPerMin - bpm) > 0.05) {
          bpm = beatsPerMin;
          echo.update({ ...echoPedal, on: true }, env(), true);
        }
        echo.setOn(on);
      } else if (name === "reverb") {
        reverb.setOn(on);
      }
    },
    isHeld: (name) => held[name],
    dispose() {
      echo.dispose();
      reverb.dispose();
      echo = null;
    },
  };
}

// ── The headphone cue ──

/**
 * Whether this page can send the cue to an output of its own, and why not.
 * @returns {Promise<{ok: boolean, reason: string|null, devices: {id:string,label:string}[]}>}
 *   reason: an i18n key under dj.cue.*
 */
export async function cueOutputs({ ask = false } = {}) {
  if (typeof HTMLMediaElement === "undefined" || typeof HTMLMediaElement.prototype.setSinkId !== "function") {
    return { ok: false, reason: "dj.cue.noSinkId", devices: [] };
  }
  if (typeof MediaStreamAudioDestinationNode === "undefined") {
    return { ok: false, reason: "dj.cue.noStream", devices: [] };
  }
  let { devices, hidden, reason } = await listNamedDevices("audiooutput");
  if (hidden) {
    // A browser names outputs only for a page allowed the microphone. The
    // desktop app grants its own page that without asking; a browser asks,
    // so only on the person's own click.
    if (isDesktopApp() || ask) {
      const r = await requestMedia("audio");
      r.stream?.getTracks().forEach((tr) => tr.stop());
      ({ devices, hidden, reason } = await listNamedDevices("audiooutput"));
    }
    if (hidden) {
      return { ok: false, reason: reason === "denied" ? "dj.cue.denied" : "dj.cue.ask", devices: [] };
    }
  }
  // One entry per physical device: Windows adds "default" and "communications".
  const seen = new Set();
  const list = [];
  for (const d of devices) {
    if (!d.deviceId || d.deviceId === "default" || d.deviceId === "communications") continue;
    const key = d.groupId || d.deviceId;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ id: d.deviceId, label: d.label });
  }
  if (list.length < 2) return { ok: false, reason: "dj.cue.oneOutput", devices: list };
  return { ok: true, reason: null, devices: list };
}

// ── The mixer ──

export function createMixer() {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = createPlaybackContext(AC);
  const master = ctx.createGain();
  const masterMeter = ctx.createAnalyser();
  masterMeter.fftSize = 1024;
  master.connect(masterMeter);
  masterMeter.connect(ctx.destination);
  const phones = ctx.createGain();
  const meterBuf = new Float32Array(1024);
  let xf = 0;

  function channel() {
    const input = ctx.createGain();
    const fx = createDeckFx(ctx);
    const eq = createKillEq(ctx);
    const fader = ctx.createGain();
    const meter = ctx.createAnalyser();
    meter.fftSize = 1024;
    const cross = ctx.createGain();
    const cue = ctx.createGain();
    cue.gain.value = 0;
    input.connect(fx.input);
    fx.output.connect(eq.input);
    eq.output.connect(fader);
    fader.connect(meter);
    meter.connect(cross);
    cross.connect(master);
    eq.output.connect(cue);
    cue.connect(phones);
    return { input, fx, eq, fader, meter, cross, cue, vol: 0.8, cueOn: false };
  }
  const ch = { A: channel(), B: channel() };

  function paintCross() {
    const g = crossfadeGains(xf);
    rampTo(ch.A.cross.gain, g.a, ctx);
    rampTo(ch.B.cross.gain, g.b, ctx);
  }
  paintCross();

  // The cue's second output: the phones bus as a stream, played by an
  // <audio> element on the chosen device.
  let cueStream = null;
  let cueEl = null;
  let cueDevice = "";

  async function setCueOutput(deviceId) {
    cueDevice = deviceId || "";
    if (!cueDevice) {
      cueEl?.pause();
      return true;
    }
    if (!cueStream) {
      cueStream = ctx.createMediaStreamDestination();
      phones.connect(cueStream);
      cueEl = new Audio();
      cueEl.srcObject = cueStream.stream;
    }
    try {
      await cueEl.setSinkId(cueDevice);
      await cueEl.play();
      return true;
    } catch (err) {
      console.warn("[dj] the headphone output could not be opened:", err);
      return false;
    }
  }

  // ── Recording ──
  let recorder = null;
  let recDest = null;
  let recChunks = [];
  let recStartedAt = 0;

  function recordMime() {
    if (typeof MediaRecorder === "undefined") return null;
    for (const m of ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4", "audio/webm"]) {
      if (MediaRecorder.isTypeSupported?.(m)) return m;
    }
    return "";
  }

  return {
    ctx,
    /** Where deck `L`'s engine plays into. */
    deckOutput: (L) => ch[L].input,
    setMaster(v) { rampTo(master.gain, faderGain(v), ctx); },
    setPhones(v) { rampTo(phones.gain, faderGain(v), ctx); },
    setVolume(L, v) { ch[L].vol = v; rampTo(ch[L].fader.gain, faderGain(v), ctx); },
    setEq(L, band, v) { ch[L].eq.set(band, v); },
    setCrossfader(x) { xf = Math.max(-1, Math.min(1, Number(x) || 0)); paintCross(); },
    getCrossfader: () => xf,
    hold(L, name, on, bpm) { ch[L].fx.hold(name, on, bpm); },
    setCue(L, on) { ch[L].cueOn = !!on; rampTo(ch[L].cue.gain, on ? 1 : 0, ctx); },
    setCueOutput,
    getCueOutput: () => cueDevice,
    /** Peaks now, 0 to 1: each channel after its fader, and the master. */
    levels() {
      return { A: peakOf(ch.A.meter, meterBuf), B: peakOf(ch.B.meter, meterBuf), master: peakOf(masterMeter, meterBuf) };
    },
    /** The node the master plays from, for measurement. */
    masterNode: () => master,
    canRecord: () => recordMime() !== null,
    isRecording: () => !!recorder,
    recordingSeconds: () => (recorder ? ctx.currentTime - recStartedAt : 0),
    startRecording() {
      if (recorder) return true;
      const mime = recordMime();
      if (mime === null) return false;
      recDest = ctx.createMediaStreamDestination();
      master.connect(recDest);
      recChunks = [];
      recorder = new MediaRecorder(recDest.stream, mime ? { mimeType: mime } : undefined);
      recorder.ondataavailable = (e) => { if (e.data?.size) recChunks.push(e.data); };
      recorder.start(1000);
      recStartedAt = ctx.currentTime;
      return true;
    },
    /** Resolves {blob, seconds, type} once the recorder has handed over its last part. */
    stopRecording() {
      if (!recorder) return Promise.resolve(null);
      const rec = recorder;
      const seconds = ctx.currentTime - recStartedAt;
      recorder = null;
      return new Promise((resolve) => {
        rec.onstop = () => {
          try { master.disconnect(recDest); } catch { /* gone */ }
          recDest = null;
          const type = rec.mimeType || "audio/webm";
          resolve({ blob: new Blob(recChunks, { type }), seconds, type });
          recChunks = [];
        };
        rec.stop();
      });
    },
    dispose() {
      ch.A.fx.dispose();
      ch.B.fx.dispose();
      cueEl?.pause();
      try { ctx.close(); } catch { /* closed */ }
    },
  };
}

// The one mixer DJ Mode plays through, made on first use: a browser starts
// an AudioContext only from a click, and the first use is one (a Load).
let shared = null;
export function getMixer() {
  if (!shared) shared = createMixer();
  return shared;
}
/** The mixer if one was made, else null (nothing has played yet). */
export function mixerIfMade() {
  return shared;
}
