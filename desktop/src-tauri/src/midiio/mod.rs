//! The MIDI bridge for the desktop app (#1151).
//!
//! WKWebView and WebKitGTK have no Web MIDI, and WebView2's permission handling
//! for a page on 127.0.0.1 is not something to depend on, so in the desktop app
//! the page hears MIDI from here. The bridge only moves bytes: it lists ports,
//! opens and closes them, forwards whole messages to the page in batches and
//! sends output bytes. Every rule about what a message means lives once, in
//! static/js/controller/, and is tested there.
//!
//! ## How the page hears it
//!
//! The page is served by the Python backend, so to Tauri it is a remote origin.
//! It cannot `listen` to events without a remote capability (dropin.rs has the
//! reasoning), but a `tauri::ipc::Channel` passed to an app command works: the
//! page calls `midi_io_subscribe` with one, and every batch goes down it. A
//! batch under 8192 bytes of JSON is delivered by `eval` (wire.rs keeps them
//! under). The ACL check skips channel fetches by name in tauri 2.11.0
//! (`webview/mod.rs`, "Remove this special check in v3"): re-check this at any
//! Tauri major upgrade.
//!
//! ## Sessions
//!
//! `midi_io_subscribe` starts a new session and returns its id: every port the
//! previous one opened is closed and its channel dropped. A reloaded page
//! therefore never inherits ports, and an old page's late call with a stale id
//! is refused, so nothing is opened for nobody.
//!
//! ## Threads and the one lock
//!
//! - midir's callback (WinMM's driver thread, CoreMIDI's thread, midir's ALSA
//!   thread) validates the bytes and pushes them to the queue (queue.rs). It
//!   takes only the queue's own mutex, never this module's lock, never calls
//!   into Tauri and never closes anything. It runs inside `catch_unwind`: on
//!   WinMM and CoreMIDI it is called from C, where a panic would abort the app.
//! - The dispatcher thread drains the queue, encodes batches and sends them,
//!   then waits at least 4 ms, accumulating: one `eval` per message at a
//!   thousand messages a second would flood the webview's UI thread.
//! - The watcher thread lists ports once a second (midir has no hot-plug
//!   notification). A port that vanished has its connection taken out of the
//!   state under the lock and dropped after it is released: dropping can block
//!   (ALSA joins its thread).
//! - Commands do the same: take what they need under the lock, release it,
//!   connect or close, then take it again to store the result and check the
//!   session did not change meanwhile.
//!
//! ## Linux
//!
//! Off by default (decision D1, #1148): midir's ALSA backend links
//! libasound.so.2, and an in-app update to an executable that needs a library
//! the machine lacks does not start and cannot roll back. Until a release with
//! the updater's library check has shipped, Linux builds compile this module
//! with no backend and report "linux-disabled". `--features linux-midi` builds
//! the real one.

mod backend;
mod queue;
mod watch;
mod wire;

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use backend::{Backend, InputConn, InputSink, OpenError, OutputConn};
use queue::{Entry, Queue};
use wire::{PortList, Received};

/// Error codes the page reads (static/js/controller/sources/tauriMidiSource.js).
pub const ERR_UNAVAILABLE: &str = "unavailable";
pub const ERR_STALE: &str = "stale-session";
pub const ERR_UNKNOWN_PORT: &str = "unknown-port";
pub const ERR_IN_USE: &str = "in-use";
pub const ERR_NOT_OPEN: &str = "not-open";
pub const ERR_BAD_MESSAGE: &str = "bad-message";
pub const ERR_CLOSED: &str = "closed";
/// The reason given on Linux while the bridge is off there.
pub const LINUX_DISABLED: &str = "linux-disabled";

const WATCH_EVERY: Duration = Duration::from_millis(1000);
const DISPATCH_GAP: Duration = Duration::from_millis(4);
const DISPATCH_IDLE: Duration = Duration::from_millis(500);
/// How long the exit path waits for connections to close.
const SHUTDOWN_WAIT: Duration = Duration::from_millis(400);

/// Delivers one batch to the page.
pub type SendFn = Arc<dyn Fn(Value) + Send + Sync>;

static CLOCK: OnceLock<Instant> = OnceLock::new();

/// Milliseconds from a process clock, for the page to compute deltas.
fn now_ms() -> f64 {
    CLOCK.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub available: bool,
    pub backend: &'static str,
    pub error: Option<String>,
}

enum BackendSlot {
    NotStarted,
    Ready(Arc<dyn Backend>),
    Failed(String),
}

struct Inner {
    backend: BackendSlot,
    session: u64,
    send: Option<SendFn>,
    inputs: HashMap<String, Box<dyn InputConn>>,
    outputs: HashMap<String, Arc<Mutex<Box<dyn OutputConn>>>>,
    ports: PortList,
    threads: bool,
    closed: bool,
}

type Taken = (
    Vec<Box<dyn InputConn>>,
    Vec<Arc<Mutex<Box<dyn OutputConn>>>>,
    Option<SendFn>,
);

pub struct Bridge {
    inner: Mutex<Inner>,
    queue: Arc<Queue>,
    stop: AtomicBool,
    stop_signal: (Mutex<()>, Condvar),
    panics: Arc<AtomicU64>,
    malformed: Arc<AtomicU64>,
    logged_panic: AtomicBool,
    logged_malformed: AtomicBool,
}

