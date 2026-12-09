// 14-bit CC pairs, NRPN and RPN (static/js/controller/midiAssembler.js, #1149).
import { createAssembler } from "../../static/js/controller/midiAssembler.js";
import { parse } from "../../static/js/controller/midiMessage.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}
const cc = (ch, n, v) => parse([0xb0 | ch, n, v]);
function feed(a, msgs) {
  return msgs.flatMap((m) => a.push(m));
}

// 14-bit pairs.
{
  const a = createAssembler();
  const out = feed(a, [cc(0, 7, 100), cc(0, 39, 5)]);
  const wide = out.filter((e) => e.type === "cc14");
  check("MSB then LSB: two cc14 events, coarse then combined",
    wide.length === 2 && wide[0].value === 100 << 7 && wide[1].value === ((100 << 7) | 5) && wide[1].number === 7,
    JSON.stringify(wide));
  check("both halves also arrive as plain CCs", out.filter((e) => e.type === "cc").map((e) => e.number).join() === "7,39");
}
{
  const a = createAssembler();
  const out = feed(a, [cc(0, 39, 5)]);
  check("an LSB before any MSB is not emitted as 14-bit", out.filter((e) => e.type === "cc14").length === 0);
}
{
  const a = createAssembler();
  feed(a, [cc(0, 7, 100), cc(0, 39, 99)]);
  const out = feed(a, [cc(0, 7, 101)]);
  check("an MSB resets the LSB to zero", out.find((e) => e.type === "cc14").value === 101 << 7);
  const lsb = feed(a, [cc(0, 39, 1)]);
  check("the next LSB combines with the new MSB", lsb.find((e) => e.type === "cc14").value === ((101 << 7) | 1));
}
{
  const a = createAssembler();
  feed(a, [cc(0, 7, 100)]);
  const other = feed(a, [cc(1, 39, 3)]);
  check("halves on another channel do not combine", other.filter((e) => e.type === "cc14").length === 0);
  const high = feed(a, [cc(0, 70, 3)]);
  check("CC 64 and up are plain only", high.length === 1 && high[0].type === "cc");
}

// NRPN.
{
  const a = createAssembler();
  const sel = feed(a, [cc(0, 99, 1), cc(0, 98, 2)]);
  check("NRPN selects are not plain CCs", sel.length === 0);
  const msb = feed(a, [cc(0, 6, 64)]);
  check("data entry MSB: nrpn event, parameter 130, value 64 << 7",
    msb.length === 1 && msb[0].type === "nrpn" && msb[0].number === (1 << 7 | 2) && msb[0].value === 64 << 7 && msb[0].bits === 14,
    JSON.stringify(msb));
  const lsb = feed(a, [cc(0, 38, 3)]);
  check("data entry LSB combines", lsb[0].value === ((64 << 7) | 3));
  const inc = feed(a, [cc(0, 96, 1), cc(0, 97, 1)]);
  check("increment and decrement carry a delta", inc[0].delta === 1 && inc[1].delta === -1 && inc[0].value === null);
  const plain6 = feed(a, [cc(0, 6, 10)]);
  check("CC 6 on an NRPN channel is not a plain CC", plain6.every((e) => e.type === "nrpn"));
  const nul = feed(a, [cc(0, 101, 127), cc(0, 100, 127)]);
  check("RPN null emits nothing", nul.length === 0);
  const after = feed(a, [cc(0, 6, 10)]);
  check("after RPN null CC 6 is plain again", after.some((e) => e.type === "cc" && e.number === 6) && !after.some((e) => e.type === "nrpn"));
}
{
  const a = createAssembler();
  feed(a, [cc(0, 99, 0), cc(0, 98, 5)]);
  const only = feed(a, [cc(0, 6, 127)]);
  check("a 7-bit NRPN device gives values in steps of 128", only[0].value === 127 << 7);
  const lsbFirst = createAssembler();
  feed(lsbFirst, [cc(0, 99, 0), cc(0, 98, 5)]);
  check("a data LSB before its MSB is not emitted", feed(lsbFirst, [cc(0, 38, 3)]).length === 0);
}
{
  const a = createAssembler();
  feed(a, [cc(0, 101, 0), cc(0, 100, 0)]);
  const rpn = feed(a, [cc(0, 6, 2)]);
  check("RPN parameter 0 is rpn", rpn[0].type === "rpn" && rpn[0].number === 0);
}
{
  const a = createAssembler();
  const plain = feed(a, [cc(0, 6, 50)]);
  check("plain CC 6 on a channel that never used NRPN still works", plain.some((e) => e.type === "cc" && e.number === 6 && e.value === 50));
  feed(a, [cc(1, 99, 0), cc(1, 98, 1)]);
  check("NRPN on channel 2 leaves channel 1 plain", feed(a, [cc(0, 6, 51)]).some((e) => e.type === "cc"));
}
{
  const a = createAssembler();
  const note = parse([0x90, 60, 100]);
  check("other messages pass through", a.push(note)[0] === note);
  feed(a, [cc(0, 7, 1)]);
  a.reset();
  check("reset forgets stored halves", feed(a, [cc(0, 39, 1)]).filter((e) => e.type === "cc14").length === 0);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
