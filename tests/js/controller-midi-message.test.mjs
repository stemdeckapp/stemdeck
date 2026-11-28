// MIDI bytes to normalized events (static/js/controller/midiMessage.js, #1149).
import { createStreamParser, isRealTime, isSystem, messageLength, parse } from "../../static/js/controller/midiMessage.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Lengths by status.
check("note, CC, poly pressure and pitch bend are three bytes",
  [0x80, 0x90, 0xa0, 0xb0, 0xe0, 0x9f].every((s) => messageLength(s) === 3));
check("program change and channel pressure are two bytes", messageLength(0xc3) === 2 && messageLength(0xd0) === 2);
check("system common lengths", messageLength(0xf1) === 2 && messageLength(0xf2) === 3 && messageLength(0xf3) === 2
  && messageLength(0xf6) === 1 && messageLength(0xf0) === -1);
check("real-time is one byte", [0xf8, 0xfa, 0xfb, 0xfc, 0xfe, 0xff].every((s) => messageLength(s) === 1));
check("a data byte starts no message", messageLength(0x40) === 0 && messageLength(-1) === 0 && messageLength(256) === 0);
check("real-time and system ranges", isRealTime(0xf8) && !isRealTime(0xf7) && isSystem(0xf0) && !isSystem(0xef));

// Every channel kind.
check("Note On", same(parse([0x91, 60, 100]), { type: "noteon", channel: 1, number: 60, value: 100, bits: 7 }));
check("Note Off", same(parse([0x80, 60, 64]), { type: "noteoff", channel: 0, number: 60, value: 64, bits: 7 }));
check("Note On with velocity 0 is a Note Off",
  same(parse([0x9f, 36, 0]), { type: "noteoff", channel: 15, number: 36, value: 0, bits: 7 }));
check("CC", same(parse([0xb2, 7, 127]), { type: "cc", channel: 2, number: 7, value: 127, bits: 7 }));
check("poly pressure", parse([0xa0, 60, 5]).type === "polyat");
check("program change", same(parse([0xc0, 5]), { type: "program", channel: 0, number: 5, value: 5, bits: 7 }));
check("channel pressure has no number", same(parse([0xd4, 99]), { type: "chanat", channel: 4, number: null, value: 99, bits: 7 }));
check("pitch bend is 14-bit, LSB first", same(parse([0xe0, 0x7f, 0x7f]), { type: "pitchbend", channel: 0, number: null, value: 16383, bits: 14 }));
check("pitch bend centre is 8192", parse([0xe0, 0x00, 0x40]).value === 8192);

// Malformed and ignored.
check("a data byte with the high bit is refused", parse([0xb0, 7, 0x80]) === null);
check("a short message is refused", parse([0xb0, 7]) === null && parse([0x90]) === null);
check("a long message is refused", parse([0xc0, 1, 2]) === null);
check("no status is refused", parse([0x40, 1, 2]) === null && parse([]) === null && parse(null) === null);
check("SysEx, clock, start, stop, active sensing and reset are dropped",
  [[0xf0, 1, 0xf7], [0xf8], [0xfa], [0xfc], [0xfe], [0xff], [0xf2, 1, 2], [0xf1, 1], [0xf3, 1], [0xf6]].every((m) => parse(m) === null));

// The stream parser, for raw byte runs.
{
  const p = createStreamParser();
  const ev = p.push([0xb0, 7, 10, 7, 11, 7, 12]);
  check("running status reuses the last channel status",
    ev.length === 3 && ev.every((e) => e.type === "cc" && e.number === 7) && ev.map((e) => e.value).join() === "10,11,12");
}
{
  const p = createStreamParser();
  const ev = p.push([0x90, 0xf8, 60, 0xfe, 100]);
  check("real-time inside a message is dropped and does not break it",
    ev.length === 1 && ev[0].type === "noteon" && ev[0].value === 100);
}
{
  const p = createStreamParser();
  const ev = p.push([0x90, 60, 100, 0xf8, 61, 100]);
  check("real-time does not reset running status", ev.length === 2 && ev[1].number === 61);
}
{
  const p = createStreamParser();
  const ev = p.push([0x40, 0x41, 0xb0, 1, 2]);
  check("orphan data bytes before any status are dropped", ev.length === 1 && ev[0].number === 1);
}
{
  const p = createStreamParser();
  const ev = p.push([0xb0, 1, 2, 0xf6, 3, 4]);
  check("system common clears running status", ev.length === 1);
}
{
  const p = createStreamParser();
  const ev = p.push([0xf0, 0x7e, 0x01, 0x02, 0xf7, 0x90, 60, 0]);
  check("SysEx is skipped up to its end", ev.length === 1 && ev[0].type === "noteoff");
}
{
  const p = createStreamParser();
  const ev = p.push([0xf0, 0x01, 0x02, 0x90, 60, 1]);
  check("a status byte ends an unterminated SysEx", ev.length === 1 && ev[0].type === "noteon");
}
{
  const p = createStreamParser();
  const a = p.push([0xb0, 7]);
  const b = p.push([99]);
  check("a message split across two pushes is assembled", a.length === 0 && b.length === 1 && b[0].value === 99);
  p.reset();
  check("reset forgets running status", p.push([5, 6]).length === 0);
}
{
  const p = createStreamParser();
  const ev = p.push([0x90, 60, 0, 0x90, 60, 127]);
  check("velocity 0 is a Note Off in a stream too", ev[0].type === "noteoff" && ev[1].type === "noteon");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
