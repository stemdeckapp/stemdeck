// Bindings: which event a binding answers, and what its value means (#1149).
// Pure; tests in tests/js/controller-bindings.test.mjs.
//
// - lookup by (device, type, channel, number), every scope, in binding order;
// - value transforms: absolute (7-bit, 14-bit, pitch bend, 7-bit NRPN), the
//   three relative encodings, invert, range, and the lane volume unity detent;
// - soft takeover (pickup);
// - buttons: press and release, the four modes, debounce and hold;
// - the same control bound twice in one scope.
// Nothing here touches the page; scheduler.js and controllerHub.js apply results.

export const SOURCE_TYPES = ["note", "cc", "cc14", "nrpn", "rpn", "pitchbend", "chanat", "polyat"];
export const ENCODINGS = ["absolute", "relative-twos", "relative-signmag", "relative-offset64", "button"];
// "layer" is reserved for phase 2 (a Shift button). Phase 1 keeps such a
// binding and does not act on it.
export const BUTTON_MODES = ["toggle-on-press", "toggle-every", "momentary", "trigger"];
export const TAKEOVERS = ["pickup", "jump"];

/** Pickup engages when hardware and software are this close (2 steps of 127). */
export const TAKEOVER_TOLERANCE = 2 / 127;
/** A software value further than this from the last applied one moved by another path. */
export const OUTSIDE_CHANGE = 0.002;
/** A second state change on the same control sooner than this is a bounce. */
export const DEBOUNCE_MS = 20;
/** A press held this long is a hold, not a tap. */
export const HOLD_MS = 500;

/** The binding source type an event can match, or null for one no binding takes. */
export function eventSourceType(event) {
  switch (event?.type) {
    case "noteon":
    case "noteoff":
      return "note";
    case "cc":
    case "cc14":
    case "nrpn":
    case "rpn":
    case "pitchbend":
    case "chanat":
    case "polyat":
      return event.type;
    default:
      return null;
  }
}

/** The lookup key of a message: type, channel and number (none for pitch bend and channel pressure). */
export function sourceKey(type, channel, number) {
  const n = type === "pitchbend" || type === "chanat" ? "-" : number;
  return `${type}:${channel}:${n}`;
}

function bindingSourceKey(binding) {
  const s = binding.source || {};
  return sourceKey(s.type, s.channel, s.number);
}

/**
 * True when this build knows every field the binding uses. A binding written by
 * a newer StemDeck with a type, encoding or mode this build does not know is
 * kept in the document and does nothing here ("Not available in this version").
 */
export function bindingUsable(binding) {
  const s = binding?.source;
  if (!s || !SOURCE_TYPES.includes(s.type) || !ENCODINGS.includes(s.encoding)) return false;
  if (!Number.isInteger(s.channel) || s.channel < 0 || s.channel > 15) return false;
  if (s.encoding === "button") {
    if (s.type !== "note" && s.type !== "cc") return false;
    if (!binding.button || !BUTTON_MODES.includes(binding.button.mode)) return false;
  }
  if (binding.takeover != null && !TAKEOVERS.includes(binding.takeover)) return false;
  if (binding.layer != null && binding.layer !== "base") return false;
  return true;
}

/**
 * An index of every usable binding of every device: device id -> key -> the
 * bindings on that message, in binding order, all scopes. The scope decides
 * later whether one may act (the same fader is meant to drive a lane in the
 * Studio and a deck in DJ mode).
 */
export function createIndex(devices) {
  const index = new Map();
  for (const [deviceId, device] of Object.entries(devices || {})) {
    const byKey = new Map();
    for (const binding of device?.bindings || []) {
      if (!bindingUsable(binding)) continue;
      const key = bindingSourceKey(binding);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(binding);
    }
    index.set(deviceId, byKey);
  }
  return index;
}

/** The bindings an event from `deviceId` answers. A device never matches another's. */
export function lookup(index, deviceId, event) {
  const type = eventSourceType(event);
  if (!type || deviceId == null) return [];
  const byKey = index.get(deviceId);
  if (!byKey) return [];
  return byKey.get(sourceKey(type, event.channel, event.number)) || [];
}

// --- Absolute values -------------------------------------------------------

/**
 * The event's position as 0..1 for an absolute binding, after invert and range,
 * or null when the event carries no position (an NRPN increment).
 */
