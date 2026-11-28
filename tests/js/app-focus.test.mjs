// The one "may the Studio act now" rule (static/js/controller/appFocus.js, #1152),
// for its two callers: the keyboard shortcuts (main.js) and MIDI controllers.
import { configureAppFocus, focusState, studioMayAct } from "../../static/js/controller/appFocus.js";

let failed = 0;
let passed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); } else { failed += 1; console.log(`FAIL  ${name} ${detail}`); }
}

class FakeElement {
  constructor(inside) { this.inside = inside; }
  closest(sel) { return this.inside && sel.includes("dialog") ? {} : null; }
}
function doc({ modals = [], classes = [] } = {}) {
  return {
    defaultView: { Element: FakeElement },
    querySelectorAll: () => modals.map((shown) => ({ getClientRects: () => (shown ? [{}] : []) })),
    body: { classList: { contains: (c) => classes.includes(c) } },
  };
}
const reset = () => configureAppFocus({
  doc: doc(), isKaraokeOpen: () => false, isStreamerOpen: () => false, isDjOpen: () => false,
  isRecording: () => false, isCountInRunning: () => false,
});

reset();
check("nothing open: the Studio may act", studioMayAct() && studioMayAct({ kind: "seek" }));

for (const [name, cfg] of [
  ["Karaoke open", { isKaraokeOpen: () => true }],
  ["Performance open", { isStreamerOpen: () => true }],
  // DJ Mode covers the Studio: a controller's Play or a lane fader moved
  // under it would change a song no one sees.
  ["DJ Mode open", { isDjOpen: () => true }],
  ["a modal dialog showing (Settings)", { doc: doc({ modals: [true] }) }],
  ["the Guide on", { doc: doc({ classes: ["help-mode"] }) }],
  ["MIDI Learn on", { doc: doc({ classes: ["ctl-learn"] }) }],
]) {
  reset();
  configureAppFocus(cfg);
  check(`${name}: nothing may act`, !studioMayAct() && !studioMayAct({ kind: "seek" }));
}

reset();
configureAppFocus({ doc: doc({ modals: [false] }) });
check("a modal dialog that is hidden does not count", studioMayAct());

reset();
check("a key pressed inside a dialog or menu counts as a dialog", !studioMayAct({ target: new FakeElement(true) })
  && studioMayAct({ target: new FakeElement(false) }));

for (const [name, cfg] of [["a take recording", { isRecording: () => true }], ["a count-in running", { isCountInRunning: () => true }]]) {
  reset();
  configureAppFocus(cfg);
  check(`${name}: a seek may not act, a mix change may`, !studioMayAct({ kind: "seek" }) && studioMayAct({ kind: "mix" }));
}

reset();
configureAppFocus({ isKaraokeOpen: () => true, isRecording: () => true });
const s = focusState(null);
check("the keyboard's state reads the same providers", s.karaokeOpen && s.recording && !s.djOpen && !s.dialogOpen && !s.guideOpen && !s.learnOpen);
reset();
configureAppFocus({ isDjOpen: () => true });
check("the keyboard reads DJ Mode from the same provider", focusState(null).djOpen);
check("a state passed in is used as it is", studioMayAct({ state: { ...s, karaokeOpen: false, recording: false } }));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
