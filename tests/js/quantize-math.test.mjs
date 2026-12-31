// Quantize to grid's page rules (static/js/quantizeMath.js, #1423): which
// sentence a refusal gets, what the plan lines say, when the button shows and
// which library rows nest under a song.
//
// Run:  node tests/js/quantize-math.test.mjs

import {
  REFUSAL_CODES, canQuantize, copiesOf, copyTempo, durationText, formatSize, isNestedCopy,
  percent, planLines, refusalCode, refusalKey, refusalVars, tailNote,
} from "../../static/js/quantizeMath.js";
import { readFileSync } from "node:fs";

let passed = 0;
let failed = 0;
function check(name, condition, detail = "") {
  if (condition) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ""}`); }
}

// ── refusal codes ──
{
  const expected = ["no_grid", "bad_grid", "too_few_beats", "irregular", "bad_tempo", "bad_duration",
    "ratio", "is_copy", "no_stems", "not_done", "trashed", "busy", "render_busy", "quantize_busy", "disk"];
  check("every refusal code the server uses has a sentence", expected.every((c) => REFUSAL_CODES.includes(c)));
  check("a code maps to its own key", refusalKey("ratio") === "quantize.refuse.ratio");
  check("an unknown code gets the general sentence, never server text", refusalKey("surprise") === "quantize.refuse.other");
  check("no code at all gets the general sentence", refusalKey(null) === "quantize.refuse.other");

  const route = { detail: { code: "ratio", message: "At 98 BPM, bar 103...", details: {} } };
  check("the plan route puts the code in detail.code", refusalCode(422, route) === "ratio");
  check("the busy answer puts the code at the top", refusalCode(409, { detail: "x", code: "quantize_busy" }) === "quantize_busy");
  check("a full disk is 507 whatever the body", refusalCode(507, null) === "disk");
  check("a request-shape error has no code", refusalCode(422, { detail: [{ msg: "bad" }] }) === null);
  check("a code outside the list is not trusted", refusalCode(422, { detail: { code: "<b>x</b>" } }) === null);
  check("a missing body has no code", refusalCode(500, undefined) === null);
}

// ── what a refusal's sentence needs ──
{
  const body = {
    detail: {
      code: "ratio",
      details: { min_ratio: 0.9, max_ratio: 1.1, regions: [{ bar: 103, first_beat: 413 }, { bar: 110 }] },
    },
  };
  const v = refusalVars(body, 97.9776);
  check("ratio names the first bad bar", v.bar === 103);
  check("ratio counts the other places", v.more === 1);
  check("the tempo is shown to two places at most", v.bpm === "97.98");
  const few = refusalVars({ detail: { code: "too_few_beats", details: { beats: 5, needed: 8 } } }, null);
  check("too few beats says how many and how many are needed", few.beats === 5 && few.needed === 8);
  check("no tempo means none is filled in", !("bpm" in few));
  check("no body does not throw", refusalVars(null, null).more === 0);
}

// ── plan lines ──
{
  const plan = {
    min_ratio: 0.9604, max_ratio: 1.0482, max_residual_ms: 1.484, max_move_ms: 297.6,
    seconds_estimate: 81.5, disk_ok: true, bytes_needed: 400 * 1024 * 1024, bytes_free: 50 * 1024 ** 3,
    lossy: true, stem_format: "mp3",
  };
  const lines = planLines(plan);
  const by = Object.fromEntries(lines.map((l) => [l.id, l]));
  check("the stretch range is shown as percent of the original speed", by.stretch.vars.min === "96.0%" && by.stretch.vars.max === "104.8%");
  check("the residual is shown to two places", by.residual.vars.ms === "1.48");
  check("the largest move is whole milliseconds", by.move.vars.ms === 298);
  check("the time rounds up, never down", by.time.key === "quantize.time.minSec" && by.time.vars.m === 1 && by.time.vars.s === 22);
  check("the disk line says need and free", by.disk.key === "quantize.disk" && by.disk.vars.need === "400 MB" && by.disk.vars.free === "50.0 GB");
  check("a lossy song says it is encoded again", by.lossy.vars.format === "MP3");
  const short = planLines({ ...plan, disk_ok: false, lossy: false });
  check("a full disk changes the disk sentence", short.find((l) => l.id === "disk").key === "quantize.diskShort");
  check("a lossless song has no encoding note", !short.some((l) => l.id === "lossy"));
  check("under a minute says seconds only", durationText(12.2).key === "quantize.time.sec" && durationText(12.2).vars.s === 13);
  check("a tiny estimate is at least one second", durationText(0).vars.s === 1);
  check("percent of an unknown ratio is empty", percent(NaN) === "");
  check("a size under a megabyte is one megabyte", formatSize(10) === "1 MB");
  check("an unknown size is empty", formatSize(-1) === "");
}

// ── the ignored tail ──
{
  const plan = { tail_ignored: { from_beat: 413, from_seconds: 252.347, beats: 5, bar: 104 } };
  const note = tailNote(plan);
  check("the tail note says how many beats were left alone", note.count === 5 && note.vars.count === 5);
  check("the tail note says where it starts", note.vars.seconds === 252);
  check("no tail, no note", tailNote({ tail_ignored: null }) === null);
  check("an empty tail, no note", tailNote({ tail_ignored: { beats: 0 } }) === null);
  check("no plan, no note", tailNote(undefined) === null);
}

// ── the button ──
{
  check("a song with a grid gets the button", canQuantize({ hasGrid: true, derivedFrom: null }) === true);
  check("a song with no grid does not", canQuantize({ hasGrid: false, derivedFrom: null }) === false);
  check("a copy does not", canQuantize({ hasGrid: true, derivedFrom: { job_id: "abcdefabcdef" } }) === false);
  check("nothing known does not", canQuantize() === false);
  check("the copy's tempo is shown to two places", copyTempo({ tempo_bpm: 100.57324 }) === "100.57");
  check("a copy with no tempo shows none", copyTempo(null) === "");
}

// ── nesting in the library ──
{
  const tracks = {
    a: { id: "a" },
    c1: { id: "c1", derivedFrom: { job_id: "a", made_at: 20 } },
    c2: { id: "c2", derivedFrom: { job_id: "a", made_at: 10 } },
    orphan: { id: "orphan", derivedFrom: { job_id: "gone", made_at: 5 } },
    b: { id: "b" },
  };
  check("copies of a song come oldest first", copiesOf("a", tracks).map((c) => c.id).join() === "c2,c1");
  check("a song with no copy has none", copiesOf("b", tracks).length === 0);
  check("a copy of a song in the library nests", isNestedCopy(tracks.c1, tracks) === true);
  check("a song that is not a copy does not nest", isNestedCopy(tracks.a, tracks) === false);
  check("a copy whose original is gone stands on its own", isNestedCopy(tracks.orphan, tracks) === false);
  check("a copy whose original is in the Trash stands on its own", isNestedCopy(tracks.c1, tracks, new Set(["a"])) === false);
  check("a copy in the Trash is not nested", isNestedCopy(tracks.c1, tracks, new Set(["c1"])) === false);
}

// ── every sentence exists in every language ──
{
  const src = readFileSync(new URL("../../static/js/i18n.js", import.meta.url), "utf8");
  const langs = ["en", "pl", "ja", "zhHans", "de", "pt", "id", "fr", "es", "ko"];
  const need = [
    ...REFUSAL_CODES.map((c) => `quantize.refuse.${c}`), "quantize.refuse.other",
    "quantize.button", "quantize.buttonTitle", "quantize.title", "quantize.start", "quantize.cancel",
    "quantize.stretch", "quantize.residual", "quantize.disk", "quantize.diskShort", "quantize.cancelCopy",
    "help.quantize", "help.quantizeTempo", "help.quantizeStart", "help.quantizeCancel", "help.quantizeCopy",
    "help.quantizeCopyAction", "help.quantizePlan",
  ];
  const starts = langs.map((l) => src.search(new RegExp(`^const ${l} = \\{`, "m")));
  const tables = langs.map((l, i) => {
    const next = starts.filter((x) => x > starts[i]).sort((a, b) => a - b)[0] ?? src.length;
    return src.slice(starts[i], next);
  });
  let missing = [];
  tables.forEach((table, i) => {
    for (const key of need) if (!table.includes(`  "${key}": `)) missing.push(`${langs[i]}:${key}`);
  });
  check("every new key is in all ten language tables", missing.length === 0, missing.slice(0, 5).join(", "));
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
