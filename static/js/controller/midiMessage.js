// One MIDI message's bytes as a normalized event (#1149).
//
// Pure, so every rule here is tested in Node (tests/js/controller-midi-message.test.mjs).
// Sources hand bytes to this module and never interpret them themselves; nothing
// past `parse` ever sees raw status bytes.
//
// A normalized event, as the rest of static/js/controller/ reads it:
//   { type, channel, number, value, bits }
//   type    "noteon" | "noteoff" | "cc" | "pitchbend" | "polyat" | "chanat" | "program"
//           (midiAssembler.js adds "cc14", "nrpn" and "rpn")
//   channel 0 to 15 everywhere in code and storage; shown as 1 to 16 only in the UI
//   number  note, CC or program number; null for pitch bend and channel pressure
//   value   0 to 127, or 0 to 16383 when bits is 14
//   bits    7 or 14
// The hub adds `device`, `port` and `t` (milliseconds, monotonic within a source).
//
// Phase 1 uses no system message at all. SysEx, MIDI clock, start, continue and
// stop, active sensing, reset, MTC quarter frame, song position, song select and
// tune request are all dropped: `parse` returns null for every status from 0xF0.

/** Bytes in a message with this status, or 0 when the status starts no message. */
export function messageLength(status) {
  if (!Number.isInteger(status) || status < 0x80 || status > 0xff) return 0;
  if (status < 0xf0) {
    const kind = status & 0xf0;
    return kind === 0xc0 || kind === 0xd0 ? 2 : 3;
  }
  switch (status) {
    case 0xf1: // MTC quarter frame
    case 0xf3: // song select
      return 2;
    case 0xf2: // song position
      return 3;
    case 0xf0: // SysEx: variable, ends at 0xF7
      return -1;
    default: // tune request, end of SysEx, real-time and undefined: status only
      return 1;
  }
}

/** True for 0xF8 to 0xFF, which may appear anywhere, even inside another message. */
export function isRealTime(status) {
  return status >= 0xf8 && status <= 0xff;
}

/** True for every status phase 1 drops at the source (section 6.3 of the plan). */
export function isSystem(status) {
  return status >= 0xf0 && status <= 0xff;
}

function isData(b) {
  return Number.isInteger(b) && b >= 0 && b < 0x80;
}

/**
 * One complete channel message as a normalized event, or null for anything
 * phase 1 does not use or that is malformed (wrong length, a data byte with the
 * high bit, no status).
 *
 * Note On with velocity 0 is a Note Off for that note, always. Nothing past
 * this function sees a "Note On, velocity 0" (risk S4 in the plan).
 */
export function parse(bytes) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length === 0) return null;
  const status = bytes[0];
  if (!Number.isInteger(status) || status < 0x80 || isSystem(status)) return null;
  const len = messageLength(status);
  if (bytes.length !== len) return null;
  for (let i = 1; i < len; i += 1) if (!isData(bytes[i])) return null;
  const channel = status & 0x0f;
  const d1 = bytes[1];
  const d2 = len === 3 ? bytes[2] : 0;
  switch (status & 0xf0) {
    case 0x80:
      return { type: "noteoff", channel, number: d1, value: d2, bits: 7 };
    case 0x90:
      return d2 === 0
        ? { type: "noteoff", channel, number: d1, value: 0, bits: 7 }
        : { type: "noteon", channel, number: d1, value: d2, bits: 7 };
    case 0xa0:
      return { type: "polyat", channel, number: d1, value: d2, bits: 7 };
    case 0xb0:
      return { type: "cc", channel, number: d1, value: d2, bits: 7 };
    case 0xc0:
      return { type: "program", channel, number: d1, value: d1, bits: 7 };
    case 0xd0:
      return { type: "chanat", channel, number: null, value: d1, bits: 7 };
    case 0xe0:
      return { type: "pitchbend", channel, number: null, value: d1 | (d2 << 7), bits: 14 };
    default:
      return null;
  }
}

/**
 * A parser for a source that hands over raw byte runs rather than one message
 * at a time. No source in StemDeck should deliver running status (Web MIDI
 * gives one message per event, WinMM expands it, midir's ALSA decoder has it
 * off and its CoreMIDI path drops status-less bytes), but a driver bug would
 * otherwise be silent, so this keeps a defensive path:
 *
 * - a data byte at the start of a message reuses the last channel status;
 * - real-time bytes (0xF8 to 0xFF) may appear anywhere, are dropped, and do
 *   not reset anything;
 * - any System Common status (0xF0 to 0xF7) clears running status; SysEx is
 *   skipped up to its 0xF7 or the next status byte;
 * - a data byte with no status to reuse is dropped.
 *
 * Keep one parser per port: running status belongs to one stream.
 */
export function createStreamParser() {
  let running = 0; // last channel status, 0 when none
  let pending = []; // bytes of the message being assembled
  let need = 0; // its full length
  let inSysex = false;

  function push(bytes) {
    const out = [];
    for (const b of bytes || []) {
      if (!Number.isInteger(b) || b < 0 || b > 0xff) continue;
      if (isRealTime(b)) continue;
      if (b >= 0x80) {
        pending = [];
        need = 0;
        if (b >= 0xf0) {
          running = 0;
          inSysex = b === 0xf0;
          // Other System Common messages are not used: their data bytes are
          // skipped as orphans, since running status is now cleared.
          continue;
        }
        inSysex = false;
        running = b;
        pending = [b];
        need = messageLength(b);
        continue;
      }
      if (inSysex) continue;
      if (pending.length === 0) {
        if (!running) continue;
        pending = [running];
        need = messageLength(running);
      }
      pending.push(b);
      if (pending.length === need) {
        const event = parse(pending);
        if (event) out.push(event);
        pending = [];
      }
    }
    return out;
  }

  function reset() {
    running = 0;
    pending = [];
    need = 0;
    inSysex = false;
  }

  return { push, reset };
}
