//! What the engine needs from an audio system.
//!
//! The traits keep the engine's state machine, time limits and safety testable
//! without an audio device: the tests drive the fake in fake.rs. The real one is
//! device.rs. It is in macOS builds and in Windows builds with the `asio`
//! feature, which is when build.rs sets `native_audio`. In every other build
//! `platform_backend` answers `NO_BACKEND`.

use std::sync::Arc;

use serde::Serialize;

/// The reason `audio_engine_status` gives in a build with no backend.
pub const NO_BACKEND: &str = "no-backend";

/// One device (on Windows, one ASIO driver) as the page sees it.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// Opaque. The page hands it back in `audio_engine_start`.
    pub id: String,
    pub name: String,
    /// How many input and output channels it has. 0 for a device without.
    pub inputs: u32,
    pub outputs: u32,
    pub sample_rate: u32,
    /// The buffer range in frames, when the driver tells it.
    pub min_frames: Option<u32>,
    pub max_frames: Option<u32>,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceList {
    pub devices: Vec<Device>,
    /// The input and the output must be the same device: one ASIO driver is
    /// loaded at a time. On Core Audio they can differ.
    pub same_device: bool,
}

/// A checked request: both devices were in the last listing, the channels
/// exist and the buffer is an allowed size.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StreamConfig {
    pub input_device: String,
    pub output_device: String,
    /// Channels count from 0.
    pub in_channel: u32,
    /// The two output channels that both get the same signal. They can be one
    /// and the same channel.
    pub out_channels: [u32; 2],
    /// Frames to ask the driver for. What it delivers is counted, not assumed.
    pub frames: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(
    not(any(test, native_audio)),
    expect(dead_code, reason = "this build has no backend")
)]
pub enum StreamEvent {
    /// The driver reported a dropout.
    Glitch,
    /// The device is gone, or its stream cannot go on.
    Lost,
}

pub type InputFn = Box<dyn FnMut(&[f32]) + Send>;
pub type OutputFn = Box<dyn FnMut(&mut [f32]) + Send>;

/// What a backend calls from its audio threads. None of them panics out,
/// allocates, locks or waits, so each can be called from a driver's callback.
///
/// The two sides can run on two threads. Each side is called by one thread at
/// a time.
#[cfg_attr(
    not(any(test, native_audio)),
    expect(dead_code, reason = "this build has no backend")
)]
pub struct Callbacks {
    /// One block of the chosen input channel, as -1..1 samples.
    pub input: InputFn,
    /// Fill one block. The backend writes it to both output channels and
    /// silence to every other one.
    pub output: OutputFn,
    pub event: Arc<dyn Fn(StreamEvent) + Send + Sync>,
}

/// Makes the callbacks once the backend knows the sample rate the device runs
/// at, in Hz. A backend calls it before any audio flows.
pub type MakeCallbacks = Box<dyn FnOnce(u32) -> Callbacks + Send>;

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(
    not(any(test, native_audio)),
    expect(dead_code, reason = "this build has no backend")
)]
pub enum OpenError {
    /// Gone since the listing.
    UnknownDevice,
    /// Another program holds it.
    Busy,
    Other(String),
}

/// A running stream. Dropping it stops the audio and releases the device; no
/// callback runs after the drop returns. Dropping can block, so only the
/// driver thread does it (driver.rs).
pub trait Stream {}

/// Lives on the driver thread from its making to its drop, so nothing here has
/// to be `Send`: ASIO drivers and cpal streams are not assumed to be.
pub trait Backend {
    /// "asio" or "coreaudio".
    fn kind(&self) -> &'static str;
    /// Never called while a stream is open: listing ASIO drivers loads each
    /// one, which would take the running one away.
    fn list(&self) -> Result<DeviceList, String>;
    /// Open and start. At most one stream is open at a time.
    fn open(
        &self,
        config: &StreamConfig,
        make: MakeCallbacks,
    ) -> Result<Box<dyn Stream>, OpenError>;
}

/// Make this platform's backend. Called on the driver thread.
pub fn platform_backend() -> Result<Box<dyn Backend>, String> {
    #[cfg(native_audio)]
    {
        Ok(Box::new(super::device::CpalBackend::new()?))
    }
    #[cfg(not(native_audio))]
    {
        Err(NO_BACKEND.to_string())
    }
}
