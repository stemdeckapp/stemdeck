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
  const tempoActive = Math.abs(rate - 1) >= 1e-3;
  // The pitch buses only buffer once something is actually transposed. Until
  // then the worklet hands its input straight back, with no delay to correct.
  const pitchSeconds = transposed ? workletFrames / sampleRate : 0;
  if (!tempoActive) return pitchSeconds;
  if (stage?.stage === "signalsmith") {
    // The priming and the core's input side are counted in input samples, so
    // they stretch with the tempo; its output side does not. Measured against
    // the processor end to end, this lands within a millisecond.
    return ((workletFrames + stage.inputFrames) / rate + stage.outputFrames) / sampleRate;
  }
  return pitchSeconds + wsolaLatencySeconds(sampleRate);
}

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
