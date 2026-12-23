// Noticing that the audio output is not running, and getting it back.
//
// Both playback engines keep time on `ctx.currentTime` (audioEngine.js `now`),
// and every source is scheduled against it. Nothing else in the page watches
// that clock. Three failures therefore left the playhead and the sound apart,
// and the only reset was opening another song, which builds a new context (#1379):
//
//   - The context is "suspended" or, in WebKit, "interrupted", and resume() is
//     asked for once, in the gesture, and never again. The engines only
//     recognised "suspended", so "interrupted" was never resumed at all.
//   - resume() settles without the context running, or never settles. Nothing
//     asked twice.
//   - The context says "running" and its clock stands still.
//
// This module is the missing check: wakeContext() asks for a context back
// whatever its not-running state is, and createAudioWatchdog() is called from
// an engine's tick, retries the resume, and reports once the context has had a
// fair chance and is still not moving, so the caller can rebuild it.

/** How long the clock may stand still, or the context stay down, before it is reported. */
export const STALL_MS = 2000;
/** Gap between resume() retries while the context is not running. */
export const RESUME_RETRY_MS = 500;
/** resume() attempts before a context that is still down counts as dead. */
export const MAX_RESUME_TRIES = 3;

/**
 * Ask a context that is not running to run: "suspended", and also WebKit's
 * "interrupted". Fire and forget, and safe to call from a user gesture.
 * Returns true when a resume was requested.
 */
export function wakeContext(ctx) {
  if (!ctx || ctx.state === "running" || ctx.state === "closed") return false;
  try {
    Promise.resolve(ctx.resume()).catch(() => {});
  } catch { /* a context that throws here is reported by the watchdog */ }
  return true;
}

/**
 * @param {AudioContext} ctx
 * @param {(why: string) => void} onStalled Called once, with "clock-frozen",
 *   "not-running" or "closed". It is not called again for this watchdog.
 * @param {() => number} [wall] A millisecond clock; `performance.now` by default.
 * @returns {{ check(): void }} check() is cheap: call it from the playing tick.
 */
export function createAudioWatchdog(ctx, onStalled, wall = () => performance.now()) {
  let lastCheck = -Infinity;
  let lastTime = 0;
  let lastMoved = 0;
  let lastTry = -Infinity;
  let tries = 0;
  let fired = false;

  function fire(why) {
    fired = true;
    try { onStalled?.(why); } catch (err) { console.warn("[audioHealth] stall handler failed:", err); }
  }

  function check() {
    if (fired || !ctx) return;
    const w = wall();
    const gap = w - lastCheck;
    lastCheck = w;
    const t = ctx.currentTime;
    // Not looked at for a while: the engine was paused, the tab was throttled
    // or the machine slept. Judge nothing from the gap; start again from here.
    if (gap > STALL_MS) {
      lastTime = t;
      lastMoved = w;
      lastTry = -Infinity;
      tries = 0;
    }
    if (ctx.state === "closed") return fire("closed");
    if (ctx.state !== "running") {
      if (w - lastTry >= RESUME_RETRY_MS) {
        lastTry = w;
        tries++;
        wakeContext(ctx);
      }
      if (tries >= MAX_RESUME_TRIES && w - lastMoved >= STALL_MS) fire("not-running");
      return;
    }
    if (t > lastTime) {
      lastTime = t;
      lastMoved = w;
      tries = 0;
      return;
    }
    if (w - lastMoved >= STALL_MS) fire("clock-frozen");
  }

  return { check };
}
