//! An audio system made of a thread, for the engine's tests. It has no clock:
//! it plays block after block with a short rest, so seconds of sound pass in
//! a fraction of one.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering::SeqCst};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use super::backend::{
    Backend, Callbacks, Device, DeviceList, MakeCallbacks, OpenError, Stream, StreamConfig,
    StreamEvent,
};

/// What arrives at the input.
#[derive(Clone, Copy, Debug)]
pub enum Source {
    Level(f32),
    /// The output of the block before, this many times as loud and clipped, as
    /// a cable or a loudspeaker next to a microphone gives.
    Loop(f32),
}

/// What the tests set and look at while the engine runs.
pub struct Fake {
    pub list_delay: Mutex<Duration>,
    pub open_delay: Mutex<Duration>,
    pub close_delay: Mutex<Duration>,
    pub open_error: Mutex<Option<OpenError>>,
    pub open_panics: AtomicBool,
    pub source: Mutex<Source>,
    /// Frames delivered, whatever was asked for. 0: as asked.
    pub grant: AtomicU32,
    /// The rest between two blocks.
    pub rest: Mutex<Duration>,
    /// The driver stops calling back, or never starts.
    pub quiet: AtomicBool,
    /// Tell the engine once that the device is gone.
    pub lose: AtomicBool,
    /// Report one dropout.
    pub glitch: AtomicBool,
    pub devices: Mutex<DeviceList>,
    pub lists: AtomicUsize,
    pub opened: AtomicUsize,
    /// Streams open now.
    pub open: AtomicUsize,
    /// The loudest output sample of the last block.
    pub level: AtomicU32,
    pub config: Mutex<Option<StreamConfig>>,
}

pub fn device(id: &str, inputs: u32, outputs: u32) -> Device {
    Device {
        id: id.into(),
        name: format!("Name of {id}"),
        inputs,
        outputs,
        sample_rate: 48_000,
        min_frames: None,
        max_frames: None,
    }
}

impl Fake {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            list_delay: Mutex::default(),
            open_delay: Mutex::default(),
            close_delay: Mutex::default(),
            open_error: Mutex::default(),
            open_panics: AtomicBool::new(false),
            source: Mutex::new(Source::Level(0.25)),
            grant: AtomicU32::new(0),
            rest: Mutex::new(Duration::from_micros(200)),
            quiet: AtomicBool::new(false),
            lose: AtomicBool::new(false),
            glitch: AtomicBool::new(false),
            devices: Mutex::new(DeviceList {
                devices: vec![device("usb", 2, 4), device("mic", 1, 0)],
                same_device: false,
            }),
            lists: AtomicUsize::new(0),
            opened: AtomicUsize::new(0),
            open: AtomicUsize::new(0),
            level: AtomicU32::new(0),
            config: Mutex::default(),
        })
    }

    pub fn out_level(&self) -> f32 {
        f32::from_bits(self.level.load(SeqCst))
    }

    pub fn open_count(&self) -> usize {
        self.open.load(SeqCst)
    }

    fn pump(&self, mut cb: Callbacks, frames: usize, stop: &AtomicBool) {
        let mut output = vec![0.0f32; frames];
        while !stop.load(SeqCst) {
            if self.lose.swap(false, SeqCst) {
                (cb.event)(StreamEvent::Lost);
                return;
            }
            if self.glitch.swap(false, SeqCst) {
                (cb.event)(StreamEvent::Glitch);
            }
            if !self.quiet.load(SeqCst) {
                let source = *self.source.lock().unwrap();
                let input: Vec<f32> = match source {
                    Source::Level(v) => vec![v; frames],
                    Source::Loop(g) => output.iter().map(|s| (s * g).clamp(-1.0, 1.0)).collect(),
                };
                (cb.input)(&input);
                (cb.output)(&mut output);
                let peak = output.iter().fold(0.0f32, |m, s| m.max(s.abs()));
                self.level.store(peak.to_bits(), SeqCst);
            }
            let rest = *self.rest.lock().unwrap();
            std::thread::sleep(rest);
        }
    }
}

pub struct FakeBackend(pub Arc<Fake>);

struct FakeStream {
    fake: Arc<Fake>,
    stop: Arc<AtomicBool>,
    pump: Option<JoinHandle<()>>,
}

impl Stream for FakeStream {}

impl Drop for FakeStream {
    fn drop(&mut self) {
        let delay = *self.fake.close_delay.lock().unwrap();
        std::thread::sleep(delay);
        self.stop.store(true, SeqCst);
        if let Some(pump) = self.pump.take() {
            let _ = pump.join();
        }
        self.fake.open.fetch_sub(1, SeqCst);
    }
}

impl Backend for FakeBackend {
    fn kind(&self) -> &'static str {
        "fake"
    }

    fn list(&self) -> Result<DeviceList, String> {
        self.0.lists.fetch_add(1, SeqCst);
        let delay = *self.0.list_delay.lock().unwrap();
        std::thread::sleep(delay);
        Ok(self.0.devices.lock().unwrap().clone())
    }

    fn open(
        &self,
        config: &StreamConfig,
        make: MakeCallbacks,
    ) -> Result<Box<dyn Stream>, OpenError> {
        let fake = Arc::clone(&self.0);
        let delay = *fake.open_delay.lock().unwrap();
        std::thread::sleep(delay);
        assert!(!fake.open_panics.load(SeqCst), "on purpose");
        if let Some(e) = fake.open_error.lock().unwrap().clone() {
            return Err(e);
        }
        *fake.config.lock().unwrap() = Some(config.clone());
        fake.opened.fetch_add(1, SeqCst);
        assert_eq!(fake.open.fetch_add(1, SeqCst), 0, "two streams at once");
        let frames = match fake.grant.load(SeqCst) {
            0 => config.frames,
            n => n,
        } as usize;
        let cb = make(48_000);
        let stop = Arc::new(AtomicBool::new(false));
        let (pumped, stopped) = (Arc::clone(&fake), Arc::clone(&stop));
        Ok(Box::new(FakeStream {
            fake,
            stop,
            pump: Some(std::thread::spawn(move || {
                pumped.pump(cb, frames, &stopped);
            })),
        }))
    }
}
