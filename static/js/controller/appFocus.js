// The one rule for "may the Studio act now", shared by the keyboard shortcuts
// (main.js) and MIDI controllers (controllerHub.js) (#1152).
//
// Karaoke and Performance swap in their own saved mix, so anything that
// changes a lane while one of them is open changes that mode's mix, unseen
// (risk S1). DJ Mode covers the Studio with its own decks, so a Studio play,
// seek or lane change under it would be heard and not seen. The keyboard rule
// used to live inside main.js; two copies would drift.
//
// Pure apart from the providers: main.js wires the modules that own each piece
// of state (configureAppFocus), and the node test (tests/js/app-focus.test.mjs)
// passes fakes.

let providers = {
  isKaraokeOpen: () => false,
  isStreamerOpen: () => false,
  isDjOpen: () => false,
  isRecording: () => false,
  isCountInRunning: () => false,
  doc: typeof document === "undefined" ? null : document,
};

/** Give the rule the modules that own each state. Anything not given keeps its default. */
export function configureAppFocus(next) {
  providers = { ...providers, ...next };
}

function modalShowing(doc) {
  if (!doc) return false;
  return [...doc.querySelectorAll('[role=dialog][aria-modal="true"]')]
    .some((el) => el.getClientRects().length > 0);
}

/**
 * Everything the rule reads, each from the module that owns it. `target` is
 * the element a key was pressed in, if any: a dialog counts when it is modal
 * and showing, or when the key was pressed inside one or inside a menu (the
 * rule karaoke.js and streamer.js use for their own keys). A non-modal one
 * that does not have the key, such as the floating video window, does not.
 */
export function focusState(target = null) {
  const doc = providers.doc;
  const Elt = doc?.defaultView?.Element ?? (typeof Element === "undefined" ? null : Element);
  const inDialog = Boolean(Elt && target instanceof Elt && target.closest("[role=dialog], [role=menu]"));
  const body = doc?.body;
  return {
    karaokeOpen: Boolean(providers.isKaraokeOpen()),
    streamerOpen: Boolean(providers.isStreamerOpen()),
    djOpen: Boolean(providers.isDjOpen()),
    dialogOpen: inDialog || modalShowing(doc),
    // helpMode.js marks the page with this class while the Guide is on.
    guideOpen: Boolean(body?.classList.contains("help-mode")),
    // learn.js marks it with this one while MIDI Learn is on.
    learnOpen: Boolean(body?.classList.contains("ctl-learn")),
    recording: Boolean(providers.isRecording()),
    countIn: Boolean(providers.isCountInRunning()),
  };
}

/**
 * Whether the Studio may act. Never while Karaoke, Performance or DJ Mode is
 * open, a modal dialog shows (Settings included, decision D7), the Guide is
 * on, or MIDI Learn is on (Learn takes every event). For `kind: "seek"`
 * (jumps, seeks, the arrow keys) also not while a take records or a count-in
 * runs.
 */
export function studioMayAct({ kind = "mix", target = null, state = null } = {}) {
  const s = state || focusState(target);
  if (s.karaokeOpen || s.streamerOpen || s.djOpen || s.dialogOpen || s.guideOpen || s.learnOpen) return false;
  if (kind === "seek" && (s.recording || s.countIn)) return false;
  return true;
}
