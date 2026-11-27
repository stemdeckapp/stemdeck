// Messages that only mean something together: 14-bit CC pairs, NRPN and RPN
// (#1149). Pure; tests in tests/js/controller-assembler.test.mjs.
//
// Keep one assembler per input port: the state below belongs to one device.
// `push(event)` takes a normalized event from midiMessage.parse and returns the
// events it stands for, in order.
//
// 14-bit CC (MIDI 1.0): CC n in 0 to 31 is a most significant byte, CC n + 32
// its least significant byte. Per channel and n:
// - an MSB gives value = MSB << 7 and sets the stored LSB to 0, as the spec
//   says ("When an MSB is received, the receiver should set its concept of the
//   LSB to zero");
// - an LSB gives value = (MSB << 7) | LSB;
// - an LSB before any MSB on that channel and n is not emitted.
// Each half emits a `cc14` event numbered n, and the plain `cc` event as well, so
// a 7-bit binding on CC n keeps working and simply never sees n + 32.
//
// NRPN and RPN: CC 99 and 98 select an NRPN parameter (MSB, LSB), CC 101 and 100
// an RPN one; the last selected kind is current. From the first select seen on
// a channel, CC 6 and 38 (data entry MSB, LSB) and CC 96 and 97 (increment,
// decrement) on that channel are parameter data, not plain CCs, until RPN null
// (101 = 127 and 100 = 127). Without that, a device that uses NRPN would also
// fire a plain CC 6 binding (risk S12). The selects themselves are not emitted
// as plain CCs either: they choose a parameter, they are not a control.
//
// Data entry follows the 14-bit rule: CC 6 gives data << 7 with the LSB reset,
// CC 38 the combined value. A device that sends only CC 6 (7-bit NRPN) gives
// 0 to 16256 in steps of 128; bindings.js reads those with `bits: 7` as value >> 7.
// Increment and decrement give an event with `delta` +1 or -1 and value null.

const NRPN_MSB = 99;
const NRPN_LSB = 98;
const RPN_MSB = 101;
const RPN_LSB = 100;
const DATA_MSB = 6;
const DATA_LSB = 38;
const DATA_INC = 96;
const DATA_DEC = 97;

function freshChannel() {
  return {
    msb: new Array(32).fill(null), // last MSB per 14-bit pair, null before one is seen
    lsb: new Array(32).fill(0),
    paramMode: false, // NRPN or RPN selects seen and not ended by RPN null
    kind: null, // "nrpn" | "rpn"
    nrpn: [null, null], // MSB, LSB
    rpn: [null, null],
    dataMsb: null,
  };
}

export function createAssembler() {
  const channels = new Map();

  function state(ch) {
    let s = channels.get(ch);
    if (!s) {
      s = freshChannel();
      channels.set(ch, s);
    }
    return s;
  }

  function param(s) {
    const [hi, lo] = s.kind === "rpn" ? s.rpn : s.nrpn;
    return ((hi ?? 0) << 7) | (lo ?? 0);
  }

  function push(event) {
    if (!event || event.type !== "cc") return event ? [event] : [];
    const { channel, number: n, value: v } = event;
    const s = state(channel);

    if (n === NRPN_MSB || n === NRPN_LSB || n === RPN_MSB || n === RPN_LSB) {
      if (n === NRPN_MSB) s.nrpn[0] = v;
      else if (n === NRPN_LSB) s.nrpn[1] = v;
      else if (n === RPN_MSB) s.rpn[0] = v;
      else s.rpn[1] = v;
      s.kind = n === NRPN_MSB || n === NRPN_LSB ? "nrpn" : "rpn";
      s.dataMsb = null;
      if (s.rpn[0] === 127 && s.rpn[1] === 127) {
        // RPN null: no parameter is selected, CC 6, 38, 96, 97 are plain again.
        s.paramMode = false;
        s.kind = null;
        s.rpn = [null, null];
        s.nrpn = [null, null];
      } else {
        s.paramMode = true;
      }
      return [];
    }

    if (s.paramMode && (n === DATA_MSB || n === DATA_LSB || n === DATA_INC || n === DATA_DEC)) {
      const base = { type: s.kind, channel, number: param(s) };
      if (n === DATA_MSB) {
        s.dataMsb = v;
        return [{ ...base, value: v << 7, bits: 14 }];
      }
      if (n === DATA_LSB) {
        if (s.dataMsb === null) return [];
        return [{ ...base, value: (s.dataMsb << 7) | v, bits: 14 }];
      }
      return [{ ...base, value: null, bits: 14, delta: n === DATA_INC ? 1 : -1 }];
    }

    const out = [event];
    if (n < 32) {
      s.msb[n] = v;
      s.lsb[n] = 0;
      out.push({ type: "cc14", channel, number: n, value: v << 7, bits: 14 });
    } else if (n < 64) {
      const pair = n - 32;
      if (s.msb[pair] !== null) {
        s.lsb[pair] = v;
        out.push({ type: "cc14", channel, number: pair, value: (s.msb[pair] << 7) | v, bits: 14 });
      }
    }
    return out;
  }

  /** Forget everything, as after a reconnect: stale halves must not combine. */
  function reset() {
    channels.clear();
  }

  return { push, reset };
}
