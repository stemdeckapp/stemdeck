//! Noticing that the computer sleeps.
//!
//! Tauri and tao send no such event on a desktop. So there are two ways, and a
//! run ends with either:
//!
//! - Windows tells this process before it suspends, and the device is released
//!   before the machine sleeps.
//! - Everywhere, the watch thread compares a clock that goes on during sleep. A
//!   tick that comes seconds late means the process did not run in between, and
//!   the run ends on that first tick after waking. On macOS and Linux this is
//!   the only way so far.

use std::time::Duration;

/// A tick of 100 ms that took longer than this was a sleep, or a stop of the
/// whole process that the audio did not survive either.
const GAP: Duration = Duration::from_secs(3);

/// Time since some fixed point, sleep included.
pub fn now() -> Duration {
    #[cfg(unix)]
    {
        // `Instant` does not count sleep on these systems.
        #[cfg(target_os = "macos")]
        const CLOCK: libc::clockid_t = libc::CLOCK_MONOTONIC_RAW;
        #[cfg(target_os = "linux")]
        const CLOCK: libc::clockid_t = libc::CLOCK_BOOTTIME;
        let mut t = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: the pointer is to a timespec of this frame. A failed call
        // leaves the zeros, which the detector reads as no time passing.
        unsafe { libc::clock_gettime(CLOCK, &mut t) };
        Duration::new(t.tv_sec as u64, t.tv_nsec as u32)
    }
    #[cfg(windows)]
    {
        // `Instant` is QueryPerformanceCounter, which counts sleep.
        static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        START.get_or_init(std::time::Instant::now).elapsed()
    }
}

pub struct SleepDetector {
    last: Duration,
}

impl SleepDetector {
    pub fn new(now: Duration) -> Self {
        Self { last: now }
    }

    /// Whether the computer slept since the last tick.
    pub fn tick(&mut self, now: Duration) -> bool {
        let gap = now.saturating_sub(self.last);
        self.last = now;
        gap > GAP
    }
}

/// Call `on_suspend` each time Windows is about to suspend, for as long as the
/// process lives. Windows waits about two seconds for it.
#[cfg(windows)]
pub fn watch_suspend(on_suspend: impl Fn() + Send + Sync + 'static) -> Result<(), String> {
    use windows_sys::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::DEVICE_NOTIFY_CALLBACK;

    let context: *mut OnSuspend = Box::into_raw(Box::new(Box::new(on_suspend)));
    let mut params = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
        Callback: Some(suspend_callback),
        Context: context.cast(),
    };
    let mut handle = std::ptr::null_mut();
    // SAFETY: `params` and `handle` are of this frame, and Windows copies the
    // parameters. The context is never freed once registered, so it outlives
    // every callback.
    let code = unsafe {
        PowerRegisterSuspendResumeNotification(
            DEVICE_NOTIFY_CALLBACK,
            std::ptr::from_mut(&mut params).cast(),
            &mut handle,
        )
    };
    if code != 0 {
        // SAFETY: not registered, so nothing else has the pointer.
        drop(unsafe { Box::from_raw(context) });
        return Err(format!("error {code}"));
    }
    Ok(())
}

#[cfg(windows)]
type OnSuspend = Box<dyn Fn() + Send + Sync>;

#[cfg(windows)]
unsafe extern "system" fn suspend_callback(
    context: *const core::ffi::c_void,
    event: u32,
    _setting: *const core::ffi::c_void,
) -> u32 {
    use windows_sys::Win32::UI::WindowsAndMessaging::PBT_APMSUSPEND;
    if event == PBT_APMSUSPEND {
        // SAFETY: the context `watch_suspend` registered, never freed.
        let on_suspend = unsafe { &*context.cast::<OnSuspend>() };
        // A panic must not cross into Windows.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(on_suspend));
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_late_tick_is_a_sleep_and_a_slow_one_is_not() {
        let s = Duration::from_secs_f64;
        let mut d = SleepDetector::new(s(100.0));
        assert!(!d.tick(s(100.1)));
        assert!(!d.tick(s(102.0)), "a busy machine");
        assert!(d.tick(s(3700.0)));
        assert!(!d.tick(s(3700.1)), "told once");
        assert!(!d.tick(s(0.0)), "a clock that fails is not a sleep");
    }

    #[test]
    fn the_clock_runs() {
        let before = now();
        std::thread::sleep(Duration::from_millis(30));
        let passed = now() - before;
        assert!(passed >= Duration::from_millis(20), "{passed:?}");
        assert!(passed < Duration::from_secs(30), "{passed:?}");
    }

    #[cfg(windows)]
    #[test]
    fn windows_takes_the_registration_and_only_a_suspend_calls_back() {
        use std::sync::atomic::{AtomicU32, Ordering};
        use windows_sys::Win32::UI::WindowsAndMessaging::{PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND};
        watch_suspend(|| {}).expect("registered");

        static CALLS: AtomicU32 = AtomicU32::new(0);
        let on_suspend: OnSuspend = Box::new(|| {
            CALLS.fetch_add(1, Ordering::SeqCst);
            panic!("on purpose");
        });
        let context = std::ptr::from_ref(&on_suspend).cast();
        // SAFETY: the context lives until the end of the test.
        unsafe {
            suspend_callback(context, PBT_APMRESUMEAUTOMATIC, std::ptr::null());
            assert_eq!(CALLS.load(Ordering::SeqCst), 0);
            suspend_callback(context, PBT_APMSUSPEND, std::ptr::null());
        }
        assert_eq!(CALLS.load(Ordering::SeqCst), 1);
    }
}
