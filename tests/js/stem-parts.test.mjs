// The parts a stem can be heard as, through the page (static/js/stemParts.js
// and the modules that use it): the Extract row with the parts saved, the
// import request, the lanes of a DeFormer song, playback without counting a
// family twice, the lane order, the stems zip and the EQ panel of a part.
//
// One rule everywhere: a family plays as its parent OR as all of its parts,
// never both, and a parent counts as laned when ANY of its parts is.
//
// Run:  node tests/js/stem-parts.test.mjs

import {
  NATIVE_PART_NAMES, PARTS, PART_NAMES, fitSelection, nativeFamiliesDone, offeredStems, parentOf,
  parentsOf, requestStems, stemFields,
} from "../../static/js/stemParts.js";
import { STEM_ROW, groupsFor, rowStemIds } from "../../static/js/stemRow.js";
import {
  BASE_STEMS, LANE_NAMES, baseLanes, excludedNames, extractedNames, jobOriginalSet, laneNames,
  layoutLanes, layoutSignature, modeLayout, parseChoice, songDefaultLanes, tickedLanes,
} from "../../static/js/partChoice.js";
import { buildPlaybackStems } from "../../static/js/playbackStems.js";
import { STEM_COLORS, STEM_DISPLAY, effectiveStemOrder } from "../../static/js/constants.js";
import { panelKindFor } from "../../static/js/eq/eqPanelKinds.js";
import { TRANSLATIONS } from "../../static/js/i18n.js";

let pass = 0;
let fail = 0;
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
const sorted = (xs) => [...xs].sort();

// GET /api/config "active_stems" when one DeFormer runs all five stems
// (app/api/config.py PART_STEMS), in the Extract row's order.
const LEAVES = [
  "vocals", "bass", "guitar_acoustic", "guitar_electric", "strings", "sitar", "drums",
  "pitched_percussion", "piano", "keys", "wind", "sfx", "rest",
];
const CLASSIC = [...BASE_STEMS];
const GUITARS = ["guitar_acoustic", "guitar_electric"];
const OTHERS = ["strings", "sitar", "pitched_percussion", "keys", "wind", "sfx", "rest"];
// A DeFormer song's files: the classic six beside its nine parts.
const DEFORMER_SONG = [...CLASSIC, ...NATIVE_PART_NAMES];

// ── The names, as app/core/stem_parts.py has them ──

check("the families and their parts match the server's",
  eq(PARTS, {
    vocals: ["lead_vocals", "backing_vocals"],
    guitar: GUITARS,
    other: OTHERS,
  }));
check("the native parts are the nine of guitar and other", eq(NATIVE_PART_NAMES, [...GUITARS, ...OTHERS]));
check("every part has its parent", PART_NAMES.every((p) => PARTS[parentOf(p)].includes(p)) && parentOf("drums") === null);
check("a parent is laned when ANY part is", eq(sorted(parentsOf(["guitar_electric", "wind", "drums"])), ["guitar", "other"]));
check("a family is done only with every part", eq(nativeFamiliesDone([...GUITARS, "strings"]), ["guitar"]));
check("the thirteen leaves are the six with guitar and other as their parts",
  eq(sorted(LEAVES), sorted([...CLASSIC.filter((n) => n !== "guitar" && n !== "other"), ...NATIVE_PART_NAMES])));

// ── The Extract row with the parts saved (nativeSaved = true) ──

const shape = (gs) => gs.map((g) => (g.kind === "single" ? g.id : `${g.id}[${g.modes ? g.modes.map((m) => m.id) : g.stems}]`));
const saved = groupsFor(STEM_ROW, LEAVES, true);
check("with the parts saved, every group lists its parts and no parent",
  eq(shape(saved), [
    "vocals[all,split]",
    "strings[bass,guitar_acoustic,guitar_electric,strings,sitar]",
    "percussion[drums,pitched_percussion]",
    "keys[piano,keys]",
    "others[wind,sfx,rest]",
  ]), JSON.stringify(shape(saved)));
check("the row offers the thirteen leaves, never guitar or other",
  eq(sorted(rowStemIds(saved)), sorted(LEAVES)) && !rowStemIds(saved).includes("guitar") && !rowStemIds(saved).includes("other"));
