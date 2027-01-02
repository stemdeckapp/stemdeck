//! The engine against the fake audio system: every way a run starts, ends and
//! is refused.

use std::sync::atomic::Ordering::SeqCst;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

#[cfg(not(native_audio))]
use super::backend::NO_BACKEND;
use super::backend::{platform_backend, Backend, DeviceList, OpenError};
use super::fake::{device, Fake, FakeBackend, Source};
use super::guard::CEILING;
use super::*;

/// Short waits where a test runs into one, long ones where it must not.
fn quick() -> Limits {
    Limits {
        make: Duration::from_secs(10),
        list: Duration::from_secs(10),
        open: Duration::from_secs(10),
        close: Duration::from_secs(10),
        fade: Duration::from_secs(5),
        first_audio: Duration::from_secs(10),
        stall: Duration::from_secs(10),
        tick: Duration::from_millis(5),
        status: Duration::from_millis(30),
        listen: Duration::from_millis(50),
        click: Duration::from_secs(5),
        gap: Duration::from_millis(5),
        clicks: 3,
    }
}

#[derive(Clone, Default)]
struct Page(Arc<Mutex<Vec<Value>>>);

impl Page {
    fn send(&self) -> SendFn {
        let messages = Arc::clone(&self.0);
        Arc::new(move |m| messages.lock().unwrap().push(m))
    }

    fn of(&self, kind: &str) -> Vec<Value> {
        let all = self.0.lock().unwrap();
        all.iter().filter(|m| m["k"] == kind).cloned().collect()
    }

    fn stopped(&self) -> Vec<(u64, String)> {
        self.of("stopped")
            .iter()
            .map(|m| {
                let reason = m["reason"].as_str().unwrap().to_string();
                (m["run"].as_u64().unwrap(), reason)
            })
            .collect()
    }
}

struct Rig {
    fake: Arc<Fake>,
    engine: Arc<Engine>,
    page: Page,
    session: u64,
}

fn rig(limits: Limits) -> Rig {
    let fake = Fake::new();
    let engine = Arc::new(Engine::new(limits));
    let made = Arc::clone(&fake);
    let status = engine.init_backend(move || Ok(Box::new(FakeBackend(made)) as Box<dyn Backend>));
    assert!(status.available);
    let page = Page::default();
    let session = engine.subscribe(page.send()).unwrap();
    engine.list(session).unwrap();
    Rig {
        fake,
        engine,
        page,
        session,
    }
}

fn request() -> Request {
    Request {
        input_device: "usb".into(),
        output_device: "usb".into(),
        in_channel: 1,
        out_left: 0,
        out_right: 1,
        frames: 128,
        gain: None,
    }
}

impl Rig {
    fn start(&self) -> Result<Started, String> {
        self.engine.start(self.session, &request())
    }

    fn is_idle(&self) -> bool {
        !self.engine.status().running && self.fake.open_count() == 0
    }
}

/// Wait for something another thread does.
fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "never happened: {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn err<T>(code: &str) -> Result<T, String> {
    Err(code.to_string())
}

#[cfg(native_audio)]
#[test]
fn this_build_has_a_backend_and_names_it_without_touching_a_device() {
    let engine = Arc::new(Engine::default());
    let status = engine.init_backend(platform_backend);
    assert_eq!(status.error, None);
    assert!(status.available && !status.running);
    let kind = if cfg!(windows) { "asio" } else { "coreaudio" };
    assert_eq!(status.backend, Some(kind));
    let session = engine.subscribe(Page::default().send()).expect("a session");
    // Nothing was listed yet, so nothing can be opened.
    assert_eq!(engine.start(session, &request()), err(ERR_UNKNOWN_DEVICE));
    engine.shut_down(Duration::from_secs(5));
}

#[cfg(not(native_audio))]
#[test]
fn this_build_has_no_backend_and_says_so() {
    let engine = Arc::new(Engine::default());
    let status = engine.init_backend(platform_backend);
    assert!(!status.available && !status.running);
    assert_eq!(status.backend, None);
    assert_eq!(status.error.as_deref(), Some(NO_BACKEND));
    assert_eq!(
        engine.subscribe(Page::default().send()),
        err(ERR_UNAVAILABLE)
    );
    assert_eq!(engine.list(0), err(ERR_STALE));
    engine.shut_down(Duration::from_secs(5));
}

