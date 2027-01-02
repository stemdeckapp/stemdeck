//! The real audio systems, through cpal: ASIO on Windows (#1450) and Core Audio
//! on macOS.
//!
//! Both open an input stream and an output stream. On ASIO the two are one
//! duplex stream of one driver, and a single driver callback runs the input side
//! and then the output side. On Core Audio they run on threads of their own, and
//! the ring in monitor.rs carries the sound across.
//!
//! The Core Audio side is experimental: nobody has measured it on a Mac yet. The
//! page has to say so, and must not choose it by itself.

#[cfg(windows)]
use std::cell::RefCell;
use std::sync::Arc;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{
    BufferSize, ErrorKind, FromSample, SampleFormat, SizedSample, SupportedBufferSize, I24,
};

use super::backend::{
    Backend, Callbacks, Device, DeviceList, InputFn, MakeCallbacks, OpenError, OutputFn, Stream,
    StreamConfig, StreamEvent,
};

type OnEvent = Arc<dyn Fn(StreamEvent) + Send + Sync>;

/// Frames handed over at once. The largest buffer the engine asks for is 512. A
/// driver that delivers more than this gets its block in parts, because the
/// audio threads must not allocate.
const SCRATCH: usize = 8192;

pub struct CpalBackend {
    host: cpal::Host,
    /// The drivers of the last listing. cpal can only find one by loading them
    /// all in turn, and a start must not touch the other interfaces.
    #[cfg(windows)]
    listed: RefCell<Vec<cpal::Device>>,
}

impl CpalBackend {
    /// Opens no device and loads no driver.
    pub fn new() -> Result<Self, String> {
        #[cfg(windows)]
        let id = cpal::HostId::Asio;
        #[cfg(target_os = "macos")]
        let id = cpal::HostId::CoreAudio;
        Ok(Self {
            host: cpal::host_from_id(id).map_err(|e| page_text(&e.to_string()))?,
            #[cfg(windows)]
            listed: RefCell::default(),
        })
    }

    /// The device with this id, and the rate it runs at now in Hz. The rate is 0
    /// when the device does not say.
    #[cfg(windows)]
    fn find(&self, id: &str) -> Result<(cpal::Device, u32), OpenError> {
        let listed = self.listed.borrow();
        let device = listed
            .iter()
            .find(|d| d.id().is_ok_and(|i| i.id() == id))
            .ok_or(OpenError::UnknownDevice)?;
        Ok((device.clone(), driver_rate(id)?))
    }

    #[cfg(target_os = "macos")]
    fn find(&self, id: &str) -> Result<(cpal::Device, u32), OpenError> {
        let device = self
            .host
            .devices()
            .map_err(|e| open_error(&e))?
            .find(|d| d.id().is_ok_and(|i| i.id() == id))
            .ok_or(OpenError::UnknownDevice)?;
        let rate = describe(&device).map_or(0, |d| d.sample_rate);
        Ok((device, rate))
    }
}

