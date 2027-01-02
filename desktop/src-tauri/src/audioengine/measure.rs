//! The round trip: play a click, hear it come back through a cable, and time it.
//!
//! What is timed is what a player waits for when monitoring. A sample that
//! arrives at place k of an input block leaves at place k of the output block
//! asked for next. So the time runs from handing over the click (the first
//! sample of an output block) to that next output block, plus k. On ASIO one
//! driver callback asks for both blocks, so there is no wait between them. On
//! Core Audio the two sides have threads of their own, and the wait is up to
//! one buffer.
//!
//! So the figure holds both buffers, what the driver keeps on top of them (its
//! safety offset) and the converters. It leaves out what waits in the
//! monitor's ring (`queuedFrames`). The spike of #1424 did not add k, so it
//! read up to one buffer less: 1.5 ms at 64 frames, 2.9 at 128 and 5.8 at 256,
//! all at 44.1 kHz.

use std::sync::atomic::{
    AtomicBool, AtomicU32, AtomicU64,
    Ordering::{Acquire, Relaxed, Release},
};
use std::sync::Arc;
use std::time::{Duration, Instant};

use super::backend::Callbacks;
use super::shared::{callbacks, Shared, Sides};

/// Half of full scale: clear of the noise, and not loud.
const CLICK_LEVEL: f32 = 0.5;

/// What the two sides and the measuring thread share.
pub struct Probe {
    start: Instant,
    listening: AtomicBool,
    noise: AtomicU32,
    threshold: AtomicU32,
    fire: AtomicBool,
    /// Nanoseconds since `start`, 0 for not yet.
    played: AtomicU64,
    /// Where in its input block the click came back: nanoseconds from the
    /// block's first sample, plus 1. 0 for not yet.
    arrived: AtomicU64,
    /// When that place is played again. As `played`.
    heard: AtomicU64,
}

impl Probe {
    pub fn new() -> Self {
        Self {
            start: Instant::now(),
            listening: AtomicBool::new(false),
            noise: AtomicU32::new(0),
            threshold: AtomicU32::new(f32::MAX.to_bits()),
            fire: AtomicBool::new(false),
            played: AtomicU64::new(0),
            arrived: AtomicU64::new(0),
            heard: AtomicU64::new(0),
        }
    }

    fn stamp(&self, at: Instant) -> u64 {
        at.saturating_duration_since(self.start).as_nanos() as u64 + 1
    }

    /// Hear how loud the silence is, until `set_threshold`.
    pub fn listen(&self) {
        self.listening.store(true, Relaxed);
    }

    /// A click has to be well above the noise heard, and above 0.02.
    pub fn set_threshold(&self) {
        self.listening.store(false, Relaxed);
        let noise = f32::from_bits(self.noise.load(Relaxed));
        let level = (noise * 6.0).max(0.02);
        self.threshold.store(level.to_bits(), Relaxed);
    }

    /// Play one click in the next output block.
    pub fn fire(&self) {
        self.played.store(0, Relaxed);
        self.arrived.store(0, Relaxed);
        self.heard.store(0, Relaxed);
        self.fire.store(true, Release);
    }

    /// The last click's round trip, once it was heard.
    pub fn round_trip(&self) -> Option<Duration> {
        let heard = self.heard.load(Acquire);
        let played = self.played.load(Relaxed);
        (heard != 0 && played != 0 && heard >= played).then(|| Duration::from_nanos(heard - played))
    }
}

/// Three cycles of a 1 kHz square wave: a sharp start that survives the
/// high-pass filter of an input.
fn click(rate: u32) -> Vec<f32> {
    let half = (rate / 2000).max(1) as usize;
    (0..half * 6)
        .map(|i| {
            if (i / half).is_multiple_of(2) {
                CLICK_LEVEL
            } else {
                -CLICK_LEVEL
            }
        })
        .collect()
}

fn input_side(probe: Arc<Probe>, rate: u32) -> impl FnMut(&[f32], Instant) + Send + 'static {
    move |block, _| {
        if probe.listening.load(Relaxed) {
            let peak = block.iter().fold(0.0f32, |m, s| m.max(s.abs()));
            probe.noise.fetch_max(peak.to_bits(), Relaxed);
        }
        let played = probe.played.load(Acquire);
        if played == 0 || probe.arrived.load(Relaxed) != 0 {
            return;
        }
        let threshold = f32::from_bits(probe.threshold.load(Relaxed));
        if let Some(k) = block.iter().position(|s| s.abs() > threshold) {
            let place = Duration::from_secs_f64(k as f64 / f64::from(rate));
            probe.arrived.store(place.as_nanos() as u64 + 1, Release);
        }
    }
}