impl Default for Bridge {
    fn default() -> Self {
        Self::with_queue(Queue::default())
    }
}

/// Run `f`, counting a panic instead of letting it unwind. Used around the
/// whole body of the input callback, which C calls on WinMM and CoreMIDI.
fn guarded(panics: &AtomicU64, f: impl FnOnce()) {
    if catch_unwind(AssertUnwindSafe(f)).is_err() {
        panics.fetch_add(1, Ordering::Relaxed);
    }
}

impl Bridge {
    fn with_queue(queue: Queue) -> Self {
        CLOCK.get_or_init(Instant::now);
        Self {
            inner: Mutex::new(Inner {
                backend: BackendSlot::NotStarted,
                session: 0,
                send: None,
                inputs: HashMap::new(),
                outputs: HashMap::new(),
                ports: PortList::default(),
                threads: false,
                closed: false,
            }),
            queue: Arc::new(queue),
            stop: AtomicBool::new(false),
            stop_signal: (Mutex::new(()), Condvar::new()),
            panics: Arc::new(AtomicU64::new(0)),
            malformed: Arc::new(AtomicU64::new(0)),
            logged_panic: AtomicBool::new(false),
            logged_malformed: AtomicBool::new(false),
        }
    }

    /// Every update to `Inner` is a single step, so a panic elsewhere while the
    /// lock was held cannot have left it half-updated (as dropin.rs).
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn status_of(slot: &BackendSlot) -> Status {
        match slot {
            BackendSlot::Ready(b) => Status {
                available: true,
                backend: b.kind(),
                error: None,
            },
            BackendSlot::Failed(e) => Status {
                available: false,
                backend: backend::platform_kind(),
                error: Some(e.clone()),
            },
            BackendSlot::NotStarted => Status {
                available: false,
                backend: backend::platform_kind(),
                error: Some("not started".to_string()),
            },
        }
    }

    /// Make the backend on first use; nothing starts before the page asks.
    /// `make` runs outside the lock (on macOS it waits for the main thread).
    pub fn init_backend(&self, make: impl FnOnce() -> Result<Arc<dyn Backend>, String>) -> Status {
        if !matches!(self.lock().backend, BackendSlot::NotStarted) {
            return self.status();
        }
        let made = make();
        let mut inner = self.lock();
        if matches!(inner.backend, BackendSlot::NotStarted) {
            inner.backend = match made {
                Ok(b) => BackendSlot::Ready(b),
                Err(e) => {
                    if e != LINUX_DISABLED {
                        crate::shell_log(&format!("MIDI is unavailable: {e}"));
                    }
                    BackendSlot::Failed(e)
                }
            };
        }
        Self::status_of(&inner.backend)
    }

    pub fn status(&self) -> Status {
        Self::status_of(&self.lock().backend)
    }

    fn take_all(inner: &mut Inner) -> Taken {
        (
            inner.inputs.drain().map(|(_, c)| c).collect(),
            inner.outputs.drain().map(|(_, c)| c).collect(),
            inner.send.take(),
        )
    }

    /// Start a new session: close everything the previous one opened, use
    /// `send` from now on, and send the port list at once.
    pub fn subscribe(self: &Arc<Self>, send: SendFn, start_threads: bool) -> Result<u64, String> {
        let (backend, session, taken) = {
            let mut inner = self.lock();
            if inner.closed {
                return Err(ERR_CLOSED.to_string());
            }
            let BackendSlot::Ready(backend) = &inner.backend else {
                return Err(ERR_UNAVAILABLE.to_string());
            };
            let backend = Arc::clone(backend);
            inner.session += 1;
            let taken = Self::take_all(&mut inner);
            inner.send = Some(Arc::clone(&send));
            (backend, inner.session, taken)
        };
        drop(taken);
        if start_threads {
            self.start_threads();
        }
        let list = backend.list().map_err(|e| format!("backend: {e}"))?;
        {
            let mut inner = self.lock();
            if inner.session != session {
                return Err(ERR_STALE.to_string());
            }
            inner.ports = list.clone();
        }
        send(wire::ports_batch(&list));
        Ok(session)
    }

    fn check_port_id(port_id: &str) -> Result<(), String> {
        if port_id.is_empty() || port_id.len() > wire::PORT_ID_MAX_BYTES {
            return Err(ERR_UNKNOWN_PORT.to_string());
        }
        Ok(())
    }

    fn open_error(e: OpenError) -> String {
        match e {
            OpenError::UnknownPort => ERR_UNKNOWN_PORT.to_string(),
            OpenError::InUse => ERR_IN_USE.to_string(),
            OpenError::Other(msg) => format!("backend: {msg}"),
        }
    }

