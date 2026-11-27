// The controller mapping document (static/js/controller/mappingSchema.js, #1149, #1150).
import { compareKey } from "../../static/js/controller/deviceIdentity.js";
import {
  KNOWN_VERSION, LIMITS, applyImport, applyOperation, documentBytes, emptyDocument, exportDocument,
  isReadOnly, migrate, newId, parseImport, planImport, validateDocument,
} from "../../static/js/controller/mappingSchema.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}

let seed = 1;
const rand = () => {
  seed = (seed * 16807) % 2147483647;
  return (seed - 1) / 2147483646;
};

function bind(extra = {}) {
  return {
    id: newId("b", rand), scope: "studio", layer: "base", target: "studio.lane.vocals.volume",
    source: { type: "cc", channel: 0, number: 0, bits: 7, encoding: "absolute" },
    button: null, takeover: "pickup", invert: false, range: [0, 1], step: null, feedback: null, ...extra,
  };
}
function doc(bindings = [bind()]) {
  return {
    ...emptyDocument(),
    revision: 17,
    devices: {
      d_7f3a9c: {
        name: "nanoKONTROL2",
        match: { name: "nanoKONTROL2", manufacturer: "KORG INC.", ordinal: 1, seenIds: { winmm: ["\\\\?\\usb#vid_0944"], coremidi: [], alsa: [], webmidi: [] } },
        enabled: true,
        output: { mode: "auto", name: null },
        bindings,
      },
    },
  };
}
const errorsOf = (d) => validateDocument(d).errors.join("; ");

check("ids are a prefix and base-36", /^d_[a-z0-9]{8}$/.test(newId("d", rand)) && /^b_[a-z0-9]{8}$/.test(newId("b", rand)));
check("an empty document is valid", validateDocument(emptyDocument()).ok);
check("the plan's example document is valid", validateDocument(doc()).ok, errorsOf(doc()));
check("a button binding with feedback is valid", validateDocument(doc([bind({
  target: "studio.lane.vocals.mute", source: { type: "cc", channel: 0, number: 48, bits: 7, encoding: "button" },
  button: { mode: "toggle-on-press" }, takeover: null, range: null,
  feedback: { type: "cc", channel: 0, number: 48, on: 127, off: 0 },
})])).ok);

// Invalid.
const bad = (name, mutate) => {
  const d = doc();
  mutate(d, d.devices.d_7f3a9c.bindings[0]);
  check(name, !validateDocument(d).ok);
};
bad("channel 16 is refused", (_, b) => { b.source.channel = 16; });
bad("a negative channel is refused", (_, b) => { b.source.channel = -1; });
bad("a CC number above 127 is refused", (_, b) => { b.source.number = 128; });
bad("a non-finite step is refused", (_, b) => { b.step = Number.POSITIVE_INFINITY; });
bad("a step beyond 3600 is refused", (_, b) => { b.step = 3601; });
bad("a range outside 0..1 is refused", (_, b) => { b.range = [0, 2]; });
bad("a too-long device name is refused", (d) => { d.devices.d_7f3a9c.name = "x".repeat(201); });
bad("a malformed target is refused", (_, b) => { b.target = "../../etc"; });
bad("a too-long target is refused", (_, b) => { b.target = `studio.${"a".repeat(130)}`; });
bad("a malformed binding id is refused", (_, b) => { b.id = "bad"; });
bad("a duplicate binding id is refused", (d, b) => { d.devices.d_7f3a9c.bindings.push({ ...b }); });
bad("a malformed device id is refused", (d) => { d.devices.D_BAD = d.devices.d_7f3a9c; });
bad("enabled must be a boolean", (d) => { d.devices.d_7f3a9c.enabled = "yes"; });
bad("more than 8 seen ids per platform is refused", (d) => { d.devices.d_7f3a9c.match.seenIds.winmm = new Array(9).fill("x"); });
bad("feedback values above 127 are refused", (_, b) => { b.feedback = { type: "cc", channel: 0, number: 1, on: 128, off: 0 }; });
check("the wrong schema name is refused", !validateDocument({ ...doc(), schema: "other" }).ok);
check("a negative revision is refused", !validateDocument({ ...doc(), revision: -1 }).ok);
{
  const d = emptyDocument();
  for (let i = 0; i <= LIMITS.devices; i += 1) {
    d.devices[`d_${String(i).padStart(6, "0")}`] = doc().devices.d_7f3a9c;
  }
  check("more than 64 devices is refused", !validateDocument(d).ok);
}
{
  const many = [];
  for (let i = 0; i <= LIMITS.bindingsPerDevice; i += 1) many.push(bind());
  check("more than 1024 bindings on one device is refused", !validateDocument(doc(many)).ok);
}
{
  const d = doc();
  d.prefs = { blob: "x".repeat(LIMITS.documentBytes) };
  check("a document above 512 KiB is refused", !validateDocument(d).ok && documentBytes(d) > LIMITS.documentBytes);
}