impl Backend for CpalBackend {
    fn kind(&self) -> &'static str {
        if cfg!(windows) {
            "asio"
        } else {
            "coreaudio"
        }
    }

    fn list(&self) -> Result<DeviceList, String> {
        // A driver that does not load is left out by cpal: its hardware is not
        // there, or another program holds it.
        let found: Vec<cpal::Device> = self
            .host
            .devices()
            .map_err(|e| page_text(&e.to_string()))?
            .collect();
        let devices = found.iter().filter_map(describe).collect();
        #[cfg(windows)]
        self.listed.replace(found);
        Ok(DeviceList {
            devices,
            same_device: cfg!(windows),
        })
    }

    fn open(
        &self,
        config: &StreamConfig,
        make: MakeCallbacks,
    ) -> Result<Box<dyn Stream>, OpenError> {
        let same = config.input_device == config.output_device;
        let (output, out_rate) = self.find(&config.output_device)?;
        let (input, in_rate) = if same {
            (output.clone(), out_rate)
        } else {
            self.find(&config.input_device)?
        };
        let of_input = input.default_input_config().map_err(|e| open_error(&e))?;
        let of_output = output.default_output_config().map_err(|e| open_error(&e))?;
        let (ins, outs) = (of_input.channels(), of_output.channels());
        // The engine checked them against the listing, which can be old.
        if config.in_channel >= u32::from(ins)
            || config.out_channels.iter().any(|c| *c >= u32::from(outs))
        {
            return Err(OpenError::Other(
                "the device has fewer channels than when it was listed".into(),
            ));
        }
        let rate = pick_rate(out_rate, in_rate, |rate| {
            let has = |mut ranges: cpal::SupportedInputConfigs| {
                ranges.any(|range| range.contains_rate(rate))
            };
            input.supported_input_configs().is_ok_and(has)
                && output
                    .supported_output_configs()
                    .is_ok_and(|mut ranges| ranges.any(|range| range.contains_rate(rate)))
        })
        .ok_or_else(|| {
            OpenError::Other("the input and the output have no sample rate in common".into())
        })?;

        // Every channel the device has is opened, as the measured spike did:
        // the ones not in use then get silence from here.
        let stream = |channels| cpal::StreamConfig {
            channels,
            sample_rate: rate,
            buffer_size: BufferSize::Fixed(config.frames),
        };
        let Callbacks {
            input: on_input,
            output: on_output,
            event,
        } = make(rate);
        // One device tells both of its streams about everything that happens to
        // it, so only one of them passes it on. That one is the output, which is
        // opened second: some drivers ask for a reset while they start, cpal
        // ignores that in the stream being started only, and the input would
        // report it as a lost device.
        let of_in = (!same).then(|| Arc::clone(&event));
        let channel = config.in_channel as usize;
        let to = config.out_channels.map(|c| c as usize);
        let input = match of_input.sample_format() {
            SampleFormat::I16 => build_input::<i16>(&input, stream(ins), channel, on_input, of_in),
            SampleFormat::I24 => build_input::<I24>(&input, stream(ins), channel, on_input, of_in),
            SampleFormat::I32 => build_input::<i32>(&input, stream(ins), channel, on_input, of_in),
            SampleFormat::F32 => build_input::<f32>(&input, stream(ins), channel, on_input, of_in),
            other => return Err(bad_format(other)),
        }
        .map_err(|e| open_error(&e))?;
        let event = Some(event);
        let output = match of_output.sample_format() {
            SampleFormat::I16 => build_output::<i16>(&output, stream(outs), to, on_output, event),
            SampleFormat::I24 => build_output::<I24>(&output, stream(outs), to, on_output, event),
            SampleFormat::I32 => build_output::<i32>(&output, stream(outs), to, on_output, event),
            SampleFormat::F32 => build_output::<f32>(&output, stream(outs), to, on_output, event),
            other => return Err(bad_format(other)),
        }
        .map_err(|e| open_error(&e))?;

        let streams = CpalStream { input, output };
        streams.input.play().map_err(|e| open_error(&e))?;
        streams.output.play().map_err(|e| open_error(&e))?;
        Ok(Box::new(streams))
    }
}

/// The input is dropped first. On ASIO the last of the two to go unloads the
/// driver, and the output fills its buffers with silence until then.
struct CpalStream {
    input: cpal::Stream,
    output: cpal::Stream,
}

impl Stream for CpalStream {}

impl Drop for CpalStream {
    fn drop(&mut self) {
        // On Core Audio a thread of cpal can hold the stream for a moment longer
        // than this. Pausing waits for the callback, so none runs after it.
        let _ = self.input.pause();
        let _ = self.output.pause();
    }
}

fn describe(device: &cpal::Device) -> Option<Device> {
    let id = device.id().ok()?.id().to_string();
    let input = device.default_input_config().ok();
    let output = device.default_output_config().ok();
    let any = output.as_ref().or(input.as_ref())?;
    let (min_frames, max_frames) = match *any.buffer_size() {
        SupportedBufferSize::Range { min, max } => (Some(min), Some(max)),
        SupportedBufferSize::Unknown => (None, None),
    };
    let name = device
        .description()
        .map_or_else(|_| id.clone(), |d| d.name().to_string());
    Some(Device {
        id,
        name,
        inputs: input.as_ref().map_or(0, |c| c.channels().into()),
        outputs: output.as_ref().map_or(0, |c| c.channels().into()),
        sample_rate: any.sample_rate(),
        min_frames,
        max_frames,
    })
}

