// What MIDI Learn lets through from the pointer, the keys and the wheel (#1251).
//
// Learn takes the page's input so that pointing at a control picks it instead
// of using it (learn.js). What it lets through is decided here, from the
// element under the pointer alone, so the node test
// (tests/js/controller-learn-input.test.mjs) can pass fakes.

/** A control Learn can bind: an outlined Studio control, or a chip in the pill. */
export const LEARN_CONTROL = ".ctl-learn-target, .ctl-learn-chip";

/**
 * What a click, a press or Enter reaches during Learn. Each entry is Learn's
 * own UI or pure view chrome: none of them is a target, and none can change
 * playback or the mix.
 */
export const LEARN_PASSES = [
  // Learn's own buttons: Done, the conflict choices, Skip. Not the chips: a
  // chip is a target, and a press on one picks it like a press on a control.
  ".ctl-learn-pill button:not(.ctl-learn-chip)",
  // Undo for the binding just made, and the x that removes a binding.
  ".ctl-toast",
  ".ctl-badge-remove",
  // The Guide explains the screen, Learn's controls included.
  "#helpModeBtn",
  // Folds the library to the rail: gives the Studio its width back, so the
  // lanes and the transport have room in a small window (#1251). Changes the
  // layout only.
  "#sidebarCollapseBtn",
  // Collapse, Analysis and Sections: hide those bars and give their height to
  // the lanes, so more lanes fit in a short window. Changes the layout only.
  ".daw-panel-toggle[data-panel]",
].join(", ");

/** Form fields: a wheel over one can change its value without any script. */
const FIELD = "input, select, textarea";

function closest(target, selector) {
  return target && typeof target.closest === "function" ? target.closest(selector) : null;
}

/** Whether a pointer or key event during Learn goes on to the page. */
export function learnPasses(target) {
  return Boolean(closest(target, LEARN_PASSES));
}

/**
 * What a wheel event during Learn may do. No handler on the page ever sees it
 * (learn.js stops it before it reaches one), so no fader, knob, field or lane
 * can act on it; what is left is the browser's own scrolling.
 *
 * - "block": no scroll either. Over a control Learn can bind, so a scroll that
 *   begins on a fader moves nothing; over a form field, whose value the
 *   browser itself may step on a wheel; and with Ctrl or Cmd held (a pinch),
 *   which would zoom the whole page where the Studio would zoom the lanes.
 * - "scroll": the browser scrolls whatever is under the pointer (the lanes,
 *   the library, the rail), so controls out of view can be reached.
 */
export function learnWheel(e) {
  if (e.ctrlKey || e.metaKey) return "block";
  if (closest(e.target, LEARN_CONTROL) || closest(e.target, FIELD)) return "block";
  return "scroll";
}