    /// The callback body for one input: split, validate, queue. Never panics
    /// out, never takes the state lock, never calls into Tauri.
    fn sink(&self, session: u64, port_id: &str) -> InputSink {
        let queue = Arc::clone(&self.queue);
        let panics = Arc::clone(&self.panics);
        let malformed = Arc::clone(&self.malformed);
        let port: Arc<str> = Arc::from(port_id);
        Box::new(move |bytes: &[u8]| {
            guarded(&panics, || {
                let t = now_ms();
                let bad = wire::split_messages(bytes, |m| {
                    if let Some(msg) = Received::new(t, m) {
                        queue.push(Entry {
                            port: Arc::clone(&port),
                            session,
                            msg,
                        });
                    }
                });
                if bad > 0 {
                    malformed.fetch_add(bad as u64, Ordering::Relaxed);
                }
            });
        })
    }

    /// Fetch the backend for a call in `session`, refusing a stale one.
    fn backend_for(inner: &Inner, session: u64) -> Result<Arc<dyn Backend>, String> {
        if inner.closed {
            return Err(ERR_CLOSED.to_string());
        }
        if session != inner.session || session == 0 {
            return Err(ERR_STALE.to_string());
        }
        match &inner.backend {
            BackendSlot::Ready(b) => Ok(Arc::clone(b)),
            _ => Err(ERR_UNAVAILABLE.to_string()),
        }
    }

    /// Open an input. Opening one that is open is not an error.
    pub fn open_input(&self, session: u64, port_id: &str) -> Result<(), String> {
        Self::check_port_id(port_id)?;
        let backend = {
            let inner = self.lock();
            let backend = Self::backend_for(&inner, session)?;
            if inner.inputs.contains_key(port_id) {
                return Ok(());
            }
            if !inner.ports.has_input(port_id) {
                return Err(ERR_UNKNOWN_PORT.to_string());
            }
            backend
        };
        let conn = backend
            .open_input(port_id, self.sink(session, port_id))
            .map_err(Self::open_error)?;
        let (result, surplus) = {
            let mut inner = self.lock();
            if inner.closed || inner.session != session {
                (Err(ERR_STALE.to_string()), Some(conn))
            } else if inner.inputs.contains_key(port_id) {
                (Ok(()), Some(conn))
            } else {
                inner.inputs.insert(port_id.to_string(), conn);
                (Ok(()), None)
            }
        };
        drop(surplus);
        result
    }

    pub fn close_input(&self, session: u64, port_id: &str) -> Result<(), String> {
        let taken = {
            let mut inner = self.lock();
            Self::backend_for(&inner, session)?;
            inner.inputs.remove(port_id)
        };
        drop(taken);
        Ok(())
    }

    pub fn open_output(&self, session: u64, port_id: &str) -> Result<(), String> {
        Self::check_port_id(port_id)?;
        let backend = {
            let inner = self.lock();
            let backend = Self::backend_for(&inner, session)?;
            if inner.outputs.contains_key(port_id) {
                return Ok(());
            }
            if !inner.ports.has_output(port_id) {
                return Err(ERR_UNKNOWN_PORT.to_string());
            }
            backend
        };
        let conn = backend.open_output(port_id).map_err(Self::open_error)?;
        let (result, surplus) = {
            let mut inner = self.lock();
            if inner.closed || inner.session != session {
                (Err(ERR_STALE.to_string()), Some(conn))
            } else if inner.outputs.contains_key(port_id) {
                (Ok(()), Some(conn))
            } else {
                inner
                    .outputs
                    .insert(port_id.to_string(), Arc::new(Mutex::new(conn)));
                (Ok(()), None)
            }
        };
        drop(surplus);
        result
    }

    pub fn close_output(&self, session: u64, port_id: &str) -> Result<(), String> {
        let taken = {
            let mut inner = self.lock();
            Self::backend_for(&inner, session)?;
            inner.outputs.remove(port_id)
        };
        drop(taken);
        Ok(())
    }

    /// Send channel messages to an open output. Each output has its own
    /// mutex, so a slow device never holds the state lock.
    pub fn send(&self, session: u64, port_id: &str, messages: &[Vec<u8>]) -> Result<(), String> {
        if messages.len() > wire::SEND_MAX_MESSAGES {
            return Err(format!(
                "{ERR_BAD_MESSAGE}: more than {} messages",
                wire::SEND_MAX_MESSAGES
            ));
        }
        for m in messages {
            wire::check_output(m).map_err(|e| format!("{ERR_BAD_MESSAGE}: {e}"))?;
        }
        let conn = {
            let inner = self.lock();
            Self::backend_for(&inner, session)?;
            inner
                .outputs
                .get(port_id)
                .cloned()
                .ok_or_else(|| ERR_NOT_OPEN.to_string())?
        };
        let mut out = conn.lock().unwrap_or_else(PoisonError::into_inner);
        for m in messages {
            out.send(m).map_err(|e| format!("backend: {e}"))?;
        }
        Ok(())
    }

