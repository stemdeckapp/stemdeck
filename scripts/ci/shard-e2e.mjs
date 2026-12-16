#!/usr/bin/env node
// Which spec files one CI shard runs. Prints the paths, space separated, for
// `npx playwright test`. Prints nothing when this shard has no files.
//
//   node scripts/ci/shard-e2e.mjs --shard 2/4                  every spec
//   node scripts/ci/shard-e2e.mjs --shard 2/4 tests/e2e/a.spec.mjs ...
//   node scripts/ci/shard-e2e.mjs --measure job1.log job2.log ...
//   node scripts/ci/shard-e2e.mjs --average run1.json run2.json ...
//
// Why not Playwright's own --shard (#1204): with fullyParallel off it deals
// whole files out by test count, not by time. Four shards of about 350 tests
// each spent 14.4, 12.0, 15.2 and 24.3 minutes running them (run
// 47340072025), because the slow audio and recording specs landed together,
// and the slowest shard came within 3 minutes of the job's limit. Here each
// file carries the seconds it took in measured full runs
// (tests/e2e/durations.json), and the files are dealt longest first, each to
// the shard with the least time so far. Files stay whole, so tests that rely
// on order within a file still get it. A file with no measurement counts as
// the median, so a new spec needs no edit here; refreshing the measurements
// only moves files between shards, it never drops one.
//
// --measure reads the list reporter's lines from the job logs of one full run
// (gh run view <id> --log, or each job's log) and prints a new durations
// file. A retried test counts every attempt, since every attempt took time.
// A file whose tests were all skipped counts as 1 second, not as the median:
// it costs CI almost nothing.
//
// --average takes durations files from --measure, one per run, and prints
// the mean per file. The same files on two runners of one run differed by up
// to a third (runs 49762125735 and 49761304134, one commit), so a mean of
// several runs predicts the next run better than any single one.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SPEC_DIR = "tests/e2e";
const DURATIONS = join(ROOT, SPEC_DIR, "durations.json");

export function loadDurations(path = DURATIONS) {
  return JSON.parse(readFileSync(path, "utf8")).seconds;
}

// Every spec Playwright would run on its own: testMatch in
// playwright.config.mjs is /.*\.spec\.mjs/ under tests/e2e, at any depth.
export function allSpecs(root = ROOT) {
  return readdirSync(join(root, SPEC_DIR), { recursive: true })
    .map((p) => String(p).split("\\").join("/"))
    .filter((p) => p.endsWith(".spec.mjs"))
    .map((p) => `${SPEC_DIR}/${p}`)
    .sort();
}

function median(values) {
  if (values.length === 0) return 1;
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

// Returns `total` lists of specs. Deterministic: ties go by name, then to the
// lower shard, so every shard of one run computes the same split.
export function split(specs, total, seconds) {
  const fallback = median(Object.values(seconds));
  const cost = (s) => (Object.hasOwn(seconds, s) ? seconds[s] : fallback);
  const order = [...new Set(specs)].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : a > b ? 1 : 0));
  const shards = Array.from({ length: total }, () => ({ specs: [], seconds: 0 }));
  for (const s of order) {
    let best = 0;
    for (let i = 1; i < total; i++) if (shards[i].seconds < shards[best].seconds) best = i;
    shards[best].specs.push(s);
    shards[best].seconds += cost(s);
  }
  return shards.map((sh) => ({ specs: sh.specs.sort(), seconds: sh.seconds }));
}

// One list reporter result line: mark, index, project, file:line:col, title,
// and the time in parentheses at the end. Skipped tests have no time.
const RESULT = /[✓✘]\s+\d+ \[[^\]]+\] › (tests\/e2e\/\S+?\.spec\.mjs):\d+:\d+ › .*\((\d+(?:\.\d+)?)(ms|s|m)\)\s*$/gm;
// A skipped test: the mark is a dash, and there is no time.
const SKIPPED = /(?:^|\s)-\s+\d+ \[[^\]]+\] › (tests\/e2e\/\S+?\.spec\.mjs):\d+:\d+ › /gm;

export function measure(logs) {
  const seconds = {};
  for (const text of logs) {
    for (const m of text.matchAll(SKIPPED)) seconds[m[1]] = seconds[m[1]] || 0;
    for (const m of text.matchAll(RESULT)) {
      const n = Number(m[2]);
      const s = m[3] === "ms" ? n / 1000 : m[3] === "m" ? n * 60 : n;
      seconds[m[1]] = (seconds[m[1]] || 0) + s;
    }
  }
  const out = {};
  for (const k of Object.keys(seconds).sort()) out[k] = Math.max(1, Math.round(seconds[k]));
  return out;
}

// The mean of several measured runs, per file. A file missing from a run
// is averaged over the runs that have it, so a spec added between the runs
// keeps the measurement it has.
export function average(runs) {
  const all = {};
  for (const run of runs) for (const [k, v] of Object.entries(run)) (all[k] ||= []).push(v);
  const out = {};
  for (const k of Object.keys(all).sort()) out[k] = Math.max(1, Math.round(all[k].reduce((a, b) => a + b, 0) / all[k].length));
  return out;
}

function parseShard(value) {
  const m = /^(\d+)\/(\d+)$/.exec(value || "");
  const index = m ? Number(m[1]) : 0;
  const total = m ? Number(m[2]) : 0;
  if (!m || total < 1 || index < 1 || index > total) throw new Error(`--shard wants i/n with 1 <= i <= n, got ${value}`);
  return { index, total };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === "--measure") {
    const seconds = measure(argv.slice(1).map((p) => readFileSync(p, "utf8")));
    const files = Object.keys(seconds).length;
    if (files === 0) throw new Error("--measure found no test results in those logs");
    console.error(`shard-e2e: measured ${files} spec files`);
    const old = JSON.parse(readFileSync(DURATIONS, "utf8"));
    console.log(JSON.stringify({ comment: old.comment, seconds }, null, 2));
    return;
  }
  if (argv[0] === "--average") {
    if (argv.length < 2) throw new Error("--average wants one or more durations files");
    const seconds = average(argv.slice(1).map((p) => loadDurations(p)));
    console.error(`shard-e2e: averaged ${argv.length - 1} runs, ${Object.keys(seconds).length} spec files`);
    const old = JSON.parse(readFileSync(DURATIONS, "utf8"));
    console.log(JSON.stringify({ comment: old.comment, seconds }, null, 2));
    return;
  }
  let shard;
  const given = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--shard") shard = parseShard(argv[++i]);
    else given.push(argv[i].split("\\").join("/"));
  }
  if (!shard) throw new Error("--shard i/n is required");
  const specs = given.length > 0 ? given : allSpecs();
  const shards = split(specs, shard.total, loadDurations());
  shards.forEach((sh, i) => console.error(`shard-e2e: shard ${i + 1}/${shard.total}: ${sh.specs.length} files, about ${(sh.seconds / 60).toFixed(1)} min of tests`));
  const mine = shards[shard.index - 1].specs;
  if (mine.length > 0) console.log(mine.join(" "));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