export function normalizedValue(binding, event) {
  if (event?.value == null || !Number.isFinite(event.value)) return null;
  const s = binding.source;
  let n;
  if (s.type === "nrpn" || s.type === "rpn") {
    n = s.bits === 7 ? (event.value >> 7) / 127 : event.value / 16383;
  } else if (s.type === "cc14" || s.type === "pitchbend") {
    n = event.value / 16383;
  } else {
    n = event.value / 127;
  }
  n = Math.max(0, Math.min(1, n));
  if (binding.invert) n = 1 - n;
  const r = binding.range;
  if (Array.isArray(r) && r.length === 2 && Number.isFinite(r[0]) && Number.isFinite(r[1])) {
    n = r[0] + n * (r[1] - r[0]);
  }
  return n;
}

/** Where a 7-bit or 14-bit control's physical centre sits on 0..1. */
export function unityDetent(bits) {
  return bits === 14 ? 8192 / 16383 : 64 / 127;
}

/**
 * Lane gain (0..max, 1 is 0 dB) for a control at n. The centre of the control
 * (CC 64, or 8192 for 14-bit) is exactly 0 dB: below it maps linearly onto
 * 0..1, above onto 1..max. A plain n * 2 would put CC 64 at "+0.1 dB" and give
 * no hardware position at 0 dB.
 */
export function gainFromNormalized(n, bits, max = 2) {
  const d = unityDetent(bits);
  const x = Math.max(0, Math.min(1, n));
  if (x <= d) return x / d;
  return 1 + ((x - d) / (1 - d)) * (max - 1);
}

/** The inverse of gainFromNormalized: where on the control a gain sits. */
export function normalizedFromGain(gain, bits, max = 2) {
  const d = unityDetent(bits);
  const g = Math.max(0, Math.min(max, Number.isFinite(gain) ? gain : 0));
  if (g <= 1) return g * d;
  return d + ((g - 1) / (max - 1)) * (1 - d);
}

// --- Relative values -------------------------------------------------------

/**
 * Detents moved by a relative message: positive is clockwise. 0 means no
 * movement and is ignored by the caller. Magnitudes above 1 are acceleration
 * and are kept.
 *   relative-twos      +1 = 1,  -1 = 127   v < 64 ? v : v - 128
 *   relative-signmag   +1 = 1,  -1 = 65    v < 64 ? v : -(v - 64)
 *   relative-offset64  +1 = 65, -1 = 63    v - 64
 */
export function relativeDelta(encoding, value) {
  if (!Number.isInteger(value) || value < 0 || value > 127) return 0;
  switch (encoding) {
    case "relative-twos":
      return value < 64 ? value : value - 128;
    case "relative-signmag":
      return value < 64 ? value : -(value - 64);
    case "relative-offset64":
      return value - 64;
    default:
      return 0;
  }
}

/**
 * Detents for a relative binding. An NRPN or RPN increment or decrement carries
 * its own delta; any other message is read with the binding's encoding.
 * `invert` turns the direction round.
 */
export function eventDelta(binding, event) {
  const s = binding.source;
  let d;
  if (s.type === "nrpn" || s.type === "rpn") {
    d = Number.isInteger(event?.delta) ? event.delta : 0;
  } else {
    d = relativeDelta(s.encoding, event?.value);
  }
  return binding.invert ? -d : d;
}

export function isRelative(binding) {
  return typeof binding?.source?.encoding === "string" && binding.source.encoding.startsWith("relative-");
}

export function isButton(binding) {
  return binding?.source?.encoding === "button";
}

// --- Soft takeover ---------------------------------------------------------

/** State of one absolute binding's pickup: starts not engaged. */
export function createTakeover() {
  return { engaged: false, lastHw: null, lastApplied: null };
}

/**
 * Whether a hardware position `hw` may be applied to a target at `sw` (both
 * 0..1). Engages when the two are within tolerance, or when the hardware
 * crossed the software value since its last message (a fast move can jump
 * over the tolerance window). The first message after a reset has no last
 * position, so only the tolerance test applies.
 */
export function takeoverAccepts(state, hw, sw, tolerance = TAKEOVER_TOLERANCE) {
  if (!state.engaged) {
    if (Math.abs(hw - sw) <= tolerance) {
      state.engaged = true;
    } else if (state.lastHw !== null && Math.sign(state.lastHw - sw) !== Math.sign(hw - sw)) {
      state.engaged = true;
    }
  }
  state.lastHw = hw;
  return state.engaged;
}

/**
 * Record what the target reads after this binding set it. Read back from the
 * target, not the value asked for: a target that rounds (the fader keeps a
 * 0.01 grid) would otherwise look moved by another path after every message.
 */
export function takeoverApplied(state, readBack) {
  state.lastApplied = readBack;
}

/**
 * Called with the target's current value when nothing from this binding moved
 * it. A change by any other path (mouse, keyboard, song load, another binding)
 * disengages, so the next hardware move has to pick the value up again.
 * Returns true when it disengaged.
 */
