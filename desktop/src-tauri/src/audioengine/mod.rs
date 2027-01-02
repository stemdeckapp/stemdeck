//! Audio outside the web view: one input channel straight to an output, with a
//! small and known buffer (#1449, part of #1424).
//!
//! The web view's own path takes about 268 ms from playing a note to hearing
//! it, and nothing in it can be set lower. This engine carries only the "Hear
//! myself" signal. The backing track, the recorded take and its calibration
//! stay in the web view. Pedals do too: with one active on the armed track the
//! page keeps its own monitor and does not start this one.
//!
//! macOS builds have a backend, and Windows builds made with the `asio` feature
//! (Cargo.toml). Every other build answers `available: false` with the error
//! `no-backend`. The engine is off at every launch and stays off until the page
//! starts it. It writes no files, apart from lines in setup.log.
//!
//! # The contract with the page
//!
//! Every command is async and rejects with a string: one of the codes below, or
//! `backend: <text from the driver>`.
//!
//! | Command | Arguments | Answer |
//! |---|---|---|
//! | `audio_engine_status` | none | `{available, backend, error, running, buffers}` |
//! | `audio_engine_subscribe` | `channel` | the session id, a number |
//! | `audio_engine_list` | `session` | `{devices, sameDevice}` |
//! | `audio_engine_start` | `session, request` | `{run, sampleRate, inputFrames, outputFrames}` |
//! | `audio_engine_stop` | `session` | nothing |
//! | `audio_engine_measure` | `session, request` | see `Measured` |
//!
//! `request` is `{inputDevice, outputDevice, inChannel, outLeft, outRight,
//! frames, gain}`. Channels count from 0. `frames` is one of `buffers` from the
//! status. `gain` is 0 to 4, and 1 when left out; `measure` does not use it. An
//! unknown field is an error.
//!
//! `available` is false with the error `driver-timeout` while a driver hangs,
//! and true again once it answers.
//!
//! `backend` is "asio" on Windows and "coreaudio" on macOS. "coreaudio" is
//! experimental: nobody has measured it on a Mac, so the page labels it and
//! leaves it off until the user turns it on. The label goes once `measure` on a
//! Mac with an audio interface gives a median of at most 20 ms at 128 frames
//! and 12 ms at 64, without crackle and with the backing track heard at the
//! same time (#1453). "asio" takes the whole interface
//! while it runs, and it is a code, not a word for the page to show: StemDeck
//! writes "low latency driver" (NOTICE.md). `available` with an empty list means
//! that no driver is installed, or none that loads.
//!
//! The order is: status, subscribe, list, start. `start` takes only a device of
//! the last `list`. When `sameDevice` is true, both device ids must be equal.
//!
//! `start` answers after audio has flowed both ways, not when the driver said
//! yes. Only then may the page mute its own monitor. `inputFrames` and
//! `outputFrames` are counted from the blocks the driver delivered and can
//! differ from what was asked. They are not the delay: the spike measured 15 ms
//! at 128 frames and 44.1 kHz, where the two buffers alone make 5.8 ms. The
//! delay is what `audio_engine_measure` says.
//!
//! Messages on the channel, each with the `run` it is about:
//!
//! - `{k: "status", run, sampleRate, inputFrames, outputFrames, queuedFrames,
//!   inputPeak, underruns, droppedFrames, glitches, invalidBlocks,
//!   limitedBlocks}`, once a second. The peak and the frames are of that
//!   second, the counts are since the start. `queuedFrames` is what waits
//!   between the two sides and adds to the delay.
//! - `{k: "stopped", run, reason}`, once for every run that `start` answered,
//!   however it ended, as long as the session that started it lasts. This is when the page brings its own monitor back. It
//!   can arrive before the answer of `start` does, since the two travel
//!   separately: keep the run number and compare.
//!
//! Reasons: `requested`, `closing`, `sleep`, `device-lost`, `no-audio` (the
//! driver stopped calling), `feedback`, `internal`. After `feedback` the page
//! must not turn its own monitor on by itself, which would howl again. A run
//! that `stop` ends says `device-lost` or `feedback` all the same when that is
//! what happened to it first.
//!
//! `measure` needs a cable from the output to the input, plays clicks for about
//! five seconds and sends no messages. `stop` ends it, and it then rejects with
//! the reason. `medianMs`, `minMs` and `maxMs` are null when no click was heard.
//! The time is the delay of the monitor without `queuedFrames`; measure.rs says
//! what is in it.
//!
//! # Sessions
//!
//! As in the MIDI bridge (midiio/mod.rs): the page is a remote origin to Tauri
//! and cannot `listen`, so it hands over a channel, and gets a session id for
//! it. A new session ends what the last one ran, and a stale id is refused. In
//! addition every page load ends the session (`page_left`), so a reload cannot
//! leave a microphone open to the loudspeakers with no switch to turn it off.
//!
//! # Threads
//!
//! - The driver thread (driver.rs) makes every call to the audio driver, one at
//!   a time. Callers wait for it with a time limit.
//! - The driver's own threads run the callbacks. They touch atomics only.
//! - A watch thread per run looks at those atomics ten times a second, ends the
//!   run when something is wrong, and sends the status.
//!
//! The state lock is held for moments, never across a driver call, so the main
//! thread can take it in `page_left` and `window_closing`.

