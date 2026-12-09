//! What the bridge needs from a MIDI system, and midir behind it.
//!
//! The trait keeps the bridge's threads, sessions and shutdown testable
//! without hardware: the tests in mod.rs drive a `FakeBackend`.

use super::wire::PortList;

/// Called with the bytes of each message a backend receives, on the backend's
/// own thread. The bridge's sink never panics across this boundary.
pub type InputSink = Box<dyn FnMut(&[u8]) + Send + 'static>;

/// An open input. Dropping it closes the port. Dropping can block (midir's
/// ALSA backend joins its thread), so the bridge never drops one under its
/// lock or on a callback thread.
pub trait InputConn: Send {}

/// An open output.
pub trait OutputConn: Send {
    fn send(&mut self, msg: &[u8]) -> Result<(), String>;
}

// Linux without `linux-midi` has no backend that makes these.
#[cfg_attr(
    all(target_os = "linux", not(feature = "linux-midi")),
    allow(dead_code)
)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    /// Not in this enumeration (unplugged, or not an id the backend made).
    UnknownPort,
    /// Another program holds it: WinMM ports are exclusive on the classic
    /// Windows MIDI stack, so a DAW that has the device open keeps it.
    InUse,
    Other(String),
}

pub trait Backend: Send + Sync {
    /// "winmm", "coremidi" or "alsa".
    fn kind(&self) -> &'static str;
    fn list(&self) -> Result<PortList, String>;
    fn open_input(&self, port_id: &str, sink: InputSink) -> Result<Box<dyn InputConn>, OpenError>;
    fn open_output(&self, port_id: &str) -> Result<Box<dyn OutputConn>, OpenError>;
}

/// The backend name for this platform, also when it is not available.
pub const fn platform_kind() -> &'static str {
    if cfg!(windows) {
        "winmm"
    } else if cfg!(target_os = "macos") {
        "coremidi"
    } else {
        "alsa"
    }
}

#[cfg(any(not(target_os = "linux"), feature = "linux-midi"))]
pub use self::midir_backend::MidirBackend;

#[cfg(any(not(target_os = "linux"), feature = "linux-midi"))]
mod midir_backend {
    use super::{platform_kind, Backend, InputConn, InputSink, OpenError, OutputConn};
    use crate::midiio::wire::{PortInfo, PortList};
    use midir::{
        ConnectErrorKind, Ignore, MidiInput, MidiInputConnection, MidiOutput, MidiOutputConnection,
    };
    use std::sync::{Mutex, PoisonError};

    const CLIENT: &str = "StemDeck";

    /// Long-lived clients for listing ports, so ALSA does not open a sequencer
    /// client per poll. On macOS they are made on the main thread (see
    /// `make_backend` in mod.rs). Each connection gets a client of its own,
    /// because midir's `connect` consumes it.
    pub struct MidirBackend {
        lister_in: Mutex<MidiInput>,
        lister_out: Mutex<MidiOutput>,
    }

    impl MidirBackend {
        pub fn new() -> Result<Self, String> {
            let lister_in =
                MidiInput::new(CLIENT).map_err(|e| format!("MIDI input unavailable: {e}"))?;
            let lister_out =
                MidiOutput::new(CLIENT).map_err(|e| format!("MIDI output unavailable: {e}"))?;
            Ok(Self {
                lister_in: Mutex::new(lister_in),
                lister_out: Mutex::new(lister_out),
            })
        }
    }

    /// Held for its drop, which closes the port.
    struct Input {
        _connection: MidiInputConnection<()>,
    }
    impl InputConn for Input {}

    struct Output(MidiOutputConnection);
    impl OutputConn for Output {
        fn send(&mut self, msg: &[u8]) -> Result<(), String> {
            self.0.send(msg).map_err(|e| e.to_string())
        }
    }

    /// WinMM's refusal for a port another program holds, as midir words it
    /// (`backend/winmm/mod.rs`: "... port (MMSYSERR_ALLOCATED)"). Matched on
    /// that code alone, nothing broader.
    fn connect_error(kind: ConnectErrorKind) -> OpenError {
        match kind {
            ConnectErrorKind::InvalidPort => OpenError::UnknownPort,
            ConnectErrorKind::Other(msg) if msg.contains("(MMSYSERR_ALLOCATED)") => {
                OpenError::InUse
            }
            ConnectErrorKind::Other(msg) => OpenError::Other(msg.to_string()),
        }
    }