/// One rate for both sides, since nothing here resamples: the rate they already
/// run at if they agree. Otherwise one of them has to change. The output's rate
/// goes first, because other programs are more likely to be playing than
/// recording.
fn pick_rate(output: u32, input: u32, both: impl Fn(u32) -> bool) -> Option<u32> {
    if output == input && output > 0 {
        return Some(output);
    }
    [output, input, 48_000, 44_100]
        .into_iter()
        .find(|&rate| rate > 0 && both(rate))
}

/// The rate the driver runs at now, which the user can have changed in its
/// control panel since the listing. Opening it at the old one would change it
/// back. This loads the one driver and unloads it again.
#[cfg(windows)]
fn driver_rate(name: &str) -> Result<u32, OpenError> {
    use asio_sys::{Asio, BufferPreference};

    let asio = Asio::new();
    // Reads the registry and loads nothing.
    if !asio.driver_names().iter().any(|n| n == name) {
        return Err(OpenError::UnknownDevice);
    }
    let driver = asio.load_driver(name).map_err(|e| {
        crate::shell_log(&format!("audio engine: {name} did not load: {e}"));
        load_error(&e)
    })?;
    let sizes = driver
        .buffersize_range()
        .map_err(|e| OpenError::Other(page_text(&e.to_string())))?;
    let (BufferPreference::Only(preferred)
    | BufferPreference::Preferred(preferred)
    | BufferPreference::Stepped { preferred, .. }) = sizes.preferred;
    if preferred as i32 <= 0 {
        // asio-sys panics on this while it opens the stream, with its own lock
        // held, and its clean-up would then panic again and end the process.
        return Err(OpenError::Other("the driver reports no buffer size".into()));
    }
    Ok(driver.sample_rate().map_or(0, |rate| rate.round() as u32))
}

/// ASIO has no answer that means "in use". A driver that is installed, loaded
/// for the listing and does not load now is most likely held by another program,
/// unless it says that its hardware is not there.
#[cfg(windows)]
fn load_error(error: &asio_sys::LoadDriverError) -> OpenError {
    use asio_sys::{AsioError, LoadDriverError};
    match error {
        LoadDriverError::InitializationFailed(AsioError::NoDrivers) => OpenError::UnknownDevice,
        LoadDriverError::InitializationFailed(AsioError::NoMemory) => {
            OpenError::Other(page_text(&error.to_string()))
        }
        _ => OpenError::Busy,
    }
}

fn open_error(error: &cpal::Error) -> OpenError {
    match error.kind() {
        ErrorKind::DeviceBusy => OpenError::Busy,
        ErrorKind::DeviceNotAvailable => OpenError::UnknownDevice,
        _ => OpenError::Other(page_text(&error.to_string())),
    }
}

fn bad_format(format: SampleFormat) -> OpenError {
    OpenError::Other(format!("the device's sample format {format} is not known"))
}

/// Text from cpal as the page may show it. StemDeck's own pages write "low
/// latency driver", never the trademark (NOTICE.md).
fn page_text(text: &str) -> String {
    text.replace("ASIO driver", "low latency driver")
        .replace("ASIO", "low latency driver")
}

fn stream_event(kind: ErrorKind) -> Option<StreamEvent> {
    match kind {
        ErrorKind::Xrun => Some(StreamEvent::Glitch),
        // The stream goes on after these two.
        ErrorKind::DeviceChanged | ErrorKind::RealtimeDenied => None,
        _ => Some(StreamEvent::Lost),
    }
}

/// `event`: where to pass it on, if anywhere. See `open`.
fn on_error(event: Option<OnEvent>) -> impl FnMut(cpal::Error) + Send + 'static {
    let mut told = false;
    move |error| {
        let (Some(event), Some(what)) = (&event, stream_event(error.kind())) else {
            return;
        };
        event(what);
        // Once: the sound is over, so writing a line can no longer disturb it.
        if what == StreamEvent::Lost && !std::mem::replace(&mut told, true) {
            crate::shell_log(&format!("audio engine: the stream ended: {error}"));
        }
    }
}