    /// One watcher step: list ports, and on a change tell the page, closing
    /// connections to ports that are gone (outside the lock).
    fn watch_tick(&self) {
        let (backend, session, send) = {
            let inner = self.lock();
            let (BackendSlot::Ready(b), Some(send), false) =
                (&inner.backend, &inner.send, inner.closed)
            else {
                return;
            };
            (Arc::clone(b), inner.session, Arc::clone(send))
        };
        let Ok(list) = backend.list() else {
            return;
        };
        let (gone_in, gone_out, conns_in, conns_out) = {
            let mut inner = self.lock();
            if inner.session != session || inner.closed {
                return;
            }
            let diff = watch::diff(&inner.ports, &list);
            if !diff.changed {
                return;
            }
            inner.ports = list.clone();
            let mut gone_in = Vec::new();
            let mut conns_in = Vec::new();
            for id in diff.removed_inputs {
                if let Some(c) = inner.inputs.remove(&id) {
                    gone_in.push(id);
                    conns_in.push(c);
                }
            }
            let mut gone_out = Vec::new();
            let mut conns_out = Vec::new();
            for id in diff.removed_outputs {
                if let Some(c) = inner.outputs.remove(&id) {
                    gone_out.push(id);
                    conns_out.push(c);
                }
            }
            (gone_in, gone_out, conns_in, conns_out)
        };
        drop(conns_in);
        drop(conns_out);
        send(wire::ports_batch(&list));
        for id in gone_in {
            send(wire::closed_batch(&id, "in", "gone"));
        }
        for id in gone_out {
            send(wire::closed_batch(&id, "out", "gone"));
        }
    }

    /// One dispatcher step: everything queued, as batches per run of one port.
    fn dispatch_tick(&self) {
        let entries = self.queue.drain();
        let dropped = self.queue.take_dropped();
        self.log_callback_trouble();
        let (session, send) = {
            let inner = self.lock();
            (inner.session, inner.send.clone())
        };
        let Some(send) = send else {
            return;
        };
        let mut run: Vec<Received> = Vec::new();
        let mut run_port: Option<Arc<str>> = None;
        for e in entries.into_iter().filter(|e| e.session == session) {
            if run_port.as_deref() != Some(&*e.port) {
                if let Some(p) = run_port.take() {
                    for b in wire::message_batches(&p, &run) {
                        send(b);
                    }
                }
                run.clear();
                run_port = Some(Arc::clone(&e.port));
            }
            run.push(e.msg);
        }
        if let Some(p) = run_port {
            for b in wire::message_batches(&p, &run) {
                send(b);
            }
        }
        if dropped > 0 {
            send(wire::dropped_batch(dropped));
        }
    }

    /// Log a caught panic or malformed input once each, from the dispatcher,
    /// never from the callback.
    fn log_callback_trouble(&self) {
        let panics = self.panics.load(Ordering::Relaxed);
        if panics > 0 && !self.logged_panic.swap(true, Ordering::Relaxed) {
            crate::shell_log("MIDI input callback panicked; the message was dropped");
        }
        let bad = self.malformed.load(Ordering::Relaxed);
        if bad > 0 && !self.logged_malformed.swap(true, Ordering::Relaxed) {
            crate::shell_log("MIDI input delivered malformed bytes; they were dropped");
        }
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Sleep `d`, or less when shutdown begins.
    fn rest(&self, d: Duration) {
        let guard = self
            .stop_signal
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if !self.stopped() {
            let _ = self
                .stop_signal
                .1
                .wait_timeout(guard, d)
                .unwrap_or_else(PoisonError::into_inner);
        }
    }

    fn start_threads(self: &Arc<Self>) {
        {
            let mut inner = self.lock();
            if inner.threads {
                return;
            }
            inner.threads = true;
        }
        let watcher = Arc::clone(self);
        if let Err(e) = std::thread::Builder::new()
            .name("midi-watch".into())
            .spawn(move || {
                while !watcher.stopped() {
                    watcher.rest(WATCH_EVERY);
                    if watcher.stopped() {
                        break;
                    }
                    watcher.watch_tick();
                }
            })
        {
            crate::shell_log(&format!("MIDI port watcher did not start: {e}"));
        }
        let dispatcher = Arc::clone(self);
        if let Err(e) = std::thread::Builder::new()
            .name("midi-dispatch".into())
            .spawn(move || {
                while !dispatcher.stopped() {
                    dispatcher.queue.wait(DISPATCH_IDLE);
                    if dispatcher.stopped() {
                        break;
                    }
                    dispatcher.dispatch_tick();
                    dispatcher.rest(DISPATCH_GAP);
                }
            })
        {
            crate::shell_log(&format!("MIDI dispatcher did not start: {e}"));
        }
    }

    /// Stop the threads and take every connection out, for the caller to drop
    /// outside the lock. Later calls are refused with ERR_CLOSED.
    fn begin_shutdown(&self) -> Taken {
        self.stop.store(true, Ordering::SeqCst);
        self.queue.wake();
        {
            let _guard = self
                .stop_signal
                .0
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            self.stop_signal.1.notify_all();
        }
        let mut inner = self.lock();
        inner.closed = true;
        Self::take_all(&mut inner)
    }
}

/// Make the platform backend. On macOS the listing clients are made on the
/// main thread: CoreMIDI updates a client's view of the devices through the
/// run loop of the thread that made it, and Tauri's main thread runs the app's
/// run loop. Whether a client made elsewhere sees hot-plugged devices is not
/// verified, so this does not depend on it. Never called on the main thread
/// (commands are async and run this on a blocking thread), so the wait below
/// cannot deadlock.
fn make_backend(app: &tauri::AppHandle) -> Result<Arc<dyn Backend>, String> {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(backend::MidirBackend::new());
        })
        .map_err(|e| format!("main thread unavailable: {e}"))?;
        let made = rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "timed out starting CoreMIDI".to_string())?;
        made.map(|b| Arc::new(b) as Arc<dyn Backend>)
    }
    #[cfg(all(
        not(target_os = "macos"),
        any(not(target_os = "linux"), feature = "linux-midi")
    ))]
    {
        let _ = app;
        backend::MidirBackend::new().map(|b| Arc::new(b) as Arc<dyn Backend>)
    }
    #[cfg(all(target_os = "linux", not(feature = "linux-midi")))]
    {
        let _ = app;
        Err(LINUX_DISABLED.to_string())
    }
}

