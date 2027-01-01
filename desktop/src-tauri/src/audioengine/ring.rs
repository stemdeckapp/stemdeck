//! The queue between the input callback and the output callback.
//!
//! One thread writes, one reads, and neither waits, locks or allocates. What
//! can wait in it is bounded: when the two sides run on two clocks, the oldest
//! samples go, and are counted, rather than the delay growing.

use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering::Acquire, Ordering::Relaxed};
use std::sync::atomic::{AtomicU64, Ordering::Release};
use std::sync::Arc;

/// 16384 frames, a third of a second at 48 kHz. A power of two, so positions
/// stay right when the counters wrap.
const SIZE: usize = 1 << 14;

struct Ring {
    slots: Vec<AtomicU32>,
    head: AtomicUsize,
    tail: AtomicUsize,
    dropped: AtomicU64,
}

/// The writing end. Not `Clone`: there is one writer.
pub struct Writer(Arc<Ring>);

/// The reading end. Not `Clone`: there is one reader.
pub struct Reader {
    ring: Arc<Ring>,
    slack: usize,
    /// Something was read once. Until then an empty ring is the input not
    /// having started, not an underrun.
    primed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Read {
    Filled,
    /// The input has delivered nothing yet; the block is silence.
    NotStarted,
    /// Too little was waiting; the block is silence.
    Underrun,
}

/// `slack`: how many frames beyond one output block may wait.
pub fn ring(slack: usize) -> (Writer, Reader) {
    let ring = Arc::new(Ring {
        slots: (0..SIZE).map(|_| AtomicU32::new(0)).collect(),
        head: AtomicUsize::new(0),
        tail: AtomicUsize::new(0),
        dropped: AtomicU64::new(0),
    });
    (
        Writer(Arc::clone(&ring)),
        Reader {
            ring,
            slack: slack.clamp(64, SIZE / 4),
            primed: false,
        },
    )
}

impl Writer {
    pub fn push(&mut self, block: &[f32]) {
        let head = self.0.head.load(Relaxed);
        let waiting = head.wrapping_sub(self.0.tail.load(Acquire));
        if SIZE - waiting < block.len() {
            self.0.dropped.fetch_add(block.len() as u64, Relaxed);
            return;
        }
        for (i, sample) in block.iter().enumerate() {
            self.0.slots[head.wrapping_add(i) % SIZE].store(sample.to_bits(), Relaxed);
        }
        self.0.head.store(head.wrapping_add(block.len()), Release);
    }
}

impl Reader {
    pub fn pull(&mut self, block: &mut [f32]) -> Read {
        let head = self.ring.head.load(Acquire);
        let mut tail = self.ring.tail.load(Relaxed);
        let mut waiting = head.wrapping_sub(tail);
        let keep = block.len() + self.slack;
        if waiting > keep {
            let surplus = waiting - keep;
            tail = tail.wrapping_add(surplus);
            waiting = keep;
            // What piled up before the output's first block was never due.
            if self.primed {
                self.ring.dropped.fetch_add(surplus as u64, Relaxed);
            }
        }
        if waiting < block.len() {
            block.fill(0.0);
            self.ring.tail.store(tail, Release);
            return if self.primed {
                Read::Underrun
            } else {
                Read::NotStarted
            };
        }
        for (i, sample) in block.iter_mut().enumerate() {
            *sample = f32::from_bits(self.ring.slots[tail.wrapping_add(i) % SIZE].load(Relaxed));
        }
        self.ring
            .tail
            .store(tail.wrapping_add(block.len()), Release);
        self.primed = true;
        Read::Filled
    }

    /// Frames waiting now, and frames dropped since the start.
    pub fn levels(&self) -> (usize, u64) {
        let waiting = self
            .ring
            .head
            .load(Acquire)
            .wrapping_sub(self.ring.tail.load(Relaxed));
        (waiting, self.ring.dropped.load(Relaxed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_pass_in_order() {
        let (mut w, mut r) = ring(64);
        w.push(&[0.1, 0.2, 0.3, 0.4]);
        let mut out = [0.0; 4];
        assert_eq!(r.pull(&mut out), Read::Filled);
        assert_eq!(out, [0.1, 0.2, 0.3, 0.4]);
    }

    #[test]
    fn an_empty_ring_is_an_underrun_only_after_the_first_block() {
        let (mut w, mut r) = ring(64);
        let mut out = [1.0; 4];
        assert_eq!(r.pull(&mut out), Read::NotStarted);
        assert_eq!(out, [0.0; 4]);
        w.push(&[0.5; 4]);
        assert_eq!(r.pull(&mut out), Read::Filled);
        assert_eq!(r.pull(&mut out), Read::Underrun);
        assert_eq!(out, [0.0; 4]);
    }

    #[test]
    fn the_oldest_go_when_too_much_waits() {
        let (mut w, mut r) = ring(64);
        let mut out = [0.0; 8];
        w.push(&[0.0; 8]);
        r.pull(&mut out);
        let block: Vec<f32> = (0..1000).map(|i| i as f32).collect();
        w.push(&block);
        assert_eq!(r.pull(&mut out), Read::Filled);
        // 8 + 64 frames are kept, so the first 928 went.
        assert_eq!(out[0], 928.0);
        assert_eq!(r.levels(), (64, 928));
    }

    #[test]
    fn a_full_ring_refuses_the_block_and_counts_it() {
        let (mut w, r) = ring(64);
        w.push(&vec![0.0; SIZE]);
        w.push(&[1.0; 10]);
        assert_eq!(r.levels(), (SIZE, 10));
    }

    #[test]
    fn two_threads_lose_and_reorder_nothing() {
        const TOTAL: usize = 200_000;
        let (mut w, mut r) = ring(SIZE);
        let writer = std::thread::spawn(move || {
            let mut next = 1usize;
            while next <= TOTAL {
                let waiting = w.0.head.load(Relaxed).wrapping_sub(w.0.tail.load(Acquire));
                if waiting > 1024 {
                    std::thread::yield_now();
                    continue;
                }
                let block: Vec<f32> = (next..next + 50).map(|v| v as f32).collect();
                w.push(&block);
                next += 50;
            }
        });
        let mut want = 1usize;
        let mut out = [0.0; 40];
        while want <= TOTAL {
            if r.pull(&mut out) == Read::Filled {
                for s in out {
                    assert_eq!(s, want as f32);
                    want += 1;
                }
            } else {
                std::thread::yield_now();
            }
        }
        writer.join().unwrap();
        assert_eq!(r.levels().1, 0);
    }
}