// Kept for a newer build.
{
  const d = doc([bind({ button: { mode: "layer" }, source: { type: "note", channel: 0, number: 1, bits: 7, encoding: "button" }, futureField: { x: 1 } })]);
  d.devices.d_7f3a9c.futureDeviceField = [1, 2];
  d.futureTop = "kept";
  check("unknown values and fields are valid at the same version", validateDocument(d).ok, errorsOf(d));
  const after = applyOperation(d, { op: "setDeviceEnabled", device: "d_7f3a9c", enabled: false });
  check("and an edit keeps them", after.futureTop === "kept" && after.devices.d_7f3a9c.futureDeviceField[1] === 2
    && after.devices.d_7f3a9c.bindings[0].futureField.x === 1 && after.devices.d_7f3a9c.enabled === false);
  check("the edit leaves the input alone", d.devices.d_7f3a9c.enabled === true);
}
{
  const newer = { ...doc(), version: KNOWN_VERSION + 1, devices: { anything: { newShape: true } } };
  const r = validateDocument(newer);
  check("a newer version is read-only, its inner shape not judged", r.ok && r.readOnly && isReadOnly(newer));
  check("migrate leaves a newer document as it is", migrate(newer).devices.anything.newShape === true);
}
{
  const old = { ...emptyDocument(), version: 0 };
  const migrated = migrate(old, { 0: (d) => ({ ...d, version: 1, upgraded: true }) });
  check("the migration hook steps a version forward", migrated.version === 1 && migrated.upgraded === true);
  let threw = false;
  try { migrate(old); } catch { threw = true; }
  check("a version with no migration step is an error, not a guess", threw);
}

// Operations.
{
  const d = doc();
  const id = d.devices.d_7f3a9c.bindings[0].id;
  const b2 = bind({ target: "studio.lane.drums.volume" });
  let x = applyOperation(d, { op: "addBinding", device: "d_7f3a9c", binding: b2 });
  check("addBinding", x.devices.d_7f3a9c.bindings.length === 2);
  check("addBinding twice is one binding", applyOperation(x, { op: "addBinding", device: "d_7f3a9c", binding: b2 }).devices.d_7f3a9c.bindings.length === 2);
  x = applyOperation(x, { op: "updateBinding", device: "d_7f3a9c", binding: b2.id, changes: { takeover: "jump" } });
  check("updateBinding", x.devices.d_7f3a9c.bindings[1].takeover === "jump");
  const b3 = bind({ target: "studio.lane.bass.volume" });
  x = applyOperation(x, { op: "moveBinding", device: "d_7f3a9c", binding: b3, remove: [id] });
  check("moveBinding removes the old and adds the new", x.devices.d_7f3a9c.bindings.map((b) => b.target).join() === "studio.lane.drums.volume,studio.lane.bass.volume");
  x = applyOperation(x, { op: "removeBinding", device: "d_7f3a9c", binding: b2.id });
  check("removeBinding", x.devices.d_7f3a9c.bindings.length === 1);
  check("an operation on a removed device changes nothing", JSON.stringify(applyOperation(x, { op: "addBinding", device: "d_gone00", binding: b2 })) === JSON.stringify(x));
  const snapshot = structuredClone(x.devices.d_7f3a9c.bindings);
  const changed = applyOperation(x, { op: "addBinding", device: "d_7f3a9c", binding: bind({ target: "studio.lane.other.mute" }) });
  check("setBindings puts a device's bindings back exactly (Undo)",
    JSON.stringify(applyOperation(changed, { op: "setBindings", device: "d_7f3a9c", bindings: snapshot }).devices.d_7f3a9c.bindings) === JSON.stringify(snapshot));
  x = applyOperation(x, { op: "removeAllBindings" });
  check("removeAllBindings", x.devices.d_7f3a9c.bindings.length === 0);
  let threw = false;
  try { applyOperation(x, { op: "nope" }); } catch { threw = true; }
  check("an unknown operation is an error", threw);
}