    impl Backend for MidirBackend {
        fn kind(&self) -> &'static str {
            platform_kind()
        }

        fn list(&self) -> Result<PortList, String> {
            let mut list = PortList::default();
            {
                let input = self
                    .lister_in
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                for port in input.ports() {
                    // A port that vanished between listing and naming is skipped;
                    // the next poll sees the list as it is.
                    if let Ok(name) = input.port_name(&port) {
                        list.inputs.push(PortInfo {
                            id: port.id(),
                            name,
                        });
                    }
                }
            }
            let output = self
                .lister_out
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            for port in output.ports() {
                if let Ok(name) = output.port_name(&port) {
                    list.outputs.push(PortInfo {
                        id: port.id(),
                        name,
                    });
                }
            }
            Ok(list)
        }

        fn open_input(
            &self,
            port_id: &str,
            mut sink: InputSink,
        ) -> Result<Box<dyn InputConn>, OpenError> {
            let mut input = MidiInput::new(CLIENT).map_err(|e| OpenError::Other(e.to_string()))?;
            // SysEx, clock and active sensing are not used, and clock alone is
            // 24 messages a beat.
            input.ignore(Ignore::All);
            let port = input
                .find_port_by_id(port_id)
                .ok_or(OpenError::UnknownPort)?;
            input
                .connect(&port, CLIENT, move |_stamp, bytes, _| sink(bytes), ())
                .map(|c| Box::new(Input { _connection: c }) as Box<dyn InputConn>)
                .map_err(|e| connect_error(e.kind()))
        }

        fn open_output(&self, port_id: &str) -> Result<Box<dyn OutputConn>, OpenError> {
            let output = MidiOutput::new(CLIENT).map_err(|e| OpenError::Other(e.to_string()))?;
            let port = output
                .find_port_by_id(port_id)
                .ok_or(OpenError::UnknownPort)?;
            output
                .connect(&port, CLIENT)
                .map(|c| Box::new(Output(c)) as Box<dyn OutputConn>)
                .map_err(|e| connect_error(e.kind()))
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn in_use_is_told_apart_from_other_errors() {
            assert_eq!(
                connect_error(ConnectErrorKind::Other(
                    "could not create Windows MM MIDI input port (MMSYSERR_ALLOCATED)"
                )),
                OpenError::InUse
            );
            assert_eq!(
                connect_error(ConnectErrorKind::InvalidPort),
                OpenError::UnknownPort
            );
            assert!(matches!(
                connect_error(ConnectErrorKind::Other("MMSYSERR_ALLOCATED_SOMETHING_ELSE")),
                OpenError::Other(_)
            ));
        }

        /// A local loop through a virtual port, on a machine with a MIDI
        /// system: macOS, or Linux with /dev/snd/seq and `--features
        /// linux-midi`. GitHub's Linux runners have no sequencer device and
        /// Windows has no virtual ports, so it is not run by default.
        #[cfg(unix)]
        #[test]
        #[ignore = "needs a MIDI system: CoreMIDI, or ALSA with /dev/snd/seq"]
        fn a_virtual_port_loops_back() {
            use midir::os::unix::VirtualOutput;
            use std::sync::mpsc;
            use std::time::Duration;

            let mut virt = MidiOutput::new("StemDeck test")
                .expect("MIDI output")
                .create_virtual("StemDeck loop")
                .map_err(|e| e.to_string())
                .expect("virtual port");
            std::thread::sleep(Duration::from_millis(200));
            let backend = MidirBackend::new().expect("backend");
            let list = backend.list().expect("list");
            let port = list
                .inputs
                .iter()
                .find(|p| p.name.contains("StemDeck loop"))
                .expect("the loop port is listed");
            let (tx, rx) = mpsc::channel::<Vec<u8>>();
            let _conn = backend
                .open_input(
                    &port.id,
                    Box::new(move |b: &[u8]| {
                        let _ = tx.send(b.to_vec());
                    }),
                )
                .expect("open");
            virt.send(&[0x90, 60, 100]).expect("send");
            let got = rx.recv_timeout(Duration::from_secs(2)).expect("received");
            assert_eq!(got, vec![0x90, 60, 100]);
        }
    }
}
