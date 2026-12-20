// The Extract row's groups and the rules that act on them (static/js/stemRow.js).
//
// The row is grouped: All, Vocals, Strings, Percussion, Keys, Others. What a
// group draws follows the stems the models make: two or more stems (or modes)
// make a list chip, one stem makes a plain chip named after it, none makes
// nothing. The rules are the old row's (a press from the all-selected default
// means "only this"; All is lit only when every stem is), extended to groups.
//
// Run:  node tests/js/stem-row.test.mjs

import {
  NATIVE_STEMS_SAVED, STEM_ROW, VOCAL_MODES, badgeFor, groupState, groupsFor, isAllOn, listHead,
  modeChecked, pressAll, pressGroup, pressMode, pressStem, rowStemIds, stemIdsOf, takesCombined,
  toggleMember,
} from "../../static/js/stemRow.js";
import { TRANSLATIONS } from "../../static/js/i18n.js";

let pass = 0,
  fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`PASS  ${name}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? "  -- " + detail : ""}`);
  }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (set) => [...set].sort();

const CLASSIC = ["vocals", "drums", "bass", "guitar", "piano", "other"];
// What a later phase would list for DeFormer once its own stems are saved.
const NATIVE = [
  "vocals", "drums", "bass", "piano", "guitar_acoustic", "guitar_electric", "wind",
  "pitched_percussion", "keys", "sitar", "sfx", "strings", "rest",
];
const shape = (gs) =>
  gs.map((g) => (g.kind === "single" ? `${g.id}` : `${g.id}[${g.modes ? g.modes.map((m) => m.id) : g.stems}]`));

// ── groupsFor ──

const classic = groupsFor(STEM_ROW, CLASSIC);
check(
  "the classic six: Vocals and Strings are lists, Drums, Piano and Other plain chips",
  eq(shape(classic), ["vocals[all,split]", "strings[bass,guitar]", "drums", "piano", "other"]),
  JSON.stringify(shape(classic)),
);
check("a list chip has kind list, a plain one kind single",
  eq(classic.map((g) => g.kind), ["list", "list", "single", "single", "single"]));
check("a group left with one stem takes that stem's own name and colour",
  classic[2].labelKey === "stem.drums" && classic[2].color === "var(--drums)"
  && classic[3].labelKey === "stem.piano" && classic[4].labelKey === "stem.other");
check("Strings keeps the group's name", classic[1].labelKey === "extract.group.strings");
check("sub-headings go while no heading has two rows (Low end: Bass, Guitars: Guitar)",
  classic[1].members.every((m) => !("section" in m)));
check("the classic members wear the stem variables",
  eq(classic[1].members.map((m) => m.color), ["var(--bass)", "var(--guitar)"]));

check("the flag that shows DeFormer's own stems is on", NATIVE_STEMS_SAVED === true);
const deformerNow = groupsFor(STEM_ROW, [...CLASSIC, ...NATIVE], false);
check(
  "with the flag off (nothing saved), DeFormer's own stems are never offered: the row is the classic one",
  eq(shape(deformerNow), shape(classic)),
  JSON.stringify(shape(deformerNow)),
);
check("the flag is on by default", eq(shape(groupsFor(STEM_ROW, NATIVE)), shape(groupsFor(STEM_ROW, NATIVE, true))));

const deformerLater = groupsFor(STEM_ROW, NATIVE, true);
check(
  "once they are saved, every group shows its list",
  eq(shape(deformerLater), [
    "vocals[all,split]",
    "strings[bass,guitar_acoustic,guitar_electric,strings,sitar]",
    "percussion[drums,pitched_percussion]",
    "keys[piano,keys]",
    "others[wind,sfx,rest]",
  ]),
  JSON.stringify(shape(deformerLater)),
);
check("a heading with two rows keeps every heading (Strings)",
  eq(deformerLater[1].members.map((m) => m.section ?? null),
    ["extract.section.lowEnd", "extract.section.guitars", "extract.section.guitars",
      "extract.section.orchestral", "extract.section.orchestral"]));
