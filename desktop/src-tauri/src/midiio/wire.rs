//! Bytes on the way in and out, and the batches sent to the page. Pure.
//!
//! The bridge gives MIDI no meaning (static/js/controller/ does), but it does
//! refuse what is not a well-formed channel message, both ways:
//!
//! - In: only channel messages (status 0x80 to 0xEF) of the right length with
//!   data bytes below 0x80 are forwarded. SysEx, clock, active sensing and every
//!   other system message are not used, and midir is told to ignore the
//!   commonest ones already (`Ignore::All`).
//! - Out: the same, and nothing from 0xF0 up. SysEx can update firmware on some
//!   devices, and any script in the page can call app commands, so the bridge
//!   keeps the limit Web MIDI keeps without SysEx permission.
//!
//! Batches are JSON below [`BATCH_MAX_BYTES`], so Tauri always hands them to the
//! page through its direct `eval` path (under 8192 bytes, `ipc/channel.rs` in
//! tauri 2.11.0), never the slower fetch round trip.

use serde_json::{json, Value};

/// Tauri's direct path takes JSON strictly shorter than 8192 bytes; this keeps a
/// margin under it.
pub const BATCH_MAX_BYTES: usize = 8000;
/// Messages per batch at most, whatever their size.
pub const BATCH_MAX_MESSAGES: usize = 256;
/// Messages one `midi_io_send` call may carry.
pub const SEND_MAX_MESSAGES: usize = 256;
/// Longest port id accepted from the page.
pub const PORT_ID_MAX_BYTES: usize = 512;

/// Bytes in a channel message with this status, or None for anything else.
pub fn channel_message_len(status: u8) -> Option<usize> {
    match status & 0xF0 {
        0x80 | 0x90 | 0xA0 | 0xB0 | 0xE0 => Some(3),
        0xC0 | 0xD0 => Some(2),
        _ => None,
    }
}

/// True for one complete, well-formed channel message.
pub fn is_channel_message(bytes: &[u8]) -> bool {
    let Some((&status, data)) = bytes.split_first() else {
        return false;
    };
    channel_message_len(status) == Some(bytes.len()) && data.iter().all(|b| *b < 0x80)
}

/// Why a message the page asked to send was refused.
pub fn check_output(bytes: &[u8]) -> Result<(), &'static str> {
    let Some(&status) = bytes.first() else {
        return Err("empty message");
    };
    if status >= 0xF0 {
        return Err("system and SysEx messages are not sent");
    }
    if !is_channel_message(bytes) {
        return Err("not a well-formed channel message");
    }
    Ok(())
}

/// The channel messages in a buffer a backend handed over, in order. A
/// backend should give exactly one message per call, but a buffer that holds
/// several, or a broken one, must not be forwarded as one: each candidate is
/// cut at its status byte's length and dropped if malformed. Returns how many
/// bytes were dropped as well.
pub fn split_messages(bytes: &[u8], mut each: impl FnMut(&[u8])) -> usize {
    let mut dropped = 0;
    let mut i = 0;
    while i < bytes.len() {
        let status = bytes[i];
        match channel_message_len(status) {
            Some(len) if status >= 0x80 && i + len <= bytes.len() => {
                let msg = &bytes[i..i + len];
                if is_channel_message(msg) {
                    each(msg);
                    i += len;
                } else {
                    dropped += 1;
                    i += 1;
                }
            }
            _ => {
                dropped += 1;
                i += 1;
            }
        }
    }
    dropped
}

/// One received message as it waits for the page.
#[derive(Clone, Debug, PartialEq)]
pub struct Received {
    pub t_ms: f64,
    pub len: u8,
    pub bytes: [u8; 3],
}

impl Received {
    /// None for anything but a well-formed channel message.
    pub fn new(t_ms: f64, msg: &[u8]) -> Option<Self> {
        if !is_channel_message(msg) {
            return None;
        }
        let mut bytes = [0u8; 3];
        bytes[..msg.len()].copy_from_slice(msg);
        Some(Self {
            t_ms,
            len: msg.len() as u8,
            bytes,
        })
    }

