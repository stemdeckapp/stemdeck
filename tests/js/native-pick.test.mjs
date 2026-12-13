// The desktop Upload button asks the shell for files (#1288). The page must
// tell "the user cancelled" (nothing to do, no second dialog) from "the shell
// failed" (use the hidden input), and must never hand the shell a path.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pickNativeAudio } from "../../static/js/nativePick.js";

const quiet = console.warn;
console.warn = () => {};

// No shell: a plain browser. Fall back.
assert.equal(await pickNativeAudio(undefined), null);

// Files chosen: the descriptions come through untouched, and the call carries
// no arguments (nothing path-shaped can go to the shell).
{
  const calls = [];
  const invoke = async (...args) => {
    calls.push(args);
    return [{ id: 7, name: "a.mp3", size: 3 }];
  };
  assert.deepEqual(await pickNativeAudio(invoke), [{ id: 7, name: "a.mp3", size: 3 }]);
  assert.deepEqual(calls, [["pick_audio_files"]]);
}

// Cancel: an empty list, which is handled, not a failure.
assert.deepEqual(await pickNativeAudio(async () => []), []);

// The command failed or answered something odd: fall back.
assert.equal(await pickNativeAudio(async () => { throw new Error("no dialog"); }), null);
assert.equal(await pickNativeAudio(async () => null), null);
assert.equal(await pickNativeAudio(async () => "x"), null);

console.warn = quiet;

// The button and the shell are wired to each other: the command the page
// invokes exists, is registered, and the button falls back on failure.
const rust = readFileSync(new URL("../../desktop/src-tauri/src/main.rs", import.meta.url), "utf8");
assert.match(rust, /async fn pick_audio_files\(/);
assert.match(rust, /^\s*pick_audio_files,$/m);
const chrome = readFileSync(new URL("../../static/js/ui-chrome.js", import.meta.url), "utf8");
assert.match(chrome, /_pickNative/);
assert.match(chrome, /if \(!handled\) input\.click\(\)/);

console.log("native-pick ok");
