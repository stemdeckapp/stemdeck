// DJ Mode: the mixer. One AudioContext for both decks and everything after
// them: per deck its effect, its filter knob, a three band EQ that can kill
// a band, the channel fader and its meter; the crossfader; the master volume,
// its meter and the recorder; and the headphone cue on a second output.
//
//   deck A dry bus ────────┐
//   deck A fx bus ─ effect ─┴─ filter ─ EQ ─┬─ fader ─ meter ─ crossfader A ─┐
//                                           └─ cue A ─┐                       ├─ master ─ meter ─ speakers
//   deck B, the same ... ─ EQ ─┬─ fader ─ meter ─ crossfader B ──────────────┘          └─ recorder
//                              └─ cue B ─┴─ phones ─ stream ─ <audio> on the headphone output
//
// A deck plays the parts its effect is on into its fx bus and the rest into
// its dry bus (djDeckEngine.setFxParts), each stretched on the same clock, so
// the effect can be on the vocals and leave the drums dry.
//
// The EQ splits the deck into three bands with Linkwitz-Riley crossovers at
// 250 Hz and 4 kHz (two Butterworth sections each side), so a band at its
// lowest is gone, not 26 dB down. With every knob flat the deck goes round
// the split, so a flat EQ changes nothing.

import { createPlaybackContext } from "../audioContext.js";
import { createDelayPedal } from "../fx/delayPedal.js";
import { createReverbPedal } from "../fx/reverbPedal.js";
import { createChorusPedal } from "../fx/chorusPedal.js";
import { addPedal, emptyChain } from "../fx/chainModel.js";
import { BUTTERWORTH_Q_DB } from "../fx/dspBlocks.js";
import { listNamedDevices, isDesktopApp } from "../capture/captureDevices.js";
import { requestMedia } from "../capture/capturePermission.js";
import { crossfadeGains, eqGain } from "./djModel.js";
import { FX_DEFAULTS, fxParams, fxSettings, filterSetting } from "./djFx.js";

const LOW_HZ = 250;
const HIGH_HZ = 4000;
const RAMP = 0.012;
export const EQ_BANDS = Object.freeze(["treble", "mid", "bass"]);
// A filter knob's move is followed over this time constant: a drag is a
// sweep, never a step.
const FILTER_TAU = 0.015;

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

// ── The filter knob ──

// The whole deck, after its effect: off at the middle (round it), a low-pass
// to the left, a high-pass to the right (djFx.filterSetting).
function createDeckFilter(ctx) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const wet = ctx.createGain();
  wet.gain.value = 0;
  const nyq = ctx.sampleRate / 2;
  const lp = ctx.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = nyq * 0.95;
  lp.Q.value = BUTTERWORTH_Q_DB;
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 10;
  hp.Q.value = BUTTERWORTH_Q_DB;
  input.connect(dry).connect(output);
  input.connect(lp).connect(hp).connect(wet).connect(output);
  const glide = (param, v) => {
    param.cancelScheduledValues(ctx.currentTime);
    param.setTargetAtTime(v, ctx.currentTime, FILTER_TAU);
  };
  let active = false;
  return {
    input,
    output,
    /** The knob, -1 (low-pass at its lowest) to 1 (high-pass at its highest). */
    set(v) {
      const f = filterSetting(v);
      if (f.type === "off") {
        if (active) { rampTo(dry.gain, 1, ctx); rampTo(wet.gain, 0, ctx); active = false; }
        return;
      }
      glide(lp.frequency, f.type === "lowpass" ? Math.min(f.hz, nyq * 0.95) : nyq * 0.95);
      glide(lp.Q, f.type === "lowpass" ? f.qDb : BUTTERWORTH_Q_DB);
      glide(hp.frequency, f.type === "highpass" ? f.hz : 10);
      glide(hp.Q, f.type === "highpass" ? f.qDb : BUTTERWORTH_Q_DB);
      if (!active) { rampTo(dry.gain, 0, ctx); rampTo(wet.gain, 1, ctx); active = true; }
    },
    dispose() {
      for (const n of [input, output, dry, wet, lp, hp]) { try { n.disconnect(); } catch { /* gone */ } }
    },
  };
}

// ── The effect ──

