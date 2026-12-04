// How CI splits the Playwright specs across shards (scripts/ci/shard-e2e.mjs).
//
// Run:  node --test tests/js/shard-e2e.test.mjs   (or plain node, as CI does)

import { test } from "node:test";
import assert from "node:assert/strict";
import { allSpecs, loadDurations, measure, split } from "../../scripts/ci/shard-e2e.mjs";

const seconds = loadDurations();
const specs = allSpecs();

test("every spec runs in exactly one shard", () => {
  for (const total of [1, 2, 3, 4, 7]) {
    const shards = split(specs, total, seconds);
    const dealt = shards.flatMap((s) => s.specs);
    assert.equal(dealt.length, specs.length, `${total} shards`);
    assert.deepEqual([...dealt].sort(), specs, `${total} shards`);
  }
});

test("the committed times keep four shards within one file of each other", () => {
  const shards = split(specs, 4, seconds);
  const longestFile = Math.max(...Object.values(seconds));
  const times = shards.map((s) => s.seconds);
  assert.ok(Math.max(...times) - Math.min(...times) <= longestFile, times.join(", "));
});

test("the split is the same on every run, whatever order the files come in", () => {
  const a = split(specs, 4, seconds);
  const b = split([...specs].reverse(), 4, seconds);
  assert.deepEqual(a, b);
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
  const shards = split(["tests/e2e/zoom.spec.mjs"], 4, seconds);
  assert.deepEqual(shards.map((s) => s.specs.length), [1, 0, 0, 0]);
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
    "  -    6 [chromium] › tests/e2e/skipped.spec.mjs:1:1 › t",
  ].join("\n");
  assert.deepEqual(measure([log]), {
    "tests/e2e/a/b.spec.mjs": 1,
    "tests/e2e/long.spec.mjs": 90,
    "tests/e2e/zoom.spec.mjs": 51,
  });
});
