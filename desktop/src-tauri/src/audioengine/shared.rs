//! What the audio callbacks share with the rest of the engine, and the wrapper
//! every callback runs in.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};
use std::sync::Arc;
use std::time::Instant;

use super::backend::{Callbacks, StreamEvent};
use super::guard;

/// A driver plays one block while it asks for the next. So when it takes the
/// second silent block, the end of the fade out has left it, and closing the
/// device cuts nothing off.
const SILENT_BLOCKS: u32 = 2;

/// Counters and flags of one run. Atomics only: the audio threads write them
/// and never wait for a reader.
#[derive(Default)]
pub struct Shared {
    rate: AtomicU32,
    in_blocks: AtomicU64,
    out_blocks: AtomicU64,
    /// Largest block since the last `take_frames`.
    in_frames: AtomicU32,
    out_frames: AtomicU32,
    in_peak: AtomicU32,
    pub queued: AtomicU32,
    pub underruns: AtomicU64,
    pub dropped: AtomicU64,
    pub glitches: AtomicU64,
    /// Blocks a driver delivered that were not audio, played as silence.
    pub invalid: AtomicU64,
    /// Blocks the limiter turned down.
    pub limited: AtomicU64,
    /// Fade out and stay silent. Never taken back.
    muted: AtomicBool,
    /// Blocks of nothing but silence handed out since the fade out.
    silent_blocks: AtomicU32,
    pub feedback: AtomicBool,
    lost: AtomicBool,
    panicked: AtomicBool,
}

impl Shared {
    pub fn rate(&self) -> u32 {
        self.rate.load(Relaxed)
    }

    pub fn mute(&self) {
        self.muted.store(true, Relaxed);
    }

    pub fn is_muted(&self) -> bool {
        self.muted.load(Relaxed)
    }

    /// The output side hands out a whole block of silence after the fade out.
    pub fn hand_out_silence(&self) {
        self.silent_blocks.fetch_add(1, Relaxed);
    }

    /// The fade out is done and the driver has played it.
    pub fn is_silent(&self) -> bool {
        self.silent_blocks.load(Relaxed) >= SILENT_BLOCKS
    }

    pub fn is_lost(&self) -> bool {
        self.lost.load(Relaxed)
    }

    pub fn has_panicked(&self) -> bool {
        self.panicked.load(Relaxed)
    }

    /// Input and output blocks since the start.
    pub fn blocks(&self) -> (u64, u64) {
        (self.in_blocks.load(Relaxed), self.out_blocks.load(Relaxed))
    }

    /// The largest input and output block since the last call.
    pub fn take_frames(&self) -> (u32, u32) {
        (
            self.in_frames.swap(0, Relaxed),
            self.out_frames.swap(0, Relaxed),
        )
    }

    /// The highest input sample since the last call.
    pub fn take_peak(&self) -> f32 {
        f32::from_bits(self.in_peak.swap(0, Relaxed))
    }
}

/// Silence handed on in place of a block that is not audio.
static SILENCE: [f32; 1024] = [0.0; 1024];

/// What a run does with the sound. The input side and the output side can be
/// called on two threads, so they are two values that share nothing but atomics.
pub struct Sides<I, O> {
    pub input: I,
    pub output: O,
}

