//! The monitor: one input channel straight to the output, made safe to hear.

use std::sync::atomic::Ordering::Relaxed;
use std::sync::Arc;
use std::time::Instant;

use super::backend::Callbacks;
use super::guard::{Fade, FeedbackGuard, Limiter};
use super::ring::{ring, Read};
use super::shared::{callbacks, Shared, Sides};

/// `frames` is the buffer asked for. Two of them may wait beyond the block
/// being played, which is what the spike of #1424 ran with without a dropout.
pub fn monitor(shared: &Arc<Shared>, rate: u32, frames: u32, gain: f32) -> Callbacks {
    let state = Arc::clone(shared);
    callbacks(shared, rate, move |rate| {
        let (mut writer, mut reader) = ring(frames as usize * 2);
        let mut fade = Fade::new(rate);
        let mut limiter = Limiter::new(rate);
        let mut feedback = FeedbackGuard::new(rate);
        Sides {
            input: move |block: &[f32], _: Instant| writer.push(block),
            output: move |block: &mut [f32], _: Instant| {
                if reader.pull(block) == Read::Underrun {
                    state.underruns.fetch_add(1, Relaxed);
                }
                let (queued, dropped) = reader.levels();
                state.queued.store(queued as u32, Relaxed);
                state.dropped.store(dropped, Relaxed);

                let mut open = !state.is_muted() && !state.feedback.load(Relaxed);
                if !open && fade.is_silent() {
                    state.hand_out_silence();
                }
                let mut limited = false;
                for sample in block.iter_mut() {
                    let input = *sample;
                    let (out, over) = limiter.next(input * gain);
                    limited |= over;
                    if gain > 0.0 && feedback.next(input, over) && open {
                        state.feedback.store(true, Relaxed);
                        open = false;
                    }
                    *sample = out * fade.next(open);
                }
                if limited {
                    state.limited.fetch_add(1, Relaxed);
                }
            },
        }
    })
}

#[cfg(test)]
mod tests {
    use super::super::guard::CEILING;
    use super::*;

    const RATE: u32 = 48_000;

    struct Rig {
        shared: Arc<Shared>,
        cb: Callbacks,
    }

    impl Rig {
        fn new(gain: f32) -> Self {
            let shared = Arc::new(Shared::default());
            let cb = monitor(&shared, RATE, 128, gain);
            Self { shared, cb }
        }

        fn play(&mut self, input: &[f32]) -> Vec<f32> {
            (self.cb.input)(input);
            let mut out = vec![0.0; input.len()];
            (self.cb.output)(&mut out);
            out
        }
    }

    #[test]
    fn it_starts_silent_and_reaches_the_input_level_in_50_ms() {
        let mut rig = Rig::new(1.0);
        let first = rig.play(&[0.5; 128]);
        assert!(first[0] < 0.001 && first[127] < 0.05);
        for _ in 0..19 {
            rig.play(&[0.5; 128]);
        }
        assert_eq!(rig.play(&[0.5; 128]), vec![0.5; 128]);
    }

    #[test]
    fn nothing_over_the_ceiling_comes_out_whatever_goes_in() {
        let mut rig = Rig::new(4.0);
        for i in 0..200 {
            let block = match i % 4 {
                0 => vec![1.0; 128],
                1 => vec![-7.5; 128],
                2 => vec![f32::NAN; 128],
                _ => vec![f32::INFINITY; 128],
            };
            assert!(rig
                .play(&block)
                .iter()
                .all(|s| s.is_finite() && s.abs() <= CEILING));
        }
        assert_eq!(rig.shared.invalid.load(Relaxed), 100);
        assert!(rig.shared.limited.load(Relaxed) > 0);
    }

    #[test]
    fn muting_fades_out_and_then_says_so() {
        let mut rig = Rig::new(1.0);
        for _ in 0..30 {
            rig.play(&[0.5; 128]);
        }
        rig.shared.mute();
        let first = rig.play(&[0.5; 128]);
        assert!(first[0] > 0.45, "no jump to silence");
        // 480 samples of fade: three more blocks with sound in them.
        for _ in 0..3 {
            assert!(rig.play(&[0.5; 128])[0] > 0.0);
            assert!(!rig.shared.is_silent());
        }
        // The first silent block is asked for while the last of the fade is
        // still being played.
        assert_eq!(rig.play(&[0.5; 128]), vec![0.0; 128]);
        assert!(!rig.shared.is_silent());
        assert_eq!(rig.play(&[0.5; 128]), vec![0.0; 128]);
        assert!(rig.shared.is_silent());
    }

    #[test]
    fn a_feedback_loop_silences_itself() {
        // The output comes back into the input 1.5 times as loud, and the
        // converter clips it. A monitor gain under 1 must not hide it.
        for gain in [1.0, 0.7] {
            let mut rig = Rig::new(gain);
            let mut back = vec![0.01; 128];
            let mut blocks = 0;
            while !rig.shared.feedback.load(Relaxed) {
                let out = rig.play(&back);
                back = out.iter().map(|s| (s * 2.5).clamp(-1.0, 1.0)).collect();
                blocks += 1;
                assert!(blocks < 3 * RATE / 128, "no stop within 3 s at gain {gain}");
            }
            for _ in 0..5 {
                rig.play(&[1.0; 128]);
            }
            assert_eq!(rig.play(&[1.0; 128]), vec![0.0; 128]);
        }
    }

    #[test]
    fn a_pickup_next_to_a_speaker_is_silent_a_second_and_a_half_after_the_limit() {
        // 20 ms from the output back into the pickup, and louder each time.
        for (gain, back) in [(1.0, 1.2), (1.0, 4.0), (4.0, 0.5), (0.5, 2.5)] {
            let mut rig = Rig::new(gain);
            let mut air = std::collections::VecDeque::from(vec![vec![0.0; 128]; 7]);
            let pluck: Vec<f32> = (0..128).map(|i| 0.1 * (i as f32 * 0.4).sin()).collect();
            air.push_back(pluck);
            let (mut blocks, mut at_limit, mut silent) = (0_u32, None, None);
            while silent.is_none() {
                let input = air.pop_front().unwrap();
                let out = rig.play(&input);
                let peak = out.iter().fold(0.0f32, |m, s| m.max(s.abs()));
                let clipped = input.iter().any(|s| s.abs() >= 0.98);
                if at_limit.is_none() && (clipped || rig.shared.limited.load(Relaxed) > 0) {
                    at_limit = Some(blocks);
                }
                if at_limit.is_some() && peak == 0.0 && rig.shared.feedback.load(Relaxed) {
                    silent = Some(blocks);
                }
                air.push_back(out.iter().map(|s| (s * back).clamp(-1.0, 1.0)).collect());
                blocks += 1;
                assert!(blocks < 6 * RATE / 128, "gain {gain}, back {back}: no stop");
            }
            let seconds = (silent.unwrap() - at_limit.unwrap()) as f32 * 128.0 / RATE as f32;
            assert!(
                (1.4..1.65).contains(&seconds),
                "gain {gain}, back {back}: {seconds} s"
            );
        }
    }

    #[test]
    fn a_missing_input_block_is_counted() {
        let mut rig = Rig::new(1.0);
        let mut out = [0.0; 128];
        (rig.cb.output)(&mut out);
        assert_eq!(rig.shared.underruns.load(Relaxed), 0, "not started yet");
        rig.play(&[0.1; 128]);
        (rig.cb.output)(&mut out);
        assert_eq!(rig.shared.underruns.load(Relaxed), 1);
    }
}