check("every part chip wears a colour", saved.flatMap((g) => g.members).every((m) => typeof m.color === "string" && m.color));
check("with the classic six the saved flag changes nothing",
  eq(shape(groupsFor(STEM_ROW, CLASSIC, true)), shape(groupsFor(STEM_ROW, CLASSIC, false))));
check("with the flag off, the leaves fold back to their parents: the classic row",
  eq(shape(groupsFor(STEM_ROW, LEAVES, false)), shape(groupsFor(STEM_ROW, CLASSIC, false))),
  JSON.stringify(shape(groupsFor(STEM_ROW, LEAVES, false))));
check("offeredStems folds parts only while unsaved",
  eq(offeredStems(["guitar_acoustic", "guitar_electric", "wind"], false), ["guitar", "other"])
  && eq(offeredStems(["guitar_acoustic", "wind"], true), ["guitar_acoustic", "wind"]));

// ── A DeFormer chosen that cannot run here: its parts shown greyed ──

const LOCKED = LEAVES.filter((n) => !CLASSIC.includes(n));
const locked = groupsFor(STEM_ROW, CLASSIC, true, LOCKED);
check("locked parts sit in their groups beside the classic stems",
  eq(shape(locked), [
    "vocals[all,split]",
    "strings[bass,guitar]",
    "percussion[drums]",
    "keys[piano]",
    "others[other]",
  ]), JSON.stringify(shape(locked)));
const lockedIds = (g) => (g.members || []).filter((m) => m.locked).map((m) => m.id);
check("the Strings list names every string part DeFormer makes, as locked",
  eq(lockedIds(locked.find((g) => g.id === "strings")), ["guitar_acoustic", "guitar_electric", "strings", "sitar"]));
check("Percussion, Keys and Others list theirs",
  eq(lockedIds(locked.find((g) => g.id === "percussion")), ["pitched_percussion"])
  && eq(lockedIds(locked.find((g) => g.id === "keys")), ["keys"])
  && eq(lockedIds(locked.find((g) => g.id === "others")), ["wind", "sfx", "rest"]));
check("a locked part is never one a press can select",
  eq(sorted(rowStemIds(locked)), sorted(CLASSIC)) && LOCKED.every((n) => !rowStemIds(locked).includes(n)));
check("a group with only locked parts beside one stem is a list, not a plain chip",
  locked.filter((g) => g.kind === "list").length === 5);
check("no locked parts, no extra instrument shown at all",
  eq(shape(groupsFor(STEM_ROW, CLASSIC, true, [])), shape(groupsFor(STEM_ROW, CLASSIC, true)))
  && groupsFor(STEM_ROW, CLASSIC, true, []).every((g) => g.kind === "single" || g.id === "vocals" || !lockedIds(g).length));
check("a part the row offers is never also locked", eq(shape(groupsFor(STEM_ROW, LEAVES, true, LOCKED)), shape(saved)));
check("locked parts are not shown while the parts are not saved",
  eq(shape(groupsFor(STEM_ROW, CLASSIC, false, LOCKED)), shape(groupsFor(STEM_ROW, CLASSIC, false))));
check("a name that is no part of any group is ignored", eq(shape(groupsFor(STEM_ROW, CLASSIC, true, ["nope"])), shape(groupsFor(STEM_ROW, CLASSIC, true))));

const NEW_KEYS = ["extract.locked.noFit", "help.stemLocked"];
for (const lang of ["en", "pl", "ja", "zh-Hans", "de", "fr", "es", "pt", "id", "ko"]) {
  const table = TRANSLATIONS[lang];
  check(`${lang} words the locked parts`, NEW_KEYS.every((k) => typeof table[k] === "string" && table[k].length > 0));
  check(`${lang} locked help names the part`, table["help.stemLocked"].includes("{name}"));
  check(`${lang} has no em dash in them`, NEW_KEYS.every((k) => !table[k].includes(String.fromCodePoint(0x2014))));
}

// ── The import request (app/core/stem_parts.py import_choice) ──

check("a picked part is named as itself", eq(requestStems(["vocals", "guitar_acoustic", "keys"]), ["vocals", "guitar_acoustic", "keys"]));
check("a parent named with one of its parts is left out (the server refuses both)",
  eq(requestStems(["guitar", "guitar_acoustic", "other", "drums"]), ["guitar_acoustic", "other", "drums"]));
