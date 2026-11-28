// Binding lookup, value transforms, pickup and buttons
// (static/js/controller/bindings.js, #1149).
import {
  DEBOUNCE_MS, HOLD_MS, TAKEOVER_TOLERANCE,
  bindingUsable, buttonFlush, buttonHoldDue, buttonInput, channelLabel, createButton, createIndex,
  createTakeover, eventDelta, gainFromNormalized, lookup, normalizedFromGain, normalizedValue,
  relativeDelta, releaseMomentary, sameControl, takeoverAccepts, takeoverApplied, takeoverReset,
  takeoverWatch, unityDetent,
} from "../../static/js/controller/bindings.js";
import { parse } from "../../static/js/controller/midiMessage.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}
const near = (a, b, e = 1e-9) => Math.abs(a - b) <= e;

function binding(source, extra = {}) {
  return {
    id: extra.id || "b_aaaaaaaa", scope: "studio", layer: "base", target: "studio.lane.vocals.volume",
    source: { bits: 7, encoding: "absolute", ...source }, button: null, takeover: "pickup",
    invert: false, range: null, step: null, feedback: null, ...extra,
  };
}

// Lookup.
{
  const vol = binding({ type: "cc", channel: 0, number: 7 });
  const mute = binding({ type: "note", channel: 0, number: 36, encoding: "button" }, { id: "b_bbbbbbbb", button: { mode: "toggle-on-press" } });
  const djFader = binding({ type: "cc", channel: 0, number: 7 }, { id: "b_cccccccc", scope: "dj" });
  const index = createIndex({ d_aaaaaa: { bindings: [vol, mute, djFader] }, d_bbbbbb: { bindings: [] } });
  check("a CC finds its bindings in every scope, in order",
    lookup(index, "d_aaaaaa", parse([0xb0, 7, 1])).map((b) => b.id).join() === "b_aaaaaaaa,b_cccccccc");
  check("Note On and Note Off both find the note binding",
    lookup(index, "d_aaaaaa", parse([0x90, 36, 1]))[0] === mute && lookup(index, "d_aaaaaa", parse([0x90, 36, 0]))[0] === mute);
  check("the channel is part of the key", lookup(index, "d_aaaaaa", parse([0xb1, 7, 1])).length === 0);
  check("a message from another device never matches", lookup(index, "d_bbbbbb", parse([0xb0, 7, 1])).length === 0);
  check("an unknown device matches nothing", lookup(index, null, parse([0xb0, 7, 1])).length === 0);
  const wide = createIndex({ d_aaaaaa: { bindings: [binding({ type: "cc14", channel: 0, number: 7, bits: 14 })] } });
  check("a 14-bit binding answers cc14, not the plain CC", lookup(wide, "d_aaaaaa", { type: "cc14", channel: 0, number: 7, value: 1 }).length === 1
    && lookup(wide, "d_aaaaaa", parse([0xb0, 7, 1])).length === 0);
  const pb = createIndex({ d_aaaaaa: { bindings: [binding({ type: "pitchbend", channel: 3, number: null, bits: 14 })] } });
  check("pitch bend keys on channel only", lookup(pb, "d_aaaaaa", parse([0xe3, 0, 64])).length === 1);
}
{
  const futureType = binding({ type: "sysex7", channel: 0, number: 1 });
  const futureMode = binding({ type: "note", channel: 0, number: 1, encoding: "button" }, { button: { mode: "layer" } });
  const shiftLayer = binding({ type: "cc", channel: 0, number: 1 }, { layer: "shift" });
  check("a binding with a type, mode or layer this build does not know does nothing",
    !bindingUsable(futureType) && !bindingUsable(futureMode) && !bindingUsable(shiftLayer));
  check("and is left out of the index", createIndex({ d_aaaaaa: { bindings: [futureType] } }).get("d_aaaaaa").size === 0);
}

// Absolute values.
{
  const b7 = binding({ type: "cc", channel: 0, number: 7 });
  check("7-bit: 0 and 127 are the ends", normalizedValue(b7, { value: 0 }) === 0 && normalizedValue(b7, { value: 127 }) === 1);
  const b14 = binding({ type: "cc14", channel: 0, number: 7, bits: 14 });
  check("14-bit: 16383 is the top", normalizedValue(b14, { value: 16383 }) === 1);
  const pb = binding({ type: "pitchbend", channel: 0, number: null, bits: 14 });
  check("pitch bend: centre 8192 is just above half", near(normalizedValue(pb, { value: 8192 }), 8192 / 16383));
  const n7 = binding({ type: "nrpn", channel: 0, number: 130, bits: 7 });
  check("7-bit NRPN reads value >> 7", normalizedValue(n7, { value: 127 << 7 }) === 1 && near(normalizedValue(n7, { value: 64 << 7 }), 64 / 127));
  check("an NRPN increment has no position", normalizedValue(n7, { value: null, delta: 1 }) === null);
  const inv = binding({ type: "cc", channel: 0, number: 7 }, { invert: true });
  check("invert flips", normalizedValue(inv, { value: 127 }) === 0);
  const ranged = binding({ type: "cc", channel: 0, number: 7 }, { range: [0.25, 0.75] });
  check("range maps into the sub-range", normalizedValue(ranged, { value: 0 }) === 0.25 && normalizedValue(ranged, { value: 127 }) === 0.75);
}

