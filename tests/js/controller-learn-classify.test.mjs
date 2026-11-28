// What kind of control a Learn gesture came from
// (static/js/controller/learnClassify.js, #1149).
import { bindingFor, classifyGesture, resolveDirection } from "../../static/js/controller/learnClassify.js";
import { createAssembler } from "../../static/js/controller/midiAssembler.js";
import { parse } from "../../static/js/controller/midiMessage.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}
/** Raw messages through the assembler, as the hub feeds Learn. */
function events(msgs) {
  const a = createAssembler();
  return msgs.flatMap((m) => a.push(parse(m)));
}
const ccRun = (n, values, ch = 0) => values.map((v) => [0xb0 | ch, n, v]);
const show = (r) => JSON.stringify(r);

// Buttons.
{
  const r = classifyGesture(events([[0x90, 36, 127], [0x90, 36, 0]]));
  check("Note On then Note On 0: a button with a release", r.status === "ok" && r.control.kind === "button"
    && r.control.source.type === "note" && r.control.source.number === 36 && r.control.releaseSeen, show(r));
}
{
  const r = classifyGesture(events([[0x99, 40, 90]]));
  check("Note On alone: a button without a release", r.control.kind === "button" && !r.control.releaseSeen && r.control.source.channel === 9);
}
{
  const r = classifyGesture(events(ccRun(48, [127, 0])));
  check("CC 127 then 0: a button with a release", r.control.kind === "button" && r.control.source.type === "cc" && r.control.releaseSeen);
  const only = classifyGesture(events(ccRun(48, [127])));
  check("CC 127 once: a button without a release", only.control.kind === "button" && !only.control.releaseSeen);
  const zero = classifyGesture(events(ccRun(48, [0])));
  check("CC 0 once (latching, second press): a button", zero.control.kind === "button" && !zero.control.releaseSeen);
}

// Absolute.
{
  const r = classifyGesture(events(ccRun(7, [10, 20, 35, 50, 70, 90])));
  check("a monotonic run across both sides: absolute", r.control.kind === "absolute" && r.control.source.encoding === "absolute", show(r));
  const back = classifyGesture(events(ccRun(7, [30, 40, 50, 60, 70, 65, 55])));
  check("a run that turns back still counts", back.control.kind === "absolute");
  const wide = classifyGesture(events([...ccRun(0, [10, 11]), [0xb0, 32, 5], ...ccRun(0, [12]), [0xb0, 32, 9]]));
  check("CC n with CC n + 32: a 14-bit pair", wide.control.source.type === "cc14" && wide.control.source.number === 0 && wide.control.source.bits === 14, show(wide));
  const bend = classifyGesture(events([[0xe0, 0, 64], [0xe0, 0, 70], [0xe0, 0, 80]]));
  check("pitch bend: absolute 14-bit", bend.control.source.type === "pitchbend" && bend.control.source.bits === 14);
  const nrpn = classifyGesture(events([[0xb0, 99, 0], [0xb0, 98, 7], [0xb0, 6, 10], [0xb0, 38, 3], [0xb0, 6, 11], [0xb0, 38, 9]]));
  check("NRPN with a fine half: absolute 14-bit", nrpn.control.source.type === "nrpn" && nrpn.control.source.number === 7 && nrpn.control.source.bits === 14, show(nrpn));
  const coarse = classifyGesture(events([[0xb0, 99, 0], [0xb0, 98, 7], [0xb0, 6, 10], [0xb0, 6, 11], [0xb0, 6, 12]]));
  check("NRPN with CC 6 only: 7-bit", coarse.control.source.bits === 7);
  const step = classifyGesture(events([[0xb0, 99, 0], [0xb0, 98, 7], [0xb0, 96, 1], [0xb0, 96, 1]]));
  check("NRPN increment: relative", step.control.kind === "relative" && step.control.source.type === "nrpn");
}