check("the classic request is exactly what it was", eq(stemFields(["vocals", "drums"]), { stems: ["vocals", "drums"] }));
check("each name once", eq(requestStems(["sfx", "sfx", "bass"]), ["sfx", "bass"]));

// ── The selection when the row changes ──

check("a picked parent becomes all of its parts the row offers",
  eq(sorted(fitSelection(new Set(["vocals", "guitar"]), LEAVES)), sorted(["vocals", ...GUITARS])));
check("a picked part becomes its parent when the row is classic",
  eq(sorted(fitSelection(new Set(["drums", "guitar_electric", "wind"]), CLASSIC)), ["drums", "guitar", "other"]));
check("a selection the row already offers is kept as it is",
  eq(sorted(fitSelection(new Set(["vocals", "sitar"]), LEAVES)), ["sitar", "vocals"]));

// ── The lanes of a DeFormer song ──

check("the lane names put each part after its parent",
  eq(LANE_NAMES, ["vocals", "drums", "bass", "guitar", ...GUITARS, "piano", "other", ...OTHERS]));
check("a parent named with its parts is left out: the parts say which are picked",
  eq(laneNames(["guitar", "guitar_acoustic", "drums"]), ["drums", "guitar_acoustic"]));
check("a stored choice keeps its parts", eq(parseChoice({ v: 2, lanes: ["keys", "vocals", "kazoo"] }).lanes, ["vocals", "keys"]));
check("the song's own lanes: its stems and its picked parts",
  eq(songDefaultLanes(["vocals", "guitar", "guitar_acoustic"]), ["vocals", "guitar_acoustic"]));

const onePart = layoutLanes({ lanes: ["vocals", "guitar_acoustic"] }, DEFORMER_SONG);
check("one guitar picked: both guitar lanes, the other one muted",
  eq(onePart.lanes, ["vocals", ...GUITARS]) && eq(onePart.muted, ["guitar_electric"]), JSON.stringify(onePart));
check("the guitar family is not in Original, and guitar is never a lane",
  !onePart.original.includes("guitar") && !onePart.lanes.includes("guitar")
  && eq(onePart.original, ["drums", "bass", "piano", "other"]));
const parent = layoutLanes({ lanes: ["guitar"] }, DEFORMER_SONG);
check("the parent named alone: the whole family as parts, none muted",
  eq(parent.lanes, GUITARS) && eq(parent.muted, []));
const instruments = layoutLanes({ lanes: ["drums", "wind"] }, DEFORMER_SONG);
check("one instrument of other picked: the seven lanes, six muted, other out of Original",
  eq(instruments.lanes, ["drums", ...OTHERS]) && eq(instruments.muted, OTHERS.filter((n) => n !== "wind"))
  && !instruments.original.includes("other"));
const classicSong = layoutLanes({ lanes: ["guitar_acoustic"] }, CLASSIC);
check("a song without the parts lanes a picked part as its parent",
  eq(classicSong.lanes, ["guitar"]) && eq(classicSong.muted, []) && !classicSong.original.includes("guitar"));
const half = layoutLanes({ lanes: ["guitar"] }, [...CLASSIC, "guitar_acoustic"]);
check("a family with a part missing stays its parent", eq(half.lanes, ["guitar"]));
check("a mode with no choice shows the song's picked parts",
  eq(layoutLanes(modeLayout("practice", null, ["vocals", "guitar", "guitar_electric"]), DEFORMER_SONG).muted, ["guitar_acoustic"]));
check("picking the other part changes the signature (the muted lane differs)",
  layoutSignature(onePart) !== layoutSignature(layoutLanes({ lanes: ["vocals", "guitar_electric"] }, DEFORMER_SONG)));
check("export lanes=: a part lanes its parent, base stems only",
  eq(baseLanes(["guitar_acoustic", "guitar_electric", "keys", "drums", "original"]), ["drums", "guitar", "other"]));
check("the job's original.wav holds what the song did not pick, parents of parts included",
  eq(jobOriginalSet(["vocals", "guitar_acoustic"], true), ["drums", "bass", "piano", "other"]));
check("Streamer's \"I play\" Guitar takes its parts out too",
  eq(sorted(excludedNames("guitar")), sorted(["guitar", ...GUITARS])));

