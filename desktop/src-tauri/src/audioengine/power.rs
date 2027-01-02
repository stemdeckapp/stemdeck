//! Noticing that the computer sleeps.
//!
//! Tauri and tao send no such event on a desktop. So there are two ways, and a
//! run ends with either:
//!
//! - Windows and macOS tell this process before they suspend, and the device is
//!   released before the machine sleeps.
//! - Everywhere, the watch thread compares a clock that goes on during sleep. A
//!   tick that comes seconds late means the process did not run in between, and
//!   the run ends on that first tick after waking. On Linux this is the only
//!   way.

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

/// What IOKit says about a sleep, from IOKit/IOMessage.h.
#[cfg(any(target_os = "macos", test))]
mod message {
    /// The machine would like to sleep because nobody uses it, and asks.
    pub const CAN_SLEEP: u32 = 0xE000_0270;
    /// The machine is going to sleep.
    pub const WILL_SLEEP: u32 = 0xE000_0280;
}

/// Handle one message and say whether macOS waits for an answer to it. It waits
/// 30 seconds for an answer that does not come.
#[cfg(any(target_os = "macos", test))]
fn on_power_message(message: u32, on_suspend: &(dyn Fn() + Send + Sync)) -> bool {
    if message == message::WILL_SLEEP {
        // A panic must not cross into macOS.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(on_suspend));
    }
    // A question is answered with yes: StemDeck keeps no computer awake. The
    // sleep can still be called off, so the sound goes on until it is certain.
    message == message::CAN_SLEEP || message == message::WILL_SLEEP
}

/// Call `on_suspend` each time macOS is about to sleep, for as long as the
/// process lives. macOS waits for it, for at most 30 seconds.
#[cfg(target_os = "macos")]
pub fn watch_suspend(on_suspend: impl Fn() + Send + Sync + 'static) -> Result<(), String> {
    let (tell, told) = std::sync::mpsc::channel();
    // The messages arrive on the run loop of the thread that asked for them, and
    // the main thread's must not wait for an audio device.
    std::thread::Builder::new()
        .name("audio-sleep".into())
        .spawn(move || iokit::run(Box::new(on_suspend), &tell))
        .map_err(|e| e.to_string())?;
    told.recv()
        .map_err(|_| "the thread for it ended".to_string())?
}

#[cfg(target_os = "macos")]
mod iokit {
    use std::ffi::c_void;
    use std::sync::mpsc::Sender;

    type OnSuspend = Box<dyn Fn() + Send + Sync>;
    type PowerCallback = unsafe extern "C" fn(*mut c_void, u32, u32, *mut c_void);

    // From IOKit/pwr_mgt/IOPMLib.h, IOKit/IOKitLib.h and CFRunLoop.h. The io_*
    // types are mach ports, which are 32 bits wide.
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IORegisterForSystemPower(
            context: *mut c_void,
            notify_port: *mut *mut c_void,
            callback: PowerCallback,
            notifier: *mut u32,
        ) -> u32;
        fn IONotificationPortGetRunLoopSource(notify_port: *mut c_void) -> *mut c_void;
        fn IOAllowPowerChange(power: u32, id: isize) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFRunLoopDefaultMode: *const c_void;
        fn CFRunLoopGetCurrent() -> *mut c_void;
        fn CFRunLoopAddSource(run_loop: *mut c_void, source: *mut c_void, mode: *const c_void);
        fn CFRunLoopRun();
    }

    struct Watch {
        on_suspend: OnSuspend,
        /// What the answers go to. Set before the first message can arrive.
        power: u32,
    }

    /// Ask for the messages, say through `tell` whether that worked, and then
    /// handle them. Returns only when it did not work.
    pub fn run(on_suspend: OnSuspend, tell: &Sender<Result<(), String>>) {
        let watch = Box::into_raw(Box::new(Watch {
            on_suspend,
            power: 0,
        }));
        let mut notify_port = std::ptr::null_mut();
        let mut notifier = 0;
        // SAFETY: the two out pointers are to this frame. `watch` is never freed
        // once registered. Messages arrive only inside CFRunLoopRun below, so
        // nothing reads `power` while it is written.
        unsafe {
            let power =
                IORegisterForSystemPower(watch.cast(), &mut notify_port, on_message, &mut notifier);
            if power == 0 {
                drop(Box::from_raw(watch));
                let _ = tell.send(Err("macOS refused the registration".into()));
                return;
            }
            (*watch).power = power;
            CFRunLoopAddSource(
                CFRunLoopGetCurrent(),
                IONotificationPortGetRunLoopSource(notify_port),
                kCFRunLoopDefaultMode,
            );
            let _ = tell.send(Ok(()));
            CFRunLoopRun();
        }
    }

    unsafe extern "C" fn on_message(
        context: *mut c_void,
        _service: u32,
        message: u32,
        id: *mut c_void,
    ) {
        // SAFETY: the context `run` registered, never freed.
        let watch = unsafe { &*context.cast::<Watch>() };
        if super::on_power_message(message, &*watch.on_suspend) {
            // SAFETY: the port and the message id are the ones macOS gave.
            unsafe { IOAllowPowerChange(watch.power, id as isize) };
        }
    }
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

    #[test]
    fn macos_gets_an_answer_to_both_sleep_messages_and_only_a_real_sleep_stops() {
        use std::sync::atomic::{AtomicU32, Ordering};
        static CALLS: AtomicU32 = AtomicU32::new(0);
        let on_suspend = || {
            CALLS.fetch_add(1, Ordering::SeqCst);
            panic!("on purpose");
        };
        assert!(on_power_message(message::CAN_SLEEP, &on_suspend));
        // The sleep was called off, and the machine woke up.
        for other in [0xE000_0290, 0xE000_0300, 0xE000_0320] {
            assert!(!on_power_message(other, &on_suspend));
        }
        assert_eq!(CALLS.load(Ordering::SeqCst), 0);
        assert!(on_power_message(message::WILL_SLEEP, &on_suspend));
        assert_eq!(CALLS.load(Ordering::SeqCst), 1);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_takes_the_registration() {
        watch_suspend(|| {}).expect("registered");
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
