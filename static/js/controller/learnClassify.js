// What kind of control a Learn gesture came from (#1149). Pure; tests in
// tests/js/controller-learn-classify.test.mjs.
//
// The gesture window starts at the first event from an enabled device and ends
// GESTURE_QUIET_MS after the last one, or at GESTURE_MAX_MS (learn.js runs the
// clock). classifyGesture reads the events of one window:
//
// - NRPN or RPN data: absolute, 14-bit or 7-bit by whether a fine half came;
//   increment and decrement: relative.
// - Pitch bend: absolute, 14-bit.
// - CC n (0 to 31) together with CC n + 32: a 14-bit pair, absolute.
// - Note On and Off: a button. A release in the window means the hardware
//   sends press and release; none means it sends presses only, or latches.
// - A CC whose values are only 0 and 127: a button, by the same release rule.
//   A CC that sends 127 three times or more is a two's complement encoder
//   turned down, not a button pressed once.
// - A CC with both sides of 64, or a value of 64, moving in a monotonic run
//   across at least 4 distinct values: absolute.
// - A CC whose values all sit in one encoder window:
//     1 to 15      two's complement or sign and magnitude, turned up
//     65 to 79     offset 64 turned up, or sign and magnitude turned down
//     49 to 63     offset 64 turned down
//     113 to 127   two's complement turned down
//   When the window leaves more than one reading, and also when an absolute
//   knob moved only a little could have made the same values, the result asks
//   for the other direction ("Turn it the other way") and resolveDirection
//   decides from the second gesture. Values from two windows in one gesture
//   (turned both ways) decide at once.
// - Anything else: unclear, with what was received, so the person can pick.
//
// The prompt asks the person to move the control through a good part of its
// travel, in one direction: an absolute knob turned slowly near the centre
// (63, 64, 65) would otherwise look like an encoder.

export const GESTURE_QUIET_MS = 400;
export const GESTURE_MAX_MS = 2500;

const WINDOWS = {
  up1: { lo: 1, hi: 15, encodings: ["relative-twos", "relative-signmag"] },
  up65: { lo: 65, hi: 79, encodings: ["relative-offset64", "relative-signmag"] },
  down63: { lo: 49, hi: 63, encodings: ["relative-offset64"] },
  down127: { lo: 113, hi: 127, encodings: ["relative-twos"] },
};

/** The encoder window every value sits in, or null. */
function windowOf(values) {
  for (const [name, w] of Object.entries(WINDOWS)) {
    if (values.length && values.every((v) => v >= w.lo && v <= w.hi)) return name;
  }
  return null;
}

/** The longest strictly monotonic run's number of distinct values. */
function longestRun(values) {
  let best = values.length ? 1 : 0;
  let up = 1;
  let down = 1;
  for (let i = 1; i < values.length; i += 1) {
    up = values[i] > values[i - 1] ? up + 1 : 1;
    down = values[i] < values[i - 1] ? down + 1 : 1;
    best = Math.max(best, up, down);
  }
  return best;
}

/** True when the values are one clean run, as an absolute control gives. */
function cleanRun(values) {
  return values.length >= 4 && longestRun(values) === values.length;
}

function groupKey(e) {
  return `${e.type}:${e.channel}:${e.number}`;
}

