//! The bounded queue between the MIDI callbacks and the dispatcher thread.
//!
//! A callback runs on a driver thread (WinMM), CoreMIDI's thread or midir's
//! ALSA thread. It takes only this queue's own mutex, briefly, and never
//! allocates beyond the slot (the deque is allocated once, at full capacity).
//! When the page cannot keep up, the oldest entries go: the newest values are
//! what a fader needs. Every one dropped is counted and reported to the page.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use super::wire::Received;

/// Entries held at most.
pub const CAPACITY: usize = 4096;

/// One received message, with the port and the session it was opened in.
#[derive(Clone, Debug)]
pub struct Entry {
    pub port: Arc<str>,
    pub session: u64,
    pub msg: Received,
}

pub struct Queue {
    items: Mutex<VecDeque<Entry>>,
    ready: Condvar,
    dropped: AtomicU64,
    capacity: usize,
}

impl Default for Queue {
    fn default() -> Self {
        Self::with_capacity(CAPACITY)
    }
}

impl Queue {
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            items: Mutex::new(VecDeque::with_capacity(capacity)),
            ready: Condvar::new(),
            dropped: AtomicU64::new(0),
            capacity: capacity.max(1),
        }
    }

    /// Each change is one step (a push or a drain), so a panic elsewhere while
    /// the lock was held cannot have left the deque half-updated.
    fn lock(&self) -> MutexGuard<'_, VecDeque<Entry>> {
        self.items.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Add one entry, dropping the oldest when full. Wakes the dispatcher.
    pub fn push(&self, entry: Entry) {
        {
            let mut items = self.lock();
            if items.len() >= self.capacity {
                items.pop_front();
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
            items.push_back(entry);
        }
        self.ready.notify_one();
    }

    /// Everything queued, oldest first, and the queue left empty.
    pub fn drain(&self) -> Vec<Entry> {
        self.lock().drain(..).collect()
    }

    /// Wait until something is queued, `wake()` is called, or `timeout` passes.
    pub fn wait(&self, timeout: Duration) {
        let items = self.lock();
        if items.is_empty() {
            let _ = self
                .ready
                .wait_timeout(items, timeout)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// Wake a waiting dispatcher, for shutdown.
    pub fn wake(&self) {
        self.ready.notify_all();
    }

    /// Entries dropped since the last call.
    pub fn take_dropped(&self) -> u64 {
        self.dropped.swap(0, Ordering::Relaxed)
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.lock().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn entry(v: u8) -> Entry {
        Entry {
            port: Arc::from("p"),
            session: 1,
            msg: Received::new(0.0, &[0xB0, 7, v]).unwrap(),
        }
    }

    #[test]
    fn drops_the_oldest_when_full_and_counts_it() {
        let q = Queue::with_capacity(4);
        for v in 0..6 {
            q.push(entry(v));
        }
        assert_eq!(q.len(), 4);
        assert_eq!(q.take_dropped(), 2);
        assert_eq!(q.take_dropped(), 0, "the count resets once read");
        let kept: Vec<u8> = q.drain().iter().map(|e| e.msg.bytes[2]).collect();
        assert_eq!(kept, vec![2, 3, 4, 5], "the newest values stay");
        assert_eq!(q.len(), 0);
    }

    #[test]
    fn wait_returns_at_once_when_something_is_queued() {
        let q = Queue::with_capacity(4);
        q.push(entry(1));
        let start = Instant::now();
        q.wait(Duration::from_secs(5));
        assert!(start.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn wait_wakes_on_a_push_from_another_thread() {
        let q = Arc::new(Queue::with_capacity(4));
        let q2 = Arc::clone(&q);
        let start = Instant::now();
        let t = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            q2.push(entry(1));
        });
        q.wait(Duration::from_secs(5));
        t.join().unwrap();
        assert!(start.elapsed() < Duration::from_secs(2));
    }
}