check("lists without headings stay without", deformerLater[2].members.every((m) => !("section" in m)));

check("a group with no stem left disappears",
  eq(shape(groupsFor(STEM_ROW, ["vocals", "bass", "guitar", "piano", "other"])),
    ["vocals[all,split]", "strings[bass,guitar]", "piano", "other"]));
check("Strings left with one stem becomes that stem's plain chip",
  eq(shape(groupsFor(STEM_ROW, ["vocals", "drums", "guitar", "piano", "other"])),
    ["vocals[all,split]", "guitar", "drums", "piano", "other"]));
check("modes keep Vocals a list even though it is one stem",
  classic[0].kind === "list" && eq(classic[0].stems, ["vocals"]) && classic[0].modes === VOCAL_MODES);
check("no vocals, no Vocals chip", !shape(groupsFor(STEM_ROW, ["drums", "bass"])).some((s) => s.startsWith("vocals")));
check("the order is the table's, whatever order the stems arrive in",
  eq(shape(groupsFor(STEM_ROW, [...CLASSIC].reverse())), shape(classic)));
check("nothing offered, nothing drawn", groupsFor(STEM_ROW, []).length === 0);

// A table of a test's own: the rule is the function's, not the row's.
const own = [
  { id: "a", labelKey: "g.a", color: "c", members: [{ id: "x", labelKey: "s.x", color: "cx" }, { id: "y", labelKey: "s.y", color: "cy" }] },
  { id: "b", labelKey: "g.b", color: "c", members: [{ id: "z", labelKey: "s.z", color: "cz", deformerOnly: true }] },
  { id: "p", labelKey: "s.p", color: "cp" },
];
check("one member left: a single with the member's id and label",
  eq(groupsFor(own, ["x", "p"]), [{ kind: "single", id: "x", labelKey: "s.x", color: "cx" }, { kind: "single", id: "p", labelKey: "s.p", color: "cp" }]));
check("a plain stem in the table is a single only while it is offered", !groupsFor(own, ["x", "y"]).some((g) => g.id === "p"));
check("a DeFormer-only member waits for the flag", groupsFor(own, ["z"], false).length === 0 && groupsFor(own, ["z"], true).length === 1);

// ── the rules ──

const ids = rowStemIds(classic);
check("the row's stems in row order", eq(ids, ["vocals", "bass", "guitar", "drums", "piano", "other"]));
check("a chip's stems", eq(stemIdsOf(classic[1]), ["bass", "guitar"]) && eq(stemIdsOf(classic[2]), ["drums"]));

const all = new Set(CLASSIC);
check("All is lit with every stem on", isAllOn(all, ids));
check("All is dark with one off", !isAllOn(new Set(["vocals", "drums", "bass", "guitar", "piano"]), ids));
check("All is dark on an empty row", !isAllOn(new Set(), ids) && !isAllOn(new Set(["x"]), []));

const strings = classic[1];
check("group state: all", eq(groupState(strings, all), { state: "all", on: 2, total: 2 }));
check("group state: some", eq(groupState(strings, new Set(["bass"])), { state: "some", on: 1, total: 2 }));
check("group state: none", eq(groupState(strings, new Set(["drums"])), { state: "none", on: 0, total: 2 }));

check("a group press from all selected means only that group",
  eq(sorted(pressGroup(all, strings, ids)), ["bass", "guitar"]));
check("a group all on goes off", eq(sorted(pressGroup(new Set(["bass", "guitar", "drums"]), strings, ids)), ["drums"]));
check("a group part on goes all on", eq(sorted(pressGroup(new Set(["bass", "drums"]), strings, ids)), ["bass", "drums", "guitar"]));
check("a group off goes all on", eq(sorted(pressGroup(new Set(["drums"]), strings, ids)), ["bass", "drums", "guitar"]));

check("a chip press from all selected means only that stem", eq(sorted(pressStem(all, "drums", ids)), ["drums"]));
check("a chip press adds a stem that is off", eq(sorted(pressStem(new Set(["drums"]), "piano", ids)), ["drums", "piano"]));
check("the last stem can be switched off", pressStem(new Set(["vocals"]), "vocals", ids).size === 0);

