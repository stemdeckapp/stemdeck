// A knob, fader or slider goes back to its default on a double-click, or on
// Home while it has focus.
//
// One helper so every control that offers it does it the same way: the reset
// is the control's own setter called with its default, so it does exactly
// what moving the control there by hand does (the sound, the state, every
// display that follows it). The double-click and the key are taken here
// (preventDefault, stopPropagation): Home on a native range input would
// otherwise also jump it to its minimum, and neither reaches a shortcut of
// the page under it.
//
// DJ Mode uses it (dj/djDecks.js, dj/dj.js). The Studio's own knobs and
// faders each wire their own double-click today (eq/eqKnob.js, mixer.js,
// transport.js, streamer/levelSlider.js) and do not use it yet.
//
// No DOM beyond addEventListener, so tests/js/control-reset.test.mjs runs it
// in node with a stand-in element.

/** Whether a key press asks for the default: Home, with no modifier. */
export function isResetKey(e) {
  return Boolean(e) && e.key === "Home" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/**
 * Double-click or Home on `el` calls `reset()`, which puts the control at
 * its default through its own setter. Returns a function that unwires it.
 */
export function bindReset(el, reset) {
  const take = (e) => {
    e.preventDefault?.();
    e.stopPropagation?.();
    reset();
  };
  const onDouble = (e) => take(e);
  const onKey = (e) => {
    if (isResetKey(e)) take(e);
  };
  el.addEventListener("dblclick", onDouble);
  el.addEventListener("keydown", onKey);
  return () => {
    el.removeEventListener("dblclick", onDouble);
    el.removeEventListener("keydown", onKey);
  };
}