/// Make the callbacks a backend gets. `make` builds the two sides for the
/// device's sample rate. Around them: counting, garbage and panics.
pub fn callbacks<I, O>(
    shared: &Arc<Shared>,
    rate: u32,
    make: impl FnOnce(u32) -> Sides<I, O>,
) -> Callbacks
where
    I: FnMut(&[f32], Instant) + Send + 'static,
    O: FnMut(&mut [f32], Instant) + Send + 'static,
{
    shared.rate.store(rate, Relaxed);
    // The fades and filters divide by it. A rate outside this range is a
    // driver's error, and must not become an infinite gain.
    let Sides {
        mut input,
        mut output,
    } = make(rate.clamp(8_000, 768_000));
    let on_in = Arc::clone(shared);
    let on_out = Arc::clone(shared);
    let on_event = Arc::clone(shared);
    Callbacks {
        input: Box::new(move |block| {
            let now = Instant::now();
            if on_in.has_panicked() || block.is_empty() {
                return;
            }
            let run = || {
                if guard::is_audio(block) {
                    let peak = block.iter().fold(0.0f32, |m, s| m.max(s.abs()));
                    // Bits of non-negative floats sort as the floats do.
                    on_in.in_peak.fetch_max(peak.to_bits(), Relaxed);
                    input(block, now);
                } else {
                    on_in.invalid.fetch_add(1, Relaxed);
                    for part in block.chunks(SILENCE.len()) {
                        input(&SILENCE[..part.len()], now);
                    }
                }
            };
            if catch_unwind(AssertUnwindSafe(run)).is_err() {
                on_in.panicked.store(true, Relaxed);
            }
            on_in.in_frames.fetch_max(block.len() as u32, Relaxed);
            on_in.in_blocks.fetch_add(1, Relaxed);
        }),
        output: Box::new(move |block| {
            let now = Instant::now();
            if block.is_empty() {
                return;
            }
            let ok = !on_out.has_panicked()
                && catch_unwind(AssertUnwindSafe(|| output(block, now))).is_ok();
            if !ok {
                block.fill(0.0);
                on_out.panicked.store(true, Relaxed);
            }
            on_out.out_frames.fetch_max(block.len() as u32, Relaxed);
            on_out.out_blocks.fetch_add(1, Relaxed);
        }),
        event: Arc::new(move |event| match event {
            StreamEvent::Glitch => {
                on_event.glitches.fetch_add(1, Relaxed);
            }
            StreamEvent::Lost => on_event.lost.store(true, Relaxed),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_block_that_is_not_audio_is_passed_on_as_silence_of_the_same_length() {
        let shared = Arc::new(Shared::default());
        let (tx, rx) = std::sync::mpsc::channel::<Vec<f32>>();
        let mut cb = callbacks(&shared, 48_000, |_| Sides {
            input: move |b: &[f32], _| tx.send(b.to_vec()).unwrap(),
            output: |_: &mut [f32], _| {},
        });
        let mut bad = vec![0.5; 1500];
        bad[700] = f32::NAN;
        (cb.input)(&bad);
        (cb.input)(&[0.25, -0.5]);
        let got: Vec<Vec<f32>> = rx.try_iter().collect();
        assert_eq!(got.len(), 3);
        assert_eq!(got[0].len() + got[1].len(), 1500);
        assert!(got[0].iter().chain(&got[1]).all(|s| *s == 0.0));
        assert_eq!(got[2], [0.25, -0.5]);
        assert_eq!(shared.invalid.load(Relaxed), 1);
        assert_eq!(shared.take_peak(), 0.5);
        assert_eq!(shared.take_frames().0, 1500);
        assert_eq!(shared.take_frames().0, 0);
    }

    #[test]
    fn a_panic_in_a_callback_becomes_silence_and_a_flag() {
        let shared = Arc::new(Shared::default());
        let mut cb = callbacks(&shared, 48_000, |_| Sides {
            input: |_: &[f32], _| {},
            output: |b: &mut [f32], _| {
                b.fill(0.9);
                panic!("on purpose");
            },
        });
        for _ in 0..2 {
            let mut block = [0.5; 8];
            (cb.output)(&mut block);
            assert_eq!(block, [0.0; 8]);
            assert!(shared.has_panicked());
        }
        assert_eq!(shared.blocks().1, 2);
    }

    #[test]
    fn an_impossible_sample_rate_does_not_reach_the_arithmetic() {
        let shared = Arc::new(Shared::default());
        callbacks(&shared, 0, |rate| {
            assert_eq!(rate, 8_000);
            Sides {
                input: |_: &[f32], _| {},
                output: |_: &mut [f32], _| {},
            }
        });
        assert_eq!(shared.rate(), 0, "what the driver said is still reported");
    }
}