#[test]
fn a_backend_that_panics_or_hangs_while_starting_is_unavailable() {
    let engine = Engine::new(quick());
    let status = engine.init_backend(|| panic!("on purpose"));
    assert!(!status.available);
    assert!(status.error.unwrap().contains("panicked"));

    let engine = Engine::new(Limits {
        make: Duration::from_millis(50),
        ..quick()
    });
    let status = engine.init_backend(|| {
        std::thread::sleep(Duration::from_millis(500));
        Err("late".into())
    });
    assert!(status.error.unwrap().contains("in time"));
}

#[test]
fn nothing_opens_before_the_page_starts_it() {
    let r = rig(quick());
    assert_eq!(r.fake.opened.load(SeqCst), 0);
    assert!(!r.engine.status().running);
}

#[test]
fn it_starts_is_heard_and_stops() {
    let r = rig(quick());
    let started = r.start().unwrap();
    assert_eq!(started.sample_rate, 48_000);
    assert_eq!((started.input_frames, started.output_frames), (128, 128));
    assert!(r.engine.status().running);
    let config = r.fake.config.lock().unwrap().clone().unwrap();
    assert_eq!((config.in_channel, config.out_channels), (1, [0, 1]));
    until("the input at the output", || r.fake.out_level() == 0.25);

    r.engine.stop(r.session).unwrap();
    assert!(r.is_idle(), "the device is released when stop answers");
    assert_eq!(r.fake.out_level(), 0.0, "it faded out before it closed");
    assert_eq!(r.page.stopped(), [(started.run, "requested".to_string())]);

    r.engine.stop(r.session).unwrap();
    assert_eq!(r.page.stopped().len(), 1, "stopping nothing says nothing");
    assert!(r.start().unwrap().run > started.run, "and it starts again");
}

#[test]
fn a_slow_driver_still_plays_the_whole_fade_out() {
    // So slow that the engine is always waiting for the next block. Closing on
    // the block the fade ends in would leave that block as the last one.
    let r = rig(quick());
    *r.fake.rest.lock().unwrap() = Duration::from_millis(20);
    r.start().unwrap();
    until("the input at the output", || r.fake.out_level() == 0.25);
    r.engine.stop(r.session).unwrap();
    assert_eq!(r.fake.out_level(), 0.0);
}

#[test]
fn the_buffer_reported_is_the_one_delivered() {
    let r = rig(quick());
    r.fake.grant.store(441, SeqCst);
    let started = r.start().unwrap();
    assert_eq!((started.input_frames, started.output_frames), (441, 441));
    until("a status", || !r.page.of("status").is_empty());
    assert_eq!(r.page.of("status")[0]["outputFrames"], 441);
}

#[test]
fn the_status_is_sent_while_it_runs_and_not_after() {
    let r = rig(quick());
    let started = r.start().unwrap();
    until("two statuses", || r.page.of("status").len() >= 2);
    let status = &r.page.of("status")[1];
    assert_eq!(status["run"], started.run);
    assert_eq!(status["sampleRate"], 48_000);
    assert_eq!(status["inputPeak"], 0.25);
    r.engine.stop(r.session).unwrap();
    std::thread::sleep(Duration::from_millis(50));
    let after = r.page.of("status").len();
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(r.page.of("status").len(), after);
}

#[test]
fn a_dropout_the_driver_reports_is_counted_and_goes_on() {
    let r = rig(quick());
    r.start().unwrap();
    r.fake.glitch.store(true, SeqCst);
    until("the dropout in a status", || {
        r.page.of("status").iter().any(|s| s["glitches"] == 1)
    });
    assert!(r.engine.status().running);
}

#[test]
fn a_second_start_or_a_measure_is_refused_while_one_runs() {
    let r = rig(quick());
    r.start().unwrap();
    assert_eq!(r.start(), err(ERR_RUNNING));
    let measured = r.engine.measure(r.session, &request());
    assert_eq!(measured, err(ERR_RUNNING));
    assert_eq!(r.fake.opened.load(SeqCst), 1);
    assert!(r.engine.status().running, "the first goes on");
}

