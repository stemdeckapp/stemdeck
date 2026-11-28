// Which saved device a live port is (static/js/controller/deviceIdentity.js, #1149).
import {
  SEEN_IDS_LIMIT, compareKey, matchPorts, nextOrdinal, normalizeName, pairOutput, withSeenId,
} from "../../static/js/controller/deviceIdentity.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}

// Names.
check("WinMM: a second identical device's \"2- \" is dropped", normalizeName("2- nanoKONTROL2", "winmm") === "nanoKONTROL2");
check("Web MIDI on Windows uses the same names", normalizeName("3- nanoKONTROL2", "webmidi") === "nanoKONTROL2");
check("CoreMIDI names are left alone", normalizeName("2- Thing", "coremidi") === "2- Thing");
check("ALSA: the client:port numbers are dropped", normalizeName("nanoKONTROL2:nanoKONTROL2 MIDI 1 20:0", "alsa") === "nanoKONTROL2:nanoKONTROL2 MIDI 1");
check("whitespace collapsed, trimmed", normalizeName("  Launch   Control  XL ", "coremidi") === "Launch Control XL");
check("Unicode NFC", normalizeName(`Cafe${String.fromCodePoint(0x301)}`, "coremidi") === `Caf${String.fromCodePoint(0xe9)}`);
check("case kept for display, compared without it", normalizeName("NanoKontrol", "winmm") === "NanoKontrol"
  && compareKey("NanoKontrol") === compareKey("nanokontrol"));
const long = "A Very Long Controller Name That WinMM Cuts";
check("names compare on WinMM's 31-character prefix", compareKey(long) === compareKey(long.slice(0, 31)));

// Matching.
const dev = (name, extra = {}) => ({
  name, enabled: true, bindings: [],
  match: { name, manufacturer: null, ordinal: 1, seenIds: {}, ...extra },
});
{
  const devices = { d_aaaaaa: dev("nanoKONTROL2", { seenIds: { winmm: ["id-1"] } }) };
  const r = matchPorts([{ id: "id-1", name: "nanoKONTROL2" }], devices, "winmm");
  check("rule 1: a seen id with the same name matches", r.assigned.get("id-1") === "d_aaaaaa");
}
{
  const devices = { d_aaaaaa: dev("nanoKONTROL2", { seenIds: { alsa: ["24:0"] } }) };
  const r = matchPorts([{ id: "24:0", name: "Launchpad X 24:0" }], devices, "alsa");
  check("rule 1 needs the name too: ALSA reuses client numbers for another device", !r.assigned.has("24:0") && r.unknown.includes("24:0"));
}
{
  const devices = { d_aaaaaa: dev("nanoKONTROL2") };
  const r = matchPorts([{ id: "other-socket", name: "nanoKONTROL2" }], devices, "winmm");
  check("rule 2: one saved, one live, same name: matched (another USB socket)", r.assigned.get("other-socket") === "d_aaaaaa");
}
{
  const devices = {
    d_aaaaaa: dev("nanoKONTROL2", { ordinal: 1, seenIds: { winmm: ["s1"] } }),
    d_bbbbbb: dev("nanoKONTROL2", { ordinal: 2, seenIds: { winmm: ["s2"] } }),
  };
  const r = matchPorts([{ id: "s2", name: "2- nanoKONTROL2" }, { id: "s1", name: "nanoKONTROL2" }], devices, "winmm");
  check("two identical units with seen ids: each to its own", r.assigned.get("s1") === "d_aaaaaa" && r.assigned.get("s2") === "d_bbbbbb");
}
{
  const devices = {
    d_aaaaaa: dev("nanoKONTROL2", { ordinal: 1, seenIds: { winmm: ["s1"] } }),
    d_bbbbbb: dev("nanoKONTROL2", { ordinal: 2, seenIds: { winmm: ["s2"] } }),
  };
  const r = matchPorts([{ id: "s9", name: "nanoKONTROL2" }, { id: "s8", name: "2- nanoKONTROL2" }], devices, "winmm");
  check("rule 3: identical units in new sockets are matched to neither", r.assigned.size === 0);
  check("and reported for identifying", r.ambiguous.length === 1 && r.ambiguous[0].portIds.length === 2
    && r.ambiguous[0].deviceIds.length === 2 && r.ambiguous[0].name === "nanoKONTROL2");
}
{
  const devices = {
    d_aaaaaa: dev("nanoKONTROL2", { ordinal: 1, seenIds: { winmm: ["s1"] } }),
    d_bbbbbb: dev("nanoKONTROL2", { ordinal: 2, seenIds: { winmm: ["s2"] } }),
  };
  const r = matchPorts([{ id: "s2", name: "nanoKONTROL2" }], devices, "winmm");
  check("unplugging #1 does not turn #2 into #1", r.assigned.get("s2") === "d_bbbbbb");
  const r2 = matchPorts([{ id: "s7", name: "nanoKONTROL2" }], devices, "winmm");
  check("one unit, two saved profiles, no seen id: ambiguous, never picked by order", r2.assigned.size === 0 && r2.ambiguous.length === 1);
}
{
  const devices = { d_aaaaaa: dev("nanoKONTROL2", { seenIds: { winmm: ["s1"] } }) };
  const r = matchPorts([{ id: "s1", name: "nanoKONTROL2" }, { id: "s5", name: "2- nanoKONTROL2" }], devices, "winmm");
  check("a second unit with no profile of its own is a new device", r.assigned.get("s1") === "d_aaaaaa" && r.unknown.includes("s5"));
}
{
  const r = matchPorts([{ id: "x", name: "Launchkey 25" }], {}, "webmidi");
  check("rule 4: nothing saved: unknown", r.unknown.length === 1 && r.assigned.size === 0);
}
{
  const devices = { d_aaaaaa: dev("Keys", { manufacturer: "Maker A" }) };
  const r = matchPorts([{ id: "k", name: "Keys", manufacturer: "Maker B" }], devices, "webmidi");
  check("a different manufacturer is a different device", !r.assigned.has("k"));
  const r2 = matchPorts([{ id: "k", name: "Keys" }], devices, "winmm");
  check("no manufacturer from the source: the name decides", r2.assigned.get("k") === "d_aaaaaa");
}