// The unity detent.
check("CC 64 is exactly gain 1", gainFromNormalized(64 / 127, 7) === 1);
check("CC 0 is silence and CC 127 is gain 2", gainFromNormalized(0, 7) === 0 && gainFromNormalized(1, 7) === 2);
check("14-bit: 8192 is exactly gain 1", gainFromNormalized(8192 / 16383, 14) === 1);
check("the detent sits at the physical centre", near(unityDetent(7), 64 / 127) && near(unityDetent(14), 8192 / 16383));
check("gain to position is the inverse", [0, 0.3, 1, 1.4, 2].every((g) => near(gainFromNormalized(normalizedFromGain(g, 7), 7), g, 1e-12)));
check("gain 1 sits on CC 64", Math.round(normalizedFromGain(1, 7) * 127) === 64);
check("the curve is monotonic", (() => {
  let prev = -1;
  for (let v = 0; v <= 127; v += 1) {
    const g = gainFromNormalized(v / 127, 7);
    if (g <= prev) return false;
    prev = g;
  }
  return true;
})());

// Relative encodings.
check("two's complement: 1 is +1, 127 is -1", relativeDelta("relative-twos", 1) === 1 && relativeDelta("relative-twos", 127) === -1);
check("two's complement acceleration", relativeDelta("relative-twos", 5) === 5 && relativeDelta("relative-twos", 120) === -8);
check("sign and magnitude: 1 is +1, 65 is -1", relativeDelta("relative-signmag", 1) === 1 && relativeDelta("relative-signmag", 65) === -1);
check("sign and magnitude acceleration", relativeDelta("relative-signmag", 72) === -8);
check("offset 64: 65 is +1, 63 is -1", relativeDelta("relative-offset64", 65) === 1 && relativeDelta("relative-offset64", 63) === -1);
check("offset 64 acceleration", relativeDelta("relative-offset64", 70) === 6 && relativeDelta("relative-offset64", 58) === -6);
check("no movement is zero", relativeDelta("relative-twos", 0) === 0 && relativeDelta("relative-signmag", 0) === 0
  && relativeDelta("relative-offset64", 64) === 0);
check("the same byte reads differently by encoding (65)", relativeDelta("relative-twos", 65) === -63
  && relativeDelta("relative-signmag", 65) === -1 && relativeDelta("relative-offset64", 65) === 1);
check("bad input is zero", relativeDelta("relative-twos", 128) === 0 && relativeDelta("absolute", 5) === 0 && relativeDelta("relative-twos", 1.5) === 0);
{
  const enc = binding({ type: "cc", channel: 0, number: 16, encoding: "relative-twos" });
  check("eventDelta reads the encoding", eventDelta(enc, { value: 127 }) === -1);
  check("invert turns the direction round", eventDelta({ ...enc, invert: true }, { value: 127 }) === 1);
  const nr = binding({ type: "nrpn", channel: 0, number: 3, bits: 14, encoding: "relative-twos" });
  check("NRPN increment and decrement use their delta", eventDelta(nr, { delta: 1, value: null }) === 1 && eventDelta(nr, { delta: -1 }) === -1);
}

// Soft takeover.
{
  const s = createTakeover();
  check("starts not engaged", !s.engaged);
  check("first message far away: only the tolerance test, ignored", !takeoverAccepts(s, 1, 0.5));
  check("still far, same side: ignored", !takeoverAccepts(s, 0.9, 0.5));
  check("crossing the software value engages", takeoverAccepts(s, 0.3, 0.5));
  check("engaged: every value applies", takeoverAccepts(s, 0.95, 0.5));
}
{
  const s = createTakeover();
  check("within tolerance engages", takeoverAccepts(s, 0.5 + TAKEOVER_TOLERANCE * 0.9, 0.5));
  const t = createTakeover();
  check("just outside tolerance on the first message does not", !takeoverAccepts(t, 0.5 + TAKEOVER_TOLERANCE * 1.1, 0.5));
}
{
  const s = createTakeover();
  takeoverAccepts(s, 0.5, 0.5);
  takeoverApplied(s, 0.5);
  check("the binding's own value is not an outside change", !takeoverWatch(s, 0.5015) && s.engaged);
  check("another path moving the value disengages", takeoverWatch(s, 0.7) && !s.engaged);
  check("then the hardware must pick it up again", !takeoverAccepts(s, 0.2, 0.7));
  takeoverAccepts(s, 0.7, 0.7);
  takeoverReset(s);
  check("reset (reconnect, song load, mode change) disengages and forgets the last position",
    !s.engaged && s.lastHw === null && s.lastApplied === null);
}

