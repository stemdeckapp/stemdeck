// Loading the worklet, and how late its output runs, for both audio engines.
//
// Both engines drive the same processor and used to carry their own copy of
// its latency. Signalsmith Stretch (#729) made that a formula that depends on
// the tempo and on which stage loaded, and a third copy of it would drift.

const CORE_URL = "/vendor/signalsmith-stretch.js";
const PROCESSOR_URL = "/vendor/soundtouch-processor.js";

/**
 * Add the Signalsmith core, then the processor.
 *
 * The core is optional. A browser without WebAssembly in worklets, or a CSP
 * without 'wasm-unsafe-eval', fails here, and the processor then keeps WSOLA
 * as its tempo stage. Only the processor failing fails the whole thing.
 */
export async function loadStretchWorklet(audioWorklet) {
  try {
    await audioWorklet.addModule(CORE_URL);
  } catch (err) {
    console.warn("[tempoStage] Signalsmith core did not load, keeping WSOLA:", err);
  }
  await audioWorklet.addModule(PROCESSOR_URL);
}

// Below this a tempo counts as 1: the processor's EPS.
const TEMPO_EPS = 1e-3;

/**
 * How fast the Studio's engines read their sources, as a multiple of real
 * time, at playback rate `rate`: the rate itself above 1x, exactly 1 at 1x
 * and below (#1141).
 *
 * A worklet is handed 128 frames a quantum. Fed at 1x, a tempo stage asked
 * to play faster consumed 128 * rate of them and ran dry: measured offline
 * against the processor, 7.4% of the output was zeros at 1.08x and 33.3% at
 * 1.5x, and the song itself moved at 1x under a playhead moving at the rate.
 * Read at the rate, the sources hand it what it consumes, and the worklet's
 * feed resampler reads them back at their own pitch (soundtouch-processor.js
 * FeedResampler). Below 1x the stage consumes less than it is fed, which was
 * never short, so nothing changes there.
 *
 * Everything between the sources and the worklet then runs on the song
 * `sourceRate` times faster than it sounds, so the engines scale every lane
 * effect by it (fxChain.js setSourceScale): 1 is no scaling at all.
 */
export function sourceRate(rate) {
  return rate - 1 >= TEMPO_EPS ? rate : 1;
}

// WSOLA's tempo stage, as the engines have always counted it.
function wsolaLatencySeconds(sampleRate) {
  const needed = Math.round(0.012 * sampleRate)
    + Math.round(0.028 * sampleRate)
    + Math.round(0.082 * sampleRate);
  return Math.floor(needed / 128) * 128 / sampleRate;
}

/**
 * Seconds between a source sample entering the worklet and it being heard.
 *
 * @param {object} p
 * @param {number} p.workletFrames  the processor's `latency` message: the
 *   priming every bus goes through once the worklet is doing anything
 * @param {object|null} p.stage     the processor's latest `tempoStage` message
 * @param {number} p.rate           playback rate
 * @param {boolean} p.transposed    whether any lane is off its own key
 * @param {number} p.sampleRate
 */
export function pipelineLatencySeconds({ workletFrames, stage, rate, transposed, sampleRate }) {
  const tempoActive = Math.abs(rate - 1) >= TEMPO_EPS;
  // The pitch buses only buffer once something is actually transposed. Until
  // then the worklet hands its input straight back, with no delay to correct.
  const pitchSeconds = transposed ? workletFrames / sampleRate : 0;
  if (!tempoActive) return pitchSeconds;
  if (sourceRate(rate) !== 1) return fedLatencySeconds({ workletFrames, stage, rate, sampleRate });
  if (stage?.stage === "signalsmith") {
    // The priming and the core's input side are counted in input samples, so
    // they stretch with the tempo; its output side does not. Measured against
    // the processor end to end, this lands within a millisecond.
    return ((workletFrames + stage.inputFrames) / rate + stage.outputFrames) / sampleRate;
  }
  return pitchSeconds + wsolaLatencySeconds(sampleRate);
}

/**
 * The Studio above 1x (sourceRate is the rate): the sources are read at the
 * rate, so the priming silence every bus starts with is in frames of real
 * time, not of the song, and does not stretch.
 *
 * Signalsmith: the priming, then the feed resampler's last two frames held
 * back for its interpolation, then FEED_CUSHION and the core's input side in
 * frames of the song (played out at the rate) and its output side. Measured
 * against the processor end to end, within a millisecond at 44.1 and 48 kHz
 * from 1.08x to 1.5x (tests/js/studio-feed.test.mjs).
 *
 * WSOLA: the priming and a fit, a fixed part and a part that stretches.
 * Above 1x it copies a sequence and then skips song, so a single sample's
 * latency is a sawtooth and only its mean is a latency: measured with a
 * chirp whose pitch names the song time, the fit is within 4.7 ms from
 * 1.01x to 1.5x. It is only the stage when the Signalsmith core cannot load,
 * and the click and the lanes share it, so they stay together whatever it is.
 */
function fedLatencySeconds({ workletFrames, stage, rate, sampleRate }) {
  if (stage?.stage === "signalsmith") {
    return (workletFrames + 2 + (stage.inputFrames + FEED_CUSHION) / rate + stage.outputFrames) / sampleRate;
  }
  return workletFrames / sampleRate + FED_WSOLA_FIXED + FED_WSOLA_STRETCHED / rate;
}

// soundtouch-processor.js FEED_CUSHION: the same 16 frames a deck keeps.
const FEED_CUSHION = 16;
// The WSOLA fit above, in seconds.
const FED_WSOLA_FIXED = 0.059;
const FED_WSOLA_STRETCHED = 0.0644;

