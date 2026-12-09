// What a wheel event over the Studio timeline asks for (static/js/wheelIntent.js, #1164).
//
// A trackpad swipe zoomed the timeline, and a slow pinch slammed it from 1x to
// 10x, because every event where deltaY won was a full 1.18x notch. These rows
// are the behaviour table from the issue: zoom needs a pinch or Ctrl/Cmd, the
// zoom is proportional to the distance, and a plain wheel scrolls.
//
// Run:  node tests/js/wheel-intent.test.mjs

import {
  wheelIntent, zoomFactor, deltaPx, gestureFactor, LINE_PX, NOTCH_FACTOR,
} from "../../static/js/wheelIntent.js";

let passed = 0;
let failed = 0;

function check(name, condition, detail = "") {
  if (condition) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail ? `  -- ${detail}` : ""}`);
  }
}

const close = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const ev = (o) => ({ deltaX: 0, deltaY: 0, deltaMode: 0, ctrlKey: false, metaKey: false, shiftKey: false, clientX: 500, ...o });
const FIT = { canScrollX: true, canScrollY: false, pageHeight: 900 };
const OVERFLOW = { canScrollX: true, canScrollY: true, pageHeight: 900 };

// ─── Units ───

check("deltaMode 0 is pixels", deltaPx(37, 0, 900) === 37);
check("deltaMode 1 is lines of 16 px", deltaPx(3, 1, 900) === 3 * LINE_PX);
check("deltaMode 2 is pages of the viewport height", deltaPx(1, 2, 900) === 900);
check("a missing page height still gives a finite page", Number.isFinite(deltaPx(1, 2, 0)) && deltaPx(1, 2, 0) > 0);

// ─── Zoom amount ───

{
  const r = wheelIntent(ev({ deltaY: -100, ctrlKey: true }), FIT);
  check("one mouse notch up with Ctrl zooms in exactly 1.18x", r.kind === "zoom" && close(r.factor, NOTCH_FACTOR), JSON.stringify(r));
  const down = wheelIntent(ev({ deltaY: 100, ctrlKey: true }), FIT);
  check("one notch down zooms out by exactly the inverse", down.kind === "zoom" && close(down.factor * r.factor, 1));
  check("the zoom is anchored under the pointer", r.clientX === 500);
}
{
  // Firefox with a mouse: 3 lines per notch is 48 px, a smaller but real step.
  const r = wheelIntent(ev({ deltaY: -3, deltaMode: 1, ctrlKey: true }), FIT);
  check("deltaMode 1 (lines) is scaled before zooming", r.kind === "zoom" && close(r.factor, zoomFactor(-48)) && r.factor > 1.05);
  const p = wheelIntent(ev({ deltaY: -1, deltaMode: 2, ctrlKey: true }), FIT);
  check("deltaMode 2 (pages) is scaled before zooming", p.kind === "zoom" && close(p.factor, zoomFactor(-900)));
}
{
  // A trackpad pinch in Chromium and Firefox: ctrlKey with small, fractional deltas.
  const r = wheelIntent(ev({ deltaY: -2.5, ctrlKey: true }), OVERFLOW);
  check("a pinch (ctrlKey) zooms, even when the lanes could scroll", r.kind === "zoom");
  check("a pinch step is small, not a full notch", r.factor > 1 && r.factor < 1.01, String(r.factor));
}
{
  const r = wheelIntent(ev({ deltaY: -100, metaKey: true }), FIT);
  check("Cmd plus the wheel zooms", r.kind === "zoom" && close(r.factor, NOTCH_FACTOR));
  const flat = wheelIntent(ev({ deltaX: 40, ctrlKey: true }), FIT);
  check("Ctrl with no vertical distance is still taken (factor 1), so the page never zooms", flat.kind === "zoom" && flat.factor === 1);
}
{
  // 60 small trackpad deltas, about a second of slow pinching. The old handler
  // made each one a full notch: 1.18^60, far past the 10x cap.
  let product = 1;
  let maxStep = 1;
  for (let i = 0; i < 60; i++) {
    const r = wheelIntent(ev({ deltaY: -2, ctrlKey: true }), FIT);
    product *= r.factor;
    maxStep = Math.max(maxStep, r.factor);
  }
  check("60 small pinch deltas give a bounded zoom, well under 10x", product > 1.1 && product < 1.5, String(product));
  check("each of them is a smooth step under 1%", maxStep < 1.01, String(maxStep));
  check("the total is the same as one 120 px move", close(product, zoomFactor(-120), 1e-9));
}

// ─── Scrolling never zooms ───

{
  // The bug report: a sideways two-finger swipe. Its start, end and momentum
  // have events where deltaY wins for a moment.
  const swipe = [
    { deltaX: 1, deltaY: 3 }, { deltaX: 12, deltaY: 2 }, { deltaX: 25, deltaY: -1 },
    { deltaX: 18, deltaY: 4 }, { deltaX: 2, deltaY: 5 }, { deltaX: 0, deltaY: 1 },
  ];
  for (const view of [FIT, OVERFLOW]) {
    const kinds = swipe.map((d) => wheelIntent(ev(d), view).kind);
    check(`a trackpad swipe never zooms (canScrollY ${view.canScrollY})`, !kinds.includes("zoom"), kinds.join(","));
  }
  const diag = wheelIntent(ev({ deltaX: 30, deltaY: 30 }), FIT);
  check("a diagonal swipe is native", diag.kind === "native");
  const diagY = wheelIntent(ev({ deltaX: 20, deltaY: 30 }), FIT);
  check("a mostly vertical diagonal does not zoom", diagY.kind !== "zoom");
}
{
  const r = wheelIntent(ev({ deltaY: 100 }), OVERFLOW);
  // The lanes' box clips vertically, so the browser would not scroll it:
  // the handler does.
  check("a vertical wheel when the lanes overflow scrolls the lanes", r.kind === "scroll" && r.dy === 100, JSON.stringify(r));
  const lines = wheelIntent(ev({ deltaY: -3, deltaMode: 1 }), OVERFLOW);
  check("the lane scroll is in pixels for a line-mode wheel", lines.kind === "scroll" && lines.dy === -48, JSON.stringify(lines));
}
{
  const r = wheelIntent(ev({ deltaY: 100 }), FIT);
  check("a vertical wheel when the lanes fit pans sideways", r.kind === "pan" && r.dx === 100, JSON.stringify(r));
  const lines = wheelIntent(ev({ deltaY: -3, deltaMode: 1 }), FIT);
  check("the pan is in pixels for a line-mode wheel", lines.kind === "pan" && lines.dx === -48);
  const none = wheelIntent(ev({ deltaY: 100 }), { canScrollX: false, canScrollY: false });
  check("a vertical wheel with nothing to scroll is native", none.kind === "native");
}
{
  const r = wheelIntent(ev({ deltaY: 100, shiftKey: true }), FIT);
  check("Shift plus the wheel stays native", r.kind === "native");
  const s = wheelIntent(ev({ deltaX: 100, shiftKey: true }), OVERFLOW);
  check("Shift plus a sideways wheel stays native", s.kind === "native");
}
{
  const r = wheelIntent(ev({ deltaX: 50 }), FIT);
  check("a sideways wheel is native", r.kind === "native");
  const z = wheelIntent(ev({}), FIT);
  check("an empty event is native", z.kind === "native");
}

// ─── WebKit pinch (gesturechange) ───

check("a gesture step is the ratio to the previous scale", close(gestureFactor(1, 1.1), 1.1) && close(gestureFactor(1.1, 1.21), 1.1));
check("a gesture's steps multiply back to its total scale", close(gestureFactor(1, 1.3) * gestureFactor(1.3, 0.9), 0.9));
check("a bad scale is no step", gestureFactor(0, 1.2) === 1 && gestureFactor(1, undefined) === 1 && gestureFactor(1, -2) === 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