    /// `t, b0, b1, b2` as the flat array holds them; b2 is -1 for a two-byte message.
    fn numbers(&self) -> [Value; 4] {
        let t = (self.t_ms * 1000.0).round() / 1000.0;
        let b2 = if self.len == 3 {
            i64::from(self.bytes[2])
        } else {
            -1
        };
        [
            json!(t),
            json!(i64::from(self.bytes[0])),
            json!(i64::from(self.bytes[1])),
            json!(b2),
        ]
    }
}

/// `{"k":"m","p":<port>,"d":[t,b0,b1,b2, ...]}` batches for one port's
/// messages, in order, each below BATCH_MAX_BYTES and BATCH_MAX_MESSAGES.
pub fn message_batches(port: &str, messages: &[Received]) -> Vec<Value> {
    let empty = json!({"k": "m", "p": port, "d": []});
    let base = serde_json::to_string(&empty).map(|s| s.len()).unwrap_or(0);
    let mut out = Vec::new();
    let mut data: Vec<Value> = Vec::new();
    let mut size = base;
    let mut count = 0;
    for m in messages {
        let nums = m.numbers();
        // The four numbers and the three commas between them; one more comma
        // before them when the batch already holds a message.
        let own: usize = nums
            .iter()
            .map(|n| serde_json::to_string(n).map(|s| s.len()).unwrap_or(24))
            .sum::<usize>()
            + 3;
        if count > 0 && (size + 1 + own > BATCH_MAX_BYTES || count >= BATCH_MAX_MESSAGES) {
            out.push(json!({"k": "m", "p": port, "d": std::mem::take(&mut data)}));
            size = base;
            count = 0;
        }
        size += own + usize::from(count > 0);
        data.extend(nums);
        count += 1;
    }
    if count > 0 {
        out.push(json!({"k": "m", "p": port, "d": data}));
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct PortInfo {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PortList {
    pub inputs: Vec<PortInfo>,
    pub outputs: Vec<PortInfo>,
}

impl PortList {
    pub fn has_input(&self, id: &str) -> bool {
        self.inputs.iter().any(|p| p.id == id)
    }
    pub fn has_output(&self, id: &str) -> bool {
        self.outputs.iter().any(|p| p.id == id)
    }
}

pub fn ports_batch(list: &PortList) -> Value {
    json!({"k": "ports", "inputs": list.inputs, "outputs": list.outputs})
}

/// A port that was open and is gone: `dir` "in" or "out", `reason` "gone" or "error".
pub fn closed_batch(port: &str, dir: &str, reason: &str) -> Value {
    json!({"k": "closed", "p": port, "dir": dir, "reason": reason})
}

/// Messages lost to a full queue since the last notice. The page lets go of
/// held (momentary) bindings on it, so a lost release cannot leave a lane muted.
pub fn dropped_batch(n: u64) -> Value {
    json!({"k": "dropped", "n": n})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lengths_by_status() {
        for s in [0x80u8, 0x90, 0xA0, 0xB0, 0xE0, 0x9F] {
            assert_eq!(channel_message_len(s), Some(3));
        }
        assert_eq!(channel_message_len(0xC0), Some(2));
        assert_eq!(channel_message_len(0xD5), Some(2));
        for s in [0x00u8, 0x7F, 0xF0, 0xF2, 0xF8, 0xFE, 0xFF] {
            assert_eq!(channel_message_len(s), None);
        }
    }

    #[test]
    fn channel_messages_are_validated() {
        assert!(is_channel_message(&[0x90, 60, 100]));
        assert!(is_channel_message(&[0xC0, 5]));
        assert!(!is_channel_message(&[0x90, 60]));
        assert!(!is_channel_message(&[0x90, 60, 100, 1]));
        assert!(!is_channel_message(&[0x90, 0x80, 100]));
        assert!(!is_channel_message(&[0x40, 1, 2]));
        assert!(!is_channel_message(&[0xF8]));
        assert!(!is_channel_message(&[]));
    }

    #[test]
    fn output_refuses_sysex_and_system_messages() {
        assert!(check_output(&[0xB0, 7, 127]).is_ok());
        assert!(check_output(&[0xF0, 0x7E, 0xF7]).is_err());
        assert!(check_output(&[0xF7]).is_err());
        assert!(check_output(&[0xFF]).is_err());
        assert!(check_output(&[0xF2, 1, 2]).is_err());
        assert!(check_output(&[]).is_err());
        assert!(check_output(&[0xB0, 7]).is_err());
        assert!(check_output(&[0xB0, 7, 200]).is_err());
    }

    #[test]
    fn split_keeps_good_messages_in_order_and_counts_the_rest() {
        let mut got: Vec<Vec<u8>> = Vec::new();
        let dropped = split_messages(
            &[0x90, 60, 100, 0xF8, 0xB0, 7, 1, 0x40, 0xC0, 3, 0x90, 1],
            |m| got.push(m.to_vec()),
        );
        assert_eq!(
            got,
            vec![vec![0x90, 60, 100], vec![0xB0, 7, 1], vec![0xC0, 3]]
        );
        assert_eq!(dropped, 4);
    }

    #[test]
    fn received_pads_to_three_bytes() {
        let r = Received::new(1.23456, &[0xC0, 5]).unwrap();
        let [t, b0, b1, b2] = r.numbers();
        assert_eq!(t, json!(1.235));
        assert_eq!((b0, b1, b2), (json!(0xC0), json!(5), json!(-1)));
        assert!(Received::new(0.0, &[0xF8]).is_none());
    }

    #[test]
    fn batches_stay_under_the_eval_threshold_and_split_in_order() {
        let port = "p".repeat(PORT_ID_MAX_BYTES);
        let msgs: Vec<Received> = (0..2000)
            .map(|i| {
                Received::new(
                    1_000_000.0 + f64::from(i) * 0.123,
                    &[0xB3, 7, (i % 128) as u8],
                )
                .unwrap()
            })
            .collect();
        let batches = message_batches(&port, &msgs);
        assert!(batches.len() > 1);
        let mut values: Vec<i64> = Vec::new();
        for b in &batches {
            let text = serde_json::to_string(b).unwrap();
            assert!(text.len() < 8192, "batch of {} bytes", text.len());
            assert!(text.len() <= BATCH_MAX_BYTES);
            let d = b["d"].as_array().unwrap();
            assert_eq!(d.len() % 4, 0);
            assert!(d.len() / 4 <= BATCH_MAX_MESSAGES);
            for chunk in d.chunks(4) {
                values.push(chunk[3].as_i64().unwrap());
            }
        }
        assert_eq!(values.len(), 2000, "nothing lost or doubled");
        assert!(values
            .iter()
            .enumerate()
            .all(|(i, v)| *v == (i % 128) as i64));
    }

    #[test]
    fn a_small_run_is_one_batch() {
        let msgs = vec![
            Received::new(1.0, &[0x90, 60, 100]).unwrap(),
            Received::new(2.0, &[0x80, 60, 0]).unwrap(),
        ];
        let b = message_batches("in-1", &msgs);
        assert_eq!(b.len(), 1);
        assert_eq!(
            b[0],
            json!({"k": "m", "p": "in-1", "d": [1.0, 144, 60, 100, 2.0, 128, 60, 0]})
        );
        assert!(message_batches("x", &[]).is_empty());
    }

    #[test]
    fn other_batches() {
        let list = PortList {
            inputs: vec![PortInfo {
                id: "a".into(),
                name: "nanoKONTROL2".into(),
            }],
            outputs: vec![],
        };
        assert_eq!(
            ports_batch(&list),
            json!({"k": "ports", "inputs": [{"id": "a", "name": "nanoKONTROL2"}], "outputs": []})
        );
        assert_eq!(closed_batch("a", "in", "gone")["reason"], "gone");
        assert_eq!(dropped_batch(12)["n"], 12);
    }
}