#[test]
fn a_stale_session_is_refused_and_a_new_one_ends_the_old_run() {
    let r = rig(quick());
    r.start().unwrap();
    let page = Page::default();
    let session = r.engine.subscribe(page.send()).unwrap();
    assert!(r.is_idle());
    assert!(r.page.stopped().is_empty(), "the old page hears nothing");
    assert_eq!(r.start(), err(ERR_STALE));
    assert_eq!(r.engine.stop(r.session), err(ERR_STALE));
    assert_eq!(r.engine.list(r.session), err(ERR_STALE));
    assert_eq!(r.engine.stop(0), err(ERR_STALE));
    r.engine.start(session, &request()).unwrap();
    assert_eq!(r.engine.stop(r.session), err(ERR_STALE));
    assert!(r.engine.status().running, "an old page stops nothing");
}

#[test]
fn a_page_load_ends_the_run_and_the_session() {
    let r = rig(quick());
    r.start().unwrap();
    *r.fake.close_delay.lock().unwrap() = Duration::from_millis(1500);
    let asked = Instant::now();
    r.engine.page_left();
    assert!(
        asked.elapsed() < Duration::from_secs(1),
        "the main thread waited"
    );
    until("the device released", || r.is_idle());
    assert_eq!(r.start(), err(ERR_STALE));
    assert!(r.page.stopped().is_empty());
}

#[test]
fn bad_requests_are_refused_before_a_device_is_touched() {
    let r = rig(quick());
    let with = |change: &dyn Fn(&mut Request)| {
        let mut bad = request();
        change(&mut bad);
        r.engine.start(r.session, &bad).unwrap_err()
    };
    assert_eq!(with(&|q| q.in_channel = 2), ERR_BAD_CHANNEL);
    assert_eq!(with(&|q| q.out_left = 4), ERR_BAD_CHANNEL);
    assert_eq!(with(&|q| q.out_right = u32::MAX), ERR_BAD_CHANNEL);
    assert_eq!(
        with(&|q| q.output_device = "mic".into()),
        ERR_BAD_CHANNEL,
        "an input has no output channels"
    );
    for frames in [0, 32, 100, 1024, u32::MAX] {
        assert_eq!(with(&|q| q.frames = frames), ERR_BAD_BUFFER);
    }
    for gain in [-0.1, 4.1, f32::NAN, f32::INFINITY] {
        assert_eq!(with(&|q| q.gain = Some(gain)), ERR_BAD_GAIN);
    }
    for id in ["", "gone", &"x".repeat(5000)] {
        assert_eq!(with(&|q| q.input_device = id.into()), ERR_UNKNOWN_DEVICE);
    }
    assert_eq!(r.fake.opened.load(SeqCst), 0);
    assert!(r.start().is_ok(), "a refusal leaves nothing behind");
}

#[test]
fn what_the_device_allows_is_checked_too() {
    let mut devices = DeviceList {
        devices: vec![device("usb", 2, 2), device("mic", 1, 0)],
        same_device: true,
    };
    let mut asked = request();
    asked.input_device = "mic".into();
    asked.in_channel = 0;
    assert_eq!(check(&devices, &asked), err(ERR_SAME_DEVICE));
    devices.same_device = false;
    assert!(check(&devices, &asked).is_ok());

    devices.devices[0].min_frames = Some(256);
    assert_eq!(check(&devices, &request()), err(ERR_BAD_BUFFER));
    devices.devices[0].min_frames = None;
    devices.devices[0].max_frames = Some(64);
    assert_eq!(check(&devices, &request()), err(ERR_BAD_BUFFER));
}

#[test]
fn a_device_that_was_never_listed_is_unknown() {
    let r = rig(quick());
    let session = r.engine.subscribe(r.page.send()).unwrap();
    r.fake.devices.lock().unwrap().devices.clear();
    r.engine.list(session).unwrap();
    assert_eq!(r.engine.start(session, &request()), err(ERR_UNKNOWN_DEVICE));
}

#[test]
fn listing_does_not_disturb_a_running_device() {
    let r = rig(quick());
    r.start().unwrap();
    let asked = r.fake.lists.load(SeqCst);
    assert_eq!(r.engine.list(r.session).unwrap().devices.len(), 2);
    assert_eq!(r.fake.lists.load(SeqCst), asked, "the last answer stands");
    r.engine.stop(r.session).unwrap();
    r.engine.list(r.session).unwrap();
    assert_eq!(r.fake.lists.load(SeqCst), asked + 1);
}