/**
 * Seconds between a sample a DJ deck reads and it being heard, with the
 * worklet held ({type: 'hold'}) and fed at the deck's rate (`feed` = rate).
 *
 * On the Signalsmith stage a deck starts by restart (soundtouch-processor.js
 * _restartDeck): its sources start this far into the song, and the song
 * before that is handed over, so Play is heard at once and the pipeline
 * then holds exactly what was handed over: deckPrefeedFrames, read at the
 * deck's rate, so this many source frames of real time. A jump or a speed
 * change while it plays goes through the pipeline and is heard that much
 * later. Measured against the processor end to end
 * (tests/js/deck-feed.test.mjs) this lands within a millisecond at 44.1
 * and 48 kHz from 0.92x to 1.08x.
 *
 * WSOLA moves in whole sequences, so its latency is a fit to the same
 * measurement, a fixed part and a part that stretches: within 2.2 ms over
 * that range. It is only the stage when the Signalsmith core cannot load,
 * and a deck on it starts the old way: its Play is heard this much later.
 *
 * @param {object} p
 * @param {number} p.workletFrames  the processor's `latency` message
 * @param {object|null} p.stage     the processor's latest `tempoStage` message
 * @param {number} p.rate           the deck's rate
 * @param {number} p.sampleRate
 */
export function deckLatencySeconds({ workletFrames, stage, rate, sampleRate }) {
  if (stage?.stage === "signalsmith") {
    return (workletFrames + deckPrefeedFrames({ stage, rate })) / sampleRate;
  }
  return workletFrames / sampleRate + DECK_WSOLA_FIXED + DECK_WSOLA_STRETCHED / rate;
}

/**
 * Source frames a deck on the Signalsmith stage hands its worklet when it
 * starts (its restart), at `rate`: what the core holds, and a cushion.
 *
 * In frames of material, the core holds its input side and its output side
 * at this rate (SignalsmithTempo.aheadFrames), and DECK_CUSHION more wait in
 * front of it. The feed resampler turns source frames into material `rate`
 * to one and keeps its last two back for its interpolation, which is the 2.
 * The restart also hands over deckWarmFrames from before the play position,
 * which are not counted here: they are behind what is heard.
 *
 * @param {{stage: {inputFrames: number, outputFrames: number}, rate: number}} p
 */
export function deckPrefeedFrames({ stage, rate }) {
  const ahead = stage.inputFrames + Math.round(stage.outputFrames * rate);
  return Math.ceil(2 + (ahead + DECK_CUSHION) / rate);
}

/**
 * Source frames from before the play position a deck's restart hands over,
 * so the core's window is full on the first sample out: 20 ms. Measured in
 * node, with none the first 25 frames out came at 91% to 111% of a steady
 * tone's level off 1x, with 20 ms at 98% to 100% from 0.92x to 1.08x.
 */
export function deckWarmFrames(sampleRate) {
  return Math.round(0.02 * sampleRate);
}

// Frames of material kept in front of the core while a deck plays. Each
// quantum the feed resampler hands it 128 * rate frames give or take one, as
// the fractions fall, and the core takes the floor of 128 * rate plus its
// carry; without a few frames in hand it would wait out a whole quantum
// (2.9 ms of silence) whenever the two fell the wrong way. 16 frames, 0.4 ms:
// tests/js/deck-feed.test.mjs runs a deck from 0.92x to 1.08x and back for
// four seconds and finds no zero.
const DECK_CUSHION = 16;

// The WSOLA fit above, in seconds.
const DECK_WSOLA_FIXED = 0.045;
const DECK_WSOLA_STRETCHED = 0.0865;

// How long a teardown waits for the processor to confirm it stopped. It
// answers within a render quantum (about 3 ms) while the context runs; a
// suspended context never calls it, and is closed after this anyway.
const DISPOSE_WAIT_MS = 300;

/**
 * Tear down the stretch node and, when `closeCtx` is true, the context it
 * runs in.
 *
 * A closed context is not freed while an AudioWorkletNode in it still has an
 * active processor: Chromium keeps the node alive as a pending activity, and
 * the node holds the context and, through its port's handler, the engine
 * that made it. Measured: one closed context kept per song load, for good
 * (with the probe context audioContext.js used to open, two). So the
 * processor is told to stop (soundtouch-processor.js returns false from
 * process()), and the context is closed once it has, or after
 * DISPOSE_WAIT_MS. Without a node the context is closed at once. Never
 * throws.
 */
export function disposeStretchNode(node, ctx, closeCtx) {
  const close = () => {
    if (closeCtx) Promise.resolve().then(() => ctx.close()).catch(() => {});
  };
  if (!node) { close(); return; }
  // Disconnected first, and that matters: a node whose output feeds nodes
  // that no longer reach the destination is never pulled, so its process()
  // would never run to see the message. One with no output connected is
  // rendered on its own (Chromium's automatic pull), so it answers.
  try { node.disconnect(); } catch { /* already disconnected */ }
  let timer = 0;
  const finish = () => {
    clearTimeout(timer);
    node.port.onmessage = null;
    try { node.port.close(); } catch { /* already closed */ }
    close();
  };
  node.port.onmessage = (event) => { if (event?.data?.type === "disposed") finish(); };
  timer = setTimeout(finish, DISPOSE_WAIT_MS);
  try { node.port.postMessage({ type: "dispose" }); } catch { finish(); }
}
