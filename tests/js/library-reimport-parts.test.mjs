// Every re-import of a library song asks for the song's own choice: its stems
// and the DeFormer parts it picked (songChoice, catalog.js). A part picked
// lanes its parent in `selectedStems`, so a request that names only
// `selectedStems` imports the parent whole and the song's parts are forgotten.
//
// Seen in 0.23.0: the Library editor's sync re-imported each unavailable song
// with `stems: t.selectedStems` while the other two re-imports used songChoice.
//
// A source check: catalog.js cannot be loaded without a page.
//
// Run:  node tests/js/library-reimport-parts.test.mjs

import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../../static/js/catalog.js", import.meta.url), "utf8");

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

// Each importFromUrl(...) call of a library song: the one whose options carry
// `replaces:`. Its `stems:` comes before that.
const calls = [];
for (const m of src.matchAll(/importFromUrl\(/g)) {
  const window = src.slice(m.index, m.index + 600);
  const at = window.indexOf("replaces");
  if (at > 0) calls.push(window.slice(0, at).replace(/\s+/g, " ").trim());
}

check("the re-imports of library songs are found", calls.length === 3, `found ${calls.length}`);
for (const call of calls) {
  const stems = /stems:\s*([^,}]+)/.exec(call)?.[1]?.trim();
  check(`a re-import asks for songChoice (${call.slice(0, 40)}...)`, stems?.startsWith("songChoice("), `stems: ${stems}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