export function takeoverWatch(state, sw) {
  if (!state.engaged || state.lastApplied === null) return false;
  if (Math.abs(sw - state.lastApplied) > OUTSIDE_CHANGE) {
    takeoverReset(state);
    return true;
  }
  return false;
}

/** Not engaged again: device (re)connect, song load, mode or mix change, scope active again. */
export function takeoverReset(state) {
  state.engaged = false;
  state.lastHw = null;
  state.lastApplied = null;
}

// --- Buttons ---------------------------------------------------------------

/** Press or release for a button binding's message, or null when it is neither. */
export function pressOf(binding, event) {
  const type = binding.source?.type;
  if (type === "note") {
    if (event.type === "noteon") return "press";
    if (event.type === "noteoff") return "release";
    return null;
  }
  if (type === "cc" && event.type === "cc" && Number.isInteger(event.value)) {
    return event.value >= 64 ? "press" : "release";
  }
  return null;
}

export function createButton() {
  return { down: false, at: null, pendingUp: false, holdFired: false };
}

function actionFor(mode, edge) {
  switch (mode) {
    case "toggle-on-press":
    case "trigger":
      return edge === "press" ? "activate" : null;
    case "toggle-every":
      // Hardware that sends only presses, and latching hardware (127 on one
      // press, 0 on the next): every message is one activation. Reading
      // latching hardware as press and release would act once per two presses.
      return "activate";
    case "momentary":
      return edge === "press" ? "on" : "off";
    default:
      return null;
  }
}

/**
 * Feed one message to a button binding. Returns `{ action, flushAt }`:
 *   action   "activate" (toggle or fire, by target kind), "on", "off" or null
 *   flushAt  when set, call buttonFlush at this time: a release that came
 *            inside the debounce window waits for it to end rather than being
 *            lost, so a momentary hold is never left on.
 * A state change sooner than DEBOUNCE_MS after the last accepted one is a
 * bounce: a press is ignored (and cancels a waiting release), a release waits.
 */
export function buttonInput(binding, state, event, now) {
  const edge = pressOf(binding, event);
  const mode = binding.button?.mode;
  if (!edge || !BUTTON_MODES.includes(mode)) return { action: null };
  const bouncing = state.at !== null && now - state.at < DEBOUNCE_MS;
  if (edge === "press") {
    if (bouncing) {
      state.pendingUp = false;
      return { action: null };
    }
    state.down = true;
    state.at = now;
    state.pendingUp = false;
    state.holdFired = false;
    return { action: actionFor(mode, "press") };
  }
  if (bouncing) {
    state.pendingUp = true;
    return { action: null, flushAt: state.at + DEBOUNCE_MS };
  }
  state.down = false;
  state.at = now;
  state.pendingUp = false;
  return { action: actionFor(mode, "release") };
}

/** Apply a release that waited out the debounce window, if it is still waiting. */
export function buttonFlush(binding, state, now) {
  if (!state.pendingUp || state.at === null || now - state.at < DEBOUNCE_MS) return null;
  state.pendingUp = false;
  state.down = false;
  state.at = now;
  return actionFor(binding.button?.mode, "release");
}

/** True once per press, when the press has been held HOLD_MS. Phase 2 targets use it. */
export function buttonHoldDue(state, now) {
  if (!state.down || state.holdFired || state.at === null || now - state.at < HOLD_MS) return false;
  state.holdFired = true;
  return true;
}

/**
 * The fail-safe after lost messages (a source reported dropped input): a
 * momentary binding that is held is let go, so a lost release cannot leave a
 * lane muted. Returns "off" when it was held.
 */
export function releaseMomentary(binding, state) {
  if (binding.button?.mode !== "momentary" || !state.down) return null;
  state.down = false;
  state.pendingUp = false;
  return "off";
}

// --- Several bindings on one control ---------------------------------------

/**
 * Other bindings of the same device on the same message, scope and layer.
 * Allowed only by explicit choice in Learn ("Use for both"); the pane marks
 * them. The same message in another scope is not a conflict.
 */
export function sameControl(device, binding) {
  const key = bindingSourceKey(binding);
  const scope = binding.scope;
  const layer = binding.layer ?? "base";
  return (device?.bindings || []).filter(
    (b) => b !== binding && (binding.id == null || b.id !== binding.id) && b.scope === scope
      && (b.layer ?? "base") === layer && bindingSourceKey(b) === key,
  );
}

/** A channel as people read it: stored 0 to 15, shown 1 to 16. */
export function channelLabel(channel) {
  return String(Number(channel) + 1);
}