#[test]
fn a_device_that_does_not_open_says_why_and_leaves_nothing() {
    let r = rig(quick());
    for (error, code) in [
        (OpenError::Busy, ERR_BUSY),
        (OpenError::UnknownDevice, ERR_UNKNOWN_DEVICE),
        (
            OpenError::Other("ASE_NoClock".into()),
            "backend: ASE_NoClock",
        ),
    ] {
        *r.fake.open_error.lock().unwrap() = Some(error);
        assert_eq!(r.start(), err(code));
        assert!(r.is_idle());
    }
    *r.fake.open_error.lock().unwrap() = None;
    r.fake.open_panics.store(true, SeqCst);
    assert!(r.start().unwrap_err().starts_with("backend: "));
    r.fake.open_panics.store(false, SeqCst);
    assert!(r.start().is_ok());
    assert!(r.page.stopped().is_empty(), "no run was announced");
}

#[test]
fn a_driver_that_opens_but_never_calls_is_not_a_start() {
    let r = rig(Limits {
        first_audio: Duration::from_millis(100),
        ..quick()
    });
    r.fake.quiet.store(true, SeqCst);
    assert_eq!(r.start(), err(NO_AUDIO));
    assert!(r.is_idle());
    assert!(r.page.stopped().is_empty());
}

#[test]
fn a_driver_that_hangs_on_open_is_given_up_and_its_late_stream_closed() {
    let r = rig(Limits {
        open: Duration::from_millis(100),
        ..quick()
    });
    *r.fake.open_delay.lock().unwrap() = Duration::from_millis(3000);
    let asked = Instant::now();
    assert_eq!(r.start(), err(ERR_DRIVER_TIMEOUT));
    assert_eq!(r.start(), err(ERR_DRIVER_TIMEOUT));
    assert_eq!(r.engine.list(r.session), err(ERR_DRIVER_TIMEOUT));
    assert!(asked.elapsed() < Duration::from_secs(2), "refused at once");
    let status = r.engine.status();
    assert!(!status.available && !status.running);
    assert_eq!(status.error.as_deref(), Some(ERR_DRIVER_TIMEOUT));

    until("the driver back", || r.engine.status().available);
    assert_eq!(r.fake.opened.load(SeqCst), 1, "it did open, late");
    assert!(r.is_idle(), "and was closed");
    *r.fake.open_delay.lock().unwrap() = Duration::ZERO;
    assert!(r.start().is_ok());
}

#[test]
fn a_driver_that_hangs_on_close_is_silent_and_the_page_knows() {
    let r = rig(Limits {
        close: Duration::from_millis(100),
        ..quick()
    });
    r.start().unwrap();
    *r.fake.close_delay.lock().unwrap() = Duration::from_millis(1000);
    assert_eq!(r.engine.stop(r.session), err(ERR_DRIVER_TIMEOUT));
    assert_eq!(r.page.stopped().len(), 1);
    assert_eq!(r.fake.out_level(), 0.0);
    assert_eq!(r.fake.open_count(), 1, "the driver still has it");
    until("the device released", || {
        r.is_idle() && r.engine.status().available
    });
}

#[test]
fn a_stop_while_the_device_opens_wins() {
    let r = rig(quick());
    *r.fake.open_delay.lock().unwrap() = Duration::from_millis(300);
    let (engine, session) = (Arc::clone(&r.engine), r.session);
    let starting = std::thread::spawn(move || engine.start(session, &request()));
    until("the start under way", || r.engine.status().running);
    r.engine.stop(r.session).unwrap();
    assert_eq!(starting.join().unwrap(), err(REQUESTED));
    assert!(r.is_idle());
    assert!(r.page.stopped().is_empty());
}

#[test]
fn a_lost_device_ends_the_run() {
    let r = rig(quick());
    let run = r.start().unwrap().run;
    r.fake.lose.store(true, SeqCst);
    until("the page told", || !r.page.stopped().is_empty());
    assert_eq!(r.page.stopped(), [(run, "device-lost".to_string())]);
    until("the device released", || r.is_idle());
    assert!(r.start().is_ok(), "replugged, it starts again");
}