check("a tick in a list switches that stem alone, even from all selected",
  eq(sorted(toggleMember(all, "bass")), ["drums", "guitar", "other", "piano", "vocals"]));
check("a tick switches it back on", eq(sorted(toggleMember(new Set(["drums"]), "bass")), ["bass", "drums"]));

check("All from all on empties the row", pressAll(all, ids).size === 0);
check("All from some fills it", eq(sorted(pressAll(new Set(["drums"]), ids)), sorted(all)));
check("All from none fills it", eq(sorted(pressAll(new Set(), ids)), sorted(all)));

const before = new Set(["drums"]);
check("nothing is changed in place", (pressStem(before, "vocals", ids), pressGroup(before, strings, ids),
  toggleMember(before, "bass"), pressAll(before, ids), pressMode(before, "split", "all"), eq(sorted(before), ["drums"])));

// ── Vocals ──

let r = pressMode(new Set(["drums"]), "split", "all");
check("a mode from cold switches the vocals on in that mode", r.mode === "split" && r.selected.has("vocals") && r.selected.has("drums"));
r = pressMode(new Set(["vocals", "drums"]), "all", "all");
check("the mode in force switches the vocals off and keeps the mode", r.mode === null && !r.selected.has("vocals"));
r = pressMode(new Set(["vocals"]), "split", "all");
check("the other mode switches mode and keeps them on", r.mode === "split" && r.selected.has("vocals"));

check("the chip turning vocals on takes Combined", takesCombined(new Set(["drums"]), new Set(["drums", "vocals"])));
check("narrowing to vocals keeps the mode", !takesCombined(all, new Set(["vocals"])));
check("a mode is ticked only while the vocals are on",
  modeChecked(new Set(["vocals"]), "split", "split") && !modeChecked(new Set(["drums"]), "split", "split")
  && !modeChecked(new Set(["vocals"]), "all", "split"));

// ── badges and the list's header ──

const vocals = classic[0];
check("a part-lit group shows its count", eq(badgeFor(strings, new Set(["bass"]), "all"), { text: "1/2" }));
check("a group all on or off shows no count", badgeFor(strings, all, "all") === null && badgeFor(strings, new Set(), "all") === null);
check("a plain chip has no badge", badgeFor(classic[2], new Set(["drums"]), "all") === null);
check("Vocals in Lead + Backing shows L+B", eq(badgeFor(vocals, new Set(["vocals"]), "split"), { key: "vocalMode.splitBadge" }));
check("Vocals combined shows nothing", badgeFor(vocals, new Set(["vocals"]), "all") === null);
check("Vocals off shows nothing, whatever the mode", badgeFor(vocals, new Set(), "split") === null);
check("a five-stem group counts five", eq(badgeFor(deformerLater[1], new Set(["bass", "sitar", "strings"]), "all"), { text: "3/5" }));

check("the header counts the group", eq(listHead(strings, new Set(["bass"]), "all"), { key: "extract.list.count", vars: { on: 1, total: 2 } }));
check("the Vocals header names the mode", eq(listHead(vocals, new Set(["vocals"]), "split"),
  { key: "extract.list.mode", vars: {}, modeKey: "vocalMode.split" }));
check("the Vocals header says off", listHead(vocals, new Set(), "split").key === "extract.list.off");

// ── every label is a key of the tables ──

const keys = new Set();
for (const entry of STEM_ROW) {
  keys.add(entry.labelKey);
  for (const m of entry.modes ?? []) for (const k of [m.labelKey, m.hintKey, m.badgeKey]) if (k) keys.add(k);
  for (const m of entry.members ?? []) {
    keys.add(m.labelKey);
    if (m.section) keys.add(m.section);
  }
}
for (const k of ["extract.list.count", "extract.list.mode", "extract.list.off", "extract.list.aria"]) keys.add(k);
const missing = [...keys].filter((k) => !(k in TRANSLATIONS.en));
check("every label in the row is in the English table", missing.length === 0, missing.join(", "));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