fn build_input<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    channel: usize,
    mut on_input: InputFn,
    event: Option<OnEvent>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let channels = usize::from(config.channels);
    let mut mono = vec![0.0; SCRATCH];
    device.build_input_stream(
        config,
        move |data: &[T], _: &_| take_channel(data, channels, channel, &mut mono, &mut on_input),
        on_error(event),
        None,
    )
}

fn build_output<T>(
    device: &cpal::Device,
    config: cpal::StreamConfig,
    to: [usize; 2],
    mut on_output: OutputFn,
    event: Option<OnEvent>,
) -> Result<cpal::Stream, cpal::Error>
where
    T: SizedSample + Send + FromSample<f32> + 'static,
{
    let channels = usize::from(config.channels);
    let mut mono = vec![0.0; SCRATCH];
    device.build_output_stream(
        config,
        move |data: &mut [T], _: &_| fill_channels(data, channels, to, &mut mono, &mut on_output),
        on_error(event),
        None,
    )
}

/// Hand one channel of an interleaved block to `on_input`.
fn take_channel<T>(
    data: &[T],
    channels: usize,
    channel: usize,
    mono: &mut [f32],
    on_input: &mut dyn FnMut(&[f32]),
) where
    T: Copy,
    f32: FromSample<T>,
{
    for part in data.chunks(mono.len() * channels) {
        let frames = part.len() / channels;
        for (sample, frame) in mono.iter_mut().zip(part.chunks_exact(channels)) {
            *sample = f32::from_sample_(frame[channel]);
        }
        on_input(&mono[..frames]);
    }
}

