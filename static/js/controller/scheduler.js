// When a value lands, and what goes back to the controller's lights (#1152).
// Pure, with the clock and timers injected; tests in
// tests/js/controller-scheduler.test.mjs.
//
// Coalescing (createCoalescer): a fader sweep sends hundreds of values a
// second, more than a frame can show. Per target, a value is applied at once
// when the target was last applied WINDOW_MS or more ago (leading edge);
// otherwise it waits, and a flush at the end of the window applies the last one
// (trailing edge). Any incoming event also flushes whatever is due. Relative
// steps waiting in one window add up rather than replace each other. Toggles
// and triggers never come here: each press is one action.
//
// Not requestAnimationFrame: rAF stops in a hidden tab or window, and people
// use a controller while StemDeck is in the background. The trailing flush is a
// setTimeout, which a hidden tab may clamp to 1 Hz; the next event flushes
// anyway, and the last value always lands (risk S8).
//
// Feedback (createFeedback): lights are derived from state, never from
// events. The hub reads each bound target's value and calls `update`; only a
// change is sent, at most once per WINDOW_MS per binding, and:
// - echo suppression: an input identical to what was sent to that device in
//   the last ECHO_MS is dropped once, so a device that echoes its input, or a
//   loopback cable chosen as input and output, cannot turn an LED message into
//   a press;
// - no feedback to the control that is moving: an absolute binding's light is
//   held for HOLD_MS after its last input, so a motor fader does not fight the
//   hand;
// - loop breaker: more than LOOP_LIMIT inputs in a second that match the
//   device's recent output (after echo suppression) switch its lights off.

export const WINDOW_MS = 16;
export const ECHO_MS = 60;
export const HOLD_MS = 150;
export const LOOP_WINDOW_MS = 1000;
export const LOOP_LIMIT = 20;

/**
 * clock: { now(), setTimer(fn, ms) -> handle, clearTimer(handle) }
 */
export function createCoalescer(clock, { windowMs = WINDOW_MS } = {}) {
  const slots = new Map(); // key -> { last, pending, timer }

  function slot(key) {
    let s = slots.get(key);
    if (!s) {
      s = { last: -Infinity, pending: null, timer: null };
      slots.set(key, s);
    }
    return s;
  }

  function run(key, s, now) {
    const p = s.pending;
    s.pending = null;
    if (s.timer !== null) {
      clock.clearTimer(s.timer);
      s.timer = null;
    }
    s.last = now;
    p.apply(p.value);
  }

  function schedule(key, s) {
    if (s.timer !== null) return;
    const wait = Math.max(0, s.last + windowMs - clock.now());
    s.timer = clock.setTimer(() => {
      s.timer = null;
      if (s.pending) run(key, s, clock.now());
    }, wait);
  }

  /** Apply `value` with `apply` now, or as the window's last value. */
  function absolute(key, value, apply) {
    const s = slot(key);
    const now = clock.now();
    s.pending = { value, apply };
    if (now - s.last >= windowMs) run(key, s, now);
    else schedule(key, s);
  }

  /** Apply a step now, or add it to the steps waiting in this window. */
  function relative(key, amount, apply) {
    const s = slot(key);
    const now = clock.now();
    const before = s.pending && s.pending.relative ? s.pending.value : 0;
    s.pending = { value: before + amount, apply, relative: true };
    if (now - s.last >= windowMs) run(key, s, now);
    else schedule(key, s);
  }

  /** Apply every value whose window has ended. Called on every incoming event. */
  function flushDue() {
    const now = clock.now();
    for (const [key, s] of slots) {
      if (s.pending && now - s.last >= windowMs) run(key, s, now);
    }
  }

  /** Forget a target's waiting value (its binding was removed, its scope closed). */
  function drop(key) {
    const s = slots.get(key);
    if (!s) return;
    if (s.timer !== null) clock.clearTimer(s.timer);
    slots.delete(key);
  }

  function clear() {
    for (const key of [...slots.keys()]) drop(key);
  }

  return { absolute, relative, flushDue, drop, clear };
}

const keyOf = (bytes) => Array.from(bytes).join(",");

/**
 * clock as above. send(deviceId, bytes) puts a message on the device's output.
 * onLoop(deviceId) is called once when the loop breaker trips.
 */