// ── The Stems control's ticks ──

check("the parent of a family shown as parts ticks every part",
  eq(sorted(tickedLanes(["vocals", "guitar"], new Set(DEFORMER_SONG))), sorted(["vocals", ...GUITARS])));
check("a part on a song without parts ticks its parent",
  eq(sorted(tickedLanes(["keys"], new Set(CLASSIC))), ["other"]));
check("picked parts stay as they are", eq(sorted(tickedLanes(["sitar"], new Set(DEFORMER_SONG))), ["sitar"]));

// ── The stems zip: never a parent with its parts ──

const zip = extractedNames(["vocals", "guitar", "guitar_acoustic", "other"], DEFORMER_SONG);
check("the zip holds the picked parts, and a parent alone as all of its parts",
  eq(zip, ["vocals", "guitar_acoustic", ...OTHERS]), JSON.stringify(zip));
check("the zip never names a parent with one of its parts",
  !(zip.includes("guitar") && zip.some((n) => parentOf(n) === "guitar"))
  && !(zip.includes("other") && zip.some((n) => parentOf(n) === "other")));
check("a classic song's zip is its stems, the split as its pair",
  eq(extractedNames(["vocals", "drums"], [...CLASSIC, "lead_vocals", "backing_vocals"]), ["lead_vocals", "backing_vocals", "drums"]));

// ── Playback: a family is never counted twice ──

const url = (name) => ({ name, url: `/s/${name}.wav` });
const raw = [...DEFORMER_SONG, "original"].map(url);
const visible = ["original", "vocals", ...GUITARS].map(url);
const playback = buildPlaybackStems(raw, visible, CLASSIC);
const fromOriginal = playback.filter((s) => s.controlName === "original").map((s) => s.name);
check("guitar laned as parts: guitar is not rebuilt inside Original",
  !fromOriginal.includes("guitar") && eq(fromOriginal, ["drums", "bass", "piano", "other"]), JSON.stringify(fromOriginal));
check("each source plays once", playback.length === new Set(playback.map((s) => s.name)).size);
const oneOther = buildPlaybackStems(raw, ["original", "wind"].map(url), CLASSIC);
check("ANY part lanes its parent: one instrument of other keeps other out of Original",
  !oneOther.some((s) => s.name === "other"));
check("no parent and one of its parts both play",
  !playback.some((s) => s.name === "guitar") && playback.some((s) => s.name === "guitar_acoustic"));

// ── The lane order, its colours and labels ──

check("a song with every part: guitar and other as their parts, in place",
  eq(effectiveStemOrder(new Set(DEFORMER_SONG)), ["vocals", "drums", "bass", ...GUITARS, "piano", ...OTHERS]));
check("a classic song keeps the classic order", eq(effectiveStemOrder(new Set(CLASSIC)), CLASSIC));
check("the split and the parts together",
  eq(effectiveStemOrder(new Set([...DEFORMER_SONG, "lead_vocals", "backing_vocals"])).slice(0, 2), ["lead_vocals", "backing_vocals"]));
check("a family with a part missing stays its parent",
  eq(effectiveStemOrder(new Set([...CLASSIC, "guitar_acoustic"])), CLASSIC));
const HEX = {
  guitar_acoustic: "#86efac", guitar_electric: "#22c55e", strings: "#2dd4bf", sitar: "#67e8f9",
  pitched_percussion: "#fdba74", keys: "#d8b4fe", wind: "#38bdf8", sfx: "#f472b6", rest: "#9ca3af",
};
check("every part lane has the colour of its variables.css token",
  NATIVE_PART_NAMES.every((n) => STEM_COLORS[n] === HEX[n]));
check("every part has a translated name", NATIVE_PART_NAMES.every((n) => STEM_DISPLAY[n] === TRANSLATIONS.en[`stem.${n}`]));

// ── The EQ panel of a part ──

check("the guitars use the Guitar EQ", GUITARS.every((n) => panelKindFor(n) === "guitar"));
check("Keyboard uses the Keys EQ", panelKindFor("keys") === "keys");
check("the rest of other's parts use the graphical EQ",
  ["strings", "sitar", "pitched_percussion", "wind", "sfx", "rest"].every((n) => panelKindFor(n) === "graph"));

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
