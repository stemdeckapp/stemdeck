//! One StemDeck desktop app per computer (#1166).
//!
//! Two shells on one library both read and write `user-data.json`, and one
//! save can replace the other's half-written file. So only one StemDeck
//! desktop app may run on a computer at a time, for every user and session
//! together: with the portable build, two users can point at one library.
//! The installed and the portable build share the guard.
//!
//! A debug build (`cargo build`, `cargo tauri dev`) skips the guard, so a
//! developer can run one next to the installed app. That is decided by
//! [`ENFORCED`], a constant: nothing read at run time lifts the guard in a
//! release build.
//!
//! The guard is taken first thing in main, before the data folder or Tauri
//! is touched ([`claim`]), and held until the process ends:
//!
//! - Windows: a named mutex in `Global\`, which every session shares. Only
//!   one process can own it, and Windows releases it when that process ends.
//!   Ownership decides, not existence: a handle another launch left open
//!   does not count. A mutex this process may not open (ACCESS_DENIED, which
//!   a StemDeck of another user or one run as administrator gives) counts as
//!   another instance.
//! - Linux and macOS: an exclusive `flock` on `/tmp/app.stemdeck.desktop.lock`,
//!   which every user shares. The kernel releases it when the process ends.
//!   No D-Bus: a missing session bus does not lift the guard.
//!
//! A launch that finds the guard held wakes the owner, waits for it to say
//! its window is on screen, and exits. Waking works within one session only
//! (Windows: named events in `Local\`; Linux and macOS: a socket only this
//! user can use), since a window in another session cannot be brought
//! forward. When there is no owner in this session, or it does not answer,
//! the launch says so in a message: it never exits silently.
//!
//! If the guard cannot be checked at all, the launch does not start and says
//! why (fail-safe). Starting unguarded could let two run over one library;
//! refusing costs a start, and whoever could break the guard (a squatted
//! name or lock file) could block StemDeck by holding it anyway.
//!
//! The decision is a set of pure functions ([`decide`], [`launch_for`],
//! [`after_wake`]), tested arm by arm. The one launch that has to start while
//! another StemDeck is still alive is the relaunch after an in-app update:
//! the updater passes [`relaunch_args`], and the new process waits, bounded,
//! for the guard. If the old one never lets go, the new one says so and
//! exits; the update is already installed.

use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};

/// Marks a launch made by the updater, followed by the old process's pid.
const WAIT_FOR_EXIT_ARG: &str = "--wait-for-exit";

/// How long a relaunched StemDeck waits for the one that started it. The old
/// process only stops MIDI (at most 400 ms, midiio::SHUTDOWN_WAIT) and Tauri
/// after the relaunch, so a normal handover takes well under a second. Past
/// this, the old one is hung, not exiting.
pub const RELAUNCH_WAIT: Duration = Duration::from_secs(60);

/// How long a second launch waits for the first to show its window. A first
/// launch that is still starting answers once its window exists, which a
/// cold start can take a few seconds to reach.
const SHOWN_WAIT: Duration = Duration::from_secs(5);

/// Whether this build refuses a second instance: release builds only. A
/// constant, so it cannot be read from the environment or a setting.
pub const ENFORCED: bool = cfg!(not(debug_assertions));

/// What this launch does after [`claim`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Launch {
    /// Start normally.
    Run,
    /// Another StemDeck has this launch, or a message has said why this one
    /// does not start: exit now, before Tauri.
    Exit,
    /// Linux and macOS: show this message, then exit. A native dialog needs
    /// GTK there, so Tauri starts only to show it, without the main window,
    /// the data folder or the backend.
    #[cfg_attr(windows, allow(dead_code))]
    Notify(Notice),
}

// ── The decision, as pure functions ──

/// How taking the guard went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Claim {
    /// This process owns it, until it ends.
    Won,
    /// Another process owns it.
    Held,
    /// It exists and this process may not open it: another StemDeck, of
    /// another user or run as administrator (Windows).
    #[cfg_attr(unix, allow(dead_code))]
    Denied,
    /// It could not be checked (the OS error code).
    Failed(i32),
}

/// Whether a launch that lost can reach the owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Wake {
    /// The owner is in this session and can be woken.
    Ready,
    /// The owner is not in this session (another user, another session).
    NoOwnerHere,
    /// The way to wake it could not be set up.
    Unavailable,
}

/// What a launch does about how the guard went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    /// Start; this process owns the guard.
    Run,
    /// Wake the owner, then wait for it to show its window.
    WakeOwner,
    /// Show this message, then exit.
    Tell(Notice),
}

/// Why a launch that does not start says so.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    /// An update relaunch whose previous version never let go.
    RelaunchBlocked,
    /// The guard exists and this process may not open it.
    OtherRights,
    /// The guard is held, and its owner is not in this session.
    OtherSession,
    /// The way to wake the owner could not be set up or used.
    CannotWake,
    /// The owner was woken and did not show its window.
    NotResponding,
    /// The guard could not be checked; the launch does not start.
    GuardUnavailable,
}

/// How long a launch waits for the guard: a relaunch for the old process to
/// let go, any other launch not at all.
pub(crate) fn guard_wait(relaunch: bool) -> Duration {
    if relaunch {
        RELAUNCH_WAIT
    } else {
        Duration::ZERO
    }
}

/// The step for how the guard went.
pub(crate) fn decide(claim: &Claim, relaunch: bool, wake: Wake) -> Step {
    match claim {
        Claim::Won => Step::Run,
        // The update is installed; handing this launch to a process that is
        // not exiting would leave nothing on screen at all.
        Claim::Held if relaunch => Step::Tell(Notice::RelaunchBlocked),
        Claim::Held => match wake {
            Wake::Ready => Step::WakeOwner,
            Wake::NoOwnerHere => Step::Tell(Notice::OtherSession),
            Wake::Unavailable => Step::Tell(Notice::CannotWake),
        },
        Claim::Denied => Step::Tell(Notice::OtherRights),
        // Fail-safe: see the module documentation.
        Claim::Failed(_) => Step::Tell(Notice::GuardUnavailable),
    }
}

/// Whether the process starts after `step`.
pub(crate) fn launch_for(step: Step) -> Launch {
    match step {
        Step::Run => Launch::Run,
        Step::WakeOwner | Step::Tell(_) => Launch::Exit,
    }
}

/// What a woken owner's answer means: nothing to say once it showed its
/// window, a message otherwise. Never a silent exit.
pub(crate) fn after_wake(signalled: bool, shown: bool) -> Option<Notice> {
    match (signalled, shown) {
        (true, true) => None,
        (true, false) => Some(Notice::NotResponding),
        (false, _) => Some(Notice::CannotWake),
    }
}

/// The title and text of each message.
pub fn notice_text(notice: Notice) -> (&'static str, &'static str) {
    match notice {
        Notice::RelaunchBlocked => (
            "StemDeck could not restart",
            if cfg!(windows) {
                "The update is installed, but the previous StemDeck has not closed \
                 after a minute, so the updated one cannot open yet.\n\n\
                 Close the previous StemDeck (in Task Manager if no window is left), \
                 then start StemDeck again."
            } else {
                "The update is installed, but the previous StemDeck has not closed \
                 after a minute, so the updated one cannot open yet.\n\n\
                 Close the previous StemDeck (with your system monitor if no window \
                 is left), then start StemDeck again."
            },
        ),
        Notice::OtherRights => (
            "StemDeck is already running",
            "StemDeck is already running on this computer, for another user or with \
             administrator rights, so this copy does not start and cannot bring that \
             window forward.\n\n\
             Switch to the open StemDeck, or ask whoever started it to close it, then \
             start StemDeck again.",
        ),
        Notice::OtherSession => (
            "StemDeck is already running",
            "StemDeck is already running for another user on this computer. Only one \
             StemDeck can run on a computer at a time, so that two never save over one \
             library.\n\n\
             Ask that user to close StemDeck, then start it again.",
        ),
        Notice::CannotWake => (
            "StemDeck is already running",
            "StemDeck is already open, but this copy could not reach it to bring its \
             window forward.\n\n\
             Switch to the open StemDeck window, or close it and start StemDeck again.",
        ),
        Notice::NotResponding => (
            "StemDeck is not responding",
            if cfg!(windows) {
                "StemDeck is already running, but it did not answer, so its window \
                 could not be brought forward.\n\n\
                 If no StemDeck window is open, end StemDeck in Task Manager \
                 (Ctrl+Shift+Esc), then start StemDeck again."
            } else {
                "StemDeck is already running, but it did not answer, so its window \
                 could not be brought forward.\n\n\
                 If no StemDeck window is open, end StemDeck with your system monitor \
                 (or `pkill -x StemDeck` in a terminal), then start StemDeck again."
            },
        ),
        Notice::GuardUnavailable => (
            "StemDeck cannot start",
            if cfg!(windows) {
                "StemDeck could not check whether another StemDeck is already running, \
                 so it does not start: two would save over one library. \
                 logs/setup.log has the Windows error.\n\n\
                 Restart the computer, then start StemDeck again."
            } else {
                "StemDeck could not check whether another StemDeck is already running, \
                 because /tmp/app.stemdeck.desktop.lock cannot be used, so it does not \
                 start: two would save over one library. logs/setup.log has the error.\n\n\
                 If no StemDeck is running, remove that file (or restart the computer), \
                 then start StemDeck again."
            },
        ),
    }
}

