//! What stands between a driver's samples and somebody's ears: the fades, the
//! limiter and the feedback guard. Plain arithmetic, one sample at a time.

/// -1 dBFS. Nothing louder leaves the engine.
pub const CEILING: f32 = 0.891;
/// An input at this level or above is at the converter's own limit.
const INPUT_CLIPPED: f32 = 0.98;
/// A driver's sample beyond this is not audio. Real ones are within 1.0, with
/// room for a float driver that runs hot.
const INVALID_ABOVE: f32 = 8.0;

const FADE_IN_S: f32 = 0.050;
const FADE_OUT_S: f32 = 0.010;
const RELEASE_S: f32 = 0.080;
/// Feedback: too loud in every window of 50 ms for 30 windows, 1.5 s.
const WINDOWS_A_SECOND: u32 = 20;
const FEEDBACK_WINDOWS: u32 = 30;

/// Whether a driver delivered audio in this block, and not garbage.
pub fn is_audio(block: &[f32]) -> bool {
    // NaN fails the comparison, so it is caught too.
    block.iter().all(|s| s.abs() <= INVALID_ABOVE)
}

/// A level that fades towards 1 or 0 and starts at 0.
pub struct Fade {
    level: f32,
    up: f32,
    down: f32,
}

impl Fade {
    pub fn new(rate: u32) -> Self {
        Self {
            level: 0.0,
            up: 1.0 / (FADE_IN_S * rate as f32),
            down: 1.0 / (FADE_OUT_S * rate as f32),
        }
    }

    pub fn next(&mut self, open: bool) -> f32 {
        self.level = if open {
            (self.level + self.up).min(1.0)
        } else {
            (self.level - self.down).max(0.0)
        };
        self.level
    }

    pub fn is_silent(&self) -> bool {
        self.level == 0.0
    }
}

/// Peak limiter: no look-ahead, so it adds no delay. It turns down at once and
/// comes back over 80 ms.
pub struct Limiter {
    gain: f32,
    release: f32,
}

impl Limiter {
    pub fn new(rate: u32) -> Self {
        Self {
            gain: 1.0,
            release: 1.0 - (-1.0 / (RELEASE_S * rate as f32)).exp(),
        }
    }

    /// The limited sample, and whether this one was over the ceiling.
    pub fn next(&mut self, sample: f32) -> (f32, bool) {
        let level = sample.abs();
        let over = level > CEILING;
        let allowed = if over { CEILING / level } else { 1.0 };
        self.gain = (self.gain + (1.0 - self.gain) * self.release).min(allowed);
        ((sample * self.gain).clamp(-CEILING, CEILING), over)
    }
}

/// Trips when the sound is at a limit without a break, which is what feedback
/// does and playing does not. Two limits count: this engine's own ceiling, and
/// the input converter's. Without the second, a loop that settles with the
/// input clipped and a monitor gain under 1 would never reach the ceiling.
///
/// It cannot see a loop that an amplifier or a loudspeaker holds below both.
pub struct FeedbackGuard {
    window: u32,
    at: u32,
    hot: bool,
    hot_windows: u32,
}

impl FeedbackGuard {
    pub fn new(rate: u32) -> Self {
        Self {
            window: (rate / WINDOWS_A_SECOND).max(1),
            at: 0,
            hot: false,
            hot_windows: 0,
        }
    }

    /// Count one sample. True once the guard has tripped, and from then on.
    pub fn next(&mut self, input: f32, over_ceiling: bool) -> bool {
        if self.hot_windows >= FEEDBACK_WINDOWS {
            return true;
        }
        self.hot |= over_ceiling || input.abs() >= INPUT_CLIPPED;
        self.at += 1;
        if self.at >= self.window {
            self.hot_windows = if self.hot { self.hot_windows + 1 } else { 0 };
            self.at = 0;
            self.hot = false;
        }
        self.hot_windows >= FEEDBACK_WINDOWS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn garbage_is_told_from_audio() {
        assert!(is_audio(&[0.0, 1.0, -1.0, 1.2]));
        assert!(!is_audio(&[0.0, f32::NAN]));
        assert!(!is_audio(&[f32::NEG_INFINITY, 0.0]));
        assert!(!is_audio(&[0.1, 1.0e9]));
        assert!(is_audio(&[]));
    }

    #[test]
    fn the_fade_takes_50_ms_in_and_10_ms_out_without_a_jump() {
        let mut fade = Fade::new(48_000);
        assert!(fade.is_silent());
        let mut last = 0.0;
        for i in 1..=2402 {
            let now = fade.next(true);
            assert!(now >= last && now - last < 0.001);
            if i == 1200 {
                assert!((now - 0.5).abs() < 0.01, "{now}");
            }
            last = now;
        }
        assert_eq!(last, 1.0);
        for _ in 0..482 {
            let now = fade.next(false);
            assert!(last - now < 0.01);
            last = now;
        }
        assert!(fade.is_silent());
    }

    #[test]
    fn nothing_passes_the_ceiling_and_quiet_sound_is_untouched() {
        let mut limiter = Limiter::new(48_000);
        assert_eq!(limiter.next(0.5), (0.5, false));
        for s in [1.0, -4.0, 32.0, -0.9, 0.892, 31.0] {
            let (out, over) = limiter.next(s);
            assert!(over);
            assert!(out.abs() <= CEILING, "{s} gave {out}");
            assert_eq!(out.signum(), s.signum());
        }
    }

    #[test]
    fn the_limiter_recovers() {
        let mut limiter = Limiter::new(48_000);
        limiter.next(8.0);
        assert!(limiter.next(0.5).0 < 0.1);
        for _ in 0..48_000 {
            limiter.next(0.0);
        }
        assert!((limiter.next(0.5).0 - 0.5).abs() < 0.001);
    }

    fn trips_after(guard: &mut FeedbackGuard, samples: impl Iterator<Item = f32>) -> Option<usize> {
        let mut limiter = Limiter::new(1000);
        for (i, s) in samples.enumerate() {
            let over = limiter.next(s).1;
            if guard.next(s, over) {
                return Some(i + 1);
            }
        }
        None
    }

    #[test]
    fn a_steady_howl_trips_after_a_second_and_a_half() {
        let howl = (0..5000).map(|i| if i % 2 == 0 { 1.0 } else { -1.0 });
        assert_eq!(trips_after(&mut FeedbackGuard::new(1000), howl), Some(1500));
    }

    #[test]
    fn a_howl_below_the_ceiling_trips_by_the_clipped_input() {
        let mut guard = FeedbackGuard::new(1000);
        let at = (0..5000).position(|_| guard.next(1.0, false));
        assert_eq!(at, Some(1499));
        assert!(guard.next(0.0, false), "it stays tripped");
    }

    #[test]
    fn loud_notes_with_gaps_do_not_trip() {
        // 300 ms too loud, 100 ms quiet, for 40 s.
        let notes = (0..40_000).map(|i| if i % 400 < 300 { 1.5 } else { 0.2 });
        assert_eq!(trips_after(&mut FeedbackGuard::new(1000), notes), None);
    }
}