// Export and import.
{
  const d = doc();
  const out = exportDocument(d, "all", "StemDeck 0.22.0");
  const text = JSON.stringify(out);
  check("export has no device ids, seen ids, ordinal or revision",
    !text.includes("d_7f3a9c") && !text.includes("seenIds") && !text.includes("ordinal") && !text.includes("revision") && !text.includes("enabled"));
  check("export has no binding ids", out.devices[0].bindings.every((b) => !("id" in b)));
  check("export keeps the name, manufacturer, output and bindings", out.devices[0].match.manufacturer === "KORG INC."
    && out.devices[0].output.mode === "auto" && out.devices[0].bindings.length === 1 && out.exportedBy === "StemDeck 0.22.0");
  check("export of one device", exportDocument(d, "d_7f3a9c").devices.length === 1 && exportDocument(d, "d_nothere").devices.length === 0);

  const parsed = parseImport(text, rand);
  check("an export reads back", parsed.ok, JSON.stringify(parsed));
  check("imported bindings get fresh ids", parsed.file.devices[0].bindings.every((b) => /^b_/.test(b.id)));
  check("an imported device starts off", parsed.file.devices[0].enabled === false);
  check("not JSON", parseImport("{", rand).error === "notJson");
  check("not a mapping", parseImport(JSON.stringify({ schema: "x" }), rand).error === "notMapping");
  check("a newer export is refused", parseImport(JSON.stringify({ ...out, version: 2 }), rand).error === "newer");
  const broken = structuredClone(out);
  broken.devices[0].bindings[0].source.channel = 99;
  check("an invalid binding in an import is refused", parseImport(JSON.stringify(broken), rand).error === "invalid");

  const plan = planImport(d, parsed.file, compareKey);
  check("an import of a device that has a profile asks", plan[0].existing.join() === "d_7f3a9c");

  const replaced = applyImport(d, parsed.file, ["replace"], ["d_7f3a9c"], compareKey, rand);
  check("Replace keeps one device with the imported bindings", Object.keys(replaced.devices).length === 1
    && replaced.devices.d_7f3a9c.bindings[0].id === parsed.file.devices[0].bindings[0].id);
  check("Replace keeps the device's seen ids", replaced.devices.d_7f3a9c.match.seenIds.winmm.length === 1);

  const extra = structuredClone(parsed.file);
  extra.devices[0].bindings.push({ ...extra.devices[0].bindings[0], id: newId("b", rand), target: "studio.lane.drums.volume", source: { type: "cc", channel: 0, number: 1, bits: 7, encoding: "absolute" } });
  const added = applyImport(d, extra, ["add"], ["d_7f3a9c"], compareKey, rand);
  check("Add to it merges and lists the conflict", added.devices.d_7f3a9c.bindings.length === 2 && added.conflicts.length === 1
    && added.conflicts[0].binding.source.number === 0);

  const both = applyImport(d, parsed.file, ["keep-both"], [null], compareKey, rand);
  const ids = Object.keys(both.devices);
  const fresh = both.devices[ids.find((i) => i !== "d_7f3a9c")];
  check("Keep both adds a second device, off, numbered #2", ids.length === 2 && fresh.enabled === false && fresh.match.ordinal === 2);
  check("the merged document is valid", validateDocument({ ...d, devices: both.devices }).ok);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
