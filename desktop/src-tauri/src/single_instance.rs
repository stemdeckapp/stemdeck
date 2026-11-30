//! One StemDeck desktop app at a time (#1166).
//!
//! Two shells on one library both read and write `user-data.json`, and one
//! save can replace the other's half-written file. So a second launch brings
//! the running window forward and exits (tauri-plugin-single-instance). The
//! installed app and the Windows portable build share the identifier
//! `app.stemdeck.desktop`, so one of each counts as two: that is intended,
//! since they can point at the same library.
//!
//! A debug build (`cargo build`, `cargo tauri dev`) skips the guard, so a
//! developer can run one next to the installed app. Nothing read at run time
//! lifts it in a release build.
//!
//! The one launch that has to start while another StemDeck is still alive is
//! the relaunch after an in-app update: the old process starts the new
//! executable, then exits. The guard would hand that launch to the exiting
//! window, and the updated app would never open. So the updater passes
//! [`relaunch_args`], and the new process waits, bounded, for the old one to
//! be gone before the guard runs ([`wait_for_previous_instance`]).

use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};

/// Names the process a relaunched StemDeck waits for.
const WAIT_FOR_EXIT_ARG: &str = "--wait-for-exit";

/// How long a relaunched StemDeck waits for the process that started it. The
/// old process only stops MIDI (at most 400 ms, midiio::SHUTDOWN_WAIT) and
/// Tauri after the relaunch, so this is generous. Past it, the guard decides:
/// a process still holding the lock after this long is hung, not exiting.
pub const RELAUNCH_WAIT: Duration = Duration::from_secs(30);

/// Whether this build refuses a second instance. Release builds only.
pub fn enforced() -> bool {
    !cfg!(debug_assertions)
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

/// Waits for the StemDeck that relaunched this one to exit, at most `limit`.
/// Called first thing in main, before the guard and before anything reads or
/// writes the data folder. Returns at once for an ordinary launch.
pub fn wait_for_previous_instance(args: &[String], limit: Duration) {
    let Some(pid) = pid_to_wait_for(args) else {
        return;
    };
    let started = Instant::now();
    if wait_for_exit(pid, limit) {
        crate::shell_log(&format!(
            "relaunch: the previous StemDeck (pid {pid}) exited after {} ms",
            started.elapsed().as_millis()
        ));
    } else {
        crate::shell_log(&format!(
            "relaunch: the previous StemDeck (pid {pid}) was still running after {} s; \
             starting anyway",
            limit.as_secs()
        ));
    }
}

/// True once `pid` has exited, false if it was still running after `limit`.
///
/// Windows: a wait on the process handle. A pid that cannot be opened is
/// already gone.
#[cfg(windows)]
fn wait_for_exit(pid: u32, limit: Duration) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
    };
    // INFINITE is u32::MAX; a bounded wait stays below it.
    let ms = u32::try_from(limit.as_millis())
        .unwrap_or(INFINITE - 1)
        .min(INFINITE - 1);
    // SAFETY: plain Win32 calls on a handle opened and closed here.
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return true;
        }
        let waited = WaitForSingleObject(handle, ms);
        CloseHandle(handle);
        waited == WAIT_OBJECT_0
    }
}