mod backend;
#[cfg(native_audio)]
mod device;
mod driver;
mod guard;
mod measure;
mod monitor;
mod power;
mod ring;
mod shared;

#[cfg(test)]
mod fake;
#[cfg(test)]
mod tests;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Once, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use backend::{Backend, DeviceList, MakeCallbacks, OpenError, StreamConfig, NO_BACKEND};
use driver::{CallError, Driver};
use measure::Probe;
use power::SleepDetector;
use shared::Shared;

pub const ERR_UNAVAILABLE: &str = "unavailable";
pub const ERR_CLOSED: &str = "closed";
pub const ERR_STALE: &str = "stale-session";
/// A second start, or a measure, while one is running. Stop it first.
pub const ERR_RUNNING: &str = "already-running";
/// Not in the last listing, or gone since.
pub const ERR_UNKNOWN_DEVICE: &str = "unknown-device";
pub const ERR_SAME_DEVICE: &str = "same-device-only";
pub const ERR_BAD_CHANNEL: &str = "bad-channel";
pub const ERR_BAD_BUFFER: &str = "bad-buffer";
pub const ERR_BAD_GAIN: &str = "bad-gain";
/// Another program holds the device.
pub const ERR_BUSY: &str = "device-busy";
/// The driver did not answer in time. Later calls get this at once until it
/// does, which may take a restart of StemDeck.
pub const ERR_DRIVER_TIMEOUT: &str = "driver-timeout";

const REQUESTED: &str = "requested";
const CLOSING: &str = "closing";
const PAGE_GONE: &str = "page-gone";
const SLEEP: &str = "sleep";
const LOST: &str = "device-lost";
const NO_AUDIO: &str = "no-audio";
const FEEDBACK: &str = "feedback";
const INTERNAL: &str = "internal";
/// `start` or `measure` did not get going; the command says why.
const FAILED: &str = "failed";

/// The sizes a page may ask for. 32 is not one: nothing below 64 has been
/// measured.
const BUFFERS: [u32; 4] = [64, 128, 256, 512];
/// +12 dB. The limiter is behind it.
const MAX_GAIN: f32 = 4.0;
const DEVICE_ID_MAX_BYTES: usize = 1024;

/// How long the exit path waits for the device to be released.
const EXIT_WAIT: Duration = Duration::from_secs(1);
/// Windows allows about two seconds between its suspend notice and the sleep,
/// and macOS 30.
const SUSPEND_WAIT: Duration = Duration::from_millis(1500);
const POLL: Duration = Duration::from_millis(5);

/// Every wait of the engine, so the tests can shorten them.
#[derive(Clone, Debug)]
struct Limits {
    make: Duration,
    /// Listing ASIO drivers loads each one in turn.
    list: Duration,
    open: Duration,
    close: Duration,
    /// The longest wait for the fade out. It takes 10 ms, the block being
    /// played and two silent ones: under 50 ms at 512 frames and 44.1 kHz.
    fade: Duration,
    /// From the opened stream to audio both ways.
    first_audio: Duration,
    /// A side that is not called for this long has stopped.
    stall: Duration,
    tick: Duration,
    status: Duration,
    /// Measuring: hearing the silence, waiting for a click, the gap after it.
    listen: Duration,
    click: Duration,
    gap: Duration,
    clicks: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            make: Duration::from_secs(5),
            list: Duration::from_secs(15),
            open: Duration::from_secs(8),
            close: Duration::from_secs(4),
            fade: Duration::from_millis(100),
            first_audio: Duration::from_secs(3),
            stall: Duration::from_secs(2),
            tick: Duration::from_millis(100),
            status: Duration::from_secs(1),
            listen: Duration::from_millis(600),
            click: Duration::from_millis(700),
            gap: Duration::from_millis(400),
            clicks: 10,
        }
    }
}

