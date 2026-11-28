// Coalescing and lights (static/js/controller/scheduler.js, #1152), on a fake clock.
import { ECHO_MS, HOLD_MS, LOOP_LIMIT, WINDOW_MS, createCoalescer, createFeedback } from "../../static/js/controller/scheduler.js";
import { fakeClock } from "./controller-fakes.mjs";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}

// Coalescing.
{
  const clock = fakeClock();
  const c = createCoalescer(clock);
  const applied = [];
  c.absolute("t", 1, (v) => applied.push(v));
  check("leading edge: the first value applies at once", applied.join() === "1");
  clock.advance(2);
  c.absolute("t", 2, (v) => applied.push(v));
  clock.advance(2);
  c.absolute("t", 3, (v) => applied.push(v));
  check("inside the window values wait", applied.join() === "1");
  clock.advance(WINDOW_MS);
  check("trailing flush applies only the last", applied.join() === "1,3");
  check("and leaves no timer", clock.pending() === 0);
}
{
  const clock = fakeClock();
  const c = createCoalescer(clock);
  const applied = [];
  for (let i = 0; i < 1000; i += 1) {
    clock.advance(0.1);
    c.absolute("t", i, (v) => applied.push(v));
  }
  clock.advance(WINDOW_MS);
  check("1000 events in 100 ms: the last value lands", applied.at(-1) === 999);
  check("applied once per window, about 7 times", applied.length <= 8 && applied.length >= 6, String(applied.length));
}
{
  const clock = fakeClock();
  const timers = [];
  // A hidden tab: the flush timer never fires, but the next event flushes.
  const lazy = { now: clock.now, setTimer: (fn) => { timers.push(fn); return timers.length; }, clearTimer: () => {} };
  const c = createCoalescer(lazy);
  const applied = [];
  c.absolute("t", 1, (v) => applied.push(v));
  clock.advance(1);
  c.absolute("t", 2, (v) => applied.push(v));
  clock.advance(40);
  c.flushDue();
  check("with timers clamped, any later event flushes what is due", applied.join() === "1,2");
}
{
  const clock = fakeClock();
  const c = createCoalescer(clock);
  const sums = [];
  c.relative("s", 1, (a) => sums.push(a));
  c.relative("s", 1, (a) => sums.push(a));
  c.relative("s", 2, (a) => sums.push(a));
  clock.advance(WINDOW_MS);
  check("relative steps in one window add up", sums.join() === "1,3");
}
{
  const clock = fakeClock();
  const c = createCoalescer(clock);
  const a = [];
  const b = [];
  c.absolute("a", 1, (v) => a.push(v));
  c.absolute("b", 1, (v) => b.push(v));
  check("targets coalesce separately", a.length === 1 && b.length === 1);
  c.absolute("a", 2, (v) => a.push(v));
  c.drop("a");
  clock.advance(WINDOW_MS);
  check("a dropped target's waiting value is not applied", a.join() === "1");
}

// Feedback.
{
  const clock = fakeClock();
  const sent = [];
  const fb = createFeedback(clock, (d, bytes) => sent.push(bytes.join()));
  check("a first light is sent", fb.update("b1", "d1", [0xb0, 48, 127]) && sent.length === 1);
  check("the same light again is not", !fb.update("b1", "d1", [0xb0, 48, 127]) && sent.length === 1);
  clock.advance(5);
  fb.update("b1", "d1", [0xb0, 48, 0]);
  check("a change inside the window waits", sent.length === 1);
  clock.advance(WINDOW_MS);
  check("and goes out at its end", sent.at(-1) === "176,48,0");
  fb.snapshot();
  clock.advance(WINDOW_MS);
  fb.update("b1", "d1", [0xb0, 48, 0]);
  check("a snapshot sends every light again", sent.length === 3);
}
{
  const clock = fakeClock();
  const sent = [];
  const fb = createFeedback(clock, (d, bytes) => sent.push(bytes.join()));
  fb.update("f", "d1", [0xb0, 7, 10], { moving: true });
  clock.advance(30);
  fb.noteInput("f");
  fb.update("f", "d1", [0xb0, 7, 64], { moving: true });
  check("no feedback to the control that is moving", sent.length === 1);
  clock.advance(HOLD_MS + 1);
  check("its light follows once the hand is off", sent.at(-1) === "176,7,64");
}
{
  const clock = fakeClock();
  const fb = createFeedback(clock, () => {});
  fb.update("b1", "d1", [0xb0, 48, 127]);
  clock.advance(ECHO_MS - 10);
  check("an identical input inside the echo window is an echo", fb.classifyInput("d1", [0xb0, 48, 127]) === "echo");
  check("only once", fb.classifyInput("d1", [0xb0, 48, 127]) === "ok");
  check("another device's input is never an echo", fb.classifyInput("d2", [0xb0, 48, 127]) === "ok");
  fb.update("b2", "d1", [0xb0, 49, 127]);
  clock.advance(ECHO_MS + 5);
  check("after the window it is input again", fb.classifyInput("d1", [0xb0, 49, 127]) === "ok");
}
{
  const clock = fakeClock();
  const sent = [];
  let tripped = null;
  const fb = createFeedback(clock, (d, b) => sent.push(b), { onLoop: (d) => { tripped = d; } });
  for (let i = 0; i <= LOOP_LIMIT + 1; i += 1) {
    fb.update("b1", "d1", [0xb0, 48, i % 2 ? 127 : 0]);
    clock.advance(10);
    fb.classifyInput("d1", [0xb0, 48, i % 2 ? 127 : 0]);
    fb.classifyInput("d1", [0xb0, 48, i % 2 ? 127 : 0]);
    clock.advance(10);
  }
  check("the loop breaker trips past the limit", tripped === "d1" && fb.lightsOff("d1"));
  const n = sent.length;
  clock.advance(100);
  fb.update("b1", "d1", [0xb0, 48, 64]);
  check("and no light is sent to that device", sent.length === n);
  fb.resetLoop("d1");
  fb.update("b1", "d1", [0xb0, 48, 1]);
  check("until the person turns lights on again", sent.length === n + 1);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