fn log_notice(notice: Notice, claim: &Claim) {
    crate::shell_log(&match notice {
        Notice::RelaunchBlocked => {
            "relaunch: the previous StemDeck still holds the guard after the wait".to_string()
        }
        Notice::OtherRights => {
            "single instance: another StemDeck runs with other rights".to_string()
        }
        Notice::OtherSession => {
            "single instance: another StemDeck runs for another user or session".to_string()
        }
        Notice::CannotWake => "single instance: could not reach the running StemDeck".to_string(),
        Notice::NotResponding => {
            "single instance: the running StemDeck did not show its window".to_string()
        }
        Notice::GuardUnavailable => {
            format!("single instance: the guard could not be checked ({claim:?}); not starting")
        }
    });
}

/// The arguments the updater starts the new executable with.
pub fn relaunch_args(old_pid: u32) -> [String; 2] {
    [WAIT_FOR_EXIT_ARG.to_string(), old_pid.to_string()]
}

/// The process the updater relaunched this one from, from this launch's
/// arguments (without the program name). None for an ordinary launch.
fn pid_to_wait_for(args: &[String]) -> Option<u32> {
    let at = args.iter().position(|a| a == WAIT_FOR_EXIT_ARG)?;
    let pid = args.get(at + 1)?.parse::<u32>().ok()?;
    (pid != 0 && pid != std::process::id()).then_some(pid)
}

/// Decides whether this launch may start. Called first thing in main, on the
/// main thread, before anything reads or writes the data folder. A debug
/// build always runs.
pub fn claim(args: &[String]) -> Launch {
    if !ENFORCED {
        return Launch::Run;
    }
    platform::claim(pid_to_wait_for(args))
}

pub use platform::listen;

fn log_relaunch(relaunch: Option<u32>, started: Instant) {
    if let Some(pid) = relaunch {
        crate::shell_log(&format!(
            "relaunch: took over from the previous StemDeck (pid {pid}) after {} ms",
            started.elapsed().as_millis()
        ));
    }
}