export function createFeedback(clock, send, { onLoop = () => {} } = {}) {
  const last = new Map(); // binding id -> { key, at, bytes, pending, timer }
  const sent = new Map(); // device id -> [{ key, at }]
  const suspects = new Map(); // device id -> [times]
  const inputAt = new Map(); // binding id -> time of the last input
  const off = new Set(); // device ids whose lights the loop breaker switched off

  function remember(deviceId, bytes, now) {
    const list = sent.get(deviceId) || [];
    list.push({ key: keyOf(bytes), at: now, absorbed: false });
    while (list.length && now - list[0].at > LOOP_WINDOW_MS) list.shift();
    sent.set(deviceId, list);
  }

  function emit(deviceId, bytes, now) {
    if (off.has(deviceId)) return;
    remember(deviceId, bytes, now);
    send(deviceId, bytes);
  }

  /**
   * The light a binding should show now. `moving` is true for an absolute
   * binding (its light is held while the hand is on it). Sends only a change,
   * at most once per window; a held or rate-limited change goes out when it
   * may, unless it changed again meanwhile.
   */
  function update(bindingId, deviceId, bytes, { moving = false } = {}) {
    // Lights off for this device: nothing is sent, and nothing is recorded as
    // shown, so turning them on again sends the real state.
    if (off.has(deviceId)) return false;
    const now = clock.now();
    const key = keyOf(bytes);
    let s = last.get(bindingId);
    if (!s) {
      s = { key: null, at: -Infinity, bytes: null, timer: null, deviceId };
      last.set(bindingId, s);
    }
    s.deviceId = deviceId;
    if (s.key === key) {
      if (s.timer !== null) {
        clock.clearTimer(s.timer);
        s.timer = null;
      }
      return false;
    }
    const heldUntil = moving ? (inputAt.get(bindingId) ?? -Infinity) + HOLD_MS : -Infinity;
    const due = Math.max(s.at + WINDOW_MS, heldUntil);
    if (now >= due) {
      if (s.timer !== null) {
        clock.clearTimer(s.timer);
        s.timer = null;
      }
      s.key = key;
      s.at = now;
      emit(deviceId, bytes, now);
      return true;
    }
    s.bytes = bytes;
    s.wantKey = key;
    if (s.timer === null) {
      s.timer = clock.setTimer(() => {
        s.timer = null;
        if (s.wantKey && s.wantKey !== s.key) {
          s.key = s.wantKey;
          s.at = clock.now();
          emit(s.deviceId, s.bytes, s.at);
        }
      }, due - now);
    }
    return false;
  }

  /** Record that a binding's control moved, for the motor-fader hold. */
  function noteInput(bindingId) {
    inputAt.set(bindingId, clock.now());
  }

  /**
   * Read one incoming message. Returns "echo" when it is a copy of what was
   * just sent (drop it), else "ok". Inputs that match recent output but are
   * too late to be an echo count toward the loop breaker.
   */
  function classifyInput(deviceId, bytes) {
    const now = clock.now();
    const list = sent.get(deviceId);
    if (!list || !list.length) return "ok";
    const key = keyOf(bytes);
    // Each message sent absorbs one identical input, once. It still counts as
    // recent output afterwards, so a device that sends back two copies, or
    // echoes slowly, is seen by the loop breaker.
    const echo = list.find((e) => e.key === key && !e.absorbed && now - e.at <= ECHO_MS);
    if (echo) {
      echo.absorbed = true;
      return "echo";
    }
    if (list.some((e) => e.key === key && now - e.at <= LOOP_WINDOW_MS)) {
      const times = (suspects.get(deviceId) || []).filter((t) => now - t <= LOOP_WINDOW_MS);
      times.push(now);
      suspects.set(deviceId, times);
      if (times.length > LOOP_LIMIT && !off.has(deviceId)) {
        off.add(deviceId);
        onLoop(deviceId);
      }
    }
    return "ok";
  }

  /** Send every light again: device connect, song load, mode or scope change. */
  function snapshot(deviceId = null) {
    for (const s of last.values()) {
      if (deviceId === null || s.deviceId === deviceId) {
        s.key = null;
        s.at = -Infinity;
      }
    }
  }

  /** Forget a binding (removed), so its next update is sent. */
  function forget(bindingId) {
    const s = last.get(bindingId);
    if (s?.timer != null) clock.clearTimer(s.timer);
    last.delete(bindingId);
    inputAt.delete(bindingId);
  }

  function lightsOff(deviceId) {
    return off.has(deviceId);
  }

  /** The person asked for lights again, or the device was plugged in again. */
  function resetLoop(deviceId) {
    off.delete(deviceId);
    suspects.delete(deviceId);
    sent.delete(deviceId);
    snapshot(deviceId);
  }

  return { update, noteInput, classifyInput, snapshot, forget, lightsOff, resetLoop };
}
