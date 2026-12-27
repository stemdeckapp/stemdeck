// Every We Recommend member in static/js/catalog.js is in the README table.
//
// Run:  node tests/js/readme-we-recommend.test.mjs

import { readFileSync } from "node:fs";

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

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const catalog = read("../../static/js/catalog.js");
const readme = read("../../README.md");

// The FRIEND_GROUPS block runs from its declaration to the closing "];".
const start = catalog.indexOf("const FRIEND_GROUPS = [");
const end = catalog.indexOf("\n];", start);
const block = start >= 0 && end > start ? catalog.slice(start, end) : "";

// Member names sit at four spaces deeper than the group; match `name: "..."`
// on its own line, with the eight-space indent members use.
const names = [...block.matchAll(/^ {8}name: "((?:[^"\\]|\\.)*)"/gm)].map((m) => JSON.parse(`"${m[1]}"`));

check("found members in FRIEND_GROUPS", names.length > 0, "the FRIEND_GROUPS parse found nothing");

// README table rows: | Category | Name | What they do | Link |
const heading = readme.search(/^## .*We Recommend$/m);
const section = heading >= 0 ? readme.slice(heading) : "";
check("found the We Recommend heading in README.md", heading >= 0);
const rowNames = new Set(
  section
    .split("\n")
    .filter((l) => l.startsWith("|"))
    .map((l) => l.split("|").map((c) => c.trim())[2])
    .filter(Boolean),
);

const missing = names.filter((n) => !rowNames.has(n));
check(
  "every catalog member is in the README We Recommend table",
  missing.length === 0,
  `missing from README.md: ${missing.join(", ")}`,
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