/// Delivers one message to the page.
type SendFn = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub available: bool,
    /// "asio" or "coreaudio", null without one.
    pub backend: Option<&'static str>,
    /// Why it is not available: "no-backend" when this build has none.
    pub error: Option<String>,
    pub running: bool,
    pub buffers: [u32; 4],
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub input_device: String,
    pub output_device: String,
    pub in_channel: u32,
    pub out_left: u32,
    pub out_right: u32,
    pub frames: u32,
    pub gain: Option<f32>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub run: u64,
    pub sample_rate: u32,
    pub input_frames: u32,
    pub output_frames: u32,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Measured {
    pub sample_rate: u32,
    pub input_frames: u32,
    pub output_frames: u32,
    pub clicks: u32,
    pub heard: u32,
    pub median_ms: Option<f64>,
    pub min_ms: Option<f64>,
    pub max_ms: Option<f64>,
    /// The loudest input while the clicks played, 0 to 1.
    pub input_peak: f32,
    pub glitches: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Monitor,
    Measure,
}

struct Run {
    id: u64,
    session: u64,
    kind: Kind,
    shared: Arc<Shared>,
    /// `start` has answered, so the page is owed a "stopped". Written under the
    /// state lock.
    announced: AtomicBool,
    /// Set once, under the state lock, when the run is taken out of the state.
    ended: OnceLock<&'static str>,
}

enum Slot {
    NotStarted,
    Ready(Arc<Driver>),
    Failed(String),
}

struct Inner {
    slot: Slot,
    session: u64,
    send: Option<SendFn>,
    devices: DeviceList,
    run: Option<Arc<Run>>,
    runs: u64,
    closed: bool,
}

pub struct Engine {
    inner: Mutex<Inner>,
    /// Held while the backend is made, so there is never a second one.
    making: Mutex<()>,
    suspend_watch: Once,
    limits: Limits,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new(Limits::default())
    }
}

/// Check a request against the last listing. Pure, so every refusal is tested.
fn check(devices: &DeviceList, request: &Request) -> Result<StreamConfig, String> {
    let find = |id: &str| {
        devices
            .devices
            .iter()
            .find(|d| id.len() <= DEVICE_ID_MAX_BYTES && d.id == id)
            .ok_or(ERR_UNKNOWN_DEVICE)
    };
    let input = find(&request.input_device)?;
    let output = find(&request.output_device)?;
    if devices.same_device && input.id != output.id {
        return Err(ERR_SAME_DEVICE.to_string());
    }
    if request.in_channel >= input.inputs
        || request.out_left >= output.outputs
        || request.out_right >= output.outputs
    {
        return Err(ERR_BAD_CHANNEL.to_string());
    }
    let fits = |d: &backend::Device| {
        d.min_frames.is_none_or(|min| request.frames >= min)
            && d.max_frames.is_none_or(|max| request.frames <= max)
    };
    if !BUFFERS.contains(&request.frames) || !fits(input) || !fits(output) {
        return Err(ERR_BAD_BUFFER.to_string());
    }
    Ok(StreamConfig {
        input_device: input.id.clone(),
        output_device: output.id.clone(),
        in_channel: request.in_channel,
        out_channels: [request.out_left, request.out_right],
        frames: request.frames,
    })
}

fn call_error(e: CallError) -> String {
    match e {
        CallError::TimedOut => ERR_DRIVER_TIMEOUT.to_string(),
        CallError::Failed => "backend: the call to the audio driver failed".to_string(),
    }
}

/// What the callbacks found wrong, if anything. Feedback comes first: after any
/// other reason the page turns its own monitor on.
fn trouble(shared: &Shared) -> Option<&'static str> {
    if shared.feedback.load(Ordering::Relaxed) {
        Some(FEEDBACK)
    } else if shared.is_lost() {
        Some(LOST)
    } else if shared.has_panicked() {
        Some(INTERNAL)
    } else {
        None
    }
}