/// Brings the window forward on the main thread and reports whether it is
/// visible afterwards. False when the main thread does not run it within
/// SHOWN_WAIT: an owner whose event loop is stuck or gone never answers, so
/// the second launch says it does not respond instead of exiting silently.
fn answer_on_main_thread<R: Runtime>(app: &AppHandle<R>) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    let on_main = app.clone();
    let posted = app.run_on_main_thread(move || {
        let visible = bring_forward(&on_main)
            && on_main
                .get_webview_window("main")
                .is_some_and(|w| w.is_visible().unwrap_or(false));
        let _ = tx.send(visible);
    });
    if let Err(e) = posted {
        crate::shell_log(&format!(
            "single instance: cannot answer a second launch: {e}"
        ));
        return false;
    }
    match rx.recv_timeout(SHOWN_WAIT) {
        Ok(true) => true,
        Ok(false) => {
            crate::shell_log("single instance: the window could not be shown to a second launch");
            false
        }
        Err(_) => {
            crate::shell_log("single instance: the main thread did not answer a second launch");
            false
        }
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS, HANDLE,
        WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, ResetEvent, SetEvent, WaitForSingleObject, INFINITE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, MessageBoxW, ASFW_ANY, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND,
    };

    /// The named objects a launch uses. Tests pass names of their own.
    pub(super) struct Names<'a> {
        /// The guard, in `Global\`: one for every session on the computer.
        /// A named mutex there needs no privilege; only file-mapping and
        /// symbolic-link objects do ("Kernel object namespaces", Win32 docs).
        pub guard: &'a str,
        /// In `Local\`: set by a second launch, waited on by the first. A
        /// window in another session cannot be brought forward, so waking
        /// stays within the session.
        pub show: &'a str,
        /// In `Local\`: set by the first once its window is on screen,
        /// waited on by the second.
        pub shown: &'a str,
    }

    const NAMES: Names<'static> = Names {
        guard: "Global\\app.stemdeck.desktop-instance",
        show: "Local\\app.stemdeck.desktop-show",
        shown: "Local\\app.stemdeck.desktop-shown",
    };

    /// The owned guard. Never closed in the app: Windows releases it when the
    /// process ends, however it ends.
    pub(super) struct Guard(#[allow(dead_code)] usize);

    /// The first instance's guard and events, for [`listen`].
    pub(super) struct Owner {
        _guard: Guard,
        show: Option<Event>,
        shown: Option<Event>,
    }

    static OWNER: OnceLock<Owner> = OnceLock::new();

    pub(super) fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    /// A wait in milliseconds, below INFINITE.
    fn millis(d: Duration) -> u32 {
        u32::try_from(d.as_millis())
            .unwrap_or(INFINITE - 1)
            .min(INFINITE - 1)
    }

    /// Owns the named mutex `name`, waiting at most `wait`. Ownership, not
    /// existence, decides: a handle another launch still has open does not
    /// count, and a mutex whose owner ended (WAIT_ABANDONED) is taken.
    ///
    /// Ownership belongs to the calling thread, so the app calls this on the
    /// main thread, which lives as long as the process.
    pub(super) fn acquire(name: &str, wait: Duration) -> (Claim, Option<Guard>) {
        let wide = to_wide(name);
        // SAFETY: plain Win32 calls; the name outlives them, and a handle
        // that is not kept is closed here.
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, wide.as_ptr());
            if handle.is_null() {
                let code = GetLastError();
                return if code == ERROR_ACCESS_DENIED {
                    (Claim::Denied, None)
                } else {
                    (Claim::Failed(code as i32), None)
                };
            }
            match WaitForSingleObject(handle, millis(wait)) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => (Claim::Won, Some(Guard(handle as usize))),
                WAIT_TIMEOUT => {
                    CloseHandle(handle);
                    (Claim::Held, None)
                }
                _ => {
                    let code = GetLastError();
                    CloseHandle(handle);
                    (Claim::Failed(code as i32), None)
                }
            }
        }
    }

    /// A named event. The handle is kept for the process's life.
    pub(super) struct Event(usize);

    impl Event {
        /// Creates the event, or opens it if it exists; the flag says which.
        /// `manual`: it stays set until reset, and wakes every waiter.
        pub(super) fn create(name: &str, manual: bool) -> Option<(Event, bool)> {
            let wide = to_wide(name);
            // SAFETY: plain Win32 calls; the name outlives them.
            unsafe {
                let handle = CreateEventW(std::ptr::null(), i32::from(manual), 0, wide.as_ptr());
                let existed = GetLastError() == ERROR_ALREADY_EXISTS;
                (!handle.is_null()).then_some((Event(handle as usize), existed))
            }
        }

        fn handle(&self) -> HANDLE {
            self.0 as HANDLE
        }

        /// Wakes the first instance. Hands it the right to take the
        /// foreground first, which Windows gives only to the process the
        /// person just started.
        pub(super) fn signal(&self) -> bool {
            // SAFETY: a plain Win32 call.
            unsafe { AllowSetForegroundWindow(ASFW_ANY) };
            self.set()
        }

        pub(super) fn set(&self) -> bool {
            // SAFETY: a plain Win32 call on a handle this process holds.
            unsafe { SetEvent(self.handle()) != 0 }
        }

        pub(super) fn reset(&self) -> bool {
            // SAFETY: a plain Win32 call on a handle this process holds.
            unsafe { ResetEvent(self.handle()) != 0 }
        }

        /// True once signalled; None waits without end.
        pub(super) fn wait(&self, limit: Option<Duration>) -> bool {
            let ms = limit.map_or(INFINITE, millis);
            // SAFETY: a plain Win32 call on a handle this process holds.
            unsafe { WaitForSingleObject(self.handle(), ms) == WAIT_OBJECT_0 }
        }
    }

    fn message_box(title: &str, text: &str) {
        let (title, text) = (to_wide(title), to_wide(text));
        // SAFETY: a plain Win32 call; both strings outlive it.
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONWARNING | MB_SETFOREGROUND,
            );
        }
    }

    /// The whole claim against `names`. `tell` shows a message; the owner's
    /// guard and events come back for [`listen`].
    pub(super) fn claim_named(
        relaunch: Option<u32>,
        names: &Names,
        tell: &mut dyn FnMut(Notice),
    ) -> (Launch, Option<Owner>) {
        // Before the guard: whoever owns the guard has both open, so a
        // launch in its session always finds them. Created here by this
        // launch means no owner in this session.
        let show = Event::create(names.show, false);
        let shown = Event::create(names.shown, true);
        let wake = match (&show, &shown) {
            (Some((_, true)), Some(_)) => Wake::Ready,
            (Some((_, false)), Some(_)) => Wake::NoOwnerHere,
            _ => Wake::Unavailable,
        };
        let started = Instant::now();
        let (claim, guard) = acquire(names.guard, guard_wait(relaunch.is_some()));
        let step = decide(&claim, relaunch.is_some(), wake);
        let (show, shown) = (show.map(|(e, _)| e), shown.map(|(e, _)| e));
        let mut owner = None;
        match step {
            Step::Run => {
                log_relaunch(relaunch, started);
                if show.is_none() || shown.is_none() {
                    crate::shell_log(
                        "single instance: no wake events; a second launch cannot bring this \
                         window forward",
                    );
                }
                owner = guard.map(|guard| Owner {
                    _guard: guard,
                    show,
                    shown,
                });
            }
            Step::WakeOwner => {
                let notice = match (&show, &shown) {
                    (Some(show), Some(shown)) => {
                        // Cleared first, so an answer to an earlier launch
                        // does not count as one to this launch.
                        shown.reset();
                        let signalled = show.signal();
                        let answered = signalled && shown.wait(Some(SHOWN_WAIT));
                        after_wake(signalled, answered)
                    }
                    _ => Some(Notice::CannotWake),
                };
                if let Some(notice) = notice {
                    log_notice(notice, &claim);
                    tell(notice);
                }
            }
            Step::Tell(notice) => {
                log_notice(notice, &claim);
                tell(notice);
            }
        }
        (launch_for(step), owner)
    }

    pub(super) fn claim(relaunch: Option<u32>) -> Launch {
        let (launch, owner) = claim_named(relaunch, &NAMES, &mut |notice| {
            let (title, text) = notice_text(notice);
            message_box(title, text);
        });
        if let Some(owner) = owner {
            let _ = OWNER.set(owner);
        }
        launch
    }

    /// Brings the window forward each time a second launch signals, and sets
    /// `shown` once it is on screen. Called in setup once the main window
    /// exists; a signal that came earlier is still pending and is answered
    /// at once.
    pub fn listen<R: Runtime>(app: &AppHandle<R>) {
        let Some(Owner {
            show: Some(show),
            shown: Some(shown),
            ..
        }) = OWNER.get()
        else {
            return;
        };
        let app = app.clone();
        let spawned = std::thread::Builder::new()
            .name("second-launch".into())
            .spawn(move || {
                while show.wait(None) {
                    crate::shell_log("another launch of StemDeck: showing this window instead");
                    if answer_on_main_thread(&app) {
                        shown.set();
                    }
                }
                crate::shell_log("single instance: stopped listening for a second launch");
            });
        if let Err(e) = spawned {
            crate::shell_log(&format!(
                "single instance: cannot listen for a second launch: {e}"
            ));
        }
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::ffi::CString;
    use std::io::{Read, Write};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::sync::OnceLock;

    /// The paths a launch uses. Tests pass paths of their own.
    pub(super) struct Names<'a> {
        /// The guard: a lock file every user on the computer shares.
        pub guard: &'a str,
        /// Where the owner listens for a second launch of the same user.
        pub socket: &'a str,
    }

    /// In /tmp, which every user shares, and which systemd-tmpfiles never
    /// ages out while it is locked (tmpfiles.d: an entry with a BSD lock
    /// held is skipped).
    const LOCK_PATH: &str = "/tmp/app.stemdeck.desktop.lock";

    /// One per user, so that only this user's StemDeck answers.
    fn socket_path() -> String {
        // SAFETY: geteuid has no preconditions and cannot fail.
        format!("/tmp/app.stemdeck.desktop-{}.sock", unsafe {
            libc::geteuid()
        })
    }

    /// How long a second launch looks for the owner's socket: the owner
    /// binds it right after taking the guard.
    const FIND_OWNER: Duration = Duration::from_secs(1);

    const POLL: Duration = Duration::from_millis(25);

    /// The locked file. Never closed in the app: the kernel releases the
    /// lock when the process ends, however it ends.
    pub(super) struct Guard(#[allow(dead_code)] i32);

    impl Guard {
        #[cfg(test)]
        pub(super) fn release(self) {
            // SAFETY: closing the descriptor this guard owns.
            unsafe { libc::close(self.0) };
        }
    }

    /// The first instance's guard and socket, for [`listen`].
    pub(super) struct Owner {
        #[allow(dead_code)]
        pub guard: Guard,
        listener: Option<UnixListener>,
    }

    static OWNER: OnceLock<Owner> = OnceLock::new();

    fn errno() -> i32 {
        std::io::Error::last_os_error().raw_os_error().unwrap_or(0)
    }

    /// Opens the lock file read-only, creating it if it is missing.
    ///
    /// An existing file is opened without O_CREAT: Linux's protected_regular
    /// refuses O_CREAT on another user's file in a sticky directory such as
    /// /tmp. A file this launch creates gets mode 0644 whatever the umask,
    /// so every other user can open it read-only. flock needs no write
    /// access (flock(2): a lock can be placed regardless of the open mode).
    /// O_NOFOLLOW refuses a planted symlink, O_NONBLOCK a planted FIFO, and
    /// O_CLOEXEC keeps children (the backend, the relaunched app) from
    /// inheriting the lock.
    fn open_lock(path: &str) -> Result<i32, i32> {
        let c = CString::new(path).map_err(|_| libc::EINVAL)?;
        let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
        for _ in 0..8 {
            // SAFETY: a plain libc call; the path outlives it.
            let fd = unsafe { libc::open(c.as_ptr(), flags) };
            if fd >= 0 {
                return regular_file(fd);
            }
            let e = errno();
            if e != libc::ENOENT {
                return Err(e);
            }
            // SAFETY: as above; the mode is the variadic third argument.
            let fd = unsafe {
                libc::open(
                    c.as_ptr(),
                    flags | libc::O_CREAT | libc::O_EXCL,
                    0o644 as libc::c_uint,
                )
            };
            if fd >= 0 {
                // SAFETY: on the descriptor just opened.
                unsafe { libc::fchmod(fd, 0o644) };
                return regular_file(fd);
            }
            let e = errno();
            if e != libc::EEXIST {
                return Err(e);
            }
            // Another launch created it in between: open that one.
        }
        Err(libc::EAGAIN)
    }

    /// `fd`, if it is a regular file; closed otherwise.
    fn regular_file(fd: i32) -> Result<i32, i32> {
        // SAFETY: fstat into a zeroed struct on a descriptor this owns.
        unsafe {
            let mut st: libc::stat = std::mem::zeroed();
            if libc::fstat(fd, &mut st) != 0 {
                let e = errno();
                libc::close(fd);
                return Err(e);
            }
            if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
                libc::close(fd);
                return Err(libc::EINVAL);
            }
        }
        Ok(fd)
    }

    /// Takes the exclusive lock on `path`, waiting at most `wait`.
    pub(super) fn acquire(path: &str, wait: Duration) -> (Claim, Option<Guard>) {
        let fd = match open_lock(path) {
            Ok(fd) => fd,
            Err(e) => return (Claim::Failed(e), None),
        };
        let deadline = Instant::now() + wait;
        loop {
            // SAFETY: a plain libc call on the descriptor opened above.
            if unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                return (Claim::Won, Some(Guard(fd)));
            }
            let e = errno();
            if e == libc::EINTR {
                continue;
            }
            if e != libc::EWOULDBLOCK || Instant::now() >= deadline {
                // SAFETY: closing the descriptor opened above.
                unsafe { libc::close(fd) };
                return if e == libc::EWOULDBLOCK {
                    (Claim::Held, None)
                } else {
                    (Claim::Failed(e), None)
                };
            }
            std::thread::sleep(POLL);
        }
    }

    fn own_uid() -> u32 {
        // SAFETY: geteuid has no preconditions and cannot fail.
        unsafe { libc::geteuid() }
    }

    /// Connects to the owner's socket. Only a socket this user owns counts:
    /// another user's file at this path is not our StemDeck.
    pub(super) fn reach_owner(socket: &str) -> Result<UnixStream, Wake> {
        let deadline = Instant::now() + FIND_OWNER;
        loop {
            match std::fs::symlink_metadata(socket) {
                Ok(m) if m.uid() != own_uid() => return Err(Wake::NoOwnerHere),
                Ok(_) => match UnixStream::connect(socket) {
                    Ok(stream) => return Ok(stream),
                    Err(e)
                        if matches!(
                            e.kind(),
                            std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                        ) => {}
                    Err(_) => return Err(Wake::Unavailable),
                },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(Wake::Unavailable),
            }
            if Instant::now() >= deadline {
                return Err(Wake::NoOwnerHere);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Asks the owner to show its window: (asked, shown).
    fn wake_owner(mut stream: UnixStream) -> (bool, bool) {
        if stream.write_all(b"s").is_err() {
            return (false, false);
        }
        let _ = stream.set_read_timeout(Some(SHOWN_WAIT));
        let mut answer = [0u8; 1];
        let shown = matches!(stream.read(&mut answer), Ok(1)) && answer[0] == b'1';
        (true, shown)
    }

    /// The owner's socket. A leftover file of this user (a StemDeck that
    /// crashed) is replaced: only the guard's owner gets here. Another
    /// user's file is left alone, and nothing listens.
    pub(super) fn bind_listener(socket: &str) -> Option<UnixListener> {
        match std::fs::symlink_metadata(socket) {
            Ok(m) if m.uid() == own_uid() => {
                let _ = std::fs::remove_file(socket);
            }
            Ok(_) => {
                crate::shell_log(&format!(
                    "single instance: {socket} belongs to another user; a second launch cannot \
                     bring this window forward"
                ));
                return None;
            }
            Err(_) => {}
        }
        match UnixListener::bind(socket) {
            Ok(listener) => {
                let _ = std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600));
                Some(listener)
            }
            Err(e) => {
                crate::shell_log(&format!(
                    "single instance: cannot listen on {socket} ({e}); a second launch cannot \
                     bring this window forward"
                ));
                None
            }
        }
    }

    /// The whole claim against `names`. `tell` shows a message; the owner's
    /// guard and socket come back for [`listen`].
    pub(super) fn claim_named(
        relaunch: Option<u32>,
        names: &Names,
        tell: &mut dyn FnMut(Notice),
    ) -> (Launch, Option<Owner>) {
        let started = Instant::now();
        let (claim, guard) = acquire(names.guard, guard_wait(relaunch.is_some()));
        let mut stream = None;
        let wake = if claim == Claim::Held && relaunch.is_none() {
            match reach_owner(names.socket) {
                Ok(s) => {
                    stream = Some(s);
                    Wake::Ready
                }
                Err(w) => w,
            }
        } else {
            Wake::Unavailable
        };
        let step = decide(&claim, relaunch.is_some(), wake);
        let mut owner = None;
        match step {
            Step::Run => {
                log_relaunch(relaunch, started);
                owner = guard.map(|guard| Owner {
                    guard,
                    listener: bind_listener(names.socket),
                });
            }
            Step::WakeOwner => {
                let notice = match stream {
                    Some(s) => {
                        let (asked, shown) = wake_owner(s);
                        after_wake(asked, shown)
                    }
                    None => Some(Notice::CannotWake),
                };
                if let Some(notice) = notice {
                    log_notice(notice, &claim);
                    tell(notice);
                }
            }
            Step::Tell(notice) => {
                log_notice(notice, &claim);
                tell(notice);
            }
        }
        (launch_for(step), owner)
    }

    pub(super) fn claim(relaunch: Option<u32>) -> Launch {
        let socket = socket_path();
        let mut told = None;
        let (launch, owner) = claim_named(
            relaunch,
            &Names {
                guard: LOCK_PATH,
                socket: &socket,
            },
            &mut |notice| told = Some(notice),
        );
        if let Some(owner) = owner {
            let _ = OWNER.set(owner);
        }
        match told {
            Some(notice) => Launch::Notify(notice),
            None => launch,
        }
    }

    /// Answers each second launch: brings the window forward and writes `1`
    /// once it is on screen. Called in setup once the main window exists; a
    /// launch that connected earlier waits in the socket's backlog.
    pub fn listen<R: Runtime>(app: &AppHandle<R>) {
        let Some(listener) = OWNER.get().and_then(|o| o.listener.as_ref()) else {
            return;
        };
        let app = app.clone();
        let spawned = std::thread::Builder::new()
            .name("second-launch".into())
            .spawn(move || {
                for conn in listener.incoming() {
                    let mut conn = match conn {
                        Ok(c) => c,
                        Err(e) => {
                            crate::shell_log(&format!(
                                "single instance: a second launch could not connect: {e}"
                            ));
                            std::thread::sleep(Duration::from_millis(200));
                            continue;
                        }
                    };
                    let _ = conn.set_read_timeout(Some(Duration::from_secs(1)));
                    let mut ask = [0u8; 1];
                    if !matches!(conn.read(&mut ask), Ok(1)) {
                        continue;
                    }
                    crate::shell_log("another launch of StemDeck: showing this window instead");
                    if answer_on_main_thread(&app) {
                        let _ = conn.write_all(b"1");
                    }
                }
            });
        if let Err(e) = spawned {
            crate::shell_log(&format!(
                "single instance: cannot listen for a second launch: {e}"
            ));
        }
    }
}

