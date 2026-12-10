// What MIDI Learn lets through (static/js/controller/learnInput.js, #1251).
//
// The selectors are matched for real against a small fake tree: a test that
// only checked "the fake says it matches" would pass whatever the selector
// strings say, and the strings are the whole point.
import { learnPasses, learnWheel } from "../../static/js/controller/learnInput.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}

// ── A fake element tree with enough of Element.closest for these selectors:
// tag, #id, .class, [attr], :not(compound), and the descendant combinator.

function parseCompound(src) {
  const out = { tag: null, id: null, classes: [], attrs: [], not: [] };
  let i = 0;
  const word = () => {
    const m = /^[a-zA-Z0-9_-]+/.exec(src.slice(i));
    i += m ? m[0].length : 0;
    return m ? m[0] : "";
  };
  if (/[a-zA-Z]/.test(src[0] || "")) out.tag = word();
  while (i < src.length) {
    const c = src[i];
    if (c === "#") { i += 1; out.id = word(); } else if (c === ".") { i += 1; out.classes.push(word()); } else if (c === "[") {
      const end = src.indexOf("]", i);
      out.attrs.push(src.slice(i + 1, end));
      i = end + 1;
    } else if (src.startsWith(":not(", i)) {
      const end = src.indexOf(")", i);
      out.not.push(parseCompound(src.slice(i + 5, end)));
      i = end + 1;
    } else {
      throw new Error(`fake matcher cannot read "${src}"`);
    }
  }
  return out;
}

function matchesCompound(node, c) {
  if (c.tag && node.tag !== c.tag) return false;
  if (c.id && node.id !== c.id) return false;
  if (!c.classes.every((k) => node.classes.includes(k))) return false;
  if (!c.attrs.every((a) => a in node.attrs)) return false;
  return !c.not.some((n) => matchesCompound(node, n));
}

function matchesComplex(node, parts) {
  if (!matchesCompound(node, parts[parts.length - 1])) return false;
  let rest = parts.slice(0, -1);
  for (let p = node.parent; p && rest.length; p = p.parent) {
    if (matchesCompound(p, rest[rest.length - 1])) rest = rest.slice(0, -1);
  }
  return rest.length === 0;
}

function matches(node, selectorList) {
  return selectorList.split(",").some((s) => matchesComplex(node, s.trim().split(/\s+/).map(parseCompound)));
}

function node(spec, parent = null) {
  // spec: "tag#id.a.b[attr]"
  const c = parseCompound(spec);
  const n = { tag: c.tag || "div", id: c.id, classes: c.classes, attrs: Object.fromEntries(c.attrs.map((a) => [a, ""])), parent };
  n.closest = (sel) => {
    for (let x = n; x; x = x.parent) if (matches(x, sel)) return x;
    return null;
  };
  return n;
}

// The parts of the page Learn meets.
const body = node("body.ctl-learn");
const pill = node("div.ctl-learn-pill", body);
const done = node("button.ctl-learn-done", pill);
const chips = node("span.ctl-learn-chips", pill);
const chip = node("button.ctl-learn-chip", chips);
const actions = node("span.ctl-learn-actions", pill);
const move = node("button.ctl-conflict-move", actions);
const toast = node("div.ctl-toast", body);
const undo = node("button.ctl-toast-undo", toast);
const badgeRemove = node("button.ctl-badge-remove", node("span.ctl-badge", node("div.ctl-badges", body)));
const rail = node("nav.sidebar-rail", body);
const helpIcon = node("svg", node("button#helpModeBtn.rail-btn", rail));
const collapseIcon = node("svg", node("button#sidebarCollapseBtn.rail-btn", rail));
const modeBtn = node("button#modeBtn.rail-btn", rail);
const settingsBtn = node("button#settingsBtn.rail-btn", rail);
const analysisLabel = node("span", node("button.daw-panel-toggle[data-panel]", node("div.daw-panel-toggles", body)));
const row = node("div.mx-row", body);
const rowName = node("span.mx-name", node("div.mx-head", row));
const knob = node("div.lane-knob.mx-fader.ctl-learn-target", row);
const knobInput = node("input.mx-fader-input", knob);
const mute = node("button.mx-btn.mute.ctl-learn-target", row);
const play = node("button#t-play.ctl-learn-target", body);
const loopField = node("input.loop-input", body);
const select = node("select", body);
const lanes = node("div.wave-scroll", body);

// ── Pointer and keys ──
check("Done in the pill passes", learnPasses(done));
check("a conflict choice in the pill passes", learnPasses(move));
check("a chip is a target, not a pass: the press picks it", !learnPasses(chip));
check("the toast's Undo passes", learnPasses(undo));
check("a badge's remove passes", learnPasses(badgeRemove));
check("the Guide passes, from its icon too", learnPasses(helpIcon));
check("the library fold passes, from its icon too", learnPasses(collapseIcon));
check("Collapse Analysis or Sections passes", learnPasses(analysisLabel));
check("Play is taken", !learnPasses(play));
check("a lane's mute is taken", !learnPasses(mute));
check("Mode is taken: it changes more than the layout", !learnPasses(modeBtn));
check("Settings is taken", !learnPasses(settingsBtn));
check("nothing under the pointer is taken", !learnPasses(null));

// ── The wheel ──
const wheel = (target, mods = {}) => learnWheel({ target, ctrlKey: false, metaKey: false, ...mods });
check("over a fader: blocked", wheel(knob) === "block");
check("over the fader's own input: blocked", wheel(knobInput) === "block");
check("over a mute button: blocked", wheel(mute) === "block");
check("over a chip: blocked", wheel(chip) === "block");
check("over a field (loop start): blocked, the browser may step it", wheel(loopField) === "block");
check("over a select: blocked", wheel(select) === "block");
check("over a lane's name: scrolls", wheel(rowName) === "scroll");
check("over the lanes: scrolls", wheel(lanes) === "scroll");
check("over the rail: scrolls", wheel(rail) === "scroll");
check("with Ctrl (a pinch): blocked", wheel(lanes, { ctrlKey: true }) === "block");
check("with Cmd: blocked", wheel(lanes, { metaKey: true }) === "block");
check("nothing under the pointer: scrolls", wheel(null) === "scroll");

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
