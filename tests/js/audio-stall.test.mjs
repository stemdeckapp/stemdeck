// An engine whose audio output stops under a playhead that keeps being asked
// for reports it, and asks a context that is down to run, whatever "down" is
// called (#1379). Drives the real full-decode engine against a fake context.
//
// The user saw the slider move with no sound, after idle, and only opening
// another song (a new AudioContext) brought it back. The playhead is
// ctx.currentTime (audioEngine.js now()), so the engine has to watch that
// clock and the context state itself.
//
// Run:  node tests/js/audio-stall.test.mjs

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};
process.on("unhandledRejection", (e) => { console.error("UNHANDLED:", e); process.exitCode = 1; });

// Wall clock and frame callbacks, both driven by the test.
let wall = 1000;
performance.now = () => wall;
let frame = null;
globalThis.requestAnimationFrame = (cb) => { frame = cb; return 1; };
globalThis.cancelAnimationFrame = () => { frame = null; };
const step = (ms, ctxAdvance, ctx) => {
  wall += ms;
  ctx.currentTime += ctxAdvance;
  const cb = frame; frame = null;
  cb?.(wall);
};

globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new ArrayBuffer(16)) });

const param = () => ({ value: 1, setTargetAtTime() {}, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} });
const node = () => ({ gain: param(), connect() {}, disconnect() {} });
let ctx;
class FakeCtx {
  constructor() {
    this.currentTime = 0; this.destination = {}; this.state = "running"; this.audioWorklet = null; this.sampleRate = 44100;
    this.resumeCalls = 0; this.resumeMode = "ok";
    ctx = this;
  }
  addEventListener() {}
  removeEventListener() {}
  createGain() { return node(); }
  createAnalyser() { return { fftSize: 0, connect() {}, disconnect() {} }; }
  createBufferSource() { return { buffer: null, playbackRate: param(), connect() {}, disconnect() {}, start() {}, stop() {} }; }
  async decodeAudioData() {
    return { numberOfChannels: 2, length: 44100 * 600, sampleRate: 44100, duration: 600, getChannelData: () => new Float32Array(1) };
  }
  resume() {
    this.resumeCalls++;
    if (this.resumeMode === "never") return new Promise(() => {});
    if (this.resumeMode === "ok") { this.state = "running"; return Promise.resolve(); }
    return Promise.resolve(); // settles, context stays down
  }
  async close() { this.state = "closed"; }
}
globalThis.window = { AudioContext: FakeCtx };

const { createAudioEngine } = await import("../../static/js/audioEngine.js");
const STEMS = [{ name: "vocals", url: "/s/vocals.wav" }];

async function start(state, mode = "ok") {
  const stalls = [];
  const eng = createAudioEngine(STEMS, { onAudioStalled: (why) => stalls.push(why) });
  await eng.ready;
  ctx.state = state;
  ctx.resumeMode = mode;
  frame = null;
  await eng.play();
  return { eng, stalls };
}

// 1. "interrupted" (WebKit) is asked to run, as "suspended" is.
{
  const { eng } = await start("interrupted", "stays-down");
  check("play() resumes an interrupted context", ctx.resumeCalls >= 1, `resume calls ${ctx.resumeCalls}`);
  eng.destroy();
}

// 2. Suspended after idle; resume() settles and the context stays down.
{
  const { eng, stalls } = await start("suspended", "stays-down");
  for (let i = 0; i < 12; i++) step(500, 0, ctx);
  check("a context that stays suspended through every resume is reported", stalls.length === 1 && stalls[0] === "not-running", JSON.stringify(stalls));
  check("resume was retried, not asked once", ctx.resumeCalls >= 3, `resume calls ${ctx.resumeCalls}`);
  eng.destroy();
}

// 3. Suspended, resume() never settles.
{
  const { eng, stalls } = await start("suspended", "never");
  for (let i = 0; i < 12; i++) step(500, 0, ctx);
  check("a resume() that never settles is reported", stalls.length === 1, JSON.stringify(stalls));
  eng.destroy();
}

// 4. Running, but the audio clock stands still while the engine plays.
{
  const { eng, stalls } = await start("running");
  for (let i = 0; i < 5; i++) step(100, 0.1, ctx);
  check("a clock that moves is not reported", stalls.length === 0);
  for (let i = 0; i < 12; i++) step(250, 0, ctx);
  check("a running context whose clock stopped is reported once", stalls.length === 1 && stalls[0] === "clock-frozen", JSON.stringify(stalls));
  eng.destroy();
}

// 5. A suspended context that resumes in time is not reported.
{
  const { eng, stalls } = await start("suspended", "ok");
  for (let i = 0; i < 20; i++) step(250, 0.25, ctx);
  check("a context that comes back is left alone", stalls.length === 0 && ctx.state === "running", JSON.stringify(stalls));
  eng.destroy();
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