function dominant(events) {
  const counts = new Map();
  for (const e of events) {
    const k = groupKey(e);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  let best = null;
  let bestCount = 0;
  for (const [k, c] of counts) {
    if (c > bestCount) {
      best = k;
      bestCount = c;
    }
  }
  return best ? events.filter((e) => groupKey(e) === best) : [];
}

function seenSummary(events) {
  const seen = new Map();
  for (const e of events) {
    const type = e.type === "noteon" || e.type === "noteoff" ? "note" : e.type;
    const k = `${type}:${e.channel}:${e.number}`;
    if (!seen.has(k)) seen.set(k, { type, channel: e.channel, number: e.number, count: 0 });
    seen.get(k).count += 1;
  }
  return [...seen.values()];
}

function ok(kind, source, extra = {}) {
  return { status: "ok", control: { kind, source, releaseSeen: false, ...extra } };
}

/**
 * Classify one gesture. Returns
 *   { status: "empty" }
 *   { status: "ok", control: { kind, source, releaseSeen } }
 *     kind "absolute" | "relative" | "button"; source as stored in a binding
 *   { status: "ask-direction", control, candidates, first }
 *     candidates: encodings (and "absolute") still possible; pass `first` and
 *     the second gesture's events to resolveDirection
 *   { status: "unclear", seen: [{ type, channel, number, count }] }
 */
export function classifyGesture(events) {
  const usable = (events || []).filter((e) => e && [
    "noteon", "noteoff", "cc", "cc14", "nrpn", "rpn", "pitchbend", "chanat", "polyat",
  ].includes(e.type));
  if (!usable.length) return { status: "empty" };

  const param = usable.filter((e) => e.type === "nrpn" || e.type === "rpn");
  if (param.length) {
    const run = dominant(param);
    const { type, channel, number } = run[0];
    if (run.some((e) => Number.isInteger(e.delta))) {
      return ok("relative", { type, channel, number, bits: 14, encoding: "relative-twos" });
    }
    const fine = run.some((e) => Number.isInteger(e.value) && (e.value & 127) !== 0);
    return ok("absolute", { type, channel, number, bits: fine ? 14 : 7, encoding: "absolute" });
  }

  const bends = usable.filter((e) => e.type === "pitchbend");
  const ccs = usable.filter((e) => e.type === "cc");
  const notes = usable.filter((e) => e.type === "noteon" || e.type === "noteoff");
  if (bends.length && bends.length >= ccs.length && bends.length >= notes.length) {
    return ok("absolute", { type: "pitchbend", channel: bends[0].channel, number: null, bits: 14, encoding: "absolute" });
  }

  // A 14-bit pair: both halves of one control seen on one channel.
  for (const e of ccs) {
    if (e.number < 32 && ccs.some((f) => f.channel === e.channel && f.number === e.number + 32)) {
      return ok("absolute", { type: "cc14", channel: e.channel, number: e.number, bits: 14, encoding: "absolute" });
    }
  }

  if (notes.length && notes.length >= ccs.length) {
    const run = dominant(notes.map((e) => ({ ...e, type: "note" })));
    const { channel, number } = run[0];
    const releaseSeen = notes.some((e) => e.number === number && e.channel === channel && e.type === "noteoff");
    return ok("button", { type: "note", channel, number, bits: 7, encoding: "button" }, { releaseSeen });
  }

  if (ccs.length) return classifyCc(dominant(ccs), usable);

  const other = dominant(usable.filter((e) => e.type === "chanat" || e.type === "polyat"));
  if (other.length >= 4) {
    const { type, channel, number } = other[0];
    return ok("absolute", { type, channel, number: type === "chanat" ? null : number, bits: 7, encoding: "absolute" });
  }
  return { status: "unclear", seen: seenSummary(usable) };
}

function classifyCc(run, all) {
  const { channel, number } = run[0];
  const values = run.map((e) => e.value);
  const distinct = new Set(values);
  const src = (encoding) => ({ type: "cc", channel, number, bits: 7, encoding });

  // Buttons: only 0 and 127.
  if ([...distinct].every((v) => v === 0 || v === 127)) {
    const only127 = distinct.size === 1 && distinct.has(127);
    if (only127 && values.length >= 3) return ok("relative", src("relative-twos"));
    let releaseSeen = false;
    for (let i = 1; i < values.length; i += 1) {
      if (values[i - 1] === 127 && values[i] === 0) releaseSeen = true;
    }
    return ok("button", src("button"), { releaseSeen });
  }

  // Turned both ways in one gesture: two windows that only one encoding
  // shares. Not for one clean run, which an absolute knob moved quickly
  // across the centre (62, 63, 65, 66) also gives.
  const lowWin = windowOf(values.filter((v) => v < 64));
  const highWin = windowOf(values.filter((v) => v > 64));
  if (lowWin && highWin && !distinct.has(64) && !cleanRun(values)) {
    const shared = WINDOWS[lowWin].encodings.filter((e) => WINDOWS[highWin].encodings.includes(e));
    if (shared.length === 1) return ok("relative", src(shared[0]));
  }

  const below = values.some((v) => v < 64);
  const above = values.some((v) => v > 64);
  if ((distinct.has(64) || (below && above)) && longestRun(values) >= 4) {
    return ok("absolute", src("absolute"));
  }

  const win = windowOf(values);
  if (win) {
    const encodings = WINDOWS[win].encodings;
    const candidates = cleanRun(values) ? ["absolute", ...encodings] : [...encodings];
    if (candidates.length === 1) return ok("relative", src(candidates[0]));
    return {
      status: "ask-direction",
      control: { kind: "relative", source: src(candidates.includes("relative-twos") ? "relative-twos" : candidates.find((c) => c !== "absolute")), releaseSeen: false },
      candidates,
      first: { channel, number, values, window: win },
    };
  }

  if (longestRun(values) >= 4 && distinct.size >= 4) return ok("absolute", src("absolute"));
  return { status: "unclear", seen: seenSummary(all) };
}

/**
 * Decide an "ask-direction" result from the second gesture (the control turned
 * the other way). `events` null or empty means the person skipped: two's
 * complement when it is still possible (the most common), else the first
 * remaining encoding, and the binding editor shows which.
 */
export function resolveDirection(asked, events) {
  const { first, candidates } = asked;
  const src = (encoding) => ({ type: "cc", channel: first.channel, number: first.number, bits: 7, encoding });
  const run = (events || []).filter((e) => e.type === "cc" && e.channel === first.channel && e.number === first.number);
  const encodings = candidates.filter((c) => c !== "absolute");
  if (!run.length) {
    return ok("relative", src(encodings.includes("relative-twos") ? "relative-twos" : encodings[0]));
  }
  const values = run.map((e) => e.value);

  // An absolute control turned back runs on from where it stopped, the other way.
  if (candidates.includes("absolute") && longestRun(values) >= Math.min(4, values.length)) {
    const last = first.values[first.values.length - 1];
    const wentUp = first.values[first.values.length - 1] > first.values[0];
    const back = wentUp ? values[values.length - 1] < values[0] : values[values.length - 1] > values[0];
    if (back && Math.abs(values[0] - last) <= 8 && values.length >= 2) return ok("absolute", src("absolute"));
  }

  const win = windowOf(values);
  if (win) {
    const shared = encodings.filter((e) => WINDOWS[win].encodings.includes(e));
    if (shared.length === 1) return ok("relative", src(shared[0]));
  }
  return { status: "unclear", seen: seenSummary(run) };
}

/**
 * The control a target accepts, or why not. `kinds` is the target's list:
 * "absolute", "relative", "toggle", "momentary", "trigger". Returns
 *   { ok: true, source, button, takeover }
 *   { ok: false, reason: "needsContinuous" | "needsEncoder" | "needsButton" }
 * Defaults: pickup for absolute controls (decision D6); for buttons,
 * toggle-on-press (or trigger) when the hardware sends a release, and
 * toggle-every when it does not.
 */
export function bindingFor(control, kinds) {
  const wants = new Set(kinds || []);
  const reason = wants.has("absolute") ? "needsContinuous"
    : wants.has("relative") ? "needsEncoder" : "needsButton";
  if (control.kind === "absolute") {
    if (!wants.has("absolute")) return { ok: false, reason };
    return { ok: true, source: { ...control.source }, button: null, takeover: "pickup" };
  }
  if (control.kind === "relative") {
    if (!wants.has("relative")) return { ok: false, reason };
    return { ok: true, source: { ...control.source }, button: null, takeover: null };
  }
  if (control.kind === "button") {
    const toggles = wants.has("toggle") || wants.has("momentary");
    if (!toggles && !wants.has("trigger")) return { ok: false, reason };
    let mode;
    if (!control.releaseSeen) mode = "toggle-every";
    else mode = wants.has("trigger") && !toggles ? "trigger" : "toggle-on-press";
    return { ok: true, source: { ...control.source }, button: { mode }, takeover: null };
  }
  return { ok: false, reason };
}
