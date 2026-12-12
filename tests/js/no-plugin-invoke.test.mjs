// The page is served from the backend's address, and Tauri plugin permissions
// in capabilities/default.json reach local app content only. A page that calls
// a plugin command (`plugin:...|...`) is refused in the desktop app (#1283).
// Folder and file pickers go through a StemDeck command in main.rs instead.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = new URL("../../static/js/", import.meta.url);
const found = [];
for (const name of readdirSync(dir)) {
  if (!name.endsWith(".js")) continue;
  const text = readFileSync(join(dir.pathname.replace(/^\/([A-Za-z]:)/, "$1"), name), "utf8");
  text.split("\n").forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
    if (/["'`]plugin:[a-z-]+\|/.test(line)) found.push(`${name}:${i + 1}`);
  });
}
assert.deepEqual(found, [], `page code calls a Tauri plugin command: ${found.join(", ")}`);
console.log("no-plugin-invoke ok");
