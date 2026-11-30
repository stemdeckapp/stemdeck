//! One StemDeck desktop app at a time (#1166).
//!
//! Two shells on one library both read and write `user-data.json`, and one
//! save can replace the other's half-written file. So a second launch brings
//! the running window forward and exits. The installed app and the Windows
//! portable build share one guard, so one of each counts as two: that is
//! intended, since they can point at the same library.
//!
//! A debug build (`cargo build`, `cargo tauri dev`) skips the guard, so a
//! developer can run one next to the installed app. That is decided by
//! [`ENFORCED`], a constant: nothing read at run time lifts the guard in a
//! release build.
//!
//! Windows has a guard of its own, taken first thing in main, before the
//! data folder or Tauri is touched ([`claim`]): a named mutex that only one
//! process can own, released by Windows when that process ends. A second
//! launch wakes the first through a named event, waits for the first to say
//! its window is on screen, and exits; with no answer it says the running
//! StemDeck does not respond, so it never exits silently. The decision is
//! a set of pure functions (`decide`, `launch_for`, `after_wake`). Linux and
//! macOS use tauri-plugin-single-instance ([`register`], [`uses_plugin`]).
//!
//! tauri-plugin-single-instance is not used on Windows because two of its
//! failures there let a second StemDeck run, in 2.4 and in 2.5: it decides
//! by whether its mutex exists rather than by who owns it, so a launch that
//! lands between the first one's mutex and its message window runs, and its
//! never-closed handle keeps the mutex alive for every launch after it; and
//! it reads ACCESS_DENIED (a first StemDeck running as administrator) as
//! "no other instance".
//!
//! The one launch that has to start while another StemDeck is still alive is
//! the relaunch after an in-app update: the old process starts the new
//! executable, then exits. The updater passes [`relaunch_args`], and the new
//! process waits, bounded, for the old one to let go: on Windows for the
//! guard itself, on Linux for the old process to exit. If it never does, the
//! new one says so in a message and exits; the update is already installed.

use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};

/// Marks a launch made by the updater, followed by the old process's pid.
const WAIT_FOR_EXIT_ARG: &str = "--wait-for-exit";

/// How long a relaunched StemDeck waits for the one that started it. The old
/// process only stops MIDI (at most 400 ms, midiio::SHUTDOWN_WAIT) and Tauri
/// after the relaunch, so a normal handover takes well under a second. Past
/// this, the old one is hung, not exiting.
pub const RELAUNCH_WAIT: Duration = Duration::from_secs(60);

/// Whether this build refuses a second instance: release builds only. A
/// constant, so it cannot be read from the environment or a setting.
pub const ENFORCED: bool = cfg!(not(debug_assertions));

/// What this launch does after [`claim`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Launch {
    /// Start normally.
    Run,
    /// Another StemDeck has this launch, or a message has said why this one
    /// cannot start: exit now, before Tauri.
    Exit,
    /// Linux and macOS: an updated StemDeck whose previous version did not
    /// exit in time. Start without the guard only to say so, then exit.
    #[cfg_attr(windows, allow(dead_code))]
    RelaunchBlocked,
}

pub const RELAUNCH_BLOCKED_TITLE: &str = "StemDeck could not restart";

/// The message for [`Launch::RelaunchBlocked`], and for the same case on
/// Windows.
pub fn relaunch_blocked_message() -> &'static str {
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
    }
}

/// The arguments the updater starts the new executable with.
pub fn relaunch_args(old_pid: u32) -> [String; 2] {
    [WAIT_FOR_EXIT_ARG.to_string(), old_pid.to_string()]
}

/// The process to wait for, from this launch's arguments (without the
/// program name). None for an ordinary launch.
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

/// Whether the single-instance plugin is registered for this launch: Linux
/// and macOS release builds, for a launch that may run. Never on Windows,
/// whose guard is [`claim`] itself; registering the plugin there as well
/// could let it win its own mutex and both launches exit.
#[cfg_attr(windows, allow(dead_code))]
pub fn uses_plugin(launch: Launch) -> bool {
    cfg!(not(windows)) && ENFORCED && launch == Launch::Run
}

#[cfg(windows)]
pub use platform::listen;