/// Tauri state.
#[derive(Default)]
pub struct MidiIo(Arc<Bridge>);

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

/// `{available, backend, error}`. Starts the backend on first call.
#[tauri::command]
pub async fn midi_io_status(
    app: tauri::AppHandle,
    state: tauri::State<'_, MidiIo>,
) -> Result<Status, String> {
    let bridge = Arc::clone(&state.0);
    blocking(move || Ok(bridge.init_backend(|| make_backend(&app)))).await
}

/// Start a new session on `channel` and return its id.
#[tauri::command]
pub async fn midi_io_subscribe(
    app: tauri::AppHandle,
    state: tauri::State<'_, MidiIo>,
    channel: tauri::ipc::Channel<Value>,
) -> Result<u64, String> {
    let bridge = Arc::clone(&state.0);
    blocking(move || {
        bridge.init_backend(|| make_backend(&app));
        let send: SendFn = Arc::new(move |batch| {
            // A send to a page that went away is harmless; the next subscribe
            // replaces the channel.
            let _ = channel.send(batch);
        });
        bridge.subscribe(send, true)
    })
    .await
}

#[tauri::command]
pub async fn midi_io_open_input(
    state: tauri::State<'_, MidiIo>,
    session: u64,
    port_id: String,
) -> Result<(), String> {
    let bridge = Arc::clone(&state.0);
    blocking(move || bridge.open_input(session, &port_id)).await
}

#[tauri::command]
pub async fn midi_io_close_input(
    state: tauri::State<'_, MidiIo>,
    session: u64,
    port_id: String,
) -> Result<(), String> {
    let bridge = Arc::clone(&state.0);
    blocking(move || bridge.close_input(session, &port_id)).await
}

#[tauri::command]
pub async fn midi_io_open_output(
    state: tauri::State<'_, MidiIo>,
    session: u64,
    port_id: String,
) -> Result<(), String> {
    let bridge = Arc::clone(&state.0);
    blocking(move || bridge.open_output(session, &port_id)).await
}

#[tauri::command]
pub async fn midi_io_close_output(
    state: tauri::State<'_, MidiIo>,
    session: u64,
    port_id: String,
) -> Result<(), String> {
    let bridge = Arc::clone(&state.0);
    blocking(move || bridge.close_output(session, &port_id)).await
}

#[tauri::command]
pub async fn midi_io_send(
    state: tauri::State<'_, MidiIo>,
    session: u64,
    port_id: String,
    messages: Vec<Vec<u8>>,
) -> Result<(), String> {
    let bridge = Arc::clone(&state.0);
    blocking(move || bridge.send(session, &port_id, &messages)).await
}