function makePedal(type, inst, p, presetId = null) {
  const desc = addPedal(emptyChain(), type, inst, { presetId, rand: () => 0.5 });
  const pedal = desc.pedals[0];
  return { ...pedal, on: false, p: { ...pedal.p, ...p } };
}

// The Studio's pedals, set as djFx.fxParams says. Echo: the delay, analog
// (a time change glides, so the echo follows the tempo as it moves).
// Reverb: a hall. Flanger: the chorus in its flanger preset, lows kept dry.
const PEDALS = {
  echo: { type: "delay", inst: "guitar", make: createDelayPedal, base: { char: "analog", stereo: "mono", mod: 0, lowcut: 150, highcut: 6000 } },
  reverb: { type: "reverb", inst: "guitar", make: createReverbPedal, base: { type: "hall", drip: 0, lowcut: 120 } },
  flanger: { type: "chorus", inst: "bass", preset: "bass.chorus.flanger", make: createChorusPedal, base: {} },
};
// How long a replaced reverb or flanger keeps ringing before it is taken
// out: past the longest tail the strip sets (the reverb's 10 s), so a tail
// always decays on its own.
const RETIRE_SEC = 10.5;

/**
 * One effect slot of a deck: its pedal in series between `input` and
 * `output`, off (a plain pass-through) until switched on. A change the pedal
 * cannot make on a running graph (the reverb's length, the flanger's sweep)
 * builds a new one after it in the series and switches the old one off, so
 * its tail rings out, as the Studio's pedals do when they are bypassed; the
 * old one is taken out once it is silent.
 */
function createSlot(ctx, name) {
  const spec = PEDALS[name];
  const input = ctx.createGain();
  const output = ctx.createGain();
  const live = []; // [{pedal, node, retireAt}], in series order
  let on = false;
  let p = null;
  let pruneTimer = 0;
  const env = () => ({ inst: spec.inst, bpm: 120, loopExtra: { mono: 0, pingpong: 0 }, songTime: 0, when: ctx.currentTime });
  // Wired in one task, so the render sees the old series or the new, never half.
  const wire = () => {
    try { input.disconnect(); } catch { /* none */ }
    for (const x of live) { try { x.node.output.disconnect(); } catch { /* none */ } }
    let at = input;
    for (const x of live) { at.connect(x.node.input); at = x.node.output; }
    at.connect(output);
  };
  const prune = () => {
    pruneTimer = 0;
    const now = ctx.currentTime;
    const gone = live.filter((x) => x.retireAt <= now);
    if (gone.length) {
      for (const x of gone) live.splice(live.indexOf(x), 1);
      wire();
      for (const x of gone) x.node.dispose();
    }
    if (live.some((x) => x.retireAt < Infinity)) pruneTimer = setTimeout(prune, 1000);
  };
  const build = () => {
    const pedal = makePedal(spec.type, spec.inst, { ...spec.base, ...p }, spec.preset);
    pedal.on = on;
    const node = spec.make(ctx, pedal, env());
    node.setOn(on, true);
    live.push({ pedal, node, retireAt: Infinity });
    wire();
  };
  // No pedal until it is first switched on: a plain pass-through.
  wire();
  return {
    input,
    output,
    /** New settings (djFx.fxParams) and on or off. */
    set(next, nextOn) {
      const cur = live.at(-1);
      on = !!nextOn;
      // The chorus builds its feedback loop only when its feedback is above
      // zero (chorusPedal.js), so a move from zero to above it, or back,
      // is a new pedal: on the old one the gain would have nothing to feed.
      const structural = !cur
        || (spec.type === "reverb" && Math.abs((next.decay ?? 0) - (p?.decay ?? 0)) > 1e-6)
        || (spec.type === "chorus" && Math.abs((next.rate ?? 0) - (p?.rate ?? 0)) > 1e-6)
        || (spec.type === "chorus" && (next.fb > 0) !== (p?.fb > 0));
      p = { ...next };
      if (structural) {
        if (cur) {
          cur.node.setOn(false);
          cur.retireAt = ctx.currentTime + RETIRE_SEC;
          if (!pruneTimer) pruneTimer = setTimeout(prune, 1000);
        }
        build();
        return;
      }
      cur.pedal = { ...cur.pedal, on, p: { ...cur.pedal.p, ...p } };
      cur.node.update(cur.pedal, env(), false);
    },
    /** Pedals in the series now (one, or more while a replaced one rings out). */
    count: () => live.length,
    dispose() {
      clearTimeout(pruneTimer);
      for (const x of live) x.node.dispose();
      live.length = 0;
    },
  };
}