#[test]
fn a_driver_that_goes_quiet_ends_the_run() {
    let r = rig(Limits {
        stall: Duration::from_millis(200),
        ..quick()
    });
    let run = r.start().unwrap().run;
    r.fake.quiet.store(true, SeqCst);
    until("the page told", || !r.page.stopped().is_empty());
    assert_eq!(r.page.stopped(), [(run, "no-audio".to_string())]);
    until("the device released", || r.is_idle());
}

#[test]
fn feedback_ends_the_run() {
    let r = rig(quick());
    let run = r.start().unwrap().run;
    *r.fake.source.lock().unwrap() = Source::Loop(1.5);
    // The loop needs a sound to grow from; the level of the last block is it.
    until("the page told", || !r.page.stopped().is_empty());
    assert_eq!(r.page.stopped(), [(run, "feedback".to_string())]);
    until("the device released", || r.is_idle());
}

/// The callbacks' flags of the run, for what the watch thread has not seen yet.
fn flags(r: &Rig) -> Arc<Shared> {
    Arc::clone(&r.engine.lock().run.as_ref().unwrap().shared)
}

/// A watch thread too slow to notice anything in a test.
fn unwatched() -> Limits {
    Limits {
        tick: Duration::from_secs(5),
        ..quick()
    }
}

#[test]
fn a_stop_that_comes_right_after_feedback_still_says_feedback() {
    let r = rig(unwatched());
    let run = r.start().unwrap().run;
    *r.fake.source.lock().unwrap() = Source::Loop(1.5);
    let shared = flags(&r);
    until("the guard", || shared.feedback.load(SeqCst));
    until("silence, with no help from the watch", || {
        r.fake.out_level() == 0.0
    });
    r.engine.stop(r.session).unwrap();
    assert_eq!(r.page.stopped(), [(run, "feedback".to_string())]);

    // The loop needs a sound to grow from.
    *r.fake.source.lock().unwrap() = Source::Level(0.25);
    let run = r.start().unwrap().run;
    until("a sound", || r.fake.out_level() > 0.0);
    *r.fake.source.lock().unwrap() = Source::Loop(1.5);
    let shared = flags(&r);
    until("the guard again", || shared.feedback.load(SeqCst));
    r.engine.suspending();
    assert_eq!(r.page.stopped()[1], (run, "feedback".to_string()));
}

#[test]
fn a_stop_that_comes_right_after_an_unplug_still_says_so() {
    let r = rig(unwatched());
    let run = r.start().unwrap().run;
    r.fake.lose.store(true, SeqCst);
    let shared = flags(&r);
    until("the device lost", || shared.is_lost());
    r.engine.stop(r.session).unwrap();
    assert_eq!(r.page.stopped(), [(run, "device-lost".to_string())]);
    assert!(r.is_idle());

    let run = r.start().unwrap().run;
    r.fake.lose.store(true, SeqCst);
    let shared = flags(&r);
    until("the device lost again", || shared.is_lost());
    r.engine.suspending();
    assert_eq!(
        r.page.stopped()[1],
        (run, "sleep".to_string()),
        "a device that goes as the computer sleeps"
    );
}

#[test]
fn a_loud_input_is_held_at_the_ceiling() {
    let r = rig(quick());
    *r.fake.source.lock().unwrap() = Source::Level(0.5);
    let mut loud = request();
    loud.gain = Some(4.0);
    r.engine.start(r.session, &loud).unwrap();
    until("the ceiling reached", || {
        let level = r.fake.out_level();
        assert!(level <= CEILING);
        level > CEILING - 0.001
    });
}

#[test]
fn a_suspend_releases_the_device_before_it_returns() {
    let r = rig(quick());
    let run = r.start().unwrap().run;
    r.engine.suspending();
    assert!(r.is_idle());
    assert_eq!(r.page.stopped(), [(run, "sleep".to_string())]);
    r.engine.suspending();
    assert_eq!(r.page.stopped().len(), 1);
}

#[test]
fn closing_the_window_stops_it_without_waiting() {
    let r = rig(quick());
    let run = r.start().unwrap().run;
    *r.fake.close_delay.lock().unwrap() = Duration::from_millis(1500);
    let asked = Instant::now();
    r.engine.window_closing();
    assert!(asked.elapsed() < Duration::from_secs(1));
    until("the device released", || r.is_idle());
    assert_eq!(r.page.stopped(), [(run, "closing".to_string())]);
}