// Seen ids.
{
  let m = { name: "x", seenIds: { winmm: ["a", "b"] } };
  m = withSeenId(m, "winmm", "b");
  check("a seen id moves to the front, no repeats", m.seenIds.winmm.join() === "b,a");
  for (let i = 0; i < 20; i += 1) m = withSeenId(m, "winmm", `id${i}`);
  check(`at most ${SEEN_IDS_LIMIT} kept, newest first`, m.seenIds.winmm.length === SEEN_IDS_LIMIT && m.seenIds.winmm[0] === "id19");
  check("other platforms untouched", withSeenId({ seenIds: { coremidi: ["c"] } }, "winmm", "w").seenIds.coremidi[0] === "c");
}
check("ordinals count per name", nextOrdinal({ d_aaaaaa: dev("A"), d_bbbbbb: dev("A", { ordinal: 2 }), d_cccccc: dev("B") }, "a") === 3
  && nextOrdinal({}, "A") === 1);

// Output pairing.
{
  const input = { id: "in", name: "nanoKONTROL2" };
  const outs = [{ id: "o1", name: "nanoKONTROL2" }, { id: "o2", name: "Other" }];
  check("auto: the output with the input's name", pairOutput(input, outs, { mode: "auto" }, "coremidi").portId === "o1");
  check("auto: WinMM's MIDIOUT2 (...) form", pairOutput(input, [{ id: "w", name: "MIDIOUT2 (nanoKONTROL2)" }], { mode: "auto" }, "winmm").portId === "w");
  check("auto: none found is missing", pairOutput(input, [{ id: "o2", name: "Other" }], { mode: "auto" }, "winmm").reason === "missing");
  check("auto: two candidates give no lights", pairOutput(input, [{ id: "a", name: "nanoKONTROL2" }, { id: "b", name: "2- nanoKONTROL2" }], { mode: "auto" }, "winmm").reason === "ambiguous");
  check("none: no lights", pairOutput(input, outs, { mode: "none" }, "winmm").portId === null);
  check("named: by name", pairOutput(input, outs, { mode: "named", name: "Other" }, "winmm").portId === "o2");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