/// True once `pid` has exited, false if it was still running after `limit`.
///
/// Linux and macOS: the updater starts this process as its child, and the
/// kernel gives a child a new parent the moment its parent exits, before the
/// parent is reaped. So the old process is gone exactly when it stops being
/// this one's parent. A pid that is not the parent returns at once, which
/// also means a pid passed by hand can never hold a launch up.
#[cfg(unix)]
fn wait_for_exit(pid: u32, limit: Duration) -> bool {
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

/// Registers the guard. Must be the first plugin on the builder, as the
/// plugin's documentation requires: a second launch exits from inside it,
/// and nothing registered before it should have started by then.
pub fn register<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    // The plugin (2.4) unwraps this very call and would panic at launch on a
    // session bus address it cannot parse. Without a usable session bus there
    // is no way to find another instance, so the app starts unguarded rather
    // than not at all. The plugin itself does the same when the bus is
    // missing or refuses the connection.
    #[cfg(target_os = "linux")]
    if let Err(e) = zbus::blocking::connection::Builder::session() {
        crate::shell_log(&format!(
            "single instance: no usable D-Bus session bus ({e}); a second StemDeck is not prevented"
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
/// minimised at once.
pub fn bring_forward<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window("main") else {
        // Still in setup: the window is about to open anyway.
        return;
    };
    let steps = [
        ("show", window.show()),
        ("unminimize", window.unminimize()),
        ("focus", window.set_focus()),
    ];
    for (step, result) in steps {
        if let Err(e) = result {
            crate::shell_log(&format!(
                "single instance: could not {step} the window: {e}"
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::time::SystemTime;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn now_ms() -> u128 {
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    }

    #[test]
    fn only_a_release_build_refuses_a_second_instance() {
        assert_eq!(enforced(), !cfg!(debug_assertions));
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
    fn a_process_that_already_exited_is_not_waited_for() {
        let mut child = crate::childproc::command(env::current_exe().unwrap())
            .arg("--list")
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        let started = Instant::now();
        assert!(wait_for_exit(pid, Duration::from_secs(10)));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    // The relaunch itself, as three processes: this test starts an "old app"
    // child, which starts a "new app" grandchild with relaunch_args and then
    // exits, as apply_app_update does. The grandchild writes down how long
    // its wait took and when it returned, to compare with when the old app
    // left.

    const ROLE: &str = "STEMDECK_RELAUNCH_TEST_ROLE";
    const OUT: &str = "STEMDECK_RELAUNCH_TEST_OUT";
    const OLD_STAYS_MS: &str = "STEMDECK_RELAUNCH_TEST_OLD_STAYS_MS";
    const LIMIT_MS: &str = "STEMDECK_RELAUNCH_TEST_LIMIT_MS";
    const LAUNCH_ARGS: &str = "STEMDECK_RELAUNCH_TEST_ARGS";

    fn spawn_role(test: &str, role: &str, out: &Path) -> std::process::Command {
        let mut cmd = crate::childproc::command(env::current_exe().unwrap());
        cmd.args(["--exact", test, "--ignored", "--test-threads=1"])
            .env(ROLE, role)
            .env(OUT, out)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd
    }

    fn read_number(path: &Path) -> Option<u128> {
        fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    /// Runs one relaunch and returns (waited, ms the wait took, ms the wait
    /// returned after the old app left).
    fn relaunch(old_stays: Duration, limit: Duration) -> (bool, u128, i128) {
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().to_path_buf();
        let status = spawn_role("single_instance::tests::old_app_in_child", "old", &out)
            .env(OLD_STAYS_MS, old_stays.as_millis().to_string())
            .env(LIMIT_MS, limit.as_millis().to_string())
            .status()
            .unwrap();
        assert!(status.success(), "the old app child failed");
        let result = out.join("new-result");
        let deadline = Instant::now() + limit + Duration::from_secs(20);
        while !result.is_file() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        let text = fs::read_to_string(&result).expect("the new app never reported");
        let mut fields = text.split_whitespace();
        let waited = fields.next().unwrap() == "exited";
        let took: u128 = fields.next().unwrap().parse().unwrap();
        let returned_at: u128 = fields.next().unwrap().parse().unwrap();
        let old_left_at = read_number(&out.join("old-left")).expect("the old app never left");
        (waited, took, returned_at as i128 - old_left_at as i128)
    }

    #[test]
    fn a_relaunch_waits_for_the_old_app_to_exit() {
        let (waited, took, after_old_left) =
            relaunch(Duration::from_millis(700), Duration::from_secs(20));
        assert!(waited, "the wait gave up on an old app that was exiting");
        assert!(took >= 300, "the new app did not wait: {took} ms");
        assert!(
            after_old_left >= 0,
            "the wait returned {} ms before the old app left",
            -after_old_left
        );
    }

    #[test]
    fn a_relaunch_stops_waiting_at_the_limit() {
        let (waited, took, _) = relaunch(Duration::from_secs(4), Duration::from_millis(400));
        assert!(!waited, "an old app that stayed was reported as exited");
        // A Windows wait can end up to one timer tick (about 16 ms) early.
        assert!(took >= 350, "the wait ended before the limit: {took} ms");
        assert!(took < 3_500, "the wait ran past the limit: {took} ms");
    }

    #[test]
    #[ignore = "run by the relaunch tests above"]
    fn old_app_in_child() {
        // Anything but the environment the parent test sets is someone's
        // `cargo test -- --ignored`: do nothing.
        if env::var(ROLE).as_deref() != Ok("old") {
            return;
        }
        let out = PathBuf::from(env::var_os(OUT).unwrap());
        let stays: u64 = env::var(OLD_STAYS_MS).unwrap().parse().unwrap();
        let limit = env::var(LIMIT_MS).unwrap();
        // As apply_app_update starts the new executable. The test harness
        // refuses options it does not know, so the relaunch arguments travel
        // in the environment here; the parsing is the same. Never waited
        // for: the old app exiting while the new one runs is the test.
        #[allow(clippy::zombie_processes)]
        let _new_app = spawn_role("single_instance::tests::new_app_in_child", "new", &out)
            .env(LAUNCH_ARGS, relaunch_args(std::process::id()).join("\n"))
            .env(LIMIT_MS, limit)
            .spawn()
            .unwrap();
        // Counted from the moment the new app is waiting: a loaded machine
        // can take seconds to start a process, and an old app gone before
        // the wait began would test nothing.
        let ready = out.join("new-ready");
        let deadline = Instant::now() + Duration::from_secs(30);
        while !ready.is_file() {
            assert!(Instant::now() < deadline, "the new app never started");
            std::thread::sleep(Duration::from_millis(20));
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
        let launch: Vec<String> = env::var(LAUNCH_ARGS)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect();
        let pid = pid_to_wait_for(&launch).expect("started without the relaunch arguments");
        fs::write(out.join("new-ready"), "").unwrap();
        let started = Instant::now();
        let exited = wait_for_exit(pid, limit);
        let took = started.elapsed().as_millis();
        let line = format!(
            "{} {took} {}",
            if exited { "exited" } else { "running" },
            now_ms()
        );
        // Written whole, then renamed, so the parent test never reads half.
        let tmp = out.join("new-result.tmp");
        fs::write(&tmp, line).unwrap();
        fs::rename(tmp, out.join("new-result")).unwrap();
    }
}
