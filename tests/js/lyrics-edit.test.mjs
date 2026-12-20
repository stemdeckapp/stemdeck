// Editing a lyrics line and the states of Detect lyrics (static/js/lyricsEdit.js).
import test from "node:test";
import assert from "node:assert/strict";

import {
  plainLineText,
  tidyLineText,
  sungIndex,
  withEdit,
  detectionMessage,
  formatBytes,
  DETECT_REASONS,
} from "../../static/js/lyricsEdit.js";
import { fromServerLyrics, parseLrc } from "../../static/js/lyricsLookup.js";

test("typed words are composed, one space between them", () => {
  assert.equal(tidyLineText("  a \t b \n"), "a b");
  assert.equal(tidyLineText("s\u0301"), "\u015b");
});

test("a plain line is compared without word stamps", () => {
  assert.equal(plainLineText(" <00:01.00>Hello   <00:02.00>you "), "Hello you");
});

test("a line is counted among those with words, as the server counts", () => {
  const lines = parseLrc("[00:01.00]a\n[00:02.00]\n[00:03.00]b\n[00:04.00]c");
  assert.equal(sungIndex(lines, 0), 0);
  assert.equal(sungIndex(lines, 2), 1);
  assert.equal(sungIndex(lines, 3), 2);
});

test("an edit changes the words of every timing and nothing else", () => {
  const entry = {
    synced: "[00:01.00]a",
    plain: "a",
    offsetSec: 2,
    userSynced: "[00:02.00]a",
    aligned: { synced: "[00:03.00]a", method: "whisper", linesMatched: 1, lines: 1 },
  };
  const out = withEdit(entry, {
    synced: "[00:01.00]b",
    plain: "b",
    user_synced: "[00:02.00]b",
    aligned: { synced: "[00:03.00]b" },
  });
  assert.deepEqual(out, {
    synced: "[00:01.00]b",
    plain: "b",
    offsetSec: 2,
    userSynced: "[00:02.00]b",
    aligned: { synced: "[00:03.00]b", method: "whisper", linesMatched: 1, lines: 1 },
    edited: true,
  });
  assert.equal(entry.synced, "[00:01.00]a");
});

test("the server's edited mark reaches the tab", () => {
  const data = { source: "whisper", synced: "[00:01.00]a", edited: true };
  assert.equal(fromServerLyrics(data).entry.edited, true);
  assert.equal("edited" in fromServerLyrics({ ...data, edited: false }).entry, false);
});

test("a detection says what it is doing", () => {
  assert.equal(detectionMessage({ phase: "waiting" }).key, "lyrics.detect.waiting");
  assert.deepEqual(detectionMessage({ phase: "download", progress: 0.42 }), {
    key: "lyrics.detect.downloading",
    percent: 42,
  });
  assert.equal(detectionMessage({ phase: "transcribe", progress: 0.5 }).key, "lyrics.detect.transcribing");
  assert.equal(detectionMessage({ phase: "load" }).key, "lyrics.detect.running");
  assert.equal(detectionMessage(null).key, "lyrics.detect.running");
});

test("every reason the server gives has a sentence", () => {
  for (const reason of ["disabled", "no_vocals", "quiet", "not_ready", "busy"]) {
    assert.ok(DETECT_REASONS[reason], reason);
  }
});

test("a download's size is said in GB or MB", () => {
  assert.match(formatBytes(1_617_941_637, "en"), /1\.6\sGB/);
  assert.match(formatBytes(483_617_219, "en"), /484\sMB/);
});
