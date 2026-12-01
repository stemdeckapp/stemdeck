// What a repaint may not do to what a person is using
// (static/js/domKeep.js): move a kept node (the browser blurs a node taken
// out, so the MuScriptor folder field lost focus and keystrokes on every
// half-second download poll), keep a listener after its Settings dialog has
// gone, or keep an answer older than the latest read.
//
// Run:  node tests/js/dom-keep.test.mjs

import { latestOnly, placeChildren, untilGone } from "../../static/js/domKeep.js";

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
const eq = (name, actual, expected) =>
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`);

/** A parent with the DOM members placeChildren uses, counting every time a
 *  node is taken out (removed, or moved by insertBefore). */
function parent(initial = []) {
  const p = {
    children: [...initial],
    takenOut: [],
    removeChild(node) {
      const i = this.children.indexOf(node);
      if (i < 0) throw new Error("not a child");
      this.children.splice(i, 1);
      this.takenOut.push(node);
    },
    insertBefore(node, ref) {
      if (this.children.includes(node)) this.removeChild(node);
      const at = ref === null ? this.children.length : this.children.indexOf(ref);
      if (at < 0) throw new Error("ref is not a child");
      this.children.splice(at, 0, node);
    },
  };
  return p;
}
const n = (name) => ({ name });

// ─── placeChildren ───
{
  // A download poll: every row new but the MuScriptor row, in the middle.
  const [a, b, m, c] = ["a", "b", "muscriptor", "c"].map(n);
  const p = parent([a, b, m, c]);
  const next = [n("a2"), n("b2"), m, n("c2")];
  placeChildren(p, next);
  eq("the children are the new ones, in order", p.children.map((x) => x.name), ["a2", "b2", "muscriptor", "c2"]);
  check("the kept row was never taken out", !p.takenOut.includes(m), p.takenOut.map((x) => x.name).join(","));
  // replaceChildren, what the list did before, takes every child out.
  const old = parent([a, b, m, c]);
  old.children.splice(0).forEach((x) => old.takenOut.push(x));
  next.forEach((x) => old.insertBefore(x, null));
  check("what it replaces took the kept row out", old.takenOut.includes(m));
}
{
  const m = n("muscriptor");
  const p = parent([m]);
  placeChildren(p, [n("first"), m]);
  eq("a new node goes before the kept one", p.children.map((x) => x.name), ["first", "muscriptor"]);
  check("and the kept one stays where it is", !p.takenOut.includes(m));
}
{
  const p = parent([n("x"), n("y")]);
  placeChildren(p, []);
  eq("nothing wanted: nothing left", p.children, []);
  const q = parent();
  const nodes = [n("1"), n("2")];
  placeChildren(q, nodes);
  eq("an empty parent gets them in order", q.children.map((x) => x.name), ["1", "2"]);
}

// ─── untilGone ───
{
  const listeners = new Set();
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  const overlay = { isConnected: true };
  let painted = 0;
  untilGone(overlay, subscribe, () => painted++);
  for (const fn of [...listeners]) fn();
  eq("it runs while its dialog is open", painted, 1);
  overlay.isConnected = false;
  for (const fn of [...listeners]) fn();
  eq("not once its dialog has gone", painted, 1);
  eq("and it is no longer subscribed", listeners.size, 0);
  // Opening Settings three times leaves one listener, not three.
  for (let i = 0; i < 3; i++) {
    const dialog = { isConnected: true };
    untilGone(dialog, subscribe, () => {});
    dialog.isConnected = false;
  }
  for (const fn of [...listeners]) fn();
  eq("each closed dialog's listener leaves on the next call", listeners.size, 0);
}

// ─── latestOnly ───
{
  const reads = latestOnly();
  const first = reads.ticket();
  const second = reads.ticket();
  check("an older read is not the latest", !reads.isLatest(first));
  check("the newest one is", reads.isLatest(second));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