// Buttons.
function btn(mode, type = "note") {
  return binding({ type, channel: 0, number: 1, encoding: "button" }, { button: { mode }, takeover: null });
}
const on = parse([0x90, 1, 127]);
const offV0 = parse([0x90, 1, 0]);
const offMsg = parse([0x80, 1, 0]);
{
  const b = btn("toggle-on-press");
  const s = createButton();
  const a1 = buttonInput(b, s, on, 0).action;
  const a2 = buttonInput(b, s, offV0, 100).action;
  check("toggle-on-press: Note On then Note On 0 toggles once", a1 === "activate" && a2 === null);
  check("a second press toggles again", buttonInput(b, s, on, 300).action === "activate");
}
{
  const b = btn("toggle-every", "cc");
  const s = createButton();
  const r = [parse([0xb0, 1, 127]), parse([0xb0, 1, 0]), parse([0xb0, 1, 127])].map((m, i) => buttonInput(b, s, m, i * 400).action);
  check("toggle-every with latching input (127, then 0 on the next press): one toggle per press", r.every((x) => x === "activate"));
}
{
  const b = btn("momentary");
  const s = createButton();
  check("momentary: on at press, off at release", buttonInput(b, s, on, 0).action === "on" && buttonInput(b, s, offMsg, 200).action === "off");
}
{
  const b = btn("trigger", "cc");
  const s = createButton();
  check("trigger fires on press only", buttonInput(b, s, parse([0xb0, 1, 127]), 0).action === "activate"
    && buttonInput(b, s, parse([0xb0, 1, 0]), 100).action === null);
  check("a button CC below 64 is a release, 64 and up a press", buttonInput(b, s, parse([0xb0, 1, 64]), 300).action === "activate");
}
{
  const b = btn("toggle-on-press");
  const s = createButton();
  buttonInput(b, s, on, 0);
  buttonInput(b, s, offMsg, 5);
  check("debounce: a press 19 ms after the last change is a bounce", buttonInput(b, s, on, 19).action === null);
  const t = createButton();
  buttonInput(b, t, on, 0);
  buttonInput(b, t, offMsg, 21 + 100);
  check("debounce: a press 21 ms after the last change counts", buttonInput(b, t, on, 21 + 100 + 21).action === "activate");
  check("the constant is 20 ms", DEBOUNCE_MS === 20);
}
{
  const b = btn("momentary");
  const s = createButton();
  buttonInput(b, s, on, 0);
  const early = buttonInput(b, s, offMsg, 10);
  check("a release inside the debounce window waits instead of being lost", early.action === null && early.flushAt === 20);
  check("flushing before the window ends does nothing", buttonFlush(b, s, 15) === null);
  check("flushing at the window end lets go", buttonFlush(b, s, 20) === "off" && !s.down);
  const t = createButton();
  buttonInput(b, t, on, 0);
  buttonInput(b, t, offMsg, 5);
  buttonInput(b, t, on, 10);
  check("a bounce press cancels the waiting release", buttonFlush(b, t, 30) === null && t.down);
}
{
  const b = btn("toggle-on-press");
  const s = createButton();
  buttonInput(b, s, on, 0);
  check("hold: not before 500 ms", !buttonHoldDue(s, HOLD_MS - 1));
  check("hold: at 500 ms, once", buttonHoldDue(s, HOLD_MS) && !buttonHoldDue(s, HOLD_MS + 100));
  buttonInput(b, s, offMsg, 600);
  check("released: no hold", !buttonHoldDue(s, 2000));
}
{
  const b = btn("momentary");
  const s = createButton();
  buttonInput(b, s, on, 0);
  check("overflow fail-safe releases a held momentary binding", releaseMomentary(b, s) === "off" && !s.down);
  check("and does nothing when nothing is held", releaseMomentary(b, s) === null);
  check("and never touches a toggle", releaseMomentary(btn("toggle-on-press"), { down: true }) === null);
}

// Same control.
{
  const a = binding({ type: "cc", channel: 0, number: 7 }, { id: "b_aaaaaaaa" });
  const b = binding({ type: "cc", channel: 0, number: 7 }, { id: "b_bbbbbbbb", target: "studio.lane.drums.volume" });
  const c = binding({ type: "cc", channel: 0, number: 7 }, { id: "b_cccccccc", scope: "dj" });
  const d = binding({ type: "cc", channel: 1, number: 7 }, { id: "b_dddddddd" });
  const device = { bindings: [a, b, c, d] };
  const same = sameControl(device, a);
  check("same message, scope and layer is the same control", same.length === 1 && same[0] === b);
  check("the same message in another scope is not", !same.includes(c) && !same.includes(d));
  const fresh = binding({ type: "cc", channel: 0, number: 7 }, { id: undefined });
  check("a binding not yet saved finds the existing ones", sameControl(device, fresh).length === 2);
}

check("channel 0 is shown as 1, 15 as 16", channelLabel(0) === "1" && channelLabel(15) === "16");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