/// Fill an interleaved block: what `on_output` gives on the two channels of
/// `to`, silence on the others.
fn fill_channels<T>(
    data: &mut [T],
    channels: usize,
    to: [usize; 2],
    mono: &mut [f32],
    on_output: &mut dyn FnMut(&mut [f32]),
) where
    T: Copy + FromSample<f32>,
{
    let silence = T::from_sample_(0.0);
    for part in data.chunks_mut(mono.len() * channels) {
        let frames = part.len() / channels;
        on_output(&mut mono[..frames]);
        for (frame, sample) in part.chunks_exact_mut(channels).zip(mono.iter()) {
            frame.fill(silence);
            for channel in to {
                frame[channel] = T::from_sample_(*sample);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_chosen_input_channel_arrives_in_every_format() {
        fn check<T: Copy + FromSample<f32>>()
        where
            f32: FromSample<T>,
        {
            let data: Vec<T> = [0.9, 0.5, 0.9, -0.25, 0.9, 0.0]
                .into_iter()
                .map(T::from_sample_)
                .collect();
            let mut got = Vec::new();
            take_channel(&data, 2, 1, &mut [0.0; 8], &mut |b| {
                got.extend_from_slice(b)
            });
            assert_eq!(got.len(), 3);
            for (got, want) in got.iter().zip([0.5, -0.25, 0.0]) {
                assert!((got - want).abs() < 1e-4, "{got} for {want}");
            }
        }
        check::<i16>();
        check::<I24>();
        check::<i32>();
        check::<f32>();
    }

    #[test]
    fn only_the_two_chosen_outputs_get_sound() {
        // What a driver left in the buffer must not be played again.
        let mut data = [7_i32; 8];
        fill_channels(&mut data, 4, [1, 2], &mut [0.0; 8], &mut |b| {
            b.copy_from_slice(&[0.5, -0.5]);
        });
        let half = 1 << 30;
        assert_eq!(data, [0, half, half, 0, 0, -half, -half, 0]);

        let mut mono = [9.0_f32; 2];
        fill_channels(&mut mono, 1, [0, 0], &mut [0.0; 8], &mut |b| b.fill(0.25));
        assert_eq!(mono, [0.25; 2]);
    }

    #[test]
    fn a_block_larger_than_the_scratch_space_comes_in_parts_and_in_order() {
        let data: Vec<f32> = (0..10).flat_map(|i| [0.0, i as f32]).collect();
        let mut parts = Vec::new();
        take_channel(&data, 2, 1, &mut [0.0; 4], &mut |b| parts.push(b.to_vec()));
        assert_eq!(
            parts,
            [
                vec![0.0, 1.0, 2.0, 3.0],
                vec![4.0, 5.0, 6.0, 7.0],
                vec![8.0, 9.0]
            ]
        );

        let mut next = 0.0;
        let mut out = [0.0_f32; 10];
        fill_channels(&mut out, 1, [0, 0], &mut [0.0; 4], &mut |b| {
            for s in b {
                *s = next;
                next += 1.0;
            }
        });
        assert_eq!(out, std::array::from_fn(|i| i as f32));
    }

    #[test]
    fn devices_that_agree_keep_their_rate_and_others_get_a_common_one() {
        let none = |_| false;
        assert_eq!(pick_rate(96_000, 96_000, none), Some(96_000));
        assert_eq!(pick_rate(48_000, 44_100, |_| true), Some(48_000));
        assert_eq!(pick_rate(48_000, 44_100, |r| r == 44_100), Some(44_100));
        assert_eq!(pick_rate(96_000, 88_200, |r| r == 48_000), Some(48_000));
        assert_eq!(pick_rate(0, 0, |r| r == 44_100), Some(44_100), "not told");
        assert_eq!(pick_rate(48_000, 44_100, none), None);
    }

    #[test]
    fn a_dropout_does_not_end_the_run_and_a_reset_does() {
        assert_eq!(stream_event(ErrorKind::Xrun), Some(StreamEvent::Glitch));
        for kind in [
            ErrorKind::DeviceNotAvailable,
            ErrorKind::StreamInvalidated,
            ErrorKind::BackendError,
        ] {
            assert_eq!(stream_event(kind), Some(StreamEvent::Lost));
        }
        assert_eq!(stream_event(ErrorKind::RealtimeDenied), None);
    }

    #[test]
    fn what_the_page_may_show_never_has_the_trademark() {
        for (text, want) in [
            (
                "Stream reset was requested by the ASIO driver",
                "Stream reset was requested by the low latency driver",
            ),
            (
                "ASIO `loadDriver` function returned `false`",
                "low latency driver `loadDriver` function returned `false`",
            ),
        ] {
            assert_eq!(page_text(text), want);
        }
    }

    #[test]
    fn open_errors_say_busy_and_gone() {
        let error = |kind| open_error(&cpal::Error::new(kind));
        assert_eq!(error(ErrorKind::DeviceBusy), OpenError::Busy);
        assert_eq!(
            error(ErrorKind::DeviceNotAvailable),
            OpenError::UnknownDevice
        );
        assert!(matches!(
            error(ErrorKind::UnsupportedConfig),
            OpenError::Other(_)
        ));
    }

    #[cfg(windows)]
    #[test]
    fn a_driver_that_stopped_loading_is_busy_unless_its_hardware_is_gone() {
        use asio_sys::{AsioError, LoadDriverError};
        for (error, want) in [
            (LoadDriverError::LoadDriverFailed, OpenError::Busy),
            (
                LoadDriverError::InitializationFailed(AsioError::HardwareMalfunction),
                OpenError::Busy,
            ),
            (
                LoadDriverError::InitializationFailed(AsioError::NoDrivers),
                OpenError::UnknownDevice,
            ),
        ] {
            assert_eq!(load_error(&error), want, "{error}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_driver_that_is_not_installed_is_unknown() {
        assert_eq!(
            driver_rate("no driver has this name"),
            Err(OpenError::UnknownDevice)
        );
    }

    /// Loads every audio driver of this computer. Opens no stream, so nothing is
    /// played or recorded.
    #[test]
    #[ignore = "needs an audio interface; run by hand with --nocapture"]
    fn list_the_devices_of_this_computer() {
        let backend = CpalBackend::new().expect("the audio system");
        let list = backend.list().expect("a listing");
        for device in &list.devices {
            println!("{device:?}");
            #[cfg(windows)]
            println!("  rate now: {:?}", driver_rate(&device.id));
        }
        println!("same device: {}", list.same_device);
    }
}
