// The audio watchdog on its own (audioHealth.js, #1379): what it asks of a
// context that is down, and when it stays quiet.
//
// Run:  node tests/js/audio-health.test.mjs
import { wakeContext, createAudioWatchdog, STALL_MS } from "../../static/js/audioHealth.js";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`); }
};

const mk = (state) => ({ state, currentTime: 0, resumes: 0, resume() { this.resumes++; return Promise.resolve(); } });

for (const state of ["suspended", "interrupted"]) {
  const c = mk(state);
  check(`wakeContext asks a ${state} context to run`, wakeContext(c) === true && c.resumes === 1);
}
for (const state of ["running", "closed"]) {
  const c = mk(state);
  check(`wakeContext leaves a ${state} context alone`, wakeContext(c) === false && c.resumes === 0);
}
check("wakeContext survives a resume() that throws", wakeContext({ state: "suspended", resume() { throw new Error("x"); } }) === true);
check("wakeContext survives a null context", wakeContext(null) === false);

// A long gap between checks (paused, throttled tab, machine asleep) judges nothing.
{
  let w = 0; const c = mk("running"); const got = [];
  const dog = createAudioWatchdog(c, (why) => got.push(why), () => w);
  dog.check();
  w += 60000; // asleep; the clock did not move
  dog.check();
  w += 100; c.currentTime += 0.1; dog.check();
  check("a gap in the checks is not read as a stall", got.length === 0, JSON.stringify(got));
}

// A frozen clock is reported after STALL_MS and only once.
{
  let w = 0; const c = mk("running"); const got = [];
  const dog = createAudioWatchdog(c, (why) => got.push(why), () => w);
  for (let i = 0; i < 40; i++) { w += STALL_MS / 10; dog.check(); }
  check("a frozen clock is reported once", got.length === 1 && got[0] === "clock-frozen", JSON.stringify(got));
}

// A closed context is reported at once.
{
  let w = 0; const got = [];
  const dog = createAudioWatchdog(mk("closed"), (why) => got.push(why), () => w);
  dog.check();
  check("a closed context is reported", got[0] === "closed", JSON.stringify(got));
}

console.log(`\n${pass}/${pass + fail} checks passed`);
process.exit(fail ? 1 : 0);