#[test]
fn the_exit_releases_the_device_and_refuses_what_comes_later() {
    let r = rig(quick());
    r.start().unwrap();
    r.engine.shut_down(Duration::from_secs(10));
    assert!(r.is_idle());
    assert_eq!(r.start(), err(ERR_CLOSED));
    assert_eq!(r.engine.subscribe(r.page.send()), err(ERR_CLOSED));
    r.engine.init_backend(|| panic!("made after the exit"));
    r.engine.shut_down(Duration::from_secs(10));
}

#[test]
fn the_exit_does_not_wait_for_a_driver_that_hangs() {
    let r = rig(quick());
    r.start().unwrap();
    *r.fake.close_delay.lock().unwrap() = Duration::from_secs(3);
    let asked = Instant::now();
    r.engine.shut_down(Duration::from_millis(100));
    assert!(asked.elapsed() < Duration::from_secs(2));
}

#[test]
fn a_measure_times_every_click_and_releases_the_device() {
    let r = rig(quick());
    *r.fake.source.lock().unwrap() = Source::Loop(1.0);
    let measured = r.engine.measure(r.session, &request()).unwrap();
    assert_eq!((measured.clicks, measured.heard), (3, 3));
    let (min, median, max) = (
        measured.min_ms.unwrap(),
        measured.median_ms.unwrap(),
        measured.max_ms.unwrap(),
    );
    assert!(0.0 < min && min <= median && median <= max);
    assert_eq!(measured.input_peak, 0.5);
    assert_eq!(measured.output_frames, 128);
    assert!(r.is_idle());
    assert!(r.page.0.lock().unwrap().is_empty(), "the answer is enough");
}

#[test]
fn a_measure_with_no_cable_hears_nothing_and_says_so() {
    let r = rig(Limits {
        click: Duration::from_millis(50),
        ..quick()
    });
    *r.fake.source.lock().unwrap() = Source::Level(0.0);
    let measured = r.engine.measure(r.session, &request()).unwrap();
    assert_eq!((measured.clicks, measured.heard), (3, 0));
    assert_eq!(measured.median_ms, None);
    assert_eq!(measured.input_peak, 0.0);
}

#[test]
fn a_measure_can_be_stopped() {
    let r = rig(quick());
    *r.fake.source.lock().unwrap() = Source::Level(0.0);
    let (engine, session) = (Arc::clone(&r.engine), r.session);
    let measuring = std::thread::spawn(move || engine.measure(session, &request()));
    until("the device open", || r.fake.open_count() == 1);
    std::thread::sleep(Duration::from_millis(50));
    r.engine.stop(r.session).unwrap();
    assert_eq!(measuring.join().unwrap(), err(REQUESTED));
    assert!(r.is_idle());
}

#[test]
fn the_page_reads_and_writes_the_documented_names() {
    let asked: Request = serde_json::from_value(json!({
        "inputDevice": "a", "outputDevice": "b", "inChannel": 1,
        "outLeft": 2, "outRight": 3, "frames": 64, "gain": 0.5,
    }))
    .unwrap();
    assert_eq!((asked.out_right, asked.gain), (3, Some(0.5)));
    assert!(serde_json::from_value::<Request>(json!({
        "inputDevice": "a", "outputDevice": "b", "inChannel": 1,
        "outLeft": 2, "outRight": 3, "frames": 64, "buffer": 64,
    }))
    .is_err());

    let keys = |v: Value| -> Vec<String> { v.as_object().unwrap().keys().cloned().collect() };
    let r = rig(quick());
    let status = serde_json::to_value(r.engine.status()).unwrap();
    assert_eq!(
        keys(status),
        ["available", "backend", "buffers", "error", "running"]
    );
    let list = serde_json::to_value(r.engine.list(r.session).unwrap()).unwrap();
    assert_eq!(list["sameDevice"], false);
    assert_eq!(
        keys(list["devices"][0].clone()),
        [
            "id",
            "inputs",
            "maxFrames",
            "minFrames",
            "name",
            "outputs",
            "sampleRate"
        ]
    );
    let started = serde_json::to_value(r.start().unwrap()).unwrap();
    assert_eq!(
        keys(started),
        ["inputFrames", "outputFrames", "run", "sampleRate"]
    );
}