#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::OnceLock;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, CreateMutexW, ResetEvent, SetEvent, WaitForSingleObject, INFINITE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        AllowSetForegroundWindow, MessageBoxW, ASFW_ANY, MB_ICONWARNING, MB_OK, MB_SETFOREGROUND,
    };

    /// The named objects a launch uses. Tests pass names of their own.
    pub(super) struct Names<'a> {
        /// The guard. `Local\`: one per Windows session, which is one per
        /// signed-in user. The installed and the portable build share it.
        pub guard: &'a str,
        /// Set by a second launch, waited on by the first.
        pub show: &'a str,
        /// Set by the first once its window is on screen, waited on by the
        /// second.
        pub shown: &'a str,
    }

    const NAMES: Names<'static> = Names {
        guard: "Local\\app.stemdeck.desktop-instance",
        show: "Local\\app.stemdeck.desktop-show",
        shown: "Local\\app.stemdeck.desktop-shown",
    };

    /// How long a second launch waits for the first to show its window. A
    /// first launch that is still starting answers once its window exists,
    /// which a cold start can take a few seconds to reach.
    pub(super) const SHOWN_WAIT: Duration = Duration::from_secs(5);

    /// The first instance's events, for [`listen`].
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

    /// The outcome of trying to own the guard.
    #[derive(Debug, PartialEq, Eq)]
    pub(super) enum Claim {
        /// This process owns it, until it ends.
        Won,
        /// Another process owns it.
        Held,
        /// It exists and this process may not open it: another StemDeck,
        /// running as administrator or as another user.
        Denied,
        /// Windows refused for another reason (the error code).
        Failed(u32),
    }

    /// Owns the named mutex `name`, waiting at most `wait`. Ownership, not
    /// existence, decides: a handle another launch still has open does not
    /// count, and a mutex whose owner ended (WAIT_ABANDONED) is taken.
    ///
    /// A won handle is never closed. Ownership belongs to the calling
    /// thread, so this runs on the main thread, which lives as long as the
    /// process; Windows releases it when the process ends, however it ends.
    pub(super) fn acquire(name: &str, wait: Duration) -> Claim {
        let wide = to_wide(name);
        // SAFETY: plain Win32 calls; the name outlives them, and a handle
        // that is not kept is closed here.
        unsafe {
            let handle = CreateMutexW(std::ptr::null(), 0, wide.as_ptr());
            if handle.is_null() {
                let code = GetLastError();
                return if code == ERROR_ACCESS_DENIED {
                    Claim::Denied
                } else {
                    Claim::Failed(code)
                };
            }
            match WaitForSingleObject(handle, millis(wait)) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => Claim::Won,
                WAIT_TIMEOUT => {
                    CloseHandle(handle);
                    Claim::Held
                }
                _ => {
                    let code = GetLastError();
                    CloseHandle(handle);
                    Claim::Failed(code)
                }
            }
        }
    }

    /// A named event. The handle is kept for the process's life.
    pub(super) struct Event(usize);

    impl Event {
        /// Creates the event, or opens it if another launch already has.
        /// `manual`: it stays set until reset, and wakes every waiter.
        pub(super) fn create(name: &str, manual: bool) -> Option<Event> {
            let wide = to_wide(name);
            // SAFETY: a plain Win32 call; the name outlives it.
            let handle =
                unsafe { CreateEventW(std::ptr::null(), i32::from(manual), 0, wide.as_ptr()) };
            (!handle.is_null()).then_some(Event(handle as usize))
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

    // ── The decision, as pure functions ──

    /// What a launch does about how [`acquire`] went.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) enum Step {
        /// Start; this process owns the guard.
        Run,
        /// Start without the guard, and log why.
        RunUnguarded,
        /// Wake the owner, then wait for it to show its window.
        WakeOwner,
        /// Show this message, then exit.
        Tell(Notice),
    }

    /// Why a launch that does not start says so.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(super) enum Notice {
        /// An update relaunch whose previous version never let go.
        RelaunchBlocked,
        /// The guard exists and this process may not open it.
        OtherRights,
        /// The wake events could not be created or set.
        CannotWake,
        /// The owner was woken and did not show its window.
        NotResponding,
    }

    /// How long a launch waits for the guard: a relaunch for the old
    /// process to let go, any other launch not at all.
    pub(super) fn guard_wait(relaunch: bool) -> Duration {
        if relaunch {
            RELAUNCH_WAIT
        } else {
            Duration::ZERO
        }
    }

    /// The step for how [`acquire`] went. `can_wake`: both events exist.
    pub(super) fn decide(claim: &Claim, relaunch: bool, can_wake: bool) -> Step {
        match claim {
            Claim::Won => Step::Run,
            // The update is installed; handing this launch to a process that
            // is not exiting would leave nothing on screen at all.
            Claim::Held if relaunch => Step::Tell(Notice::RelaunchBlocked),
            Claim::Held if can_wake => Step::WakeOwner,
            Claim::Held => Step::Tell(Notice::CannotWake),
            Claim::Denied => Step::Tell(Notice::OtherRights),
            // Not seen in practice. Refusing here would refuse every launch
            // on this machine; starting unguarded, and saying so, is the
            // lesser harm.
            Claim::Failed(_) => Step::RunUnguarded,
        }
    }

    /// Whether the process starts after `step`.
    pub(super) fn launch_for(step: Step) -> Launch {
        match step {
            Step::Run | Step::RunUnguarded => Launch::Run,
            Step::WakeOwner | Step::Tell(_) => Launch::Exit,
        }
    }

    /// What a woken owner's answer means: nothing to say once it showed its
    /// window, a message otherwise. Never a silent exit.
    pub(super) fn after_wake(signalled: bool, shown: bool) -> Option<Notice> {
        match (signalled, shown) {
            (true, true) => None,
            (true, false) => Some(Notice::NotResponding),
            (false, _) => Some(Notice::CannotWake),
        }
    }

    /// The title and text of each message.
    pub(super) fn notice_text(notice: Notice) -> (&'static str, &'static str) {
        match notice {
            Notice::RelaunchBlocked => (RELAUNCH_BLOCKED_TITLE, relaunch_blocked_message()),
            Notice::OtherRights => (
                "StemDeck is already running",
                "StemDeck is already open, started with administrator rights or by \
                 another user, so this copy cannot bring its window forward.\n\n\
                 Switch to the open StemDeck window, or close it and start StemDeck again.",
            ),
            Notice::CannotWake => (
                "StemDeck is already running",
                "StemDeck is already open, but this copy could not reach it to bring \
                 its window forward.\n\n\
                 Switch to the open StemDeck window from the taskbar, or close it and \
                 start StemDeck again.",
            ),
            Notice::NotResponding => (
                "StemDeck is not responding",
                "StemDeck is already running, but it did not answer, so its window \
                 could not be brought forward.\n\n\
                 If no StemDeck window is open, end StemDeck in Task Manager \
                 (Ctrl+Shift+Esc), then start StemDeck again.",
            ),
        }
    }

    fn log_notice(notice: Notice) {
        crate::shell_log(match notice {
            Notice::RelaunchBlocked => {
                "relaunch: the previous StemDeck still holds the guard after the wait"
            }
            Notice::OtherRights => "single instance: another StemDeck runs with other rights",
            Notice::CannotWake => "single instance: could not reach the running StemDeck",
            Notice::NotResponding => {
                "single instance: the running StemDeck did not show its window"
            }
        });
    }

    // ── Carrying it out ──

    /// The first instance's two events.
    pub(super) struct Owner {
        pub show: Event,
        pub shown: Event,
    }

    /// The whole claim against `names`. `tell` shows a message; the owner's
    /// events come back for [`listen`].
    pub(super) fn claim_named(
        relaunch: Option<u32>,
        names: &Names,
        tell: &mut dyn FnMut(Notice),
    ) -> (Launch, Option<Owner>) {
        // Before the guard: whoever owns the guard has both open, so a
        // second launch always finds them.
        let show = Event::create(names.show, false);
        let shown = Event::create(names.shown, true);
        let started = Instant::now();
        let claim = acquire(names.guard, guard_wait(relaunch.is_some()));
        let step = decide(
            &claim,
            relaunch.is_some(),
            show.is_some() && shown.is_some(),
        );
        let mut owner = None;
        match step {
            Step::Run => {
                if let Some(pid) = relaunch {
                    crate::shell_log(&format!(
                        "relaunch: took over from the previous StemDeck (pid {pid}) after {} ms",
                        started.elapsed().as_millis()
                    ));
                }
                match (show, shown) {
                    (Some(show), Some(shown)) => owner = Some(Owner { show, shown }),
                    _ => crate::shell_log(
                        "single instance: no wake events; a second launch cannot bring this \
                         window forward",
                    ),
                }
            }
            Step::RunUnguarded => crate::shell_log(&format!(
                "single instance: the guard could not be created ({claim:?}); a second \
                 StemDeck is not prevented"
            )),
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
                    // decide wakes the owner only when both exist.
                    _ => Some(Notice::CannotWake),
                };
                if let Some(notice) = notice {
                    log_notice(notice);
                    tell(notice);
                }
            }
            Step::Tell(notice) => {
                log_notice(notice);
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

    /// Brings the window forward each time a second launch signals, and
    /// tells it so once the window is on screen. Called in setup once the
    /// main window exists; a signal that came earlier is still pending and
    /// is answered at once.
    ///
    /// The answer is given on the main thread, after the window was shown
    /// and found visible: an owner whose event loop is stuck or gone never
    /// answers, and the second launch says it does not respond instead of
    /// exiting silently.
    pub fn listen<R: Runtime>(app: &AppHandle<R>) {
        let Some(owner) = OWNER.get() else {
            return;
        };
        let app = app.clone();
        let spawned = std::thread::Builder::new()
            .name("second-launch".into())
            .spawn(move || {
                while owner.show.wait(None) {
                    crate::shell_log("another launch of StemDeck: showing this window instead");
                    let on_main = app.clone();
                    let posted = app.run_on_main_thread(move || {
                        let visible = bring_forward(&on_main)
                            && on_main
                                .get_webview_window("main")
                                .is_some_and(|w| w.is_visible().unwrap_or(false));
                        if visible {
                            owner.shown.set();
                        } else {
                            crate::shell_log(
                                "single instance: the window could not be shown to a second \
                                 launch",
                            );
                        }
                    });
                    if let Err(e) = posted {
                        crate::shell_log(&format!(
                            "single instance: cannot answer a second launch: {e}"
                        ));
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

    pub(super) fn claim(relaunch: Option<u32>) -> Launch {
        let Some(pid) = relaunch else {
            return Launch::Run;
        };
        let started = Instant::now();
        if wait_for_exit(pid, RELAUNCH_WAIT) {
            crate::shell_log(&format!(
                "relaunch: the previous StemDeck (pid {pid}) exited after {} ms",
                started.elapsed().as_millis()
            ));
            Launch::Run
        } else {
            crate::shell_log(&format!(
                "relaunch: the previous StemDeck (pid {pid}) still runs after {} s",
                RELAUNCH_WAIT.as_secs()
            ));
            Launch::RelaunchBlocked
        }
    }

    /// True once `pid` has exited, false if it was still running after
    /// `limit`.
    ///
    /// The updater starts this process as its child, and the kernel gives a
    /// child a new parent the moment its parent exits, before the parent is
    /// reaped. So the old process is gone exactly when it stops being this
    /// one's parent, and a pid that was reused or passed by hand can never
    /// hold a launch up.
    pub(super) fn wait_for_exit(pid: u32, limit: Duration) -> bool {
        const POLL: Duration = Duration::from_millis(25);
        let deadline = Instant::now() + limit;
        loop {
            // SAFETY: getppid has no preconditions and cannot fail.
            let parent = unsafe { libc::getppid() };
            if u32::try_from(parent).ok() != Some(pid) {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(POLL);
        }
    }
}

/// Linux and macOS: registers tauri-plugin-single-instance. Must be the first
/// plugin on the builder, as its documentation requires: a second launch
/// exits from inside it.
#[cfg(not(windows))]
pub fn register<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    // Without a session bus there is no way to find another instance. The
    // plugin then starts the app unguarded and says nothing, and 2.4 panics
    // at launch on a bus address it cannot parse. Connecting once here
    // covers both: the app starts unguarded, and setup.log says so.
    #[cfg(target_os = "linux")]
    if let Err(e) = zbus::blocking::Connection::session() {
        crate::shell_log(&format!(
            "single instance: no D-Bus session bus ({e}); a second StemDeck is not prevented"
        ));
        return builder;
    }
    builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
        // The arguments are ignored on purpose: StemDeck has no file
        // associations or deep links, and its one command-line mode
        // (--emit-lan-cert) exits in main before Tauri starts.
        crate::shell_log("another launch of StemDeck: showing this window instead");
        bring_forward(app);
    }))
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

    /// A name no real StemDeck and no other test uses.
    #[cfg(windows)]
    fn test_name(tag: &str) -> String {
        format!(
            "Local\\stemdeck-test-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )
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

    // ── Windows guard ──

    #[cfg(windows)]
    use platform::{
        acquire, after_wake, claim_named, decide, guard_wait, launch_for, notice_text, Claim,
        Event, Names, Notice, Step, SHOWN_WAIT,
    };

    #[test]
    fn the_plugin_is_used_only_off_windows_and_only_for_a_launch_that_runs() {
        for launch in [Launch::Run, Launch::Exit, Launch::RelaunchBlocked] {
            let expected = cfg!(not(windows)) && ENFORCED && launch == Launch::Run;
            assert_eq!(uses_plugin(launch), expected, "{launch:?}");
        }
    }

    #[test]
    fn main_registers_the_plugin_only_through_uses_plugin() {
        // On Windows the plugin could win its own mutex next to the guard,
        // and both launches would exit. main.rs and Cargo.toml are read as
        // text, since a registration added there never reaches a test.
        let main = include_str!("main.rs");
        let calls: Vec<&str> = main
            .lines()
            .filter(|l| l.contains("single_instance::register("))
            .collect();
        assert_eq!(calls.len(), 1, "register is called once: {calls:?}");
        let at = main.find("single_instance::register(").unwrap();
        let before: Vec<&str> = main[..at].lines().rev().take(3).collect();
        assert!(
            before
                .iter()
                .any(|l| l.contains("if single_instance::uses_plugin(launch)")),
            "register is called outside uses_plugin: {before:?}"
        );
        assert!(
            !main.contains("tauri_plugin_single_instance"),
            "main.rs uses the plugin directly"
        );
        let manifest = include_str!("../Cargo.toml");
        let lines: Vec<&str> = manifest.lines().collect();
        let entries: Vec<usize> = lines
            .iter()
            .enumerate()
            .filter(|(_, l)| l.trim_start().starts_with("tauri-plugin-single-instance"))
            .map(|(i, _)| i)
            .collect();
        assert_eq!(entries.len(), 1, "one plugin entry in Cargo.toml");
        let table = lines[..entries[0]]
            .iter()
            .rev()
            .find(|l| l.starts_with('['))
            .unwrap();
        assert_eq!(*table, "[target.'cfg(not(windows))'.dependencies]");
    }

    #[cfg(windows)]
    #[test]
    fn every_guard_outcome_has_its_step() {
        let cases = [
            // (claim, relaunch, can_wake, step, starts)
            (Claim::Won, false, true, Step::Run, Launch::Run),
            (Claim::Won, true, false, Step::Run, Launch::Run),
            (Claim::Held, false, true, Step::WakeOwner, Launch::Exit),
            (
                Claim::Held,
                false,
                false,
                Step::Tell(Notice::CannotWake),
                Launch::Exit,
            ),
            (
                Claim::Held,
                true,
                true,
                Step::Tell(Notice::RelaunchBlocked),
                Launch::Exit,
            ),
            (
                Claim::Denied,
                false,
                true,
                Step::Tell(Notice::OtherRights),
                Launch::Exit,
            ),
            (
                Claim::Denied,
                true,
                true,
                Step::Tell(Notice::OtherRights),
                Launch::Exit,
            ),
            (
                Claim::Failed(5),
                false,
                true,
                Step::RunUnguarded,
                Launch::Run,
            ),
            (
                Claim::Failed(5),
                true,
                true,
                Step::RunUnguarded,
                Launch::Run,
            ),
        ];
        for (claim, relaunch, can_wake, step, starts) in cases {
            let got = decide(&claim, relaunch, can_wake);
            assert_eq!(
                got, step,
                "{claim:?} relaunch={relaunch} can_wake={can_wake}"
            );
            assert_eq!(launch_for(got), starts, "{got:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn only_a_relaunch_waits_for_the_guard() {
        assert_eq!(guard_wait(false), Duration::ZERO);
        assert_eq!(guard_wait(true), RELAUNCH_WAIT);
        assert!(RELAUNCH_WAIT >= Duration::from_secs(30));
    }

    #[cfg(windows)]
    #[test]
    fn a_woken_owner_that_does_not_answer_is_never_silent() {
        assert_eq!(after_wake(true, true), None);
        assert_eq!(after_wake(true, false), Some(Notice::NotResponding));
        assert_eq!(after_wake(false, false), Some(Notice::CannotWake));
        assert_eq!(after_wake(false, true), Some(Notice::CannotWake));
    }

    #[cfg(windows)]
    #[test]
    fn each_message_names_its_own_cause() {
        let text = |n| notice_text(n).1;
        assert!(text(Notice::OtherRights).contains("administrator"));
        assert!(!text(Notice::CannotWake).contains("administrator"));
        assert!(text(Notice::CannotWake).contains("could not reach"));
        assert!(text(Notice::NotResponding).contains("Task Manager"));
        assert!(text(Notice::RelaunchBlocked).contains("update is installed"));
        let all = [
            Notice::RelaunchBlocked,
            Notice::OtherRights,
            Notice::CannotWake,
            Notice::NotResponding,
        ];
        for (i, a) in all.iter().enumerate() {
            for b in &all[i + 1..] {
                assert_ne!(text(*a), text(*b), "{a:?} and {b:?} say the same");
            }
        }
    }

    /// Names of the three objects, for one test.
    #[cfg(windows)]
    struct TestNames {
        guard: String,
        show: String,
        shown: String,
    }

    #[cfg(windows)]
    impl TestNames {
        fn new(tag: &str) -> TestNames {
            TestNames {
                guard: test_name(&format!("{tag}-guard")),
                show: test_name(&format!("{tag}-show")),
                shown: test_name(&format!("{tag}-shown")),
            }
        }

        fn names(&self) -> Names<'_> {
            Names {
                guard: &self.guard,
                show: &self.show,
                shown: &self.shown,
            }
        }
    }

    /// Runs the real claim against `names`, recording the messages.
    #[cfg(windows)]
    fn run_claim(relaunch: Option<u32>, names: &TestNames) -> (Launch, bool, Vec<Notice>) {
        let mut told = Vec::new();
        let (launch, owner) = claim_named(relaunch, &names.names(), &mut |n| told.push(n));
        (launch, owner.is_some(), told)
    }

    /// A first instance on a thread of its own: owns the guard until told
    /// to end, and answers a wake the way `listen` does when `answers`.
    #[cfg(windows)]
    fn first_instance(
        names: &TestNames,
        answers: bool,
    ) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>) {
        let (guard, show, shown) = (names.guard.clone(), names.show.clone(), names.shown.clone());
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (end_tx, end_rx) = std::sync::mpsc::channel::<()>();
        let thread = std::thread::spawn(move || {
            let show = Event::create(&show, false).unwrap();
            let shown = Event::create(&shown, true).unwrap();
            assert_eq!(acquire(&guard, Duration::ZERO), Claim::Won);
            ready_tx.send(()).unwrap();
            loop {
                if end_rx.try_recv().is_ok() {
                    return;
                }
                if show.wait(Some(Duration::from_millis(20))) && answers {
                    shown.set();
                }
            }
        });
        ready_rx.recv().unwrap();
        (end_tx, thread)
    }

    #[cfg(windows)]
    #[test]
    fn a_launch_with_the_guard_free_runs_and_keeps_the_wake_events() {
        let names = TestNames::new("free");
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Run);
        assert!(owner, "the first instance did not keep its events");
        assert!(told.is_empty(), "{told:?}");
    }

    #[cfg(windows)]
    #[test]
    fn a_second_launch_that_the_first_answers_exits_quietly() {
        let names = TestNames::new("answered");
        let (end, first) = first_instance(&names, true);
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

    #[cfg(windows)]
    #[test]
    fn a_second_launch_says_so_when_the_first_does_not_answer() {
        let names = TestNames::new("silent");
        let (end, first) = first_instance(&names, false);
        let started = Instant::now();
        let (launch, _, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert_eq!(told, vec![Notice::NotResponding]);
        assert!(started.elapsed() >= SHOWN_WAIT - Duration::from_millis(50));
        end.send(()).unwrap();
        first.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn an_answer_to_an_earlier_launch_is_not_taken_for_this_one() {
        let names = TestNames::new("stale");
        let (end, first) = first_instance(&names, false);
        // A first instance answered a launch that had already given up.
        Event::create(&names.shown, true).unwrap().set();
        let (launch, _, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Exit);
        assert_eq!(told, vec![Notice::NotResponding]);
        end.send(()).unwrap();
        first.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_relaunch_takes_over_once_the_old_app_lets_go() {
        let names = TestNames::new("relaunch");
        let (end, first) = first_instance(&names, false);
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

    /// Creates a named mutex or event (`event`) that no one may open: what a
    /// StemDeck started as administrator leaves for a normal launch. An
    /// empty access list grants nobody anything, which is the same answer.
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
        assert_eq!(acquire(&names.guard, Duration::ZERO), Claim::Denied);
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
        let (end, first) = {
            // A first instance without a usable show event: owns the guard
            // only.
            let guard = names.guard.clone();
            let (ready_tx, ready_rx) = std::sync::mpsc::channel();
            let (end_tx, end_rx) = std::sync::mpsc::channel::<()>();
            let t = std::thread::spawn(move || {
                assert_eq!(acquire(&guard, Duration::ZERO), Claim::Won);
                ready_tx.send(()).unwrap();
                let _ = end_rx.recv();
            });
            ready_rx.recv().unwrap();
            (end_tx, t)
        };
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
    fn a_launch_that_cannot_create_the_guard_runs_unguarded() {
        // A namespace that does not exist: Windows refuses the name itself.
        let names = TestNames {
            guard: format!("NoSuchNamespace\\stemdeck-test-{}", std::process::id()),
            ..TestNames::new("failed")
        };
        assert!(matches!(
            acquire(&names.guard, Duration::ZERO),
            Claim::Failed(_)
        ));
        let (launch, owner, told) = run_claim(None, &names);
        assert_eq!(launch, Launch::Run);
        assert!(!owner);
        assert!(told.is_empty(), "{told:?}");
    }

    #[cfg(windows)]
    #[test]
    fn a_guard_left_by_an_ended_owner_is_taken() {
        let name = test_name("abandoned");
        // The owner ends without releasing it, as a process does, and its
        // handle stays open: an open handle alone must not count.
        let owner = std::thread::spawn({
            let name = name.clone();
            move || acquire(&name, Duration::ZERO)
        });
        assert_eq!(owner.join().unwrap(), Claim::Won);
        assert_eq!(acquire(&name, Duration::from_secs(5)), Claim::Won);
    }

    #[cfg(windows)]
    #[test]
    fn a_guard_held_elsewhere_is_not_taken() {
        let name = test_name("held");
        let (tx, rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
        let owner = std::thread::spawn({
            let name = name.clone();
            move || {
                tx.send(acquire(&name, Duration::ZERO)).unwrap();
                let _ = done_rx.recv();
            }
        });
        assert_eq!(rx.recv().unwrap(), Claim::Won);
        let started = Instant::now();
        assert_eq!(acquire(&name, Duration::from_millis(300)), Claim::Held);
        assert!(started.elapsed() >= Duration::from_millis(250));
        done_tx.send(()).unwrap();
        owner.join().unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_second_launch_wakes_the_first() {
        let name = test_name("show");
        let first = Event::create(&name, false).unwrap();
        let second = Event::create(&name, false).unwrap();
        assert!(
            !first.wait(Some(Duration::from_millis(50))),
            "woken by nothing"
        );
        assert!(second.signal());
        assert!(first.wait(Some(Duration::from_secs(5))), "not woken");
        // Auto-reset: one launch, one wake.
        assert!(!first.wait(Some(Duration::from_millis(50))));
    }

    // Many launches at the same instant, as a double-click or two shortcuts
    // give: exactly one may own the guard, and the ones that lost must not
    // keep it from the next launch.

    const ROLE: &str = "STEMDECK_GUARD_TEST_ROLE";
    const OUT: &str = "STEMDECK_GUARD_TEST_OUT";
    const GUARD_NAME: &str = "STEMDECK_GUARD_TEST_GUARD";
    #[cfg(windows)]
    const GO_NAME: &str = "STEMDECK_GUARD_TEST_GO";
    #[cfg(windows)]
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

    #[cfg(windows)]
    fn manual_event(name: &str) -> windows_sys::Win32::Foundation::HANDLE {
        use windows_sys::Win32::System::Threading::{CreateEventW, OpenEventW, EVENT_ALL_ACCESS};
        let wide = platform::to_wide(name);
        // SAFETY: plain Win32 calls; the name outlives them.
        unsafe {
            let h = CreateEventW(std::ptr::null(), 1, 0, wide.as_ptr());
            if !h.is_null() {
                return h;
            }
            OpenEventW(EVENT_ALL_ACCESS, 0, wide.as_ptr())
        }
    }

    #[cfg(windows)]
    #[test]
    fn exactly_one_of_simultaneous_launches_takes_the_guard() {
        use windows_sys::Win32::System::Threading::SetEvent;
        const LAUNCHES: usize = 8;
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path();
        let guard = test_name("race");
        let go_name = test_name("go");
        let go = manual_event(&go_name);
        assert!(!go.is_null());
        let mut children: Vec<_> = (0..LAUNCHES)
            .map(|i| {
                spawn_role("single_instance::tests::racer_in_child", "racer", out)
                    .env(GUARD_NAME, &guard)
                    .env(GO_NAME, &go_name)
                    .env(INDEX, i.to_string())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for i in 0..LAUNCHES {
            wait_for_file(&out.join(format!("ready-{i}")), Duration::from_secs(60));
        }
        // All of them at once.
        // SAFETY: the handle made above.
        unsafe { SetEvent(go) };
        for child in &mut children {
            assert!(child.wait().unwrap().success(), "a launch failed");
        }
        let results: Vec<String> = (0..LAUNCHES)
            .map(|i| fs::read_to_string(out.join(format!("result-{i}"))).unwrap())
            .collect();
        let won = results.iter().filter(|r| *r == "won").count();
        let held = results.iter().filter(|r| *r == "held").count();
        assert_eq!(won, 1, "launches that took the guard: {results:?}");
        assert_eq!(held, LAUNCHES - 1, "{results:?}");
        // Every one of them has exited: the next launch takes it.
        assert_eq!(acquire(&guard, Duration::from_secs(5)), Claim::Won);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "run by exactly_one_of_simultaneous_launches_takes_the_guard"]
    fn racer_in_child() {
        // Anything but the environment the parent test sets is someone's
        // `cargo test -- --ignored`: do nothing.
        if env::var(ROLE).as_deref() != Ok("racer") {
            return;
        }
        let out = PathBuf::from(env::var_os(OUT).unwrap());
        let guard = env::var(GUARD_NAME).unwrap();
        let i = env::var(INDEX).unwrap();
        let go = manual_event(&env::var(GO_NAME).unwrap());
        assert!(!go.is_null());
        fs::write(out.join(format!("ready-{i}")), "").unwrap();
        // SAFETY: a plain Win32 call on the handle opened above.
        unsafe { windows_sys::Win32::System::Threading::WaitForSingleObject(go, 60_000) };
        let claim = acquire(&guard, Duration::ZERO);
        let result = match claim {
            Claim::Won => "won",
            Claim::Held => "held",
            _ => "other",
        };
        write_whole(&out.join(format!("result-{i}")), result);
        if claim == Claim::Won {
            // Hold it while the others try.
            std::thread::sleep(Duration::from_secs(1));
        }
    }

    // ── The relaunch after an update ──
    //
    // Three processes: this test starts an "old app" child, which takes the
    // guard (Windows), starts a "new app" grandchild with relaunch_args, and
    // exits, as apply_app_update does. The grandchild waits as a relaunch
    // does and writes down how long that took and when it returned, to
    // compare with when the old app left.

    /// The wait a relaunch makes: for the guard on Windows, for the old
    /// process on Linux and macOS.
    #[cfg(windows)]
    fn relaunch_wait(_pid: u32, guard: &str, limit: Duration) -> bool {
        acquire(guard, limit) == Claim::Won
    }

    #[cfg(unix)]
    fn relaunch_wait(pid: u32, _guard: &str, limit: Duration) -> bool {
        platform::wait_for_exit(pid, limit)
    }

    struct Relaunch {
        waited: bool,
        took_ms: u128,
        /// When the wait returned, minus when the old app left.
        after_old_left_ms: i128,
    }

    fn relaunch(old_stays: Duration, limit: Duration, old_gone_first: bool) -> Relaunch {
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().to_path_buf();
        #[cfg(windows)]
        let guard = test_name("relaunch");
        #[cfg(unix)]
        let guard = String::new();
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
        // the old one has exited: on Linux it has been given a new parent by
        // then, on Windows the guard is free.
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
        #[cfg(windows)]
        assert_eq!(acquire(&guard, Duration::ZERO), Claim::Won);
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
        let pid = pid_to_wait_for(&launch).expect("started without the relaunch arguments");
        if env::var_os(OLD_GONE_FIRST).is_some() {
            // The parent test writes this once the old app has exited.
            wait_for_file(&out.join("go"), Duration::from_secs(60));
        }
        fs::write(out.join("new-ready"), "").unwrap();
        let started = Instant::now();
        let exited = relaunch_wait(pid, &guard, limit);
        let took = started.elapsed().as_millis();
        let line = format!(
            "{} {took} {}",
            if exited { "exited" } else { "running" },
            now_ms()
        );
        write_whole(&out.join("new-result"), &line);
    }
}
