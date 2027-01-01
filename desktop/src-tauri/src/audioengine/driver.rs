//! The one thread that talks to the audio driver, and time limits on it.
//!
//! An audio driver is code from someone else running in this process, and it
//! can take seconds or never answer. Every call to it is a job for this
//! thread, and the caller waits for at most a given time. A job that runs over
//! is given up, not forgotten: until it returns, later calls are refused at
//! once, and if it returns after all, what it opened is closed and the engine
//! works again.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

use super::backend::{Backend, Stream};

/// What the driver thread owns.
pub struct Side {
    pub backend: Box<dyn Backend>,
    /// The open stream and the run it belongs to.
    pub stream: Option<(u64, Box<dyn Stream>)>,
}

impl Side {
    /// Close the stream of `run`. A later run's stream is left alone.
    pub fn close(&mut self, run: u64) {
        if self.stream.as_ref().is_some_and(|(id, _)| *id == run) {
            self.stream = None;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallError {
    /// No answer in time, or an earlier call still has none.
    TimedOut,
    /// The call panicked, or the thread is gone.
    Failed,
}

type Job = Box<dyn FnOnce(&mut Side) + Send>;

enum Answer<T> {
    Waiting,
    Ready(T),
    Panicked,
    /// The caller stopped waiting.
    GivenUp,
}

pub struct Driver {
    jobs: Sender<Job>,
    /// Calls given up that the driver has not come back from.
    hung: Arc<AtomicUsize>,
    kind: &'static str,
}

impl Driver {
    /// Start the thread and make the backend on it.
    pub fn start(
        make: impl FnOnce() -> Result<Box<dyn Backend>, String> + Send + 'static,
        limit: Duration,
    ) -> Result<Self, String> {
        let (jobs, inbox) = channel::<Job>();
        let (made_tx, made_rx) = channel::<Result<&'static str, String>>();
        std::thread::Builder::new()
            .name("audio-driver".into())
            .spawn(move || {
                let backend = match catch_unwind(AssertUnwindSafe(make)) {
                    Ok(Ok(backend)) => backend,
                    Ok(Err(e)) => {
                        let _ = made_tx.send(Err(e));
                        return;
                    }
                    Err(_) => {
                        let _ = made_tx.send(Err("the audio backend panicked".into()));
                        return;
                    }
                };
                let _ = made_tx.send(Ok(backend.kind()));
                let mut side = Side {
                    backend,
                    stream: None,
                };
                // Ends when the Driver is dropped, which closes the stream.
                while let Ok(job) = inbox.recv() {
                    job(&mut side);
                }
            })
            .map_err(|e| format!("the audio driver thread did not start: {e}"))?;
        let kind = made_rx
            .recv_timeout(limit)
            .map_err(|_| "the audio system did not answer in time".to_string())??;
        Ok(Self {
            jobs,
            hung: Arc::new(AtomicUsize::new(0)),
            kind,
        })
    }

    pub fn kind(&self) -> &'static str {
        self.kind
    }

    /// A call was given up and the driver has not come back from it.
    pub fn is_hung(&self) -> bool {
        self.hung.load(Ordering::SeqCst) > 0
    }

    /// Run `work` on the driver thread and wait at most `limit`. If the limit
    /// passes and `work` finishes later, `undo` takes back what it did.
    pub fn call<T: Send + 'static>(
        &self,
        limit: Duration,
        work: impl FnOnce(&mut Side) -> T + Send + 'static,
        undo: impl FnOnce(&mut Side) + Send + 'static,
    ) -> Result<T, CallError> {
        if self.is_hung() {
            return Err(CallError::TimedOut);
        }
        let cell = Arc::new((Mutex::new(Answer::Waiting), Condvar::new()));
        let job_cell = Arc::clone(&cell);
        let hung = Arc::clone(&self.hung);
        let job: Job = Box::new(move |side| {
            let (slot, ready) = &*job_cell;
            let given_up = matches!(
                *slot.lock().unwrap_or_else(PoisonError::into_inner),
                Answer::GivenUp
            );
            if given_up {
                // Waited behind a call that hung. Nobody wants it any more.
                hung.fetch_sub(1, Ordering::SeqCst);
                return;
            }
            let result = catch_unwind(AssertUnwindSafe(|| work(side)));
            let mut answer = slot.lock().unwrap_or_else(PoisonError::into_inner);
            if matches!(*answer, Answer::GivenUp) {
                drop(answer);
                let _ = catch_unwind(AssertUnwindSafe(|| undo(side)));
                crate::shell_log("audio engine: the audio driver answered after its time limit");
                hung.fetch_sub(1, Ordering::SeqCst);
                return;
            }
            *answer = match result {
                Ok(value) => Answer::Ready(value),
                Err(_) => Answer::Panicked,
            };
            ready.notify_one();
        });
        if self.jobs.send(job).is_err() {
            return Err(CallError::Failed);
        }
        let deadline = Instant::now() + limit;
        let (slot, ready) = &*cell;
        let mut answer = slot.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            match std::mem::replace(&mut *answer, Answer::Waiting) {
                Answer::Ready(value) => return Ok(value),
                Answer::Panicked => return Err(CallError::Failed),
                Answer::Waiting | Answer::GivenUp => {}
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                // Counted under the slot's lock, so the driver thread can only
                // take it off after it is on.
                self.hung.fetch_add(1, Ordering::SeqCst);
                *answer = Answer::GivenUp;
                return Err(CallError::TimedOut);
            }
            answer = ready
                .wait_timeout(answer, left)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }
}