fn output_side(
    probe: Arc<Probe>,
    shared: Arc<Shared>,
    rate: u32,
) -> impl FnMut(&mut [f32], Instant) + Send + 'static {
    let click = click(rate);
    let mut at = click.len();
    move |block, now| {
        block.fill(0.0);
        if shared.is_muted() {
            shared.hand_out_silence();
            return;
        }
        let arrived = probe.arrived.load(Acquire);
        if arrived != 0 && probe.heard.load(Relaxed) == 0 {
            let at = now + Duration::from_nanos(arrived - 1);
            probe.heard.store(probe.stamp(at), Release);
        }
        if probe.fire.swap(false, Acquire) {
            at = 0;
            probe.played.store(probe.stamp(now), Release);
        }
        let n = (click.len() - at).min(block.len());
        block[..n].copy_from_slice(&click[at..at + n]);
        at += n;
    }
}

pub fn measure(shared: &Arc<Shared>, rate: u32, probe: &Arc<Probe>) -> Callbacks {
    callbacks(shared, rate, |rate| Sides {
        input: input_side(Arc::clone(probe), rate),
        output: output_side(Arc::clone(probe), Arc::clone(shared), rate),
    })
}

/// Median, minimum and maximum.
pub fn summary(values: &[f64]) -> Option<(f64, f64, f64)> {
    let mut v = values.to_vec();
    v.sort_by(f64::total_cmp);
    let (min, max) = (*v.first()?, *v.last()?);
    let mid = v.len() / 2;
    let median = if v.len() % 2 == 1 {
        v[mid]
    } else {
        (v[mid - 1] + v[mid]) / 2.0
    };
    Some((median, min, max))
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48_000;
    const BLOCK: usize = 128;

    /// A path that makes the monitor `delay` samples late, on a simulated
    /// clock. The output side is called `wait` after the input side.
    fn through_a_cable(delay: usize, noise: f32, wait: Duration) -> Option<Duration> {
        let probe = Arc::new(Probe::new());
        let shared = Arc::new(Shared::default());
        let mut input = input_side(Arc::clone(&probe), RATE);
        let mut output = output_side(Arc::clone(&probe), shared, RATE);
        let start = Instant::now();
        let mut line = vec![noise; delay];
        let mut fired = false;
        probe.listen();
        for i in 0..200 {
            let now = start + Duration::from_secs_f64((i * BLOCK) as f64 / f64::from(RATE));
            // The block that has just been recorded, then the one to play.
            let heard: Vec<f32> = line.drain(..BLOCK).collect();
            input(&heard, now);
            let mut out = [0.0; BLOCK];
            output(&mut out, now + wait);
            line.extend(out.iter().map(|s| s + noise));
            if i == 50 {
                probe.set_threshold();
            }
            if i == 60 {
                fired = true;
                probe.fire();
            }
        }
        assert!(fired);
        probe.round_trip()
    }

    #[test]
    fn the_round_trip_is_exact_wherever_the_click_lands_in_a_block() {
        for delay in [128, 129, 200, 255, 256, 300, 1000] {
            // At once, as on ASIO, and later, as two threads can be.
            for wait in [0, 1500] {
                let wait = Duration::from_micros(wait);
                let ms = through_a_cable(delay, 0.001, wait)
                    .expect("heard")
                    .as_secs_f64()
                    * 1000.0;
                let want = delay as f64 * 1000.0 / f64::from(RATE);
                assert!((ms - want).abs() < 0.001, "{delay}: {ms} for {want}");
            }
        }
    }

    #[test]
    fn a_click_under_the_noise_is_not_heard() {
        assert_eq!(through_a_cable(200, 0.3, Duration::ZERO), None);
    }

    #[test]
    fn nothing_is_heard_before_a_click_was_played() {
        let probe = Arc::new(Probe::new());
        probe.set_threshold();
        let mut input = input_side(Arc::clone(&probe), RATE);
        let mut output = output_side(Arc::clone(&probe), Arc::new(Shared::default()), RATE);
        input(&[1.0; 16], Instant::now());
        probe.fire();
        input(&[1.0; 16], Instant::now());
        // Plays the click. What came in before it is not the click.
        output(&mut [0.0; 16], Instant::now());
        assert_eq!(probe.round_trip(), None);
    }

    #[test]
    fn a_muted_measure_plays_nothing() {
        let probe = Arc::new(Probe::new());
        let shared = Arc::new(Shared::default());
        let mut output = output_side(Arc::clone(&probe), Arc::clone(&shared), RATE);
        shared.mute();
        probe.fire();
        for _ in 0..2 {
            assert!(!shared.is_silent());
            let mut block = [1.0; 64];
            output(&mut block, Instant::now());
            assert_eq!(block, [0.0; 64]);
        }
        assert!(shared.is_silent());
    }

    #[test]
    fn the_summary_of_odd_even_and_no_values() {
        assert_eq!(summary(&[3.0, 1.0, 2.0]), Some((2.0, 1.0, 3.0)));
        assert_eq!(summary(&[4.0, 1.0, 2.0, 3.0]), Some((2.5, 1.0, 4.0)));
        assert_eq!(summary(&[]), None);
    }
}