// Encoders.
{
  const r = classifyGesture(events(ccRun(16, [65, 65, 66, 65, 67, 65])));
  check("values in 65..79 that repeat: offset 64 or sign and magnitude: ask", r.status === "ask-direction"
    && r.candidates.includes("relative-offset64") && r.candidates.includes("relative-signmag") && !r.candidates.includes("absolute"), show(r));
  const down = resolveDirection(r, events(ccRun(16, [63, 63, 62])));
  check("turned the other way into 49..63: offset 64", down.control.source.encoding === "relative-offset64", show(down));
  const sm = resolveDirection(r, events(ccRun(16, [1, 1, 2])));
  check("turned the other way into 1..15: sign and magnitude", sm.control.source.encoding === "relative-signmag", show(sm));
}
{
  const r = classifyGesture(events(ccRun(16, [63, 63, 62, 63])));
  check("values in 49..63: offset 64 turned down, decided at once", r.status === "ok" && r.control.source.encoding === "relative-offset64", show(r));
  const t = classifyGesture(events(ccRun(16, [127, 127, 127, 126])));
  check("values near 127: two's complement turned down, decided at once", t.control.source.encoding === "relative-twos", show(t));
  const t127 = classifyGesture(events(ccRun(16, [127, 127, 127])));
  check("127 three times is an encoder, not one button press", t127.control.kind === "relative" && t127.control.source.encoding === "relative-twos");
}
{
  const r = classifyGesture(events(ccRun(16, [1, 1, 2, 1, 1])));
  check("values in 1..8: two's complement or sign and magnitude: ask", r.status === "ask-direction"
    && r.candidates.join() === "relative-twos,relative-signmag", show(r));
  check("twos is the reading shown while asking", r.control.source.encoding === "relative-twos");
  const twos = resolveDirection(r, events(ccRun(16, [127, 127, 126])));
  check("the other way near 127 decides two's complement", twos.control.source.encoding === "relative-twos");
  const signmag = resolveDirection(r, events(ccRun(16, [65, 65, 66])));
  check("the other way near 65 decides sign and magnitude", signmag.control.source.encoding === "relative-signmag");
  const skipped = resolveDirection(r, null);
  check("skipping uses two's complement", skipped.status === "ok" && skipped.control.source.encoding === "relative-twos");
}
{
  const both = classifyGesture(events(ccRun(16, [1, 1, 127, 127, 2])));
  check("turned both ways in one gesture (1 and 127): two's complement", both.control.source.encoding === "relative-twos", show(both));
  const sm = classifyGesture(events(ccRun(16, [1, 1, 2, 1, 65, 65, 66])));
  check("turned both ways (1 and 65): sign and magnitude", sm.control.source.encoding === "relative-signmag", show(sm));
}

// The slow knob near the centre.
{
  const r = classifyGesture(events(ccRun(7, [65, 66, 67, 68])));
  check("an absolute knob moved a little above the centre is not taken for an encoder",
    r.status === "ask-direction" && r.candidates.includes("absolute"), show(r));
  const back = resolveDirection(r, events(ccRun(7, [67, 66, 65, 64, 63])));
  check("turned back it runs on from where it stopped: absolute", back.control.kind === "absolute", show(back));
  const enc = resolveDirection(r, events(ccRun(7, [63, 63, 62])));
  check("an offset 64 encoder turned back gives 63s", enc.control.source.encoding === "relative-offset64", show(enc));
  const centre = classifyGesture(events(ccRun(7, [63, 64, 65, 66])));
  check("a slow knob across 64 is absolute", centre.control.kind === "absolute", show(centre));
  const quick = classifyGesture(events(ccRun(7, [60, 62, 63, 65, 66, 67])));
  check("a quick knob across the centre, missing 64, is absolute, not offset 64 both ways", quick.control.kind === "absolute", show(quick));
}

// Unclear and empty.
check("nothing received", classifyGesture([]).status === "empty");
check("program change alone is not a control", classifyGesture(events([[0xc0, 4]])).status === "empty");
{
  const r = classifyGesture(events(ccRun(20, [10, 90, 10])));
  check("anything else is unclear, with what was received", r.status === "unclear" && r.seen[0].number === 20 && r.seen[0].count === 3, show(r));
}

// What a target accepts.
const VOLUME = ["absolute", "relative"];
const MUTE = ["toggle", "momentary"];
const PLAY = ["trigger"];
const SEEK = ["relative"];
{
  const fader = classifyGesture(events(ccRun(7, [10, 30, 50, 70]))).control;
  const enc = classifyGesture(events(ccRun(16, [63, 62, 63, 63]))).control;
  const button = classifyGesture(events([[0x90, 1, 127], [0x80, 1, 0]])).control;
  const latch = classifyGesture(events(ccRun(48, [127]))).control;
  const v = bindingFor(fader, VOLUME);
  check("volume takes a fader, with pickup by default", v.ok && v.takeover === "pickup" && v.button === null);
  check("volume takes an encoder", bindingFor(enc, VOLUME).ok && bindingFor(enc, VOLUME).takeover === null);
  check("volume refuses a button and says why", bindingFor(button, VOLUME).reason === "needsContinuous");
  check("mute takes a button: toggle on press when it sends a release",
    bindingFor(button, MUTE).button.mode === "toggle-on-press");
  check("mute takes a button that sends no release as toggle-every", bindingFor(latch, MUTE).button.mode === "toggle-every");
  check("mute refuses a fader", bindingFor(fader, MUTE).reason === "needsButton");
  check("play takes a button as a trigger", bindingFor(button, PLAY).button.mode === "trigger");
  check("play with a press-only button fires on every message", bindingFor(latch, PLAY).button.mode === "toggle-every");
  check("seek takes an encoder and refuses a fader", bindingFor(enc, SEEK).ok && bindingFor(fader, SEEK).reason === "needsEncoder");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