/// Shows the main window, restores it if minimised, and focuses it. Each step
/// runs whatever the one before did, since a window can be visible and
/// minimised at once. False when there is no window (still in setup, or
/// already closed) or a step failed.
pub fn bring_forward<R: Runtime>(app: &AppHandle<R>) -> bool {
    let Some(window) = app.get_webview_window("main") else {
        crate::shell_log("single instance: no window to bring forward");
        return false;
    };
    let steps = [
        ("show", window.show()),
        ("unminimize", window.unminimize()),
        ("focus", window.set_focus()),
    ];
    let mut all = true;
    for (step, result) in steps {
        if let Err(e) = result {
            all = false;
            crate::shell_log(&format!(
                "single instance: could not {step} the window: {e}"
            ));
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::platform::{acquire, claim_named, Names};
    use super::*;
    use std::env;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::time::SystemTime;

    // The guard is a constant tied to the build profile alone. Turning it
    // into anything read at run time (an environment variable, a setting)
    // stops this compiling.
    const _: () = assert!(ENFORCED == cfg!(not(debug_assertions)));

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn now_ms() -> u128 {
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    }

    fn unique(tag: &str) -> String {
        format!(
            "stemdeck-test-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )
    }

    /// A guard name no real StemDeck uses: in `Global\` like the real one on
    /// Windows, a file in `dir` elsewhere.
    fn guard_name(tag: &str, dir: &Path) -> String {
        if cfg!(windows) {
            format!("Global\\{}", unique(tag))
        } else {
            dir.join(format!("{tag}.lock"))
                .to_string_lossy()
                .into_owned()
        }
    }

    #[test]
    fn a_debug_build_claims_nothing() {
        // In a debug build claim returns before it touches the real guard,
        // even for a relaunch, so no test can take it from a running app.
        if !ENFORCED {
            assert_eq!(claim(&relaunch_args(4242)), Launch::Run);
            assert_eq!(claim(&[]), Launch::Run);
        }
    }

    #[test]
    fn the_updater_arguments_name_the_process_to_wait_for() {
        assert_eq!(pid_to_wait_for(&relaunch_args(4242)), Some(4242));
    }

    #[test]
    fn an_ordinary_launch_waits_for_nothing() {
        assert_eq!(pid_to_wait_for(&[]), None);
        assert_eq!(pid_to_wait_for(&args(&["--emit-lan-cert", "x"])), None);
        assert_eq!(pid_to_wait_for(&args(&[WAIT_FOR_EXIT_ARG])), None);
        assert_eq!(pid_to_wait_for(&args(&[WAIT_FOR_EXIT_ARG, "abc"])), None);
        assert_eq!(pid_to_wait_for(&args(&[WAIT_FOR_EXIT_ARG, "0"])), None);
        let own = std::process::id().to_string();
        assert_eq!(pid_to_wait_for(&args(&[WAIT_FOR_EXIT_ARG, &own])), None);
    }

    #[test]
    fn main_takes_the_guard_first_and_uses_no_plugin_for_it() {
        // The guard runs before the data folder, the environment and Tauri,
        // and never through tauri-plugin-single-instance, whose D-Bus guard a
        // missing session bus lifts and whose Windows guard lets a second
        // launch through. main.rs and Cargo.toml are read as text, since a
        // change there never reaches a test otherwise.
        let main = include_str!("main.rs");
        let claim_at = main.find("single_instance::claim(").expect("main claims");
        for later in [
            "dmabuf::apply_at_startup()",
            "apply_portable_env();",
            "tauri::Builder::default()",
        ] {
            let at = main
                .find(later)
                .unwrap_or_else(|| panic!("{later} is gone"));
            assert!(claim_at < at, "{later} runs before the guard");
        }
        assert!(!main.contains("tauri_plugin_single_instance"));
        let manifest = include_str!("../Cargo.toml");
        assert!(!manifest.contains("tauri-plugin-single-instance"));
    }

    #[test]
    fn every_guard_outcome_has_its_step() {
        use Notice::*;
        let cases = [
            // (claim, relaunch, wake, step, starts)
            (Claim::Won, false, Wake::Ready, Step::Run, Launch::Run),
            (Claim::Won, true, Wake::Unavailable, Step::Run, Launch::Run),
            (Claim::Won, false, Wake::NoOwnerHere, Step::Run, Launch::Run),
            (
                Claim::Held,
                false,
                Wake::Ready,
                Step::WakeOwner,
                Launch::Exit,
            ),
            (
                Claim::Held,
                false,
                Wake::NoOwnerHere,
                Step::Tell(OtherSession),
                Launch::Exit,
            ),
            (
                Claim::Held,
                false,
                Wake::Unavailable,
                Step::Tell(CannotWake),
                Launch::Exit,
            ),
            (
                Claim::Held,
                true,
                Wake::Ready,
                Step::Tell(RelaunchBlocked),
                Launch::Exit,
            ),
            (
                Claim::Held,
                true,
                Wake::NoOwnerHere,
                Step::Tell(RelaunchBlocked),
                Launch::Exit,
            ),
            (
                Claim::Denied,
                false,
                Wake::Ready,
                Step::Tell(OtherRights),
                Launch::Exit,
            ),
            (
                Claim::Denied,
                true,
                Wake::Ready,
                Step::Tell(OtherRights),
                Launch::Exit,
            ),
            (
                Claim::Failed(5),
                false,
                Wake::Ready,
                Step::Tell(GuardUnavailable),
                Launch::Exit,
            ),
            (
                Claim::Failed(5),
                true,
                Wake::Ready,
                Step::Tell(GuardUnavailable),
                Launch::Exit,
            ),
        ];
        for (claim, relaunch, wake, step, starts) in cases {
            let got = decide(&claim, relaunch, wake);
            assert_eq!(got, step, "{claim:?} relaunch={relaunch} {wake:?}");
            assert_eq!(launch_for(got), starts, "{got:?}");
        }
    }

    #[test]
    fn only_a_relaunch_waits_for_the_guard() {
        assert_eq!(guard_wait(false), Duration::ZERO);
        assert_eq!(guard_wait(true), RELAUNCH_WAIT);
        assert!(RELAUNCH_WAIT >= Duration::from_secs(30));
    }

    #[test]
    fn a_woken_owner_that_does_not_answer_is_never_silent() {
        assert_eq!(after_wake(true, true), None);
        assert_eq!(after_wake(true, false), Some(Notice::NotResponding));
        assert_eq!(after_wake(false, false), Some(Notice::CannotWake));
        assert_eq!(after_wake(false, true), Some(Notice::CannotWake));
    }

    #[test]
    fn each_message_names_its_own_cause() {
        let text = |n| notice_text(n).1;
        assert!(text(Notice::OtherRights).contains("administrator"));
        assert!(text(Notice::OtherSession).contains("for another user on this computer"));
        assert!(!text(Notice::CannotWake).contains("administrator"));
        assert!(text(Notice::CannotWake).contains("could not reach"));
        let end_it = if cfg!(windows) {
            "Task Manager"
        } else {
            "pkill"
        };
        assert!(text(Notice::NotResponding).contains(end_it));
        assert!(text(Notice::RelaunchBlocked).contains("update is installed"));
        assert!(text(Notice::GuardUnavailable).contains("does not start"));
        let all = [
            Notice::RelaunchBlocked,
            Notice::OtherRights,
            Notice::OtherSession,
            Notice::CannotWake,
            Notice::NotResponding,
            Notice::GuardUnavailable,
        ];
        for (i, a) in all.iter().enumerate() {
            for b in &all[i + 1..] {
                assert_ne!(text(*a), text(*b), "{a:?} and {b:?} say the same");
            }
        }
    }

    // ── The whole claim, against names of its own ──

    /// The names one test uses, and the folder that holds the files.
    struct TestNames {
        _dir: tempfile::TempDir,
        guard: String,
        #[cfg(windows)]
        show: String,
        #[cfg(windows)]
        shown: String,
        #[cfg(unix)]
        socket: String,
    }

    impl TestNames {
        fn new(tag: &str) -> TestNames {
            let dir = tempfile::tempdir().unwrap();
            let guard = guard_name(tag, dir.path());
            #[cfg(unix)]
            let socket = dir.path().join("s.sock").to_string_lossy().into_owned();
            TestNames {
                guard,
                #[cfg(windows)]
                show: format!("Local\\{}", unique(&format!("{tag}-show"))),
                #[cfg(windows)]
                shown: format!("Local\\{}", unique(&format!("{tag}-shown"))),
                #[cfg(unix)]
                socket,
                _dir: dir,
            }
        }

        fn names(&self) -> Names<'_> {
            Names {
                guard: &self.guard,
                #[cfg(windows)]
                show: &self.show,
                #[cfg(windows)]
                shown: &self.shown,
                #[cfg(unix)]
                socket: &self.socket,
            }
        }
    }

    /// Runs the real claim against `names`, recording the messages.
    fn run_claim(relaunch: Option<u32>, names: &TestNames) -> (Launch, bool, Vec<Notice>) {
        let mut told = Vec::new();
        let (launch, owner) = claim_named(relaunch, &names.names(), &mut |n| told.push(n));
        (launch, owner.is_some(), told)
    }

    /// How a first instance on a thread of its own behaves.
    #[derive(Clone, Copy, PartialEq)]
    enum First {
        /// Answers a wake once "shown", as `listen` does.
        Answers,
        /// Can be woken and never answers: stuck.
        Silent,
        /// Holds the guard with no way to wake it in this session.
        Elsewhere,
    }

    /// A first instance: owns the guard until told to end, and wakes as
    /// `first` says.
    fn first_instance(
        names: &TestNames,
        first: First,
    ) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>) {
        let guard = names.guard.clone();
        #[cfg(windows)]
        let (show, shown) = (names.show.clone(), names.shown.clone());
        #[cfg(unix)]
        let socket = names.socket.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (end_tx, end_rx) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::spawn(move || {
            #[cfg(windows)]
            let events = (first != First::Elsewhere).then(|| {
                (
                    platform::Event::create(&show, false).unwrap().0,
                    platform::Event::create(&shown, true).unwrap().0,
                )
            });
            let (claim, held) = acquire(&guard, Duration::ZERO);
            assert_eq!(claim, Claim::Won);
            #[cfg(unix)]
            let listener = (first != First::Elsewhere).then(|| {
                let l = std::os::unix::net::UnixListener::bind(&socket).unwrap();
                l.set_nonblocking(true).unwrap();
                l
            });
            ready_tx.send(()).unwrap();
            loop {
                if end_rx.try_recv().is_ok() {
                    #[cfg(unix)]
                    held.unwrap().release();
                    // Windows: the thread ends owning it, as a process does.
                    #[cfg(windows)]
                    let _ = held;
                    return;
                }
                #[cfg(windows)]
                match &events {
                    Some((show, shown)) => {
                        if show.wait(Some(Duration::from_millis(20))) && first == First::Answers {
                            shown.set();
                        }
                    }
                    None => std::thread::sleep(Duration::from_millis(20)),
                }
                #[cfg(unix)]
                match &listener {
                    Some(l) => match l.accept() {
                        Ok((mut conn, _)) => {
                            use std::io::{Read, Write};
                            conn.set_nonblocking(false).unwrap();
                            let mut ask = [0u8; 1];
                            let _ = conn.read(&mut ask);
                            if first == First::Answers {
                                let _ = conn.write_all(b"1");
                            }
                            // Silent: hold the connection open, unanswered.
                            std::mem::forget(conn);
                        }
                        Err(_) => std::thread::sleep(Duration::from_millis(20)),
                    },
                    None => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        });
        ready_rx.recv().unwrap();
        (end_tx, thread)
    }

    #[test]
    fn a_launch_with_the_guard_free_runs_and_keeps_its_owner_side() {
        let names = TestNames::new("free");
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Run);
        assert!(owner, "the first instance kept nothing");
        assert!(told.is_empty(), "{told:?}");
    }

    #[test]
    fn a_second_launch_that_the_first_answers_exits_quietly() {
        let names = TestNames::new("answered");
        let (end, first) = first_instance(&names, First::Answers);
        let started = Instant::now();
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert!(!owner);
        assert!(told.is_empty(), "{told:?}");
        assert!(
            started.elapsed() < SHOWN_WAIT,
            "it waited for an answer it had"
        );
        end.send(()).unwrap();
        first.join().unwrap();
    }

    #[test]
    fn a_second_launch_says_so_when_the_first_does_not_answer() {
        let names = TestNames::new("silent");
        let (end, first) = first_instance(&names, First::Silent);
        let started = Instant::now();
        let (launch, _, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert_eq!(told, vec![Notice::NotResponding]);
        assert!(started.elapsed() >= SHOWN_WAIT - Duration::from_millis(50));
        end.send(()).unwrap();
        first.join().unwrap();
    }

    #[test]
    fn a_launch_whose_owner_is_in_another_session_says_so() {
        // The guard is shared by every session; waking is not. Nothing to
        // wake here means the owner is another user's, or in another session.
        let names = TestNames::new("elsewhere");
        let (end, first) = first_instance(&names, First::Elsewhere);
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert!(!owner);
        assert_eq!(told, vec![Notice::OtherSession]);
        end.send(()).unwrap();
        first.join().unwrap();
    }

    #[test]
    fn a_relaunch_takes_over_once_the_old_app_lets_go() {
        let names = TestNames::new("relaunch");
        let (end, first) = first_instance(&names, First::Silent);
        let started = Instant::now();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            end.send(()).unwrap();
            first.join().unwrap();
        });
        let (launch, owner, told) = run_claim(Some(4242), &names);
        assert_eq!(launch, Launch::Run, "{told:?}");
        assert!(owner);
        assert!(told.is_empty(), "{told:?}");
        assert!(
            started.elapsed() >= Duration::from_millis(400),
            "the relaunch did not wait for the guard"
        );
        release.join().unwrap();
    }

    #[test]
    fn a_guard_held_elsewhere_is_not_taken() {
        let names = TestNames::new("held");
        let (end, first) = first_instance(&names, First::Elsewhere);
        let started = Instant::now();
        assert_eq!(
            acquire(&names.guard, Duration::from_millis(300)).0,
            Claim::Held
        );
        assert!(started.elapsed() >= Duration::from_millis(250));
        end.send(()).unwrap();
        first.join().unwrap();
        // Let go of: the next launch takes it.
        assert_eq!(acquire(&names.guard, Duration::from_secs(5)).0, Claim::Won);
    }

    // ── Windows only ──

    #[cfg(windows)]
    use platform::Event;

    #[cfg(windows)]
    #[test]
    fn a_guard_left_by_an_ended_owner_is_taken() {
        let names = TestNames::new("abandoned");
        // The owner ends without releasing it, as a process does, and its
        // handle stays open: an open handle alone must not count.
        let owner = std::thread::spawn({
            let name = names.guard.clone();
            move || acquire(&name, Duration::ZERO).0
        });
        assert_eq!(owner.join().unwrap(), Claim::Won);
        assert_eq!(acquire(&names.guard, Duration::from_secs(5)).0, Claim::Won);
    }

    /// Creates a named mutex or event (`event`) that no one may open: what
    /// another user's StemDeck, or one started as administrator, leaves for
    /// this launch. An empty access list grants nobody anything, which is
    /// the same answer.
    #[cfg(windows)]
    fn unopenable(name: &str, event: bool) -> windows_sys::Win32::Foundation::HANDLE {
        use windows_sys::Win32::Security::{
            InitializeAcl, InitializeSecurityDescriptor, SetSecurityDescriptorDacl, ACL,
            SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR,
        };
        use windows_sys::Win32::System::Threading::{CreateEventW, CreateMutexW};
        const ACL_REVISION: u32 = 2;
        const SECURITY_DESCRIPTOR_REVISION: u32 = 1;
        let wide = platform::to_wide(name);
        // SAFETY: plain Win32 calls on locals that outlive them; the object
        // keeps its own copy of the security descriptor.
        unsafe {
            let mut acl: ACL = std::mem::zeroed();
            assert_ne!(
                InitializeAcl(&mut acl, std::mem::size_of::<ACL>() as u32, ACL_REVISION),
                0
            );
            let mut sd: SECURITY_DESCRIPTOR = std::mem::zeroed();
            let psd = &mut sd as *mut SECURITY_DESCRIPTOR as *mut core::ffi::c_void;
            assert_ne!(
                InitializeSecurityDescriptor(psd, SECURITY_DESCRIPTOR_REVISION),
                0
            );
            assert_ne!(SetSecurityDescriptorDacl(psd, 1, &acl, 0), 0);
            let sa = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: psd,
                bInheritHandle: 0,
            };
            let h = if event {
                CreateEventW(&sa, 0, 0, wide.as_ptr())
            } else {
                CreateMutexW(&sa, 1, wide.as_ptr())
            };
            assert!(!h.is_null());
            h
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_guard_this_user_cannot_open_counts_as_another_instance() {
        let names = TestNames::new("denied");
        let held = unopenable(&names.guard, false);
        assert_eq!(acquire(&names.guard, Duration::ZERO).0, Claim::Denied);
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert!(!owner);
        assert_eq!(told, vec![Notice::OtherRights]);
        // SAFETY: the handle made above.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(held) };
    }

    #[cfg(windows)]
    #[test]
    fn a_second_launch_that_cannot_reach_the_first_says_so() {
        // The guard is held, but the wake event cannot be opened.
        let names = TestNames::new("unreachable");
        let blocked = unopenable(&names.show, true);
        let (end, first) = first_instance(&names, First::Elsewhere);
        let (launch, _, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert_eq!(told, vec![Notice::CannotWake]);
        end.send(()).unwrap();
        first.join().unwrap();
        // SAFETY: the handle made above.
        unsafe { windows_sys::Win32::Foundation::CloseHandle(blocked) };
    }

    #[cfg(windows)]
    #[test]
    fn a_guard_that_cannot_be_checked_stops_the_launch() {
        // A namespace that does not exist: Windows refuses the name itself.
        let names = TestNames {
            guard: format!("NoSuchNamespace\\{}", unique("failed")),
            ..TestNames::new("failed")
        };
        assert!(matches!(
            acquire(&names.guard, Duration::ZERO).0,
            Claim::Failed(_)
        ));
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert!(!owner);
        assert_eq!(told, vec![Notice::GuardUnavailable]);
    }

    #[cfg(windows)]
    #[test]
    fn a_second_launch_wakes_the_first() {
        let name = format!("Local\\{}", unique("show"));
        let (first, existed) = Event::create(&name, false).unwrap();
        assert!(!existed);
        let (second, existed) = Event::create(&name, false).unwrap();
        assert!(existed, "a second open does not see the first");
        assert!(
            !first.wait(Some(Duration::from_millis(50))),
            "woken by nothing"
        );
        assert!(second.signal());
        assert!(first.wait(Some(Duration::from_secs(5))), "not woken");
        // Auto-reset: one launch, one wake.
        assert!(!first.wait(Some(Duration::from_millis(50))));
    }

    // ── Linux and macOS only ──

    #[cfg(unix)]
    #[test]
    fn a_lock_file_that_cannot_be_opened_stops_the_launch() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions.
        if unsafe { libc::geteuid() } == 0 {
            return; // root opens anything
        }
        let names = TestNames::new("unreadable");
        fs::write(&names.guard, "").unwrap();
        fs::set_permissions(&names.guard, fs::Permissions::from_mode(0o000)).unwrap();
        assert!(matches!(
            acquire(&names.guard, Duration::ZERO).0,
            Claim::Failed(_)
        ));
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert!(!owner);
        assert_eq!(told, vec![Notice::GuardUnavailable]);
    }

    #[cfg(unix)]
    #[test]
    fn a_planted_symlink_is_never_followed() {
        let names = TestNames::new("symlink");
        let target = names._dir.path().join("elsewhere");
        fs::write(&target, "").unwrap();
        std::os::unix::fs::symlink(&target, &names.guard).unwrap();
        let (claim, _) = acquire(&names.guard, Duration::ZERO);
        assert!(matches!(claim, Claim::Failed(_)), "{claim:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_new_lock_file_can_be_opened_by_every_user() {
        // The first launch's umask must not keep other users from opening
        // the lock read-only. Set in a child, since umask is per process.
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let guard = tmp.path().join("umask.lock");
        let status = spawn_role(
            "single_instance::tests::umask_in_child",
            "umask",
            tmp.path(),
        )
        .env(GUARD_NAME, &guard)
        .status()
        .unwrap();
        assert!(status.success());
        let mode = fs::metadata(&guard).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644);
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "run by a_new_lock_file_can_be_opened_by_every_user"]
    fn umask_in_child() {
        if env::var(ROLE).as_deref() != Ok("umask") {
            return;
        }
        // SAFETY: umask has no preconditions; this child runs one test.
        unsafe { libc::umask(0o077) };
        let guard = env::var(GUARD_NAME).unwrap();
        assert_eq!(acquire(&guard, Duration::ZERO).0, Claim::Won);
    }

    // ── Several processes ──

    const ROLE: &str = "STEMDECK_GUARD_TEST_ROLE";
    const OUT: &str = "STEMDECK_GUARD_TEST_OUT";
    const GUARD_NAME: &str = "STEMDECK_GUARD_TEST_GUARD";
    const GO_NAME: &str = "STEMDECK_GUARD_TEST_GO";
    const INDEX: &str = "STEMDECK_GUARD_TEST_INDEX";
    const OLD_STAYS_MS: &str = "STEMDECK_GUARD_TEST_OLD_STAYS_MS";
    const LIMIT_MS: &str = "STEMDECK_GUARD_TEST_LIMIT_MS";
    const LAUNCH_ARGS: &str = "STEMDECK_GUARD_TEST_ARGS";
    const OLD_GONE_FIRST: &str = "STEMDECK_GUARD_TEST_OLD_GONE_FIRST";

    fn spawn_role(test: &str, role: &str, out: &Path) -> std::process::Command {
        let mut cmd = crate::childproc::command(env::current_exe().unwrap());
        cmd.args(["--exact", test, "--ignored", "--test-threads=1"])
            .env(ROLE, role)
            .env(OUT, out)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd
    }

    fn wait_for_file(path: &Path, limit: Duration) {
        let deadline = Instant::now() + limit;
        while !path.exists() {
            assert!(
                Instant::now() < deadline,
                "{} never appeared",
                path.display()
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Written whole, then renamed, so a reader never sees half.
    fn write_whole(path: &Path, text: &str) {
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, text).unwrap();
        fs::rename(tmp, path).unwrap();
    }

    /// Lets several processes go at the same instant: each child polls for a
    /// file the parent writes. Polling, not a lock: a start line made of a
    /// lock a child keeps lets the children through one at a time wherever
    /// the kernel wakes one waiter per unlock (the macOS failure on PR #1174),
    /// and launches run one after another prove nothing about the guard.
    struct StartLine {
        path: PathBuf,
    }

    impl StartLine {
        fn new(out: &Path) -> StartLine {
            StartLine {
                path: out.join("go"),
            }
        }

        fn go(&self) {
            fs::write(&self.path, "").unwrap();
        }

        /// In a child: waits until the parent says go.
        fn wait_in_child(path: &Path) {
            let deadline = Instant::now() + Duration::from_secs(60);
            while !path.exists() {
                assert!(Instant::now() < deadline, "the start line never opened");
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }

    /// What one racer did, read back from its result file.
    #[derive(Debug)]
    struct Race {
        won: bool,
        /// When it tried for the guard, in ms since the epoch.
        tried_at: u128,
        /// A winner: when it was about to let go (it lets go at exit, later).
        held_until: Option<u128>,
    }

    fn read_race(path: &Path) -> Race {
        let text = fs::read_to_string(path).unwrap();
        let fields: Vec<&str> = text.split_whitespace().collect();
        Race {
            won: fields[0] == "won",
            tried_at: fields[1].parse().unwrap(),
            held_until: fields.get(2).map(|f| f.parse().unwrap()),
        }
    }

    /// Starts `n` racers, lets them go together, and returns what each did.
    fn race(n: usize, guard: &str, out: &Path) -> Vec<Race> {
        let start = StartLine::new(out);
        let mut children: Vec<_> = (0..n)
            .map(|i| {
                spawn_role("single_instance::tests::racer_in_child", "racer", out)
                    .env(GUARD_NAME, guard)
                    .env(GO_NAME, &start.path)
                    .env(INDEX, i.to_string())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for i in 0..n {
            wait_for_file(&out.join(format!("ready-{i}")), Duration::from_secs(60));
        }
        start.go();
        for child in &mut children {
            assert!(child.wait().unwrap().success(), "a launch failed");
        }
        (0..n)
            .map(|i| read_race(&out.join(format!("result-{i}"))))
            .collect()
    }

    /// The safety property itself, whatever the timing: no two launches
    /// ever held the guard at the same moment.
    fn assert_never_two_holders(races: &[Race]) {
        let holds: Vec<(u128, u128)> = races
            .iter()
            .filter(|r| r.won)
            .map(|r| (r.tried_at, r.held_until.unwrap()))
            .collect();
        for (i, a) in holds.iter().enumerate() {
            for b in &holds[i + 1..] {
                assert!(
                    a.1 < b.0 || b.1 < a.0,
                    "two launches held the guard at once: {a:?} and {b:?} in {races:?}"
                );
            }
        }
    }

    #[test]
    fn exactly_one_of_simultaneous_launches_takes_the_guard() {
        const LAUNCHES: usize = 8;
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path();
        let guard = guard_name("race", out);
        let races = race(LAUNCHES, &guard, out);
        assert_never_two_holders(&races);
        // Only launches that tried together say anything about "exactly one":
        // a winner holds for a second, so all of them must have tried well
        // inside it.
        let first = races.iter().map(|r| r.tried_at).min().unwrap();
        let last = races.iter().map(|r| r.tried_at).max().unwrap();
        assert!(
            last - first < 500,
            "the start line let the launches through {} ms apart, not together: {races:?}",
            last - first
        );
        let won = races.iter().filter(|r| r.won).count();
        assert_eq!(won, 1, "launches that took the guard: {races:?}");
        // Every one of them has exited: the next launch takes it.
        assert_eq!(acquire(&guard, Duration::from_secs(5)).0, Claim::Won);
    }

    #[test]
    fn while_one_holds_the_guard_every_other_launch_is_refused() {
        // Needs no start line: whenever each launch comes, the guard is
        // held, so every one of them must be refused.
        const LAUNCHES: usize = 6;
        let tmp = tempfile::tempdir().unwrap();
        let names = TestNames::new("refused");
        let (end, first) = first_instance(&names, First::Elsewhere);
        let races = race(LAUNCHES, &names.guard, tmp.path());
        end.send(()).unwrap();
        first.join().unwrap();
        assert!(
            races.iter().all(|r| !r.won),
            "a launch took a held guard: {races:?}"
        );
    }

    #[test]
    #[ignore = "run by the race tests above"]
    fn racer_in_child() {
        // Anything but the environment the parent test sets is someone's
        // `cargo test -- --ignored`: do nothing.
        if env::var(ROLE).as_deref() != Ok("racer") {
            return;
        }
        let out = PathBuf::from(env::var_os(OUT).unwrap());
        let guard = env::var(GUARD_NAME).unwrap();
        let i = env::var(INDEX).unwrap();
        let go = PathBuf::from(env::var_os(GO_NAME).unwrap());
        fs::write(out.join(format!("ready-{i}")), "").unwrap();
        StartLine::wait_in_child(&go);
        let tried_at = now_ms();
        let (claim, _held) = acquire(&guard, Duration::ZERO);
        let line = match claim {
            Claim::Won => {
                // Hold it while the others try; it is let go at exit.
                std::thread::sleep(Duration::from_secs(1));
                format!("won {tried_at} {}", now_ms())
            }
            Claim::Held => format!("held {tried_at}"),
            other => panic!("the guard could not be checked: {other:?}"),
        };
        write_whole(&out.join(format!("result-{i}")), &line);
    }

    #[test]
    fn a_guard_is_released_when_its_owner_exits_even_with_children_alive() {
        // The owner starts children (the backend, the relaunched app). They
        // must not keep the guard after it exits.
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path();
        let guard = guard_name("exit", out);
        let status = spawn_role("single_instance::tests::holder_in_child", "holder", out)
            .env(GUARD_NAME, &guard)
            .status()
            .unwrap();
        assert!(status.success(), "the holder failed");
        wait_for_file(&out.join("child-started"), Duration::from_secs(30));
        assert_eq!(acquire(&guard, Duration::from_secs(2)).0, Claim::Won);
        assert!(
            !out.join("child-done").exists(),
            "the owner's child had already ended: this proves nothing"
        );
    }

    #[test]
    #[ignore = "run by a_guard_is_released_when_its_owner_exits_even_with_children_alive"]
    fn holder_in_child() {
        if env::var(ROLE).as_deref() != Ok("holder") {
            return;
        }
        let out = PathBuf::from(env::var_os(OUT).unwrap());
        let guard = env::var(GUARD_NAME).unwrap();
        let (claim, _held) = acquire(&guard, Duration::ZERO);
        assert_eq!(claim, Claim::Won);
        #[allow(clippy::zombie_processes)]
        let _child = spawn_role("single_instance::tests::sleeper_in_child", "sleeper", &out)
            .spawn()
            .unwrap();
        wait_for_file(&out.join("child-started"), Duration::from_secs(30));
        // Exits holding the guard, its child still running.
    }

    #[test]
    #[ignore = "run by a_guard_is_released_when_its_owner_exits_even_with_children_alive"]
    fn sleeper_in_child() {
        if env::var(ROLE).as_deref() != Ok("sleeper") {
            return;
        }
        let out = PathBuf::from(env::var_os(OUT).unwrap());
        fs::write(out.join("child-started"), "").unwrap();
        std::thread::sleep(Duration::from_secs(8));
        fs::write(out.join("child-done"), "").unwrap();
    }

    // ── The relaunch after an update ──
    //
    // Three processes: this test starts an "old app" child, which takes the
    // guard, starts a "new app" grandchild with relaunch_args, and exits, as
    // apply_app_update does. The grandchild waits for the guard as a
    // relaunch does and writes down how long that took and when it
    // returned, to compare with when the old app left.

    struct Relaunch {
        waited: bool,
        took_ms: u128,
        /// When the wait returned, minus when the old app left.
        after_old_left_ms: i128,
    }

    fn relaunch(old_stays: Duration, limit: Duration, old_gone_first: bool) -> Relaunch {
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().to_path_buf();
        let guard = guard_name("relaunch", &out);
        let mut cmd = spawn_role("single_instance::tests::old_app_in_child", "old", &out);
        cmd.env(GUARD_NAME, &guard)
            .env(OLD_STAYS_MS, old_stays.as_millis().to_string())
            .env(LIMIT_MS, limit.as_millis().to_string());
        if old_gone_first {
            cmd.env(OLD_GONE_FIRST, "1");
        }
        let status = cmd.status().unwrap();
        assert!(status.success(), "the old app child failed");
        // The old app has exited: let a new app that was told to start
        // late begin its wait now.
        fs::write(out.join("go"), "").unwrap();
        let result = out.join("new-result");
        wait_for_file(&result, limit + Duration::from_secs(30));
        let text = fs::read_to_string(&result).unwrap();
        let mut fields = text.split_whitespace();
        let waited = fields.next().unwrap() == "exited";
        let took_ms: u128 = fields.next().unwrap().parse().unwrap();
        let returned_at: u128 = fields.next().unwrap().parse().unwrap();
        let old_left_at: u128 = fs::read_to_string(out.join("old-left"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        Relaunch {
            waited,
            took_ms,
            after_old_left_ms: returned_at as i128 - old_left_at as i128,
        }
    }

    #[test]
    fn a_relaunch_waits_for_the_old_app_to_exit() {
        let r = relaunch(Duration::from_millis(700), Duration::from_secs(20), false);
        assert!(r.waited, "the wait gave up on an old app that was exiting");
        assert!(
            r.took_ms >= 300,
            "the new app did not wait: {} ms",
            r.took_ms
        );
        assert!(
            r.after_old_left_ms >= 0,
            "the wait returned {} ms before the old app left",
            -r.after_old_left_ms
        );
    }

    #[test]
    fn a_relaunch_stops_waiting_at_the_limit() {
        let r = relaunch(Duration::from_secs(4), Duration::from_millis(400), false);
        assert!(!r.waited, "an old app that stayed was reported as exited");
        // A Windows wait can end up to one timer tick (about 16 ms) early.
        assert!(r.took_ms >= 350, "the wait ended early: {} ms", r.took_ms);
        assert!(
            r.took_ms < 3_500,
            "the wait ran past the limit: {} ms",
            r.took_ms
        );
    }

    #[test]
    fn a_relaunch_after_the_old_app_exited_does_not_wait() {
        // The new app is the old one's child, but only starts its wait once
        // the old one has exited, and the guard is free by then.
        let r = relaunch(Duration::ZERO, Duration::from_secs(20), true);
        assert!(
            r.waited,
            "an old app that had exited was reported as running"
        );
        assert!(r.took_ms < 2_000, "the new app waited {} ms", r.took_ms);
        assert!(r.after_old_left_ms >= 0);
    }

    #[test]
    #[ignore = "run by the relaunch tests above"]
    fn old_app_in_child() {
        if env::var(ROLE).as_deref() != Ok("old") {
            return;
        }
        let out = PathBuf::from(env::var_os(OUT).unwrap());
        let stays: u64 = env::var(OLD_STAYS_MS).unwrap().parse().unwrap();
        let guard = env::var(GUARD_NAME).unwrap();
        let gone_first = env::var_os(OLD_GONE_FIRST).is_some();
        let (claim, _held) = acquire(&guard, Duration::ZERO);
        assert_eq!(claim, Claim::Won);
        // As apply_app_update starts the new executable. The test harness
        // refuses options it does not know, so the relaunch arguments travel
        // in the environment here; the parsing is the same. Never waited
        // for: the old app exiting while the new one runs is the test.
        let mut new_app = spawn_role("single_instance::tests::new_app_in_child", "new", &out);
        new_app
            .env(LAUNCH_ARGS, relaunch_args(std::process::id()).join("\n"))
            .env(GUARD_NAME, &guard)
            .env(LIMIT_MS, env::var(LIMIT_MS).unwrap());
        if gone_first {
            new_app.env(OLD_GONE_FIRST, "1");
        }
        #[allow(clippy::zombie_processes)]
        let _new_app = new_app.spawn().unwrap();
        if !gone_first {
            // Counted from the moment the new app is waiting: a loaded
            // machine can take seconds to start a process, and an old app
            // gone before the wait began would test nothing.
            wait_for_file(&out.join("new-ready"), Duration::from_secs(60));
        }
        std::thread::sleep(Duration::from_millis(stays));
        fs::write(out.join("old-left"), now_ms().to_string()).unwrap();
    }

    #[test]
    #[ignore = "run by the relaunch tests above"]
    fn new_app_in_child() {
        if env::var(ROLE).as_deref() != Ok("new") {
            return;
        }
        let out = PathBuf::from(env::var_os(OUT).unwrap());
        let limit = Duration::from_millis(env::var(LIMIT_MS).unwrap().parse().unwrap());
        let guard = env::var(GUARD_NAME).unwrap();
        let launch: Vec<String> = env::var(LAUNCH_ARGS)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        assert!(
            pid_to_wait_for(&launch).is_some(),
            "started without the relaunch arguments"
        );
        if env::var_os(OLD_GONE_FIRST).is_some() {
            // The parent test writes this once the old app has exited.
            wait_for_file(&out.join("go"), Duration::from_secs(60));
        }
        fs::write(out.join("new-ready"), "").unwrap();
        let started = Instant::now();
        let exited = acquire(&guard, limit).0 == Claim::Won;
        let took = started.elapsed().as_millis();
        let line = format!(
            "{} {took} {}",
            if exited { "exited" } else { "running" },
            now_ms()
        );
        write_whole(&out.join("new-result"), &line);
    }
}