/// Why a run ended, when the caller had `reason` to end it. What the callbacks
/// found may be too new for the watch thread to have seen. It counts all the
/// same: a page that is told "requested" after feedback turns its own monitor on.
///
/// A device that goes away around a sleep is still a sleep.
fn ended_by(shared: &Shared, reason: &'static str) -> &'static str {
    match (reason, trouble(shared)) {
        (REQUESTED, Some(found)) => found,
        (SLEEP, Some(FEEDBACK)) => FEEDBACK,
        _ => reason,
    }
}

/// Fade out, and wait until the driver has played it.
fn silence(shared: &Shared, wait: Duration) {
    shared.mute();
    let deadline = Instant::now() + wait;
    while shared.blocks().1 > 0
        && !shared.is_lost()
        && !shared.is_silent()
        && Instant::now() < deadline
    {
        std::thread::sleep(Duration::from_millis(1));
    }
}

impl Engine {
    fn new(limits: Limits) -> Self {
        Self {
            inner: Mutex::new(Inner {
                slot: Slot::NotStarted,
                session: 0,
                send: None,
                devices: DeviceList::default(),
                run: None,
                runs: 0,
                closed: false,
            }),
            making: Mutex::new(()),
            suspend_watch: Once::new(),
            limits,
        }
    }

    /// Every update to `Inner` is a single step, so a panic elsewhere while the
    /// lock was held cannot have left it half-updated (as midiio).
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn status(&self) -> Status {
        let inner = self.lock();
        let (backend, error) = match &inner.slot {
            Slot::NotStarted => (None, Some("not started".to_string())),
            Slot::Failed(e) => (None, Some(e.clone())),
            Slot::Ready(d) if d.is_hung() => (Some(d.kind()), Some(ERR_DRIVER_TIMEOUT.to_string())),
            Slot::Ready(d) => (Some(d.kind()), None),
        };
        Status {
            available: error.is_none(),
            backend,
            error,
            running: inner.run.is_some(),
            buffers: BUFFERS,
        }
    }

    /// Make the backend on first use; nothing starts before the page asks. The
    /// first answer stands until StemDeck restarts.
    fn init_backend(
        &self,
        make: impl FnOnce() -> Result<Box<dyn Backend>, String> + Send + 'static,
    ) -> Status {
        {
            let _making = self.making.lock().unwrap_or_else(PoisonError::into_inner);
            let wanted = {
                let inner = self.lock();
                matches!(inner.slot, Slot::NotStarted) && !inner.closed
            };
            if wanted {
                let made = Driver::start(make, self.limits.make);
                self.lock().slot = match made {
                    Ok(driver) => Slot::Ready(Arc::new(driver)),
                    Err(e) => {
                        if e != NO_BACKEND {
                            crate::shell_log(&format!("audio engine: unavailable: {e}"));
                        }
                        Slot::Failed(e)
                    }
                };
            }
        }
        self.status()
    }

    /// Start a new session that hears about runs through `send`, and end what
    /// the last one ran.
    fn subscribe(&self, send: SendFn) -> Result<u64, String> {
        let (session, old) = {
            let mut inner = self.lock();
            if inner.closed {
                return Err(ERR_CLOSED.to_string());
            }
            if !matches!(inner.slot, Slot::Ready(_)) {
                return Err(ERR_UNAVAILABLE.to_string());
            }
            inner.session += 1;
            inner.send = Some(send);
            (inner.session, inner.run.as_ref().map(|r| r.id))
        };
        if let Some(run) = old {
            // A driver that hangs here answers the new page's next call.
            let _ = self.end(run, PAGE_GONE, self.limits.close);
        }
        Ok(session)
    }

    /// The driver for a call in `session`, refusing a stale one.
    fn driver_for(inner: &Inner, session: u64) -> Result<Arc<Driver>, String> {
        if inner.closed {
            return Err(ERR_CLOSED.to_string());
        }
        if session != inner.session || inner.send.is_none() {
            return Err(ERR_STALE.to_string());
        }
        match &inner.slot {
            Slot::Ready(driver) => Ok(Arc::clone(driver)),
            _ => Err(ERR_UNAVAILABLE.to_string()),
        }
    }

    /// The devices, asked anew. While a stream is open it is the last listing:
    /// asking would take the running device away (backend.rs).
    fn list(&self, session: u64) -> Result<DeviceList, String> {
        let driver = Self::driver_for(&self.lock(), session)?;
        let listed = driver
            .call(
                self.limits.list,
                |side| side.stream.is_none().then(|| side.backend.list()),
                |_| {},
            )
            .map_err(call_error)?;
        let mut inner = self.lock();
        if let Some(list) = listed {
            inner.devices = list.map_err(|e| format!("backend: {e}"))?;
        }
        Ok(inner.devices.clone())
    }

    /// Take the one place for a run, or say why not.
    fn begin(
        self: &Arc<Self>,
        session: u64,
        kind: Kind,
        request: &Request,
    ) -> Result<(Arc<Driver>, Arc<Run>, StreamConfig), String> {
        self.watch_suspend();
        let mut inner = self.lock();
        let driver = Self::driver_for(&inner, session)?;
        if inner.run.is_some() {
            return Err(ERR_RUNNING.to_string());
        }
        let config = check(&inner.devices, request)?;
        if driver.is_hung() {
            return Err(ERR_DRIVER_TIMEOUT.to_string());
        }
        inner.runs += 1;
        let run = Arc::new(Run {
            id: inner.runs,
            session,
            kind,
            shared: Arc::new(Shared::default()),
            announced: AtomicBool::new(false),
            ended: OnceLock::new(),
        });
        inner.run = Some(Arc::clone(&run));
        Ok((driver, run, config))
    }

    /// Open the device for `run`, wait until audio flows both ways and start
    /// the watch. On an error the run is over and the device released.
    fn open(
        self: &Arc<Self>,
        driver: &Driver,
        run: &Arc<Run>,
        config: StreamConfig,
        make: MakeCallbacks,
    ) -> Result<(u32, u32), String> {
        let id = run.id;
        let opened = driver.call(
            self.limits.open,
            move |side| {
                side.stream = None;
                side.stream = Some((id, side.backend.open(&config, make)?));
                Ok(())
            },
            move |side| side.close(id),
        );
        let failed = match opened {
            Ok(Ok(())) => None,
            Ok(Err(OpenError::UnknownDevice)) => Some(ERR_UNKNOWN_DEVICE.to_string()),
            Ok(Err(OpenError::Busy)) => Some(ERR_BUSY.to_string()),
            Ok(Err(OpenError::Other(e))) => Some(format!("backend: {e}")),
            Err(e) => Some(call_error(e)),
        };
        if let Some(why) = failed {
            crate::shell_log(&format!("audio engine: the device did not open: {why}"));
            let _ = self.end(id, FAILED, self.limits.close);
            return Err(why);
        }
        let frames = self.wait_for_audio(run)?;
        let (engine, watched) = (Arc::clone(self), Arc::clone(run));
        let watch = std::thread::Builder::new()
            .name("audio-watch".into())
            .spawn(move || engine.watch(&watched));
        if let Err(e) = watch {
            // Without it nothing would notice a lost device or feedback.
            crate::shell_log(&format!("audio engine: no watch thread: {e}"));
            let _ = self.end(id, INTERNAL, self.limits.close);
            return Err(INTERNAL.to_string());
        }
        Ok(frames)
    }

    /// A driver can open a stream and never call it. So a run counts as started
    /// when blocks came and went, and their size is the buffer granted.
    fn wait_for_audio(&self, run: &Run) -> Result<(u32, u32), String> {
        let deadline = Instant::now() + self.limits.first_audio;
        loop {
            if let Some(reason) = run.ended.get() {
                return Err((*reason).to_string());
            }
            let (ins, outs) = run.shared.blocks();
            let why = trouble(&run.shared).or((Instant::now() > deadline).then_some(NO_AUDIO));
            if let Some(why) = why {
                let _ = self.end(run.id, why, self.limits.close);
                return Err(why.to_string());
            }
            if ins >= 2 && outs >= 3 {
                return Ok(run.shared.take_frames());
            }
            std::thread::sleep(POLL);
        }
    }

    fn start(self: &Arc<Self>, session: u64, request: &Request) -> Result<Started, String> {
        let gain = request.gain.unwrap_or(1.0);
        // NaN is in no range.
        if !(0.0..=MAX_GAIN).contains(&gain) {
            return Err(ERR_BAD_GAIN.to_string());
        }
        let (driver, run, config) = self.begin(session, Kind::Monitor, request)?;
        let (shared, frames) = (Arc::clone(&run.shared), config.frames);
        let make: MakeCallbacks =
            Box::new(move |rate| monitor::monitor(&shared, rate, frames, gain));
        let (input_frames, output_frames) = self.open(&driver, &run, config, make)?;
        {
            // Under the lock `end` takes: either it sees the run announced and
            // sends "stopped", or this sees the run ended and says so itself.
            let _inner = self.lock();
            if let Some(reason) = run.ended.get() {
                return Err((*reason).to_string());
            }
            run.announced.store(true, Ordering::SeqCst);
        }
        let sample_rate = run.shared.rate();
        crate::shell_log(&format!(
            "audio engine: monitoring through {}, {sample_rate} Hz, asked for {frames} frames, \
             got {input_frames} in and {output_frames} out",
            driver.kind()
        ));
        Ok(Started {
            run: run.id,
            sample_rate,
            input_frames,
            output_frames,
        })
    }

    fn measure(self: &Arc<Self>, session: u64, request: &Request) -> Result<Measured, String> {
        let (driver, run, config) = self.begin(session, Kind::Measure, request)?;
        let probe = Arc::new(Probe::new());
        let (shared, side) = (Arc::clone(&run.shared), Arc::clone(&probe));
        let make: MakeCallbacks = Box::new(move |rate| measure::measure(&shared, rate, &side));
        let (input_frames, output_frames) = self.open(&driver, &run, config, make)?;
        let times = self.play_clicks(&run, &probe)?;
        // The figure stands even if the driver now hangs; the next call says so.
        let _ = self.end(run.id, REQUESTED, self.limits.close);
        let summary = measure::summary(&times);
        Ok(Measured {
            sample_rate: run.shared.rate(),
            input_frames,
            output_frames,
            clicks: self.limits.clicks,
            heard: times.len() as u32,
            median_ms: summary.map(|s| s.0),
            min_ms: summary.map(|s| s.1),
            max_ms: summary.map(|s| s.2),
            input_peak: run.shared.take_peak(),
            glitches: run.shared.glitches.load(Ordering::Relaxed),
        })
    }

    /// The round trip of every click that was heard, in milliseconds.
    fn play_clicks(&self, run: &Run, probe: &Probe) -> Result<Vec<f64>, String> {
        probe.listen();
        Self::pause(run, self.limits.listen, || false)?;
        probe.set_threshold();
        run.shared.take_peak();
        let mut times = Vec::new();
        for _ in 0..self.limits.clicks {
            probe.fire();
            Self::pause(run, self.limits.click, || probe.round_trip().is_some())?;
            if let Some(time) = probe.round_trip() {
                times.push(time.as_secs_f64() * 1000.0);
            }
            Self::pause(run, self.limits.gap, || false)?;
        }
        Ok(times)
    }

    /// Wait `time`, less when `done`, and give up when the run has ended.
    fn pause(run: &Run, time: Duration, done: impl Fn() -> bool) -> Result<(), String> {
        let deadline = Instant::now() + time;
        loop {
            if let Some(reason) = run.ended.get() {
                return Err((*reason).to_string());
            }
            if done() || Instant::now() >= deadline {
                return Ok(());
            }
            std::thread::sleep(POLL);
        }
    }

    /// Stop what runs. Stopping nothing is not an error.
    fn stop(&self, session: u64) -> Result<(), String> {
        let run = {
            let inner = self.lock();
            Self::driver_for(&inner, session)?;
            inner.run.as_ref().map(|r| r.id)
        };
        run.map_or(Ok(()), |id| self.end(id, REQUESTED, self.limits.close))
    }

    /// The one way a run ends. The first caller does it, for any other the run
    /// is already gone. The sound stops first, then the page hears of it, then
    /// the device is released, which waits for the driver for at most `limit`:
    /// a driver that hangs keeps the device, never the sound.
    fn end(&self, id: u64, reason: &'static str, limit: Duration) -> Result<(), String> {
        let (run, send, driver) = {
            let mut inner = self.lock();
            let Some(run) = inner.run.take_if(|r| r.id == id) else {
                return Ok(());
            };
            let _ = run.ended.set(ended_by(&run.shared, reason));
            let owed = run.announced.load(Ordering::SeqCst) && run.session == inner.session;
            let send = inner.send.clone().filter(|_| owed);
            let driver = match &inner.slot {
                Slot::Ready(driver) => Some(Arc::clone(driver)),
                _ => None,
            };
            (run, send, driver)
        };
        let shared = &run.shared;
        silence(shared, self.limits.fade);
        // Asked again: the guard can trip in the block before the fade out.
        let reason = ended_by(shared, reason);
        if let Some(send) = send {
            send(json!({"k": "stopped", "run": run.id, "reason": reason}));
        }
        if reason != FAILED && (reason != REQUESTED || run.announced.load(Ordering::SeqCst)) {
            let count = |c: &std::sync::atomic::AtomicU64| c.load(Ordering::Relaxed);
            crate::shell_log(&format!(
                "audio engine: {:?} ended: {reason} (underruns {}, dropped frames {}, \
                 glitches {}, invalid blocks {})",
                run.kind,
                count(&shared.underruns),
                count(&shared.dropped),
                count(&shared.glitches),
                count(&shared.invalid),
            ));
        }
        let Some(driver) = driver else {
            return Ok(());
        };
        driver
            .call(
                limit,
                move |side| side.close(id),
                move |side| side.close(id),
            )
            .map_err(|e| {
                let why = call_error(e);
                crate::shell_log(&format!("audio engine: the device was not released: {why}"));
                why
            })
    }

    /// `end` for callers that may not wait, such as the main thread. The sound
    /// is off at once in any case.
    fn end_soon(self: &Arc<Self>, run: &Arc<Run>, reason: &'static str) {
        run.shared.mute();
        let (engine, id) = (Arc::clone(self), run.id);
        let spawned = std::thread::Builder::new()
            .name("audio-end".into())
            .spawn(move || {
                let _ = engine.end(id, reason, engine.limits.close);
            });
        if let Err(e) = spawned {
            crate::shell_log(&format!("audio engine: muted, but not stopped: {e}"));
        }
    }

    fn watch(&self, run: &Run) {
        let mut sleep = SleepDetector::new(power::now());
        let started = Instant::now();
        let mut seen = run.shared.blocks();
        let mut moved = (started, started);
        let mut next_status = started + self.limits.status;
        loop {
            std::thread::sleep(self.limits.tick);
            if run.ended.get().is_some() {
                return;
            }
            let now = Instant::now();
            let slept = sleep.tick(power::now());
            let blocks = run.shared.blocks();
            if blocks.0 != seen.0 {
                moved.0 = now;
            }
            if blocks.1 != seen.1 {
                moved.1 = now;
            }
            seen = blocks;
            let stalled = now.duration_since(moved.0.min(moved.1)) > self.limits.stall;
            let why = slept
                .then_some(SLEEP)
                .or_else(|| trouble(&run.shared))
                .or(stalled.then_some(NO_AUDIO));
            if let Some(why) = why {
                let _ = self.end(run.id, why, self.limits.close);
                return;
            }
            if now >= next_status && run.kind == Kind::Monitor {
                next_status = now + self.limits.status;
                self.send_status(run);
            }
        }
    }

    fn send_status(&self, run: &Run) {
        let send = {
            let inner = self.lock();
            if run.session != inner.session || !run.announced.load(Ordering::SeqCst) {
                return;
            }
            inner.send.clone()
        };
        let shared = &run.shared;
        let (input_frames, output_frames) = shared.take_frames();
        if let Some(send) = send {
            send(json!({
                "k": "status",
                "run": run.id,
                "sampleRate": shared.rate(),
                "inputFrames": input_frames,
                "outputFrames": output_frames,
                "queuedFrames": shared.queued.load(Ordering::Relaxed),
                "inputPeak": shared.take_peak(),
                "underruns": shared.underruns.load(Ordering::Relaxed),
                "droppedFrames": shared.dropped.load(Ordering::Relaxed),
                "glitches": shared.glitches.load(Ordering::Relaxed),
                "invalidBlocks": shared.invalid.load(Ordering::Relaxed),
                "limitedBlocks": shared.limited.load(Ordering::Relaxed),
            }));
        }
    }

    /// Once per engine, from the first run on.
    fn watch_suspend(self: &Arc<Self>) {
        #[cfg(any(windows, target_os = "macos"))]
        self.suspend_watch.call_once(|| {
            let engine = Arc::downgrade(self);
            let registered = power::watch_suspend(move || {
                if let Some(engine) = engine.upgrade() {
                    engine.suspending();
                }
            });
            if let Err(e) = registered {
                crate::shell_log(&format!(
                    "audio engine: no notice before a sleep, it is noticed after: {e}"
                ));
            }
        });
        #[cfg(not(any(windows, target_os = "macos")))]
        let _ = &self.suspend_watch;
    }

    /// The computer is about to sleep. Waits, so the device is released first.
    #[cfg_attr(not(any(windows, target_os = "macos", test)), allow(dead_code))]
    fn suspending(&self) {
        let run = self.lock().run.as_ref().map(|r| r.id);
        if let Some(run) = run {
            let _ = self.end(run, SLEEP, SUSPEND_WAIT);
        }
    }

    /// The page that held the session is gone.
    fn page_left(self: &Arc<Self>) {
        let run = {
            let mut inner = self.lock();
            inner.session += 1;
            inner.send = None;
            inner.run.clone()
        };
        if let Some(run) = run {
            self.end_soon(&run, PAGE_GONE);
        }
    }

    fn window_closing(self: &Arc<Self>) {
        let run = self.lock().run.clone();
        if let Some(run) = run {
            self.end_soon(&run, CLOSING);
        }
    }

    /// Refuse everything from now on, and release the device within `wait`.
    fn shut_down(self: &Arc<Self>, wait: Duration) {
        let (run, driver) = {
            let mut inner = self.lock();
            inner.closed = true;
            inner.send = None;
            // Out of the state, so the thread ends and drops what it still
            // has open, such as the stream of an end that is under way.
            let slot = std::mem::replace(&mut inner.slot, Slot::NotStarted);
            (inner.run.take(), slot)
        };
        let Slot::Ready(driver) = driver else {
            return;
        };
        if let Some(run) = &run {
            let _ = run.ended.set(CLOSING);
            silence(&run.shared, self.limits.fade);
        }
        // Waits behind a close that is already under way, too.
        if let Err(e) = driver.call(wait, |side| side.stream = None, |_| {}) {
            crate::shell_log(&format!(
                "audio engine: the device was not released at exit: {}",
                call_error(e)
            ));
        }
    }
}

/// Tauri state.
#[derive(Default)]
pub struct AudioEngine(Arc<Engine>);

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

/// Whether this build and this computer can do it. Starts the backend on the
/// first call, which opens no device.
#[tauri::command]
pub async fn audio_engine_status(state: tauri::State<'_, AudioEngine>) -> Result<Status, String> {
    let engine = Arc::clone(&state.0);
    blocking(move || Ok(engine.init_backend(backend::platform_backend))).await
}

/// Start a new session on `channel` and return its id.
#[tauri::command]
pub async fn audio_engine_subscribe(
    state: tauri::State<'_, AudioEngine>,
    channel: tauri::ipc::Channel<Value>,
) -> Result<u64, String> {
    let engine = Arc::clone(&state.0);
    blocking(move || {
        engine.init_backend(backend::platform_backend);
        engine.subscribe(Arc::new(move |message| {
            // A page that went away is noticed by its load event, not here.
            let _ = channel.send(message);
        }))
    })
    .await
}

#[tauri::command]
pub async fn audio_engine_list(
    state: tauri::State<'_, AudioEngine>,
    session: u64,
) -> Result<DeviceList, String> {
    let engine = Arc::clone(&state.0);
    blocking(move || engine.list(session)).await
}

#[tauri::command]
pub async fn audio_engine_start(
    state: tauri::State<'_, AudioEngine>,
    session: u64,
    request: Request,
) -> Result<Started, String> {
    let engine = Arc::clone(&state.0);
    blocking(move || engine.start(session, &request)).await
}

#[tauri::command]
pub async fn audio_engine_stop(
    state: tauri::State<'_, AudioEngine>,
    session: u64,
) -> Result<(), String> {
    let engine = Arc::clone(&state.0);
    blocking(move || engine.stop(session)).await
}

#[tauri::command]
pub async fn audio_engine_measure(
    state: tauri::State<'_, AudioEngine>,
    session: u64,
    request: Request,
) -> Result<Measured, String> {
    let engine = Arc::clone(&state.0);
    blocking(move || engine.measure(session, &request)).await
}

/// A page starts to load in the window: whatever the last one had running has
/// lost its switch. Never waits, it is called on the main thread.
pub fn page_left(state: &AudioEngine) {
    state.0.page_left();
}

/// The window was asked to close. The exit can still be seconds away, while
/// the backend stops. Never waits.
pub fn window_closing(state: &AudioEngine) {
    state.0.window_closing();
}

/// On exit (`RunEvent::Exit`): release the device, bounded in time.
pub fn shutdown(state: &AudioEngine) {
    state.0.shut_down(EXIT_WAIT);
}