/// On exit (`RunEvent::Exit`): stop the threads, take every connection out and
/// close them on a thread of their own, waiting at most SHUTDOWN_WAIT. The
/// threads are not joined; the process is exiting.
pub fn shutdown(state: &MidiIo) {
    let taken = state.0.begin_shutdown();
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let closer = std::thread::Builder::new()
        .name("midi-close".into())
        .spawn(move || {
            drop(taken);
            let _ = tx.send(());
        });
    match closer {
        Ok(_) => {
            if rx.recv_timeout(SHUTDOWN_WAIT).is_err() {
                crate::shell_log("MIDI ports did not close in time at exit");
            }
        }
        Err(e) => crate::shell_log(&format!("MIDI ports not closed at exit: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::backend::{InputConn, InputSink, OpenError, OutputConn};
    use super::wire::PortInfo;
    use super::*;
    use std::sync::atomic::AtomicUsize;

    type Sinks = Arc<Mutex<HashMap<String, InputSink>>>;
    type Sent = Arc<Mutex<Vec<(String, Vec<u8>)>>>;

    struct FakeInput {
        id: String,
        sinks: Sinks,
        close_delay: Duration,
    }
    impl InputConn for FakeInput {}
    impl Drop for FakeInput {
        fn drop(&mut self) {
            std::thread::sleep(self.close_delay);
            self.sinks.lock().unwrap().remove(&self.id);
        }
    }

    struct FakeOutput {
        id: String,
        sent: Sent,
    }
    impl OutputConn for FakeOutput {
        fn send(&mut self, msg: &[u8]) -> Result<(), String> {
            self.sent
                .lock()
                .unwrap()
                .push((self.id.clone(), msg.to_vec()));
            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeBackend {
        ports: Mutex<PortList>,
        sinks: Sinks,
        opens: AtomicUsize,
        fail: Mutex<Option<OpenError>>,
        close_delay: Mutex<Duration>,
        sent: Sent,
    }

    impl FakeBackend {
        fn with_ports(inputs: &[&str], outputs: &[&str]) -> Arc<Self> {
            let b = Self::default();
            *b.ports.lock().unwrap() = PortList {
                inputs: inputs
                    .iter()
                    .map(|i| PortInfo {
                        id: i.to_string(),
                        name: format!("name {i}"),
                    })
                    .collect(),
                outputs: outputs
                    .iter()
                    .map(|i| PortInfo {
                        id: i.to_string(),
                        name: format!("name {i}"),
                    })
                    .collect(),
            };
            Arc::new(b)
        }
        fn deliver(&self, port: &str, bytes: &[u8]) {
            if let Some(s) = self.sinks.lock().unwrap().get_mut(port) {
                s(bytes);
            }
        }
        fn open_count(&self) -> usize {
            self.sinks.lock().unwrap().len()
        }
    }

    impl Backend for FakeBackend {
        fn kind(&self) -> &'static str {
            "fake"
        }
        fn list(&self) -> Result<PortList, String> {
            Ok(self.ports.lock().unwrap().clone())
        }
        fn open_input(
            &self,
            port_id: &str,
            sink: InputSink,
        ) -> Result<Box<dyn InputConn>, OpenError> {
            if let Some(e) = self.fail.lock().unwrap().clone() {
                return Err(e);
            }
            self.opens.fetch_add(1, Ordering::SeqCst);
            self.sinks.lock().unwrap().insert(port_id.to_string(), sink);
            Ok(Box::new(FakeInput {
                id: port_id.to_string(),
                sinks: Arc::clone(&self.sinks),
                close_delay: *self.close_delay.lock().unwrap(),
            }))
        }
        fn open_output(&self, port_id: &str) -> Result<Box<dyn OutputConn>, OpenError> {
            Ok(Box::new(FakeOutput {
                id: port_id.to_string(),
                sent: Arc::clone(&self.sent),
            }))
        }
    }

    struct Page {
        batches: Arc<Mutex<Vec<Value>>>,
    }
    impl Page {
        fn new() -> (Self, SendFn) {
            let batches = Arc::new(Mutex::new(Vec::new()));
            let b2 = Arc::clone(&batches);
            let send: SendFn = Arc::new(move |v| b2.lock().unwrap().push(v));
            (Self { batches }, send)
        }
        fn kinds(&self) -> Vec<String> {
            self.batches
                .lock()
                .unwrap()
                .iter()
                .map(|b| b["k"].as_str().unwrap_or("").to_string())
                .collect()
        }
        fn all(&self) -> Vec<Value> {
            self.batches.lock().unwrap().clone()
        }
    }

    fn bridge_with(fake: &Arc<FakeBackend>) -> Arc<Bridge> {
        let bridge = Arc::new(Bridge::default());
        let b: Arc<dyn Backend> = Arc::clone(fake) as Arc<dyn Backend>;
        assert!(bridge.init_backend(|| Ok(b)).available);
        bridge
    }

    #[test]
    fn an_unavailable_backend_is_reported_and_refuses_a_session() {
        let bridge = Arc::new(Bridge::default());
        let s = bridge.init_backend(|| Err(LINUX_DISABLED.to_string()));
        assert!(!s.available);
        assert_eq!(s.error.as_deref(), Some(LINUX_DISABLED));
        let (_page, send) = Page::new();
        assert_eq!(
            bridge.subscribe(send, false),
            Err(ERR_UNAVAILABLE.to_string())
        );
        let again = bridge.init_backend(|| panic!("made twice"));
        assert!(!again.available, "the first answer stands");
    }

    #[test]
    fn subscribe_sends_the_ports_and_replaces_the_session() {
        let fake = FakeBackend::with_ports(&["in-a", "in-b"], &["out-a"]);
        let bridge = bridge_with(&fake);
        let (page1, send1) = Page::new();
        let s1 = bridge.subscribe(send1, false).unwrap();
        assert_eq!(page1.kinds(), vec!["ports"]);
        assert_eq!(page1.all()[0]["inputs"][1]["id"], "in-b");
        bridge.open_input(s1, "in-a").unwrap();
        bridge.open_output(s1, "out-a").unwrap();
        assert_eq!(fake.open_count(), 1);

        let (page2, send2) = Page::new();
        let s2 = bridge.subscribe(send2, false).unwrap();
        assert!(s2 > s1);
        assert_eq!(
            fake.open_count(),
            0,
            "the previous session's ports are closed"
        );
        assert_eq!(page2.kinds(), vec!["ports"]);
        assert_eq!(
            bridge.send(s2, "out-a", &[vec![0xB0, 1, 2]]),
            Err(ERR_NOT_OPEN.to_string())
        );
        assert_eq!(page1.kinds().len(), 1, "the old page hears nothing more");
    }

    #[test]
    fn a_stale_session_is_refused() {
        let fake = FakeBackend::with_ports(&["in-a"], &["out-a"]);
        let bridge = bridge_with(&fake);
        let (_p, send) = Page::new();
        let s1 = bridge.subscribe(Arc::clone(&send), false).unwrap();
        let s2 = bridge.subscribe(send, false).unwrap();
        assert_eq!(bridge.open_input(s1, "in-a"), Err(ERR_STALE.to_string()));
        assert_eq!(bridge.open_output(s1, "out-a"), Err(ERR_STALE.to_string()));
        assert_eq!(bridge.close_input(s1, "in-a"), Err(ERR_STALE.to_string()));
        assert_eq!(bridge.open_input(0, "in-a"), Err(ERR_STALE.to_string()));
        assert!(bridge.open_input(s2, "in-a").is_ok());
        assert_eq!(fake.open_count(), 1);
    }

    #[test]
    fn open_is_idempotent_and_close_too() {
        let fake = FakeBackend::with_ports(&["in-a"], &[]);
        let bridge = bridge_with(&fake);
        let (_p, send) = Page::new();
        let s = bridge.subscribe(send, false).unwrap();
        for _ in 0..5 {
            bridge.open_input(s, "in-a").unwrap();
        }
        assert_eq!(
            fake.opens.load(Ordering::SeqCst),
            1,
            "one connection, never two handlers"
        );
        bridge.close_input(s, "in-a").unwrap();
        bridge.close_input(s, "in-a").unwrap();
        assert_eq!(fake.open_count(), 0);
    }

    #[test]
    fn unknown_and_oversized_port_ids_are_refused() {
        let fake = FakeBackend::with_ports(&["in-a"], &["out-a"]);
        let bridge = bridge_with(&fake);
        let (_p, send) = Page::new();
        let s = bridge.subscribe(send, false).unwrap();
        assert_eq!(
            bridge.open_input(s, "in-zzz"),
            Err(ERR_UNKNOWN_PORT.to_string())
        );
        assert_eq!(bridge.open_input(s, ""), Err(ERR_UNKNOWN_PORT.to_string()));
        let long = "x".repeat(wire::PORT_ID_MAX_BYTES + 1);
        assert_eq!(
            bridge.open_input(s, &long),
            Err(ERR_UNKNOWN_PORT.to_string())
        );
        assert_eq!(
            bridge.open_output(s, "in-a"),
            Err(ERR_UNKNOWN_PORT.to_string())
        );
        assert_eq!(fake.opens.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_port_another_program_holds_is_in_use() {
        let fake = FakeBackend::with_ports(&["in-a"], &[]);
        *fake.fail.lock().unwrap() = Some(OpenError::InUse);
        let bridge = bridge_with(&fake);
        let (_p, send) = Page::new();
        let s = bridge.subscribe(send, false).unwrap();
        assert_eq!(bridge.open_input(s, "in-a"), Err(ERR_IN_USE.to_string()));
        *fake.fail.lock().unwrap() = Some(OpenError::Other("driver said no".into()));
        assert_eq!(
            bridge.open_input(s, "in-a"),
            Err("backend: driver said no".to_string())
        );
    }

    #[test]
    fn messages_reach_the_page_in_order_and_garbage_does_not() {
        let fake = FakeBackend::with_ports(&["in-a", "in-b"], &[]);
        let bridge = bridge_with(&fake);
        let (page, send) = Page::new();
        let s = bridge.subscribe(send, false).unwrap();
        bridge.open_input(s, "in-a").unwrap();
        bridge.open_input(s, "in-b").unwrap();
        fake.deliver("in-a", &[0x90, 60, 100]);
        fake.deliver("in-a", &[0xF8]);
        fake.deliver("in-a", &[0x90, 60]);
        fake.deliver("in-b", &[0xB0, 7, 1]);
        fake.deliver("in-a", &[0x80, 60, 0, 0xB0, 1, 2]);
        bridge.dispatch_tick();
        let ms: Vec<Value> = page.all().into_iter().filter(|b| b["k"] == "m").collect();
        assert_eq!(ms.len(), 3, "one batch per run of one port");
        assert_eq!(ms[0]["p"], "in-a");
        assert_eq!(ms[0]["d"].as_array().unwrap().len(), 4);
        assert_eq!(ms[1]["p"], "in-b");
        assert_eq!(ms[2]["d"].as_array().unwrap().len(), 8);
        assert_eq!(ms[2]["d"][5], 0xB0);
        assert!(bridge.malformed.load(Ordering::Relaxed) >= 3);
    }

    #[test]
    fn entries_from_an_old_session_are_dropped() {
        let fake = FakeBackend::with_ports(&["in-a"], &[]);
        let bridge = bridge_with(&fake);
        let (page, send) = Page::new();
        let s1 = bridge.subscribe(Arc::clone(&send), false).unwrap();
        bridge.queue.push(Entry {
            port: Arc::from("in-a"),
            session: s1,
            msg: Received::new(0.0, &[0x90, 1, 1]).unwrap(),
        });
        bridge.subscribe(send, false).unwrap();
        bridge.dispatch_tick();
        assert!(!page.kinds().contains(&"m".to_string()));
    }

    #[test]
    fn an_overflow_is_reported_to_the_page() {
        let fake = FakeBackend::with_ports(&["in-a"], &[]);
        let bridge = Arc::new(Bridge::with_queue(Queue::with_capacity(8)));
        let b: Arc<dyn Backend> = Arc::clone(&fake) as Arc<dyn Backend>;
        bridge.init_backend(|| Ok(b));
        let (page, send) = Page::new();
        let s = bridge.subscribe(send, false).unwrap();
        bridge.open_input(s, "in-a").unwrap();
        for v in 0..20u8 {
            fake.deliver("in-a", &[0xB0, 7, v]);
        }
        bridge.dispatch_tick();
        let all = page.all();
        let dropped = all
            .iter()
            .find(|b| b["k"] == "dropped")
            .expect("a dropped notice");
        assert_eq!(dropped["n"], 12);
        let m = all.iter().find(|b| b["k"] == "m").unwrap();
        assert_eq!(m["d"][3], 12, "the newest values are kept");
    }

    #[test]
    fn a_vanished_port_is_closed_outside_the_lock_and_reported() {
        let fake = FakeBackend::with_ports(&["in-a", "in-b"], &["out-a"]);
        *fake.close_delay.lock().unwrap() = Duration::from_millis(300);
        let bridge = bridge_with(&fake);
        let (page, send) = Page::new();
        let s = bridge.subscribe(send, false).unwrap();
        bridge.open_input(s, "in-a").unwrap();
        bridge.open_output(s, "out-a").unwrap();
        *fake.ports.lock().unwrap() = PortList {
            inputs: vec![PortInfo {
                id: "in-b".into(),
                name: "name in-b".into(),
            }],
            outputs: vec![],
        };
        let b2 = Arc::clone(&bridge);
        let watcher = std::thread::spawn(move || b2.watch_tick());
        std::thread::sleep(Duration::from_millis(50));
        let start = Instant::now();
        assert!(bridge.status().available);
        bridge.open_input(s, "in-b").unwrap();
        assert!(
            start.elapsed() < Duration::from_millis(200),
            "a command waited for a slow close: {:?}",
            start.elapsed()
        );
        watcher.join().unwrap();
        let kinds = page.kinds();
        assert_eq!(kinds, vec!["ports", "ports", "closed", "closed"]);
        let all = page.all();
        assert_eq!(all[2]["p"], "in-a");
        assert_eq!(all[2]["dir"], "in");
        assert_eq!(all[3]["dir"], "out");
        assert_eq!(
            bridge.open_input(s, "in-a"),
            Err(ERR_UNKNOWN_PORT.to_string())
        );
    }

    #[test]
    fn shutdown_with_a_slow_close_does_not_deadlock() {
        let fake = FakeBackend::with_ports(&["in-a", "in-b"], &[]);
        *fake.close_delay.lock().unwrap() = Duration::from_millis(200);
        let bridge = bridge_with(&fake);
        let (_p, send) = Page::new();
        let s = bridge.subscribe(send, true).unwrap();
        bridge.open_input(s, "in-a").unwrap();
        bridge.open_input(s, "in-b").unwrap();
        let state = MidiIo(Arc::clone(&bridge));
        let b2 = Arc::clone(&bridge);
        let caller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            let start = Instant::now();
            let r = b2.open_input(s, "in-a");
            (r, start.elapsed())
        });
        let start = Instant::now();
        shutdown(&state);
        let took = start.elapsed();
        let (r, waited) = caller.join().unwrap();
        assert!(took < Duration::from_millis(1000), "shutdown took {took:?}");
        assert!(
            waited < Duration::from_millis(150),
            "a command waited {waited:?}"
        );
        assert_eq!(r, Err(ERR_CLOSED.to_string()));
        assert!(bridge.stopped());
        let (_p2, send2) = Page::new();
        assert_eq!(bridge.subscribe(send2, false), Err(ERR_CLOSED.to_string()));
    }

    #[test]
    fn send_refuses_sysex_system_messages_and_too_many() {
        let fake = FakeBackend::with_ports(&[], &["out-a"]);
        let bridge = bridge_with(&fake);
        let (_p, send) = Page::new();
        let s = bridge.subscribe(send, false).unwrap();
        assert_eq!(
            bridge.send(s, "out-a", &[vec![0xB0, 1, 2]]),
            Err(ERR_NOT_OPEN.to_string())
        );
        bridge.open_output(s, "out-a").unwrap();
        assert!(bridge
            .send(s, "out-a", &[vec![0xF0, 0x7E, 0xF7]])
            .unwrap_err()
            .starts_with(ERR_BAD_MESSAGE));
        assert!(bridge.send(s, "out-a", &[vec![0xFF]]).is_err());
        let many = vec![vec![0xB0u8, 1, 2]; wire::SEND_MAX_MESSAGES + 1];
        assert!(bridge.send(s, "out-a", &many).is_err());
        assert!(
            fake.sent.lock().unwrap().is_empty(),
            "nothing went out from a refused call"
        );
        bridge
            .send(s, "out-a", &[vec![0xB0, 48, 127], vec![0x90, 1, 0]])
            .unwrap();
        assert_eq!(fake.sent.lock().unwrap().len(), 2);
    }

    #[test]
    fn a_panic_inside_the_callback_body_is_caught_and_counted() {
        let panics = AtomicU64::new(0);
        guarded(&panics, || panic!("boom, on purpose"));
        guarded(&panics, || {});
        assert_eq!(panics.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn status_names_this_platform_before_the_backend_starts() {
        let bridge = Bridge::default();
        let s = bridge.status();
        assert!(!s.available);
        assert_eq!(s.backend, backend::platform_kind());
    }
}
