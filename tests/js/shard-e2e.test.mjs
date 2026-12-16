// How CI splits the Playwright specs across shards (scripts/ci/shard-e2e.mjs).
//
// Run:  node --test tests/js/shard-e2e.test.mjs   (or plain node, as CI does)

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { allSpecs, average, loadDurations, measure, split } from "../../scripts/ci/shard-e2e.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const seconds = loadDurations();
const specs = allSpecs();

// The shard count CI uses, read from the workflow's matrix, so the balance
// checks below follow a change of the count instead of testing an old one.
const E2E_YML = readFileSync(join(ROOT, ".github", "workflows", "e2e.yml"), "utf8");
const MATRIX = /^\s*shard: \[([\d, ]+)\]\s*$/m.exec(E2E_YML);
const SHARDS = MATRIX ? MATRIX[1].split(",").map((n) => Number(n.trim())) : [];

test("the workflow's matrix numbers its shards 1 to n, six of them", () => {
  assert.deepEqual(SHARDS, [1, 2, 3, 4, 5, 6]);
});

test("every spec runs in exactly one shard", () => {
  for (const total of [1, 2, 3, 4, 6, 7]) {
    const shards = split(specs, total, seconds);
    const dealt = shards.flatMap((s) => s.specs);
    assert.equal(dealt.length, specs.length, `${total} shards`);
    assert.deepEqual([...dealt].sort(), specs, `${total} shards`);
  }
});

test("the committed times keep CI's shards within one file of each other", () => {
  const shards = split(specs, SHARDS.length, seconds);
  const longestFile = Math.max(...Object.values(seconds));
  const times = shards.map((s) => s.seconds);
  assert.ok(Math.max(...times) - Math.min(...times) <= longestFile, times.join(", "));
  // And within 2% of an even share: the dealing is greedy, so this is what
  // catches a regression in it while files are much shorter than a shard.
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  for (const t of times) assert.ok(Math.abs(t - mean) <= mean * 0.02, `${t} against a mean of ${mean.toFixed(0)}`);
});

test("the split is the same on every run, whatever order the files come in", () => {
  for (const total of [4, SHARDS.length]) {
    const a = split(specs, total, seconds);
    const b = split([...specs].reverse(), total, seconds);
    assert.deepEqual(a, b, `${total} shards`);
  }
});

test("slow files are spread out, not dealt to one shard by count", () => {
  const s = { "a.spec.mjs": 100, "b.spec.mjs": 100, "c.spec.mjs": 1, "d.spec.mjs": 1 };
  const shards = split(Object.keys(s), 2, s);
  assert.deepEqual(shards.map((x) => x.seconds), [101, 101]);
});

test("a spec with no measurement counts as the median", () => {
  const s = { "a.spec.mjs": 10, "b.spec.mjs": 20, "c.spec.mjs": 30 };
  const [one] = split(["new.spec.mjs"], 1, s);
  assert.equal(one.seconds, 20);
});

test("fewer files than shards leaves the extra shards empty", () => {
  const shards = split(["tests/e2e/zoom.spec.mjs"], 6, seconds);
  assert.deepEqual(shards.map((s) => s.specs.length), [1, 0, 0, 0, 0, 0]);
});

test("a duplicated path runs once", () => {
  const shards = split(["tests/e2e/zoom.spec.mjs", "tests/e2e/zoom.spec.mjs"], 2, seconds);
  assert.deepEqual(shards.flatMap((s) => s.specs), ["tests/e2e/zoom.spec.mjs"]);
});

test("measure reads list reporter lines from a job log, every attempt counted", () => {
  const log = [
    "2026-12-04T13:05:01.1Z   ✓    1 [chromium] › tests/e2e/zoom.spec.mjs:10:3 › zoom › in (2.5s)",
    "2026-12-04T13:05:02.1Z   ✘    2 [chromium] › tests/e2e/zoom.spec.mjs:20:3 › zoom › out (45.0s)",
    "2026-12-04T13:05:03.1Z   ✓    3 [chromium] › tests/e2e/zoom.spec.mjs:20:3 › zoom › out (retry #1) (3.0s)",
    "frontend-e2e (2)\tPlaywright\t   ✓   4 [chromium] › tests/e2e/a/b.spec.mjs:1:1 › t (400ms)",
    "  ✓    5 [chromium] › tests/e2e/long.spec.mjs:1:1 › t (1.5m)",
    "2026-12-04T13:05:04.1Z   -    6 [chromium] › tests/e2e/skipped.spec.mjs:1:1 › t",
    "  -    7 [chromium] › tests/e2e/zoom.spec.mjs:30:3 › zoom › skipped one",
  ].join("\n");
  assert.deepEqual(measure([log]), {
    "tests/e2e/a/b.spec.mjs": 1,
    "tests/e2e/long.spec.mjs": 90,
    // Every test skipped: it costs almost nothing, so 1 second, not the median.
    "tests/e2e/skipped.spec.mjs": 1,
    // A skipped test adds nothing to a file that ran others.
    "tests/e2e/zoom.spec.mjs": 51,
  });
});

test("average takes the mean per file, over the runs that measured it", () => {
  const one = { "a.spec.mjs": 10, "b.spec.mjs": 20, "old.spec.mjs": 7 };
  const two = { "a.spec.mjs": 13, "b.spec.mjs": 30, "new.spec.mjs": 5 };
  assert.deepEqual(average([one, two]), {
    "a.spec.mjs": 12, // 11.5, rounded
    "b.spec.mjs": 25,
    "new.spec.mjs": 5,
    "old.spec.mjs": 7,
  });
  assert.deepEqual(average([{ "z.spec.mjs": 0.2 }]), { "z.spec.mjs": 1 });
});