/**
 * A deck's effect: echo, reverb and flanger slots in series, the one chosen
 * on while the strip says so, the others off and passing through. Switching
 * the effect or switching it off leaves its tail to ring out.
 */
function createDeckEffect(ctx) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const slots = { echo: createSlot(ctx, "echo"), reverb: createSlot(ctx, "reverb"), flanger: createSlot(ctx, "flanger") };
  input.connect(slots.echo.input);
  slots.echo.output.connect(slots.reverb.input);
  slots.reverb.output.connect(slots.flanger.input);
  slots.flanger.output.connect(output);
  const state = { ...FX_DEFAULTS, settings: fxSettings(), bpm: 120 };
  // What each slot was last given, so a change goes only where it is needed.
  const sent = {};
  function apply() {
    for (const name of Object.keys(slots)) {
      const on = state.on && state.effect === name;
      const prev = sent[name];
      // Off and staying off: nothing to change; a slot never switched on has
      // no pedal yet (createSlot), so nothing is built until it is needed.
      if (!on && !prev?.on) continue;
      const own = state.settings[name];
      const params = fxParams({ effect: name, ...own, beats: state.beats, bpm: state.bpm });
      // The echo follows the tempo as it moves. The reverb's length and the
      // flanger's sweep are set from it when the effect is switched on, or
      // its beats (or the reverb's Decay) change while on: each new value is
      // a new pedal (createSlot), so not every tempo tick.
      const fixed = name === "reverb" ? "decay" : name === "flanger" ? "rate" : null;
      const ctl = name === "reverb" ? own.decay : null;
      if (fixed && prev && !(on && (!prev.on || prev.beats !== state.beats || prev.ctl !== ctl))) params[fixed] = prev.params[fixed];
      const key = JSON.stringify([on, params]);
      if (prev?.key === key) continue;
      sent[name] = { key, on, beats: state.beats, ctl, params };
      slots[name].set(params, on);
    }
  }
  apply();
  return {
    input,
    output,
    /**
     * Any of {effect, settings, beats, on, bpm}: the strip and the deck's
     * playing tempo. `settings` is each effect's Dry/wet and second control
     * ({echo: {wet, fb}, ...}, djFx.fxSettings).
     */
    set(next) {
      const { settings, ...rest } = next;
      Object.assign(state, rest);
      if (settings) state.settings = fxSettings(settings);
      apply();
    },
    state: () => ({ ...state, pedals: Object.fromEntries(Object.entries(slots).map(([k, s]) => [k, s.count()])) }),
    dispose() { for (const s of Object.values(slots)) s.dispose(); },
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
    // The deck's dry bus, and its fx bus through the effect, then the filter.
    const input = ctx.createGain();
    const fxIn = ctx.createGain();
    const fx = createDeckEffect(ctx);
    const filter = createDeckFilter(ctx);
    const eq = createKillEq(ctx);
    const fader = ctx.createGain();
    const meter = ctx.createAnalyser();
    meter.fftSize = 1024;
    const cross = ctx.createGain();
    const cue = ctx.createGain();
    cue.gain.value = 0;
    fxIn.connect(fx.input);
    fx.output.connect(filter.input);
    input.connect(filter.input);
    filter.output.connect(eq.input);
    eq.output.connect(fader);
    fader.connect(meter);
    meter.connect(cross);
    cross.connect(master);
    eq.output.connect(cue);
    cue.connect(phones);
    return { input, fxIn, fx, filter, eq, fader, meter, cross, cue, vol: 0.8, cueOn: false };
  }
  const ch = { A: channel(), B: channel() };

  // Everything scheduled on `param` from now on is dropped and it stays at
  // the value it has now, also part way through a ramp.
  function holdNow(param) {
    const now = ctx.currentTime;
    const v = param.value;
    if (typeof param.cancelAndHoldAtTime === "function") param.cancelAndHoldAtTime(now);
    else param.cancelScheduledValues(now);
    param.setValueAtTime(v, now);
  }

  function paintCross() {
    const g = crossfadeGains(xf);
    for (const [L, v] of [["A", g.a], ["B", g.b]]) {
      // Part way through a scheduled crossfade the hand takes it from where it is.
      const param = ch[L].cross.gain;
      holdNow(param);
      param.linearRampToValueAtTime(v, ctx.currentTime + RAMP);
    }
  }
  paintCross();

  /**
   * A crossfade on the audio clock (Auto-mix's transition): `points` are
   * [{at, x}] in context time, x from -1 (all A) to 1 (all B), ramped
   * linearly between, each point equal power (djModel.crossfadeGains). A
   * point may give each channel its own place instead (`xa` for A, `xb`
   * for B: a join's two fades, djModel.fadeTravel); `x` is then where the
   * crossfader is shown and left. The gains hold where they are until the
   * first point. A hand on the crossfader (setCrossfader) takes over from
   * wherever it has got to.
   */
  function scheduleCross(points) {
    const list = (points || []).filter((p) => Number.isFinite(p?.at)).sort((a, b) => a.at - b.at);
    if (!list.length) return;
    const now = ctx.currentTime;
    for (const L of ["A", "B"]) {
      const param = ch[L].cross.gain;
      const own = L === "A" ? "xa" : "xb";
      holdNow(param);
      list.forEach((p, i) => {
        const g = crossfadeGains(Number.isFinite(p[own]) ? p[own] : p.x);
        const v = L === "A" ? g.a : g.b;
        const at = Math.max(now, p.at);
        if (i === 0) param.setValueAtTime(v, at);
        else param.linearRampToValueAtTime(v, at);
      });
    }
    xf = Math.max(-1, Math.min(1, Number(list[list.length - 1].x) || 0));
  }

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
    /** Where deck `L`'s engine plays the parts its effect is not on. */
    deckOutput: (L) => ch[L].input,
    /** Where deck `L`'s engine plays the parts its effect is on. */
    deckFxOutput: (L) => ch[L].fxIn,
    setMaster(v) { rampTo(master.gain, faderGain(v), ctx); },
    setPhones(v) { rampTo(phones.gain, faderGain(v), ctx); },
    setVolume(L, v) { ch[L].vol = v; rampTo(ch[L].fader.gain, faderGain(v), ctx); },
    setEq(L, band, v) { ch[L].eq.set(band, v); },
    setCrossfader(x) { xf = Math.max(-1, Math.min(1, Number(x) || 0)); paintCross(); },
    /** Auto-mix's crossfade, scheduled ahead: [{at, x}] in context time (see scheduleCross). */
    scheduleCrossfade: scheduleCross,
    getCrossfader: () => xf,
    /** Deck `L`'s effect: any of {effect, settings, beats, on, bpm} (bpm: its playing tempo). */
    setFx(L, next) { ch[L].fx.set(next); },
    fxState: (L) => ch[L].fx.state(),
    /** Deck `L`'s filter knob, -1 to 1 (djFx.filterSetting). */
    setFilter(L, v) { ch[L].filter.set(v); },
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
    /**
     * DJ Mode closed: the context stops rendering, and the headphone output
     * stops playing its stream. Its graph stays as it is for the next visit.
     * Left running, its four stretch worklets, EQs and meters rendered
     * silence under the Studio for good: measured, 0.9 s of CPU every 15 s
     * against 0.05 s suspended.
     */
    sleep() {
      cueEl?.pause();
      if (ctx.state === "running") ctx.suspend().catch((err) => console.warn("[dj] the mixer could not be suspended:", err));
    },
    /** DJ Mode opened again (on the person's click): rendering again. */
    wake() {
      if (ctx.state === "suspended") ctx.resume().catch((err) => console.warn("[dj] the mixer could not be resumed:", err));
      if (cueDevice) cueEl?.play().catch((err) => console.warn("[dj] the headphone output could not be played:", err));
    },
    dispose() {
      for (const c of [ch.A, ch.B]) { c.fx.dispose(); c.filter.dispose(); }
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
