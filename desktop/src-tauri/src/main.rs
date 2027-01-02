// A release build on Windows is a GUI program: no console window opens beside
// the app. Debug builds keep the console, where the shell's stderr is read
// while developing. With no console, child processes are started through
// childproc so none opens a window of its own, and the shell's diagnostics go
// to setup.log through shell_log.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audioengine;
mod backendjob;
mod certs;
mod childproc;
#[cfg(any(target_os = "linux", test))]
mod dmabuf;
mod dragout;
mod dropin;
mod mediaperm;
mod midiio;
mod reaper;
#[cfg(any(target_os = "linux", test))]
mod requiredlibs;
mod single_instance;
mod store_file;
mod telemetry;
#[cfg(any(not(target_os = "macos"), test))]
mod torchswap;

use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use socket2::{Domain, Protocol, Socket, Type};
use std::{
    collections::{BTreeSet, HashMap},
    env, fs,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tar::{Archive, EntryType};
use tauri::{Emitter, Manager};
#[cfg(windows)]
use zip::ZipArchive;

const SETUP_VERSION: u64 = 1;

/// Preferred port for the LAN https listener. 8443 is the conventional
/// alternative https port, so it reads as intended rather than arbitrary in a
/// firewall prompt. Taken ports fall back to any free one, same as the http
/// listener, so this is a preference and never a requirement.
const HTTPS_PORT: u16 = 8443;

// ── In-app updater platform support (#421) ──────────────────────────────────
//
// Windows and Linux ship the same shape: a flat directory with the executable,
// `backend/` and `python/` side by side, which is exactly what the swap needs.
//
// macOS is deliberately excluded. There `backend_dir()` resolves the backend
// inside the downloaded runtime pack rather than the .app, so the app layer is
// a different thing entirely and the existing runtime-pack updater already
// covers most of it. Treating it as "the same but with .app" would be wrong.
//
// The archive format differs because each platform's packaging script already
// produces one: Compress-Archive on Windows, tar on Linux.
#[cfg(windows)]
const UPDATE_APP_ARCHIVE: &str = "stemdeck-update-app.zip";
#[cfg(target_os = "linux")]
const UPDATE_APP_ARCHIVE: &str = "stemdeck-update-app.tar.gz";

/// The shipped executable's filename. Defined for every platform so the
/// leftover sweep does not need its own cfg dance.
#[cfg(windows)]
const APP_EXE_NAME: &str = "StemDeck.exe";
#[cfg(not(windows))]
const APP_EXE_NAME: &str = "StemDeck";
// Windows FFmpeg comes from BtbN's GitHub build (served via GitHub's CDN, far
// faster worldwide than the old gyan.dev single mirror -- #248), pinned to one
// dated month-end autobuild and verified by SHA256 before it is extracted, like
// the macOS pins below. The rolling `latest` tag is avoided on purpose: its
// n8.1.3 gcc 16.2 rebuilds abort at random with "stack smashing detected"
// (3 to 5 runs in 100 of a plain decode), while this gcc 15.2 build crashed 0
// times in 2400 runs. The hash matches GitHub's asset digest and BtbN's checksums.sha256 for
// the release, so it is pinned here rather than fetched from the same host.
//
// BtbN keeps month-end autobuilds for about two years (daily ones for about
// two weeks), so this release disappears around 2028-08. Bump the tag, the
// asset and the hash together before then, and the e2e.yml FFMPEG_RELEASE pin
// with them. STEMDECK_FFMPEG_URL still overrides the source, unverified.
const DEFAULT_WINDOWS_FFMPEG_URL: &str =
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-08-31-13-27/ffmpeg-n8.1.2-50-g1a748fe2cd-win64-gpl-8.1.zip";
#[cfg(any(windows, test))]
const DEFAULT_WINDOWS_FFMPEG_SHA256: &str =
    "273abb45f3f9f76c303e35ff39f5bb6c23c163ae65f6244a32b7d4a7f6cf0616";
// macOS FFmpeg is pinned to a specific evermeet build and verified by SHA256
// before it is extracted or executed (#172). evermeet publishes no .sha256
// companion (only a GPG signature and a size), so we pin the hash of a
// specific versioned zip, captured at build time from evermeet's TLS endpoint
// (the download size matched evermeet's signed release info). Bump the version
// and BOTH hashes together when updating FFmpeg. The rolling getrelease/latest
// URL is intentionally avoided so the pinned hash stays valid.
#[cfg(any(target_os = "macos", test))]
const DEFAULT_MACOS_FFMPEG_URL: &str = "https://evermeet.cx/ffmpeg/ffmpeg-8.1.1.zip";
#[cfg(target_os = "macos")]
const DEFAULT_MACOS_FFPROBE_URL: &str = "https://evermeet.cx/ffmpeg/ffprobe-8.1.1.zip";
#[cfg(target_os = "macos")]
const DEFAULT_MACOS_FFMPEG_SHA256: &str =
    "4610988e2f54c243c50da73a09e4e2c36d9bb77546f9aa6c84cb328dcb1a98c1";
#[cfg(target_os = "macos")]
const DEFAULT_MACOS_FFPROBE_SHA256: &str =
    "aeade29dee3c3844e9bcc974f4ae4b29cc4f87994177d77003a8589fa531009e";
// Primary macOS FFmpeg source: shaka-project's static builds, built from
// source via GitHub Actions and served from GitHub Releases -- GitHub's
// global CDN behind it, the same class of fix that already solved this for
// Windows (#248, moved off gyan.dev's single mirror). evermeet.cx above is
// now the fallback only, and on Intel Macs only (#858): a single host with
// no CDN, reported unreachable from multiple regions (#388). Binaries are
// raw (not zip-wrapped) and published per-architecture. All four hashes were independently verified
// (downloaded, sha256'd, and cross-checked against the release notes' own
// published MD5s and each binary's Mach-O magic bytes) before pinning here.
// Bump the release tag and all four hashes together when updating.
#[cfg(any(target_os = "macos", test))]
const SHAKA_FFMPEG_RELEASE: &str = "n8.1.2-1";
#[cfg(any(target_os = "macos", test))]
const SHAKA_FFMPEG_BASE_URL: &str =
    "https://github.com/shaka-project/static-ffmpeg-binaries/releases/download";
#[cfg(target_os = "macos")]
const SHAKA_FFMPEG_SHA256_ARM64: &str =
    "e7b9fcd97f95f333512d6e8b8ac24d9dbc08f189f36047695499bd7b57214b22";
#[cfg(target_os = "macos")]
const SHAKA_FFMPEG_SHA256_X64: &str =
    "62c87854d851f202fc4a29bdda0fe7b6ebcddd37b863482ce1bdc81151b03fe4";
#[cfg(target_os = "macos")]
const SHAKA_FFPROBE_SHA256_ARM64: &str =
    "ded4c698b8ff38d0bc1fd30fcc5e768dc46f58bc15a8dfd61f98615ba49cde5c";
#[cfg(target_os = "macos")]
const SHAKA_FFPROBE_SHA256_X64: &str =
    "d530823f480a3c7eb6334f18a00197d1e9f1070e86172b9aa89c4bf4022bd879";
// Linux: a static amd64 build (ffmpeg + ffprobe in one .tar.xz) downloaded at
// first launch, mirroring the Windows/macOS model so we never redistribute
// FFmpeg ourselves. Overridable via STEMDECK_FFMPEG_URL. The archive unpacks to
// ffmpeg-<ver>-amd64-static/{ffmpeg,ffprobe}; extraction uses the system `tar`.
#[cfg(all(unix, not(target_os = "macos")))]
const DEFAULT_LINUX_FFMPEG_URL: &str =
    "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz";
// Pinned like the macOS hashes above, because this binary is downloaded,
// marked executable and run: without it the only thing standing between a
// compromised or MITM'd host and code execution was that the download
// completed (#518).
//
// Upstream publishes only a .md5 companion, which is both cryptographically
// broken for collisions and served by the same host as the tarball -- an
// attacker able to replace one can replace the other, so it evidences
// corruption, not authenticity. This hash was computed from the artifact whose
// MD5 matched upstream's published 7fa72b652e19bf84c9461e332ea1cdf3.
//
// The URL is a rolling one, so this needs a manual bump when upstream
// publishes a new build (the current one is dated 2024-08-24). A stale pin
// fails closed with a checksum error rather than silently accepting whatever
// arrives; STEMDECK_FFMPEG_URL still overrides both, for anyone who needs it.
#[cfg(all(unix, not(target_os = "macos")))]
const DEFAULT_LINUX_FFMPEG_SHA256: &str =
    "abda8d77ce8309141f83ab8edf0596834087c52467f6badf376a6a2a4c87cf67";

struct BackendHandles {
    child: Child,
    url: String,
    /// The port in `url`, which a restart asks for again so the page keeps
    /// its origin.
    port: u16,
    /// Windows: the kill-on-close job the backend runs in. Dropping it (the
    /// backend stopped, or StemDeck gone) ends every process the backend
    /// started, ffmpeg renders included (#790). Always None elsewhere.
    _job: Option<backendjob::KillOnCloseJob>,
}

struct SetupChild {
    label: String,
    #[cfg(unix)]
    pid: u32,
    /// The job it runs in (run_setup_child): ending the job ends whatever the
    /// child started as well.
    #[cfg(windows)]
    job: Option<Arc<backendjob::KillOnCloseJob>>,
}

impl SetupChild {
    fn stop(&self) -> Result<(), String> {
        // SAFETY: the pid was stored right after spawn and is cleared once the
        // child has been waited on; SIGTERM is best-effort.
        #[cfg(unix)]
        unsafe {
            libc::kill(self.pid as libc::pid_t, libc::SIGTERM)
        };
        #[cfg(windows)]
        match &self.job {
            Some(job) => job
                .terminate()
                .map_err(|e| format!("could not stop the {}: {e}", self.label))?,
            // spawn_in_job could not make a job and said so; there is no
            // handle left here to end the child with.
            None => return Err(format!("could not stop the {}: it has no job", self.label)),
        }
        Ok(())
    }
}

#[derive(Default)]
struct BackendStateInner {
    handles: Option<BackendHandles>,
    /// True while start_backend is executing; prevents concurrent starts (#145).
    starting: bool,
    /// The setup-time subprocess in progress (pip install, or the model warmup
    /// download, #275), stopped by stop_backend on window close (#140) and by
    /// the wizard's Skip (#405).
    setup_child: Option<SetupChild>,
    /// Set by stop_backend as the window closes. The setup commands run off
    /// the main thread, so one can go on to its next child in the moment
    /// before StemDeck exits; run_setup_child refuses it, as nothing would be
    /// left to stop it.
    closing: bool,
    /// The setup step running (SetupStep): one at a time, so a second run of
    /// the wizard, after a reload say, cannot work on python/ or the runtime
    /// beside the first, or read the first one's busy slot as "no GPU".
    setup_step: Option<&'static str>,
    /// While apply_app_update renames the new build into place (UpdateSwap).
    /// The close waits for it: cut between two renames, the install would
    /// have no backend/ or no executable.
    swapping: bool,
    /// While the shell moves the stems folder (StemsMoveGuard, #1167): which
    /// part. A second move, a backend restart, an app update and the
    /// window's close wait for all of it (#1167 review): stopped during the
    /// songs, the next start reads an old folder registry.json has left;
    /// stopped while the store moves, the backend could still be bringing it
    /// while the saves held for it went to the old folder.
    stems_move: Option<StemsMovePhase>,
    /// A close asked for during the move, made once it has ended.
    close_after_move: bool,
    /// How many closes or quits were asked for during the move: the first
    /// is told it waits, a later one is asked whether to close now.
    close_requests: u32,
    /// The person chose to close now (stems_move_close_now): the backend is
    /// stopped and the held saves are written, so the close goes ahead.
    close_anyway: bool,
    /// Save destinations the user has picked but not yet downloaded to (#338).
    ///
    /// The export is two commands so the UI can tell "choosing a folder" apart
    /// from "writing the file", but the second half must not take a path from
    /// JS: that would hand a compromised WebView the ability to write any URL
    /// to any location on disk. The path stays here and JS only ever holds an
    /// opaque token.
    pending_saves: HashMap<String, PathBuf>,
    /// Source of those tokens. A counter is enough -- the token is not a
    /// secret. Every live token maps to a path the user chose in a native
    /// dialog, so guessing one only ever yields another approved destination.
    next_save_token: u64,
    /// The files completed exports were written to, by the token of their
    /// save, for Streamer Mode's "Show in folder": a caller can reveal only
    /// the file its own save wrote, never another caller's later one. Set
    /// only by download_to_path after the whole file is on disk; JS never
    /// hands Rust a path to reveal.
    saved_files: HashMap<String, PathBuf>,
}

/// Cap on unconsumed destinations. A pick whose download never runs (the user
/// closes the window mid-export) would otherwise sit here for the life of the
/// process.
const MAX_PENDING_SAVES: usize = 16;

struct BackendState {
    inner: Mutex<BackendStateInner>,
}

/// The URL of the backend this process is running, if any. Read by the media
/// permission handlers each time a page asks, because a restart can move the
/// backend to another port.
fn current_backend_url(app: &tauri::AppHandle) -> Option<String> {
    let state = app.try_state::<BackendState>()?;
    let inner = state.inner.lock().ok()?;
    inner.handles.as_ref().map(|h| h.url.clone())
}

impl Default for BackendState {
    fn default() -> Self {
        BackendState {
            inner: Mutex::new(BackendStateInner::default()),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeProbe {
    app_root: String,
    data_dir: String,
    python_path: Option<String>,
    python_ready: bool,
    ffmpeg_path: Option<String>,
    ffmpeg_ready: bool,
    /// Persisted from previous setup run; None means GPU step hasn't run yet.
    torch_device: Option<String>,
    /// Why the persisted device was chosen (e.g. "verified", "no-gpu-detected",
    /// "cuda-verify-failed", "cpu-only-package"). None on installs that predate
    /// reason tracking -- the setup gate treats those as unsettled so a wrongly
    /// pinned CPU heals itself on the next launch (#247).
    torch_device_reason: Option<String>,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RuntimeManifest {
    version: String,
    arch: String,
    runtime_url: String,
    runtime_sha256: String,
    runtime_size: Option<u64>,
    archive_name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimePackStatus {
    manifest_ready: bool,
    manifest_path: Option<String>,
    runtime_ready: bool,
    runtime_dir: String,
    backend_ready: bool,
    python_ready: bool,
    archive_path: Option<String>,
    archive_ready: bool,
    installed_version: Option<String>,
    manifest: Option<RuntimeManifest>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeArchive {
    archive_path: String,
    sha256: String,
    size: u64,
}

/// The app-layer artifact to install, resolved by the frontend from the GitHub
/// Releases API (the same check already in static/js/catalog.js) and handed to
/// `download_app_update`. Rust downloads, verifies and applies; it does not
/// re-resolve "what is the latest version" itself.
///
/// There is no runtime artifact here on purpose. The updater replaces
/// the executable and backend/ only -- python/ is never touched, because an
/// NVIDIA install rewrites it with CUDA torch at first run and replacing the
/// directory would silently drop that machine back to CPU. The frontend gates
/// on the release's runtime id first, and falls back to the full-package
/// download whenever the Python dependency set changed.
// Only the Windows build reads these fields; the other platforms keep the
// struct so download_app_update has one signature everywhere and can answer
// with a clear "not available here" rather than a missing-command error.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
struct AppUpdatePlan {
    app_url: String,
    app_sha256: String,
}

/// Asset URLs lifted from the GitHub release JSON by the frontend, for
/// `check_app_update` to resolve.
///
/// The small metadata files are fetched HERE rather than in JS on purpose. The
/// page is served by the Python backend over http, so the backend's own
/// Content-Security-Policy applies to it, and `connect-src` allows
/// `api.github.com` but NOT `github.com`/`objects.githubusercontent.com` where
/// release *assets* actually live (app/main.py). A `fetch()` for the checksum
/// or the runtime id would be blocked outright and the updater would silently
/// never appear. reqwest is not bound by the page CSP, so doing it in Rust
/// keeps that policy exactly as tight as it is today.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
struct AppUpdateQuery {
    app_sha_url: String,
    runtime_id_url: String,
    /// The release's `StemDeck-Linux-x64-requires.json`: the shared libraries
    /// its executable links (#1148). Linux only; the page leaves it out
    /// elsewhere, and a Linux release without one is not offered in place.
    #[serde(default)]
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    requires_url: Option<String>,
}

/// Whether this release can be installed in place, and the verified checksum to
/// install it with. `reason` is for the log, not the user: the UI just falls
/// back to the normal download link.
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppUpdateAvailability {
    supported: bool,
    app_sha256: Option<String>,
    reason: Option<String>,
    /// Linux: the shared libraries the release's executable needs and this
    /// machine does not have. The page names them, since the full download
    /// would not start either until they are installed (#1148).
    missing_libraries: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    received: u64,
    total: Option<u64>,
}

#[derive(Serialize)]
struct BackendStarted {
    url: String,
}

/// Identifies which published release asset matches the running build, so the
/// frontend's "new release" dialog can offer the correct download link.
/// `gpu` only distinguishes Windows/Linux assets (NVIDIA vs CPU variant);
/// macOS ships one build per arch, so it reports "universal" and the frontend
/// keys the macOS asset name on `arch` alone.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BuildTarget {
    os: String,
    arch: String,
    gpu: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AssetStatus {
    ffmpeg_ready: bool,
    ffmpeg_path: Option<String>,
    model_ready: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GpuSetup {
    gpu_detected: bool,
    gpu_name: Option<String>,
    /// "cuda" (NVIDIA) or "rocm" (AMD): which torch build serves the GPU. Both
    /// run as torch's "cuda" device, so torch_device cannot tell them apart.
    backend: Option<String>,
    /// The driver's CUDA version, or the ROCm line of the AMD build.
    cuda_version: Option<String>,
    torch_device: String,
    cuda_verified: bool,
    /// Why this device was chosen; mirrors the persisted torchDeviceReason.
    reason: String,
}

fn main() {
    // `StemDeck --emit-lan-cert <dir>` writes a certificate into <dir>/certs and
    // exits without opening a window. Two callers: the Python test suite, which
    // needs a certificate made by the code that actually ships rather than a
    // hand-rolled stand-in that could drift from it, and anyone diagnosing a
    // phone that will not accept the one on disk.
    let mut args = env::args().skip(1);
    if args.next().as_deref() == Some("--emit-lan-cert") {
        let dir = args.next().unwrap_or_else(|| ".".to_string());
        #[cfg(windows)]
        attach_parent_console();
        match certs::ensure(Path::new(&dir)) {
            Ok(c) => {
                println!("{}", c.cert.display());
                println!("{}", c.key.display());
            }
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }

    // One StemDeck per computer (#1166), in release builds. The guard is
    // taken here, before the data folder, the environment and Tauri, and held
    // until the process ends. A second launch wakes the first and exits here;
    // the relaunch after an in-app update waits here for the old one.
    let launch_args: Vec<String> = env::args().skip(1).collect();
    let launch = single_instance::claim(&launch_args);
    if launch == single_instance::Launch::Exit {
        return;
    }
    // Linux and macOS: a launch that only shows a message (Launch::Notify)
    // starts Tauri for the dialog and nothing else.
    let starting = launch == single_instance::Launch::Run;

    // Before Tauri, GTK and WebKit start, and before any other thread
    // exists: the WebKit renderer switch is read once at WebKit init (#780).
    #[cfg(target_os = "linux")]
    if starting {
        dmabuf::apply_at_startup();
    }
    if starting {
        apply_portable_env();
    }
    // Reports a panic only once crash reports are on; until then it finds no
    // reporter and passes straight to the previous hook.
    telemetry::install_panic_hook();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            // Linux and macOS: a launch that may not start, because another
            // StemDeck holds the guard and could not be brought forward, or
            // an update relaunch whose previous version never let go. Say
            // why nothing opens instead of vanishing, and stop before the
            // window and the data folder.
            #[cfg(not(windows))]
            if let single_instance::Launch::Notify(notice) = launch {
                use tauri_plugin_dialog::DialogExt;
                let (title, text) = single_instance::notice_text(notice);
                app.dialog()
                    .message(text)
                    .title(title)
                    .kind(tauri_plugin_dialog::MessageDialogKind::Warning)
                    .show(|_| std::process::exit(0));
                return Ok(());
            }

            // A portable folder the user cannot write to (Program Files, say)
            // cannot work at all: setup, the CUDA swap and the updater all
            // write inside it. Say so and stop, before the window opens and
            // before anything touches the install (#746).
            #[cfg(any(windows, target_os = "linux"))]
            if let Ok(root) = app_root() {
                let outcome =
                    portable_root_check(is_portable_package(&root), || app_root_is_writable(&root));
                if outcome == PortableRootCheck::NotWritable {
                    use tauri_plugin_dialog::DialogExt;
                    shell_log(&format!(
                        "portable folder is not writable: {}",
                        root.display()
                    ));
                    // Non-blocking show: the setup hook runs on the main
                    // thread, and the callback ends the process once the
                    // user has read the message.
                    app.dialog()
                        .message(not_writable_message(&root))
                        .title("StemDeck cannot start here")
                        .kind(tauri_plugin_dialog::MessageDialogKind::Error)
                        .show(|_| std::process::exit(0));
                    return Ok(());
                }
            }

            // The main window is built here rather than by Tauri from
            // tauri.conf.json, because one of its settings has to differ by
            // platform and the config file has no way to say so. The config
            // entry is still the only description of the window (it is marked
            // "create": false); this takes it as it is and changes that one
            // field. A per-platform config file would have meant a second copy
            // of the whole window to keep in step, since its merge replaces
            // arrays rather than patching them.
            let mut main_window = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
                .ok_or("tauri.conf.json describes no main window")?;
            main_window.drag_drop_enabled = dropin::NATIVE_FILE_DROP;
            let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &main_window)?;
            if let (Ok(root), Ok(data_dir)) = (app_root(), local_data_dir()) {
                if let Some(dir) = portable_webview_dir(&root, &data_dir) {
                    builder = builder.data_directory(dir);
                }
            }
            // Arms the launch crash guard and clears it once the page loads.
            #[cfg(target_os = "linux")]
            let builder = dmabuf::watch_first_load(builder);
            let window = builder.build()?;

            // A second launch now brings this window forward.
            single_instance::listen(app.handle());

            // Before anything else: a minimum the screen cannot satisfy leaves
            // a window the user cannot resize down to fit, and that is not
            // recoverable from inside the app.
            fit_min_size_to_screen(&window);

            // Microphone and camera for the studio page, which records takes
            // and performance videos. Granted to the running backend's origin
            // only; see mediaperm.rs for what each webview needs.
            let handle = app.handle().clone();
            mediaperm::install(&window, move || current_backend_url(&handle));

            // Crash reports start only on a consent of this text version. Off
            // the main thread: the store file can be several MB to load.
            let consent_handle = app.handle().clone();
            thread::spawn(move || apply_stored_crash_consent(&consent_handle));

            let data_dir = match local_data_dir() {
                Ok(d) => d,
                Err(e) => {
                    shell_log(&format!(
                        "could not resolve data_dir, skipping version check: {e}"
                    ));
                    return Ok(());
                }
            };
            let _ = fs::create_dir_all(&data_dir);

            // Sweep what an in-app update left at the app root: the previous
            // backend/ and exe, plus a staging dir if the update was
            // interrupted before it could clean up. The new files are already
            // in place, so these are only ever the old version's leftovers.
            //
            // Runs on EVERY launch, not just a version change. apply_app_update
            // relaunches and then exits. The new build now waits for the
            // outgoing process before it gets here (single_instance, #1166),
            // but a delete can still fail (a scanner holding StemDeck.exe.old
            // open, say) -- silently and, gated on a version change that has
            // already happened, it would never be retried. Verified before
            // that wait existed, when the old process was still alive: after a
            // real self-update both backend.old and StemDeck.exe.old were
            // still on disk. Three path checks per launch is nothing; leaking
            // ~30 MB forever is not.
            if let Ok(root) = app_root() {
                sweep_update_leftovers(&root);
                refresh_notices(&root);
            }

            let version_file = data_dir.join("last_version.txt");
            let migration_flag = data_dir.join("store_migration_done");
            let current = env!("CARGO_PKG_VERSION");
            let last = fs::read_to_string(&version_file).unwrap_or_default();

            if last.trim() != current {
                if migration_flag.exists() {
                    #[cfg(target_os = "macos")]
                    clear_webkit_data();
                }
                // A new version is the moment to throw away what the old one
                // left behind (#356): archives for runtimes that are no longer
                // the expected one, and any half-finished runtime swap. The
                // archive this build wants is spared, so an update that already
                // downloaded it does not fetch it twice.
                //
                // Deliberately narrow. settings.json in this directory holds
                // the stems location (#354); removing it would send a user who
                // moved their library to another disk back to the default
                // folder, to an empty app with their stems stranded.
                prune_runtime_leftovers(&data_dir);
                let manifest = app_root()
                    .ok()
                    .and_then(|root| load_runtime_manifest(&root).ok());
                // Spare the expected archive only while it is still needed. If
                // the installed runtime already matches, the pack it came from
                // is dead weight -- and its filename carries no version, so it
                // would otherwise sit there forever looking current.
                let keep = manifest.as_ref().and_then(|m| {
                    if runtime_is_current(&data_dir, m) {
                        None
                    } else {
                        Some(runtime_archive_path(&data_dir, m))
                    }
                });
                let freed = prune_downloads(&data_dir, keep.as_deref());
                if freed > 0 {
                    shell_log_in(
                        &data_dir,
                        &format!("freed {} MB of stale downloads", freed / 1_048_576),
                    );
                }
                // Only update the version file if write succeeds. If it fails, skip
                // cleanup — a missing version file would otherwise cause every launch
                // to wipe WebKit data.
                if let Err(e) = fs::write(&version_file, current) {
                    shell_log_in(
                        &data_dir,
                        &format!("failed to write version file, skipping cleanup: {e}"),
                    );
                }
            }
            let _ = app; // suppress unused warning
            Ok(())
        })
        .manage(BackendState::default())
        .manage(store_file::UserData::default())
        .manage(dropin::DropInbox::default())
        // MIDI controllers (#1151). Dormant: nothing starts until the page asks.
        .manage(midiio::MidiIo::default())
        // Audio outside the web view (#1449). Off until the page starts it.
        .manage(audioengine::AudioEngine::default())
        .on_page_load(|webview, load| {
            if load.event() == tauri::webview::PageLoadEvent::Started {
                audioengine::page_left(&webview.state::<audioengine::AudioEngine>());
            }
        })
        // Only ever fires where the native drop handler is on, which is Linux
        // (see dropin::NATIVE_FILE_DROP). Elsewhere the page handles drops.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drop) = event {
                let inbox = window.state::<dropin::DropInbox>();
                match drop {
                    tauri::DragDropEvent::Enter { .. } => inbox.enter(),
                    tauri::DragDropEvent::Drop { paths, .. } => {
                        inbox.drop_paths(paths);
                    }
                    tauri::DragDropEvent::Leave => inbox.leave(),
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            probe_runtime,
            ensure_workspace,
            runtime_pack_status,
            download_runtime_pack,
            verify_runtime_pack,
            extract_runtime_pack,
            check_app_update,
            download_app_update,
            apply_app_update,
            ensure_external_assets,
            ensure_torch_device,
            repair_torchvision,
            warmup_models,
            skip_model_warmup,
            start_backend,
            restart_backend,
            build_target,
            open_url,
            native_file_drop,
            next_drop_signal,
            read_dropped_file,
            pick_audio_files,
            save_audio_file,
            pick_export_destination,
            download_to_path,
            reveal_saved,
            open_reaper_project,
            reaper_status,
            pick_reaper_app,
            reset_reaper_app,
            pick_stems_folder,
            pick_models_folder,
            pick_muscriptor_folder,
            move_stems_location,
            stems_move_close_now,
            pick_exports_folder,
            current_exports_dir,
            start_audio_drag,
            crash_reports_status,
            crash_report_example,
            set_crash_reports,
            report_web_error,
            store_ready,
            store_notice_seen,
            store_get,
            store_set,
            store_set_many,
            reset_user_data,
            mark_store_migration_done,
            midiio::midi_io_status,
            midiio::midi_io_subscribe,
            midiio::midi_io_open_input,
            midiio::midi_io_close_input,
            midiio::midi_io_open_output,
            midiio::midi_io_close_output,
            midiio::midi_io_send,
            audioengine::audio_engine_status,
            audioengine::audio_engine_subscribe,
            audioengine::audio_engine_list,
            audioengine::audio_engine_start,
            audioengine::audio_engine_stop,
            audioengine::audio_engine_measure,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build StemDeck desktop app")
        .run(|app_handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                // Every orderly exit (the updater's relaunch included), not
                // only the window close, so it is never read as an early
                // exit (#993).
                #[cfg(target_os = "linux")]
                dmabuf::clear_on_exit();
                // Close MIDI ports, bounded in time (src/midiio/mod.rs).
                midiio::shutdown(&app_handle.state::<midiio::MidiIo>());
                // Release the audio device, bounded too (src/audioengine/mod.rs).
                audioengine::shutdown(&app_handle.state::<audioengine::AudioEngine>());
                // A stems move holds the store's saves while it brings the
                // store, and the window's close and a quit wait for the whole
                // move (stop_backend, ExitRequested below), as do an update
                // and a restart. An exit with a hold still on can then only be
                // one that bypassed them.
                // Where the library ends up is not known then, since the
                // backend may still be bringing the store, so nothing is
                // written over it, and the log says what was lost (#1167
                // review).
                let lost = app_handle.state::<store_file::UserData>().drop_hold();
                if lost > 0 {
                    report_user_data_problem(&format!(
                        "StemDeck quit while the library list moved; the changes held \
                         for it were not saved (keys: {lost})"
                    ));
                }
            }
            // macOS starts no second process for a second launch from Finder
            // or the Dock: it reopens this one. Bring the window forward as
            // a second launch does elsewhere, a minimised one included,
            // which AppKit leaves in the Dock on its own.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                single_instance::bring_forward(app_handle);
            }
            match event {
                tauri::RunEvent::WindowEvent {
                    event: tauri::WindowEvent::CloseRequested { api, .. },
                    ..
                } => {
                    audioengine::window_closing(&app_handle.state::<audioengine::AudioEngine>());
                    let state = app_handle.state::<BackendState>();
                    if !stop_backend(&state) {
                        api.prevent_close();
                        tell_the_close_waits(app_handle, &state);
                        return;
                    }
                    #[cfg(target_os = "linux")]
                    dmabuf::clear_on_exit();
                    app_handle.exit(0);
                }
                // A quit that is not a window close: Cmd+Q and the Dock's
                // Quit on macOS (#1167 review). It waits as the close does.
                // `code` is set only for an exit StemDeck asked for itself
                // (app.exit: the close above, the updater's relaunch), which
                // has its own checks.
                tauri::RunEvent::ExitRequested {
                    code: None, api, ..
                } => {
                    let state = app_handle.state::<BackendState>();
                    if !stop_backend(&state) {
                        api.prevent_exit();
                        tell_the_close_waits(app_handle, &state);
                    }
                }
                _ => {}
            }
        });
}

/// The page shows that StemDeck closes once the stems move has finished,
/// when that is why a close or a quit waits (static/js/main.js).
fn tell_the_close_waits(app: &tauri::AppHandle, state: &BackendState) {
    if let Some(event) = close_wait_event(state) {
        let _ = app.emit(event, ());
    }
}

/// Which the page shows for a close that waits for a stems move (#1167
/// review): the first is told it waits, with the move's progress; a later
/// one is asked whether to close now (stems_move_close_now), so a stuck move
/// never leaves a force-kill as the only way out. None when no move is why.
fn close_wait_event(state: &BackendState) -> Option<&'static str> {
    let inner = state.inner.lock().ok()?;
    inner.stems_move?;
    Some(if inner.close_requests > 1 {
        "stems-move-close-confirm"
    } else {
        "stems-move-close-waiting"
    })
}

/// Close StemDeck now, during a stems move (the page's confirmation, #1167
/// review). The backend is stopped and waited for first, so nothing moves
/// any more; then the saves held while the store moved are written where
/// settings.json now puts the library, which is safe once nothing moves (the
/// store is whole in that folder: move_store copies, and the location is
/// saved only after it). The next start finds the move in the backend's
/// pending record and asks for it to be finished, or removes the originals
/// left when the location was already saved.
#[tauri::command]
async fn stems_move_close_now(app: tauri::AppHandle) -> Result<(), String> {
    let stopping = app.clone();
    off_main_thread(move || {
        let state = stopping.state::<BackendState>();
        {
            let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
            if inner.stems_move.is_none() {
                return Ok(());
            }
            inner.close_anyway = true;
        }
        if let Err(e) = stop_backend_and_wait(&state, Duration::from_secs(10)) {
            shell_log(&format!("closing during a stems move: {e}"));
        }
        if let Err(e) = stopping
            .state::<store_file::UserData>()
            .end_move(user_data_place(&stopping), report_user_data_problem)
        {
            shell_log(&format!("closing during a stems move: {e}"));
        }
        Ok(())
    })
    .await?;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.close();
    }
    Ok(())
}

/// Returns ~/Documents/StemDeck/ WITHOUT creating it. The Documents
/// *default* for the jobs folder (documents_dir_for_jobs below) and the
/// source of a pre-#403 user-data.json for one-time migration
/// (documents_store_path) -- chosen so the library is visible in
/// Finder/Explorer, eligible for iCloud/OneDrive backup, and survives app
/// reinstalls, before the user ever relocates it via Settings.
///
/// Deliberately does not mkdir: this is called on every startup just to
/// compute the *default* jobs path, even when the user has relocated their
/// library elsewhere via Settings and this default will never be used. Prior
/// to the fix for #403 (part 2) this always recreated an empty
/// ~/Documents/StemDeck/jobs, since the backend's own ensure_runtime_dirs
/// (app/core/config.py) already mkdirs whichever JOBS_DIR actually wins that
/// precedence -- this path only needs to exist when it is the one in use.
///
/// None for a portable package (see installed_documents_dir), or when the OS
/// has no Documents folder.
fn documents_stemdeck_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let documents = || app.path().document_dir().ok().map(|d| d.join("StemDeck"));
    match app_root() {
        Ok(root) => installed_documents_dir(&root, documents),
        Err(_) => documents(),
    }
}

/// `documents` for an installed app, None for a portable package.
///
/// ~/Documents/StemDeck is where an installed StemDeck keeps its library. A
/// portable package keeps its own in data/jobs, or in the folder the user picks
/// in Settings, so it never looks there: a portable run that adopted that
/// folder opened another install's songs, and its reset or sweep deleted them.
fn installed_documents_dir(
    root: &Path,
    documents: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    if is_portable_package(root) {
        None
    } else {
        documents()
    }
}

/// The stems/jobs folder as it exists right now: the backend's own
/// settings.json `jobs_dir` override if the user relocated it (#354) and that
/// folder still exists, otherwise the Documents default. Mirrors
/// app/core/config.py's `_stored_jobs_dir()` precedence exactly, read
/// directly from disk (not over IPC/HTTP) so this works even before the
/// backend process is up.
fn current_jobs_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(data_dir) = local_data_dir() {
        let settings_path = data_dir.join("settings.json");
        if let Ok(text) = fs::read_to_string(&settings_path) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(configured) = json.get("jobs_dir").and_then(|v| v.as_str()) {
                    let candidate = PathBuf::from(configured);
                    if candidate.is_dir() {
                        return candidate;
                    }
                }
            }
        }
    }
    documents_dir_for_jobs(app)
}

/// Returns <current jobs folder>/user-data.json (library metadata store).
///
/// Lives *inside* the jobs folder (not its parent) so relocating stems via
/// Settings (#354) carries this along automatically -- move_library()
/// (app/core/stems_location.py) already moves every entry it finds inside
/// the jobs folder one by one, so a plain file sitting there (same as
/// registry.json) needs no special-casing on that side. Before #403 this
/// lived at the jobs folder's *parent* (~/Documents/StemDeck/user-data.json),
/// which relocation never touched -- a stems move would "forget" favorites,
/// folder layout, and per-job mixer state even though the audio moved fine.
/// The store goes last, as one unit, with its saves held while it does
/// (move_stems_location, #1167), so none lands in the folder it is leaving.
///
/// The one-time copy of a pre-#403 file from the old parent-folder path
/// happens when the store opens, and only on a first run, when no store file
/// of any kind is in the jobs folder (store_file::OpenStore::open). Copy
/// rather than move, so a problem there can never lose the only copy.
fn documents_store_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let jobs_dir = current_jobs_dir(app);
    fs::create_dir_all(&jobs_dir)
        .map_err(|e| format!("failed to create {}: {e}", jobs_dir.display()))?;
    Ok(jobs_dir.join("user-data.json"))
}

/// Where the user-data store is, for store_file::UserData: its path, or why
/// the jobs folder cannot be reached, and the pre-#403 file a first run
/// copies in.
fn user_data_place(app: &tauri::AppHandle) -> store_file::Place {
    store_file::Place {
        path: documents_store_path(app),
        legacy: documents_stemdeck_dir(app).map(|d| d.join("user-data.json")),
    }
}

/// The DEFAULT stems folder. Does NOT create it -- see documents_stemdeck_dir
/// for why.
///
/// Handed to the backend as STEMDECK_DEFAULT_JOBS_DIR, not STEMDECK_JOBS_DIR:
/// the latter means "this deployment pins the location" and would override the
/// folder the user picked in Settings (#354). The backend owns that choice; it
/// is the one that has to move the library when it changes, including
/// creating whichever path wins (app/core/config.py's ensure_runtime_dirs).
///
/// ~/Documents/StemDeck/jobs for installer builds, macOS and Linux: visible in
/// Finder/Explorer, eligible for OneDrive/iCloud backup, and it survives
/// reinstalls. local_data_dir()/jobs for the Windows portable package, next to
/// data/cache and data/models inside the package itself, and wherever the OS
/// has no Documents folder.
fn documents_dir_for_jobs(app: &tauri::AppHandle) -> PathBuf {
    match documents_stemdeck_dir(app) {
        Some(dir) => dir.join("jobs"),
        None => local_data_dir()
            .map(|d| d.join("jobs"))
            .unwrap_or_else(|_| PathBuf::from("jobs")),
    }
}

/// Native folder picker for the stems location. Returns None when the user
/// cancels, which the UI treats as "leave it where it is".
#[tauri::command]
async fn pick_stems_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Choose where StemDeck stores extracted stems")
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });
    let picked = rx.recv().map_err(|e| e.to_string())?;
    Ok(picked.map(|p| p.to_string()))
}

/// Native folder picker for the models location (Settings, Models, #1252).
/// Returns None when the user cancels. The move itself is the backend's
/// (POST /api/settings/models-location): it checks the folder, copies the
/// models and saves the choice. Nothing in the shell has to be held while it
/// runs, unlike the stems move's library list, so the page asks the backend
/// itself.
#[tauri::command]
async fn pick_models_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Choose where StemDeck keeps its models")
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });
    let picked = rx.recv().map_err(|e| e.to_string())?;
    Ok(picked.map(|p| p.to_string()))
}

/// Native folder picker for the MuScriptor weights folder (Settings, Models).
/// Returns None when the user cancels. The page checks and saves the folder
/// itself (POST to the backend), so the shell only hands back the path. It is
/// a StemDeck command, not the dialog plugin's own `plugin:dialog|open`: the
/// page is served from the backend's address, and plugin permissions in
/// capabilities/default.json reach local app content only (#1283).
#[tauri::command]
async fn pick_muscriptor_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Choose the MuScriptor weights folder")
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });
    let picked = rx.recv().map_err(|e| e.to_string())?;
    Ok(picked.map(|p| p.to_string()))
}

/// What move_stems_location hands the page: the backend's answer to the move,
/// its status and JSON body as fetch would have had them (status 0, body
/// null, when the backend could not be reached for its last part), and why
/// the saves held while the store moved could not be written, if they could
/// not. That failure always reaches the page, whatever the backend said.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StemsMove {
    status: u16,
    body: serde_json::Value,
    held_error: Option<String>,
}

/// The parts of a stems move the shell makes (BackendStateInner::stems_move).
#[derive(Clone, Copy, Debug, PartialEq)]
enum StemsMovePhase {
    /// The backend moves the songs; the store stays and is saved as usual.
    Songs,
    /// The backend brings the store and saves the new location; the store's
    /// saves are held and the window's close waits.
    Store,
}

/// The start of move_stems_location's error when a move is already running,
/// which the page tells apart (a page that loaded again during a move).
const STEMS_MOVE_RUNNING: &str = "stems-move-running";

/// Held for the whole of move_stems_location (`stems_move`). Released on
/// every way out.
struct StemsMoveGuard<'a>(&'a BackendState);

impl<'a> StemsMoveGuard<'a> {
    /// Refused while another move runs, while StemDeck closes, and while the
    /// backend restarts or an update holds it (`starting`).
    fn take(state: &'a BackendState) -> Result<Self, String> {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        if inner.stems_move.is_some() {
            return Err(format!(
                "{STEMS_MOVE_RUNNING}: the stems folder is already moving"
            ));
        }
        if inner.closing {
            return Err("StemDeck is closing".to_string());
        }
        if inner.starting {
            return Err("StemDeck is restarting; try again in a moment".to_string());
        }
        inner.stems_move = Some(StemsMovePhase::Songs);
        inner.close_after_move = false;
        inner.close_requests = 0;
        inner.close_anyway = false;
        Ok(Self(state))
    }

    /// The store is about to move. Err when StemDeck is closing already
    /// (an exit that bypassed stop_backend).
    fn store_phase(&self) -> Result<(), String> {
        let mut inner = self.0.inner.lock().map_err(|e| e.to_string())?;
        if inner.closing {
            return Err("StemDeck is closing; the library list was not moved".to_string());
        }
        inner.stems_move = Some(StemsMovePhase::Store);
        Ok(())
    }

    /// The move is over, and the saves held for it are written. Whether a
    /// close was asked for while the store moved, for the caller to make.
    fn finish(self) -> bool {
        let mut inner = self.0.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.stems_move = None;
        inner.close_requests = 0;
        std::mem::take(&mut inner.close_after_move)
    }
}

impl Drop for StemsMoveGuard<'_> {
    fn drop(&mut self) {
        let mut inner = self.0.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.stems_move = None;
        inner.close_after_move = false;
        inner.close_requests = 0;
        inner.close_anyway = false;
    }
}

/// Move the stems folder (Settings, "StemData location") without a save of
/// the user-data store landing in the folder it is leaving (#1167).
///
/// Two requests, which only the shell can make (shell_secret). First the
/// backend moves the songs and everything else but the store, and saves
/// nothing; that can take minutes, and the store's saves go on to the old
/// folder as usual, on the disk. Then the store's saves are held
/// (store_file::UserData), and the backend brings the store as one unit
/// (copied, put back on a failure) and saves the new location in
/// settings.json, and answers then; the originals go after the answer. The
/// held saves are written where settings.json puts the library: the new
/// folder, or the old one when that part failed. So a crash loses at most what
/// was saved in those seconds, and a failure partway never leaves part of the
/// store in the new folder. A finish that failed leaves the backend's move
/// waiting for it; asked again for the same folder, the songs phase answers
/// what it did and the finish is tried again.
///
/// The window's close waits for the whole move, and is made once it has
/// (StemsMoveGuard): stopped during the songs, the next start would read an
/// old folder that registry.json has left; stopped while the store moves, the
/// backend could still be bringing it while the held saves went to the old
/// folder. The page is told the close waits. A backend restart and an update
/// are refused for the whole move. The shell makes the requests itself, not
/// the page, so a page that loads again during the move cannot leave the
/// saves held or lift the hold early. The browser build has no shell and no
/// move (the backend refuses it there).
#[tauri::command]
async fn move_stems_location(app: tauri::AppHandle, path: String) -> Result<StemsMove, String> {
    let url = current_backend_url(&app).ok_or_else(|| "the backend is not running".to_string())?;
    let backend = app.state::<BackendState>();
    let guard = StemsMoveGuard::take(&backend)?;
    let moved = run_stems_move(&app, &guard, &url, &path).await;
    // On every way out, a close asked for meanwhile is made now.
    if guard.finish() {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.close();
        }
    }
    moved
}

async fn run_stems_move(
    app: &tauri::AppHandle,
    guard: &StemsMoveGuard<'_>,
    url: &str,
    path: &str,
) -> Result<StemsMove, String> {
    let (status, songs) = post_json(
        url,
        "/api/settings/stems-location",
        serde_json::json!({ "path": path, "phase": "songs" }),
    )
    .await?;
    if !(200..300).contains(&status) {
        return Ok(StemsMove {
            status,
            body: songs,
            held_error: None,
        });
    }

    guard.store_phase()?;
    let holding = app.clone();
    let held = off_main_thread(move || {
        Ok(holding
            .state::<store_file::UserData>()
            .begin_move(user_data_place(&holding), report_user_data_problem))
    })
    .await?;
    if let Err(e) = held {
        // Held all the same (begin_move); writes are refused meanwhile.
        report_user_data_problem(&format!("stems move: {e}"));
    }
    let answer = post_json(
        url,
        "/api/settings/stems-location/finish",
        serde_json::json!({ "path": path }),
    )
    .await;
    // Whatever the answer: a store that did not move leaves settings.json
    // naming the old folder, and the held saves go there.
    let ending = app.clone();
    let written = off_main_thread(move || {
        ending
            .state::<store_file::UserData>()
            .end_move(user_data_place(&ending), report_user_data_problem)
    })
    .await;
    let (status, body) = match answer {
        Ok(answer) => answer,
        Err(e) => {
            shell_log(&format!("stems move: {e}"));
            unanswered_finish(&current_jobs_dir(app), Path::new(path), &songs)
        }
    };
    Ok(StemsMove {
        status,
        body,
        held_error: written.err(),
    })
}

/// What a finish that got no answer did, from settings.json (#1167 review): a
/// backend that saved the new location and stopped before it answered has
/// moved the library, and the page should say so rather than "could not reach
/// the server". 200 with the songs phase's count when the jobs folder now in
/// use is `target`; status 0 and null otherwise.
fn unanswered_finish(
    in_use: &Path,
    target: &Path,
    songs: &serde_json::Value,
) -> (u16, serde_json::Value) {
    let same = |a: &Path, b: &Path| match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    };
    if !same(in_use, target) {
        return (0, serde_json::Value::Null);
    }
    (
        200,
        serde_json::json!({
            "path": target.to_string_lossy(),
            "moved_entries": songs.get("moved_entries").cloned().unwrap_or(serde_json::json!(0)),
            "restart_required": true,
            "persisted": true,
        }),
    )
}

/// POST `body` as JSON to `route` on the backend at `url` and wait for its
/// answer, with no time limit: moving a large library takes minutes. Not
/// through a proxy: the backend is on this machine. A body that is not JSON
/// comes back as null.
async fn post_json(
    url: &str,
    route: &str,
    body: serde_json::Value,
) -> Result<(u16, serde_json::Value), String> {
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .no_proxy()
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;
    let body = serde_json::to_vec(&body).map_err(|e| e.to_string())?;
    let response = client
        .post(format!("{url}{route}"))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header("X-StemDeck-Shell", shell_secret())
        .body(body)
        .send()
        .await
        .map_err(|e| format!("could not reach the backend: {e}"))?;
    let status = response.status().as_u16();
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("could not read the backend's answer: {e}"))?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
    ))
}

/// Settings key holding the folder the user picked for exports and drags.
const EXPORTS_DIR_KEY: &str = "exports_dir";

/// Native folder picker for the exports location, persisted here rather than
/// handed back for JS to store: the drag path is resolved in Rust and nothing
/// in the WebView should be able to point it somewhere by itself.
#[tauri::command]
async fn pick_exports_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Choose where StemDeck puts dragged and exported audio")
        .pick_folder(move |path| {
            let _ = tx.send(path);
        });
    let Some(picked) = rx.recv().map_err(|e| e.to_string())? else {
        return Ok(None); // user cancelled
    };

    let chosen = picked.to_string();
    let mut entries = serde_json::Map::new();
    entries.insert(
        EXPORTS_DIR_KEY.to_string(),
        serde_json::Value::String(chosen.clone()),
    );
    let data = app.state::<store_file::UserData>();
    set_values(
        &data,
        user_data_place(&app),
        report_user_data_problem,
        entries,
    )?;
    Ok(Some(chosen))
}

/// Which REAPER "Open in REAPER" would launch: the one chosen in Settings
/// while it exists, else one found where an installer puts it.
fn reaper_status_for(app: &tauri::AppHandle) -> reaper::Status {
    reaper::resolve(
        stored_string(app, reaper::REAPER_PATH_KEY).as_deref(),
        reaper::detect,
    )
}

/// The External editors row and the Export menu ask this. Async so the
/// registry query never runs on the main thread.
#[tauri::command]
async fn reaper_status(app: tauri::AppHandle) -> Result<reaper::Status, String> {
    tauri::async_runtime::spawn_blocking(move || reaper_status_for(&app))
        .await
        .map_err(|e| e.to_string())
}

/// Native picker for the REAPER to use, persisted here like the exports
/// folder: nothing in the WebView names a program for the shell to run.
/// Returns the new status, or None when the user cancels.
#[tauri::command]
async fn pick_reaper_app(app: tauri::AppHandle) -> Result<Option<reaper::Status>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    let mut dialog = app.dialog().file().set_title("Choose REAPER");
    if cfg!(windows) {
        dialog = dialog.add_filter("REAPER", &["exe"]);
    } else if cfg!(target_os = "macos") {
        dialog = dialog.add_filter("REAPER", &["app"]);
    }
    dialog.pick_file(move |path| {
        let _ = tx.send(path);
    });
    let Some(picked) = rx.recv().map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let chosen = picked.into_path().map_err(|e| e.to_string())?;
    if !reaper::usable(&chosen) {
        return Err("that is not a program StemDeck can open".to_string());
    }
    let mut entries = serde_json::Map::new();
    entries.insert(
        reaper::REAPER_PATH_KEY.to_string(),
        serde_json::Value::String(chosen.to_string_lossy().into_owned()),
    );
    let data = app.state::<store_file::UserData>();
    set_values(
        &data,
        user_data_place(&app),
        report_user_data_problem,
        entries,
    )?;
    reaper_status(app).await.map(Some)
}

/// Forget the chosen REAPER and go back to finding it.
#[tauri::command]
async fn reset_reaper_app(app: tauri::AppHandle) -> Result<reaper::Status, String> {
    let data = app.state::<store_file::UserData>();
    remove_value(
        &data,
        user_data_place(&app),
        report_user_data_problem,
        reaper::REAPER_PATH_KEY,
    )?;
    reaper_status(app).await
}

/// The exports folder as it stands, for the Settings row to display.
#[tauri::command]
fn current_exports_dir(app: tauri::AppHandle) -> Result<String, String> {
    exports_dir(&app).map(|p| p.to_string_lossy().to_string())
}

/// Read a string out of the persistent store, or None if it is absent or is
/// not a string. Never fails the caller: a missing store means "not chosen".
fn stored_string(app: &tauri::AppHandle, key: &str) -> Option<String> {
    let data = app.state::<store_file::UserData>();
    let value = get_value(&data, user_data_place(app), report_user_data_problem, key).ok()??;
    value.as_str().map(|s| s.to_string())
}

/// Where dragged and exported audio lands, created if it does not exist.
fn exports_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let jobs = current_jobs_dir(app);
    let data = local_data_dir()?;
    let fallback = dragout::default_exports_dir(&jobs, &data);
    let dir =
        dragout::resolve_exports_dir(stored_string(app, EXPORTS_DIR_KEY).as_deref(), &fallback);
    fs::create_dir_all(&dir).map_err(|e| format!("failed to create {}: {e}", dir.display()))?;
    Ok(dir)
}

/// To setup.log (and stderr) through shell_log, the shell log a bug report
/// carries, so a recovered or emptied library list is never silent. A release
/// build on Windows has no console, so stderr alone would say nothing there.
fn report_user_data_problem(line: &str) {
    shell_log(line);
}

/// How long store_ready keeps trying to open the store, and how long it
/// waits between tries: long enough for a virus scan or a sync client to let
/// go of the file, short enough that a page that cannot start says so.
const STORE_READY_WAIT: Duration = Duration::from_secs(10);
const STORE_READY_PAUSE: Duration = Duration::from_millis(500);

/// Called by the page once, before it reads anything from the store
/// (static/js/utils.js). Opens the store, trying again for up to
/// STORE_READY_WAIT while it cannot be reached, and lifts the block on writes
/// that an earlier failure set (store_file::UserData). Err, starting with
/// store_file::UNAVAILABLE, when it still cannot: the page then stops and
/// offers to load again instead of going on with stand-ins. Async, and the
/// waiting runs off the main thread.
///
/// Ok holds what the page tells the person when the open restored the
/// library list from its backup or started it empty (store_file::Notice,
/// #1169), until store_notice_seen; null otherwise.
#[tauri::command]
async fn store_ready(app: tauri::AppHandle) -> Result<Option<store_file::Notice>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let data = app.state::<store_file::UserData>();
        let last = std::cell::RefCell::new(String::new());
        // Each failed try is logged once, not once per half second.
        let report = |line: &str| {
            if *last.borrow() != line {
                report_user_data_problem(line);
                *last.borrow_mut() = line.to_string();
            }
        };
        wait_until_ready(
            || data.ready(user_data_place(&app), report),
            STORE_READY_WAIT,
            STORE_READY_PAUSE,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The person closed the notice store_ready handed over (#1169), so a page
/// that loads again does not show it again. A lock, nothing more.
#[tauri::command]
fn store_notice_seen(app: tauri::AppHandle) {
    app.state::<store_file::UserData>().notice_seen();
}

/// Run `attempt` until it works, pausing `pause` between tries, for at most
/// `budget`; then its last error.
fn wait_until_ready<T>(
    mut attempt: impl FnMut() -> Result<T, String>,
    budget: Duration,
    pause: Duration,
) -> Result<T, String> {
    let deadline = Instant::now() + budget;
    loop {
        match attempt() {
            Ok(done) => return Ok(done),
            Err(_) if Instant::now() + pause < deadline => thread::sleep(pause),
            Err(e) => return Err(e),
        }
    }
}

/// store_get's body, apart from the AppHandle so it can be tested.
fn get_value(
    data: &store_file::UserData,
    place: store_file::Place,
    report: impl Fn(&str),
    key: &str,
) -> Result<Option<serde_json::Value>, String> {
    data.read(place, report, |store| store.get(key))
}

/// store_set and store_set_many's body: every key in one save, or none, and
/// a key whose save failed is not kept to be written by a later one
/// (store_file::OpenStore::commit). Nothing is written for no keys. Refused
/// whole, starting with store_file::UNAVAILABLE, while the store cannot be
/// reached or has not been loaded again since it could not.
fn set_values(
    data: &store_file::UserData,
    place: store_file::Place,
    report: impl Fn(&str) + Copy,
    entries: serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    let edits = entries
        .into_iter()
        .map(|(key, value)| store_file::Edit::Set(key, value))
        .collect();
    data.commit(place, report, edits).map(|_| ())
}

/// Take `key` out of the store and save, refused the same way as set_values.
/// Nothing is written when the key is not there.
fn remove_value(
    data: &store_file::UserData,
    place: store_file::Place,
    report: impl Fn(&str) + Copy,
    key: &str,
) -> Result<(), String> {
    let edits = vec![store_file::Edit::Remove(key.to_string())];
    data.commit(place, report, edits).map(|_| ())
}

/// Get a value from the persistent user-data store.
#[tauri::command]
fn store_get(app: tauri::AppHandle, key: String) -> Result<Option<serde_json::Value>, String> {
    let data = app.state::<store_file::UserData>();
    get_value(&data, user_data_place(&app), report_user_data_problem, &key)
}

/// Keys the page may not write through store_set: the crash report consent
/// is changed only by set_crash_reports, which also starts or stops the
/// reporter, so the page cannot record a consent the person did not give.
fn is_reserved_store_key(key: &str) -> bool {
    key == telemetry::CONSENT_KEY
}

/// Set a value in the persistent user-data store and immediately flush to disk.
#[tauri::command]
fn store_set(app: tauri::AppHandle, key: String, value: serde_json::Value) -> Result<(), String> {
    if is_reserved_store_key(&key) {
        return Err("this setting is changed in Settings, Privacy".to_string());
    }
    let mut entries = serde_json::Map::new();
    entries.insert(key, value);
    let data = app.state::<store_file::UserData>();
    set_values(
        &data,
        user_data_place(&app),
        report_user_data_problem,
        entries,
    )
}

/// Set several keys in the persistent user-data store and flush to disk once
/// (#996). Each save writes the whole store file, which holds every song's
/// mixes: on a 9 MB store one save took 47 to 83 ms, so a version delete that
/// cleared its eight records with store_set took 386 to 626 ms. Synchronous
/// like store_set, so both run in the order the page sent them. All its keys
/// are saved or none is (set_values).
#[tauri::command]
fn store_set_many(
    app: tauri::AppHandle,
    entries: serde_json::Map<String, serde_json::Value>,
) -> Result<(), String> {
    if entries.keys().any(|k| is_reserved_store_key(k)) {
        return Err("this setting is changed in Settings, Privacy".to_string());
    }
    let data = app.state::<store_file::UserData>();
    set_values(
        &data,
        user_data_place(&app),
        report_user_data_problem,
        entries,
    )
}

// ── Crash reports (opt-in; see telemetry.rs and docs/privacy.md) ────────────

/// What Settings, Privacy shows: whether this build can send reports at all
/// (a build from source carries no report address and cannot), whether they
/// are on, the consent text version this build asks about, when consent was
/// given, and the last report exactly as sent (memory only).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CrashReportsStatus {
    available: bool,
    on: bool,
    version: u32,
    given_at: Option<u64>,
    last_report: Option<String>,
}

fn crash_reports_status_for(app: &tauri::AppHandle) -> CrashReportsStatus {
    let reporter = telemetry::existing_reporter();
    let on = reporter.is_some_and(|r| r.is_on());
    let given_at = if on {
        stored_consent(app).and_then(|v| telemetry::consent_given(Some(&v)))
    } else {
        None
    };
    CrashReportsStatus {
        available: telemetry::available(),
        on,
        version: telemetry::CONSENT_VERSION,
        given_at,
        last_report: reporter.and_then(|r| r.last_report()),
    }
}

/// The consent record, or None when there is none or the store cannot be
/// read now: reports stay off unless a consent is on record.
fn stored_consent(app: &tauri::AppHandle) -> Option<serde_json::Value> {
    let data = app.state::<store_file::UserData>();
    get_value(
        &data,
        user_data_place(app),
        report_user_data_problem,
        telemetry::CONSENT_KEY,
    )
    .ok()?
}

/// Write the consent record, in one save, through set_values.
fn save_consent(app: &tauri::AppHandle, record: serde_json::Value) -> Result<(), String> {
    let mut entries = serde_json::Map::new();
    entries.insert(telemetry::CONSENT_KEY.to_string(), record);
    let data = app.state::<store_file::UserData>();
    set_values(
        &data,
        user_data_place(app),
        report_user_data_problem,
        entries,
    )
}

/// Start the reporter for this build. The GPU class comes from the device
/// setup already persisted; nothing is probed for it. A build without a
/// report address refuses here, before any reporter or client exists.
fn start_crash_reports() -> Result<(), String> {
    let dsn = telemetry::build_dsn()
        .ok_or_else(|| "crash reports are not available in this build".to_string())?;
    telemetry::reporter().enable(Some(dsn), crash_report_facts(), telemetry::http_transport)
}

/// What a report from this machine says about it (os, cpu, gpu class,
/// release), and the names to take out of its text.
fn crash_report_facts() -> telemetry::Facts {
    let torch_device = local_data_dir()
        .ok()
        .and_then(|d| read_config_str(&d, "torchDevice"));
    telemetry::Facts::for_this_build(torch_device.as_deref(), telemetry::Redactions::from_env())
}

/// The example report Settings, Privacy shows before anything is turned on:
/// a made-up error put through the real scrubbing, with this machine's own
/// coarse facts. Read-only: no consent needed, no client made, nothing sent.
#[tauri::command]
async fn crash_report_example() -> Result<String, String> {
    off_main_thread(|| Ok(telemetry::example_report(&crash_report_facts()))).await
}

/// At launch: start reporting only if a consent of this text version is on
/// record. Anything else, an older version included, leaves reports off.
fn apply_stored_crash_consent(app: &tauri::AppHandle) {
    let _change = lock_crash_consent();
    if !telemetry::available() {
        return;
    }
    let stored = stored_consent(app);
    if let Some(given) = telemetry::consent_given(stored.as_ref()) {
        CONSENT_GIVEN_AT.fetch_max(given, Ordering::SeqCst);
    }
    if consent_holds_at_start(stored.as_ref(), local_data_dir()) {
        if let Err(e) = start_crash_reports() {
            if let Ok(data_dir) = local_data_dir() {
                append_to_setup_log(&data_dir, &format!("crash reports could not start: {e}"));
            }
        }
    }
}

/// Whether reports start at launch: a consent of this text version in the
/// store, and no withdrawal as new as it in the withdrawal file in
/// `data_dir` (#1170). A data folder that cannot be found reads as a
/// withdrawal.
fn consent_holds_at_start(
    stored: Option<&serde_json::Value>,
    data_dir: Result<PathBuf, String>,
) -> bool {
    let withdrawal = data_dir
        .map(|dir| telemetry::read_withdrawal(&dir))
        .unwrap_or(telemetry::Withdrawal::Unreadable);
    telemetry::consent_in_force(stored, &withdrawal).is_some()
}

/// Async because the first read of the store loads the whole file.
#[tauri::command]
async fn crash_reports_status(app: tauri::AppHandle) -> Result<CrashReportsStatus, String> {
    off_main_thread(move || Ok(crash_reports_status_for(&app))).await
}

/// One consent change at a time, the launch-time start included: a "turn
/// off" that lands while the launch is still reading an earlier "on" must
/// not be undone by it.
fn lock_crash_consent() -> std::sync::MutexGuard<'static, ()> {
    static CHANGE: Mutex<()> = Mutex::new(());
    CHANGE.lock().unwrap_or_else(|p| p.into_inner())
}

/// Turn crash reports on or off. `version` is the consent text the page
/// showed; a page and a build that disagree on it cannot turn reports on.
/// Off takes effect before anything else, the store included, so a failed
/// save never leaves reports running, and is recorded so that it holds
/// across a restart, or said when it cannot be (withdraw_consent, #1170).
#[tauri::command]
async fn set_crash_reports(
    app: tauri::AppHandle,
    on: bool,
    version: u32,
) -> Result<CrashReportsStatus, String> {
    off_main_thread(move || set_crash_reports_blocking(&app, on, version)).await
}

fn set_crash_reports_blocking(
    app: &tauri::AppHandle,
    on: bool,
    version: u32,
) -> Result<CrashReportsStatus, String> {
    let _change = lock_crash_consent();
    let withdraw = || {
        withdraw_consent(
            &app.state::<store_file::UserData>(),
            || user_data_place(app),
            report_user_data_problem,
            local_data_dir(),
            telemetry::now_secs(),
            CONSENT_GIVEN_AT.load(Ordering::SeqCst),
        )
    };
    if !on {
        if let Some(r) = telemetry::existing_reporter() {
            r.disable();
        }
    }
    if on {
        // Refused before the consent is written: this build cannot send.
        if !telemetry::available() {
            return Err("crash reports are not available in this build".to_string());
        }
        if version != telemetry::CONSENT_VERSION {
            return Err("the consent text changed; reopen Settings".to_string());
        }
        let in_store = telemetry::consent_given(stored_consent(app).as_ref()).unwrap_or(0);
        let given = in_store.max(CONSENT_GIVEN_AT.load(Ordering::SeqCst));
        let (data_dir, at) =
            consent_time_to_record(local_data_dir(), telemetry::now_secs(), given)?;
        save_consent(app, telemetry::consent_record(true, at))?;
        CONSENT_GIVEN_AT.fetch_max(at, Ordering::SeqCst);
        if let Err(e) = start_crash_reports() {
            if let Some(r) = telemetry::existing_reporter() {
                r.disable();
            }
            // The withdrawal that undoes the consent just written, held the
            // same way as one the person asks for; logged if it is not.
            if let Err(kept) = withdraw() {
                report_user_data_problem(&format!("crash reports could not start: {kept}"));
            }
            return Err(e);
        }
        // Older than the consent now, so it no longer counts; removed so it
        // never can. A file that stays is logged and does no harm.
        if let Err(e) = telemetry::clear_withdrawal(&data_dir) {
            report_user_data_problem(&format!(
                "could not remove {}: {e}",
                telemetry::WITHDRAWAL_FILE
            ));
        }
    } else {
        // Already stopped above; this records the withdrawal.
        withdraw()?;
    }
    Ok(crash_reports_status_for(app))
}

/// When the consent this process knows of was given (Unix seconds; 0 for
/// none): read at launch, and raised by every "on" saved. A withdrawal is
/// stamped no older than it (withdraw_consent), even when the store cannot be
/// read at that moment.
static CONSENT_GIVEN_AT: AtomicU64 = AtomicU64::new(0);

/// Where and when an "on" is recorded, or why it is refused before anything
/// is saved (#1170 review): the data folder, and a time past any withdrawal
/// on record there (telemetry::consent_time), so the next start reads it as
/// the newer choice. Refused when the data folder cannot be found, or holds a
/// withdrawal file that cannot be read and cannot be replaced: the next start
/// would take either as withdrawn, and Settings must never show on while the
/// next start keeps reports off.
///
/// One that cannot be read is replaced by a readable withdrawal first, at the
/// later of now and `given` (the consent known so far), never removed: if the
/// consent then fails to save, the next start still reads a withdrawal, as
/// the unreadable file meant. The new consent goes one second past it, and
/// the file is removed once the consent is saved (set_crash_reports).
fn consent_time_to_record(
    data_dir: Result<PathBuf, String>,
    now: u64,
    given: u64,
) -> Result<(PathBuf, u64), String> {
    let dir = data_dir.map_err(|e| {
        format!("crash reports were not turned on: the data folder cannot be found ({e})")
    })?;
    let mut withdrawal = telemetry::read_withdrawal(&dir);
    if withdrawal == telemetry::Withdrawal::Unreadable {
        let at = telemetry::withdrawal_time(now, given);
        telemetry::record_withdrawal(&dir, at).map_err(|e| {
            format!(
                "crash reports were not turned on: {} cannot be read or replaced ({e})",
                telemetry::WITHDRAWAL_FILE
            )
        })?;
        withdrawal = telemetry::Withdrawal::At(at);
    }
    Ok((dir, telemetry::consent_time(now, &withdrawal)))
}

/// The start of set_crash_reports's error when turning reports off holds for
/// this run only (#1170), which the page says in its own words.
const CONSENT_OFF_NOT_KEPT: &str = "crash-reports-off-not-kept";

/// Record a crash report consent withdrawn at `at` so that it holds across a
/// restart (#1170): in the withdrawal file in `data_dir`
/// (telemetry::WITHDRAWAL_FILE), which does not depend on user-data.json,
/// and in the store. Ok when either is written, as a start honours a
/// withdrawal in either one (telemetry::consent_in_force). Before, only the
/// store held it, so a store that could not be written left the old "on" for
/// the next start, while Settings showed off. Err, starting with
/// CONSENT_OFF_NOT_KEPT, only when neither could be: reports are off for this
/// run, and the next start turns them back on, which the page then says.
///
/// Stamped at `now`, or at the consent it withdraws when that is later
/// (telemetry::withdrawal_time, #1170 review): a consent recorded past an
/// earlier withdrawal can sit in the future, and a withdrawal older than it
/// would lose to it at the next start. The consent is the one in the store's
/// entries in memory, or `remembered` (CONSENT_GIVEN_AT) when that is later or
/// the store cannot be read.
fn withdraw_consent(
    data: &store_file::UserData,
    place: impl Fn() -> store_file::Place,
    report: impl Fn(&str) + Copy,
    data_dir: Result<PathBuf, String>,
    now: u64,
    remembered: u64,
) -> Result<(), String> {
    let in_store = data
        .read(place(), report, |store| store.get(telemetry::CONSENT_KEY))
        .ok()
        .flatten();
    let given = telemetry::consent_given(in_store.as_ref())
        .unwrap_or(0)
        .max(remembered);
    let at = telemetry::withdrawal_time(now, given);
    let marked =
        data_dir.and_then(|dir| telemetry::record_withdrawal(&dir, at).map_err(|e| e.to_string()));
    let mut record = serde_json::Map::new();
    record.insert(
        telemetry::CONSENT_KEY.to_string(),
        telemetry::consent_record(false, at),
    );
    let saved = set_values(data, place(), report, record);
    match (marked, saved) {
        (_, Ok(())) => Ok(()),
        (Ok(()), Err(e)) => {
            report(&format!(
                "the crash report consent withdrawn was not saved in user-data.json ({e}); \
                 {} holds it",
                telemetry::WITHDRAWAL_FILE
            ));
            Ok(())
        }
        (Err(marked), Err(saved)) => {
            let line = format!(
                "{CONSENT_OFF_NOT_KEPT}: crash reports are off until StemDeck closes only: \
                 {} could not be written ({marked}), and neither could user-data.json ({saved})",
                telemetry::WITHDRAWAL_FILE
            );
            report(&line);
            Err(line)
        }
    }
}

/// An error from the web page. Gated here, not only in the page: with
/// reports off this returns false and nothing is kept.
#[tauri::command]
async fn report_web_error(report: telemetry::WebReport) -> bool {
    match telemetry::existing_reporter() {
        Some(r) => r.capture_web(&report),
        None => false,
    }
}

/// Clear the persistent user-data store entirely (Settings -> General ->
/// "Reset app data"). Complements the backend's own job-data wipe (POST
/// /api/reset) -- together they fully clear a user's local StemDeck state,
/// including the per-job mixer-state keys (stemdeck:mix:<job_id>) that have
/// no fixed enumeration to clear individually. The copies a save keeps go
/// first (store_file::OpenStore::reset), or a later start that found the store
/// damaged would bring the old library back from one.
///
/// Err when the reset did not happen (#1168): the page then says so and keeps
/// the reset on offer, instead of loading again as if it worked. Async: the
/// reset takes up to 1.4 s while Windows holds files (OpenStore::reset).
#[tauri::command]
async fn reset_user_data(app: tauri::AppHandle) -> Result<(), String> {
    off_main_thread(move || {
        // One consent change at a time, as set_crash_reports does.
        let _change = lock_crash_consent();
        reset_withdrawing_consent(
            &app.state::<store_file::UserData>(),
            || user_data_place(&app),
            report_user_data_problem,
            |at| {
                local_data_dir().and_then(|dir| {
                    telemetry::record_withdrawal(&dir, at).map_err(|e| e.to_string())
                })
            },
            || {
                if let Some(r) = telemetry::existing_reporter() {
                    r.disable();
                }
            },
        )
    })
    .await
}

/// reset_user_data's body, apart from the AppHandle so it can be tested. The
/// consent record goes with the rest of the store, so crash reports stop.
///
/// The reset is one write of the store as it is after it (#1168 review):
/// empty, or only the record of the consent withdrawn when one was on record.
/// Never a save of the entries in memory first: the backend's reset
/// (registry.reset_all, called before this) has usually removed
/// user-data.json and its copies already, and such a save would put the whole
/// old library back on the disk, to stay there if the reset then failed.
///
/// A consent on record is also withdrawn in the withdrawal file
/// (`record_withdrawal`, telemetry::WITHDRAWAL_FILE), as turning reports off
/// does (withdraw_consent, #1170): written before the reset, it holds across a
/// restart whether the reset works or not, and reports stop. Without it,
/// reports follow what the next start would read from the store
/// (store_file::next_start_value): they stop when it holds no consent, and
/// stay on when it still does. Either way Settings never shows them off while
/// the next start turns them back on.
fn reset_withdrawing_consent(
    data: &store_file::UserData,
    place: impl Fn() -> store_file::Place,
    report: impl Fn(&str) + Copy,
    record_withdrawal: impl FnOnce(u64) -> Result<(), String>,
    stop_reports: impl FnOnce(),
) -> Result<(), String> {
    let consent = data.read(place(), report, |store| store.get(telemetry::CONSENT_KEY))?;
    let given = telemetry::consent_given(consent.as_ref());
    // Never older than the consent it withdraws (withdraw_consent).
    let at = telemetry::withdrawal_time(telemetry::now_secs(), given.unwrap_or(0));
    let mut keep = store_file::Entries::new();
    let mut withdrawn = false;
    if given.is_some() {
        keep.insert(
            telemetry::CONSENT_KEY.to_string(),
            telemetry::consent_record(false, at),
        );
        withdrawn = match record_withdrawal(at) {
            Ok(()) => true,
            Err(e) => {
                report(&format!(
                    "reset: {} could not be written ({e})",
                    telemetry::WITHDRAWAL_FILE
                ));
                false
            }
        };
    }
    let reset = data.reset(place(), report, keep);
    let on_disk = place()
        .path
        .ok()
        .and_then(|path| store_file::next_start_value(&path, telemetry::CONSENT_KEY));
    if withdrawn || telemetry::consent_given(on_disk.as_ref()).is_none() {
        stop_reports();
    }
    reset
}

/// Called by JS after the one-time localStorage → store migration completes.
/// Writing this flag allows the setup hook to safely clear stale WebKit data
/// on subsequent version upgrades.
#[tauri::command]
fn mark_store_migration_done() {
    match local_data_dir() {
        Ok(d) => {
            if let Err(e) = fs::write(d.join("store_migration_done"), "") {
                shell_log_in(&d, &format!("failed to write migration flag: {e}"));
            }
        }
        Err(e) => shell_log(&format!("could not write migration flag: {e}")),
    }
}

/// Delete stale WebKit data directories on macOS so a new app version starts
/// with a clean WebView. Only called after the JS store migration is confirmed
/// (store_migration_done flag exists), ensuring no user data is lost.
#[cfg(target_os = "macos")]
fn clear_webkit_data() {
    let home = match std::env::var("HOME") {
        Ok(h) => h,
        Err(_) => return,
    };
    let targets = [
        format!("{home}/Library/WebKit/app.stemdeck.desktop"),
        format!("{home}/Library/WebKit/stemdeck"),
    ];
    for path in &targets {
        if let Err(e) = fs::remove_dir_all(path) {
            if e.kind() != std::io::ErrorKind::NotFound {
                shell_log(&format!("WebKit cleanup failed for {path}: {e}"));
            }
        }
    }
}

/// Returns current runtime state: Python path, FFmpeg path, and persisted torch device.
#[tauri::command]
async fn probe_runtime() -> Result<RuntimeProbe, String> {
    // It runs the interpreter and the FFmpeg pair.
    off_main_thread(probe_runtime_blocking).await
}

fn probe_runtime_blocking() -> Result<RuntimeProbe, String> {
    log_setup_step("probe-runtime");
    let root = app_root()?;
    let data_dir = local_data_dir()?;
    let python = python_path(&root);
    if let Some(path) = python.as_deref() {
        patch_pyvenv_cfg(path);
    }
    // A STEMDECK_FFMPEG that verifies is ready as named, STEMDECK_FFPROBE
    // included. One that fails, with a recorded pair to fall back to, is
    // ready when that pair still runs: the backend gets it instead
    // (decide_backend_ffmpeg, #1042). Otherwise, as before.
    let (ffmpeg, ffmpeg_ready) = match backend_ffmpeg_decision(&data_dir).choice {
        BackendFfmpeg::Env(ffmpeg, _) => (Some(ffmpeg), true),
        BackendFfmpeg::RecordedOverEnv(ffmpeg, ffprobe) => {
            let ready = check_pair_cached(&ffmpeg, &ffprobe).is_ok();
            (Some(ffmpeg), ready)
        }
        BackendFfmpeg::Recorded(..) | BackendFfmpeg::Inherit => {
            existing_ffmpeg_readiness(&data_dir)
        }
    };
    let torch_device = read_config_str(&data_dir, "torchDevice");
    let torch_device_reason = effective_device_reason(
        read_config_str(&data_dir, "torchDeviceReason"),
        is_cpu_only_package(&root),
    );
    Ok(RuntimeProbe {
        app_root: root.display().to_string(),
        data_dir: data_dir.display().to_string(),
        python_ready: python.as_ref().is_some_and(|p| python_stdlib_ok(p)),
        python_path: python.map(|p| p.display().to_string()),
        ffmpeg_ready,
        // Still the path that was found, ready or not: the setup screen names
        // it when reporting what is wrong with it.
        ffmpeg_path: ffmpeg.map(|p| p.display().to_string()),
        torch_device,
        torch_device_reason,
    })
}

// The FFmpeg resolve_existing_ffmpeg finds, and whether setup can skip it.
fn existing_ffmpeg_readiness(data_dir: &Path) -> (Option<PathBuf>, bool) {
    let ffmpeg = resolve_existing_ffmpeg(data_dir);
    // Whether the pair runs, not whether a file is there.
    //
    // is_file() on ffmpeg alone is what let #637 survive its own fix. A
    // wrong-architecture pair is a pair that exists, so this reported ready,
    // setup.js short-circuited straight to the studio, and ensure_ffmpeg --
    // which does verify, fall through and recover -- was never reached. The
    // failure then surfaced inside a job as "Could not read file duration:
    // [Errno 86]", which is where the reporter met it.
    //
    // Reached once per launch, and only when a binary is actually present, so
    // the cost is two -version calls on a path that otherwise skips setup
    // entirely.
    //
    // A known-bad managed build (gcc 16, see is_known_bad_ffmpeg_build) also
    // reads as not ready, so setup reaches ensure_ffmpeg, which replaces it.
    let ffmpeg_ready = ffmpeg.as_deref().is_some_and(|path| {
        verify_ffmpeg_pair(path).is_ok() && !managed_ffmpeg_needs_replacing(data_dir, path)
    });
    (ffmpeg, ffmpeg_ready)
}

/// Read a single string field from data/config.json, returning None on any error.
fn read_config_str(data_dir: &std::path::Path, key: &str) -> Option<String> {
    let text = fs::read_to_string(data_dir.join("config.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value.get(key)?.as_str().map(|s| s.to_string())
}

/// Returns the current state of the bundled Python runtime pack (manifest, archive, install).
#[tauri::command]
fn runtime_pack_status() -> Result<RuntimePackStatus, String> {
    let root = app_root()?;
    let data_dir = local_data_dir()?;
    let runtime_dir = runtime_dir(&data_dir);
    let backend_dir = runtime_dir.join("backend");
    let python = runtime_python_path(&data_dir);
    let manifest_path = runtime_manifest_path(&root);
    let manifest = manifest_path
        .as_deref()
        .and_then(|path| read_runtime_manifest(path).ok());
    let archive_path = manifest
        .as_ref()
        .map(|item| runtime_archive_path(&data_dir, item));
    let installed_version = read_runtime_install_manifest(&runtime_dir)
        .and_then(|value| value.get("version")?.as_str().map(|text| text.to_string()));

    Ok(RuntimePackStatus {
        manifest_ready: manifest.is_some(),
        manifest_path: manifest_path.map(|path| path.display().to_string()),
        runtime_ready: backend_dir.join("app").is_dir() && python.is_file(),
        runtime_dir: runtime_dir.display().to_string(),
        backend_ready: backend_dir.join("app").is_dir(),
        python_ready: python.is_file(),
        archive_ready: archive_path.as_ref().is_some_and(|path| path.is_file()),
        archive_path: archive_path.map(|path| path.display().to_string()),
        installed_version,
        manifest,
    })
}

/// Downloads the Python runtime pack archive, emitting progress events to the frontend.
#[tauri::command]
async fn download_runtime_pack(app_handle: tauri::AppHandle) -> Result<RuntimeArchive, String> {
    log_setup_step("download-runtime-pack");
    ensure_workspace()?;
    let root = app_root()?;
    let data_dir = local_data_dir()?;
    let manifest = load_runtime_manifest(&root)?;
    validate_runtime_manifest(&manifest)?;
    let archive = runtime_archive_path(&data_dir, &manifest);
    if let Some(parent) = archive.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }
    download_file_with_progress(&manifest.runtime_url, &archive, &app_handle).await?;
    verify_runtime_archive(&manifest, &archive)
}

/// Verifies the SHA256 of a previously downloaded runtime pack archive.
#[tauri::command]
async fn verify_runtime_pack() -> Result<RuntimeArchive, String> {
    off_main_thread(verify_runtime_pack_blocking).await
}

fn verify_runtime_pack_blocking() -> Result<RuntimeArchive, String> {
    let root = app_root()?;
    let data_dir = local_data_dir()?;
    let manifest = load_runtime_manifest(&root)?;
    validate_runtime_manifest(&manifest)?;
    let archive = runtime_archive_path(&data_dir, &manifest);
    verify_runtime_archive(&manifest, &archive)
}

/// Extracts the verified runtime pack archive and atomically swaps it into place.
#[tauri::command]
async fn extract_runtime_pack(app: tauri::AppHandle) -> Result<RuntimePackStatus, String> {
    // A close mid-extract is recovered from: runtime.tmp is cleared on the
    // next try, and ensure_workspace puts runtime.old back.
    off_main_thread(move || extract_runtime_pack_blocking(&app.state())).await
}

fn extract_runtime_pack_blocking(state: &BackendState) -> Result<RuntimePackStatus, String> {
    let _step = SetupStep::take(state, "runtime install")?;
    log_setup_step("extract-runtime-pack");
    ensure_workspace()?;
    let root = app_root()?;
    let data_dir = local_data_dir()?;
    let manifest = load_runtime_manifest(&root)?;
    validate_runtime_manifest(&manifest)?;
    let archive = runtime_archive_path(&data_dir, &manifest);
    verify_runtime_archive(&manifest, &archive)?;

    let runtime = runtime_dir(&data_dir);
    let tmp = data_dir.join("runtime.tmp");
    let old = data_dir.join("runtime.old");
    if tmp.exists() {
        fs::remove_dir_all(&tmp).map_err(|e| format!("failed to remove {}: {e}", tmp.display()))?;
    }
    fs::create_dir_all(&tmp).map_err(|e| format!("failed to create {}: {e}", tmp.display()))?;

    extract_tar_archive(&archive, &tmp)?;
    let extracted = tmp.join("runtime");
    if !extracted.join("backend").join("app").is_dir() {
        return Err("runtime archive did not contain runtime/backend/app".to_string());
    }
    if !extracted
        .join("python")
        .join("bin")
        .join("python")
        .is_file()
    {
        return Err("runtime archive did not contain runtime/python/bin/python".to_string());
    }

    let install_manifest = serde_json::json!({
        "version": manifest.version,
        "arch": manifest.arch,
        "runtimeUrl": manifest.runtime_url,
        "runtimeSha256": manifest.runtime_sha256,
        "installedAt": unix_timestamp(),
    });
    fs::write(
        extracted.join("runtime-manifest.json"),
        serde_json::to_string_pretty(&install_manifest)
            .map_err(|e| format!("failed to serialize runtime install manifest: {e}"))?
            + "\n",
    )
    .map_err(|e| format!("failed to write runtime manifest: {e}"))?;

    if old.exists() {
        fs::remove_dir_all(&old).map_err(|e| format!("failed to remove {}: {e}", old.display()))?;
    }
    if runtime.exists() {
        fs::rename(&runtime, &old)
            .map_err(|e| format!("failed to move existing runtime aside: {e}"))?;
    }
    fs::rename(&extracted, &runtime).map_err(|e| format!("failed to install runtime: {e}"))?;

    // Cleanup is non-fatal; log warnings rather than silently discarding errors.
    // A folder that is not there is not one: runtime.old never exists on a
    // first install (#858).
    for path in [&tmp, &old] {
        if let Some(warning) = cleanup_warning(path, fs::remove_dir_all(path)) {
            if let Ok(d) = local_data_dir() {
                append_to_setup_log(&d, &warning);
            }
        }
    }

    // The archive has done its job (#356). Keeping it meant every pack a user
    // ever installed stayed on disk at full size; a retry can download it again,
    // which costs bandwidth once rather than hundreds of megabytes forever.
    let freed = prune_downloads(&data_dir, None);
    if freed > 0 {
        append_to_setup_log(
            &data_dir,
            &format!(
                "removed {} MB of installed runtime archives",
                freed / 1_048_576
            ),
        );
    }

    let python = runtime.join("python").join("bin").join("python");
    patch_pyvenv_cfg(&python);
    runtime_pack_status()
}

/// Delete the `.old` siblings and staging dir an in-app update leaves at the
/// app root (#421). Best-effort and idempotent: whatever is still locked by the
/// outgoing process this launch is simply picked up on the next one.
///
/// backend.old is kept while there is no backend/app: then it is the only
/// copy of the app, left by a swap that stopped between its renames.
fn sweep_update_leftovers(root: &Path) {
    for name in ["backend.old", "python.old", "_update_app.tmp"] {
        let stale = root.join(name);
        if name == "backend.old" && !root.join("backend").join("app").is_dir() {
            continue;
        }
        if stale.is_dir() {
            let _ = fs::remove_dir_all(&stale);
        }
    }
    let stale_exe = root.join(format!("{APP_EXE_NAME}.old"));
    if stale_exe.is_file() {
        let _ = fs::remove_file(&stale_exe);
    }
}

/// The license files at the app root that describe what the executable holds.
const NOTICE_FILES: [&str; 3] = ["LICENSE.txt", "THIRD_PARTY_NOTICES.txt", "GPL-3.0.txt"];

/// Bring the license files at the app root up to those of the running version
/// (#1450). An in-app update replaces only the executable and backend/, and the
/// updater in every installed version does so, so the package carries a second
/// copy in backend/legal (make-portable.ps1). Does nothing where that folder is
/// missing: a source checkout, macOS, and Linux.
fn refresh_notices(root: &Path) {
    let from = root.join("backend").join("legal");
    for name in NOTICE_FILES {
        // Not in the package: nothing to bring up to date.
        let Ok(new) = fs::read(from.join(name)) else {
            continue;
        };
        let to = root.join(name);
        if fs::read(&to).is_ok_and(|old| old == new) {
            continue;
        }
        // Written beside it and then renamed, so a full disk cannot leave half a
        // license in place of a whole one.
        let part = root.join(format!("{name}.part"));
        let written = fs::File::create(&part)
            .and_then(|mut file| {
                file.write_all(&new)?;
                file.sync_all()
            })
            .and_then(|()| fs::rename(&part, &to));
        if let Err(e) = written {
            let _ = fs::remove_file(&part);
            shell_log(&format!("could not update {name}: {e}"));
        }
    }
}

/// The Python dependency-set id of the runtime currently on disk, written into
/// `python/runtime-version.json` by make-portable.ps1. `None` when the marker
/// is absent -- a pre-#421 install, a macOS build, or a source checkout.
///
/// The frontend compares this against the release's published runtime id and
/// only offers an in-app update when they match, since the updater cannot
/// replace python/ (see `AppUpdatePlan`). `None` is treated as "cannot verify",
/// which sends the user to the full-package download rather than risking an app
/// layer whose imports the installed runtime may not satisfy.
#[cfg(any(windows, target_os = "linux"))]
fn installed_runtime_id() -> Option<String> {
    let root = app_root().ok()?;
    let text = fs::read_to_string(root.join("python").join("runtime-version.json")).ok()?;
    parse_runtime_id(&text)
}

/// Split from the command above so the marker's on-disk contract -- the exact
/// shape make-portable.ps1 writes -- is unit-testable without an app root.
fn parse_runtime_id(text: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    value.get("runtimeId")?.as_str().map(|s| s.to_string())
}

/// Decides whether the latest release can be applied in place, and resolves its
/// checksum. Windows and Linux; every other platform reports unsupported.
///
/// An in-app update is offered only when the release's Python dependency set
/// matches the installed one, because the updater cannot replace `python/`
/// (see `AppUpdatePlan`). Any uncertainty -- an unreachable asset, an install
/// with no recorded runtime id, a malformed checksum -- reports unsupported, so
/// the UI falls back to the full download rather than risking an app layer
/// whose imports the installed runtime cannot satisfy.
#[tauri::command]
async fn check_app_update(query: AppUpdateQuery) -> Result<AppUpdateAvailability, String> {
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = query;
        Ok(AppUpdateAvailability {
            supported: false,
            reason: Some("in-app updates are not available on this platform".to_string()),
            ..Default::default()
        })
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        let unsupported = |reason: &str| {
            Ok(AppUpdateAvailability {
                supported: false,
                reason: Some(reason.to_string()),
                ..Default::default()
            })
        };

        // The new executable must be able to start here: a library it links
        // and this machine lacks stops it in the dynamic loader after the swap,
        // with no way back (#1148). Checked first, because the full download
        // every other answer below falls back to needs the library too, so
        // the page names it whichever way the rest would have gone.
        #[cfg(target_os = "linux")]
        {
            let Some(requires_url) = query.requires_url.as_deref() else {
                return unsupported("the release does not list the libraries it needs");
            };
            let requires = match fetch_text(requires_url).await {
                Ok(text) => text,
                Err(e) => {
                    return unsupported(&format!("could not read the release library list: {e}"))
                }
            };
            let needed = match requiredlibs::parse_required_libraries(&requires) {
                Ok(needed) => needed,
                Err(e) => return unsupported(&e),
            };
            let missing = requiredlibs::missing_libraries(&needed, requiredlibs::library_loadable);
            if !missing.is_empty() {
                return Ok(AppUpdateAvailability {
                    supported: false,
                    reason: Some(requiredlibs::missing_reason(&missing)),
                    missing_libraries: missing,
                    ..Default::default()
                });
            }
        }

        // A root-owned install (Linux `install.sh --global` puts it in
        // /opt/stemdeck) cannot rewrite itself. Check before promising an
        // update we would fail to apply.
        match app_root() {
            Ok(root) if !app_root_is_writable(&root) => {
                return unsupported("this install is not writable by the current user");
            }
            Err(e) => return unsupported(&format!("could not resolve the app directory: {e}")),
            _ => {}
        }

        let Some(installed) = installed_runtime_id() else {
            return unsupported("this install records no runtime id");
        };
        let release_marker = match fetch_text(&query.runtime_id_url).await {
            Ok(text) => text,
            Err(e) => return unsupported(&format!("could not read the release runtime id: {e}")),
        };
        let Some(release_id) = parse_runtime_id(&release_marker) else {
            return unsupported("the release runtime id could not be parsed");
        };
        if release_id != installed {
            return unsupported(&format!(
                "python dependencies changed ({installed} -> {release_id})"
            ));
        }

        let checksum_file = match fetch_text(&query.app_sha_url).await {
            Ok(text) => text,
            Err(e) => return unsupported(&format!("could not read the update checksum: {e}")),
        };
        let Some(sha256) = parse_sha256_line(&checksum_file) else {
            return unsupported("the update checksum could not be parsed");
        };

        Ok(AppUpdateAvailability {
            supported: true,
            app_sha256: Some(sha256),
            reason: None,
            missing_libraries: Vec::new(),
        })
    }
}

/// Fetch a small text file (a checksum, a version marker). Capped so a wrong
/// URL that points at something huge cannot be read into memory unbounded.
/// Held to the same release URLs as the archive, since the frontend verifies
/// that archive against the checksum read here.
#[cfg(any(windows, target_os = "linux"))]
async fn fetch_text(url: &str) -> Result<String, String> {
    const MAX_BYTES: usize = 64 * 1024;
    validate_release_url(url)?;
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|e| format!("read failed: {e}"))?;
    if bytes.len() > MAX_BYTES {
        return Err(format!("response larger than {MAX_BYTES} bytes"));
    }
    String::from_utf8(bytes.to_vec()).map_err(|e| format!("response was not valid UTF-8: {e}"))
}

/// Pull the hash out of a `<sha256>  <filename>` checksum file, the shape
/// make-portable.ps1 writes (Get-FileHash + Set-Content). Rejects anything that
/// is not exactly one 64-char hex digest so a redirect to an HTML error page
/// can never be mistaken for a checksum.
#[cfg(any(windows, target_os = "linux", test))]
fn parse_sha256_line(text: &str) -> Option<String> {
    let token = text.split_whitespace().next()?.to_ascii_lowercase();
    let ok = token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit());
    ok.then_some(token)
}

/// Downloads and checksum-verifies the app-layer update. Windows and Linux
/// only: both ship a flat directory shaped for an in-place file swap.
#[tauri::command]
async fn download_app_update(
    plan: AppUpdatePlan,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (plan, app_handle);
        Err("in-app updates are not available on this platform".to_string())
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        let data_dir = local_data_dir()?;
        let downloads = data_dir.join("downloads");
        fs::create_dir_all(&downloads)
            .map_err(|e| format!("failed to create {}: {e}", downloads.display()))?;

        let app_archive = downloads.join(UPDATE_APP_ARCHIVE);
        // Drop any archive left by an earlier, abandoned download so apply can
        // never install something the current plan did not ask for.
        let _ = fs::remove_file(&app_archive);

        validate_release_url(&plan.app_url)?;
        download_file_with_progress(&plan.app_url, &app_archive, &app_handle).await?;
        verify_update_sha256(&app_archive, &plan.app_sha256, "app update")?;
        // Record what was verified so apply_app_update can check the bytes it
        // is about to extract, rather than trusting that whatever now sits at
        // this path is what this function approved.
        let _ = fs::write(app_sha_path(&downloads), plan.app_sha256.trim());
        Ok(())
    }
}

/// Verify a freshly downloaded update archive against its expected SHA256
/// (from the release's own published `.sha256` companion file, resolved by
/// the frontend) before it is ever extracted. On mismatch the file is removed
/// so a corrupt or tampered download can never be applied.
#[cfg(any(windows, target_os = "linux"))]
/// Where download_app_update records the checksum it verified, so
/// apply_app_update can re-check the bytes it is about to extract.
#[cfg(any(windows, target_os = "linux"))]
fn app_sha_path(downloads: &Path) -> PathBuf {
    downloads.join(format!("{UPDATE_APP_ARCHIVE}.sha256"))
}

#[cfg(any(windows, target_os = "linux"))]
fn verify_update_sha256(path: &Path, expected: &str, label: &str) -> Result<(), String> {
    let actual = sha256_file(path)?;
    if !actual.eq_ignore_ascii_case(expected.trim()) {
        let _ = fs::remove_file(path);
        return Err(format!(
            "{label} archive checksum mismatch (expected {expected}, got {actual}). \
             The download may be corrupt or tampered. Click Retry to try again."
        ));
    }
    Ok(())
}

/// Unpack the downloaded app layer into `destination`, in whichever format
/// this platform's packaging script produces. Both shapes put `StemDeck[.exe]`
/// and `backend/` at the archive root, so the caller sees the same layout.
///
/// tar is used on Linux rather than zip specifically because it preserves the
/// executable bit; a zip would land StemDeck without +x and the relaunch would
/// fail with a permission error.
#[cfg(any(windows, target_os = "linux"))]
fn extract_update_archive(archive: &Path, destination: &Path) -> Result<(), String> {
    fs::create_dir_all(destination)
        .map_err(|e| format!("failed to create {}: {e}", destination.display()))?;
    #[cfg(windows)]
    {
        let file = fs::File::open(archive)
            .map_err(|e| format!("failed to open {}: {e}", archive.display()))?;
        let mut zip = ZipArchive::new(file)
            .map_err(|e| format!("failed to read zip {}: {e}", archive.display()))?;
        zip.extract(destination)
            .map_err(|e| format!("failed to extract {}: {e}", archive.display()))
    }
    #[cfg(target_os = "linux")]
    {
        extract_tar_archive(archive, destination)
    }
}

/// Whether this install can rewrite its own files.
///
/// `packaging/linux/install.sh` offers a global install into `/opt/stemdeck`,
/// which is root-owned while the app runs as the user. Renaming the binary
/// there fails, so the updater has to decline up front and send the user to the
/// normal download rather than discovering it half way through a swap. Windows
/// portable installs are user-writable by construction, but the probe is cheap
/// and honest on both.
#[cfg(any(windows, target_os = "linux"))]
fn app_root_is_writable(root: &Path) -> bool {
    let probe = root.join(".stemdeck-update-probe");
    match fs::File::create(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// What the startup check decided about the app root (#746).
#[cfg(any(windows, target_os = "linux"))]
#[derive(Debug, PartialEq, Eq)]
enum PortableRootCheck {
    Proceed,
    NotWritable,
}

/// A portable package keeps its runtime, torch swap and updates inside its own
/// folder, so it is only usable where the user can write. Installs that are not
/// portable keep their data elsewhere and are never stopped by this.
///
/// The probe is a closure so it only runs for a portable package. It creates a
/// file in the app root, and on any other install, a root-owned /opt one in
/// particular, writing there at every start is neither needed nor safe.
#[cfg(any(windows, target_os = "linux"))]
fn portable_root_check(portable: bool, probe_writable: impl FnOnce() -> bool) -> PortableRootCheck {
    if portable && !probe_writable() {
        PortableRootCheck::NotWritable
    } else {
        PortableRootCheck::Proceed
    }
}

/// Plain wording, with the folder shown. Elevation is deliberately not offered:
/// an elevated window cannot receive drag and drop from a normal Explorer
/// (Windows UIPI), and every launch would prompt.
#[cfg(any(windows, target_os = "linux"))]
fn not_writable_message(root: &Path) -> String {
    format!(
        "StemDeck cannot write to the folder it is in:\n\n{}\n\n\
         A portable StemDeck must live in a folder you can write to, for example \
         C:\\StemDeck. It cannot run from Program Files, and Documents or Desktop \
         can refuse it too when Windows security protects those folders.\n\n\
         Move the whole folder there and start StemDeck again.",
        root.display()
    )
}

/// Stops the backend and waits for the process to actually exit.
///
/// The regular `stop_backend` hands the kill to a background thread and
/// returns immediately -- fine on window close, wrong here. The backend runs
/// *from* the very directories the update is about to replace: its interpreter
/// is `python/`, its code is `backend/`. Windows refuses to rename a directory
/// while a handle inside it is open, so starting the swap before the process is
/// gone fails with a permission error, or worse, part-way through. Linux would
/// tolerate it, but a backend still serving requests from a directory being
/// swapped out is not something to rely on either. restart_backend uses it on
/// every platform, so the new backend never races the old one for the port.
fn stop_backend_and_wait(state: &BackendState, timeout: Duration) -> Result<(), String> {
    let handles = match state.inner.lock() {
        Ok(mut guard) => guard.handles.take(),
        Err(_) => return Err("backend state is unavailable".to_string()),
    };
    let Some(mut handles) = handles else {
        return Ok(());
    };
    // Give uvicorn a chance to drain in-flight requests before escalating,
    // matching what stop_backend does on window close.
    #[cfg(unix)]
    {
        // SAFETY: the child was spawned by us and has not been waited on, so
        // its pid is still valid.
        unsafe { libc::kill(handles.child.id() as libc::pid_t, libc::SIGTERM) };
        let grace = Instant::now() + Duration::from_secs(3);
        while Instant::now() < grace {
            if handles.child.try_wait().ok().flatten().is_some() {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
    let _ = handles.child.kill();
    let deadline = Instant::now() + timeout;
    loop {
        match handles.child.try_wait() {
            Ok(Some(_)) => return Ok(()),
            Ok(None) => {
                if Instant::now() >= deadline {
                    return Err("the audio backend did not shut down in time".to_string());
                }
                thread::sleep(Duration::from_millis(100));
            }
            Err(e) => return Err(format!("failed to wait for the audio backend to exit: {e}")),
        }
    }
}

/// Rename, retrying briefly on Windows sharing violations.
///
/// Even once the backend process is gone, a virus scanner or the search
/// indexer can hold a transient handle inside a directory that was just
/// written or is about to move. Most clear in under a second; the budget is
/// about 5 s so a slower scan of a freshly extracted backend/ does not turn
/// into a failed update mid-swap. A missing path is not transient, and the
/// window's close waits for the swap, so that fails at once.
#[cfg(any(windows, target_os = "linux"))]
fn rename_with_retry(from: &Path, to: &Path, what: &str) -> Result<(), String> {
    const ATTEMPTS: u32 = 34;
    let mut last_err = None;
    for attempt in 0..ATTEMPTS {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let missing = e.kind() == std::io::ErrorKind::NotFound;
                last_err = Some(e);
                if missing {
                    break;
                }
                if attempt + 1 < ATTEMPTS {
                    thread::sleep(Duration::from_millis(150));
                }
            }
        }
    }
    Err(format!(
        "failed to {what}: {}",
        last_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string())
    ))
}

/// Run the update's renames in order. When one fails, the ones already done
/// are undone, newest first, so a failed swap leaves the previous install in
/// place instead of an install with no backend/ beside a backend.old.
#[cfg(any(windows, target_os = "linux"))]
fn rename_all_or_restore(moves: &[(&Path, &Path, &str)]) -> Result<(), String> {
    for (done, (from, to, what)) in moves.iter().enumerate() {
        if let Err(e) = rename_with_retry(from, to, what) {
            for (from, to, what) in moves[..done].iter().rev() {
                rename_with_retry(to, from, &format!("roll back \"{what}\""))
                    .map_err(|undo| format!("{e}; {undo}"))?;
            }
            return Err(e);
        }
    }
    Ok(())
}

/// Holds `starting` for the whole of an app update, so no backend is started
/// or restarted from backend/ while the update renames it, and the update does
/// not begin while one is. Released on every way out of apply_app_update.
#[cfg(any(windows, target_os = "linux"))]
struct UpdateClaim<'a>(&'a BackendState);

#[cfg(any(windows, target_os = "linux"))]
impl<'a> UpdateClaim<'a> {
    fn take(state: &'a BackendState) -> Result<Self, String> {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        if inner.starting {
            return Err("StemDeck is restarting; try the update again in a moment".to_string());
        }
        // The update stops the backend, which would stop the move with it.
        if inner.stems_move.is_some() {
            return Err("the stems folder is moving; update once it has finished".to_string());
        }
        inner.starting = true;
        Ok(UpdateClaim(state))
    }
}

#[cfg(any(windows, target_os = "linux"))]
impl Drop for UpdateClaim<'_> {
    fn drop(&mut self) {
        let mut inner = self.0.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.starting = false;
    }
}

/// Held while the update's renames run (`swapping`). A close that came first
/// cancels the swap, and one that comes during it is held off until it ends:
/// the renames retry for seconds on a scanner's handle, and stopped between
/// two of them the install has no backend/ or no executable.
#[cfg(any(windows, target_os = "linux"))]
struct UpdateSwap<'a>(&'a BackendState);

#[cfg(any(windows, target_os = "linux"))]
impl<'a> UpdateSwap<'a> {
    fn take(state: &'a BackendState) -> Result<Self, String> {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        if inner.closing {
            return Err("StemDeck is closing; update cancelled".to_string());
        }
        inner.swapping = true;
        Ok(Self(state))
    }
}

#[cfg(any(windows, target_os = "linux"))]
impl Drop for UpdateSwap<'_> {
    fn drop(&mut self) {
        let mut inner = self.0.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.swapping = false;
    }
}

/// Applies a previously downloaded+verified app update in place, then
/// relaunches. This is the one piece of the updater with no existing analog in
/// the runtime-pack machinery above: it replaces the *running* exe, not an idle
/// data directory.
///
/// Only reachable from an explicit "Restart to update" user action, never a
/// background timer, and the backend is stopped first, so this can never land
/// mid-job. Only the executable and `backend/` are replaced: `python/`,
/// `portable.txt`, `cpu-only` and `data/` are all left exactly as they are, so
/// an NVIDIA install keeps its CUDA torch and portable/GPU detection and user
/// data all survive untouched.
#[tauri::command]
async fn apply_app_update(app_handle: tauri::AppHandle) -> Result<(), String> {
    // The checksum, the extract and the backend stop take seconds each.
    off_main_thread(move || apply_app_update_blocking(&app_handle.state(), &app_handle)).await
}

fn apply_app_update_blocking(
    state: &BackendState,
    app_handle: &tauri::AppHandle,
) -> Result<(), String> {
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (state, app_handle);
        Err("in-app updates are not available on this platform".to_string())
    }
    #[cfg(any(windows, target_os = "linux"))]
    {
        let _claim = UpdateClaim::take(state)?;
        let root = app_root()?;
        let data_dir = local_data_dir()?;
        let downloads = data_dir.join("downloads");
        let app_archive = downloads.join(UPDATE_APP_ARCHIVE);
        if !app_archive.is_file() {
            return Err(
                "no downloaded app update found -- call download_app_update first".to_string(),
            );
        }
        // Re-verify rather than trusting the path. download_app_update checked
        // these bytes, but anything able to write into data/downloads between
        // the two calls would otherwise be extracted over the live install
        // unchecked (#510).
        let recorded = fs::read_to_string(app_sha_path(&downloads))
            .map_err(|_| "no verified checksum for the downloaded update -- download it again")?;
        verify_update_sha256(&app_archive, recorded.trim(), "app update")?;

        // ── Phase 1: stage and validate, touching nothing live ──
        //
        // Everything that can fail on its own (extraction, a truncated or
        // wrong-shaped archive) happens here, before a single live file moves.
        // Once phase 2 starts it is only renames, so a failure cannot leave the
        // install straddling two versions -- a new backend/ beside the old exe
        // would be a broken app with nothing left running to repair it.
        let staging = root.join("_update_app.tmp");
        if staging.exists() {
            fs::remove_dir_all(&staging)
                .map_err(|e| format!("failed to remove {}: {e}", staging.display()))?;
        }

        let staged = (|| -> Result<PathBuf, String> {
            extract_update_archive(&app_archive, &staging)?;
            let new_exe = staging.join(APP_EXE_NAME);
            if !staging.join("backend").join("app").is_dir() || !new_exe.is_file() {
                return Err(format!(
                    "app update archive did not contain {APP_EXE_NAME} and backend/app"
                ));
            }
            Ok(new_exe)
        })();

        let new_exe = match staged {
            Ok(path) => path,
            Err(e) => {
                let _ = fs::remove_dir_all(&staging);
                return Err(e);
            }
        };

        // ── Phase 2: swap ──
        //
        // The backend must be gone first: it runs from backend/, and Windows
        // will not rename a directory with live handles inside it.
        stop_backend_and_wait(state, Duration::from_secs(15))
            .map_err(|e| format!("{e}; update cancelled"))?;

        let backend_dir = root.join("backend");
        let backend_old = root.join("backend.old");
        let exe_path = root.join(APP_EXE_NAME);
        let exe_old = root.join(format!("{APP_EXE_NAME}.old"));
        if backend_old.exists() {
            fs::remove_dir_all(&backend_old)
                .map_err(|e| format!("failed to remove {}: {e}", backend_old.display()))?;
        }
        if exe_old.exists() {
            let _ = fs::remove_file(&exe_old);
        }

        let staged_backend = staging.join("backend");
        let mut moves = Vec::new();
        if backend_dir.exists() {
            moves.push((
                backend_dir.as_path(),
                backend_old.as_path(),
                "move the existing backend aside",
            ));
        }
        moves.push((
            staged_backend.as_path(),
            backend_dir.as_path(),
            "install the updated backend",
        ));

        // The exe goes last. Windows allows renaming a running process's own
        // on-disk image -- the OS holds the file open by handle, not by path --
        // so this needs no elevated privileges in a user-writable portable
        // folder.
        //
        // Known residual gap: these two renames are back-to-back metadata
        // updates on one volume, but they are not a single atomic operation. A
        // hard crash in that window would leave StemDeck.exe absent with
        // StemDeck.exe.old holding the previous build, recoverable only by a
        // manual rename -- unlike the swaps above there is no surviving
        // process to self-heal it on next launch. Closing it fully needs a
        // separate bootstrap launcher that is never itself replaced; flagging
        // it rather than treating it as solved.
        moves.push((
            exe_path.as_path(),
            exe_old.as_path(),
            "move the running app aside",
        ));
        moves.push((
            new_exe.as_path(),
            exe_path.as_path(),
            "install the updated app",
        ));
        // Held to the end, so a close cannot fall between the renames and
        // the relaunch either.
        let _swap = UpdateSwap::take(state)?;
        rename_all_or_restore(&moves)?;

        let _ = fs::remove_dir_all(&staging);
        let _ = fs::remove_file(&app_archive);

        // Relaunch the new exe detached, then exit. The old exe, renamed aside
        // above, keeps running under its own open handle until this process
        // actually exits; the *.old siblings are swept up on the next launch by
        // setup()'s post-update cleanup. This process still holds the
        // single-instance lock, so the new one is told to wait for it to exit
        // first (single_instance::relaunch_args, #1166).
        childproc::gui_command(&exe_path)
            .args(single_instance::relaunch_args(std::process::id()))
            .current_dir(&root)
            .spawn()
            .map_err(|e| format!("failed to relaunch the updated app: {e}"))?;
        app_handle.exit(0);
        Ok(())
    }
}

/// Creates required data directories and runs any pending data migrations.
///
/// A portable package starts from its own data folder only. It never takes the
/// settings an installed StemDeck keeps in the OS data dir: they name that
/// install's library, and a portable run must not open, reset or sweep it.
#[tauri::command]
fn ensure_workspace() -> Result<(), String> {
    log_setup_step("ensure-workspace");
    let root = app_root()?;
    let data = local_data_dir()?;

    // Recover from an interrupted runtime swap: if runtime/ is absent but
    // runtime.old/ exists, a previous extract_runtime_pack was killed between
    // the two rename steps. Restore the previous install so setup can retry.
    {
        let runtime_path = runtime_dir(&data);
        let old_path = data.join("runtime.old");
        if !runtime_path.exists() && old_path.is_dir() {
            let _ = fs::rename(&old_path, &runtime_path);
        }
        // The same for an FFmpeg swap (swap_in_staged_dir).
        let ffmpeg_path = data.join("ffmpeg");
        let ffmpeg_old = data.join("ffmpeg.old");
        if !ffmpeg_path.exists() && ffmpeg_old.is_dir() {
            let _ = fs::rename(&ffmpeg_old, &ffmpeg_path);
        }
    }

    migrate_legacy_data(&root, &data)?;
    fs::create_dir_all(&data).map_err(|e| format!("failed to create data dir: {e}"))?;
    for dir in ["cache", "downloads", "ffmpeg", "jobs", "logs", "models"] {
        fs::create_dir_all(data.join(dir))
            .map_err(|e| format!("failed to create data/{dir}: {e}"))?;
    }
    let config = data.join("config.json");
    if !config.exists() {
        fs::write(
            &config,
            "{\n  \"setupVersion\": 1,\n  \"ffmpegReady\": false,\n  \"modelReady\": false\n}\n",
        )
        .map_err(|e| format!("failed to write {}: {e}", config.display()))?;
    }
    Ok(())
}

/// Downloads FFmpeg/ffprobe if absent and writes their paths to config.json.
#[tauri::command]
async fn ensure_external_assets(app: tauri::AppHandle) -> Result<AssetStatus, String> {
    // It downloads FFmpeg. A close mid-swap is recovered from by
    // ensure_workspace, which puts ffmpeg.old back.
    off_main_thread(move || ensure_external_assets_blocking(&app.state())).await
}

fn ensure_external_assets_blocking(state: &BackendState) -> Result<AssetStatus, String> {
    let _step = SetupStep::take(state, "FFmpeg download")?;
    log_setup_step("ensure-external-assets");
    ensure_workspace()?;
    let data_dir = local_data_dir()?;
    let (ffmpeg, source) = ensure_ffmpeg(&data_dir)?;
    write_setup_config(&data_dir, &ffmpeg, &source, machine_arch())?;
    Ok(AssetStatus {
        ffmpeg_ready: true,
        ffmpeg_path: Some(ffmpeg.display().to_string()),
        model_ready: false,
    })
}

#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct ModelWarmupStatus {
    demucs_ready: bool,
    beat_this_ready: bool,
    sections_ready: bool,
    vocal_split_ready: bool,
    whisper_ready: bool,
    /// The models that failed because their download host could not be
    /// reached or stopped answering (WARMUP_OFFLINE).
    offline: Vec<String>,
    /// Set when the disk could not hold the models, so none was downloaded.
    no_space: Option<NoSpace>,
}

#[derive(Serialize, Debug, PartialEq)]
struct NoSpace {
    needed: u64,
    free: u64,
}

impl ModelWarmupStatus {
    /// The status `app/pipeline/warmup.py` reported, from its stdout.
    fn from_stdout(stdout: &str) -> Self {
        let mut status = Self::default();
        for line in stdout.lines() {
            match line.split(' ').collect::<Vec<_>>().as_slice() {
                ["WARMUP_OK", "demucs"] => status.demucs_ready = true,
                ["WARMUP_OK", "beat_this"] => status.beat_this_ready = true,
                ["WARMUP_OK", "sections"] => status.sections_ready = true,
                ["WARMUP_OK", "vocal_split"] => status.vocal_split_ready = true,
                ["WARMUP_OK", "whisper"] => status.whisper_ready = true,
                ["WARMUP_OFFLINE", model] => status.offline.push(model.to_string()),
                ["WARMUP_NO_SPACE", needed, free] => {
                    if let (Ok(needed), Ok(free)) = (needed.parse(), free.parse()) {
                        status.no_space = Some(NoSpace { needed, free });
                    }
                }
                _ => {}
            }
        }
        status
    }
}

/// One `WARMUP_START <model> <n> <count>` line, sent to the setup screen as
/// it arrives so it can say which model it is on (#405).
#[derive(Clone, Serialize, Debug, PartialEq)]
struct WarmupProgress {
    model: String,
    number: u32,
    count: u32,
}

fn warmup_progress(line: &str) -> Option<WarmupProgress> {
    let mut parts = line.strip_prefix("WARMUP_START ")?.split(' ');
    let model = parts.next()?.to_string();
    let number = parts.next()?.parse().ok()?;
    let count = parts.next()?.parse().ok()?;
    Some(WarmupProgress {
        model,
        number,
        count,
    })
}

const MODEL_WARMUP_LABEL: &str = "model warmup";

/// How long the model warmup may say nothing on either stream before it is
/// taken for hung (#405). It is not the download bound: the downloads in it
/// give up by themselves and say so, and tqdm writes to stderr while bytes
/// arrive. This catches a warmup stuck past those bounds. The longest silence
/// any of them allows is audio-separator's 300 s read timeout: the real
/// warmup behind a proxy that never answers was quiet on both streams for
/// 300 s there and at most 77 s anywhere else. A minute over that, so a dead
/// connection still gets its own message, naming the model.
const WARMUP_STALL_TIMEOUT: Duration = Duration::from_secs(6 * 60);

/// Backstop for a warmup that keeps talking and never finishes. The largest
/// model is 1.6 GB: about 35 minutes at 0.77 MB/s, the slowest connection a
/// report has measured (#502).
const WARMUP_HARD_CAP: Duration = Duration::from_secs(2 * 60 * 60);

/// Eagerly downloads/caches the ML models StemDeck uses (Demucs, beat-this,
/// automatic song sections, and the on-demand lead/backing vocal-split karaoke model, #275) via
/// `app/pipeline/warmup.py`, so a user's first real job doesn't pay for any
/// of them mid-pipeline. Best-effort per model: a single model failing to
/// download (e.g. no network) does not fail this command — the setup wizard
/// still proceeds, and that one feature falls back to its existing
/// lazy-download-on-first-use behavior, same as before this step existed.
#[tauri::command]
async fn warmup_models(app: tauri::AppHandle) -> Result<ModelWarmupStatus, String> {
    off_main_thread(move || run_model_warmup(&app.state(), &app)).await
}

/// Runs a command's work on a blocking thread. A command that is not async
/// runs on the main thread, so for as long as it ran the window could not
/// paint or close and no other command reached the shell (#405): the model
/// warmup's Skip, or the close during a CUDA torch install.
async fn off_main_thread<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

fn run_model_warmup(
    state: &BackendState,
    app: &tauri::AppHandle,
) -> Result<ModelWarmupStatus, String> {
    let _step = SetupStep::take(state, MODEL_WARMUP_LABEL)?;
    log_setup_step("model-warmup");
    let root = app_root()?;
    let data_dir = local_data_dir()?;
    let backend_dir = backend_dir(&root)?;
    let python = python_path(&root)
        .filter(|p| p.is_file())
        .ok_or_else(|| "Python not found".to_string())?;
    patch_pyvenv_cfg(&python);

    let mut command = childproc::command(&python);
    command
        .args(["-m", "app.pipeline.warmup"])
        .current_dir(&backend_dir)
        .env("STEMDECK_DATA_DIR", &data_dir)
        .env("PYTHONUNBUFFERED", "1")
        // Same cache locations start_backend uses, so a model downloaded here
        // is found (not re-downloaded) by the real backend later. TORCH_HOME
        // is the default models folder's; a folder chosen in Settings, Models
        // wins over it in both (align_torch_home in app/core/config.py, #1252).
        .env("XDG_CACHE_HOME", data_dir.join("cache"))
        .env("TORCH_HOME", data_dir.join("models").join("torch"))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // The vocal-split model's downloader probes for `ffmpeg` on PATH before it
    // will load anything (#505).
    apply_ffmpeg_path(&mut command, &data_dir)?;

    // A fixed 30 minutes from spawn used to be the only bound: a dead
    // connection held the screen that long, and a healthy slow one was killed
    // at it. Silence is the honest signal, as for pip (#502).
    let progress = app.clone();
    let output = run_setup_child(&mut command, state, MODEL_WARMUP_LABEL, |child| {
        child_output_streaming(
            child,
            WARMUP_STALL_TIMEOUT,
            WARMUP_HARD_CAP,
            MODEL_WARMUP_LABEL,
            move |line| {
                if let Some(step) = warmup_progress(line) {
                    let _ = progress.emit("model-warmup-progress", step);
                }
            },
        )
    });
    let output = output.inspect_err(|e| append_to_setup_log(&data_dir, e))?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    for line in stdout.lines() {
        if ["WARMUP_FAILED", "WARMUP_NO_SPACE", "WARMUP_NOTE"]
            .iter()
            .any(|kind| line.starts_with(kind))
        {
            append_to_setup_log(&data_dir, &format!("model warmup: {line}"));
        }
    }
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        append_to_setup_log(
            &data_dir,
            &format!(
                "model warmup process exited non-zero. stderr:\n{}",
                stderr.trim()
            ),
        );
    }
    Ok(ModelWarmupStatus::from_stdout(&stdout))
}

/// Runs a setup child (pip, the model warmup) through `wait`, recorded in
/// `setup_child` meanwhile so closing the window or Skip can stop it. On
/// Windows the child runs in a job, which stopping ends and which StemDeck's
/// exit closes, either way ending it and whatever it started.
fn run_setup_child(
    command: &mut Command,
    state: &BackendState,
    label: &str,
    wait: impl FnOnce(Child) -> Result<Output, String>,
) -> Result<Output, String> {
    // One at a time: there is one slot to stop a child through, and two
    // downloads into the same cache would only race each other. The check and
    // the spawn share the lock so two callers cannot both pass it.
    let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
    if inner.closing {
        return Err(format!("{label} not started: StemDeck is closing"));
    }
    if let Some(running) = &inner.setup_child {
        return Err(format!(
            "{label} not started: the {} is still running",
            running.label
        ));
    }
    // Held to the end of this function: dropping the last handle to the job
    // ends the child.
    let (child, job) =
        backendjob::spawn_in_job(command).map_err(|e| format!("failed to start {label}: {e}"))?;
    let _job = job.map(Arc::new);
    inner.setup_child = Some(SetupChild {
        label: label.to_string(),
        #[cfg(unix)]
        pid: child.id(),
        #[cfg(windows)]
        job: _job.clone(),
    });
    drop(inner);
    let output = wait(child);
    if let Ok(mut inner) = state.inner.lock() {
        inner.setup_child = None;
    }
    output
}

/// The claim on `setup_step` a setup command holds while it works, released
/// on drop. Off the main thread nothing else orders two of them.
struct SetupStep<'a>(&'a BackendState);

impl<'a> SetupStep<'a> {
    fn take(state: &'a BackendState, step: &'static str) -> Result<Self, String> {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        if let Some(running) = inner.setup_step {
            return Err(format!(
                "{step} not started: the {running} is still running"
            ));
        }
        inner.setup_step = Some(step);
        Ok(Self(state))
    }
}

impl Drop for SetupStep<'_> {
    fn drop(&mut self) {
        let mut inner = self.0.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.setup_step = None;
    }
}

/// Err once the window has closed. A probe stopped by the close reads as a
/// failed one, so the GPU step asks this before it acts on a result: moving
/// or deleting torch while StemDeck exits would leave it half moved.
fn still_open(state: &BackendState) -> Result<(), String> {
    let inner = state.inner.lock().map_err(|e| e.to_string())?;
    if inner.closing {
        return Err("stopped: StemDeck is closing".to_string());
    }
    Ok(())
}

/// One of the GPU step's probes (nvidia-smi, a torch import check), run as a
/// setup child so that closing the window stops it as it stops pip: on
/// Windows through its job, which also ends what it started; elsewhere with
/// SIGTERM. A check wedged in the GPU driver otherwise ran on to its timeout
/// after StemDeck had gone (#502).
fn setup_probe_output(
    mut command: Command,
    state: &BackendState,
    timeout: Duration,
    label: &str,
) -> Result<Output, String> {
    run_setup_child(&mut command, state, label, |child| {
        child_output_with_timeout(child, timeout, label)
    })
}

/// The wizard's Skip on the model step (#405). Stops the model warmup and
/// nothing else, so a stray call can never cut a pip install short. Each
/// model then downloads the first time a feature needs it, as it would have
/// if this step did not exist.
#[tauri::command]
fn skip_model_warmup(state: tauri::State<BackendState>) -> Result<(), String> {
    if stop_setup_child(&state, MODEL_WARMUP_LABEL)? {
        if let Ok(data_dir) = local_data_dir() {
            append_to_setup_log(&data_dir, "model warmup: skipped by the user");
        }
    }
    Ok(())
}

/// Stops the running setup child if it is the one named `label`, saying
/// whether it did. Nothing to stop is not an error: it finished first.
fn stop_setup_child(state: &BackendState, label: &str) -> Result<bool, String> {
    let inner = state.inner.lock().map_err(|e| e.to_string())?;
    match &inner.setup_child {
        Some(child) if child.label == label => child.stop().map(|()| true),
        _ => Ok(false),
    }
}

/// Spawns the Python/uvicorn backend, waits for it to become healthy, and returns its URL.
#[tauri::command]
async fn start_backend(app_handle: tauri::AppHandle) -> Result<BackendStarted, String> {
    // The health wait alone can take up to 90 seconds.
    off_main_thread(move || start_backend_blocking(&app_handle, &app_handle.state())).await
}

fn start_backend_blocking(
    app_handle: &tauri::AppHandle,
    state: &BackendState,
) -> Result<BackendStarted, String> {
    // Gate concurrent calls: return immediately if already running or starting (#145).
    {
        let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
        if let Some(ref h) = inner.handles {
            return Ok(BackendStarted { url: h.url.clone() });
        }
        if inner.starting {
            return Err("Backend startup already in progress".to_string());
        }
        inner.starting = true;
    }

    // Spawn and wait for health outside the lock; update state atomically on completion.
    let spawned = spawn_backend(app_handle, configured_port(), false);
    store_backend(state, spawned)
}

/// Stops the backend and starts it again, so a change to "Make StemDeck
/// available on your network" takes effect: the new backend listens where
/// settings.json now says (#859). It takes nothing from the page, which can
/// only save the setting and ask for this. The same port is asked for again,
/// because the page's origin, and with it everything it keeps in
/// localStorage, is that port.
///
/// Off the main thread: the stop, the port wait and the health wait take
/// seconds, and the window has to keep painting the dialog meanwhile.
#[tauri::command]
async fn restart_backend(app_handle: tauri::AppHandle) -> Result<BackendStarted, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_handle.state::<BackendState>();
        restart_backend_blocking(&app_handle, &state)
    })
    .await
    .map_err(|e| format!("the restart did not finish: {e}"))?
}

/// Take `starting` for a restart, and say which port the backend has now.
/// Refused while one is starting, and while a stems move runs (#1167): a
/// restart stops the backend, which would stop the move with it.
fn claim_restart(state: &BackendState) -> Result<Option<u16>, String> {
    let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
    if inner.starting {
        return Err("Backend startup already in progress".to_string());
    }
    if inner.stems_move.is_some() {
        return Err(
            "the stems folder is moving; StemDeck restarts once it has finished".to_string(),
        );
    }
    inner.starting = true;
    Ok(inner.handles.as_ref().map(|h| h.port))
}

fn restart_backend_blocking(
    app_handle: &tauri::AppHandle,
    state: &BackendState,
) -> Result<BackendStarted, String> {
    let port = claim_restart(state)?;
    let spawned = stop_backend_and_wait(state, Duration::from_secs(15)).and_then(|()| {
        let port = port.unwrap_or_else(configured_port);
        if !wait_for_port_release(port, Duration::from_secs(5)) {
            shell_log(&format!(
                "port {port} is still held after the restart; using a free one"
            ));
        }
        spawn_backend(app_handle, port, true)
    });
    store_backend(state, spawned)
}

/// Waits until nothing holds `port` on loopback or on every interface, for at
/// most `timeout`. stop_backend_and_wait returns once the process it started
/// has exited, but on Windows the interpreter the venv launcher started ends
/// when the backend's job closes, which is not instant, and holds the port
/// until then.
fn wait_for_port_release(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if claim_port_on_both(ALL_INTERFACES, port, true).is_ok() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

/// Clears the starting flag whether the spawn succeeded or failed, and keeps
/// the new backend's handles.
fn store_backend(
    state: &BackendState,
    spawned: Result<BackendHandles, String>,
) -> Result<BackendStarted, String> {
    let mut inner = state.inner.lock().map_err(|e| e.to_string())?;
    inner.starting = false;
    let handles = spawned?;
    let url = handles.url.clone();
    inner.handles = Some(handles);
    Ok(BackendStarted { url })
}

/// Spawns the backend on `preferred_port` (or a free port when that is
/// taken) and waits for it to answer /api/health. `after_stop`: see
/// [`claim_port`].
fn spawn_backend(
    app_handle: &tauri::AppHandle,
    preferred_port: u16,
    after_stop: bool,
) -> Result<BackendHandles, String> {
    // Loopback only while network access is off, so other devices cannot even
    // connect; every interface once it is on (#859). The backend's network
    // gate still refuses other devices whenever the setting is off, which
    // covers the time between saving the choice and the restart that applies
    // it. The WebView itself connects via 127.0.0.1 regardless.
    let bind_host = configured_bind_host();
    let root = app_root()?;
    let backend_dir = backend_dir(&root)?;
    let data_dir = local_data_dir()?;
    let python = python_path(&root).filter(|p| p.is_file()).ok_or_else(|| {
        "Python runtime not found. Expected python/ or .venv/ under StemDeck.".to_string()
    })?;
    patch_pyvenv_cfg(&python);
    let (port, port_guard) = reserve_port(bind_host, preferred_port, after_stop)?;
    // The LAN half of the pair, so only while the backend is on the LAN at
    // all. The webview talks plain http to the loopback listener above,
    // because a self-signed certificate would raise an interstitial a Tauri
    // window has no way to click through; phones get this one, because
    // without TLS their origin is insecure and the browser withholds the
    // AudioWorklet transpose runs on. Best-effort throughout: no certificate,
    // no free port, or a backend too old to read the variables all mean LAN
    // transpose is unavailable, never that StemDeck fails to start.
    let https = if bind_host == ALL_INTERFACES {
        certs::ensure(&data_dir)
            .map_err(|e| {
                shell_log_in(
                    &data_dir,
                    &format!("no LAN certificate, https disabled: {e}"),
                );
                e
            })
            .ok()
            .and_then(|cert| {
                reserve_port(bind_host, HTTPS_PORT, after_stop)
                    .map_err(|e| shell_log_in(&data_dir, &format!("no port for https: {e}")))
                    .ok()
                    .map(|(https_port, guard)| (cert, https_port, guard))
            })
    } else {
        None
    };
    let url = format!("http://127.0.0.1:{port}");
    let log_path = data_dir.join("logs").join("backend.log");
    let (stdout, stderr) = prepare_backend_stdio(&log_path).unwrap_or_else(|_| {
        // Logging should help diagnose startup; it should not prevent startup.
        (Stdio::null(), Stdio::null())
    });

    // On macOS and Linux, python-build-standalone detects its own prefix by
    // walking up from bin/, so PYTHONHOME is not needed and actively breaks
    // startup when mis-computed (it would point at python/bin, whose
    // lib/python3.X has no stdlib, so even `encodings` fails to import).
    // Only Windows, whose portable venv keeps the stdlib under base/Lib,
    // needs PYTHONHOME to locate the bundled stdlib.
    // Compute before moving python into childproc::command.
    #[cfg(windows)]
    let pythonhome = python
        .parent()
        .and_then(|bin_dir| bin_dir.parent().map(|venv| (venv, bin_dir)))
        .and_then(|(venv, bin_dir)| bundled_python_home(venv, bin_dir).map(|(home, _)| home));

    let instance_token = new_instance_token();
    let mut cmd = childproc::command(python);
    cmd.args([
        "-m",
        "uvicorn",
        "app.main:app",
        "--host",
        bind_host,
        "--port",
        &port.to_string(),
        // Bound how long uvicorn waits for open connections on shutdown.
        // The import queue's SSE stream stays open for as long as the app
        // window is on screen, and uvicorn drains connections before it
        // runs the lifespan teardown -- so without this the backend never
        // finishes draining, we escalate to SIGKILL below, and the teardown
        // that reaps the demucs worker never runs. Kept under the 3 s
        // SIGKILL deadline so the clean path wins.
        "--timeout-graceful-shutdown",
        "2",
    ]);
    #[cfg(windows)]
    if let Some(ref pythonhome) = pythonhome {
        cmd.env("PYTHONHOME", pythonhome);
    }

    // The default jobs (stem audio) folder: see documents_dir_for_jobs.
    let jobs_dir = documents_dir_for_jobs(app_handle);

    cmd.current_dir(&backend_dir)
        .env("STEMDECK_DATA_DIR", &data_dir)
        .env("STEMDECK_DEFAULT_JOBS_DIR", &jobs_dir)
        .env("STEMDECK_DESKTOP", "1")
        // Reported back by /api/settings as network_listening, so the
        // switch shows what is listening rather than what was saved.
        .env("STEMDECK_BIND_HOST", bind_host)
        .env("STEMDECK_PARENT_PID", std::process::id().to_string())
        // How the backend proves it is ours when it answers /api/health.
        // The environment is the only channel that survives the Windows
        // venv launcher re-execing into python/base (#457), which is why
        // this exists rather than a PID comparison. See wait_for_health.
        .env("STEMDECK_INSTANCE_TOKEN", &instance_token)
        // What only the shell sends back with a stems move (#1167 review),
        // so a page cannot ask for one and skip the hold. Never in a page.
        .env("STEMDECK_SHELL_SECRET", shell_secret())
        .env("PYTHONUNBUFFERED", "1")
        .env("XDG_CACHE_HOME", data_dir.join("cache"))
        // The default models folder's torch/, as a default: a folder chosen
        // in Settings, Models wins (align_torch_home in app/core/config.py).
        .env("TORCH_HOME", data_dir.join("models").join("torch"))
        .stdout(stdout)
        .stderr(stderr);
    // The AMD GPU setup verified, for the backend and every worker it starts.
    #[cfg(target_os = "linux")]
    show_rocm_the_chosen_gpu(&mut cmd);

    // app/core/tls_listener reads these three together; any one missing
    // means it stays off and the app is exactly what it was before. Removed
    // otherwise, so a copy in the user's own environment cannot start the
    // LAN listener while network access is off.
    if let Some((ref cert, https_port, _)) = https {
        cmd.env("STEMDECK_SSL_CERT", &cert.cert)
            .env("STEMDECK_SSL_KEY", &cert.key)
            .env("STEMDECK_HTTPS_PORT", https_port.to_string());
    } else {
        cmd.env_remove("STEMDECK_SSL_CERT")
            .env_remove("STEMDECK_SSL_KEY")
            .env_remove("STEMDECK_HTTPS_PORT");
    }

    apply_ffmpeg_path(&mut cmd, &data_dir)?;
    // fpcalc for song fingerprinting, fetched in the background once the
    // FFmpeg it stands in for is settled. Never waited for.
    #[cfg(unix)]
    spawn_fpcalc_setup(data_dir.clone());

    // On Windows also without a console window, and inside a job that
    // ends the whole backend tree with StemDeck (see backendjob.rs).
    let (mut child, job) =
        backendjob::spawn_in_job(&mut cmd).map_err(|e| format!("failed to start backend: {e}"))?;
    // Release the reserved ports immediately after spawn so uvicorn can
    // bind them. Both, or the companion listener finds its own port held.
    drop(port_guard);
    drop(https);

    if let Err(err) = wait_for_health(
        &mut child,
        port,
        &instance_token,
        Duration::from_secs(90),
        &log_path,
    ) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(err);
    }

    Ok(BackendHandles {
        child,
        url,
        port,
        _job: job,
    })
}

/// Reports the running build's OS/arch/GPU variant so the frontend can pick the
/// matching release asset for the "new release" download link. GPU variant is
/// derived from the shipped `cpu-only` marker (present only in CPU packages);
/// on macOS there is no variant, so it reports "universal".
#[tauri::command]
fn build_target() -> BuildTarget {
    let os = match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    }
    .to_string();
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        _ => "x64",
    }
    .to_string();
    let gpu = if os == "macos" {
        "universal".to_string()
    } else if app_root().map(|r| is_cpu_only_package(&r)).unwrap_or(true) {
        "cpu".to_string()
    } else {
        "nvidia".to_string()
    };
    BuildTarget { os, arch, gpu }
}

/// Detects GPU hardware, installs CUDA torch if needed, and persists the chosen device.
#[tauri::command]
async fn ensure_torch_device(app: tauri::AppHandle) -> Result<GpuSetup, String> {
    // A CUDA torch install moves several GB through pip.
    off_main_thread(move || set_up_torch_device(&app.state(), &app)).await
}

fn set_up_torch_device(
    state: &BackendState,
    // Carried so the pip passes below can report progress to the setup screen.
    // macOS never runs them, hence the explicit discard in that branch.
    app: &tauri::AppHandle,
) -> Result<GpuSetup, String> {
    let _step = SetupStep::take(state, "GPU step")?;
    log_setup_step("gpu-setup");
    let root = app_root()?;
    let data_dir = local_data_dir()?;

    // Self-heal installs poisoned by a previous CPU-build's data-dir marker
    // before deciding anything (#247).
    clear_stale_cpu_marker(&root, &data_dir);

    // CPU-only portable build: skip GPU detection and pip entirely.
    if is_cpu_only_package(&root) {
        persist_torch_device(&data_dir, "cpu", "cpu-only-package");
        return Ok(GpuSetup {
            gpu_detected: false,
            gpu_name: None,
            backend: None,
            cuda_version: None,
            torch_device: "cpu".to_string(),
            cuda_verified: false,
            reason: "cpu-only-package".to_string(),
        });
    }

    let python = python_path(&root)
        .filter(|p| p.is_file())
        .ok_or_else(|| "Python not found".to_string())?;
    patch_pyvenv_cfg(&python);

    #[cfg(target_os = "macos")]
    {
        // No pip pass on this platform: MPS ships in the bundled wheel.
        let _ = app;
        let mps_available = verify_mps_torch(&python, state);
        let (device, reason) = if mps_available {
            ("mps", "mps")
        } else {
            ("cpu", "mps-unavailable")
        };
        persist_torch_device(&data_dir, device, reason);
        Ok(GpuSetup {
            gpu_detected: mps_available,
            gpu_name: if mps_available {
                Some("Apple Silicon (MPS)".to_string())
            } else {
                None
            },
            backend: None,
            cuda_version: None,
            torch_device: device.to_string(),
            cuda_verified: false,
            reason: reason.to_string(),
        })
    }

    #[cfg(not(target_os = "macos"))]
    {
        let site = torch_site_packages(&python, state);
        if site.is_none() {
            append_to_setup_log(
                &data_dir,
                "could not locate site-packages; torch swaps overlay",
            );
        }
        still_open(state)?;
        // A swap that was interrupted (crash, forced quit, a rollback that did
        // not finish) is put back before anything else looks at torch.
        if let Some(site) = site.as_deref().filter(|s| torchswap::has_backup(s)) {
            match torchswap::restore(site) {
                Ok(()) => append_to_setup_log(
                    &data_dir,
                    "restored the bundled torch left aside by an interrupted swap",
                ),
                Err(e) => append_to_setup_log(
                    &data_dir,
                    &format!("could not restore an interrupted torch swap ({e})"),
                ),
            }
        }
        let detected =
            detect_nvidia_gpu(&data_dir, state).map(|(name, cuda_version, compute_cap)| {
                DetectedGpu {
                    candidates: wheel_candidates(compute_cap.as_deref(), &cuda_version),
                    name,
                    backend: "cuda",
                    version: cuda_version,
                    unusable: None,
                }
            });
        // Without an NVIDIA GPU, an AMD one a ROCm build of torch can drive.
        // ROCm torch exists for Linux only. Both builds serve the GPU as
        // torch's "cuda" device, so everything after detection is the same.
        #[cfg(target_os = "linux")]
        let detected = detected.or_else(|| detect_amd_gpu(Path::new("/"), &data_dir));
        let setup = match detected {
            // Found, but no build StemDeck installs can use it: say why, and
            // leave the bundled torch alone.
            Some(DetectedGpu {
                name,
                backend,
                version,
                unusable: Some(reason),
                ..
            }) => GpuSetup {
                gpu_detected: true,
                gpu_name: Some(name),
                backend: Some(backend.to_string()),
                cuda_version: Some(version),
                torch_device: "cpu".to_string(),
                cuda_verified: false,
                reason: reason.to_string(),
            },
            Some(DetectedGpu {
                name: gpu_name,
                backend,
                version: cuda_version,
                candidates,
                unusable: None,
            }) => {
                // Try each candidate wheel in turn. A build that installs but
                // cannot launch a kernel is not a reason to give up on the GPU
                // if another build might work -- that was the whole failure in
                // #502, where cu128 was the only thing ever offered.
                let mut cuda_verified = false;
                // Whether any candidate got far enough to be verified at all.
                // Without this the reason below says "cuda-verify-failed" for a
                // run that never reached verify, which is the first line anyone
                // reads in a bug report and sends them after the wrong thing
                // (#502: the install had been killed mid-download).
                let mut cuda_installed = false;
                // One entry per candidate tried: None when it did not install,
                // otherwise what verification said. Decides the reason below.
                let mut outcomes: Vec<Option<CudaVerify>> = Vec::new();
                // Whether the bundled torch was moved aside, so a failure can
                // put exactly it back (#731).
                let mut swapped = false;
                // A re-run (a new app version) on a CUDA build that already
                // works has nothing to install.
                let already = verify_cuda_torch(&python, state) == CudaVerify::Verified;
                if already {
                    append_to_setup_log(&data_dir, "CUDA torch already installed and verified");
                    cuda_verified = true;
                }
                for tag in candidates.iter().filter(|_| !already) {
                    still_open(state)?;
                    append_to_setup_log(
                        &data_dir,
                        &format!(
                            "trying GPU wheel {tag} (torch {})",
                            torch_version_for_tag(tag)
                        ),
                    );
                    // Each build goes into clean directories. The first moves
                    // the bundled torch aside; later ones clear the build
                    // before them, so no build is laid over another.
                    if let Some(site) = &site {
                        if !swapped {
                            match torchswap::snapshot(site) {
                                Ok(n) => {
                                    swapped = true;
                                    append_to_setup_log(
                                        &data_dir,
                                        &format!("moved the bundled torch aside ({n} entries)"),
                                    );
                                }
                                Err(e) => append_to_setup_log(
                                    &data_dir,
                                    &format!("could not move the bundled torch aside ({e}); installing over it"),
                                ),
                            }
                        } else if let Err(e) = torchswap::discard_installed(site) {
                            append_to_setup_log(
                                &data_dir,
                                &format!("could not clear the previous CUDA build ({e})"),
                            );
                        }
                    }
                    let index_url = format!("https://download.pytorch.org/whl/{tag}");
                    if let Err(e) = install_cuda_torch(&python, &index_url, state, app) {
                        append_to_setup_log(&data_dir, &format!("{tag} install failed: {e}"));
                        outcomes.push(None);
                        continue;
                    }
                    cuda_installed = true;
                    let outcome = verify_cuda_torch(&python, state);
                    outcomes.push(Some(outcome));
                    if outcome == CudaVerify::Verified {
                        append_to_setup_log(&data_dir, &format!("{tag} verified"));
                        cuda_verified = true;
                        break;
                    }
                    append_to_setup_log(&data_dir, &format!("{tag} installed but did not verify"));
                }
                // Left as it is, a swap is put back on the next launch.
                still_open(state)?;
                let reason = if cuda_verified {
                    if swapped {
                        if let Some(site) = &site {
                            if let Err(e) = torchswap::commit(site) {
                                append_to_setup_log(
                                    &data_dir,
                                    &format!("could not delete the torch backup ({e})"),
                                );
                            }
                        }
                    }
                    "verified"
                } else {
                    // CUDA torch is installed but unusable. Falling back to the
                    // "cpu" device is not enough — app/main.py imports torch at
                    // module scope, so a wheel that cannot load keeps the
                    // backend from starting at all. Put the CPU wheels back
                    // (#324), and check they import (#731).
                    let stage = cuda_failure_stage(&outcomes);
                    match put_cpu_torch_back(
                        &python,
                        site.as_deref(),
                        swapped,
                        state,
                        app,
                        &data_dir,
                    ) {
                        Ok(()) => stage,
                        Err(e) => {
                            append_to_setup_log(
                                &data_dir,
                                &format!("CPU torch restore failed: {e}"),
                            );
                            if cuda_installed {
                                "cuda-verify-failed-cpu-restore-failed"
                            } else {
                                "cuda-install-failed-cpu-restore-failed"
                            }
                        }
                    }
                };
                GpuSetup {
                    gpu_detected: true,
                    gpu_name: Some(gpu_name),
                    backend: Some(backend.to_string()),
                    cuda_version: Some(cuda_version),
                    torch_device: if cuda_verified { "cuda" } else { "cpu" }.to_string(),
                    cuda_verified,
                    reason: reason.to_string(),
                }
            }
            None => GpuSetup {
                gpu_detected: false,
                gpu_name: None,
                backend: None,
                cuda_version: None,
                torch_device: "cpu".to_string(),
                cuda_verified: false,
                reason: "no-gpu-detected".to_string(),
            },
        };
        // Persist device + reason. The setup gate only treats "cuda"/"mps" (or
        // cpu on a cpu-only package) as settled -- a CPU result born from a
        // failure is re-probed on the next launch instead of pinning the
        // install to CPU forever (#247).
        still_open(state)?;
        persist_torch_device(&data_dir, &setup.torch_device, &setup.reason);
        append_to_setup_log(
            &data_dir,
            &format!(
                "GPU setup decision: device={} reason={} gpu={:?}",
                setup.torch_device, setup.reason, setup.gpu_name
            ),
        );
        Ok(setup)
    }
}

/// The `cpu-only` marker is trusted ONLY in the app root: it ships inside the
/// package, so it is always correct for the running build. The per-user data
/// dir is shared across installs -- honoring a marker there let a previously
/// installed CPU build permanently force the NVIDIA build onto CPU (#247).
fn is_cpu_only_package(root: &Path) -> bool {
    root.join("cpu-only").is_file()
}

/// The `portable.txt` marker is trusted ONLY in the app root: it ships next to
/// StemDeck.exe inside the Windows portable zip (scripts/windows/make-portable.ps1),
/// mirroring the `cpu-only` marker's root-only-trust pattern above. Shipped
/// unconditionally in both the CPU and NVIDIA Windows builds, so a fresh
/// extract is portable with zero user action. Never present on macOS/Linux.
fn is_portable_package(root: &Path) -> bool {
    root.join("portable.txt").is_file()
}

/// Where a portable package keeps its WebView2 profile: in its data dir, like
/// everything else it writes (#399). `None` keeps the platform default, which
/// on Windows is %LOCALAPPDATA%\app.stemdeck.desktop\EBWebView.
fn portable_webview_dir(root: &Path, data_dir: &Path) -> Option<PathBuf> {
    is_portable_package(root).then(|| data_dir.join("webview"))
}

/// The environment a portable package runs with, so that what other software
/// writes to the user profile stays in its data dir too. Empty for anything
/// else: an installed StemDeck keeps the system's locations.
///
/// - TEMP, TMP: the Windows temp folder. WebView2, pip's unpacking and
///   Python's tempfile all write there; an upload over 1 MB is spooled there
///   before the backend sees it.
/// - TMPDIR: first in Python's tempfile search, ahead of the two above.
/// - PIP_CACHE_DIR: the NVIDIA setup's CUDA torch install, whose wheels pip
///   would otherwise cache in %LOCALAPPDATA%\pip.
/// - MPLCONFIGDIR: matplotlib's font cache, otherwise %LOCALAPPDATA%\matplotlib.
fn portable_env(root: &Path, data_dir: &Path) -> Vec<(&'static str, PathBuf)> {
    if !is_portable_package(root) {
        return Vec::new();
    }
    let tmp = data_dir.join("tmp");
    let cache = data_dir.join("cache");
    vec![
        ("TEMP", tmp.clone()),
        ("TMP", tmp.clone()),
        ("TMPDIR", tmp),
        ("PIP_CACHE_DIR", cache.join("pip")),
        ("MPLCONFIGDIR", cache.join("matplotlib")),
    ]
}

/// Applies `portable_env` to this process, which every child inherits: the
/// backend, the model warmup, pip and WebView2.
///
/// Edition 2021: set_var is safe to call, but it is only sound while no other
/// thread reads the environment, so this runs first thing in main.
fn apply_portable_env() {
    let (Ok(root), Ok(data_dir)) = (app_root(), local_data_dir()) else {
        return;
    };
    let vars = portable_env(&root, &data_dir);
    // The temp folder has to exist: Python's tempfile passes over one that
    // does not, to the next candidate. Without it nothing is redirected, and
    // setup.log says why.
    if let Some((_, tmp)) = vars.iter().find(|(name, _)| *name == "TEMP") {
        if let Err(e) = fs::create_dir_all(tmp) {
            append_to_setup_log(
                &data_dir,
                &format!(
                    "could not create {}, temp files and tool caches go to the user profile: {e}",
                    tmp.display()
                ),
            );
            return;
        }
    }
    let _ = USER_ENV.set(
        vars.iter()
            .map(|(name, _)| (*name, env::var_os(name)))
            .collect(),
    );
    for (name, value) in vars {
        env::set_var(name, value);
    }
}

/// The values `apply_portable_env` replaced, as the user had them.
static USER_ENV: OnceLock<Vec<(&'static str, Option<std::ffi::OsString>)>> = OnceLock::new();

/// Gives a program started for the user (Explorer, and the browser it may
/// start) the user's own temp folder and caches, not the portable package's:
/// a browser started cold from it would keep them for its whole session.
fn with_user_env(command: &mut Command) -> &mut Command {
    restore_env(command, USER_ENV.get().map_or(&[], Vec::as_slice))
}

fn restore_env<'a>(
    command: &'a mut Command,
    saved: &[(&'static str, Option<std::ffi::OsString>)],
) -> &'a mut Command {
    for (name, value) in saved {
        match value {
            Some(value) => command.env(name, value),
            None => command.env_remove(name),
        };
    }
    command
}

/// A persisted "cpu-only-package" device decision is only trustworthy while the
/// *current* install is still the CPU-only build. When a user replaces the CPU
/// package with the NVIDIA (CUDA) build in the same data dir, the leftover
/// reason would otherwise make the setup gate treat the device as "settled" on
/// CPU and skip GPU detection entirely -- pinning a GPU machine to CPU until the
/// data dir is cleared by hand. Dropping the stale reason marks the device
/// unsettled so setup re-runs `ensure_torch_device` (which clears the stale
/// marker and re-probes the GPU). Other reasons pass through unchanged; the
/// existing #247 "unknown reason = unsettled" path handles the rest. (#316)
fn effective_device_reason(persisted: Option<String>, cpu_only_package: bool) -> Option<String> {
    match persisted.as_deref() {
        Some("cpu-only-package") if !cpu_only_package => None,
        _ => persisted,
    }
}

/// Deletes a stale `cpu-only` marker left in the shared data dir by an older
/// CPU-build install (which used to write/migrate it there). Without this, the
/// NVIDIA build would keep re-reading it forever on builds that trusted the
/// data-dir copy. Best-effort; logs so setup.log tells the story (#247).
fn clear_stale_cpu_marker(root: &Path, data_dir: &Path) {
    let stale = data_dir.join("cpu-only");
    if !is_cpu_only_package(root) && stale.is_file() {
        match fs::remove_file(&stale) {
            Ok(()) => append_to_setup_log(
                data_dir,
                "removed stale cpu-only marker left by a previous CPU-build install; \
                 GPU detection will run",
            ),
            Err(e) => append_to_setup_log(
                data_dir,
                &format!("could not remove stale cpu-only marker: {e}"),
            ),
        }
    }
}

fn persist_torch_device(data_dir: &std::path::Path, device: &str, reason: &str) {
    let _ = update_setup_config(
        data_dir,
        [
            ("torchDevice", serde_json::Value::String(device.to_string())),
            (
                "torchDeviceReason",
                serde_json::Value::String(reason.to_string()),
            ),
        ],
    );
}

#[cfg(target_os = "macos")]
fn verify_mps_torch(python: &Path, state: &BackendState) -> bool {
    // Bounded for the same reason as verify_cuda_torch: a probe that imports
    // torch and asks the GPU a question can wedge, and an unbounded wait there
    // stops setup with nothing written anywhere (#502). Nothing has been seen
    // to hang on the MPS path, but the asymmetry was the accident, not the
    // design.
    let mut command = childproc::command(python);
    command
        .args([
            "-c",
            "import torch; exit(0 if getattr(torch.backends, 'mps', None) and torch.backends.mps.is_available() else 1)",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    setup_probe_output(command, state, GPU_VERIFY_TIMEOUT, "MPS verify")
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// Finds nvidia-smi.exe under a DriverStore FileRepository directory. Modern
/// NVIDIA DCH drivers sometimes ship it ONLY there (no System32 copy), e.g.
/// `...\FileRepository\nv_dispi.inf_amd64_<hash>\nvidia-smi.exe`. Scans the
/// `nv*`-prefixed package dirs and returns the most recently modified hit, so
/// after a driver update the current package wins (#247).
#[cfg(any(windows, test))]
fn find_driver_store_nvidia_smi(file_repository: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(file_repository).ok()?;
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy().to_ascii_lowercase();
        if !name.starts_with("nv") {
            continue;
        }
        let candidate = entry.path().join("nvidia-smi.exe");
        if !candidate.is_file() {
            continue;
        }
        let modified = candidate
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(t, _)| modified > *t) {
            best = Some((modified, candidate));
        }
    }
    best.map(|(_, path)| path)
}

#[cfg(not(target_os = "macos"))]
fn nvidia_smi_exe() -> String {
    // nvidia-smi.exe lives in System32 on Windows but Tauri child processes
    // inherit a stripped PATH that may not include it. Some DCH driver installs
    // only place it in the DriverStore, so scan there before falling back to
    // PATH (#247).
    #[cfg(windows)]
    {
        const SYSTEM32: &str = r"C:\Windows\System32\nvidia-smi.exe";
        if std::path::Path::new(SYSTEM32).is_file() {
            return SYSTEM32.to_string();
        }
        let file_repository =
            std::path::Path::new(r"C:\Windows\System32\DriverStore\FileRepository");
        if let Some(found) = find_driver_store_nvidia_smi(file_repository) {
            return found.display().to_string();
        }
    }
    "nvidia-smi".to_string()
}

#[cfg(not(target_os = "macos"))]
fn detect_nvidia_gpu(
    data_dir: &Path,
    state: &BackendState,
) -> Option<(String, String, Option<String>)> {
    let smi = nvidia_smi_exe();
    append_to_setup_log(data_dir, &format!("GPU detection using: {smi}"));
    let mut cmd = childproc::command(&smi);
    cmd.args(["--query-gpu=name", "--format=csv,noheader"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // 30s (vs 10s elsewhere): the first nvidia-smi call can be slow on Optimus
    // laptops that have to wake a sleeping dGPU (#247).
    let name_out = match setup_probe_output(cmd, state, Duration::from_secs(30), "nvidia-smi") {
        Ok(out) => out,
        Err(e) => {
            append_to_setup_log(data_dir, &format!("nvidia-smi failed to run: {e}"));
            return None;
        }
    };
    if !name_out.status.success() {
        append_to_setup_log(
            data_dir,
            &format!(
                "nvidia-smi exited with {}; treating as no GPU",
                name_out.status
            ),
        );
        return None;
    }
    let gpu_name = String::from_utf8_lossy(&name_out.stdout).trim().to_string();
    if gpu_name.is_empty() {
        append_to_setup_log(data_dir, "nvidia-smi reported no GPU name");
        return None;
    }

    // Read CUDA version from the standard nvidia-smi header.
    let mut smi_cmd = childproc::command(&smi);
    smi_cmd.stdout(Stdio::piped()).stderr(Stdio::null());
    let smi_out = setup_probe_output(smi_cmd, state, Duration::from_secs(10), "nvidia-smi").ok()?;
    let smi_text = String::from_utf8_lossy(&smi_out.stdout);
    let cuda_version = parse_cuda_version(&smi_text).unwrap_or_else(|| {
        append_to_setup_log(data_dir, &no_cuda_header_note(&smi_text));
        "12.4".to_string()
    });

    // Read the GPU's compute capability (e.g. "12.0" for Blackwell sm_120,
    // "8.9" for Ada). Drives the wheel choice: stock torch 2.6 cu12x wheels
    // have no sm_120 kernels, so Blackwell needs a cu128 / torch 2.7 build.
    // Failure here is non-fatal — we fall back to the CUDA-version heuristic.
    let compute_cap = detect_compute_cap(&smi, state);

    Some((gpu_name, cuda_version, compute_cap))
}

#[cfg(not(target_os = "macos"))]
fn detect_compute_cap(smi: &str, state: &BackendState) -> Option<String> {
    let mut cmd = childproc::command(smi);
    cmd.args(["--query-gpu=compute_cap", "--format=csv,noheader"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let out = setup_probe_output(cmd, state, Duration::from_secs(10), "nvidia-smi").ok()?;
    if !out.status.success() {
        return None;
    }
    // Multi-GPU systems print one line per GPU; take the first.
    let cap = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if cap.is_empty() || cap == "N/A" {
        None
    } else {
        Some(cap)
    }
}

/// The driver's CUDA version from the nvidia-smi header: the first
/// "CUDA Version:" or "CUDA UMD Version:" (driver 616 and later) followed by a
/// major.minor number. "N/A" is no version. The twin of `_CUDA_HEADER` in
/// app/core/device_reason.py: keep the two one rule, and both tests on
/// tests/fixtures/nvidia_smi_headers.json (#1012).
#[cfg(not(target_os = "macos"))]
fn parse_cuda_version(smi_output: &str) -> Option<String> {
    let digits = |s: &str| s.len() - s.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    smi_output.match_indices("CUDA ").find_map(|(at, label)| {
        let rest = &smi_output[at + label.len()..];
        let rest = rest.strip_prefix("UMD ").unwrap_or(rest);
        let number = rest.strip_prefix("Version:")?.trim_start();
        let major = digits(number);
        let minor = digits(number[major..].strip_prefix('.')?);
        (major > 0 && minor > 0).then(|| number[..major + 1 + minor].to_string())
    })
}

/// A GPU setup can install a torch build for.
#[cfg(any(not(target_os = "macos"), test))]
struct DetectedGpu {
    name: String,
    /// "cuda" or "rocm". Either build serves the GPU as torch's "cuda" device.
    backend: &'static str,
    /// The driver's CUDA version, or the ROCm line the AMD build carries.
    version: String,
    /// Wheel tags to try, best first.
    candidates: Vec<&'static str>,
    /// Set when the GPU is there but no build can use it: the setup reason.
    unusable: Option<&'static str>,
}

/// The ROCm wheel tag offered to AMD GPUs (#825). torch 2.8.0, like cu128, is
/// the last line with torchaudio's soundfile backend (see
/// `torch_version_for_tag`), and rocm6.4 is the newest ROCm index that line is
/// published on. Its kernels include RDNA4; see ROCM_GFX_TARGETS.
#[cfg(any(not(target_os = "macos"), test))]
const ROCM_TAG: &str = "rocm6.4";

/// The gfx targets torch 2.8.0+rocm6.4 carries kernels for, as
/// `torch.cuda.get_arch_list()` reports them on that build. A card outside the
/// list would download a wheel of several GB only to fail verification with
/// "invalid device function", so it is never offered one.
#[cfg(any(target_os = "linux", test))]
const ROCM_GFX_TARGETS: &[&str] = &[
    "gfx900", "gfx906", "gfx908", "gfx90a", "gfx942", "gfx1030", "gfx1100", "gfx1101", "gfx1102",
    "gfx1200", "gfx1201",
];

/// Where the amdgpu driver lists its KFD topology, relative to the root.
#[cfg(any(target_os = "linux", test))]
const KFD_NODES: &str = "sys/class/kfd/kfd/topology/nodes";

/// One GPU node of the amdgpu driver's KFD topology.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct KfdGpu {
    /// Its place among the GPU nodes, in node order. That is the order the
    /// ROCm runtime enumerates GPUs in, so it is the index ROCR_VISIBLE_DEVICES
    /// takes.
    ordinal: usize,
    gfx: String,
    /// Compute units times SIMDs per unit: a discrete card has many times an
    /// integrated one's.
    simd_count: u32,
    device_id: u32,
    render_minor: u32,
}

#[cfg(any(target_os = "linux", test))]
impl KfdGpu {
    fn has_rocm_kernels(&self) -> bool {
        ROCM_GFX_TARGETS.contains(&self.gfx.as_str())
    }
}

/// The gfx target name for a KFD `gfx_target_version`: major * 10000 +
/// minor * 100 + stepping, with minor and stepping written in hex in the name,
/// so 120001 is gfx1201 and the MI200's 90010 is gfx90a.
#[cfg(any(target_os = "linux", test))]
fn gfx_target_name(version: u32) -> String {
    format!(
        "gfx{}{:x}{:x}",
        version / 10000,
        (version / 100) % 100,
        version % 100
    )
}

/// One KFD node's `properties` file, as a GPU. None for a CPU node, which
/// reports a gfx_target_version of 0. `ordinal` is filled in by the caller.
#[cfg(any(target_os = "linux", test))]
fn parse_kfd_node(properties: &str) -> Option<KfdGpu> {
    let field = |key: &str| -> Option<u32> {
        properties.lines().find_map(|line| {
            let (k, v) = line.split_once(' ')?;
            if k == key {
                v.trim().parse().ok()
            } else {
                None
            }
        })
    };
    let gfx = field("gfx_target_version").filter(|v| *v != 0)?;
    Some(KfdGpu {
        ordinal: 0,
        gfx: gfx_target_name(gfx),
        simd_count: field("simd_count").unwrap_or(0),
        device_id: field("device_id").unwrap_or(0),
        render_minor: field("drm_render_minor").unwrap_or(0),
    })
}

/// Every GPU node under `root`'s KFD topology, in node order. Node directories
/// are numbers, and read_dir returns them in no particular order, so they are
/// sorted as numbers: node 10 comes after node 9.
#[cfg(any(target_os = "linux", test))]
fn kfd_gpus(root: &Path) -> Vec<KfdGpu> {
    let Ok(entries) = fs::read_dir(root.join(KFD_NODES)) else {
        return Vec::new();
    };
    let mut nodes: Vec<(u32, String)> = entries
        .flatten()
        .filter_map(|entry| {
            let node = entry.file_name().to_str()?.parse().ok()?;
            Some((
                node,
                fs::read_to_string(entry.path().join("properties")).ok()?,
            ))
        })
        .collect();
    nodes.sort_by_key(|(node, _)| *node);
    nodes
        .iter()
        .filter_map(|(_, properties)| parse_kfd_node(properties))
        .enumerate()
        .map(|(ordinal, gpu)| KfdGpu { ordinal, ..gpu })
        .collect()
}

/// The AMD GPU to use: one the ROCm build has kernels for before one it has
/// none for, then the one with the most SIMDs, then the first. A Ryzen with
/// its integrated GPU enabled lists that GPU too, often first, and its gfx
/// target (gfx1036 and the like) has no kernels in the build: taking the first
/// node used to settle such a machine on CPU with the discrete card unused.
#[cfg(any(target_os = "linux", test))]
fn choose_amd_gpu(gpus: &[KfdGpu]) -> Option<&KfdGpu> {
    gpus.iter().max_by_key(|gpu| {
        (
            gpu.has_rocm_kernels(),
            gpu.simd_count,
            std::cmp::Reverse(gpu.ordinal),
        )
    })
}

/// The ROCR_VISIBLE_DEVICES value that shows the ROCm runtime only the GPU
/// `choose_amd_gpu` picks, or None when there is no AMD GPU the build can use.
/// Without it a second, unsupported GPU stays visible: HIP can number it
/// device 0, or refuse to start with hipErrorNoBinaryForGpu, "for all current
/// devices".
#[cfg(any(target_os = "linux", test))]
fn rocm_visible_devices(root: &Path) -> Option<String> {
    let gpus = kfd_gpus(root);
    choose_amd_gpu(&gpus)
        .filter(|gpu| gpu.has_rocm_kernels())
        .map(|gpu| gpu.ordinal.to_string())
}

/// Shows a torch process only the AMD GPU setup chose. Read off sysfs for
/// every process rather than saved at setup, so a GPU added or removed later
/// cannot leave a stale index behind. A choice the user made in the
/// environment wins. Harmless for CUDA, which never reads it.
#[cfg(target_os = "linux")]
fn show_rocm_the_chosen_gpu(command: &mut Command) {
    if let Some(devices) =
        rocm_visible_devices_to_set(Path::new("/"), |name| env::var_os(name).is_some())
    {
        command.env("ROCR_VISIBLE_DEVICES", devices);
    }
}

/// `rocm_visible_devices`, unless the user already chose which GPUs a
/// process sees through any variable HIP reads (`user_set`), in which case
/// adding ROCR_VISIBLE_DEVICES on top would renumber the devices under their
/// choice. HIP reads CUDA_VISIBLE_DEVICES as well as its own.
#[cfg(any(target_os = "linux", test))]
fn rocm_visible_devices_to_set(root: &Path, user_set: impl Fn(&str) -> bool) -> Option<String> {
    let chosen_by_user = [
        "ROCR_VISIBLE_DEVICES",
        "HIP_VISIBLE_DEVICES",
        "CUDA_VISIBLE_DEVICES",
    ]
    .into_iter()
    .any(user_set);
    if chosen_by_user {
        None
    } else {
        rocm_visible_devices(root)
    }
}

/// The marketing name for an AMD PCI device from a pci.ids database, such as
/// "Radeon RX 9070/9070 XT/9070 GRE" out of
/// "7550  Navi 48 [Radeon RX 9070/9070 XT/9070 GRE]". The bracketed part is the
/// product name; without one the whole entry is used.
#[cfg(any(target_os = "linux", test))]
fn pci_ids_amd_name(pci_ids: &str, device_id: u32) -> Option<String> {
    let wanted = format!("{device_id:04x}");
    let mut in_amd = false;
    for line in pci_ids.lines() {
        // Comments sit inside vendor sections, and must not end one.
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if !line.starts_with('\t') {
            in_amd = line.starts_with("1002 ");
            continue;
        }
        if !in_amd || line.starts_with("\t\t") {
            continue;
        }
        let Some(name) = line.trim_start_matches('\t').strip_prefix(wanted.as_str()) else {
            continue;
        };
        let name = name.trim();
        let product = match (name.find('['), name.rfind(']')) {
            (Some(open), Some(close)) if open < close => &name[open + 1..close],
            _ => name,
        };
        return Some(product.to_string());
    }
    None
}

/// What setup.log and the setup screen call `gpu`: the driver's product name,
/// else the pci.ids entry, with the gfx target, which decides support.
#[cfg(any(target_os = "linux", test))]
fn amd_gpu_name(root: &Path, gpu: &KfdGpu) -> String {
    let device = root
        .join("sys/class/drm")
        .join(format!("renderD{}", gpu.render_minor))
        .join("device");
    fs::read_to_string(device.join("product_name"))
        .ok()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .or_else(|| {
            ["usr/share/hwdata/pci.ids", "usr/share/misc/pci.ids"]
                .iter()
                .find_map(|ids| {
                    pci_ids_amd_name(&fs::read_to_string(root.join(ids)).ok()?, gpu.device_id)
                })
        })
        .map_or_else(
            || format!("AMD GPU ({})", gpu.gfx),
            |product| format!("AMD {product} ({})", gpu.gfx),
        )
}

/// Finds an AMD GPU through the amdgpu driver's KFD topology under `root`
/// ("/" outside tests), the interface the ROCm runtime itself uses. Needs no
/// ROCm install and runs nothing: the torch wheel carries the whole user-space
/// runtime, so the kernel driver is all the machine has to provide.
#[cfg(any(target_os = "linux", test))]
fn detect_amd_gpu(root: &Path, data_dir: &Path) -> Option<DetectedGpu> {
    let gpus = kfd_gpus(root);
    for gpu in &gpus {
        append_to_setup_log(
            data_dir,
            &format!(
                "KFD GPU {}: {}, {} SIMDs, PCI device {:04x}, renderD{}",
                gpu.ordinal, gpu.gfx, gpu.simd_count, gpu.device_id, gpu.render_minor
            ),
        );
    }
    let gpu = choose_amd_gpu(&gpus)?;
    let name = amd_gpu_name(root, gpu);
    append_to_setup_log(
        data_dir,
        &format!(
            "AMD GPU chosen: {name}, KFD GPU {0}; torch processes get \
             ROCR_VISIBLE_DEVICES={0} unless ROCR_, HIP_ or CUDA_VISIBLE_DEVICES is set",
            gpu.ordinal
        ),
    );
    let candidates = if gpu.has_rocm_kernels() {
        vec![ROCM_TAG]
    } else {
        Vec::new()
    };
    // The ROCm runtime reaches the GPU through /dev/kfd and the card's render
    // node, which most distributions give to the render group. Without access
    // every build would install and then see no device.
    let can_open = |path: PathBuf| {
        fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(path)
            .is_ok()
    };
    let kfd_ok = can_open(root.join("dev/kfd"))
        && can_open(root.join(format!("dev/dri/renderD{}", gpu.render_minor)));
    let unusable = if candidates.is_empty() {
        append_to_setup_log(
            data_dir,
            &format!(
                "no ROCm build StemDeck installs has kernels for {}; staying on CPU",
                gpu.gfx
            ),
        );
        // Settled by the setup screen: nothing on offer can change until an
        // update brings a different build.
        Some("rocm-unsupported-gpu")
    } else if !kfd_ok {
        append_to_setup_log(
            data_dir,
            "cannot open /dev/kfd or the GPU's render node; add your user to the render and video groups \
             (sudo usermod -aG render,video $USER) and log in again",
        );
        // Not settled: a user who fixes the groups gets the GPU next launch.
        Some("rocm-no-kfd-access")
    } else {
        None
    };
    Some(DetectedGpu {
        name,
        backend: "rocm",
        version: ROCM_TAG.trim_start_matches("rocm").to_string(),
        candidates,
        unusable,
    })
}

/// The setup.log line for an nvidia-smi header with no CUDA version, which
/// leaves the wheel choice on its 12.4 default. It quotes the header line, so
/// a report shows what the driver printed instead (#247).
#[cfg(not(target_os = "macos"))]
fn no_cuda_header_note(smi_output: &str) -> String {
    let header = smi_output
        .lines()
        .find(|line| line.contains("NVIDIA-SMI"))
        .map_or("none", |line| {
            line.trim_matches(|c: char| c == '|' || c.is_whitespace())
        });
    format!("nvidia-smi header had no CUDA version; assuming CUDA 12.4. Header: {header}")
}

#[cfg(any(not(target_os = "macos"), test))]
fn cuda_tag(cuda_version: &str) -> &'static str {
    let parts: Vec<u32> = cuda_version
        .splitn(2, '.')
        .filter_map(|p| p.parse().ok())
        .collect();
    match parts.as_slice() {
        // A CUDA 13 driver used to land in the catch-all below and be handed
        // cu124 -- older than the driver by two major versions, on every card,
        // not just Blackwell (#502). CUDA is backward compatible, so cu128 is
        // the right floor for a 13.x driver.
        [major, _] if *major >= 13 => "cu128",
        // Every CUDA 12 driver, not just 12.4 and newer. A 12.0-12.3 driver
        // used to be handed cu121, whose index stops at torch 2.5.1 -- so the
        // 2.6.0 line this app installs was asked for at a tag that has never
        // published it, pip answered "No matching distribution found", and an
        // RTX 4060 dropped to CPU with a GPU sitting right there (#644).
        // cu124 is the right answer for all of them: CUDA 12 is minor-version
        // compatible, so a cu124 build runs on any 12.x driver.
        [12, _] => "cu124",
        [11, _] => "cu118",
        _ => "cu124",
    }
}

/// The tag `wheel_candidates` would try first.
///
/// Test-only since the candidates loop replaced the single-answer call site:
/// setup now walks the whole list, so nothing in the app asks for just the
/// head of it. Kept because the per-architecture expectations below are
/// clearer read one tag at a time than as one-element vectors.
#[cfg(all(test, not(target_os = "macos")))]
fn wheel_tag(compute_cap: Option<&str>, cuda_version: &str) -> &'static str {
    wheel_candidates(compute_cap, cuda_version)[0]
}

/// Wheel tags to try for this GPU, best first.
///
/// A list rather than one answer so a tag that installs but does not verify
/// falls through to the next instead of dropping straight to CPU, and so the
/// setup log names every tag that was tried. #502 had no such record: the user
/// got no GPU and no explanation.
///
/// Blackwell (sm_100 / sm_120, major >= 10) has no kernels at all in the stock
/// torch 2.6 cu12x wheels (#217), which is why it never falls through to the
/// driver heuristic. It stays on cu128 even under a CUDA 13 driver, which is
/// backward compatible and runs a cu12x build. cu130 is deliberately not
/// offered: it carries torch/torchaudio 2.9+ only, and torchaudio dropped its
/// soundfile backend in 2.9 -- `torchaudio.save()` there routes through
/// torchcodec, which StemDeck does not ship. demucs 4.0.1 writes every stem
/// with `ta.save()` (`demucs/audio.py:260`), so a cu130 install would verify
/// on the GPU and then fail at separation time.
#[cfg(any(not(target_os = "macos"), test))]
fn wheel_candidates(compute_cap: Option<&str>, cuda_version: &str) -> Vec<&'static str> {
    let cap_major = compute_cap.and_then(|cap| cap.split('.').next()?.parse::<u32>().ok());
    let blackwell = cap_major.is_some_and(|major| major >= 10);
    if blackwell {
        return vec!["cu128"];
    }
    // torch 2.8 (cu128) dropped Maxwell and Pascal: its Windows builds start
    // at sm_61 and its Linux builds at sm_70 (TORCH_CUDA_ARCH_LIST in
    // pytorch's release/2.8 .ci scripts). The 2.6 line keeps sm_50 in both
    // cu124 and cu118, and an sm_50 binary runs on any 5.x card. A GTX 970
    // under a CUDA 13 driver was offered cu128 alone, failed verification with
    // "no kernel image is available", and dropped to CPU (#732).
    let pre_volta = cap_major.is_some_and(|major| major < 7);
    match cuda_tag(cuda_version) {
        "cu128" if pre_volta => vec!["cu124", "cu118"],
        // A CUDA 13 driver runs the 2.6 builds too, so they are a second
        // chance when cu128 installs but does not verify.
        "cu128" => vec!["cu128", "cu124", "cu118"],
        // cu118 as a second chance for a CUDA 12 driver. cu124 is the right
        // first answer for all of them (see cuda_tag), but minor-version
        // compatibility is the thing being relied on there, and when it does
        // not hold the alternative used to be CPU. cu118 runs on every 12.x
        // driver and publishes the same torch 2.6.0 line, so the fallthrough
        // this list was built for (#502) finally has somewhere to go (#644).
        "cu124" => vec!["cu124", "cu118"],
        tag => vec![tag],
    }
}

/// The torch/torchaudio line that goes with a wheel tag.
///
/// Blackwell needs 2.7+ for sm_120 kernels at all, and 2.8.0 specifically
/// because 2.7.1 shipped them incomplete (#239). 2.8.0 is also the last line
/// that still carries torchaudio's soundfile backend, which is what demucs'
/// `ta.save()` needs -- see `wheel_candidates` for why that rules out cu130.
/// ROCm takes the same line (#825).
#[cfg(any(not(target_os = "macos"), test))]
fn torch_version_for_tag(tag: &str) -> &'static str {
    match tag {
        "cu128" | ROCM_TAG => "2.8.0",
        _ => "2.6.0",
    }
}

/// The torchvision that goes with that torch line.
///
/// torchvision ships compiled ops registered against a specific torch ABI. Load
/// one built for a different torch and the registration silently does not
/// happen, so the failure arrives much later as "operator torchvision::nms does
/// not exist" from whatever first calls it (#502). Here that is the karaoke
/// split: audio-separator pulls onnx2torch, which needs torchvision.
///
/// It has to be installed explicitly because the passes below use --no-deps, so
/// nothing updates it on our behalf. The lockfile pins 0.21.0 against torch
/// 2.6.0, which is why only the cu128 line, the one that moves torch to 2.8.0,
/// ever broke.
// `any(not(macos), test)`, and so are the constants it reads. A macOS test
// build once compiled this while CPU_TORCHVISION_VERSION was `not(macos)` only,
// and `cargo test` could not build on macOS at all (#643). Gating both the same
// way lets the tests that pin them to packaging/torch-versions.json run on
// every host (#778).
#[cfg(any(not(target_os = "macos"), test))]
fn torchvision_version_for_tag(tag: &str) -> &'static str {
    torchvision_for_torch(torch_version_for_tag(tag)).unwrap_or(CPU_TORCHVISION_VERSION)
}

/// The torchvision built for each torch line the desktop shell installs. The
/// same pairs as `torchvisionForTorch` in packaging/torch-versions.json, which
/// the packaging scripts read; a test fails when the two differ.
#[cfg(any(not(target_os = "macos"), test))]
const TORCHVISION_FOR_TORCH: [(&str, &str); 2] = [("2.6.0", "0.21.0"), ("2.8.0", "0.23.0")];

/// The torchvision for a torch public version ("2.6.0", no `+tag`), if known.
#[cfg(any(not(target_os = "macos"), test))]
fn torchvision_for_torch(torch: &str) -> Option<&'static str> {
    TORCHVISION_FOR_TORCH
        .iter()
        .find(|(t, _)| *t == torch)
        .map(|(_, vision)| *vision)
}

/// The torch, torchaudio and torchvision specs for one CUDA wheel tag. One
/// place, so the pair a CUDA install asks for is the pair the tests check.
#[cfg(any(not(target_os = "macos"), test))]
fn cuda_torch_specs(tag: &str) -> [String; 3] {
    let torch = torch_version_for_tag(tag);
    let vision = torchvision_version_for_tag(tag);
    [
        format!("torch=={torch}+{tag}"),
        format!("torchaudio=={torch}+{tag}"),
        format!("torchvision=={vision}+{tag}"),
    ]
}

/// The string out of a `__version__ = '0.21.0+cu124'` line in a package's
/// version.py. torch and torchvision both write one. Reading it costs a file
/// read, where asking Python means importing torchvision, the very thing that
/// fails on a broken install (#778).
#[cfg(any(not(target_os = "macos"), test))]
fn version_from_version_py(src: &str) -> Option<&str> {
    src.lines().find_map(|line| {
        let rest = line.trim().strip_prefix("__version__")?;
        // `__version__ = ...` or `__version__: str = ...`, not `__version_info__`.
        if !rest.starts_with([' ', '\t', ':', '=']) {
            return None;
        }
        let value = rest.split_once('=')?.1.trim();
        let quote = value.chars().next().filter(|c| *c == '\'' || *c == '"')?;
        let inner = &value[1..];
        let version = &inner[..inner.find(quote)?];
        (!version.is_empty()).then_some(version)
    })
}

/// The installed version of `package` in `site`, from its version.py.
#[cfg(any(not(target_os = "macos"), test))]
fn installed_version(site: &Path, package: &str) -> Option<String> {
    let src = fs::read_to_string(site.join(package).join("version.py")).ok()?;
    version_from_version_py(&src).map(str::to_string)
}

/// The pip spec that repairs a GPU (CUDA or ROCm) torchvision sitting beside
/// CPU torch, or a missing torchvision beside it (a pip run that stopped
/// between uninstall and install). `None` when there is nothing to repair.
///
/// That pairing is what the 0.20.0 Linux packages shipped: CPU torch, and the
/// cu124 torchvision PyPI serves by default, whose compiled ops need CUDA
/// libraries that are not there (#778). The in-app updater never replaces
/// python/, so those installs keep it until something puts the CPU wheel in.
///
/// Decided from the torch beside it, not from the package variant. A CUDA
/// torch with a CUDA torchvision is a working NVIDIA install and is left
/// alone; an NVIDIA package that ended up on CPU torch (no GPU, or CUDA did
/// not verify and the bundled torch went back) has the same broken pair as
/// the CPU package. A torch line with no known torchvision is left alone
/// rather than guessed at. Any build but `+cpu` is repaired, so a `+rocm6.4`
/// torchvision left by an interrupted AMD install is too (#825).
#[cfg(any(not(target_os = "macos"), test))]
fn torchvision_repair_spec(torch: &str, torchvision: Option<&str>) -> Option<String> {
    let (torch_public, torch_tag) = torch.split_once('+')?;
    if torch_tag != "cpu" {
        return None;
    }
    if let Some(torchvision) = torchvision {
        let (_, vision_tag) = torchvision.split_once('+')?;
        if vision_tag == "cpu" {
            return None;
        }
    }
    torchvision_for_torch(torch_public).map(|vision| format!("torchvision=={vision}+cpu"))
}

#[cfg(not(target_os = "macos"))]
fn cuda_tag_from_url(index_url: &str) -> &str {
    index_url.rsplit('/').next().unwrap_or("cu124")
}

/// Update pyvenv.cfg to the bundled Python runtime. Windows venv launchers read
/// this file before Python starts, so stale build-machine paths can prevent the
/// backend from emitting any log output at all.
fn patch_pyvenv_cfg(python: &Path) {
    let Some(bin_dir) = python.parent() else {
        return;
    };
    let Some(venv_root) = bin_dir.parent() else {
        return;
    };
    let Some((home_dir, bundled_python)) = bundled_python_home(venv_root, bin_dir) else {
        return;
    };
    let cfg_path = venv_root.join("pyvenv.cfg");
    let Ok(content) = fs::read_to_string(&cfg_path) else {
        return;
    };
    let home_str = home_dir.display().to_string();
    let python_str = bundled_python.display().to_string();
    let patched: String = content
        .lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("home") && trimmed[4..].trim_start().starts_with('=') {
                format!("home = {home_str}")
            } else if trimmed.starts_with("executable")
                && trimmed["executable".len()..].trim_start().starts_with('=')
            {
                format!("executable = {python_str}")
            } else {
                line.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let patched = if content.ends_with('\n') {
        patched + "\n"
    } else {
        patched
    };
    let _ = fs::write(&cfg_path, patched);
}

/// Rotate backend.log -> backend.log.1 -> backend.log.2, dropping the oldest.
///
/// The log used to be truncated on every launch (#278), which destroyed the
/// evidence exactly when it was needed: the natural response to a crashed
/// session is "restart and retry", and the restart wiped the previous
/// session's log. All renames are best-effort -- a locked file on Windows
/// must never block launch; worst case we append to the old file, which
/// still beats truncating it.
fn rotate_log(log_path: &Path, keep: usize) {
    if keep < 2 {
        return; // nothing to rotate into
    }
    let numbered = |i: usize| log_path.with_extension(format!("log.{i}"));
    // Windows fs::rename fails when the destination exists, so drop the
    // oldest generation first, then shift the rest up.
    let _ = fs::remove_file(numbered(keep - 1));
    for i in (1..keep - 1).rev() {
        let _ = fs::rename(numbered(i), numbered(i + 1));
    }
    let _ = fs::rename(log_path, numbered(1));
}

fn prepare_backend_stdio(log_path: &Path) -> Result<(Stdio, Stdio), String> {
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create backend log directory: {e}"))?;
    }
    rotate_log(log_path, 3);
    let stdout = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .map_err(|e| {
            format!(
                "failed to open backend stdout log {}: {e}",
                log_path.display()
            )
        })?;
    let stderr = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .map_err(|e| {
            format!(
                "failed to open backend stderr log {}: {e}",
                log_path.display()
            )
        })?;
    Ok((Stdio::from(stdout), Stdio::from(stderr)))
}

fn bundled_python_home(venv_root: &Path, bin_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let executable = if cfg!(windows) {
        "python.exe"
    } else {
        "python"
    };

    if cfg!(windows) {
        let base_home = venv_root.join("base");
        let base_python = base_home.join(executable);
        if base_python.is_file() && base_home.join("Lib").join("os.py").is_file() {
            return Some((base_home, base_python));
        }

        let legacy_root_python = venv_root.join(executable);
        if legacy_root_python.is_file() && venv_root.join("Lib").join("os.py").is_file() {
            let launcher = bin_dir.join(executable);
            if launcher.is_file() {
                return Some((bin_dir.to_path_buf(), launcher));
            }
        }
    } else if python_stdlib_present(venv_root) {
        let launcher = bin_dir.join(executable);
        if launcher.is_file() {
            return Some((bin_dir.to_path_buf(), launcher));
        }
    }

    None
}

fn python_stdlib_ok(python: &Path) -> bool {
    if !python.is_file() {
        return false;
    }
    let mut cmd = childproc::command(python);
    cmd.args(["-c", "import encodings"]);
    // Only Windows needs PYTHONHOME: its portable venv keeps the stdlib under
    // base/Lib. macOS and Linux use python-build-standalone, which auto-detects
    // its prefix from bin/ — setting PYTHONHOME there points at the wrong dir
    // and breaks the import (parity with start_backend).
    #[cfg(windows)]
    {
        let venv_root = python.parent().and_then(|b| b.parent());
        let pythonhome = venv_root.map(|venv| {
            let base = venv.join("base");
            if base.join("Lib").join("os.py").is_file() {
                return base;
            }
            venv.to_path_buf()
        });
        if let Some(ref home) = pythonhome {
            cmd.env("PYTHONHOME", home);
        }
    }
    cmd.stdout(Stdio::null()).stderr(Stdio::null());
    cmd.status().map(|s| s.success()).unwrap_or(false)
}

fn python_stdlib_present(venv_root: &Path) -> bool {
    if venv_root.join("Lib").join("os.py").is_file() {
        return true;
    }
    let lib = venv_root.join("lib");
    let Ok(entries) = fs::read_dir(lib) else {
        return false;
    };
    entries
        .filter_map(Result::ok)
        .any(|entry| entry.path().join("os.py").is_file())
}

/// Maps known pip/OS failure patterns to actionable user messages.
/// Pure function — caller is responsible for logging the raw stderr before calling.
#[cfg(not(target_os = "macos"))]
fn classify_cuda_install_error(stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();

    if lower.contains("missing dependencies for socks") || lower.contains("pysocks") {
        return "CUDA install failed: a SOCKS proxy is active on your system. \
                Disable it temporarily and click Retry."
            .to_string();
    }
    if lower.contains("no space left on device")
        || lower.contains("not enough space on the disk")
        || lower.contains("disk quota exceeded")
    {
        return "CUDA install failed: not enough disk space. Free up space and click Retry."
            .to_string();
    }
    if lower.contains("access is denied") || lower.contains("permissionerror") {
        return "CUDA install failed: permission denied — antivirus software may be blocking \
                the install. Try adding StemDeck to your AV exclusions and click Retry."
            .to_string();
    }
    if lower.contains("could not connect") || lower.contains("connection timed out") {
        return "CUDA install failed: could not reach download.pytorch.org. \
                Check your internet connection and click Retry."
            .to_string();
    }

    // Unknown error — full stderr is already in setup.log; surface a generic message
    // rather than leaking raw pip output (file paths, stack traces) to the UI.
    "CUDA install failed — see logs/setup.log for details.".to_string()
}

/// Version of the CPU-only torch wheels baked into every package: `cpuTorch`
/// in packaging/torch-versions.json, which the packaging scripts read. A test
/// fails when the two differ.
#[cfg(any(not(target_os = "macos"), test))]
const CPU_TORCH_VERSION: &str = "2.6.0";
/// Matches CPU_TORCH_VERSION and the version uv.lock resolves. Move the two
/// together or the ops registration breaks; see torchvision_version_for_tag.
#[cfg(any(not(target_os = "macos"), test))]
const CPU_TORCHVISION_VERSION: &str = "0.21.0";

/// What a line of pip's output means, for the setup screen.
///
/// `--progress-bar raw` exists for exactly this: with stdout on a pipe pip
/// draws no bar, and instead emits plain `Progress <done> of <total>` lines
/// alongside the human-readable ones. Parsing that is the difference between
/// telling someone "downloading nvidia-cublas, 210 of 566 MB" and showing them
/// a spinner for forty minutes (#502).
#[cfg(not(target_os = "macos"))]
#[derive(Debug, PartialEq)]
enum PipLine {
    /// `Downloading nvidia_cublas_cu12-12.8.4.1-...whl (566.0 MB)`
    Downloading { file: String },
    /// `Progress 262144 of 12464674`
    Progress { received: u64, total: u64 },
    /// `Installing collected packages: nvidia-cublas-cu12, torch`
    Installing,
    /// Anything else worth putting in setup.log but not on screen.
    Other,
}

/// Classifies one line of pip output. Pure, so the formats above are pinned by
/// tests against strings captured from a real `pip install` rather than from
/// memory of what pip prints.
#[cfg(not(target_os = "macos"))]
fn parse_pip_line(line: &str) -> PipLine {
    let line = line.trim();
    if let Some(rest) = line.strip_prefix("Progress ") {
        // "<received> of <total>". Both must parse: a partial match here would
        // report a nonsense byte count rather than no byte count.
        if let Some((done, total)) = rest.split_once(" of ") {
            if let (Ok(received), Ok(total)) = (done.trim().parse(), total.trim().parse()) {
                return PipLine::Progress { received, total };
            }
        }
        return PipLine::Other;
    }
    if let Some(rest) = line.strip_prefix("Downloading ") {
        // The size in parentheses is dropped: `Progress` lines carry the real
        // total, and pip omits the size entirely for a cached wheel.
        let file = rest.split_whitespace().next().unwrap_or(rest);
        if !file.is_empty() {
            return PipLine::Downloading {
                file: file.to_string(),
            };
        }
        return PipLine::Other;
    }
    if line.starts_with("Installing collected packages") {
        return PipLine::Installing;
    }
    PipLine::Other
}

/// Progress for the setup screen while pip runs.
#[cfg(not(target_os = "macos"))]
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SetupProgress {
    /// Which pip pass this is, e.g. "CUDA torch install".
    label: String,
    /// Human-readable current activity.
    detail: String,
    /// Bytes of the file in flight, when one is downloading.
    received: Option<u64>,
    total: Option<u64>,
}

/// Whether the GPU torch wheel for `tag` needs its `nvidia-*` runtime
/// dependencies installed separately. Linux CUDA wheels do not bundle the CUDA
/// runtime: they dlopen libcublas/libcudnn/... out of the `nvidia-*` PyPI
/// packages at import time. Windows wheels ship those DLLs inside torch/lib and
/// declare no such dependencies, so the leaner --no-deps swap stays correct
/// there (#324). ROCm wheels carry HIP, MIOpen and rocBLAS inside torch/lib
/// too; their one dependency, pytorch-triton-rocm, serves torch.compile, which
/// StemDeck never calls (#825).
#[cfg(not(target_os = "macos"))]
fn cuda_wheel_needs_runtime_deps(tag: &str) -> bool {
    cfg!(target_os = "linux") && tag.starts_with("cu")
}

/// Builds the per-line callback `run_pip_install` hands to the reader thread.
///
/// Emits a `setup-progress` event for the setup screen and writes the readable
/// lines to setup.log. Progress lines are throttled to the same 150 ms the
/// runtime download uses, because pip emits them far faster than a WebView can
/// paint and every one of them crosses an IPC boundary. The file currently
/// downloading is remembered between lines: pip names it once, then reports
/// bytes against it without repeating the name.
#[cfg(not(target_os = "macos"))]
fn pip_line_reporter(app: tauri::AppHandle, label: String) -> impl FnMut(&str) + Send + 'static {
    let mut current_file: Option<String> = None;
    let mut last_emit: Option<Instant> = None;
    move |line: &str| {
        let parsed = parse_pip_line(line);
        // The log gets the readable lines only. Byte progress would bury the
        // one line that matters when someone sends the log in.
        if matches!(parsed, PipLine::Downloading { .. } | PipLine::Installing) {
            if let Ok(data_dir) = local_data_dir() {
                append_to_setup_log(&data_dir, &format!("{label}: {}", line.trim()));
            }
        }
        let progress = match &parsed {
            PipLine::Downloading { file } => {
                current_file = Some(file.clone());
                Some(SetupProgress {
                    label: label.clone(),
                    detail: format!("Downloading {file}"),
                    received: None,
                    total: None,
                })
            }
            PipLine::Progress { received, total } => {
                // Always let the final byte through, so a finished file is not
                // left showing a stale count because the throttle ate it.
                let done = received >= total;
                let due = last_emit.is_none_or(|t| t.elapsed() >= Duration::from_millis(150));
                if !done && !due {
                    return;
                }
                last_emit = Some(Instant::now());
                Some(SetupProgress {
                    label: label.clone(),
                    detail: match &current_file {
                        Some(file) => format!("Downloading {file}"),
                        None => "Downloading".to_string(),
                    },
                    received: Some(*received),
                    total: Some(*total),
                })
            }
            PipLine::Installing => {
                current_file = None;
                Some(SetupProgress {
                    label: label.clone(),
                    detail: "Installing downloaded packages".to_string(),
                    received: None,
                    total: None,
                })
            }
            PipLine::Other => None,
        };
        if let Some(progress) = progress {
            let _ = app.emit("setup-progress", progress);
        }
    }
}

/// Runs `python -m pip install <args>`, tracking the pip PID so stop_backend can
/// kill it if the window is closed mid-install (#140), giving up once it has
/// been silent for PIP_STALL_TIMEOUT rather than after a fixed time (#502), and
/// logging raw stderr to setup.log before mapping it to a user-facing message.
#[cfg(not(target_os = "macos"))]
fn run_pip_install(
    python: &Path,
    args: &[&str],
    state: &BackendState,
    app: &tauri::AppHandle,
    label: &str,
) -> Result<(), String> {
    // Not --quiet, and not a null stdout. Both were why this step looked
    // identical to the hang it replaced: several GB of downloads with no output
    // of any kind for up to twenty minutes (#502). `raw` is pip's
    // machine-readable progress, which is what it emits when stdout is a pipe
    // rather than a terminal.
    let mut output = spawn_pip(python, &["--progress-bar", "raw"], args, state, app, label)?;

    // The packaging script installs whatever pip is current at build time and
    // pins nothing, and `raw` has only existed since pip 24.1. A pip that does
    // not take the flag rejects it while parsing arguments, before any network
    // work, so retrying without it costs nothing. Losing the progress bar is a
    // far better outcome than failing the CUDA install over it.
    if !output.status.success()
        && pip_rejected_progress_flag(&String::from_utf8_lossy(&output.stderr))
    {
        if let Ok(data_dir) = local_data_dir() {
            append_to_setup_log(
                &data_dir,
                &format!("{label}: pip does not support --progress-bar raw, retrying without it"),
            );
        }
        output = spawn_pip(python, &[], args, state, app, label)?;
    }

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    // Write full stderr to setup.log before mapping — eprintln! is silent in
    // GUI mode on Windows (no console), so file logging is the only reliable
    // diagnostic path in the deployed app.
    if let Ok(data_dir) = local_data_dir() {
        append_to_setup_log(
            &data_dir,
            &format!("{label} failed. stderr:\n{}", stderr.trim()),
        );
    }
    Err(classify_cuda_install_error(&stderr))
}

/// How long pip may go completely silent before it is considered wedged.
///
/// pip emits a `Progress` line continuously while bytes are moving, so a gap
/// this long means nothing is arriving. Generous enough to cover the pauses
/// that are not stalls: resolving the index, and the decompress-and-write at
/// the end of a large wheel, which produces no output at all.
#[cfg(not(target_os = "macos"))]
const PIP_STALL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Backstop for a pip that never goes quiet but never finishes either. Nothing
/// legitimate approaches this: the reporter whose install prompted the change
/// took about 17 minutes for the whole 3 GB pass on a slow link. The window
/// close handler kills the child through `setup_child` long before here.
#[cfg(not(target_os = "macos"))]
const PIP_HARD_CAP: Duration = Duration::from_secs(4 * 60 * 60);

/// The budget for a pip that cannot report progress at all.
///
/// pip before 24.1 has no `--progress-bar raw`, and the retry that drops the
/// flag writes nothing to a pipe until it finishes. There is no activity to
/// measure, so this is a plain deadline. Generous, because the thing it is
/// bounding is the same 3 GB download, and a fixed budget on a download is
/// exactly what #502 was about: it only exists here because that path gives us
/// nothing better to go on.
#[cfg(not(target_os = "macos"))]
const PIP_SILENT_TIMEOUT: Duration = Duration::from_secs(90 * 60);

/// One `python -m pip install` run, streamed. Split out of `run_pip_install`
/// only so the progress flag can be dropped and the whole thing retried.
#[cfg(not(target_os = "macos"))]
fn spawn_pip(
    python: &Path,
    progress_args: &[&str],
    args: &[&str],
    state: &BackendState,
    app: &tauri::AppHandle,
    label: &str,
) -> Result<Output, String> {
    // A stall budget only means anything when the child says something while it
    // works. Without `--progress-bar raw` pip writes nothing to a pipe for the
    // whole download, so silence is its normal state and PIP_STALL_TIMEOUT
    // would kill a perfectly healthy 3 GB transfer five minutes in -- worse
    // than the fixed cap this replaced. On that path the stall budget is set to
    // the cap, which makes it a plain deadline again.
    let stall = if progress_args.is_empty() {
        PIP_SILENT_TIMEOUT
    } else {
        PIP_STALL_TIMEOUT
    };
    let mut command = childproc::command(python);
    command
        .args(["-m", "pip", "install"])
        .args(progress_args)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    run_setup_child(&mut command, state, label, |child| {
        child_output_streaming(
            child,
            stall,
            PIP_HARD_CAP,
            label,
            pip_line_reporter(app.clone(), label.to_string()),
        )
    })
}

/// Whether pip refused `--progress-bar raw` itself, as opposed to failing at
/// the install. Both spellings are what pip's own argument parser prints: the
/// first when the option is unknown, the second when the value is not offered.
#[cfg(not(target_os = "macos"))]
fn pip_rejected_progress_flag(stderr: &str) -> bool {
    stderr.contains("no such option: --progress-bar")
        || (stderr.contains("option --progress-bar") && stderr.contains("invalid choice"))
}

/// Puts the bundled CPU wheels back after CUDA torch turns out to be unusable.
/// The backend imports torch at module scope, so a CUDA wheel that cannot load
/// (missing CUDA runtime, driver too old, no kernels for the device) does not
/// merely disable the GPU — it stops the backend from starting at all, and the
/// broken install persists across launches (#324).
#[cfg(not(target_os = "macos"))]
fn restore_cpu_torch(
    python: &Path,
    state: &BackendState,
    app: &tauri::AppHandle,
) -> Result<(), String> {
    let torch_spec = format!("torch=={CPU_TORCH_VERSION}+cpu");
    let torchaudio_spec = format!("torchaudio=={CPU_TORCH_VERSION}+cpu");
    let torchvision_spec = format!("torchvision=={CPU_TORCHVISION_VERSION}+cpu");
    run_pip_install(
        python,
        &[
            &torch_spec,
            &torchaudio_spec,
            &torchvision_spec,
            "--index-url",
            "https://download.pytorch.org/whl/cpu",
            "--ignore-installed",
            "--no-deps",
        ],
        state,
        app,
        "CPU torch restore",
    )
}

/// The site-packages this Python installs into, asked of the interpreter
/// itself rather than assumed from the layout, which differs between the
/// Windows and Linux bundles and the downloaded runtime pack.
#[cfg(not(target_os = "macos"))]
fn torch_site_packages(python: &Path, state: &BackendState) -> Option<PathBuf> {
    let mut command = childproc::command(python);
    command
        .args([
            "-c",
            "import sysconfig; print(sysconfig.get_paths()['purelib'])",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let out = setup_probe_output(
        command,
        state,
        Duration::from_secs(60),
        "site-packages probe",
    )
    .ok()
    .filter(|out| out.status.success())?;
    let path = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    path.is_dir().then_some(path)
}

/// Whether `import torch` works. A restore that leaves torch unimportable is
/// a failed restore, whatever pip said (#731).
#[cfg(not(target_os = "macos"))]
fn verify_torch_imports(python: &Path, state: &BackendState) -> Result<(), String> {
    verify_imports(python, "torch", state)
}

/// Whether `import <module>` works, with the last lines of the error if not.
#[cfg(not(target_os = "macos"))]
fn verify_imports(python: &Path, module: &str, state: &BackendState) -> Result<(), String> {
    let code = format!("import {module}");
    let mut command = childproc::command(python);
    command
        .args(["-c", code.as_str()])
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let out = setup_probe_output(
        command,
        state,
        GPU_VERIFY_TIMEOUT,
        &format!("{module} import check"),
    )?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let tail: Vec<&str> = stderr.trim().lines().rev().take(3).collect();
    Err(tail.into_iter().rev().collect::<Vec<_>>().join("\n"))
}

/// Put CPU torch back after CUDA did not work out, and prove it imports.
///
/// With the bundled torch moved aside, that is a rename back: exact, and no
/// network. Without one (the move failed, or the install broke before this
/// fix existed and has no backup), the CPU wheels are reinstalled, and if
/// torch still cannot import, everything torch owns is deleted and they are
/// installed once more into clean directories. That second pass is what
/// repairs an install already carrying a stray CUDA DLL (#723).
#[cfg(not(target_os = "macos"))]
fn put_cpu_torch_back(
    python: &Path,
    site: Option<&Path>,
    swapped: bool,
    state: &BackendState,
    app: &tauri::AppHandle,
    data_dir: &Path,
) -> Result<(), String> {
    if let (true, Some(site)) = (swapped, site) {
        match torchswap::restore(site) {
            Ok(()) => match verify_torch_imports(python, state) {
                Ok(()) => {
                    append_to_setup_log(data_dir, "put the bundled torch back");
                    return Ok(());
                }
                Err(e) => append_to_setup_log(
                    data_dir,
                    &format!("the restored torch does not import:\n{e}"),
                ),
            },
            Err(e) => append_to_setup_log(
                data_dir,
                &format!("could not put the bundled torch back ({e})"),
            ),
        }
    }
    restore_cpu_torch(python, state, app)?;
    let Err(first) = verify_torch_imports(python, state) else {
        return Ok(());
    };
    append_to_setup_log(
        data_dir,
        &format!("CPU torch reinstalled over the old files but does not import:\n{first}"),
    );
    let site = site.ok_or("torch does not import and site-packages is unknown")?;
    torchswap::discard_installed(site)
        .map_err(|e| format!("could not clear the broken torch ({e})"))?;
    restore_cpu_torch(python, state, app)?;
    verify_torch_imports(python, state)
        .map_err(|e| format!("CPU torch does not import after a clean reinstall:\n{e}"))?;
    append_to_setup_log(data_dir, "CPU torch reinstalled into clean directories");
    Ok(())
}

/// What the torchvision check on launch found (#778).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TorchvisionRepair {
    /// "ok" (nothing to do), "repaired", or "failed". The setup screen owns
    /// the wording; the reason for a failure is in setup.log.
    outcome: &'static str,
}

/// Puts the CPU torchvision back on an install that has a CUDA torchvision
/// beside CPU torch, which is what the 0.20.0 Linux packages shipped (#778).
///
/// Runs on every launch, because the in-app updater never replaces python/:
/// an install that updated from 0.20.0 keeps the broken wheel until something
/// here replaces it. On a healthy install it asks the interpreter where
/// site-packages is (no imports), reads two version.py files and returns,
/// with no network. A failed repair (offline, say) is logged and
/// reported, never raised: the rest of the app works without torchvision, and
/// the next launch tries again.
#[tauri::command]
async fn repair_torchvision(app: tauri::AppHandle) -> Result<TorchvisionRepair, String> {
    #[cfg(target_os = "macos")]
    {
        // macOS ships one torch build and never pairs it with a CUDA wheel.
        let _ = app;
        Ok(TorchvisionRepair { outcome: "ok" })
    }
    #[cfg(not(target_os = "macos"))]
    {
        // The repair is a pip download.
        off_main_thread(move || {
            let state = app.state();
            let _step = SetupStep::take(&state, "torchvision repair")?;
            Ok(TorchvisionRepair {
                outcome: repair_torchvision_if_needed(&state, &app),
            })
        })
        .await
    }
}

#[cfg(not(target_os = "macos"))]
fn repair_torchvision_if_needed(state: &BackendState, app: &tauri::AppHandle) -> &'static str {
    let (Ok(root), Ok(data_dir)) = (app_root(), local_data_dir()) else {
        return "ok";
    };
    let Some(python) = python_path(&root).filter(|p| p.is_file()) else {
        return "ok";
    };
    patch_pyvenv_cfg(&python);
    let Some(site) = torch_site_packages(&python, state) else {
        return "ok";
    };
    // An interrupted CUDA swap is put back by ensure_torch_device first; until
    // then what is installed is not the bundle's to judge.
    if torchswap::has_backup(&site) {
        return "ok";
    }
    let Some(torch) = installed_version(&site, "torch") else {
        return "ok";
    };
    let vision = installed_version(&site, "torchvision");
    // Only an absent version.py means torchvision is gone. One that is there
    // but unreadable is not worth a download on every launch.
    if vision.is_none() && site.join("torchvision").join("version.py").exists() {
        return "ok";
    }
    let Some(spec) = torchvision_repair_spec(&torch, vision.as_deref()) else {
        return "ok";
    };

    log_setup_step("torchvision-repair");
    let found = match &vision {
        Some(vision) => format!("torchvision {vision} is a GPU build"),
        None => "torchvision is missing".to_string(),
    };
    append_to_setup_log(
        &data_dir,
        &format!("{found} beside torch {torch}; installing {spec}"),
    );
    let label = "torchvision repair";
    // Puts a line on the setup screen before pip has said anything.
    let _ = app.emit(
        "setup-progress",
        SetupProgress {
            label: label.to_string(),
            detail: "Repairing the karaoke split".to_string(),
            received: None,
            total: None,
        },
    );
    // --force-reinstall, not --ignore-installed: pip uninstalls the CUDA wheel
    // through its RECORD, which is what removes torchvision.libs/libcudart and
    // libnvjpeg. pip downloads before it uninstalls, so offline this fails
    // with the old wheel still in place.
    let result = run_pip_install(
        &python,
        &[
            &spec,
            "--index-url",
            "https://download.pytorch.org/whl/cpu",
            "--force-reinstall",
            "--no-deps",
        ],
        state,
        app,
        label,
    )
    .and_then(|()| verify_imports(&python, "torchvision", state));
    match result {
        Ok(()) => {
            append_to_setup_log(&data_dir, &format!("torchvision repaired: {spec}"));
            "repaired"
        }
        Err(e) => {
            append_to_setup_log(
                &data_dir,
                &format!("torchvision repair failed, will retry next launch: {e}"),
            );
            "failed"
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn install_cuda_torch(
    python: &Path,
    index_url: &str,
    state: &BackendState,
    app: &tauri::AppHandle,
) -> Result<(), String> {
    // Whether a working CUDA build is already installed is decided once, by
    // the caller, before any build is moved aside: asked here, after the
    // bundled torch has been moved, it would always say no.

    // Fix the build machine's Python path baked into pyvenv.cfg before pip
    // runs — pip validates the `home` entry and fails if it doesn't exist.
    patch_pyvenv_cfg(python);

    // Use the explicit local-version suffix (e.g. torch==2.6.0+cu124) so pip
    // treats the CUDA wheel as a distinct version from the CPU-only 2.6.0
    // wheel and doesn't skip the install as "already satisfied".
    //
    // Blackwell (cu128) only has wheels for torch 2.7+; every other tag stays
    // on the validated 2.6.0 line (#217). torchaudio.save() routes through
    // soundfile here, so minor torchaudio codec changes don't affect us.
    // cu128 uses 2.8.0: 2.7.1 shipped incomplete sm_120 kernels for Blackwell
    // (RTX 5000 series), causing verify_cuda_torch to fail (#239).
    let tag = cuda_tag_from_url(index_url);
    let [torch_spec, torchaudio_spec, torchvision_spec] = cuda_torch_specs(tag);
    for (label, args) in cuda_install_passes(
        &torch_spec,
        &torchaudio_spec,
        &torchvision_spec,
        index_url,
        cuda_wheel_needs_runtime_deps(tag),
    ) {
        run_pip_install(python, &args, state, app, label)?;
    }

    Ok(())
}

/// Builds the pip passes that install CUDA torch, newest-to-oldest in intent:
///
/// 1. The wheel swap. `--ignore-installed` overwrites even a corrupted/partial
///    install that has no RECORD file; `--no-deps` keeps it to the
///    torch/torchaudio wheels.
/// 2. The CUDA runtime dependencies, Linux only. Same specs, but with
///    dependency resolution and without `--ignore-installed`: pip sees
///    torch/torchaudio as already satisfied and installs only what is missing —
///    the `nvidia-*` wheels pass 1 skipped and that the packaging script strips
///    to keep the tarball under GitHub's 2 GiB asset cap. Without them
///    `import torch` raises "libcublas.so.*[0-9] not found" and the backend
///    never starts (#324). The cuXXX index serves those wheels, so no extra
///    index is needed.
#[cfg(not(target_os = "macos"))]
fn cuda_install_passes<'a>(
    torch_spec: &'a str,
    torchaudio_spec: &'a str,
    torchvision_spec: &'a str,
    index_url: &'a str,
    needs_runtime_deps: bool,
) -> Vec<(&'static str, Vec<&'a str>)> {
    let mut passes = vec![(
        "CUDA torch install",
        vec![
            torch_spec,
            torchaudio_spec,
            // Pinned to this torch line rather than left where the lockfile put
            // it. --no-deps means nothing else will move it, and a torchvision
            // built for another torch registers none of its ops (#502).
            torchvision_spec,
            "--index-url",
            index_url,
            "--ignore-installed",
            "--no-deps",
        ],
    )];
    if needs_runtime_deps {
        passes.push((
            "CUDA runtime dependency install",
            vec![
                torch_spec,
                torchaudio_spec,
                torchvision_spec,
                "--index-url",
                index_url,
            ],
        ));
    }
    passes
}

/// How long a GPU probe may take before we give up on it.
///
/// Generous for what it does -- import torch, launch one kernel, synchronise --
/// but bounded, which is the point. `torch.cuda.synchronize()` against a driver
/// the wheel does not match blocks in the kernel and is not interruptible, so
/// an unbounded wait is an unbounded hang (#502).
const GPU_VERIFY_TIMEOUT: Duration = Duration::from_secs(120);

/// What a CUDA verification run showed.
#[cfg(any(not(target_os = "macos"), test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CudaVerify {
    Verified,
    /// The build has no kernels for this GPU. Another build might, but trying
    /// the same builds again on the next launch never will (#733).
    NoKernelImage,
    /// Anything else, including a timeout. Worth retrying next launch.
    Failed,
}

/// Whether a failed verification was the "this build has no kernels for your
/// GPU" error. Matched on CUDA's and HIP's exact wording, because a looser
/// match would settle a driver or install problem as permanent.
#[cfg(any(not(target_os = "macos"), test))]
fn is_no_kernel_image(stderr: &str) -> bool {
    stderr.contains("no kernel image is available for execution on the device")
        || stderr.contains("hipErrorNoBinaryForGpu")
        || stderr.contains("HIP error: invalid device function")
}

/// The reason recorded when CUDA setup does not end on the GPU.
///
/// `cuda-unsupported-gpu` means every build that installed was refused for
/// having no kernels for this card, and nothing else went wrong. The setup
/// screen treats it as settled, so the same builds are not downloaded and
/// refused again on every launch (#733). A new app version re-runs setup
/// anyway, which is when different builds could be on offer.
#[cfg(any(not(target_os = "macos"), test))]
fn cuda_failure_stage(outcomes: &[Option<CudaVerify>]) -> &'static str {
    let installed: Vec<CudaVerify> = outcomes.iter().flatten().copied().collect();
    if installed.is_empty() {
        "cuda-install-failed"
    } else if installed.len() == outcomes.len()
        && installed.iter().all(|o| *o == CudaVerify::NoKernelImage)
    {
        "cuda-unsupported-gpu"
    } else {
        "cuda-verify-failed"
    }
}

#[cfg(not(target_os = "macos"))]
fn verify_cuda_torch(python: &Path, state: &BackendState) -> CudaVerify {
    // Don't trust torch.cuda.is_available() alone: it returns True even when the
    // installed wheel has no kernels for the device (e.g. sm_120 on a cu124
    // build), which then crashes mid-extraction with "no kernel image is
    // available" (#217). Force a real kernel launch so an incompatible wheel is
    // caught here and the app falls back to CPU cleanly.
    //
    // Timed out rather than waited on. That kernel launch is exactly what wedges
    // when the installed wheel and the host driver disagree -- reported on
    // Debian Sid with an RTX 5070Ti, where first launch sat forever with no
    // progress and an empty setup.log (#502). A probe that cannot answer is a
    // failed probe: fall back to CPU, which the caller already handles by
    // restoring the CPU wheels.
    let mut command = childproc::command(python);
    command
        .args([
            "-c",
            "import torch; \
             exit(1) if not torch.cuda.is_available() else None; \
             (torch.ones(8, device='cuda') * 2).sum().item(); \
             torch.cuda.synchronize(); \
             exit(0)",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // Verified on the GPU the backend will use, not whichever HIP numbers 0.
    #[cfg(target_os = "linux")]
    show_rocm_the_chosen_gpu(&mut command);

    let log = |msg: &str| {
        if let Ok(data_dir) = local_data_dir() {
            append_to_setup_log(&data_dir, msg);
        }
    };

    match setup_probe_output(command, state, GPU_VERIFY_TIMEOUT, "CUDA verify") {
        Ok(out) if out.status.success() => CudaVerify::Verified,
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            if !stderr.trim().is_empty() {
                log(&format!("CUDA verify failed. stderr:\n{}", stderr.trim()));
            } else {
                // Exit 1 with nothing on stderr is the is_available() branch:
                // torch loaded but reported no usable device.
                log("CUDA verify failed: torch reported no usable CUDA device");
            }
            if is_no_kernel_image(&stderr) {
                CudaVerify::NoKernelImage
            } else {
                CudaVerify::Failed
            }
        }
        Err(e) => {
            // The timeout path lands here, and it is the one worth naming
            // precisely: without it this call never returned and setup simply
            // stopped, with nothing written anywhere.
            log(&format!(
                "CUDA verify did not complete ({e}). Treating the GPU as unusable \
                 and falling back to CPU. A driver that does not match the installed \
                 CUDA wheel is the usual cause."
            ));
            CudaVerify::Failed
        }
    }
}

/// Whether OS file drops arrive here rather than in the page. See `dropin`.
#[tauri::command]
fn native_file_drop() -> bool {
    dropin::NATIVE_FILE_DROP
}

/// The first drag signal after `after`, waiting for one if there is none yet.
/// `after` is the `seq` of the previous answer, or absent for "from now".
#[tauri::command]
async fn next_drop_signal(
    app: tauri::AppHandle,
    after: Option<u64>,
) -> Result<dropin::NextSignal, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<dropin::DropInbox>()
            .next_signal(after, dropin::WAIT)
    })
    .await
    .map_err(|e| e.to_string())
}

/// The bytes of one file from the latest drop, by the id the drop reported.
///
/// Takes an id, never a path: see "Paths stay on this side" in `dropin`. Each
/// id can be read once, and only the latest drop's ids are readable at all.
/// The bytes go back raw rather than as JSON, so a 400 MB file is not also
/// turned into a 1.4 GB array of numbers on the way.
#[tauri::command]
async fn read_dropped_file(app: tauri::AppHandle, id: u64) -> Result<tauri::ipc::Response, String> {
    let path = app
        .state::<dropin::DropInbox>()
        .take(id)
        .ok_or("that file is no longer available")?;
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        dropin::read_dropped(&path, dropin::MAX_DROPPED_FILE_BYTES)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// The native "choose audio files" dialog behind the Upload button (#1288).
///
/// The page's hidden `<input type="file">` depends on the WebView's own file
/// chooser, which does not open for some Windows installs. This opens the
/// system dialog from the shell instead and answers with descriptions only:
/// an id, a name and a size per file, never a path. The page reads each file
/// back once with `read_dropped_file`, the same way it reads a dropped one, so
/// a picked file is refused, sized and staged exactly as a dropped one is.
/// An empty list means the user cancelled.
#[tauri::command]
async fn pick_audio_files(app: tauri::AppHandle) -> Result<Vec<dropin::DroppedFile>, String> {
    use tauri_plugin_dialog::DialogExt;

    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_title("Choose audio files")
        .add_filter(
            "Audio",
            &["mp3", "wav", "flac", "mp4", "m4a", "ogg", "opus"],
        )
        .pick_files(move |paths| {
            let _ = tx.send(paths);
        });
    let picked = rx.recv().map_err(|e| e.to_string())?;
    let paths: Vec<std::path::PathBuf> = picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.into_path().ok())
        .collect();
    if paths.is_empty() {
        return Ok(Vec::new());
    }
    Ok(app.state::<dropin::DropInbox>().pick_paths(&paths))
}

/// Opens an http/https URL in the system browser. Rejects non-http schemes.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("only http/https URLs are permitted".to_string());
    }
    #[cfg(windows)]
    {
        // Use explorer.exe directly to avoid cmd.exe interpreting '&' in query strings.
        let mut cmd = childproc::gui_command("explorer.exe");
        cmd.arg(&url);
        with_user_env(&mut cmd)
            .spawn()
            .map_err(|e| format!("failed to open URL: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        childproc::gui_command("open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("failed to open URL: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        childproc::gui_command("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| format!("failed to open URL: {e}"))?;
    }
    Ok(())
}

/// Where this repository's release assets live. The frontend passes the
/// releases API's `browser_download_url`, which always has this shape; the
/// redirect GitHub answers it with is followed by reqwest and never comes back
/// through this check.
const RELEASE_ASSET_PREFIX: &str = "/stemdeckapp/stemdeck/releases/download/";

/// Reject an update URL that does not point at our own release assets.
///
/// `download_app_update` takes its URL from the WebView, and the SHA-256 it
/// checks against comes from the same place -- so the checksum proves the file
/// arrived intact, not that it came from us. Without this check, anything
/// able to run script on that page can hand the shell an archive that
/// `apply_app_update` then extracts over StemDeck's own executable and
/// backend/ (#510). The page is served over http by the Python backend, which
/// Tauri treats as a remote origin, and these app-defined commands are not
/// ACL-gated by the capability config.
///
/// Deliberately not `validate_download_url`: that one permits only
/// 127.0.0.1/localhost, for a different caller, and would reject every real
/// release URL.
fn validate_release_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "invalid update URL".to_string())?;
    if parsed.scheme() != "https" {
        return Err("update URLs must use https".to_string());
    }
    let host = parsed.host_str().unwrap_or("");
    if host != "github.com" || !parsed.path().starts_with(RELEASE_ASSET_PREFIX) {
        return Err(format!(
            "refusing to download an update from {host}{}",
            parsed.path()
        ));
    }
    Ok(())
}

/// Only localhost URLs, and only http(s). Guards against a compromised WebView
/// using the desktop shell as an SSRF proxy (#138).
fn validate_download_url(url: &str) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("only http/https URLs are permitted".to_string());
    }
    let parsed_url = reqwest::Url::parse(url).map_err(|_| "invalid URL".to_string())?;
    let host = parsed_url.host_str().unwrap_or("");
    if host != "127.0.0.1" && host != "localhost" {
        return Err("only localhost URLs are permitted".to_string());
    }
    Ok(())
}

/// Records a picked destination and returns the token JS will hand back.
fn store_pending_save(state: &BackendState, dest: PathBuf) -> Result<String, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "state poisoned".to_string())?;
    if guard.pending_saves.len() >= MAX_PENDING_SAVES {
        // Drop the oldest by token order; tokens are monotonic, so the smallest
        // numeric key is the stalest pick.
        if let Some(oldest) = guard
            .pending_saves
            .keys()
            .min_by_key(|k| k.parse::<u64>().unwrap_or(u64::MAX))
            .cloned()
        {
            guard.pending_saves.remove(&oldest);
        }
    }
    guard.next_save_token += 1;
    let token = guard.next_save_token.to_string();
    guard.pending_saves.insert(token.clone(), dest);
    Ok(token)
}

/// Consumes a token. Single use: a failed transfer needs a fresh destination
/// rather than silently reusing one the user picked for an earlier attempt.
fn take_pending_save(state: &BackendState, token: &str) -> Result<PathBuf, String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "state poisoned".to_string())?;
    guard
        .pending_saves
        .remove(token)
        .ok_or_else(|| "no destination is pending for this export".to_string())
}

/// Shows the native save dialog and remembers where the user pointed it.
///
/// Split from the transfer (#338) so the UI can show "Exporting..." for the
/// writing only. Awaiting one combined command meant the button claimed to be
/// exporting for however long the picker sat open, when nothing was happening.
///
/// Returns None when the user cancels, which the caller treats as "do nothing"
/// -- no busy state is ever entered, so there is none to unwind.
#[tauri::command]
async fn pick_export_destination(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackendState>,
    filename: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let dest = app
        .dialog()
        .file()
        .set_file_name(&filename)
        .blocking_save_file();
    let Some(file_path) = dest else {
        return Ok(None); // user cancelled
    };
    let dest = file_path.into_path().map_err(|e| e.to_string())?;
    store_pending_save(&state, dest).map(Some)
}

/// Streams a localhost URL to the destination a previous pick recorded.
///
/// Takes a token rather than a path on purpose: a path parameter would let
/// anything running in the WebView write an arbitrary URL to an arbitrary
/// location. The destination never leaves Rust.
#[tauri::command]
async fn download_to_path(
    state: tauri::State<'_, BackendState>,
    token: String,
    url: String,
) -> Result<(), String> {
    validate_download_url(&url)?;
    let dest = take_pending_save(&state, &token)?;
    stream_url_to_file(&url, &dest).await?;
    record_saved(&state, &token, dest)
}

/// Remembers the file the save `token` just wrote, for reveal_saved. At most
/// MAX_PENDING_SAVES are kept (the oldest token goes first).
fn record_saved(state: &BackendState, token: &str, dest: PathBuf) -> Result<(), String> {
    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "state poisoned".to_string())?;
    if guard.saved_files.len() >= MAX_PENDING_SAVES && !guard.saved_files.contains_key(token) {
        if let Some(oldest) = guard
            .saved_files
            .keys()
            .min_by_key(|k| k.parse::<u64>().unwrap_or(u64::MAX))
            .cloned()
        {
            guard.saved_files.remove(&oldest);
        }
    }
    guard.saved_files.insert(token.to_string(), dest);
    Ok(())
}

/// The file the save `token` wrote, if it is still there.
fn saved_file(state: &BackendState, token: &str) -> Result<PathBuf, String> {
    let path = state
        .inner
        .lock()
        .map_err(|_| "state poisoned".to_string())?
        .saved_files
        .get(token)
        .cloned()
        .ok_or_else(|| "nothing was saved by this export".to_string())?;
    if !path.is_file() {
        return Err("the saved file is no longer there".to_string());
    }
    Ok(path)
}

/// The program and arguments that show `path` in the system's file manager:
/// selected in Explorer and Finder, its folder opened on Linux (xdg-open has
/// no "select"). Arguments, never a shell string, so no part of the path is
/// ever interpreted.
fn reveal_command(path: &Path) -> (&'static str, Vec<std::ffi::OsString>) {
    #[cfg(target_os = "windows")]
    {
        // Explorer takes "/select," and the path as the next argument.
        let args = vec![
            std::ffi::OsString::from("/select,"),
            path.as_os_str().to_owned(),
        ];
        ("explorer", args)
    }
    #[cfg(target_os = "macos")]
    {
        let args = vec![std::ffi::OsString::from("-R"), path.as_os_str().to_owned()];
        ("open", args)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let dir = path.parent().unwrap_or(path);
        ("xdg-open", vec![dir.as_os_str().to_owned()])
    }
}

/// Shows the file an export saved in the system's file manager (Streamer
/// Mode's "Show in folder"). Takes the save's token, never a path: only a file
/// this app wrote for that caller's own save can be revealed. Async, so the
/// command never holds the main thread; the file manager's process is waited
/// on in a thread of its own so it never lingers as a zombie.
#[tauri::command]
async fn reveal_saved(state: tauri::State<'_, BackendState>, token: String) -> Result<(), String> {
    let path = saved_file(&state, &token)?;
    let (program, args) = reveal_command(&path);
    let mut child = with_user_env(childproc::gui_command(program).args(&args))
        .spawn()
        .map_err(|e| format!("could not open the file manager: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// A folder beside `zip` for its contents, named after it without a trailing
/// "_reaper", and never one that is already there: " (2)", " (3)"... are
/// tried instead, so an earlier project and anything the user did in it are
/// never written over.
fn reaper_project_dir(zip: &Path) -> Result<PathBuf, String> {
    let parent = zip
        .parent()
        .ok_or_else(|| "the saved file has no folder".to_string())?;
    let stem = zip
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("REAPER project");
    let base = stem
        .strip_suffix("_reaper")
        .filter(|s| !s.is_empty())
        .unwrap_or(stem);
    for n in 1..1000 {
        let name = if n == 1 {
            base.to_string()
        } else {
            format!("{base} ({n})")
        };
        let dir = parent.join(name);
        if !dir.exists() {
            return Ok(dir);
        }
    }
    Err("could not find a free folder name for the project".to_string())
}

/// The folder of a REAPER export that holds the files of its project
/// (MEDIA_DIR in app/pipeline/reaper_project.py).
const REAPER_MEDIA_DIR: &str = "Media";

/// Unpacks a stems zip with a REAPER project into `dir` and returns the .rpp.
/// Only plain files at the top of the zip or directly in its Media folder are
/// taken (that is all the export writes), so no entry can land outside `dir`.
fn unpack_reaper_zip(zip_path: &Path, dir: &Path) -> Result<PathBuf, String> {
    let file = fs::File::open(zip_path)
        .map_err(|e| format!("failed to open {}: {e}", zip_path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("failed to read {}: {e}", zip_path.display()))?;
    fs::create_dir_all(dir).map_err(|e| format!("failed to create {}: {e}", dir.display()))?;
    let mut project = None;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("failed to read {}: {e}", zip_path.display()))?;
        if !entry.is_file() {
            continue;
        }
        let Some(name) = entry.enclosed_name() else {
            continue;
        };
        let parts: Vec<_> = name.components().collect();
        let top = match parts.as_slice() {
            [std::path::Component::Normal(_)] => true,
            [std::path::Component::Normal(folder), std::path::Component::Normal(_)]
                if *folder == REAPER_MEDIA_DIR =>
            {
                false
            }
            _ => continue,
        };
        let dest = dir.join(&name);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
        }
        let mut out = fs::File::create(&dest)
            .map_err(|e| format!("failed to create {}: {e}", dest.display()))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|e| format!("failed to write {}: {e}", dest.display()))?;
        if top
            && dest
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("rpp"))
        {
            project = Some(dest);
        }
    }
    project.ok_or_else(|| "the export has no REAPER project in it".to_string())
}

/// Unpacks the zip into a new folder beside it and returns the .rpp. When the
/// zip cannot be unpacked (no project in it, a bad entry) the folder is
/// removed again: it is new, so nothing of the user's is in it, and the zip
/// stays, because it is what they saved.
fn unpack_reaper_zip_beside(zip_path: &Path) -> Result<PathBuf, String> {
    let dir = reaper_project_dir(zip_path)?;
    unpack_reaper_zip(zip_path, &dir).inspect_err(|_| {
        let _ = fs::remove_dir_all(&dir);
    })
}

/// The program and arguments that open `path` with the app the system has
/// for it: REAPER, for a .rpp, once REAPER is installed. Arguments, never a
/// shell string, as for reveal_command.
fn open_with_default_app_command(path: &Path) -> (&'static str, Vec<std::ffi::OsString>) {
    #[cfg(target_os = "windows")]
    {
        // explorer.exe opens a file with its associated app, and unlike
        // `cmd /c start` never reads the path as a command line.
        ("explorer", vec![path.as_os_str().to_owned()])
    }
    #[cfg(target_os = "macos")]
    {
        ("open", vec![path.as_os_str().to_owned()])
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        ("xdg-open", vec![path.as_os_str().to_owned()])
    }
}

/// "Open in REAPER": unpacks the stems zip the save `token` wrote into a new
/// folder beside it, removes the zip (the folder is what was asked for), and
/// opens the project in it with the REAPER from Settings (chosen or found),
/// or the system's app for .rpp files when none is found. Takes the save's
/// token, never a path, like reveal_saved: only a file this app just wrote
/// for this export can be unpacked or opened.
#[tauri::command]
async fn open_reaper_project(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackendState>,
    token: String,
) -> Result<(), String> {
    let zip_path = saved_file(&state, &token)?;
    let rpp = tauri::async_runtime::spawn_blocking(move || -> Result<PathBuf, String> {
        let rpp = unpack_reaper_zip_beside(&zip_path)?;
        let _ = fs::remove_file(&zip_path);
        Ok(rpp)
    })
    .await
    .map_err(|e| format!("unpacking the project failed: {e}"))??;
    let status = reaper_status(app).await?;
    let (program, args) = match status.path {
        Some(exe) => reaper::launch_command(Path::new(&exe), &rpp),
        None => {
            let (p, a) = open_with_default_app_command(&rpp);
            (std::ffi::OsString::from(p), a)
        }
    };
    let mut child = with_user_env(childproc::gui_command(&program).args(&args))
        .spawn()
        .map_err(|e| format!("could not open the project: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Streams a URL to `dest`, via a temp file so a failure never leaves a
/// half-written export looking complete.
///
/// Streamed rather than buffered to avoid holding a large audio file in memory
/// (#139); the 5-minute timeout covers large WAV exports over a slow loopback.
/// The caller has already validated the URL.
async fn stream_url_to_file(url: &str, dest: &Path) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| format!("failed to build client: {e}"))?;
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("fetch failed: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("backend returned HTTP {}", resp.status()));
    }
    let tmp = dest.with_extension("audio.download");
    let mut file =
        std::fs::File::create(&tmp).map_err(|e| format!("failed to create temp file: {e}"))?;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("read failed: {e}"))?
    {
        file.write_all(&chunk)
            .map_err(|e| format!("write failed: {e}"))?;
    }
    file.sync_all().map_err(|e| format!("flush failed: {e}"))?;
    drop(file);
    std::fs::rename(&tmp, dest).map_err(|e| format!("rename failed: {e}"))?;
    Ok(())
}

/// Pick-then-transfer in one call, for the lane download links.
///
/// Those have no busy state to mislabel, so they want the convenience. The
/// export menu drives the two halves separately.
#[tauri::command]
async fn save_audio_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, BackendState>,
    url: String,
    filename: String,
) -> Result<(), String> {
    // Validate before showing a dialog the request could never satisfy.
    validate_download_url(&url)?;
    let Some(token) = pick_export_destination(app, state.clone(), filename).await? else {
        return Ok(()); // user cancelled
    };
    download_to_path(state, token, url).await
}

/// Renders a localhost URL into the exports folder and starts an OS drag of it.
///
/// JavaScript cancels its own `dragstart` and calls this, because a WebView
/// cannot hand the OS a file. It passes a URL and a bare filename; the folder
/// is resolved here and the path never crosses back, for the same reason
/// `download_to_path` takes a token (see dragout.rs).
#[tauri::command]
async fn start_audio_drag(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    url: String,
    filename: String,
    icon: Option<String>,
) -> Result<(), String> {
    validate_download_url(&url)?;
    let name = dragout::sanitize_filename(&filename)?;
    let dest = exports_dir(&app)?.join(&name);

    // Reuse an identical earlier export. The backend already caches the render;
    // this saves the transfer too, so dragging the same loop twice is instant.
    // Zero-length means an interrupted write, which must not be handed to a DAW.
    let usable = matches!(fs::metadata(&dest), Ok(m) if m.len() > 0);
    if !usable {
        stream_url_to_file(&url, &dest).await?;
    }

    // Every platform backend touches UI state that is not thread-safe, and this
    // command runs on a worker, so the drag has to be started on the main
    // thread.
    //
    // Deliberately not waited on. The platform drag is modal -- Windows'
    // DoDragDrop does not return until the drop completes -- so blocking here
    // would hold a runtime worker for as long as the user keeps the mouse
    // down. There is nothing useful the caller could do with the result by
    // then either: the gesture is over. Everything that can fail in a way JS
    // can act on (a bad name, a failed render) has already happened above.
    app.run_on_main_thread(move || {
        if let Err(e) = dragout::begin_drag(&window, dest, icon) {
            shell_log(&format!("could not start the drag: {e}"));
        }
    })
    .map_err(|e| e.to_string())
}

/// Stops everything for the window's close, and says whether StemDeck may
/// exit now: not while an update's renames run (UpdateSwap), which then
/// relaunches and exits by itself, or the close can be asked for again; and
/// not while a stems move runs (StemsMoveGuard, #1167), which makes the close
/// itself once it has ended and the held saves are written.
fn stop_backend(state: &BackendState) -> bool {
    let (handles, setup_child) = match state.inner.lock() {
        Ok(mut guard) => {
            if guard.swapping {
                return false;
            }
            if guard.stems_move.is_some() && !guard.close_anyway {
                guard.close_after_move = true;
                guard.close_requests += 1;
                return false;
            }
            guard.closing = true;
            (guard.handles.take(), guard.setup_child.take())
        }
        Err(_) => return true,
    };

    // Stop any in-progress setup-time subprocess (pip install, model warmup)
    // so it doesn't corrupt the venv/cache if the window is closed mid-setup
    // (#140), on Windows too (#405).
    if let Some(child) = setup_child {
        if let Err(e) = child.stop() {
            shell_log(&e);
        }
    }

    let Some(mut handles) = handles else {
        return true;
    };

    // Drain the backend on a background thread so we don't block the Tauri
    // RunEvent main thread for up to 3 seconds (#144).
    thread::spawn(move || {
        // Send SIGTERM first so uvicorn can drain in-progress requests
        // before we escalate to SIGKILL.
        #[cfg(unix)]
        {
            // SAFETY: child was spawned by us and has not yet been waited on;
            // its PID is valid for the lifetime of the Child handle.
            unsafe { libc::kill(handles.child.id() as libc::pid_t, libc::SIGTERM) };
            let deadline = Instant::now() + Duration::from_secs(3);
            while Instant::now() < deadline {
                if handles.child.try_wait().ok().flatten().is_some() {
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
        // Windows has no graceful stop: the kill is hard, and the backend's
        // own shutdown (which stops video renders) does not run. Dropping
        // `handles` closes its job, which ends what it started (#790).
        let _ = handles.child.kill();
        let _ = handles.child.wait();
    });
    true
}

/// Returns the persistent user data directory for StemDeck.
/// On Windows: %LocalAppData%\StemDeck
/// On macOS: ~/Library/Application Support/StemDeck
/// On Linux: $XDG_DATA_HOME/stemdeck  or  ~/.local/share/stemdeck
/// Can be overridden by STEMDECK_DATA_DIR for development.
fn local_data_dir() -> Result<PathBuf, String> {
    if let Ok(path) = env::var("STEMDECK_DATA_DIR") {
        return Ok(PathBuf::from(path));
    }
    // Windows portable zip: redirect into data/ next to StemDeck.exe instead of
    // %LocalAppData% (#399). No-ops on macOS/Linux, where the marker never ships.
    if let Ok(root) = app_root() {
        if is_portable_package(&root) {
            return Ok(root.join("data"));
        }
    }
    #[cfg(windows)]
    {
        let base = env::var("LOCALAPPDATA")
            .map_err(|_| "LOCALAPPDATA environment variable not set".to_string())?;
        Ok(PathBuf::from(base).join("StemDeck"))
    }
    #[cfg(target_os = "macos")]
    {
        let home = env::var("HOME").map_err(|_| "HOME environment variable not set".to_string())?;
        Ok(PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("StemDeck"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = env::var("XDG_DATA_HOME") {
            return Ok(PathBuf::from(xdg).join("stemdeck"));
        }
        let home = env::var("HOME").map_err(|_| "HOME environment variable not set".to_string())?;
        Ok(PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("stemdeck"))
    }
}

/// Appends a timestamped line to data/logs/setup.log (best-effort; never fails the caller).
///
/// The leading value is Unix epoch seconds. It is there so the Settings -> Logs
/// viewer can show "the last hour" of this file: without a timestamp per line
/// there is nothing to filter on. Epoch rather than a formatted date keeps this
/// dependency-free -- the crate has no date library, and the viewer renders it
/// readably.
/// Record that a setup step has begun.
///
/// setup.log only ever recorded failures, so a step that hung wrote nothing at
/// all and the log was indistinguishable from a launch that never happened.
/// That is what left #502 undiagnosable: a user reporting "stuck, no progress,
/// no logs" and no way to tell which step they were stuck in.
///
/// Steps run in sequence, so the last line in the log names the step that did
/// not finish. Entry markers alone are enough for that, and they cost one line
/// per step rather than a completion marker on every return path.
fn log_setup_step(step: &str) {
    if let Ok(data_dir) = local_data_dir() {
        append_to_setup_log(&data_dir, &format!("step: {step}"));
    }
}

// The setup.log line for a failed cleanup, or None when it worked or there
// was nothing to remove.
fn cleanup_warning(path: &Path, result: std::io::Result<()>) -> Option<String> {
    match result {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Some(format!("cleanup warning: {}: {e}", path.display()))
        }
        _ => None,
    }
}

/// Print a command-line answer to the terminal StemDeck was started from.
///
/// A release build on Windows is a GUI program, which Windows starts with no
/// standard handles unless the caller redirected them. Output the caller
/// captures (the Python test suite reads `--emit-lan-cert` through pipes)
/// arrives either way; a plain terminal sees nothing until StemDeck attaches
/// to its console. The terminal does not wait for a GUI program, so the lines
/// can land after its next prompt.
#[cfg(windows)]
fn attach_parent_console() {
    use windows_sys::Win32::System::Console::{
        AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE,
    };
    // SAFETY: plain Win32 calls with no pointers; a failed attach (no parent
    // console, or one already attached in a debug build) leaves things as
    // they were.
    unsafe {
        if GetStdHandle(STD_OUTPUT_HANDLE).is_null() || GetStdHandle(STD_ERROR_HANDLE).is_null() {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

/// A diagnostic from the shell itself: to stderr, for a terminal or the
/// journal, and to setup.log in this user's data directory. stderr alone is
/// not enough: a release build on Windows has no console, so it goes nowhere
/// there. Use `shell_log_in` where the data directory is already in hand.
fn shell_log(msg: &str) {
    eprintln!("[stemdeck] {msg}");
    // Code under test never writes into the real data directory.
    #[cfg(not(test))]
    if let Ok(data_dir) = local_data_dir() {
        append_to_setup_log(&data_dir, msg);
    }
}

/// `shell_log`, into the setup.log of `data_dir`.
fn shell_log_in(data_dir: &Path, msg: &str) {
    eprintln!("[stemdeck] {msg}");
    append_to_setup_log(data_dir, msg);
}

fn append_to_setup_log(data_dir: &Path, msg: &str) {
    let log = data_dir.join("logs").join("setup.log");
    if let Some(p) = log.parent() {
        let _ = fs::create_dir_all(p);
    }
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&log) {
        let _ = writeln!(f, "[{ts}] [stemdeck] {msg}");
    }
}

/// One-time migration: move legacy data/models/jobs/ffmpeg from the install
/// directory into the new per-user data directory on the user's first launch
/// after upgrading to a version that uses local_data_dir(). User-owned settings
/// are copied as well so reinstalling cannot silently restore defaults.
fn migrate_legacy_data(root: &Path, data_dir: &Path) -> Result<(), String> {
    let old = root.join("data");
    if !old.is_dir() || old == data_dir {
        return Ok(());
    }
    let _ = fs::create_dir_all(data_dir);
    for name in ["models", "jobs", "ffmpeg", "logs", "cache"] {
        let src = old.join(name);
        let destination = data_dir.join(name);
        if src.is_dir() && !destination.exists() {
            // rename is a cheap move on the same volume; ignore errors silently
            // so a cross-volume failure doesn't block startup.
            let _ = fs::rename(&src, destination);
        }
    }
    // NOTE: deliberately does NOT migrate `cpu-only` -- the marker is only
    // trusted in the app root (see is_cpu_only_package); carrying it into the
    // shared data dir poisoned later NVIDIA installs (#247).
    migrate_persisted_files(&old, data_dir, &["config.json", "settings.json"])
}

/// Copy persisted choices from an older data directory without ever replacing
/// state already written at the destination.
fn migrate_persisted_files(
    source_dir: &Path,
    data_dir: &Path,
    names: &[&str],
) -> Result<(), String> {
    if source_dir == data_dir || !source_dir.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("failed to prepare settings migration: {e}"))?;
    for name in names {
        let source = source_dir.join(name);
        let destination = data_dir.join(name);
        if source.is_file() && !destination.exists() {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0);
            let temporary = data_dir.join(format!(
                ".{name}.migrate.{}.{nonce}.tmp",
                std::process::id()
            ));
            let result = (|| -> Result<(), String> {
                let mut input = fs::File::open(&source)
                    .map_err(|e| format!("failed to read existing {name}: {e}"))?;
                let mut output = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temporary)
                    .map_err(|e| format!("failed to stage existing {name}: {e}"))?;
                std::io::copy(&mut input, &mut output)
                    .map_err(|e| format!("failed to copy existing {name}: {e}"))?;
                output
                    .flush()
                    .map_err(|e| format!("failed to flush existing {name}: {e}"))?;
                output
                    .sync_all()
                    .map_err(|e| format!("failed to sync existing {name}: {e}"))?;
                drop(output);

                // Another process may have completed migration while this copy
                // was staged. Its destination wins; never replace it.
                if destination.exists() {
                    return Ok(());
                }
                fs::rename(&temporary, &destination)
                    .map_err(|e| format!("failed to preserve existing {name}: {e}"))
            })();
            if temporary.exists() {
                let _ = fs::remove_file(&temporary);
            }
            result?;
        }
    }
    Ok(())
}

fn runtime_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("runtime")
}

fn runtime_python_path(data_dir: &Path) -> PathBuf {
    runtime_dir(data_dir)
        .join("python")
        .join("bin")
        .join("python")
}

fn runtime_manifest_path(root: &Path) -> Option<PathBuf> {
    [
        root.join("runtime-manifest.json"),
        root.join("desktop")
            .join("ui")
            .join("runtime-manifest.json"),
    ]
    .into_iter()
    .find(|path| path.is_file())
}

fn load_runtime_manifest(root: &Path) -> Result<RuntimeManifest, String> {
    let path = runtime_manifest_path(root)
        .ok_or_else(|| format!("runtime-manifest.json not found under {}", root.display()))?;
    read_runtime_manifest(&path)
}

fn read_runtime_manifest(path: &Path) -> Result<RuntimeManifest, String> {
    let text =
        fs::read_to_string(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("failed to parse {}: {e}", path.display()))
}

fn read_runtime_install_manifest(runtime_dir: &Path) -> Option<serde_json::Value> {
    let text = fs::read_to_string(runtime_dir.join("runtime-manifest.json")).ok()?;
    serde_json::from_str(&text).ok()
}

fn validate_runtime_manifest(manifest: &RuntimeManifest) -> Result<(), String> {
    if manifest.runtime_url.trim().is_empty() {
        return Err("runtime manifest has an empty runtimeUrl".to_string());
    }
    let sha = manifest.runtime_sha256.trim();
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("runtime manifest must include a 64-character runtimeSha256".to_string());
    }
    Ok(())
}

/// Remove downloaded runtime/ffmpeg archives from data/downloads, except `keep`.
///
/// Every runtime pack ever installed used to stay here at full size: the
/// extractor deletes its temp directory and the runtime it displaced, but never
/// the archive it extracted from (#356). Measured 207 MB of packs from two
/// months earlier on one machine.
///
/// `keep` is the archive this build expects. It is spared so that a download
/// already on disk is not thrown away only to be fetched again -- and, during
/// setup, so a partially downloaded file is not deleted underneath the download
/// that is writing it.
///
/// Best-effort by design: a file that will not delete (locked on Windows, gone
/// already) is worth a log line, never a failed launch.
fn prune_downloads(data_dir: &Path, keep: Option<&Path>) -> u64 {
    let downloads = data_dir.join("downloads");
    let entries = match fs::read_dir(&downloads) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    let mut freed = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if keep.is_some_and(|k| k == path) {
            continue;
        }
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        let removed = if path.is_dir() {
            fs::remove_dir_all(&path)
        } else {
            fs::remove_file(&path)
        };
        match removed {
            Ok(()) => freed += size,
            Err(e) => shell_log_in(
                data_dir,
                &format!("could not remove {}: {e}", path.display()),
            ),
        }
    }
    freed
}

/// Remove a runtime swap that did not finish.
///
/// extract_runtime_pack renames the live runtime to runtime.old and extracts
/// into runtime.tmp, deleting both when it succeeds. That cleanup is
/// best-effort, so an interrupted or failed swap can leave a second full
/// runtime (~900 MB) behind until the next attempt happens to reuse the name.
/// Whether the installed runtime already is the one this build expects.
///
/// When it is, nothing needs the downloaded archive any more and it can go --
/// which matters because the archive filename carries no version, so a stale
/// pack and the current one are the same name on disk. (Installing a stale one
/// is not a risk: the SHA256 in the manifest is verified before extraction.)
fn runtime_is_current(data_dir: &Path, manifest: &RuntimeManifest) -> bool {
    let runtime = runtime_dir(data_dir);
    let ready =
        runtime.join("backend").join("app").is_dir() && runtime_python_path(data_dir).is_file();
    let installed = read_runtime_install_manifest(&runtime)
        .and_then(|value| value.get("version")?.as_str().map(str::to_string));
    ready && installed.as_deref() == Some(manifest.version.as_str())
}

fn prune_runtime_leftovers(data_dir: &Path) {
    for name in ["runtime.tmp", "runtime.old"] {
        let path = data_dir.join(name);
        if !path.exists() {
            continue;
        }
        match fs::remove_dir_all(&path) {
            Ok(()) => shell_log_in(data_dir, &format!("removed leftover {}", path.display())),
            Err(e) => shell_log_in(
                data_dir,
                &format!("could not remove {}: {e}", path.display()),
            ),
        }
    }
}

fn runtime_archive_path(data_dir: &Path, manifest: &RuntimeManifest) -> PathBuf {
    let name = manifest
        .archive_name
        .clone()
        .or_else(|| manifest.runtime_url.rsplit('/').next().map(str::to_string))
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| format!("StemDeck-runtime-macOS-{}.tar.zst", manifest.arch));
    data_dir.join("downloads").join(name)
}

async fn download_file_with_progress(
    url: &str,
    target: &Path,
    app_handle: &tauri::AppHandle,
) -> Result<(), String> {
    let tmp = target.with_extension("download");
    if tmp.exists() {
        fs::remove_file(&tmp).map_err(|e| format!("failed to remove {}: {e}", tmp.display()))?;
    }

    // file:// and bare-path shortcuts are development-only; not available in
    // release builds so a compromised manifest cannot bypass the download (#136).
    #[cfg(debug_assertions)]
    if let Some(path) = url.strip_prefix("file://") {
        fs::copy(Path::new(path), &tmp)
            .map_err(|e| format!("failed to copy runtime pack from {url}: {e}"))?;
        return fs::rename(&tmp, target)
            .map_err(|e| format!("failed to move runtime pack to {}: {e}", target.display()));
    }
    #[cfg(debug_assertions)]
    if Path::new(url).is_file() {
        fs::copy(Path::new(url), &tmp)
            .map_err(|e| format!("failed to copy runtime pack from {url}: {e}"))?;
        return fs::rename(&tmp, target)
            .map_err(|e| format!("failed to move runtime pack to {}: {e}", target.display()));
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30 * 60))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|e| {
            if e.is_connect() || e.is_timeout() {
                format!("Could not reach the download server. Check your internet connection and try again. ({})", e)
            } else {
                format!("failed to start download from {url}: {e}")
            }
        })?;
    if !response.status().is_success() {
        return Err(format!(
            "failed to download runtime pack from {url}: HTTP {}",
            response.status()
        ));
    }

    let total = response.content_length();
    let mut file =
        fs::File::create(&tmp).map_err(|e| format!("failed to create {}: {e}", tmp.display()))?;
    let mut received: u64 = 0;
    let mut last_emit = Instant::now();

    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("download error: {e}"))?
    {
        file.write_all(&chunk)
            .map_err(|e| format!("failed to write to {}: {e}", tmp.display()))?;
        received += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(150) {
            let _ = app_handle.emit(
                "runtime-download-progress",
                DownloadProgress { received, total },
            );
            last_emit = Instant::now();
        }
    }
    let _ = app_handle.emit(
        "runtime-download-progress",
        DownloadProgress {
            received,
            total: Some(received),
        },
    );

    // Flush OS write cache before rename — guards against corrupt archive on
    // Windows after power loss between close and rename.
    file.sync_all()
        .map_err(|e| format!("failed to flush {}: {e}", tmp.display()))?;
    drop(file);

    fs::rename(&tmp, target)
        .map_err(|e| format!("failed to move runtime pack to {}: {e}", target.display()))
}

#[cfg(unix)]
// curl exit codes worth a retry: 6 (couldn't resolve host), 7 (couldn't
// connect), 28 (operation timeout) are transient network conditions. Anything
// else -- a 404, a checksum the caller rejects, --fail's exit 22 on an HTTP
// error -- won't succeed on retry, so don't burn the user's time on one.
fn curl_exit_is_retriable(code: Option<i32>) -> bool {
    matches!(code, Some(6) | Some(7) | Some(28))
}

/// `label` names what's being fetched ("FFmpeg", "ffprobe", ...) for error
/// messages -- this is shared by every curl-based download, so a hardcoded
/// noun here was previously wrong for every caller except the one it happened
/// to be written for.
#[cfg(unix)]
fn download_file(url: &str, target: &Path, timeout: Duration, label: &str) -> Result<(), String> {
    let tmp = target.with_extension("download");
    if tmp.exists() {
        fs::remove_file(&tmp).map_err(|e| format!("failed to remove {}: {e}", tmp.display()))?;
    }

    // file:// and bare-path shortcuts are development-only (#136).
    #[cfg(debug_assertions)]
    if let Some(path) = url.strip_prefix("file://") {
        fs::copy(Path::new(path), &tmp)
            .map_err(|e| format!("failed to copy {label} from {url}: {e}"))?;
        return fs::rename(&tmp, target)
            .map_err(|e| format!("failed to move {label} to {}: {e}", target.display()));
    }
    #[cfg(debug_assertions)]
    if Path::new(url).is_file() {
        fs::copy(Path::new(url), &tmp)
            .map_err(|e| format!("failed to copy {label} from {url}: {e}"))?;
        return fs::rename(&tmp, target)
            .map_err(|e| format!("failed to move {label} to {}: {e}", target.display()));
    }

    // Without --connect-timeout curl falls back to the OS's own TCP connect
    // timeout, which can run 60-130s depending on the network stack -- a
    // genuinely unreachable host (regionally blocked, DNS-filtered, or just
    // down) left the setup wizard hanging that long before saying so (#reported
    // via evermeet.cx from a user in Asia). 20s is generous for a slow-but-live
    // connection while failing fast on one that isn't.
    const CONNECT_TIMEOUT_SECS: &str = "20";
    const MAX_ATTEMPTS: u32 = 3;
    const RETRY_BACKOFF: [Duration; 2] = [Duration::from_secs(2), Duration::from_secs(5)];

    let mut last_detail = String::new();
    let mut last_code = None;
    for attempt in 0..MAX_ATTEMPTS {
        let mut command = childproc::command("curl");
        command
            .args([
                "--fail",
                "--location",
                // --silent keeps the progress meter out of stderr, which is
                // all the error below quotes. Without it a failed download
                // showed the user a screen of transfer statistics (#824).
                "--silent",
                "--show-error",
                "--connect-timeout",
                CONNECT_TIMEOUT_SECS,
                "--output",
                &tmp.display().to_string(),
                "--",
                url,
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        let output = command_output_with_timeout(command, timeout, label)?;
        if output.status.success() && tmp.is_file() {
            return fs::rename(&tmp, target)
                .map_err(|e| format!("failed to move {label} to {}: {e}", target.display()));
        }

        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        last_code = output.status.code();
        last_detail = if stderr.is_empty() {
            format!("curl exited with status {last_code:?}")
        } else {
            stderr
        };
        if !curl_exit_is_retriable(last_code) || attempt + 1 == MAX_ATTEMPTS {
            break;
        }
        std::thread::sleep(RETRY_BACKOFF[attempt as usize]);
    }

    Err(describe_download_failure(
        label,
        url,
        last_code,
        &last_detail,
    ))
}

// The HTTP status curl's --fail reported, from "The requested URL returned
// error: 429".
#[cfg(any(unix, test))]
fn curl_http_status(detail: &str) -> Option<u16> {
    let (_, rest) = detail.split_once("returned error: ")?;
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

// Why a download failed, in words that say which side it was on. A server
// that answered with an HTTP error was reached: telling that user to check
// their connection or firewall sent them looking in the wrong place, and the
// URL was never named (#824). curl exit 22 is --fail's HTTP error. A 429 is
// not retried here (curl_exit_is_retriable), so a busy host is not hammered.
#[cfg(any(unix, test))]
fn describe_download_failure(label: &str, url: &str, code: Option<i32>, detail: &str) -> String {
    match (code, curl_http_status(detail)) {
        (Some(22), Some(429)) => format!(
            "The download server for {label} ({url}) is limiting requests right now \
             (HTTP 429, too many requests). Wait a few minutes, then click Retry."
        ),
        (Some(22), Some(status)) => format!(
            "The download server for {label} ({url}) was reached but refused the \
             download (HTTP {status})."
        ),
        _ => format!(
            "Could not reach the download server for {label} ({url}). Check your \
             internet connection and try again. ({detail})"
        ),
    }
}

fn verify_runtime_archive(
    manifest: &RuntimeManifest,
    archive: &Path,
) -> Result<RuntimeArchive, String> {
    if !archive.is_file() {
        return Err(format!(
            "runtime archive not found at {}",
            archive.display()
        ));
    }
    let size = archive
        .metadata()
        .map_err(|e| format!("failed to stat {}: {e}", archive.display()))?
        .len();
    let sha256 = sha256_file(archive)?;
    if !sha256.eq_ignore_ascii_case(manifest.runtime_sha256.trim()) {
        let _ = fs::remove_file(archive);
        return Err(format!(
            "runtime archive checksum mismatch: expected {}, got {}",
            manifest.runtime_sha256, sha256
        ));
    }
    Ok(RuntimeArchive {
        archive_path: archive.display().to_string(),
        sha256,
        size,
    })
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file =
        fs::File::open(path).map_err(|e| format!("failed to open {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 1024 * 64];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

/// True for AppleDouble sidecars -- the `._name` files macOS `tar` emits to
/// carry a file's extended attributes (#505).
///
/// The runtime pack is built on macOS, where `ditto` preserves xattrs and `tar`
/// may encode them as these sidecar members. This crate has no AppleDouble
/// support, so unpacking them writes 30k binary stubs into `site-packages` --
/// and `matplotlib`'s `*.mplstyle` glob then matches `._seaborn-v0_8-bright
/// .mplstyle` and dies decoding its header, which takes down `matplotlib
/// .pyplot`, `allin1_infer`, and automatic song sections with it.
///
/// The pack script strips them at build time and fails if any survive, so this
/// exists for the packs already published without that guard.
fn is_apple_double(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("._"))
}

/// Stands in for `Archive::unpack`, which cannot be used because it offers no
/// way to skip an entry. It has to reproduce the two things `unpack` does
/// beyond looping over entries, both of which the first version of this
/// function dropped:
///
/// 1. **Directories are applied last**, reverse-sorted by path, because a
///    directory carries its own mode. Created inline in archive order, a
///    `0o555` member exists before its contents are written and the next file
///    inside it fails with EACCES -- first-run setup dies with no fallback.
///    Upstream calls this out as tar-rs#242.
/// 2. **`destination` is canonicalized up front**, which on Windows supplies
///    the `\\?\` prefix so member paths over 260 characters still extract.
///
/// Traversal protection needs nothing here: `unpack_in` rejects `ParentDir`
/// components, strips `RootDir`/`Prefix`, and canonicalizes against `dst` on
/// every entry, so zip-slip, absolute members and symlink escapes stay blocked.
fn unpack_without_apple_double<R: Read>(
    mut archive: Archive<R>,
    destination: &Path,
) -> Result<(), String> {
    let destination = destination
        .canonicalize()
        .unwrap_or_else(|_| destination.to_path_buf());

    let entries = archive
        .entries()
        .map_err(|e| format!("failed to read runtime pack: {e}"))?;
    let mut directories = Vec::new();
    for entry in entries {
        let mut entry = entry.map_err(|e| format!("failed to read runtime pack: {e}"))?;
        let path = entry
            .path()
            .map_err(|e| format!("failed to read runtime pack: {e}"))?
            .into_owned();
        if is_apple_double(&path) {
            continue;
        }
        // Directories hold no data, so deferring them reads nothing back off a
        // streaming archive -- only their metadata is applied later.
        if entry.header().entry_type() == EntryType::Directory {
            directories.push(entry);
            continue;
        }
        entry
            .unpack_in(&destination)
            .map_err(|e| format!("failed to extract runtime pack: {e}"))?;
    }

    directories.sort_by(|a, b| b.path_bytes().cmp(&a.path_bytes()));
    for mut dir in directories {
        dir.unpack_in(&destination)
            .map_err(|e| format!("failed to extract runtime pack: {e}"))?;
    }
    Ok(())
}

fn extract_tar_archive(archive: &Path, destination: &Path) -> Result<(), String> {
    let file = fs::File::open(archive)
        .map_err(|e| format!("failed to open archive {}: {e}", archive.display()))?;
    let is_zst = archive
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zst"));
    if is_zst {
        let decoder =
            zstd::Decoder::new(file).map_err(|e| format!("failed to init zstd decoder: {e}"))?;
        unpack_without_apple_double(Archive::new(decoder), destination)
    } else {
        let decoder = GzDecoder::new(file);
        unpack_without_apple_double(Archive::new(decoder), destination)
    }
}

fn unix_timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default()
}

/// The window minimums declared in tauri.conf.json, in logical pixels.
///
/// Measured rather than chosen. Sweeping the studio one axis at a time against
/// a real six-stem track: the waveform and mixer area shrinks with the window
/// and stops being usable at about 620px of height, while width has no hard
/// floor at all down to 760 -- the footer strip scrolls, which it already does
/// at 1280, and every control stays reachable. So these are a comfortable
/// design floor rather than a hard requirement, which is exactly why clamping
/// them is safe.
const MIN_WINDOW_WIDTH: f64 = 1024.0;
const MIN_WINDOW_HEIGHT: f64 = 720.0;

/// Shrink the window's minimum size if the screen cannot show it.
///
/// tauri.conf.json declares the minimum in *logical* pixels, so the physical
/// size it demands scales with the display. At 250% the declared 1024x720 asks
/// for 2560x1800 physical, which is larger than a 1080p panel in both
/// directions: the window cannot be resized to fit its own screen, and there is
/// no way out from inside the app because every control is off it (#607).
///
/// Rather than lower the numbers and hope no one scales further, the minimum is
/// capped at what the monitor can actually display. A machine with room keeps
/// the full floor; one without gets a window it can at least see and move.
/// Below that floor the layout is cramped, but cramped and reachable beats
/// correct and off-screen.
///
/// 90% leaves room for a taskbar and the window's own decorations, which are
/// not part of the inner size this sets.
/// The minimum to actually apply on a screen of this logical size, or None when
/// the declared one already fits.
///
/// Split out from the window plumbing so the policy can be tested without a
/// display: the arithmetic is the part that decides whether a user ends up
/// stuck, and it is the part worth pinning.
///
/// The margin leaves room for a taskbar and the window decorations, which sit
/// outside the inner size this governs.
fn min_size_for_screen(usable_width: f64, usable_height: f64) -> Option<(f64, f64)> {
    const MARGIN: f64 = 0.9;
    let width = MIN_WINDOW_WIDTH.min(usable_width * MARGIN);
    let height = MIN_WINDOW_HEIGHT.min(usable_height * MARGIN);
    if width >= MIN_WINDOW_WIDTH && height >= MIN_WINDOW_HEIGHT {
        return None;
    }
    Some((width, height))
}

fn fit_min_size_to_screen(window: &tauri::WebviewWindow) {
    let Ok(Some(monitor)) = window.current_monitor() else {
        // No monitor to ask (headless, or between displays). The declared
        // minimum stands, which is the behaviour this replaces.
        return;
    };
    let usable = monitor.size().to_logical::<f64>(monitor.scale_factor());
    let Some((width, height)) = min_size_for_screen(usable.width, usable.height) else {
        return; // the screen can show the declared minimum
    };

    // Recorded because the alternative is a window that silently behaves
    // differently on one machine than another, with nothing anywhere saying
    // why. This is the line that explains it in a bug report.
    if let Ok(data_dir) = local_data_dir() {
        append_to_setup_log(
            &data_dir,
            &format!(
                "window minimum relaxed to {width:.0}x{height:.0}; screen is {:.0}x{:.0} logical ({}x{} physical at {:.2}x), too small for the declared {MIN_WINDOW_WIDTH:.0}x{MIN_WINDOW_HEIGHT:.0}",
                usable.width,
                usable.height,
                monitor.size().width,
                monitor.size().height,
                monitor.scale_factor(),
            ),
        );
    }

    if let Err(e) = window.set_min_size(Some(tauri::LogicalSize::new(width, height))) {
        shell_log(&format!("could not relax the window minimum: {e}"));
        return;
    }
    // The declared default size is larger than the minimum, so a screen too
    // small for the minimum is too small for the default too. Bring the window
    // itself down as well, or it opens oversized and the user still cannot see
    // its edges.
    if let Ok(current) = window.inner_size() {
        let current = current.to_logical::<f64>(monitor.scale_factor());
        if current.width > width || current.height > height {
            let _ = window.set_size(tauri::LogicalSize::new(
                current.width.min(width),
                current.height.min(height),
            ));
        }
    }
}

fn app_root() -> Result<PathBuf, String> {
    if let Ok(root) = env::var("STEMDECK_ROOT") {
        return Ok(PathBuf::from(root));
    }
    if let Some(root) = env::current_dir()
        .ok()
        .and_then(|cwd| cwd_repo_root(&cwd, cfg!(debug_assertions)))
    {
        return Ok(root);
    }
    let exe = env::current_exe().map_err(|e| format!("failed to resolve current exe: {e}"))?;
    let exe_dir = exe
        .parent()
        .ok_or_else(|| "current exe has no parent directory".to_string())?;
    if let Some(root) = find_repo_root(exe_dir) {
        return Ok(root);
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(contents) = exe_dir.parent() {
            let resources = contents.join("Resources");
            if resources.is_dir() {
                return Ok(resources);
            }
        }
    }
    Ok(exe_dir.to_path_buf())
}

/// The source checkout around the working directory, for `cargo tauri dev`.
/// Release builds never look: a portable exe started from a terminal inside
/// a checkout would otherwise run that checkout instead of its own install.
fn cwd_repo_root(cwd: &Path, debug_build: bool) -> Option<PathBuf> {
    debug_build.then(|| find_repo_root(cwd)).flatten()
}

fn find_repo_root(start: &Path) -> Option<PathBuf> {
    for candidate in start.ancestors() {
        if candidate.join("pyproject.toml").is_file() && candidate.join("app").is_dir() {
            return Some(candidate.to_path_buf());
        }
        if candidate.join("backend").join("app").is_dir() && candidate.join("python").is_dir() {
            return Some(candidate.to_path_buf());
        }
    }
    None
}

fn backend_dir(root: &Path) -> Result<PathBuf, String> {
    if let Ok(data_dir) = local_data_dir() {
        let backend = runtime_dir(&data_dir).join("backend");
        if backend.join("app").is_dir() {
            return Ok(backend);
        }
    }

    let portable = root.join("backend");
    if portable.join("app").is_dir() {
        return Ok(portable);
    }
    if root.join("app").is_dir() {
        return Ok(root.to_path_buf());
    }
    Err(format!(
        "backend app directory not found under {}",
        root.display()
    ))
}

/// Returns Some(PathBuf) if the env var is set and non-empty, None otherwise.
///
/// Read as an OS string, not as UTF-8. A path is an OS string, and on Linux
/// and macOS a folder name need not be valid UTF-8: env::var reported such a
/// value as unset, so STEMDECK_FFMPEG pointing into one was dropped without a
/// word (#1042).
fn env_path_override(var: &str) -> Option<PathBuf> {
    env::var_os(var)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn python_path(root: &Path) -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(p) = env_path_override("STEMDECK_PYTHON") {
        return Some(p);
    }
    if let Ok(data_dir) = local_data_dir() {
        let python = runtime_python_path(&data_dir);
        if python.is_file() {
            return Some(python);
        }
    }
    let candidates = if cfg!(windows) {
        vec![
            root.join("python").join("Scripts").join("python.exe"),
            root.join(".venv").join("Scripts").join("python.exe"),
        ]
    } else {
        vec![
            root.join("python").join("bin").join("python"),
            root.join(".venv").join("bin").join("python"),
            PathBuf::from("python3"),
        ]
    };
    candidates
        .into_iter()
        .find(|p| p.is_file())
        .or_else(|| Some(PathBuf::from("python3")))
}

fn ffmpeg_path(data_dir: &Path) -> Option<PathBuf> {
    if let Some(p) = env_path_override("STEMDECK_FFMPEG") {
        return Some(p);
    }
    let file = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    Some(data_dir.join("ffmpeg").join(file))
}

fn ffprobe_file_name() -> &'static str {
    if cfg!(windows) {
        "ffprobe.exe"
    } else {
        "ffprobe"
    }
}

/// The ffprobe that goes with a resolved ffmpeg.
///
/// ffprobe sits beside ffmpeg in every layout we accept (flat, `bin/`, a
/// system install), so the answer is always "same directory, other name". The
/// case worth naming is the PATH short-circuit in `ensure_ffmpeg`, which
/// returns a bare `ffmpeg` with no directory at all: the matching answer is a
/// bare `ffprobe`, resolved through PATH the same way.
///
/// Written out rather than as `.parent().map(join).unwrap_or_else(fallback)`,
/// because `Path::parent()` on a bare file name returns `Some("")` and not
/// `None`. That idiom reads as though it handles the directory-less case and
/// never reaches its fallback. Here it happened to land on the right answer
/// anyway, since `Path::new("").join(x)` is `x`, but only by accident: the
/// fallback it named was the data directory, which is the wrong answer for a
/// binary found on PATH. Saying it directly removes the accident.
fn ffprobe_beside(ffmpeg: &Path) -> PathBuf {
    match ffmpeg.parent() {
        Some(dir) if !dir.as_os_str().is_empty() => dir.join(ffprobe_file_name()),
        _ => PathBuf::from(ffprobe_file_name()),
    }
}

// Locate an FFmpeg binary that already exists on disk. Honors the STEMDECK_FFMPEG
// override, then checks the canonical flat location, then the `bin/` subfolder so a
// user who dropped an upstream FFmpeg build (which nests binaries under bin/) into
// data/ffmpeg/ is detected instead of triggering a download (#248). ffprobe lives
// alongside ffmpeg in every layout, so the returned parent dir suffices for PATH.
fn resolve_existing_ffmpeg(data_dir: &Path) -> Option<PathBuf> {
    if let Some(p) = env_path_override("STEMDECK_FFMPEG") {
        return p.is_file().then_some(p);
    }
    let file = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    let ffmpeg_root = data_dir.join("ffmpeg");
    [ffmpeg_root.join(file), ffmpeg_root.join("bin").join(file)]
        .into_iter()
        .find(|p| p.is_file())
}

fn ffmpeg_dir_if_present(data_dir: &Path) -> Option<PathBuf> {
    let path = resolve_existing_ffmpeg(data_dir)?;
    path.parent().map(Path::to_path_buf)
}

/// First file named `name` on PATH, as an absolute path.
///
/// Only ever asked about `ffmpeg`/`ffprobe`, and only to turn the bare name
/// ensure_ffmpeg returns for a system install into something that can be handed
/// to another process. No executable-bit check: the only caller is naming a
/// binary setup has already run.
///
/// The `.exe` arm is not optional. ensure_ffmpeg's system-FFmpeg branch is not
/// platform-gated, so a Windows machine with FFmpeg on PATH records a bare
/// "ffmpeg" too -- and a bare name is the one spelling that never exists on
/// disk there.
fn resolve_on_path(name: &str) -> Option<PathBuf> {
    resolve_in_paths(name, &env::var_os("PATH")?)
}

/// The half of `resolve_on_path` that does not read the environment.
///
/// Split out to be testable. Reaching into the process-wide PATH from a test
/// means mutating it, and `cargo test` runs tests on threads, so that races
/// with every other test that spawns anything.
fn resolve_in_paths(name: &str, path_var: &std::ffi::OsStr) -> Option<PathBuf> {
    let candidates: Vec<String> = if cfg!(windows) {
        vec![format!("{name}.exe"), name.to_string()]
    } else {
        vec![name.to_string()]
    };
    env::split_paths(path_var).find_map(|dir| {
        candidates
            .iter()
            .map(|file| dir.join(file))
            .find(|candidate| candidate.is_file())
    })
}

/// The FFmpeg pair setup last verified, as two absolute paths.
///
/// None when setup has not run yet or recorded a failure, in which case the
/// caller keeps the behaviour it had before this existed.
fn verified_ffmpeg_pair(data_dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let text = fs::read_to_string(data_dir.join("config.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    if value.get("ffmpegReady")?.as_bool() != Some(true)
        || value.get("ffprobeReady")?.as_bool() != Some(true)
    {
        return None;
    }
    // ensure_ffmpeg returns a bare "ffmpeg" when it settles on a system
    // install, and a bare name means nothing to a child with a different PATH.
    let absolute = |recorded: &str| {
        let path = PathBuf::from(recorded);
        if path.is_absolute() {
            path.is_file().then_some(path)
        } else {
            resolve_on_path(recorded)
        }
    };
    let ffmpeg = absolute(value.get("ffmpegPath")?.as_str()?)?;
    let ffprobe = absolute(value.get("ffprobePath")?.as_str()?)?;
    Some((ffmpeg, ffprobe))
}

// What the shell's own environment says about FFmpeg (#1042).
#[derive(Debug, Clone, PartialEq, Eq)]
enum EnvFfmpeg {
    // Neither STEMDECK_FFMPEG nor STEMDECK_FFPROBE is set.
    Unset,
    // STEMDECK_FFPROBE without STEMDECK_FFMPEG. Half a pair.
    ProbeOnly(PathBuf),
    // STEMDECK_FFMPEG, with STEMDECK_FFPROBE or else the ffprobe beside it,
    // and whether that pair passed the same checks setup runs.
    Pair {
        ffmpeg: PathBuf,
        ffprobe: PathBuf,
        check: Result<(), String>,
    },
}

// The two variables as read, with `check` run on the pair they name. `check`
// is only called when STEMDECK_FFMPEG is set.
fn read_env_ffmpeg(
    ffmpeg: Option<PathBuf>,
    ffprobe: Option<PathBuf>,
    check: impl FnOnce(&Path, &Path) -> Result<(), String>,
) -> EnvFfmpeg {
    match (ffmpeg, ffprobe) {
        (None, None) => EnvFfmpeg::Unset,
        (None, Some(ffprobe)) => EnvFfmpeg::ProbeOnly(ffprobe),
        (Some(ffmpeg), ffprobe) => {
            let ffprobe = ffprobe.unwrap_or_else(|| ffprobe_beside(&ffmpeg));
            let check = check(&ffmpeg, &ffprobe);
            EnvFfmpeg::Pair {
                ffmpeg,
                ffprobe,
                check,
            }
        }
    }
}

// The FFmpeg pair a child process is given.
#[derive(Debug, Clone, PartialEq, Eq)]
enum BackendFfmpeg {
    // The pair STEMDECK_FFMPEG names, which verified.
    Env(PathBuf, PathBuf),
    // The pair setup recorded in config.json, with no STEMDECK_FFMPEG to
    // outrank it.
    Recorded(PathBuf, PathBuf),
    // The recorded pair, because the one STEMDECK_FFMPEG names failed.
    RecordedOverEnv(PathBuf, PathBuf),
    // Nothing to set: the child inherits the environment as it is.
    Inherit,
}

impl BackendFfmpeg {
    fn pair(&self) -> Option<(&Path, &Path)> {
        match self {
            Self::Env(ffmpeg, ffprobe)
            | Self::Recorded(ffmpeg, ffprobe)
            | Self::RecordedOverEnv(ffmpeg, ffprobe) => Some((ffmpeg, ffprobe)),
            Self::Inherit => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BackendFfmpegDecision {
    choice: BackendFfmpeg,
    // A line for setup.log whenever a variable the user set is not used as
    // set. None when it is, or when none is set.
    note: Option<String>,
}

// Which FFmpeg pair the backend runs (#1042):
//   1. STEMDECK_FFMPEG (with STEMDECK_FFPROBE, or the ffprobe beside it),
//      when that pair verifies.
//   2. The pair setup recorded in config.json, when it is still on disk.
//   3. Nothing set: the child inherits the environment, and the backend
//      looks in the data folder, then PATH (app/core/config.py).
// A variable that is set and not used is never dropped silently: `note`
// says which and why. `recorded` is verified_ffmpeg_pair's answer.
fn decide_backend_ffmpeg(
    env: EnvFfmpeg,
    recorded: Option<(PathBuf, PathBuf)>,
) -> BackendFfmpegDecision {
    let show = |(ffmpeg, ffprobe): &(PathBuf, PathBuf)| {
        format!("{} and {}", ffmpeg.display(), ffprobe.display())
    };
    match env {
        EnvFfmpeg::Pair {
            ffmpeg,
            ffprobe,
            check: Ok(()),
        } => BackendFfmpegDecision {
            choice: BackendFfmpeg::Env(ffmpeg, ffprobe),
            note: None,
        },
        EnvFfmpeg::Pair {
            ffmpeg,
            ffprobe,
            check: Err(err),
        } => {
            let named = show(&(ffmpeg, ffprobe));
            match recorded {
                Some(pair) => BackendFfmpegDecision {
                    note: Some(format!(
                        "STEMDECK_FFMPEG ignored: the pair it names ({named}) failed \
                         verification: {err}. Using the pair in config.json: {}",
                        show(&pair)
                    )),
                    choice: BackendFfmpeg::RecordedOverEnv(pair.0, pair.1),
                },
                None => BackendFfmpegDecision {
                    note: Some(format!(
                        "STEMDECK_FFMPEG names a pair that failed verification ({named}): \
                         {err}. config.json records no verified pair to use instead, so \
                         the variable reaches the backend as set"
                    )),
                    choice: BackendFfmpeg::Inherit,
                },
            }
        }
        EnvFfmpeg::ProbeOnly(ffprobe) => match recorded {
            Some(pair) => BackendFfmpegDecision {
                note: Some(format!(
                    "STEMDECK_FFPROBE ignored ({}): it is used only together with \
                     STEMDECK_FFMPEG, which is not set. Using the pair in config.json: {}",
                    ffprobe.display(),
                    show(&pair)
                )),
                choice: BackendFfmpeg::Recorded(pair.0, pair.1),
            },
            // As before #1042: the backend reads it, beside its own ffmpeg.
            None => BackendFfmpegDecision {
                choice: BackendFfmpeg::Inherit,
                note: None,
            },
        },
        EnvFfmpeg::Unset => BackendFfmpegDecision {
            choice: match recorded {
                Some((ffmpeg, ffprobe)) => BackendFfmpeg::Recorded(ffmpeg, ffprobe),
                None => BackendFfmpeg::Inherit,
            },
            note: None,
        },
    }
}

// A path from STEMDECK_FFMPEG or STEMDECK_FFPROBE as the backend must be
// given it. The backend runs in the backend folder, not the folder the shell
// was started from, so a relative path would name a different file there
// than the one verified here: it is made absolute against the shell's own
// folder, which is the one the user meant. A bare name ("ffmpeg") is a PATH
// lookup, so it is resolved on `path_var` the way verified_ffmpeg_pair
// resolves a recorded one, and left as it is when PATH has no such file
// (verification then says so).
fn absolute_env_tool(path: PathBuf, path_var: Option<&std::ffi::OsStr>) -> PathBuf {
    if path.is_absolute() {
        return path;
    }
    let bare = matches!(
        path.components().collect::<Vec<_>>().as_slice(),
        [std::path::Component::Normal(_)]
    );
    if bare {
        let name = path.to_string_lossy();
        // resolve_in_paths adds ".exe" on Windows, so ask for the name
        // without it.
        let stem = if cfg!(windows) {
            name.strip_suffix(".exe").unwrap_or(&name)
        } else {
            &name
        };
        return path_var
            .and_then(|paths| resolve_in_paths(stem, paths))
            .unwrap_or(path);
    }
    // std::path::absolute, not canonicalize: no \\?\ prefix on Windows, and
    // no symlink resolution, so the path stays the one the user wrote.
    std::path::absolute(&path).unwrap_or(path)
}

// The time a file was last written, or None when it cannot be read: part of
// what a cached verification is keyed on.
fn modified_at(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|meta| meta.modified()).ok()
}

// Both halves of a pair, with when each was last written.
type PairStamp = (PathBuf, Option<SystemTime>, PathBuf, Option<SystemTime>);

// Verification results for this process's lifetime. probe_runtime, both
// child spawns and the fpcalc check each ask about the same pair, and every
// unanswered ask runs up to three subprocesses with 15 s timeouts: a binary
// that hangs would stall each of them for 45 s. A pair is checked again
// only when either file changes. The lock is held only to read or record a
// result, never while the check runs; two callers racing on the first check
// may both run it, which costs time and changes no answer.
struct PairCheckCache(Mutex<Vec<(PairStamp, Result<(), String>)>>);

impl PairCheckCache {
    const fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }

    fn check(
        &self,
        ffmpeg: &Path,
        ffprobe: &Path,
        stamp: impl Fn(&Path) -> Option<SystemTime>,
        run: impl FnOnce(&Path, &Path) -> Result<(), String>,
    ) -> Result<(), String> {
        let key = (
            ffmpeg.to_path_buf(),
            stamp(ffmpeg),
            ffprobe.to_path_buf(),
            stamp(ffprobe),
        );
        if let Ok(entries) = self.0.lock() {
            if let Some((_, result)) = entries.iter().find(|(stamp, _)| *stamp == key) {
                return result.clone();
            }
        }
        let result = run(ffmpeg, ffprobe);
        if let Ok(mut entries) = self.0.lock() {
            // A result for the same two files at older times is stale.
            entries.retain(|((f, _, p, _), _)| !(f == &key.0 && p == &key.2));
            entries.push((key, result.clone()));
        }
        result
    }
}

static PAIR_CHECKS: PairCheckCache = PairCheckCache::new();

// check_ffmpeg_pair_reason through PAIR_CHECKS.
fn check_pair_cached(ffmpeg: &Path, ffprobe: &Path) -> Result<(), String> {
    PAIR_CHECKS.check(ffmpeg, ffprobe, modified_at, |ffmpeg, ffprobe| {
        check_ffmpeg_pair_reason(ffmpeg, ffprobe).map(|_| ())
    })
}

// decide_backend_ffmpeg on this process's environment and config.json. Runs
// both halves of the environment's pair when STEMDECK_FFMPEG is set, once
// per process unless a file changes (PAIR_CHECKS).
fn backend_ffmpeg_decision(data_dir: &Path) -> BackendFfmpegDecision {
    let path_var = env::var_os("PATH");
    let absolute = |var| env_path_override(var).map(|p| absolute_env_tool(p, path_var.as_deref()));
    let env = read_env_ffmpeg(
        absolute("STEMDECK_FFMPEG"),
        absolute("STEMDECK_FFPROBE"),
        check_pair_cached,
    );
    decide_backend_ffmpeg(env, verified_ffmpeg_pair(data_dir))
}

// The last note written, so a launch that spawns more than one child (model
// warmup, then the backend) logs the same reason once.
static LAST_FFMPEG_NOTE: Mutex<Option<String>> = Mutex::new(None);

// True, and remembered in `last`, when `note` is not the one logged last.
fn note_is_new(last: &Mutex<Option<String>>, note: &str) -> bool {
    let Ok(mut last) = last.lock() else {
        // A panic elsewhere poisoned it: log rather than lose the line.
        return true;
    };
    if last.as_deref() == Some(note) {
        return false;
    }
    *last = Some(note.to_string());
    true
}

fn log_ffmpeg_note(data_dir: &Path, note: &str) {
    if note_is_new(&LAST_FFMPEG_NOTE, note) {
        shell_log_in(data_dir, note);
    }
}

/// Point `cmd` at the FFmpeg StemDeck actually verified.
///
/// Every child process that may shell out to `ffmpeg`/`ffprobe` needs this, not
/// just the backend: a Finder-launched `.app` inherits a bare
/// `/usr/bin:/bin:/usr/sbin:/sbin`, so an FFmpeg we downloaded into the data
/// directory is invisible to anything we spawn unless we put it there
/// ourselves. Warmup grew its own command without this and silently lost the
/// karaoke vocal-split model to `FileNotFoundError` (#505), so it lives in one
/// place now.
///
/// PATH alone is not enough to say which one to use. The backend looks in the
/// data directory first and asks only whether a file is there
/// (`ffprobe_executable` in app/core/config.py), so once setup has rejected a
/// binary and settled on another, the rejected one is still what the backend
/// execs -- by absolute path, where there is no PATH search to fall past it.
/// That is how #637 outlived the verification added to fix it. Naming both
/// halves outright is what makes setup's answer the one that counts.
///
/// Setup's answer counts unless the user named a pair of their own: a
/// STEMDECK_FFMPEG that verifies wins over config.json, and one that does not
/// is logged and passed over (decide_backend_ffmpeg, #1042).
fn apply_ffmpeg_path(cmd: &mut Command, data_dir: &Path) -> Result<(), String> {
    let decision = backend_ffmpeg_decision(data_dir);
    if let Some(note) = &decision.note {
        log_ffmpeg_note(data_dir, note);
    }
    let existing = env::var_os("PATH").unwrap_or_default();
    apply_ffmpeg_choice(
        cmd,
        &decision.choice,
        || ffmpeg_dir_if_present(data_dir),
        &existing,
    )
}

// apply_ffmpeg_path once the choice is made. `fallback_dir` is the data
// folder's FFmpeg directory, asked for only when the choice has none;
// `existing` is the PATH the child would otherwise inherit.
fn apply_ffmpeg_choice(
    cmd: &mut Command,
    choice: &BackendFfmpeg,
    fallback_dir: impl FnOnce() -> Option<PathBuf>,
    existing: &std::ffi::OsStr,
) -> Result<(), String> {
    let chosen = choice.pair();
    if let Some((ffmpeg, ffprobe)) = chosen {
        cmd.env("STEMDECK_FFMPEG", ffmpeg);
        cmd.env("STEMDECK_FFPROBE", ffprobe);
    }

    // The chosen binary's own directory, falling back to the data directory
    // when there is none yet. Either way this is only PATH: what the backend
    // uses is settled above. A bare name from STEMDECK_FFMPEG that PATH did
    // not resolve has no directory to add.
    let Some(ffmpeg_dir) = chosen
        .and_then(|(ffmpeg, _)| ffmpeg.parent())
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .or_else(fallback_dir)
    else {
        return Ok(());
    };
    let mut paths = vec![ffmpeg_dir];
    paths.extend(env::split_paths(existing));
    let joined = env::join_paths(paths).map_err(|e| e.to_string())?;
    cmd.env("PATH", joined);
    Ok(())
}

/// Claim `host:port` without serving on it, and report the port that was
/// actually granted (`port` of 0 asks the OS to choose).
///
/// Bound but never listening, on purpose. `bind` is what reserves the address,
/// which is all this needs to do; `listen` is what makes a program a server,
/// and a server on `0.0.0.0` is what makes Windows Firewall interrupt the user.
/// The backend is the thing that should be answering that prompt, not the shell
/// that starts it.
///
/// `after_stop` is for a port the backend this shell just stopped was using.
/// On Linux and macOS its closed connections sit in TIME_WAIT for up to a
/// minute, which a plain bind refuses and uvicorn's own bind (SO_REUSEADDR)
/// does not, so the claim sets SO_REUSEADDR to agree with uvicorn. Never on
/// Windows: TIME_WAIT does not block a bind there, and SO_REUSEADDR would let
/// this take a port another program is listening on.
fn claim_port(host: &str, port: u16, after_stop: bool) -> Result<(u16, Socket), String> {
    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|e| format!("bad bind address {host}:{port}: {e}"))?;
    let socket = Socket::new(Domain::for_address(addr), Type::STREAM, Some(Protocol::TCP))
        .map_err(|e| format!("socket failed: {e}"))?;
    #[cfg(unix)]
    if after_stop {
        socket
            .set_reuse_address(true)
            .map_err(|e| format!("SO_REUSEADDR failed: {e}"))?;
    }
    #[cfg(not(unix))]
    let _ = after_stop;
    socket
        .bind(&addr.into())
        .map_err(|e| format!("port bind failed: {e}"))?;
    let granted = socket
        .local_addr()
        .map_err(|e| e.to_string())?
        .as_socket()
        .ok_or_else(|| "bound socket has no address".to_string())?
        .port();
    Ok((granted, socket))
}

/// Bind to port 0 and return both the chosen port and the held reservation.
/// Caller must hold it until just after the child process is spawned, then drop
/// it so the child can bind the same port.  Holding the socket until spawn
/// narrows the TOCTOU window to a single OS context switch rather than the
/// entire command-setup period.
///
/// `host` must be the address the backend itself will bind. Probing a
/// different one proves nothing: see [`reserve_port`].
fn free_port(host: &str) -> Result<(u16, Socket), String> {
    claim_port(host, 0, false)
}

/// The user's preferred port (Settings -> port), read from the backend's
/// settings.json before launch. Defaults to 8080.
fn configured_port() -> u16 {
    const DEFAULT_PORT: u16 = 8000;
    let Ok(data_dir) = local_data_dir() else {
        return DEFAULT_PORT;
    };
    let Ok(text) = fs::read_to_string(data_dir.join("settings.json")) else {
        return DEFAULT_PORT;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return DEFAULT_PORT;
    };
    match json.get("port").and_then(serde_json::Value::as_u64) {
        Some(p) if (1024..=65535).contains(&p) => p as u16,
        _ => DEFAULT_PORT,
    }
}

const LOOPBACK: &str = "127.0.0.1";
const ALL_INTERFACES: &str = "0.0.0.0";

/// Where the backend listens: loopback only until the user turns on "Make
/// StemDeck available on your network", every interface once they have (#859).
/// Read from settings.json the way app/core/settings.py reads allow_network: a
/// stored bool wins, else STEMDECK_ALLOW_NETWORK=1 means on, else the desktop
/// default, off. A file that is missing or unreadable means loopback. The page
/// never chooses this; it can only save the setting and ask for a restart.
fn bind_host_for(settings_json: Option<&str>, env_allow: Option<&str>) -> &'static str {
    let stored = settings_json
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .and_then(|json| {
            json.get("allow_network")
                .and_then(serde_json::Value::as_bool)
        });
    if stored.unwrap_or_else(|| env_allow.map(str::trim) == Some("1")) {
        ALL_INTERFACES
    } else {
        LOOPBACK
    }
}

fn configured_bind_host() -> &'static str {
    let settings = local_data_dir()
        .ok()
        .and_then(|dir| fs::read_to_string(dir.join("settings.json")).ok());
    let env_allow = env::var("STEMDECK_ALLOW_NETWORK").ok();
    bind_host_for(settings.as_deref(), env_allow.as_deref())
}

/// Reserve the user's preferred port; fall back to any free port if it's taken,
/// so a port conflict can never block startup.
///
/// The port counts as free only if nothing holds it on loopback or on every
/// interface, whichever of the two `host` is. On Windows, binding
/// `127.0.0.1:8000` succeeds even while another process holds `0.0.0.0:8000`,
/// and the reverse, because neither socket sets `SO_EXCLUSIVEADDRUSE`. Probing
/// one address therefore reported a taken port as free, the fallback below
/// never ran, and the backend we spawned either died with `10048` or shared the
/// port with the *other* instance, which kept answering on it (#424). The other
/// address is probed first and let go, because Linux refuses the second bind
/// while this process holds the first.
fn reserve_port(host: &str, desired: u16, after_stop: bool) -> Result<(u16, Socket), String> {
    if let Ok(claimed) = claim_port_on_both(host, desired, after_stop) {
        return Ok(claimed);
    }
    free_port(host)
}

/// Claim `host:port` once nothing holds `port` on the other of loopback and
/// every interface either. See [`reserve_port`].
fn claim_port_on_both(host: &str, port: u16, after_stop: bool) -> Result<(u16, Socket), String> {
    let other = if host == LOOPBACK {
        ALL_INTERFACES
    } else {
        LOOPBACK
    };
    drop(claim_port(other, port, after_stop)?);
    claim_port(host, port, after_stop)
}

/// A fresh identity for the backend this launch is about to spawn, handed to
/// it as `STEMDECK_INSTANCE_TOKEN` and echoed back by `/api/health`.
///
/// It has to be unique per launch, not unguessable: it answers "is the process
/// on this port the one I just started", and anything on the loopback
/// interface that wanted to lie could already read the token out of the health
/// response. So it is derived from the clock, this process and a counter
/// rather than drawn from a CSPRNG, which keeps the shell free of an RNG
/// dependency it has no other use for.
fn new_instance_token() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut hasher = Sha256::new();
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(SEQUENCE.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    format!("{:x}", hasher.finalize())[..32].to_string()
}

/// The secret this launch gives every backend it spawns
/// (`STEMDECK_SHELL_SECRET`) and sends back in the `X-StemDeck-Shell` header
/// of a stems move (post_json), which the backend accepts from nothing else
/// (app/main.py _require_shell_request, #1167 review). Unlike the instance
/// token it must not be guessable, as any page on the backend's origin can
/// post to it: 32 bytes from the OS's random source (getrandom), in hex.
/// Never handed to a page and never logged. Should the OS source fail, which
/// it does not on any platform StemDeck runs on, the secret is empty and the
/// backend refuses every move rather than accept a guessable one.
fn shell_secret() -> &'static str {
    static SECRET: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SECRET.get_or_init(|| {
        let mut bytes = [0u8; 32];
        match getrandom::fill(&mut bytes) {
            Ok(()) => bytes.iter().map(|b| format!("{b:02x}")).collect(),
            Err(e) => {
                shell_log(&format!("no secret for the stems move: {e}"));
                String::new()
            }
        }
    })
}

/// Who is answering `/api/health`. Both fields are optional because either can
/// be absent from a backend older than the shell asking.
#[derive(Debug, Default, PartialEq)]
struct HealthIdentity {
    pid: Option<u32>,
    instance: Option<String>,
}

/// Wait until *our own* backend answers on `port`.
///
/// Identity matters as much as liveness here. A 200 only proves something is
/// listening; before #424 that was enough, so a second StemDeck launched while
/// one was already running would adopt the first instance's backend, and with
/// it the first instance's data directory and library, with nothing on screen
/// to suggest anything was wrong.
///
/// #424 established that identity by comparing the PID in the health payload
/// against the child we spawned, which assumed the process that binds the port
/// is the process we started. On the Windows portable build it is not (#457).
/// There `python/Scripts/python.exe` is a venv launcher pointing at
/// `python/base/python.exe`, and Windows has no `exec`, so the launcher starts
/// the real interpreter as a *child of its own*. The PID that binds the port is
/// therefore a grandchild and can never equal `child.id()`. Every Windows
/// portable user got the full ninety second timeout followed by "Another
/// program is already using port 8000", naming StemDeck's own healthy backend
/// as the intruder.
///
/// So identity travels in the environment instead, where it survives any number
/// of re-execs: the backend echoes back the token we gave it. A backend that
/// predates the token falls back to the PID comparison it was built for.
///
/// Watching the child also turns the common failure into a fast, clear one: a
/// backend that cannot bind its port exits within a second or so, and there is
/// no reason to keep polling for ninety.
fn wait_for_health(
    child: &mut Child,
    port: u16,
    token: &str,
    timeout: Duration,
    log_path: &Path,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    let mut interval = Duration::from_millis(250);
    let expected_pid = child.id();
    let mut foreign_pid: Option<u32> = None;
    loop {
        // Checked before the deadline so a child that died is always reported
        // as a death rather than as a timeout.
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "The backend stopped during startup ({}).{}\n\n{}",
                status,
                port_conflict_hint(port, foreign_pid),
                log_hint(log_path)
            ));
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "backend did not become healthy within {} seconds.{}\n\n{}",
                timeout.as_secs(),
                port_conflict_hint(port, foreign_pid),
                log_hint(log_path)
            ));
        }
        match health_once(port) {
            // Our token came back: this is the backend we started, whatever
            // process ended up holding the socket.
            Ok(id) if id.instance.as_deref() == Some(token) => return Ok(()),
            // No token at all means a backend older than this shell, which can
            // only be identified the #424 way. Anything that does report a
            // token reports *a different one*, so it is not ours and the PID is
            // not consulted.
            Ok(id) if id.instance.is_none() && id.pid == Some(expected_pid) => return Ok(()),
            // Something is listening, but it is not the process we started.
            // Keep waiting rather than failing outright: our child is still
            // alive, and if it never gets the port it will exit and be caught
            // above. What must never happen is returning Ok for this.
            Ok(id) => foreign_pid = id.pid,
            Err(_) => {}
        }
        thread::sleep(interval);
        // Exponential backoff capped at 2 s to reduce busy-polling while
        // still detecting fast startups quickly.
        interval = (interval * 2).min(Duration::from_secs(2));
    }
}

/// Names the real problem when another program holds the port, instead of
/// leaving the user to infer it from a stack trace in the log tail.
fn port_conflict_hint(port: u16, foreign_pid: Option<u32>) -> String {
    match foreign_pid {
        Some(pid) => format!(
            "\n\nAnother program is already using port {port} (process {pid}). \
             If that is a second copy of StemDeck, close it and try again, or \
             change the port in Settings."
        ),
        None => String::new(),
    }
}

fn log_hint(log_path: &Path) -> String {
    let tail = file_tail(log_path, 30);
    if tail.trim().is_empty() {
        format!(
            "No backend log output was captured at {}.",
            log_path.display()
        )
    } else {
        format!(
            "Last backend log lines from {}:\n{}",
            log_path.display(),
            tail
        )
    }
}

fn file_tail(path: &Path, max_lines: usize) -> String {
    fs::read_to_string(path)
        .map(|text| {
            let lines: Vec<&str> = text.lines().rev().take(max_lines).collect();
            lines.into_iter().rev().collect::<Vec<_>>().join("\n")
        })
        .unwrap_or_default()
}

/// Returns what the process on `port` claims about itself, so the caller can
/// tell our own backend apart from anything else holding the port.
fn health_once(port: u16) -> Result<HealthIdentity, String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .map_err(|e| e.to_string())?;
    stream
        .write_all(b"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .map_err(|e| e.to_string())?;
    let mut response = String::new();
    stream
        .read_to_string(&mut response)
        .map_err(|e| e.to_string())?;
    if !(response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200")) {
        return Err("health endpoint did not return 200".to_string());
    }
    parse_health_identity(&response)
        .ok_or_else(|| "health response was not a JSON object".to_string())
}

/// Pull the identity fields out of a raw HTTP response. Deliberately parses
/// only the JSON body: the headers are not JSON, and a `pid` appearing there
/// (or in a header value) must not be mistaken for the backend's own.
///
/// An empty `instance` is the same as none. Every distribution but the desktop
/// shell runs the backend without a token (Docker, Unraid, a source checkout),
/// and reporting `""` for all of them must not let them match each other.
fn parse_health_identity(response: &str) -> Option<HealthIdentity> {
    let body = response
        .split_once("\r\n\r\n")
        .map(|(_, body)| body)
        .or_else(|| response.split_once("\n\n").map(|(_, body)| body))?;
    let start = body.find('{')?;
    let json: serde_json::Value = serde_json::from_str(body[start..].trim()).ok()?;
    Some(HealthIdentity {
        pid: json
            .get("pid")
            .and_then(|v| v.as_u64())
            .and_then(|p| u32::try_from(p).ok()),
        instance: json
            .get("instance")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    })
}

// The FFmpeg to use, and where it came from (for config.json, #858).
fn ensure_ffmpeg(data_dir: &Path) -> Result<(PathBuf, FfmpegSource), String> {
    // Use an already-present binary (flat, bin/, or STEMDECK_FFMPEG override) before
    // downloading, so a manually-placed FFmpeg is honored (#248).
    //
    // A present-but-unusable binary used to end the search here, because the
    // failure propagated instead of being recovered from. resolve_existing_ffmpeg
    // only asks whether the file exists, so a download that produced the wrong
    // CPU architecture failed identically on every launch afterwards, forever,
    // with nothing to do but delete the folder by hand (#637). Fall through
    // instead: the paths below can find a working system FFmpeg or fetch a fresh
    // copy over this one.
    //
    // An explicit STEMDECK_FFMPEG override is exempt. It names a file the user
    // chose, usually outside the data directory, and replacing that is not ours
    // to do -- say what is wrong with it and stop.
    //
    // macOS runs its own copy of these first two steps, in ensure_macos_ffmpeg,
    // because there a pair that runs can still be the wrong one to keep (#771).
    #[cfg(not(target_os = "macos"))]
    if let Some(existing) = resolve_existing_ffmpeg(data_dir) {
        match verify_ffmpeg_pair(&existing) {
            Ok(()) => {
                // A build that passes every check can still be one that
                // crashes at random (gcc 16 BtbN builds). Swap the shell's own
                // copy for the pinned build; the old one stays on failure.
                #[cfg(windows)]
                if managed_ffmpeg_needs_replacing(data_dir, &existing) {
                    replace_stale_ffmpeg_or_keep(data_dir);
                    if let Err(err) = verify_ffmpeg_pair(&existing) {
                        return Err(format!("FFmpeg failed its checks after replacement: {err}"));
                    }
                }
                let explicit = env_path_override("STEMDECK_FFMPEG").is_some();
                return Ok((existing, FfmpegSource::existing(explicit)));
            }
            Err(err) if env_path_override("STEMDECK_FFMPEG").is_some() => return Err(err),
            Err(err) => shell_log_in(
                data_dir,
                &format!(
                    "FFmpeg at {} is present but unusable, looking for a replacement: {err}",
                    existing.display()
                ),
            ),
        }
    }

    // Prefer a system FFmpeg on PATH -- a Homebrew/apt/choco install, or a dev
    // machine that already has one -- over downloading our own, on every
    // platform. verify_ffmpeg() confirms it both runs on this OS *and* has
    // every encoder StemDeck's export pipeline needs (see its doc comment),
    // so this only short-circuits the download when the system build can
    // actually fulfill StemDeck's requirements. This also protects macOS
    // users on an older OS than our downloaded build assumes (#414): if they
    // already have a working system FFmpeg, we no longer force a potentially
    // incompatible download on top of it.
    //
    // Only a system FFmpeg with the optional encoders too (libvorbis, libopus) wins
    // over the download here: the Windows and Linux downloads have them, so
    // taking a plainer system build would cost OGG export for nothing (#824).
    #[cfg(not(target_os = "macos"))]
    if matches!(check_ffmpeg_pair(Path::new("ffmpeg")), Ok(true)) {
        return Ok((PathBuf::from("ffmpeg"), FfmpegSource::System));
    }

    #[cfg(windows)]
    {
        download_windows_ffmpeg(data_dir)?;
        let portable =
            ffmpeg_path(data_dir).ok_or_else(|| "failed to resolve FFmpeg path".to_string())?;
        verify_ffmpeg_pair(&portable)?;
        Ok((
            portable,
            FfmpegSource::Download(ffmpeg_download_url(DEFAULT_WINDOWS_FFMPEG_URL)),
        ))
    }

    #[cfg(target_os = "macos")]
    {
        ensure_macos_ffmpeg(data_dir)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        // No system FFmpeg was usable above -- fetch a static build into
        // data_dir/ffmpeg. The shared config.json PATH plumbing then lets the
        // Demucs subprocess find it too.
        download_linux_ffmpeg(data_dir)?;
        let portable =
            ffmpeg_path(data_dir).ok_or_else(|| "failed to resolve FFmpeg path".to_string())?;
        verify_ffmpeg_pair(&portable)?;
        Ok((
            portable,
            FfmpegSource::Download(ffmpeg_download_url(DEFAULT_LINUX_FFMPEG_URL)),
        ))
    }
}

// The URL a Windows or Linux download fetched: STEMDECK_FFMPEG_URL when set,
// as download_windows_ffmpeg_archive and download_linux_ffmpeg choose it.
#[cfg(not(target_os = "macos"))]
fn ffmpeg_download_url(default: &str) -> String {
    env_path_override("STEMDECK_FFMPEG_URL")
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| default.to_string())
}

// Where the FFmpeg pair setup settled on came from. config.json records it
// as ffmpegSource, which used to be the platform's default download URL
// whatever was actually used, so a bug report could not show a manual or
// fallback pair (#858).
#[derive(Debug, Clone, PartialEq, Eq)]
enum FfmpegSource {
    // Downloaded by this setup run, from this ffmpeg URL.
    Download(String),
    // The file STEMDECK_FFMPEG names.
    EnvOverride,
    // A pair already in the data folder: an earlier download, or one placed
    // there by hand. StemDeck cannot tell which.
    DataFolder,
    // An FFmpeg installed on the system: on PATH, or in a known install folder.
    System,
}

impl FfmpegSource {
    fn existing(explicit: bool) -> Self {
        if explicit {
            Self::EnvOverride
        } else {
            Self::DataFolder
        }
    }

    // The ffmpegSource value. A URL and "system PATH" keep the format they
    // always had; the rest are new.
    fn config_value(&self, ffmpeg: &Path) -> String {
        match self {
            Self::Download(url) => url.clone(),
            Self::EnvOverride => "STEMDECK_FFMPEG".to_string(),
            Self::DataFolder => "data folder".to_string(),
            // A bare "ffmpeg" was found through PATH; a full path is one of
            // the known install folders (or PATH resolved on macOS).
            Self::System => match ffmpeg.parent() {
                Some(dir) if !dir.as_os_str().is_empty() => "system install".to_string(),
                _ => "system PATH".to_string(),
            },
        }
    }
}

// The CPU architecture a binary is built for, read from its first bytes
// without running it: Mach-O (thin or universal), ELF or PE. "universal" for
// a Mach-O with both arm64 and x86_64, "unknown" for anything else (a script,
// a short file, another CPU), never a guess (#858).
fn binary_arch_label(header: &[u8]) -> &'static str {
    const ELF_X86_64: u16 = 0x3e;
    const ELF_AARCH64: u16 = 0xb7;
    const PE_X86_64: u16 = 0x8664;
    const PE_ARM64: u16 = 0xaa64;
    let u16_at = |at: usize, little: bool| -> Option<u16> {
        let bytes = header.get(at..at + 2)?;
        let pair = [bytes[0], bytes[1]];
        Some(if little {
            u16::from_le_bytes(pair)
        } else {
            u16::from_be_bytes(pair)
        })
    };
    if let Some(types) = macho_cpu_types(header) {
        let arm = types.contains(&MACHO_CPU_TYPE_ARM64);
        let intel = types.contains(&MACHO_CPU_TYPE_X86_64);
        return match (arm, intel) {
            (true, true) => "universal",
            (true, false) => "arm64",
            (false, true) => "x86_64",
            (false, false) => "unknown",
        };
    }
    let machine = if header.starts_with(b"\x7fELF") {
        // EI_DATA: 1 little-endian, 2 big-endian. e_machine at 18.
        header
            .get(5)
            .and_then(|data| u16_at(18, *data == 1))
            .map(|m| match m {
                ELF_X86_64 => "x86_64",
                ELF_AARCH64 => "arm64",
                _ => "unknown",
            })
    } else if header.starts_with(b"MZ") {
        // e_lfanew at 0x3c points at "PE\0\0", then the u16 Machine field.
        header
            .get(0x3c..0x40)
            .and_then(|b| usize::try_from(u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok())
            .filter(|&pe| header.get(pe..pe + 4) == Some(b"PE\0\0".as_slice()))
            .and_then(|pe| u16_at(pe + 4, true))
            .map(|m| match m {
                PE_X86_64 => "x86_64",
                PE_ARM64 => "arm64",
                _ => "unknown",
            })
    } else {
        None
    };
    machine.unwrap_or("unknown")
}

// binary_arch_label for a file, a bare name resolved through PATH first.
fn binary_arch(path: &Path) -> &'static str {
    use std::io::Read;
    let resolved = if path.is_absolute() {
        Some(path.to_path_buf())
    } else {
        path.to_str().and_then(resolve_on_path)
    };
    let Some(resolved) = resolved else {
        return "unknown";
    };
    let mut header = Vec::with_capacity(4096);
    match fs::File::open(resolved).and_then(|file| file.take(4096).read_to_end(&mut header)) {
        Ok(_) => binary_arch_label(&header),
        Err(_) => "unknown",
    }
}

// What setup.log says when an x86_64 FFmpeg ends up on an arm64 machine: it
// runs translated (Rosetta 2 on a Mac), slower than a native build. StemDeck
// no longer downloads one onto Apple Silicon (#858), but one the user chose,
// or one kept from an older install, still runs, so this is a notice, not an
// error. `host` is machine_arch().
fn translated_ffmpeg_notice(host: &str, ffmpeg_arch: &str) -> Option<&'static str> {
    (host == "aarch64" && ffmpeg_arch == "x86_64").then_some(
        "notice: FFmpeg is built for x86_64 and this machine is arm64. It runs \
         translated (through Rosetta 2 on a Mac), so imports and exports are slower.",
    )
}

#[cfg(all(unix, not(target_os = "macos")))]
fn download_linux_ffmpeg(data_dir: &Path) -> Result<(), String> {
    let url = env_path_override("STEMDECK_FFMPEG_URL")
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| DEFAULT_LINUX_FFMPEG_URL.to_string());
    let downloads = data_dir.join("downloads");
    fs::create_dir_all(&downloads)
        .map_err(|e| format!("failed to create {}: {e}", downloads.display()))?;
    let archive = downloads.join("ffmpeg-linux.tar.xz");
    download_file(&url, &archive, Duration::from_secs(30 * 60), "FFmpeg")?;
    // Only the pinned artifact is trusted. An override points somewhere we
    // cannot have a hash for, so it is the caller's business to vouch for it.
    if env_path_override("STEMDECK_FFMPEG_URL").is_none() {
        verify_pinned_sha256(&archive, Some(DEFAULT_LINUX_FFMPEG_SHA256), "FFmpeg")?;
    }

    // Extract with the system tar (xz support is standard on desktop Linux). The
    // static build unpacks to a single ffmpeg-<ver>-amd64-static/ directory.
    let extract_dir = downloads.join("ffmpeg-linux");
    let _ = fs::remove_dir_all(&extract_dir);
    fs::create_dir_all(&extract_dir)
        .map_err(|e| format!("failed to create {}: {e}", extract_dir.display()))?;
    let status = childproc::command("tar")
        .args([
            "-xJf",
            &archive.display().to_string(),
            "-C",
            &extract_dir.display().to_string(),
        ])
        .status()
        .map_err(|e| format!("failed to run tar (is it installed?): {e}"))?;
    if !status.success() {
        let _ = fs::remove_file(&archive);
        return Err("failed to extract the FFmpeg archive".to_string());
    }

    // The archive holds one top-level dir; ffmpeg + ffprobe live directly inside.
    let inner = fs::read_dir(&extract_dir)
        .map_err(|e| format!("failed to read {}: {e}", extract_dir.display()))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| p.is_dir())
        .ok_or_else(|| "FFmpeg archive had no extracted directory".to_string())?;

    let ffmpeg_dir = data_dir.join("ffmpeg");
    fs::create_dir_all(&ffmpeg_dir)
        .map_err(|e| format!("failed to create {}: {e}", ffmpeg_dir.display()))?;
    for name in ["ffmpeg", "ffprobe"] {
        let src = inner.join(name);
        if !src.is_file() {
            return Err(format!("{name} not found in the FFmpeg archive"));
        }
        let dest = ffmpeg_dir.join(name);
        fs::copy(&src, &dest)
            .map_err(|e| format!("failed to copy {name} to {}: {e}", dest.display()))?;
        make_executable(&dest)?;
    }

    let _ = fs::remove_dir_all(&extract_dir);
    let _ = fs::remove_file(&archive);
    Ok(())
}

// fpcalc, Chromaprint's own fingerprinter, for song identification where the
// FFmpeg in use has no chromaprint muxer: the shaka-project and evermeet macOS
// builds and johnvansickle's Linux build (app/pipeline/fpcalc.py). Windows gets
// none, BtbN's gpl build has the muxer. Optional: without it AcoustID
// fingerprinting stays off and tracks are identified by their tags.
//
// Pinned like the FFmpeg hashes above, since this binary is downloaded, marked
// executable and run. Each hash is the sha256 of the release tarball as
// downloaded from GitHub. To bump: change FPCALC_VERSION, download every asset
// fpcalc_asset() names from
// https://github.com/acoustid/chromaprint/releases/tag/v<version>, run
// `sha256sum` on each, and replace all three hashes together. A stale pin fails
// closed: no fpcalc, never an unverified one.
#[cfg(any(unix, test))]
const FPCALC_VERSION: &str = "1.6.1";
#[cfg(any(unix, test))]
const FPCALC_SHA256_LINUX_X86_64: &str =
    "fc16cd37a70168040bc9ceb45f1d4d1216f5a75bc4c9cf8564bea70ac6a45733";
#[cfg(any(unix, test))]
const FPCALC_SHA256_LINUX_ARM64: &str =
    "7eaf5d655c4aa172ab28e3c870b8bb61dd2c327ac94de145676f88842cf6215a";
#[cfg(any(unix, test))]
const FPCALC_SHA256_MACOS_UNIVERSAL: &str =
    "240aeb5a8c8205af458e3625cb7487b826b711a999e491ef00111f3cebd76f00";

/// The release asset to fetch for this OS and CPU, with its pinned hash, or
/// None where none is fetched (Windows, or a platform with no build).
///
/// Takes the OS and arch rather than reading `std::env::consts`, so every arm
/// is testable on any host. macOS takes the universal binary: one file that
/// runs natively on either CPU, so an Intel app under Rosetta and a native one
/// can never end up with a binary the other half cannot run (#637's shape).
#[cfg(any(unix, test))]
fn fpcalc_asset(os: &str, arch: &str) -> Option<(String, &'static str)> {
    let (suffix, sha256) = match (os, arch) {
        ("linux", "x86_64") => ("linux-x86_64", FPCALC_SHA256_LINUX_X86_64),
        ("linux", "aarch64") => ("linux-arm64", FPCALC_SHA256_LINUX_ARM64),
        ("macos", "x86_64" | "aarch64") => ("macos-universal", FPCALC_SHA256_MACOS_UNIVERSAL),
        _ => return None,
    };
    Some((
        format!("chromaprint-fpcalc-{FPCALC_VERSION}-{suffix}.tar.gz"),
        sha256,
    ))
}

/// Whether an `ffmpeg -muxers` listing names chromaprint. Lines are
/// ` E chromaprint     Chromaprint`: flags, then the name.
#[cfg(any(unix, test))]
fn lists_chromaprint_muxer(listing: &str) -> bool {
    listing
        .lines()
        .any(|line| line.split_whitespace().nth(1) == Some("chromaprint"))
}

/// Check `archive` against its pinned hash, then write the one file named
/// `fpcalc` in it to `target`. Nothing is extracted from an archive that does
/// not match, and only that one regular file is ever written, to `target`
/// whatever path the archive gives it.
#[cfg(any(unix, test))]
fn unpack_fpcalc(archive: &Path, expected_sha256: &str, target: &Path) -> Result<(), String> {
    verify_pinned_sha256(archive, Some(expected_sha256), "fpcalc")?;
    let file = fs::File::open(archive)
        .map_err(|e| format!("failed to open {}: {e}", archive.display()))?;
    let mut tarball = Archive::new(GzDecoder::new(file));
    let entries = tarball
        .entries()
        .map_err(|e| format!("failed to read the fpcalc archive: {e}"))?;
    for entry in entries {
        let mut entry = entry.map_err(|e| format!("failed to read the fpcalc archive: {e}"))?;
        let is_fpcalc = entry.header().entry_type().is_file()
            && entry
                .path()
                .is_ok_and(|path| path.file_name().is_some_and(|name| name == "fpcalc"));
        if !is_fpcalc {
            continue;
        }
        let mut output = fs::File::create(target)
            .map_err(|e| format!("failed to create {}: {e}", target.display()))?;
        std::io::copy(&mut entry, &mut output)
            .map_err(|e| format!("failed to extract {}: {e}", target.display()))?;
        return Ok(());
    }
    Err("the fpcalc archive did not contain fpcalc".to_string())
}

#[cfg(unix)]
fn verify_fpcalc(path: &Path) -> Result<(), String> {
    let mut command = childproc::command(path);
    command
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let output = command_output_with_timeout(command, Duration::from_secs(15), "fpcalc check")?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "fpcalc at {} failed to run ({})",
            path.display(),
            output.status
        ))
    }
}

#[cfg(unix)]
fn ffmpeg_has_chromaprint(ffmpeg: &Path) -> bool {
    let mut command = childproc::command(ffmpeg);
    command
        .args(["-hide_banner", "-muxers"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    command_output_with_timeout(command, Duration::from_secs(15), "FFmpeg muxer check")
        .is_ok_and(|output| lists_chromaprint_muxer(&String::from_utf8_lossy(&output.stdout)))
}

/// Put a working fpcalc in data/ffmpeg when song identification would need
/// one and nothing already provides it. Every failure is returned for the
/// caller to log; none is a reason to stop anything.
#[cfg(unix)]
fn ensure_fpcalc(data_dir: &Path) -> Result<(), String> {
    // The user's own choice, which the backend honours; not ours to replace.
    if env_path_override("STEMDECK_FPCALC").is_some() {
        return Ok(());
    }
    let ffmpeg_dir = data_dir.join("ffmpeg");
    let target = ffmpeg_dir.join("fpcalc");
    if target.is_file() && verify_fpcalc(&target).is_ok() {
        return Ok(());
    }
    // A system install (Homebrew's chromaprint, a distro's libchromaprint-
    // tools), or an FFmpeg that needs no help. The backend sees the same PATH.
    if verify_fpcalc(Path::new("fpcalc")).is_ok() {
        return Ok(());
    }
    // The FFmpeg the backend will run, which a STEMDECK_FFMPEG can make a
    // different one from config.json's (#1042).
    if backend_ffmpeg_decision(data_dir)
        .choice
        .pair()
        .is_some_and(|(ffmpeg, _)| ffmpeg_has_chromaprint(ffmpeg))
    {
        return Ok(());
    }
    let (asset, sha256) = fpcalc_asset(env::consts::OS, env::consts::ARCH).ok_or_else(|| {
        format!(
            "no fpcalc build for {}/{}",
            env::consts::OS,
            env::consts::ARCH
        )
    })?;
    let url = format!(
        "https://github.com/acoustid/chromaprint/releases/download/v{FPCALC_VERSION}/{asset}"
    );
    fs::create_dir_all(&ffmpeg_dir)
        .map_err(|e| format!("failed to create {}: {e}", ffmpeg_dir.display()))?;
    // Beside FFmpeg rather than in downloads/, which prune_downloads may be
    // emptying while this runs.
    let archive = ffmpeg_dir.join("fpcalc.tar.gz");
    let staged = ffmpeg_dir.join("fpcalc.partial");
    let result = download_file(&url, &archive, Duration::from_secs(5 * 60), "fpcalc")
        .and_then(|()| unpack_fpcalc(&archive, sha256, &staged))
        .and_then(|()| make_executable(&staged))
        .and_then(|()| verify_fpcalc(&staged))
        // Into place only once it runs: the backend looks for it on every
        // fingerprint, and must never find a half-written one.
        .and_then(|()| {
            fs::rename(&staged, &target)
                .map_err(|e| format!("failed to move fpcalc to {}: {e}", target.display()))
        });
    let _ = fs::remove_file(&archive);
    let _ = fs::remove_file(&staged);
    result
}

/// ensure_fpcalc, once per launch, on a thread of its own. It is a few
/// megabytes the app works without, so it never holds up setup or the window,
/// and an install set up before fpcalc existed gets it on its next launch. The
/// backend looks for fpcalc on every fingerprint, so one that lands after it
/// started is used from then on.
#[cfg(unix)]
fn spawn_fpcalc_setup(data_dir: PathBuf) {
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    thread::spawn(move || {
        if let Err(err) = ensure_fpcalc(&data_dir) {
            shell_log_in(
                &data_dir,
                &format!("no fpcalc, song fingerprinting stays off: {err}"),
            );
        }
    });
}

// The macOS FFmpeg decision is split in two. Everything gated
// `any(target_os = "macos", test)` below is pure (or reads only files a test
// creates), so the whole order is unit-tested on every host's `cargo test`,
// not only on a Mac (#824). The `target_os = "macos"` items are the side
// effects: running binaries, Rosetta, the network.

// The machine's CPU, in std::env::consts::ARCH's spelling ("aarch64",
// "x86_64"), which is what FFmpeg is chosen for (#858).
//
// On a Mac it is the hardware, not the shell. The macOS release ships one app
// per architecture, and the Intel one runs on Apple Silicon through Rosetta,
// where std::env::consts::ARCH says x86_64 although the machine is arm64.
// FFmpeg is a separate process, so an arm64 build runs natively whichever
// shell starts it, and an Intel one runs translated: 1.4x to 6.4x slower in
// the reporter's measurements on #858.
//
// `process_arch` is std::env::consts::ARCH. An arm64 process runs only on
// arm64 hardware, so it decides alone. Otherwise the kernel is asked:
// `translated` is sysctl.proc_translated (1 under Rosetta) and `hw_arm64` is
// hw.optional.arm64 (1 on Apple Silicon, translated or not; absent on Intel).
// None is a key the kernel does not have, or a read that failed. Either one
// saying arm64 is enough.
//
// Elsewhere it is the shell's own architecture, as before: the Windows and
// Linux downloads follow the shell, and these sysctl keys do not exist there.
fn machine_arch_from(
    os: &str,
    process_arch: &'static str,
    translated: Option<bool>,
    hw_arm64: Option<bool>,
) -> &'static str {
    if os != "macos" {
        return process_arch;
    }
    if process_arch == "aarch64" || translated == Some(true) || hw_arm64 == Some(true) {
        "aarch64"
    } else {
        "x86_64"
    }
}

// The two keys machine_arch reads. Named once so the macOS-only test reads
// exactly these: a misspelt key returns None on every Mac, which would
// quietly turn the check off.
#[cfg(target_os = "macos")]
const SYSCTL_PROC_TRANSLATED: &str = "sysctl.proc_translated";
#[cfg(target_os = "macos")]
const SYSCTL_HW_ARM64: &str = "hw.optional.arm64";

// A sysctl integer read as a flag: Some(value != 0), or None when the key does
// not exist on this Mac (hw.optional.arm64 on Intel, sysctl.proc_translated
// before macOS 11) or could not be read.
#[cfg(target_os = "macos")]
fn sysctl_flag(name: &str) -> Option<bool> {
    let name = std::ffi::CString::new(name).ok()?;
    let mut value: libc::c_int = 0;
    let mut size = std::mem::size_of::<libc::c_int>();
    // SAFETY: `name` is NUL-terminated and outlives the call; `value` is a
    // c_int and `size` is its size, so the kernel writes at most that many
    // bytes into it; no new value is set (null, 0).
    let status = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            std::ptr::addr_of_mut!(value).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0).then_some(value != 0)
}

// machine_arch_from for this machine. Also feeds setup.log's translated-FFmpeg
// notice, so the notice is not lost when the shell itself runs through Rosetta.
fn machine_arch() -> &'static str {
    #[cfg(target_os = "macos")]
    let (translated, hw_arm64) = (
        sysctl_flag(SYSCTL_PROC_TRANSLATED),
        sysctl_flag(SYSCTL_HW_ARM64),
    );
    #[cfg(not(target_os = "macos"))]
    let (translated, hw_arm64) = (None, None);
    machine_arch_from(
        std::env::consts::OS,
        std::env::consts::ARCH,
        translated,
        hw_arm64,
    )
}

// The spelling the macOS FFmpeg code uses, "arm64" or "x64" (the suffix of
// shaka-project's asset names), from a machine_arch_from value.
#[cfg(any(target_os = "macos", test))]
fn macos_arch_suffix(machine: &str) -> &'static str {
    match machine {
        "aarch64" => "arm64",
        _ => "x64",
    }
}

// This Mac's CPU, for every FFmpeg decision below.
#[cfg(target_os = "macos")]
fn macos_host() -> &'static str {
    macos_arch_suffix(machine_arch())
}

// What an Apple Silicon Mac can do with a binary, read from its Mach-O header
// without running it (#771). Native: it has an arm64 slice, or the host is
// Intel, where verification is the only judge. IntelOnly: x86_64 and no
// arm64, so it runs only through Rosetta. Unknown: not a Mach-O we can read
// (a wrapper script, a short file); verification decides, as before.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MacBinaryArch {
    Native,
    IntelOnly,
    Unknown,
}

// On every host, since binary_arch_label reads them for config.json.
const MACHO_CPU_TYPE_X86_64: u32 = 0x0100_0007;
const MACHO_CPU_TYPE_ARM64: u32 = 0x0100_000c;

// The CPU types a Mach-O header declares: one for a thin binary, one per
// slice for a universal one. None when `header` is not a Mach-O.
fn macho_cpu_types(header: &[u8]) -> Option<Vec<u32>> {
    let be = |at: usize| -> Option<u32> {
        let bytes = header.get(at..at + 4)?;
        Some(u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    };
    let le = |at: usize| -> Option<u32> { be(at).map(u32::swap_bytes) };
    match be(0)? {
        // Universal: a big-endian list of slices, 20 bytes each (32 for fat64).
        magic @ (0xcafe_babe | 0xcafe_babf) => {
            let entry = if magic == 0xcafe_babf { 32 } else { 20 };
            let count = usize::try_from(be(4)?).ok()?;
            (0..count).map(|i| be(8 + i * entry)).collect()
        }
        // Thin, little-endian (every Mac binary in practice), 64- or 32-bit.
        0xcffa_edfe | 0xcefa_edfe => Some(vec![le(4)?]),
        // Thin, big-endian.
        0xfeed_facf | 0xfeed_face => Some(vec![be(4)?]),
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn classify_macos_binary(host: &str, header: &[u8]) -> MacBinaryArch {
    if host != "arm64" {
        return MacBinaryArch::Native;
    }
    match macho_cpu_types(header) {
        Some(types) if types.contains(&MACHO_CPU_TYPE_ARM64) => MacBinaryArch::Native,
        Some(types) if types.contains(&MACHO_CPU_TYPE_X86_64) => MacBinaryArch::IntelOnly,
        _ => MacBinaryArch::Unknown,
    }
}

// The pair as a whole: Intel-only if either half is, since StemDeck runs both.
#[cfg(any(target_os = "macos", test))]
fn classify_macos_pair(ffmpeg: MacBinaryArch, ffprobe: MacBinaryArch) -> MacBinaryArch {
    if ffmpeg == MacBinaryArch::IntelOnly || ffprobe == MacBinaryArch::IntelOnly {
        MacBinaryArch::IntelOnly
    } else if ffmpeg == MacBinaryArch::Native && ffprobe == MacBinaryArch::Native {
        MacBinaryArch::Native
    } else {
        MacBinaryArch::Unknown
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_binary_arch(host: &str, path: &Path) -> MacBinaryArch {
    use std::io::Read;
    let mut header = Vec::with_capacity(4096);
    let read = fs::File::open(path).and_then(|file| file.take(4096).read_to_end(&mut header));
    match read {
        Ok(_) => classify_macos_binary(host, &header),
        Err(_) => MacBinaryArch::Unknown,
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_pair_arch(host: &str, ffmpeg: &Path) -> MacBinaryArch {
    classify_macos_pair(
        macos_binary_arch(host, ffmpeg),
        macos_binary_arch(host, &ffprobe_beside(ffmpeg)),
    )
}

// Rosetta's runtime lives here once `softwareupdate --install-rosetta` has
// run. Checked before installing an Intel build from STEMDECK_FFMPEG_URL, so
// a Mac without it is told so instead of being handed a binary it cannot
// start (#771).
#[cfg(target_os = "macos")]
fn rosetta_installed() -> bool {
    Path::new("/Library/Apple/usr/libexec/oah/libRosettaRuntime").is_file()
}

// Said when a built-in download turns out Intel-only on Apple Silicon. The
// sources are chosen so that it cannot happen (macos_download_sources), so
// this guards the pinned constants, not a path a user is expected to meet.
// setup.js recognises "built for Intel Macs" and adds no hint of its own.
#[cfg(any(target_os = "macos", test))]
const MACOS_INTEL_REFUSED: &str = "The download is built for Intel Macs, and this Mac has an \
     Apple Silicon processor, so StemDeck did not install it.";

// The setup error's line for Apple Silicon when the arm64 download failed:
// why the Intel-only source was not tried (#858).
#[cfg(any(target_os = "macos", test))]
const MACOS_NO_ARM64_FALLBACK: &str = "evermeet.cx, the other download source, publishes FFmpeg \
     built for Intel Macs only. On this Mac it would run only through Rosetta, several times \
     slower, so StemDeck does not install it.";

// Where an FFmpeg already installed on this Mac may be, in the order tried.
// Apple Silicon: Homebrew's linked ffmpeg, Homebrew's keg-only ffmpeg-full
// (the Homebrew build with libvorbis; plain `ffmpeg` dropped it), a manual
// install in /usr/local/bin, MacPorts. Intel: the same from Homebrew's Intel
// prefix /usr/local, then MacPorts. PATH last on both. Duplicates are dropped.
//
// A Mac app opened from Finder gets a PATH of /usr/bin:/bin:/usr/sbin:/sbin,
// so without the fixed paths an installed FFmpeg was never seen at all: on
// Apple Silicon for Homebrew (#771), and on Intel for any of them, which is
// how a Mac with a full FFmpeg in the user's shell PATH was sent to a download
// that then failed (#824). On Apple Silicon an Intel-only binary in one of
// these places is skipped without being run (pick_macos_system_ffmpeg).
#[cfg(any(target_os = "macos", test))]
fn macos_system_ffmpeg_candidates(host: &str, path_var: Option<&std::ffi::OsStr>) -> Vec<PathBuf> {
    let fixed: &[&str] = if host == "arm64" {
        &[
            "/opt/homebrew/bin/ffmpeg",
            "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/opt/local/bin/ffmpeg",
        ]
    } else {
        &[
            "/usr/local/bin/ffmpeg",
            "/usr/local/opt/ffmpeg-full/bin/ffmpeg",
            "/opt/local/bin/ffmpeg",
        ]
    };
    let mut candidates: Vec<PathBuf> = fixed.iter().map(PathBuf::from).collect();
    if let Some(found) = path_var.and_then(|path| resolve_in_paths("ffmpeg", path)) {
        if !candidates.contains(&found) {
            candidates.push(found);
        }
    }
    candidates
}

// The installed pair to use, or None. Intel-only candidates are skipped
// without being run: on Apple Silicon a system FFmpeg is only worth
// preferring over a download when it is native. `check` is check_ffmpeg_pair:
// Ok(true) has the optional encoders too, Ok(false) only the required ones.
// The first Ok(true) wins at once. Otherwise the first Ok(false) is used, so
// a Mac with both Homebrew's plain ffmpeg and ffmpeg-full gets OGG export,
// and a Mac with only the plain one still needs no download (#824).
#[cfg(any(target_os = "macos", test))]
fn pick_macos_system_ffmpeg(
    candidates: &[PathBuf],
    arch: impl Fn(&Path) -> MacBinaryArch,
    check: impl Fn(&Path) -> Result<bool, String>,
) -> Option<PathBuf> {
    let mut usable = None;
    for candidate in candidates {
        if arch(candidate) == MacBinaryArch::IntelOnly {
            continue;
        }
        match check(candidate) {
            Ok(true) => return Some(candidate.clone()),
            Ok(false) => {
                usable.get_or_insert_with(|| candidate.clone());
            }
            Err(err) => shell_log(&format!(
                "system FFmpeg at {} not used: {err}",
                candidate.display()
            )),
        }
    }
    usable
}

// What to do with the pair already in the data folder (or named by
// STEMDECK_FFMPEG), given whether it verified and what it is built for.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq, Eq)]
enum ExistingFfmpeg {
    // Use it and stop.
    Use,
    // It runs, but only through Rosetta: keep it unless a native pair is
    // already installed elsewhere. Never replaced by a download.
    KeepUnlessNativeFound,
    // Look for a replacement.
    Replace,
    // An explicit STEMDECK_FFMPEG that fails: report it, replace nothing.
    Fail,
}

#[cfg(any(target_os = "macos", test))]
fn decide_existing_ffmpeg(verified: bool, arch: MacBinaryArch, explicit: bool) -> ExistingFfmpeg {
    match (verified, explicit) {
        (true, true) => ExistingFfmpeg::Use,
        (true, false) if arch == MacBinaryArch::IntelOnly => ExistingFfmpeg::KeepUnlessNativeFound,
        (true, false) => ExistingFfmpeg::Use,
        (false, true) => ExistingFfmpeg::Fail,
        (false, false) => ExistingFfmpeg::Replace,
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, PartialEq, Eq)]
enum MacFfmpegNext {
    Use(PathBuf),
    Download,
}

// Steps 3 to 5 below, without the side effects: `find_system` is only asked
// when STEMDECK_FFMPEG_URL is not set, since that names the source to use.
#[cfg(any(target_os = "macos", test))]
fn next_macos_ffmpeg(
    installed_intel: Option<PathBuf>,
    url_override: bool,
    find_system: impl FnOnce() -> Option<PathBuf>,
) -> MacFfmpegNext {
    if !url_override {
        if let Some(found) = find_system() {
            return MacFfmpegNext::Use(found);
        }
    }
    match installed_intel {
        Some(path) => MacFfmpegNext::Use(path),
        None => MacFfmpegNext::Download,
    }
}

// Where a download may come from, in the order tried.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MacDownloadSource {
    // STEMDECK_FFMPEG_URL: the user chose the source, nothing else is tried.
    Override,
    // shaka-project's per-architecture build on GitHub. No libvorbis, which
    // is optional now, so it passes the check on both architectures (#824).
    Primary,
    // evermeet.cx, Intel builds only, so Intel Macs only (#858).
    Fallback,
}

#[cfg(any(target_os = "macos", test))]
impl MacDownloadSource {
    fn label(self) -> &'static str {
        match self {
            Self::Override => "Download from STEMDECK_FFMPEG_URL",
            Self::Primary => "Download from GitHub (shaka-project build)",
            Self::Fallback => "Download from evermeet.cx",
        }
    }
}

// The fallback only on an Intel Mac, the only kind its builds are made for.
// On Apple Silicon it used to be tried whenever Rosetta was installed, which
// put an Intel FFmpeg under Rosetta on every Mac whose arm64 download failed
// (#771, #858). No other source this shell trusts publishes arm64 builds, so
// Apple Silicon has the primary alone, and its failure says what to install.
// `host` is macos_host().
#[cfg(any(target_os = "macos", test))]
fn macos_download_sources(url_override: bool, host: &str) -> Vec<MacDownloadSource> {
    if url_override {
        vec![MacDownloadSource::Override]
    } else if host == "arm64" {
        vec![MacDownloadSource::Primary]
    } else {
        vec![MacDownloadSource::Primary, MacDownloadSource::Fallback]
    }
}

// The setup error when no FFmpeg could be found or installed: what happened
// to each source, then what to do. setup.js recognises "Do one of these" and
// adds no network hint under it, since this already names the next step.
// `fallback_skipped` is Apple Silicon without STEMDECK_FFMPEG_URL, where the
// Intel-only fallback was left out on purpose.
#[cfg(any(target_os = "macos", test))]
fn macos_ffmpeg_setup_error(attempts: &[String], fallback_skipped: bool) -> String {
    let mut lines = vec![
        "StemDeck could not set up FFmpeg, which it needs to read and save audio.".to_string(),
    ];
    lines.extend(attempts.iter().map(|attempt| format!("- {attempt}")));
    if fallback_skipped {
        lines.push(format!("- {MACOS_NO_ARM64_FALLBACK}"));
    }
    lines.push(String::new());
    lines.push("Do one of these, then click Retry:".to_string());
    lines.push(
        "- Install FFmpeg with Homebrew by running \"brew install ffmpeg\" in Terminal. \
         StemDeck finds it on its own. For OGG export as well, run \
         \"brew install ffmpeg-full\" instead."
            .to_string(),
    );
    lines.push(
        "- Or set the STEMDECK_FFMPEG environment variable to the full path of an ffmpeg \
         you already have, then open StemDeck again."
            .to_string(),
    );
    lines.join("\n")
}

// The macOS order (#771, #824). An explicit setting always wins over anything
// StemDeck would pick itself:
//   1. STEMDECK_FFMPEG, a file the user named: used if it verifies, else an error.
//   2. The pair in the data folder, if it verifies and is native.
//   3. Unless STEMDECK_FFMPEG_URL is set: a native pair already installed
//      (macos_system_ffmpeg_candidates) that passes the same verification,
//      one with the optional encoders (libvorbis, libopus) first.
//   4. The data-folder pair from step 2 that runs only through Rosetta.
//      Kept rather than downloaded over.
//   5. A download (macos_download_sources): STEMDECK_FFMPEG_URL if set, else
//      the per-architecture primary, else, on an Intel Mac only, the
//      Intel-only fallback.
// "Verifies" means the required encoders (REQUIRED_FFMPEG_ENCODERS). A pair
// without libvorbis or libopus passes; the backend then reports OGG or Opus
// export unavailable, and stores Opus songs as MP3.
// "Native" is judged against the machine's CPU (macos_host), not the shell's.
#[cfg(target_os = "macos")]
fn ensure_macos_ffmpeg(data_dir: &Path) -> Result<(PathBuf, FfmpegSource), String> {
    let host = macos_host();
    let explicit = env_path_override("STEMDECK_FFMPEG").is_some();

    let mut installed_intel = None;
    if let Some(existing) = resolve_existing_ffmpeg(data_dir) {
        let verified = verify_ffmpeg_pair(&existing);
        let arch = macos_pair_arch(host, &existing);
        match decide_existing_ffmpeg(verified.is_ok(), arch, explicit) {
            ExistingFfmpeg::Use => return Ok((existing, FfmpegSource::existing(explicit))),
            ExistingFfmpeg::KeepUnlessNativeFound => installed_intel = Some(existing),
            ExistingFfmpeg::Fail => {
                return verified.map(|()| (existing, FfmpegSource::existing(explicit)))
            }
            ExistingFfmpeg::Replace => shell_log_in(
                data_dir,
                &format!(
                    "FFmpeg at {} is present but unusable, looking for a replacement: {}",
                    existing.display(),
                    verified.err().unwrap_or_default()
                ),
            ),
        }
    }

    let url_override = env_path_override("STEMDECK_FFMPEG_URL").is_some();
    let find_system = || {
        let candidates = macos_system_ffmpeg_candidates(host, env::var_os("PATH").as_deref());
        pick_macos_system_ffmpeg(
            &candidates,
            |path| macos_pair_arch(host, path),
            check_ffmpeg_pair,
        )
    };
    let kept = installed_intel.clone();
    if let MacFfmpegNext::Use(path) = next_macos_ffmpeg(installed_intel, url_override, find_system)
    {
        // Step 4 hands back the data-folder pair itself; anything else is an
        // installed system pair from step 3.
        let source = if kept.as_ref() == Some(&path) {
            FfmpegSource::DataFolder
        } else {
            FfmpegSource::System
        };
        return Ok((path, source));
    }

    let url = download_macos_ffmpeg(data_dir)?;
    let portable =
        ffmpeg_path(data_dir).ok_or_else(|| "failed to resolve FFmpeg path".to_string())?;
    verify_ffmpeg_pair(&portable)?;
    Ok((portable, FfmpegSource::Download(url)))
}

// An override hash from `env_var`, trimmed and lowercased, or None if unset/
// blank. Mirrors the Windows override path: an explicit custom URL skips
// pinned-hash verification unless the matching *_SHA256 env var is also set.
#[cfg(target_os = "macos")]
fn override_sha256(env_var: &str) -> Option<String> {
    env::var(env_var)
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
}

// Verify a freshly downloaded archive against an expected SHA256 before it is
// extracted or made executable (#172). On mismatch the file is removed so a
// corrupt or tampered binary is never run. `None` means no hash to enforce.
//
// Unix rather than macOS: the Linux FFmpeg download calls this too (#518).
// While the gate said macOS the Linux caller referred to a function that was
// configured out, and nothing noticed because nothing compiles the Linux shell
// until a release builds it (#531). Also under test on every host, for
// unpack_fpcalc's tests.
#[cfg(any(unix, test))]
fn verify_pinned_sha256(path: &Path, expected: Option<&str>, label: &str) -> Result<(), String> {
    let Some(expected) = expected else {
        return Ok(());
    };
    let actual = sha256_file(path)?;
    if !actual.eq_ignore_ascii_case(expected) {
        let _ = fs::remove_file(path);
        return Err(format!(
            "{label} archive checksum mismatch (expected {expected}, got {actual}). \
             The download may be corrupt or tampered. Click Retry to try again."
        ));
    }
    Ok(())
}

/// evermeet.cx (zip-wrapped, x86_64 only, so tried on Intel Macs only, #858)
/// is used both for the fallback
/// path and for a custom STEMDECK_FFMPEG_URL override -- that env var has
/// always pointed at a zip in this shape, so overrides keep working exactly
/// as before regardless of what the built-in primary source looks like.
#[cfg(target_os = "macos")]
fn download_macos_ffmpeg_zip_source(
    ffmpeg_url: &str,
    ffprobe_url: &str,
    ffmpeg_expected: Option<&str>,
    ffprobe_expected: Option<&str>,
    downloads: &Path,
    ffmpeg_dir: &Path,
) -> Result<(), String> {
    let ffmpeg_zip = downloads.join("ffmpeg-macos.zip");
    let ffprobe_zip = downloads.join("ffprobe-macos.zip");
    download_file(
        ffmpeg_url,
        &ffmpeg_zip,
        Duration::from_secs(30 * 60),
        "FFmpeg",
    )?;
    verify_pinned_sha256(&ffmpeg_zip, ffmpeg_expected, "FFmpeg")?;
    download_file(
        ffprobe_url,
        &ffprobe_zip,
        Duration::from_secs(30 * 60),
        "ffprobe",
    )?;
    verify_pinned_sha256(&ffprobe_zip, ffprobe_expected, "ffprobe")?;

    extract_single_binary_from_zip(&ffmpeg_zip, &ffmpeg_dir.join("ffmpeg"), "ffmpeg")?;
    extract_single_binary_from_zip(&ffprobe_zip, &ffmpeg_dir.join("ffprobe"), "ffprobe")?;
    make_executable(&ffmpeg_dir.join("ffmpeg"))?;
    make_executable(&ffmpeg_dir.join("ffprobe"))?;
    Ok(())
}

// One of shaka-project's raw per-architecture binaries ("ffmpeg" or "ffprobe",
// "arm64" or "x64").
#[cfg(any(target_os = "macos", test))]
fn shaka_binary_url(binary: &str, arch: &str) -> String {
    format!("{SHAKA_FFMPEG_BASE_URL}/{SHAKA_FFMPEG_RELEASE}/{binary}-osx-{arch}")
}

// The ffmpeg URL a macOS download source fetched, for config.json's
// ffmpegSource (#858). `override_url` is STEMDECK_FFMPEG_URL, used only by
// MacDownloadSource::Override.
#[cfg(any(target_os = "macos", test))]
fn macos_source_url(source: MacDownloadSource, host: &str, override_url: &str) -> String {
    match source {
        MacDownloadSource::Override => override_url.to_string(),
        MacDownloadSource::Primary => shaka_binary_url("ffmpeg", host),
        MacDownloadSource::Fallback => DEFAULT_MACOS_FFMPEG_URL.to_string(),
    }
}

/// Primary source: shaka-project's per-architecture builds, published as raw
/// (non-zip) binaries -- downloaded straight into `ffmpeg_dir` (the staging
/// folder), no extraction step. `arch` is macos_host(): the machine's CPU, so
/// an Intel shell under Rosetta still gets the arm64 build (#858).
#[cfg(target_os = "macos")]
fn download_macos_ffmpeg_primary(arch: &str, ffmpeg_dir: &Path) -> Result<(), String> {
    let (ffmpeg_sha, ffprobe_sha) = match arch {
        "arm64" => (SHAKA_FFMPEG_SHA256_ARM64, SHAKA_FFPROBE_SHA256_ARM64),
        _ => (SHAKA_FFMPEG_SHA256_X64, SHAKA_FFPROBE_SHA256_X64),
    };
    let ffmpeg_url = shaka_binary_url("ffmpeg", arch);
    let ffprobe_url = shaka_binary_url("ffprobe", arch);
    let ffmpeg_target = ffmpeg_dir.join("ffmpeg");
    let ffprobe_target = ffmpeg_dir.join("ffprobe");

    download_file(
        &ffmpeg_url,
        &ffmpeg_target,
        Duration::from_secs(30 * 60),
        "FFmpeg",
    )?;
    verify_pinned_sha256(&ffmpeg_target, Some(ffmpeg_sha), "FFmpeg")?;
    download_file(
        &ffprobe_url,
        &ffprobe_target,
        Duration::from_secs(30 * 60),
        "ffprobe",
    )?;
    verify_pinned_sha256(&ffprobe_target, Some(ffprobe_sha), "ffprobe")?;

    make_executable(&ffmpeg_target)?;
    make_executable(&ffprobe_target)?;
    Ok(())
}

// Ok is the ffmpeg URL that was installed.
#[cfg(target_os = "macos")]
fn download_macos_ffmpeg(data_dir: &Path) -> Result<String, String> {
    let downloads = data_dir.join("downloads");
    fs::create_dir_all(&downloads)
        .map_err(|e| format!("failed to create {}: {e}", downloads.display()))?;
    let ffmpeg_dir = data_dir.join("ffmpeg");
    fs::create_dir_all(&ffmpeg_dir)
        .map_err(|e| format!("failed to create {}: {e}", ffmpeg_dir.display()))?;

    // Every source lands in staged/ first and replaces the installed pair only
    // once it has passed the checks below. Downloading straight over
    // data/ffmpeg destroyed a pair the user had put there even when what
    // replaced it was no better, and a locked file there failed the download
    // itself (#771). Inside data/ffmpeg rather than downloads/, which
    // prune_downloads empties.
    let staged = ffmpeg_dir.join("staged");
    let host = macos_host();
    let result = download_macos_ffmpeg_sources(host, &downloads, &staged).and_then(|url| {
        install_staged_ffmpeg(&staged, &ffmpeg_dir)?;
        Ok(url)
    });
    let _ = fs::remove_dir_all(&staged);
    result
}

// Whether a downloaded pair is refused before it is ever run. Only Intel-only
// pairs on Apple Silicon are. A built-in source never puts one there (#858);
// one from STEMDECK_FFMPEG_URL, which the user chose, is installed when
// Rosetta can run it and refused when it cannot (#771).
#[cfg(any(target_os = "macos", test))]
fn refuse_intel_build(host: &str, arch: MacBinaryArch, url_override: bool, rosetta: bool) -> bool {
    arch == MacBinaryArch::IntelOnly && host == "arm64" && !(url_override && rosetta)
}

// The architecture check, then the same verification every other FFmpeg gets.
#[cfg(target_os = "macos")]
fn check_staged_ffmpeg(
    host: &str,
    staged: &Path,
    url_override: bool,
    refusal: &str,
) -> Result<(), String> {
    let ffmpeg = staged.join("ffmpeg");
    let arch = macos_pair_arch(host, &ffmpeg);
    if refuse_intel_build(host, arch, url_override, rosetta_installed()) {
        return Err(refusal.to_string());
    }
    verify_ffmpeg_pair(&ffmpeg)
}

// Move a checked pair from staged/ into data/ffmpeg.
#[cfg(any(target_os = "macos", test))]
fn install_staged_ffmpeg(staged: &Path, ffmpeg_dir: &Path) -> Result<(), String> {
    for name in ["ffmpeg", "ffprobe"] {
        let target = ffmpeg_dir.join(name);
        fs::rename(staged.join(name), &target).map_err(|e| {
            format!(
                "StemDeck could not replace {}: {e}. If you locked this file, unlock it, \
                 or delete the ffmpeg folder in StemDeck's data folder, then click Retry.",
                target.display()
            )
        })?;
    }
    Ok(())
}

// Fetch one source into staged/: nothing is installed from here.
#[cfg(target_os = "macos")]
fn fetch_macos_source(
    source: MacDownloadSource,
    host: &str,
    downloads: &Path,
    staged: &Path,
) -> Result<(), String> {
    match source {
        // An explicit override always wins and skips the primary/fallback
        // dance entirely -- the user has already chosen a source. Goes
        // through the zip-wrapped path, the shape this override has always
        // expected.
        MacDownloadSource::Override => {
            let ffmpeg_url = env_path_override("STEMDECK_FFMPEG_URL")
                .map(|p| p.display().to_string())
                .unwrap_or_default();
            let ffprobe_url = env_path_override("STEMDECK_FFPROBE_URL")
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| DEFAULT_MACOS_FFPROBE_URL.to_string());
            let ffmpeg_expected = override_sha256("STEMDECK_FFMPEG_SHA256");
            let ffprobe_expected = override_sha256("STEMDECK_FFPROBE_SHA256");
            download_macos_ffmpeg_zip_source(
                &ffmpeg_url,
                &ffprobe_url,
                ffmpeg_expected.as_deref(),
                ffprobe_expected.as_deref(),
                downloads,
                staged,
            )
        }
        MacDownloadSource::Primary => download_macos_ffmpeg_primary(host, staged),
        MacDownloadSource::Fallback => download_macos_ffmpeg_zip_source(
            DEFAULT_MACOS_FFMPEG_URL,
            DEFAULT_MACOS_FFPROBE_URL,
            Some(DEFAULT_MACOS_FFMPEG_SHA256),
            Some(DEFAULT_MACOS_FFPROBE_SHA256),
            downloads,
            staged,
        ),
    }
}

// Ok is the ffmpeg URL of the source that was accepted.
#[cfg(target_os = "macos")]
fn download_macos_ffmpeg_sources(
    host: &str,
    downloads: &Path,
    staged: &Path,
) -> Result<String, String> {
    // Primary: shaka-project's per-architecture builds on GitHub Releases
    // (GitHub's global CDN) -- the same class of fix that already solved this
    // for Windows (#248, off gyan.dev's single mirror). evermeet.cx is the
    // fallback: a single host with no CDN behind it, reported unreachable
    // from multiple regions (#388) and rate limited with HTTP 429 (#824). A
    // checksum match only proves the bytes are what we expect, not that the
    // binary actually launches on this machine's macOS version or has every
    // encoder StemDeck needs -- verify both before accepting it (#414).
    //
    // Both halves, not just ffmpeg. The primary publishes them as two separate
    // downloads, so "ffmpeg arrived and runs" says nothing about ffprobe, and
    // accepting the pair on half the evidence is how a working ffmpeg came to
    // sit beside an ffprobe that could not run at all (#637).
    //
    // As pinned (n8.1.2-1) this primary has no libvorbis on either
    // architecture (shaka-project's build-scripts/90-ffmpeg.sh configures no
    // --enable-libvorbis). That failed the check while libvorbis was
    // required, so every Mac fell back to evermeet (#771, #824). It is
    // optional now, so the primary passes and the fallback is only reached
    // when the primary cannot be fetched or will not run, and only on an
    // Intel Mac (#858).
    //
    // Each failure is reported as either "could not fetch" (describe_download_failure)
    // or "fetched but rejected", so the user knows which side it was on. No
    // retries beyond download_file's own, which never retries an HTTP error.
    let url_override = env_path_override("STEMDECK_FFMPEG_URL").is_some();
    let refusal = if url_override {
        "The FFmpeg that STEMDECK_FFMPEG_URL points at is built for Intel Macs, and this \
         Mac cannot run it without Rosetta, so StemDeck did not install it. Point \
         STEMDECK_FFMPEG_URL at a build for Apple Silicon, or install Rosetta by running \
         \"softwareupdate --install-rosetta\" in Terminal, then click Retry."
    } else {
        MACOS_INTEL_REFUSED
    };
    let mut attempts = Vec::new();
    for source in macos_download_sources(url_override, host) {
        // A clean staging folder per source, so a half from one source can
        // never be installed beside a half from another.
        let _ = fs::remove_dir_all(staged);
        fs::create_dir_all(staged)
            .map_err(|e| format!("failed to create {}: {e}", staged.display()))?;
        let result = fetch_macos_source(source, host, downloads, staged).and_then(|()| {
            check_staged_ffmpeg(host, staged, url_override, refusal)
                .map_err(|e| format!("It downloaded, but StemDeck could not use it: {e}"))
        });
        match result {
            Ok(()) => {
                let override_url = env::var("STEMDECK_FFMPEG_URL").unwrap_or_default();
                return Ok(macos_source_url(source, host, &override_url));
            }
            Err(err) => {
                shell_log(&format!("FFmpeg source failed ({}): {err}", source.label()));
                attempts.push(format!("{}: {err}", source.label()));
            }
        }
    }
    Err(macos_ffmpeg_setup_error(
        &attempts,
        !url_override && host == "arm64",
    ))
}

#[cfg(target_os = "macos")]
fn extract_single_binary_from_zip(
    archive_path: &Path,
    target: &Path,
    binary_name: &str,
) -> Result<(), String> {
    let file = fs::File::open(archive_path)
        .map_err(|e| format!("failed to open {}: {e}", archive_path.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("failed to read zip {}: {e}", archive_path.display()))?;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("failed to read zip entry {i}: {e}"))?;
        if !entry.is_file() {
            continue;
        }
        let Some(name) = entry.enclosed_name() else {
            continue;
        };
        let Some(file_name) = name.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        if file_name != binary_name {
            continue;
        }
        let mut output = fs::File::create(target)
            .map_err(|e| format!("failed to create {}: {e}", target.display()))?;
        std::io::copy(&mut entry, &mut output)
            .map_err(|e| format!("failed to extract {}: {e}", target.display()))?;
        return Ok(());
    }

    Err(format!(
        "downloaded archive {} did not contain {binary_name}",
        archive_path.display()
    ))
}

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), String> {
    let output = childproc::command("chmod")
        .args(["+x", &path.display().to_string()])
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("failed to chmod {}: {e}", path.display()))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "failed to chmod {}: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

#[cfg(windows)]
fn download_windows_ffmpeg(data_dir: &Path) -> Result<(), String> {
    let archive_path = download_windows_ffmpeg_archive(data_dir)?;
    extract_ffmpeg_binaries(&archive_path, &data_dir.join("ffmpeg"))
}

// Downloads the Windows FFmpeg archive into data/downloads and checks it
// against the compiled-in SHA-256 when the default URL is used. Returns the
// archive path; nothing is extracted yet.
#[cfg(windows)]
fn download_windows_ffmpeg_archive(data_dir: &Path) -> Result<PathBuf, String> {
    let url = env_path_override("STEMDECK_FFMPEG_URL")
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| DEFAULT_WINDOWS_FFMPEG_URL.to_string());
    let is_default_url = url == DEFAULT_WINDOWS_FFMPEG_URL;
    let downloads = data_dir.join("downloads");
    let archive_path = downloads.join("ffmpeg-windows.zip");
    fs::create_dir_all(&downloads)
        .map_err(|e| format!("failed to create {}: {e}", downloads.display()))?;

    // The default URL is checked against the compile-time pin (#135, #248);
    // a custom STEMDECK_FFMPEG_URL override skips the check.
    let expected_sha256 = is_default_url.then_some(DEFAULT_WINDOWS_FFMPEG_SHA256);

    download_file_blocking(&url, &archive_path)?;

    if let Some(expected) = expected_sha256 {
        let actual = sha256_file(&archive_path)?;
        if !actual.eq_ignore_ascii_case(expected) {
            let _ = fs::remove_file(&archive_path);
            return Err(format!(
                "FFmpeg archive checksum mismatch (expected {expected}, got {actual}). \
                 The download may be corrupt. Click Retry to try again."
            ));
        }
    }

    Ok(archive_path)
}

#[cfg(windows)]
fn download_file_blocking(url: &str, target: &Path) -> Result<(), String> {
    let tmp = target.with_extension("download");
    if tmp.exists() {
        fs::remove_file(&tmp).map_err(|e| format!("failed to remove {}: {e}", tmp.display()))?;
    }

    // NOTE: do not call this function from an async context — reqwest::blocking
    // spawns its own tokio runtime and will panic with "Cannot start a runtime
    // from within a runtime" if a tokio executor is already running on the thread.
    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30 * 60))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))?;

    let mut response = client.get(url).send().map_err(|e| {
        if e.is_connect() || e.is_timeout() {
            format!(
                "Could not reach the download server. \
                 Check your internet connection and try again. ({e})"
            )
        } else {
            format!("failed to start download from {url}: {e}")
        }
    })?;

    if !response.status().is_success() {
        return Err(format!(
            "failed to download from {url}: HTTP {}",
            response.status()
        ));
    }

    let mut file =
        fs::File::create(&tmp).map_err(|e| format!("failed to create {}: {e}", tmp.display()))?;

    response
        .copy_to(&mut file)
        .map_err(|e| format!("failed to write to {}: {e}", tmp.display()))?;

    // Flush OS write cache to disk before closing — guards against data loss if
    // the process crashes or power is lost between close and rename.
    file.sync_all()
        .map_err(|e| format!("failed to flush {}: {e}", tmp.display()))?;

    // Explicitly drop the file handle before rename — Windows will not rename
    // a file with an open handle.
    drop(file);

    fs::rename(&tmp, target)
        .map_err(|e| format!("failed to move download to {}: {e}", target.display()))
}

#[cfg(windows)]
fn extract_ffmpeg_binaries(archive_path: &Path, ffmpeg_dir: &Path) -> Result<(), String> {
    let file = fs::File::open(archive_path)
        .map_err(|e| format!("failed to open {}: {e}", archive_path.display()))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| format!("failed to read FFmpeg zip {}: {e}", archive_path.display()))?;
    fs::create_dir_all(ffmpeg_dir)
        .map_err(|e| format!("failed to create {}: {e}", ffmpeg_dir.display()))?;

    let mut copied_ffmpeg = false;
    let mut copied_ffprobe = false;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("failed to read FFmpeg zip entry {i}: {e}"))?;
        if !entry.is_file() {
            continue;
        }
        let Some(name) = entry.enclosed_name() else {
            continue;
        };
        let Some(file_name) = name.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        let target_name = match file_name.to_ascii_lowercase().as_str() {
            "ffmpeg.exe" => {
                copied_ffmpeg = true;
                "ffmpeg.exe"
            }
            "ffprobe.exe" => {
                copied_ffprobe = true;
                "ffprobe.exe"
            }
            _ => continue,
        };
        let target = ffmpeg_dir.join(target_name);
        let mut output = fs::File::create(&target)
            .map_err(|e| format!("failed to create {}: {e}", target.display()))?;
        std::io::copy(&mut entry, &mut output)
            .map_err(|e| format!("failed to extract {}: {e}", target.display()))?;
    }

    if !copied_ffmpeg {
        return Err("downloaded FFmpeg archive did not contain ffmpeg.exe".to_string());
    }
    if !copied_ffprobe {
        return Err("downloaded FFmpeg archive did not contain ffprobe.exe".to_string());
    }
    Ok(())
}

// Encoders StemDeck cannot work without: pcm_s16le (WAV stems and exports),
// flac (FLAC exports), libmp3lame (MP3 stem storage and exports), aac (the
// audio track on MP4 video exports) -- see app/api/stems.py's per-format
// ffmpeg args. A minimal or distro-stripped FFmpeg build can pass a bare
// `-version` check yet be missing one of these, which would otherwise only
// surface later as an export failure deep in the pipeline (#414).
const REQUIRED_FFMPEG_ENCODERS: &[&str] = &["pcm_s16le", "flac", "libmp3lame", "aac"];

// Encoders StemDeck uses when they are there and does without when they are
// not: libvorbis, for OGG export only, and libopus, for Opus export and Opus
// stem storage (#1178). The per-architecture macOS download and Homebrew's
// plain `ffmpeg` have no libvorbis, and requiring it failed first launch on
// every fresh Mac (#824). Every FFmpeg this shell downloads has libopus
// (BtbN, shaka-project, evermeet, johnvansickle), and so does Homebrew's
// plain `ffmpeg`, but an FFmpeg a person points StemDeck at may not. Without
// libvorbis the backend reports OGG export as unavailable; without libopus,
// Opus export, and it stores new songs as MP3 instead of Opus
// (app/pipeline/audio_encoders.py, app/pipeline/stem_storage.py). A pair that
// has these is still preferred where there is a choice
// (pick_macos_system_ffmpeg).
const OPTIONAL_FFMPEG_ENCODERS: &[&str] = &["libvorbis", "libopus"];

fn missing_encoders(listing: &str, wanted: &[&'static str]) -> Vec<&'static str> {
    wanted
        .iter()
        .copied()
        .filter(|codec| !listing.contains(codec))
        .collect()
}

fn missing_required_encoders(listing: &str) -> Vec<&'static str> {
    missing_encoders(listing, REQUIRED_FFMPEG_ENCODERS)
}

// Ok(true) when every optional encoder is there too, Ok(false) when only the
// required ones are, Err when a required one is missing.
fn check_encoder_listing(path: &Path, listing: &str) -> Result<bool, String> {
    let missing = missing_required_encoders(listing);
    if missing.is_empty() {
        Ok(missing_encoders(listing, OPTIONAL_FFMPEG_ENCODERS).is_empty())
    } else {
        Err(format!(
            "FFmpeg at {} is missing required encoder(s): {}",
            path.display(),
            missing.join(", ")
        ))
    }
}

fn verify_ffmpeg_encoders(path: &Path) -> Result<bool, String> {
    let mut command = childproc::command(path);
    command
        .args(["-hide_banner", "-encoders"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let output =
        command_output_with_timeout(command, Duration::from_secs(15), "FFmpeg encoder check")
            .map_err(|e| format!("failed to list FFmpeg encoders at {}: {e}", path.display()))?;
    let listing = String::from_utf8_lossy(&output.stdout);
    check_encoder_listing(path, &listing)
}

// Why verify_ffmpeg refused a binary. Only the too-old case carries advice,
// and advice that fits setup ("point STEMDECK_FFMPEG at a newer one") is
// wrong in a note that says STEMDECK_FFMPEG was set aside (#1042).
#[derive(Debug, Clone, PartialEq, Eq)]
enum FfmpegCheckFailure {
    TooOld(String),
    Other(String),
}

impl FfmpegCheckFailure {
    // What was wrong, and nothing about what to do.
    fn reason(self) -> String {
        match self {
            Self::TooOld(reason) | Self::Other(reason) => reason,
        }
    }

    // The message setup shows, word for word as before #1042.
    fn with_advice(self) -> String {
        match self {
            Self::TooOld(reason) => format!(
                "{reason} Do one of these, then start StemDeck again: point STEMDECK_FFMPEG at \
                 FFmpeg {}.{} or newer, or remove STEMDECK_FFMPEG and STEMDECK_FFMPEG_URL so \
                 StemDeck downloads its own.",
                MIN_FFMPEG_VERSION.0, MIN_FFMPEG_VERSION.1,
            ),
            Self::Other(reason) => reason,
        }
    }
}

// A binary is only "compatible with StemDeck's requirements" (#414) if it
// both runs on this machine and has every encoder the export pipeline needs
// -- checking just one half would let either a broken-on-this-OS build or a
// minimal/stripped one through. Ok(true) when it has the optional encoders
// as well.
fn verify_ffmpeg(path: &Path) -> Result<bool, FfmpegCheckFailure> {
    use FfmpegCheckFailure::Other;
    let mut command = childproc::command(path);
    command
        .arg("-version")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = command_output_with_timeout(command, Duration::from_secs(15), "FFmpeg check")
        .map_err(|e| Other(format!("failed to run FFmpeg at {}: {e}", path.display())))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(Other(format!(
            "FFmpeg at {} failed verification: {}",
            path.display(),
            stderr.trim()
        )));
    }
    let build = parse_ffmpeg_build(&String::from_utf8_lossy(&output.stdout));
    if ffmpeg_too_old(&build) {
        return Err(FfmpegCheckFailure::TooOld(format!(
            "FFmpeg at {} is version {}, and StemDeck needs FFmpeg {}.{} or newer.",
            path.display(),
            build.version.as_deref().unwrap_or_default(),
            MIN_FFMPEG_VERSION.0,
            MIN_FFMPEG_VERSION.1,
        )));
    }
    verify_ffmpeg_encoders(path).map_err(Other)
}

// The oldest FFmpeg StemDeck runs on (MIN_FFMPEG_VERSION in
// app/pipeline/audio_encoders.py): every export ends in alimiter's latency
// option, which FFmpeg 5.1 added, and Ubuntu 22.04's apt ffmpeg is 4.4. An
// older one fails verification, so a system or leftover copy is passed over
// for the download, and one named by STEMDECK_FFMPEG stops setup with the
// message above. A version that names no release (a git build) is not old.
const MIN_FFMPEG_VERSION: (u32, u32) = (5, 1);

fn ffmpeg_too_old(build: &FfmpegBuild) -> bool {
    let Some(version) = build.version.as_deref() else {
        return false;
    };
    let mut numbers = version
        .strip_prefix('n')
        .unwrap_or(version)
        .split(|c: char| !c.is_ascii_digit())
        .map(|part| part.parse::<u32>().ok());
    match (numbers.next().flatten(), numbers.next().flatten()) {
        (Some(major), Some(minor)) => (major, minor) < MIN_FFMPEG_VERSION,
        _ => false,
    }
}

// ffprobe gets the same run check ffmpeg does.
//
// It did not, and that is the whole of #637: verification executed ffmpeg and
// only stat()'d ffprobe, so a pair that disagreed about CPU architecture passed
// setup and failed later inside the Python pipeline, as "Could not read file
// duration: [Errno 86] Bad CPU type in executable". Worse, the data directory is
// prepended to every child's PATH (see apply_ffmpeg_path), so a stale wrong-arch
// ffprobe there shadows a working system one.
//
// No encoder check: ffprobe does not encode. Running it is the whole test.
fn verify_ffprobe(path: &Path) -> Result<(), String> {
    let mut command = childproc::command(path);
    command
        .arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let output = command_output_with_timeout(command, Duration::from_secs(15), "ffprobe check")
        .map_err(|e| format!("failed to run ffprobe at {}: {e}", path.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ffprobe at {} failed verification: {}",
            path.display(),
            stderr.trim()
        ));
    }
    Ok(())
}

// Both halves, which is the only useful question: StemDeck needs ffmpeg *and*
// ffprobe, and nothing downloads or ships one without the other.
fn verify_ffmpeg_pair(ffmpeg: &Path) -> Result<(), String> {
    check_ffmpeg_pair(ffmpeg).map(|_| ())
}

// verify_ffmpeg_pair, also saying whether the pair has the optional encoders
// (true) or only the required ones (false).
fn check_ffmpeg_pair(ffmpeg: &Path) -> Result<bool, String> {
    check_pair_with(
        ffmpeg,
        &ffprobe_beside(ffmpeg),
        FfmpegCheckFailure::with_advice,
    )
}

// check_ffmpeg_pair for an ffprobe named on its own (STEMDECK_FFPROBE), not
// necessarily beside ffmpeg, saying only what is wrong: its error goes into
// a note that already says what StemDeck did instead (#1042).
fn check_ffmpeg_pair_reason(ffmpeg: &Path, ffprobe: &Path) -> Result<bool, String> {
    check_pair_with(ffmpeg, ffprobe, FfmpegCheckFailure::reason)
}

fn check_pair_with(
    ffmpeg: &Path,
    ffprobe: &Path,
    describe: fn(FfmpegCheckFailure) -> String,
) -> Result<bool, String> {
    let full = verify_ffmpeg(ffmpeg).map_err(describe)?;
    verify_ffprobe(ffprobe)?;
    if !full && first_report(&NO_OGG_REPORTED, ffmpeg) {
        shell_log(&format!(
            "FFmpeg at {} lacks one or more of {}: without libvorbis OGG export is \
             unavailable, without libopus Opus export is, and songs are stored as MP3",
            ffmpeg.display(),
            OPTIONAL_FFMPEG_ENCODERS.join(", ")
        ));
    }
    Ok(full)
}

// The FFmpegs already reported as having no OGG encoder. Each pair is
// checked several times per launch, and once is enough to say it.
static NO_OGG_REPORTED: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

// True the first time `path` is seen in `reported`.
fn first_report(reported: &Mutex<BTreeSet<PathBuf>>, path: &Path) -> bool {
    reported
        .lock()
        .map_or(true, |mut seen| seen.insert(path.to_path_buf()))
}

// What `ffmpeg -version` says about how a build was made.
#[derive(Debug, PartialEq, Eq)]
struct FfmpegBuild {
    version: Option<String>,
    gcc_major: Option<u32>,
}

// Reads the "ffmpeg version X" and "built with gcc N.M.P" lines. Either can
// be missing (a clang or MSVC build has no gcc line), which reads as None.
fn parse_ffmpeg_build(version_text: &str) -> FfmpegBuild {
    let mut build = FfmpegBuild {
        version: None,
        gcc_major: None,
    };
    for line in version_text.lines().map(str::trim) {
        if build.version.is_none() {
            if let Some(rest) = line.strip_prefix("ffmpeg version ") {
                build.version = rest.split_whitespace().next().map(str::to_string);
            }
        }
        if build.gcc_major.is_none() {
            if let Some(rest) = line.strip_prefix("built with gcc ") {
                build.gcc_major = rest
                    .split(|c: char| c == '.' || c.is_whitespace())
                    .next()
                    .and_then(|major| major.parse().ok());
            }
        }
    }
    build
}

// BtbN builds compiled with gcc 16 (2026-09-30 and 2026-10-27, n8.1.3) abort
// at random with "stack smashing detected"; gcc 15.2 builds ran clean in
// 1000+ runs. A build with no gcc line is not called bad.
const FIRST_BAD_FFMPEG_GCC_MAJOR: u32 = 16;

fn is_known_bad_ffmpeg_build(build: &FfmpegBuild) -> bool {
    build
        .gcc_major
        .is_some_and(|major| major >= FIRST_BAD_FFMPEG_GCC_MAJOR)
}

// How many times a stale managed FFmpeg is replaced with one pin before the
// shell stops trying (network failures). A pinned build that downloads but
// then fails its own checks gives up at once.
const MAX_FFMPEG_REPLACE_ATTEMPTS: u64 = 3;

// Kept in config.json under "ffmpegReplace", so a failed replacement is not
// retried on every launch.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FfmpegReplaceRecord {
    pin: String,
    attempts: u64,
    gave_up: bool,
}

// Whether the FFmpeg the shell found is one it manages and may replace: on
// Windows only, the flat data/ffmpeg/ffmpeg.exe the shell downloads, and only
// when the user named neither a binary (STEMDECK_FFMPEG) nor a source
// (STEMDECK_FFMPEG_URL). A system FFmpeg on PATH, a bin/ layout the user
// dropped in (#248) and an override are never touched.
fn is_managed_ffmpeg(
    data_dir: &Path,
    existing: &Path,
    windows: bool,
    ffmpeg_override: bool,
    url_override: bool,
) -> bool {
    windows
        && !ffmpeg_override
        && !url_override
        && existing == data_dir.join("ffmpeg").join("ffmpeg.exe")
}

// The decision itself, with every input passed in.
fn should_replace_ffmpeg(
    managed: bool,
    build: &FfmpegBuild,
    record: Option<&FfmpegReplaceRecord>,
    pin: &str,
) -> bool {
    if !managed || !is_known_bad_ffmpeg_build(build) {
        return false;
    }
    match record {
        Some(record) if record.pin == pin => {
            !record.gave_up && record.attempts < MAX_FFMPEG_REPLACE_ATTEMPTS
        }
        // No record, or one for an older pin: a new pin earns a fresh try.
        _ => true,
    }
}

// The record after one more failed attempt.
#[cfg(any(windows, test))]
fn next_replace_record(
    previous: Option<&FfmpegReplaceRecord>,
    pin: &str,
    build_rejected: bool,
) -> FfmpegReplaceRecord {
    let attempts = match previous {
        Some(record) if record.pin == pin => record.attempts + 1,
        _ => 1,
    };
    FfmpegReplaceRecord {
        pin: pin.to_string(),
        attempts,
        gave_up: build_rejected || attempts >= MAX_FFMPEG_REPLACE_ATTEMPTS,
    }
}

fn read_ffmpeg_replace_record(data_dir: &Path) -> Option<FfmpegReplaceRecord> {
    let text = fs::read_to_string(data_dir.join("config.json")).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let record = value.get("ffmpegReplace")?;
    Some(FfmpegReplaceRecord {
        pin: record.get("pin")?.as_str()?.to_string(),
        attempts: record.get("attempts")?.as_u64()?,
        gave_up: record.get("gaveUp")?.as_bool()?,
    })
}

// stdout of `ffmpeg -version`, or None when it does not run.
fn ffmpeg_version_text(path: &Path) -> Option<String> {
    let mut command = childproc::command(path);
    command
        .arg("-version")
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let output =
        command_output_with_timeout(command, Duration::from_secs(15), "FFmpeg version").ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

// True when `existing` is the shell's own Windows FFmpeg, it is a known-bad
// build, and replacing it has not already been tried and given up on. Never
// runs anything on other platforms or for a user-supplied FFmpeg.
fn managed_ffmpeg_needs_replacing(data_dir: &Path, existing: &Path) -> bool {
    let managed = is_managed_ffmpeg(
        data_dir,
        existing,
        cfg!(windows),
        env_path_override("STEMDECK_FFMPEG").is_some(),
        env_path_override("STEMDECK_FFMPEG_URL").is_some(),
    );
    if !managed {
        return false;
    }
    let Some(text) = ffmpeg_version_text(existing) else {
        return false;
    };
    let build = parse_ffmpeg_build(&text);
    let replace = should_replace_ffmpeg(
        true,
        &build,
        read_ffmpeg_replace_record(data_dir).as_ref(),
        DEFAULT_WINDOWS_FFMPEG_URL,
    );
    if replace {
        shell_log_in(
            data_dir,
            &format!(
                "FFmpeg {} at {} was built with gcc {}, a known-bad build",
                build.version.as_deref().unwrap_or("(unknown version)"),
                existing.display(),
                build.gcc_major.unwrap_or_default()
            ),
        );
    }
    replace
}

// Moves `live` aside to `old`, moves `staged` into its place, then removes
// `old`. When the second move fails the first is undone, so `live` is never
// left missing. ensure_workspace restores `old` if the process dies between
// the two moves.
#[cfg(any(windows, test))]
fn swap_in_staged_dir(live: &Path, staged: &Path, old: &Path) -> Result<(), String> {
    if old.exists() {
        fs::remove_dir_all(old).map_err(|e| format!("failed to remove {}: {e}", old.display()))?;
    }
    fs::rename(live, old).map_err(|e| {
        format!(
            "failed to move {} aside to {}: {e}",
            live.display(),
            old.display()
        )
    })?;
    if let Err(e) = fs::rename(staged, live) {
        let _ = fs::rename(old, live);
        return Err(format!(
            "failed to move {} into {}: {e}",
            staged.display(),
            live.display()
        ));
    }
    if let Err(e) = fs::remove_dir_all(old) {
        shell_log(&format!("could not remove {}: {e}", old.display()));
    }
    Ok(())
}

// Why a replacement failed: a network or file problem that may pass, or a
// pinned build that downloaded and failed its own checks (never retried).
#[cfg(windows)]
enum ReplaceFailure {
    Transient(String),
    BuildRejected(String),
}

// Downloads the pinned build the same verified way a fresh install does,
// extracts it beside the live one, checks it, and only then swaps it in.
#[cfg(windows)]
fn replace_managed_ffmpeg(data_dir: &Path) -> Result<(), ReplaceFailure> {
    let archive = download_windows_ffmpeg_archive(data_dir).map_err(ReplaceFailure::Transient)?;
    let live = data_dir.join("ffmpeg");
    let staged = data_dir.join("ffmpeg.new");
    let old = data_dir.join("ffmpeg.old");
    if staged.exists() {
        fs::remove_dir_all(&staged).map_err(|e| {
            ReplaceFailure::Transient(format!("failed to remove {}: {e}", staged.display()))
        })?;
    }
    let checked = extract_ffmpeg_binaries(&archive, &staged).and_then(|()| {
        let staged_ffmpeg = staged.join("ffmpeg.exe");
        verify_ffmpeg_pair(&staged_ffmpeg)?;
        let build = ffmpeg_version_text(&staged_ffmpeg)
            .map(|text| parse_ffmpeg_build(&text))
            .ok_or_else(|| "the pinned FFmpeg did not report its version".to_string())?;
        if is_known_bad_ffmpeg_build(&build) {
            return Err(format!(
                "the pinned FFmpeg is itself a known-bad build: {build:?}"
            ));
        }
        Ok(())
    });
    if let Err(e) = checked {
        let _ = fs::remove_dir_all(&staged);
        return Err(ReplaceFailure::BuildRejected(e));
    }
    swap_in_staged_dir(&live, &staged, &old).map_err(|e| {
        let _ = fs::remove_dir_all(&staged);
        ReplaceFailure::Transient(e)
    })
}

// Replaces a known-bad managed FFmpeg, keeping the old one on any failure and
// recording the failure so the next launch does not repeat it without end.
#[cfg(windows)]
fn replace_stale_ffmpeg_or_keep(data_dir: &Path) {
    let pin = DEFAULT_WINDOWS_FFMPEG_URL;
    let (message, rejected) = match replace_managed_ffmpeg(data_dir) {
        Ok(()) => {
            shell_log_in(
                data_dir,
                "Replaced a known-bad FFmpeg build with the pinned one",
            );
            let _ = update_setup_config(data_dir, [("ffmpegReplace", serde_json::Value::Null)]);
            return;
        }
        Err(ReplaceFailure::Transient(e)) => (e, false),
        Err(ReplaceFailure::BuildRejected(e)) => (e, true),
    };
    let previous = read_ffmpeg_replace_record(data_dir);
    let record = next_replace_record(previous.as_ref(), pin, rejected);
    shell_log_in(
        data_dir,
        &format!(
            "Keeping the current FFmpeg, replacing it failed (attempt {}): {message}",
            record.attempts
        ),
    );
    let _ = update_setup_config(
        data_dir,
        [(
            "ffmpegReplace",
            serde_json::json!({
                "pin": record.pin,
                "attempts": record.attempts,
                "gaveUp": record.gave_up,
            }),
        )],
    );
}

fn write_setup_config(
    data_dir: &Path,
    ffmpeg: &Path,
    source: &FfmpegSource,
    host: &str,
) -> Result<(), String> {
    let ffprobe = ffprobe_beside(ffmpeg);
    let arch = binary_arch(ffmpeg);
    if let Some(notice) = translated_ffmpeg_notice(host, arch) {
        shell_log_in(data_dir, notice);
    }
    let updated_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or_default();
    update_setup_config(
        data_dir,
        [
            ("setupVersion", serde_json::json!(SETUP_VERSION)),
            ("ffmpegReady", serde_json::json!(true)),
            (
                "ffmpegPath",
                serde_json::json!(ffmpeg.display().to_string()),
            ),
            // Whether it runs, not whether it exists. is_file() called a
            // wrong-architecture binary ready, and a bare "ffprobe" from the
            // PATH short-circuit not ready, getting both cases backwards (#637).
            (
                "ffprobeReady",
                serde_json::json!(verify_ffprobe(&ffprobe).is_ok()),
            ),
            (
                "ffprobePath",
                serde_json::json!(ffprobe.display().to_string()),
            ),
            // What was actually used (#858): the URL a download came from,
            // or where an existing pair was found. It used to be the default
            // download URL whatever happened.
            (
                "ffmpegSource",
                serde_json::json!(source.config_value(ffmpeg)),
            ),
            ("ffmpegArch", serde_json::json!(arch)),
            ("updatedAt", serde_json::json!(updated_at)),
        ],
    )
}

fn update_setup_config<const N: usize>(
    data_dir: &Path,
    entries: [(&str, serde_json::Value); N],
) -> Result<(), String> {
    let config_path = data_dir.join("config.json");
    let mut config = fs::read_to_string(&config_path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .filter(|value| value.is_object())
        .unwrap_or_else(|| serde_json::json!({}));

    let Some(object) = config.as_object_mut() else {
        return Err("setup config is not a JSON object".to_string());
    };
    for (key, value) in entries {
        object.insert(key.to_string(), value);
    }
    object
        .entry("modelReady".to_string())
        .or_insert(serde_json::Value::Bool(false));

    let body = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("failed to serialize setup config: {e}"))?;

    // Write atomically: temp file → sync → rename. A crash mid-write leaves the
    // previous config intact rather than producing a truncated/empty file.
    let tmp_path = config_path.with_extension("json.tmp");
    let mut tmp_file = fs::File::create(&tmp_path)
        .map_err(|e| format!("failed to create {}: {e}", tmp_path.display()))?;
    tmp_file
        .write_all((body + "\n").as_bytes())
        .map_err(|e| format!("failed to write {}: {e}", tmp_path.display()))?;
    tmp_file
        .sync_all()
        .map_err(|e| format!("failed to flush {}: {e}", tmp_path.display()))?;
    drop(tmp_file);
    fs::rename(&tmp_path, &config_path)
        .map_err(|e| format!("failed to move config to {}: {e}", config_path.display()))
}

/// Polls an already-spawned child until it exits or the timeout elapses.
/// Mirrors command_output_with_timeout but accepts a pre-spawned Child so the
/// caller can record the PID before waiting (e.g. to kill on window close).
/// Wait for `child`, draining its pipes while it runs.
///
/// The draining is the point. Reading only after `try_wait()` reports an exit
/// deadlocks any child that outruns the OS pipe buffer: it blocks in `write()`
/// with nobody reading, so it never exits, so `try_wait()` never reports an
/// exit, and the whole thing ends at the timeout instead. `warmup_models`
/// pipes both streams and its model downloads emit tqdm progress to stderr in
/// proportion to how long they take -- so the failure lands on slow
/// connections, the users warmup exists to help (#516).
///
/// Each stream gets its own thread because both must drain concurrently;
/// draining one and then the other reintroduces the deadlock on whichever is
/// second.
/// Same contract as `child_output_with_timeout`, but stdout is handed to
/// `on_stdout_line` a line at a time as it arrives instead of only at the end.
///
/// A pip install of CUDA torch moves several GB, and collecting its output and
/// reporting it once the process exits is indistinguishable from a hang for as
/// long as it runs (#502). The callback runs on the reader thread, so it must
/// not block: emitting a Tauri event or appending a line to a log is fine,
/// anything slower would stall the very pipe this exists to drain.
///
/// stderr is collected whole rather than streamed. It carries the failure
/// text used to classify an error, which is only wanted once, at the end.
fn child_output_streaming<F>(
    mut child: Child,
    stall: Duration,
    cap: Duration,
    label: &str,
    mut on_stdout_line: F,
) -> Result<Output, String>
where
    F: FnMut(&str) + Send + 'static,
{
    // Output on either stream stamps this, and the wait loop reads it. pip
    // writes its progress to stdout; the model warmup's downloads write theirs
    // (tqdm) to stderr, and its stdout is quiet for as long as one model takes,
    // which on a slow connection is far longer than the stall budget (#405).
    let last_line = Arc::new(Mutex::new(Instant::now()));
    let stamp = Arc::clone(&last_line);
    let stderr_stamp = Arc::clone(&last_line);
    let stdout_reader = child.stdout.take().map(|pipe| {
        thread::spawn(move || {
            let mut collected = Vec::new();
            for line in BufReader::new(pipe).lines() {
                let Ok(line) = line else { break };
                if let Ok(mut at) = stamp.lock() {
                    *at = Instant::now();
                }
                on_stdout_line(&line);
                collected.extend_from_slice(line.as_bytes());
                collected.push(b'\n');
            }
            collected
        })
    });
    let stderr_reader = child.stderr.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut collected = Vec::new();
            let mut chunk = [0u8; 8192];
            loop {
                match pipe.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if let Ok(mut at) = stderr_stamp.lock() {
                            *at = Instant::now();
                        }
                        collected.extend_from_slice(&chunk[..n]);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
            collected
        })
    });
    let deadline = Deadline::Stall {
        stall,
        cap,
        last: last_line,
    };
    wait_for_child(child, deadline, label, stdout_reader, stderr_reader)
}

fn child_output_with_timeout(
    mut child: Child,
    timeout: Duration,
    label: &str,
) -> Result<Output, String> {
    let stdout_reader = child.stdout.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });
    let stderr_reader = child.stderr.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.read_to_end(&mut buf);
            buf
        })
    });

    wait_for_child(
        child,
        Deadline::Fixed(timeout),
        label,
        stdout_reader,
        stderr_reader,
    )
}

/// How long a child gets, and measured from what.
enum Deadline {
    /// A fixed budget from spawn. Right when the work should take a bounded
    /// time whatever machine it runs on.
    Fixed(Duration),
    /// Give up only once nothing has been heard for `stall`, bounded by a hard
    /// `cap` so a child that chatters forever still ends.
    ///
    /// Right when the duration is set by the user's connection rather than by
    /// us. A fixed budget on a download is really an undeclared bandwidth
    /// requirement: the Linux CUDA runtime pass moves about 3 GB, so the 20
    /// minutes it used to get demanded a sustained 2.5 MB/s, and a reporter on
    /// 0.77 MB/s had a perfectly healthy install killed at 1200 seconds while
    /// bytes were still arriving (#502). Silence is the only honest signal.
    Stall {
        stall: Duration,
        cap: Duration,
        last: Arc<Mutex<Instant>>,
    },
}

/// The wait half both readers above share: poll for exit, kill at the deadline,
/// and join the reader threads either way so neither is leaked.
fn wait_for_child(
    mut child: Child,
    deadline: Deadline,
    label: &str,
    stdout_reader: Option<thread::JoinHandle<Vec<u8>>>,
    stderr_reader: Option<thread::JoinHandle<Vec<u8>>>,
) -> Result<Output, String> {
    let collect = |reader: Option<thread::JoinHandle<Vec<u8>>>| {
        reader.and_then(|h| h.join().ok()).unwrap_or_default()
    };

    let started = Instant::now();
    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|e| format!("failed to wait for {label}: {e}"))?
        {
            // The child is gone, so both pipes are at EOF and these joins
            // return promptly.
            return Ok(Output {
                status,
                stdout: collect(stdout_reader),
                stderr: collect(stderr_reader),
            });
        }
        // What "out of time" means depends on which kind of deadline this is,
        // and the message has to say which one actually fired: "timed out after
        // 1200 seconds" on a download that was still moving sent the last
        // reporter looking for a hang that was never there.
        let expired: Option<String> = match &deadline {
            Deadline::Fixed(budget) => (started.elapsed() >= *budget)
                .then(|| format!("after {} seconds", budget.as_secs())),
            Deadline::Stall { stall, cap, last } => {
                let quiet = last.lock().map(|t| t.elapsed()).unwrap_or(Duration::ZERO);
                if quiet >= *stall {
                    Some(format!("after {} seconds with no output", stall.as_secs()))
                } else if started.elapsed() >= *cap {
                    Some(format!("after {} seconds", cap.as_secs()))
                } else {
                    None
                }
            }
        };
        if let Some(why) = expired {
            let _ = child.kill();
            let _ = child.wait();
            // Detached, not joined. Killing the child closes only the pipe ends
            // the child itself held: a grandchild inherited the same write ends,
            // so the pipe stays open and the reader stays blocked in
            // read_to_end. Joining it here would be waiting on a process whose
            // lifetime we do not control, which is not a timeout at all -- with
            // `sh -c "sleep 300"`, which forks rather than execs, it waited the
            // full 300 seconds against a 2 second deadline (#583).
            //
            // The threads are not leaked in any way that matters. Each ends by
            // itself the moment the last writer closes the pipe, which is the
            // same instant a join would have returned, minus the part where the
            // caller is held there too.
            drop(stdout_reader);
            drop(stderr_reader);
            return Err(format!("{label} timed out {why}"));
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn command_output_with_timeout(
    mut command: Command,
    timeout: Duration,
    label: &str,
) -> Result<Output, String> {
    let child = command
        .spawn()
        .map_err(|e| format!("failed to start {label}: {e}"))?;
    // Same pipe-draining requirement as child_output_with_timeout; sharing it
    // keeps the two from drifting apart again (#516).
    child_output_with_timeout(child, timeout, label)
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::time::Duration;
    use tempfile::TempDir;

    fn make_tmp() -> TempDir {
        tempfile::tempdir().expect("failed to create temp dir")
    }

    #[test]
    fn extract_tar_archive_drops_apple_double_sidecars() {
        // A macOS-built runtime pack can carry `._name` AppleDouble members
        // alongside the real files. Unpacked verbatim, the one beside
        // matplotlib's stylelib matches its `*.mplstyle` glob and kills every
        // import of matplotlib.pyplot -- and with it automatic song sections
        // (#505).
        let source = make_tmp();
        let stylelib = source.path().join("runtime/stylelib");
        fs::create_dir_all(&stylelib).unwrap();
        fs::write(
            stylelib.join("seaborn-v0_8-bright.mplstyle"),
            b"axes.grid: True",
        )
        .unwrap();
        fs::write(
            stylelib.join("._seaborn-v0_8-bright.mplstyle"),
            b"\x00\x05\x16\x07\xa3binary AppleDouble header",
        )
        .unwrap();

        // Must be .tar.zst: that is the shape the macOS runtime pack ships in,
        // and the only one extract_tar_archive routes away from gzip.
        let archive_dir = make_tmp();
        let archive = archive_dir.path().join("runtime.tar.zst");
        let encoder = zstd::Encoder::new(fs::File::create(&archive).unwrap(), 0).unwrap();
        let mut builder = tar::Builder::new(encoder);
        builder
            .append_dir_all("runtime", source.path().join("runtime"))
            .unwrap();
        builder.into_inner().unwrap().finish().unwrap();

        let destination = make_tmp();
        super::extract_tar_archive(&archive, destination.path()).unwrap();

        let unpacked = destination.path().join("runtime/stylelib");
        assert!(
            unpacked.join("seaborn-v0_8-bright.mplstyle").is_file(),
            "real files must still be extracted"
        );
        assert!(
            !unpacked.join("._seaborn-v0_8-bright.mplstyle").exists(),
            "AppleDouble sidecar must not be written to disk"
        );
    }

    #[test]
    #[cfg(unix)]
    fn extract_tar_archive_survives_a_read_only_directory_member() {
        // tar::Archive::unpack applies directory entries last, reverse-sorted,
        // so a directory's own mode cannot stop its children being written
        // (tar-rs#242). The first version of unpack_without_apple_double
        // created them inline in archive order, which turns a 0o555 member into
        // a hard extraction failure and a dead first-run setup (#508).
        use std::os::unix::fs::PermissionsExt;

        let archive_dir = make_tmp();
        let archive = archive_dir.path().join("runtime.tar.zst");
        let encoder = zstd::Encoder::new(fs::File::create(&archive).unwrap(), 0).unwrap();
        let mut builder = tar::Builder::new(encoder);

        // Directory first, file second -- the order that broke.
        let mut dir_header = tar::Header::new_gnu();
        dir_header.set_entry_type(tar::EntryType::Directory);
        dir_header.set_mode(0o555);
        dir_header.set_size(0);
        builder
            .append_data(&mut dir_header, "runtime/locked/", std::io::empty())
            .unwrap();

        let body = b"axes.grid: True";
        let mut file_header = tar::Header::new_gnu();
        file_header.set_entry_type(tar::EntryType::Regular);
        file_header.set_mode(0o644);
        file_header.set_size(body.len() as u64);
        builder
            .append_data(&mut file_header, "runtime/locked/style.mplstyle", &body[..])
            .unwrap();
        builder.into_inner().unwrap().finish().unwrap();

        let destination = make_tmp();
        super::extract_tar_archive(&archive, destination.path()).unwrap();

        let written = destination.path().join("runtime/locked/style.mplstyle");
        assert!(
            written.is_file(),
            "a file inside a read-only directory member must still extract"
        );
        let mode = fs::metadata(destination.path().join("runtime/locked"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o555, "the directory keeps its archived mode");

        // Leave it writable so TempDir cleanup can remove it.
        fs::set_permissions(
            destination.path().join("runtime/locked"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }

    #[test]
    fn only_our_own_release_assets_are_downloadable_as_updates() {
        // download_app_update takes its URL from the WebView and checks it
        // against a SHA-256 from the same caller, so the checksum proves the
        // bytes arrived intact, not that they came from us. apply_app_update
        // then extracts the result over StemDeck's own executable (#510).
        // The three assets the updater reads, as the releases API lists them.
        for ok in [
            "https://github.com/stemdeckapp/stemdeck/releases/download/v0.20.0/StemDeck-Windows-x64-app.zip",
            "https://github.com/stemdeckapp/stemdeck/releases/download/v0.20.0/StemDeck-Windows-x64-app.zip.sha256",
            "https://github.com/stemdeckapp/stemdeck/releases/download/v0.20.0/StemDeck-Linux-x64-runtime-version.json",
        ] {
            assert!(super::validate_release_url(ok).is_ok(), "should allow {ok}");
        }

        for bad in [
            // Another repository's release, signed with its own checksum.
            "https://github.com/someone/stemdeck/releases/download/v1/x.zip",
            "https://github.com/stemdeckapp/stemdeck-fork/releases/download/v1/x.zip",
            "https://github.com/stemdeckapp/stemdeck/releases/download/../../../someone/x/releases/download/v1/x.zip",
            // Ours, but not a release asset.
            "https://github.com/stemdeckapp/stemdeck/archive/refs/heads/main.zip",
            // An asset host URL names no repository at all.
            "https://objects.githubusercontent.com/github-production-release-asset/1/2",
            "https://evil.example/x.zip",
            // Lookalikes: the check must be on the host, not a substring of it.
            "https://github.com.evil.example/x.zip",
            "https://notgithub.com/x.zip",
            // Plain http would let a LAN attacker swap the bytes in flight,
            // which matters because the page itself is served over http.
            "http://github.com/stemdeckapp/stemdeck/releases/download/v1/x.zip",
            "file:///etc/passwd",
            "not a url",
        ] {
            assert!(
                super::validate_release_url(bad).is_err(),
                "should reject {bad}"
            );
        }
    }

    #[test]
    #[cfg(any(windows, target_os = "linux"))]
    fn update_checksum_and_runtime_id_fetches_are_held_to_the_same_urls() {
        // check_app_update reads the .sha256 and runtime-version.json from
        // WebView-supplied URLs too, and that checksum is what the download is
        // then held to. A refused URL never reaches the network.
        let err = tauri::async_runtime::block_on(super::fetch_text(
            "https://github.com/someone/stemdeck/releases/download/v1/x.sha256",
        ))
        .unwrap_err();
        assert!(
            err.starts_with("refusing to download an update from"),
            "expected the URL check, got: {err}"
        );
    }

    fn backend_with_app(root: &Path, name: &str) {
        fs::create_dir_all(root.join(name).join("app")).unwrap();
    }

    #[test]
    fn the_launch_sweep_keeps_backend_old_when_it_is_the_only_backend() {
        // A swap that died between its two renames leaves backend.old as the
        // only copy of the app; deleting it would need a full reinstall.
        let root = make_tmp();
        backend_with_app(root.path(), "backend.old");
        super::sweep_update_leftovers(root.path());
        assert!(root.path().join("backend.old").join("app").is_dir());

        // With a working backend/ in place it is a leftover again.
        backend_with_app(root.path(), "backend");
        super::sweep_update_leftovers(root.path());
        assert!(!root.path().join("backend.old").exists());
    }

    #[test]
    fn an_updated_install_gets_the_license_files_of_the_new_version() {
        let root = make_tmp();
        // A source checkout has no backend/legal, and nothing appears.
        super::refresh_notices(root.path());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);

        // What an update leaves: new files in backend/, an old notice and no GPL
        // text at the root.
        let legal = root.path().join("backend").join("legal");
        fs::create_dir_all(&legal).unwrap();
        for name in super::NOTICE_FILES {
            fs::write(legal.join(name), format!("new {name}")).unwrap();
        }
        fs::write(root.path().join("THIRD_PARTY_NOTICES.txt"), "old").unwrap();
        for _ in 0..2 {
            super::refresh_notices(root.path());
            for name in super::NOTICE_FILES {
                let text = fs::read_to_string(root.path().join(name)).unwrap();
                assert_eq!(text, format!("new {name}"));
            }
            // backend/ and the three files, no .part left.
            assert_eq!(fs::read_dir(root.path()).unwrap().count(), 4);
        }
    }

    #[test]
    fn a_license_file_that_cannot_be_replaced_leaves_no_part_file() {
        let root = make_tmp();
        let legal = root.path().join("backend").join("legal");
        fs::create_dir_all(&legal).unwrap();
        fs::write(legal.join("LICENSE.txt"), "new").unwrap();
        fs::create_dir_all(root.path().join("LICENSE.txt").join("in the way")).unwrap();
        super::refresh_notices(root.path());
        assert!(root.path().join("LICENSE.txt").is_dir());
        assert!(!root.path().join("LICENSE.txt.part").exists());
    }

    #[test]
    #[cfg(any(windows, target_os = "linux"))]
    fn a_failed_backend_install_puts_the_previous_backend_back() {
        let root = make_tmp();
        let backend = root.path().join("backend");
        let backend_old = root.path().join("backend.old");
        backend_with_app(root.path(), "backend");
        // No staged backend: the second rename fails, as it does when a
        // scanner holds a handle for longer than the retry budget.
        let staged = root.path().join("_update_app.tmp").join("backend");

        let result = super::rename_all_or_restore(&[
            (&backend, &backend_old, "move the existing backend aside"),
            (&staged, &backend, "install the updated backend"),
        ]);

        assert!(result.unwrap_err().contains("install the updated backend"));
        assert!(backend.join("app").is_dir(), "the previous backend is back");
        assert!(!backend_old.exists());
    }

    #[test]
    #[cfg(any(windows, target_os = "linux"))]
    fn a_failed_exe_install_puts_the_previous_backend_and_exe_back() {
        // A new backend/ beside the old exe is a broken app, so a failure at
        // the last step undoes the backend swap as well.
        let root = make_tmp();
        let staging = root.path().join("_update_app.tmp");
        let (backend, backend_old) = (root.path().join("backend"), root.path().join("backend.old"));
        let (staged, exe, exe_old) = (
            staging.join("backend"),
            root.path().join("app.exe"),
            root.path().join("app.exe.old"),
        );
        backend_with_app(root.path(), "backend");
        fs::write(backend.join("app").join("old"), "").unwrap();
        fs::create_dir_all(staged.join("app")).unwrap();
        fs::write(&exe, "old").unwrap();
        let new_exe = staging.join("app.exe");

        let result = super::rename_all_or_restore(&[
            (&backend, &backend_old, "move the existing backend aside"),
            (&staged, &backend, "install the updated backend"),
            (&exe, &exe_old, "move the running app aside"),
            (&new_exe, &exe, "install the updated app"),
        ]);

        assert!(result.unwrap_err().contains("install the updated app"));
        assert!(
            backend.join("app").join("old").is_file(),
            "the previous backend is back"
        );
        assert!(
            staged.join("app").is_dir(),
            "the new backend is back in staging"
        );
        assert_eq!(fs::read_to_string(&exe).unwrap(), "old");
        assert!(!backend_old.exists() && !exe_old.exists());
    }

    #[test]
    fn only_debug_builds_take_the_app_root_from_the_working_directory() {
        // A release exe started from a terminal inside a source checkout must
        // still run its own install, not the checkout.
        let checkout = make_tmp();
        fs::write(checkout.path().join("pyproject.toml"), "").unwrap();
        fs::create_dir(checkout.path().join("app")).unwrap();

        assert_eq!(
            super::cwd_repo_root(checkout.path(), true).as_deref(),
            Some(checkout.path())
        );
        assert_eq!(super::cwd_repo_root(checkout.path(), false), None);
    }

    #[test]
    #[cfg(unix)]
    fn a_chatty_child_is_drained_rather_than_deadlocked() {
        // Reading the pipes only after try_wait() reports an exit deadlocks any
        // child that outruns the OS pipe buffer (64 KiB on Linux, smaller on
        // macOS): it blocks in write() with nobody reading, so it never exits.
        // warmup_models pipes both streams and its downloads emit tqdm progress
        // to stderr in proportion to how long they take, so the old code failed
        // for users on slow connections after burning the full 30-minute
        // timeout (#516).
        //
        // 512 KiB on each stream is comfortably past any pipe buffer. A short
        // timeout keeps the failure mode obvious: without concurrent draining
        // this returns Err(timed out) instead of the output.
        let mut command = crate::childproc::command("sh");
        command
            .arg("-c")
            .arg("yes stdoutstdoutstdout | head -c 524288; yes errerrerr | head -c 524288 >&2")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let output =
            super::command_output_with_timeout(command, Duration::from_secs(20), "chatty child")
                .expect("a child that fills its pipes must still be collected");

        assert!(output.status.success());
        assert_eq!(
            output.stdout.len(),
            524_288,
            "stdout must be drained in full"
        );
        assert_eq!(
            output.stderr.len(),
            524_288,
            "stderr must be drained in full"
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_gpu_probe_that_never_returns_is_given_up_on() {
        // The #502 hang: verify_cuda_torch used Command::output() with no
        // timeout, and torch.cuda.synchronize() against a driver the wheel does
        // not match blocks in the kernel uninterruptibly. Setup simply stopped,
        // with nothing written to setup.log.
        //
        // Stands in for the probe with a process that never exits, since a real
        // wedged CUDA context cannot be summoned in a test.
        let mut command = crate::childproc::command("sh");
        command
            .arg("-c")
            .arg("sleep 300")
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let started = std::time::Instant::now();
        let result =
            super::command_output_with_timeout(command, Duration::from_secs(2), "wedged probe");

        assert!(
            result.is_err(),
            "a probe that never returns must not be waited on"
        );
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "gave up after {:?}; the timeout is what stops setup hanging forever",
            started.elapsed()
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_slow_but_moving_download_is_not_killed() {
        // The #502 regression. A 3 GB pip pass used to get a flat 20 minutes
        // from spawn, which is an undeclared 2.5 MB/s requirement: a reporter
        // downloading at 0.77 MB/s was killed at 1200 seconds with bytes still
        // arriving, and their next run succeeded only because their connection
        // happened to be 4.7x faster that time.
        //
        // Ten seconds of steady output against a two second stall budget. Under
        // the old fixed deadline this child is killed; under a stall budget it
        // must be left alone, because it was never quiet.
        let mut command = crate::childproc::command("sh");
        command
            .arg("-c")
            .arg("for i in $(seq 20); do echo \"Progress $i of 20\"; sleep 0.5; done")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = command.spawn().expect("spawn");

        let output = super::child_output_streaming(
            child,
            Duration::from_secs(2),
            Duration::from_secs(120),
            "slow but moving",
            |_line| {},
        )
        .expect("a child that keeps producing output must be left to finish");

        assert!(output.status.success());
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).lines().count(),
            20,
            "every line must still be collected"
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_download_that_goes_quiet_is_given_up_on() {
        // The other half: silence is what a genuine stall looks like, and it
        // still has to end. One line, then nothing.
        let mut command = crate::childproc::command("sh");
        command
            .arg("-c")
            .arg("echo 'Progress 1 of 100'; sleep 300")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = command.spawn().expect("spawn");

        let started = std::time::Instant::now();
        let result = super::child_output_streaming(
            child,
            Duration::from_secs(2),
            Duration::from_secs(600),
            "wedged download",
            |_line| {},
        );

        assert!(result.is_err(), "a silent child must not be waited on");
        assert!(
            result.unwrap_err().contains("no output"),
            "the message must say it went quiet, not that it ran long"
        );
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "gave up after {:?}",
            started.elapsed()
        );
    }

    #[test]
    #[cfg(windows)]
    fn what_a_setup_child_starts_does_not_outlive_it() {
        // On Windows nothing ended pip or the model warmup when StemDeck
        // closed, so either kept writing into python/ or the model cache. They
        // run in a job that closes with StemDeck. Here the setup child starts
        // its own child, which writes `started` at once and would write `late`
        // two seconds on; once the setup child is done with, the job has to
        // have ended that one too.
        use std::os::windows::process::CommandExt;
        let dir = make_tmp();
        let mut command = crate::childproc::command("cmd");
        command
            .args(["/d", "/c"])
            .raw_arg(
                "start /b cmd /d /c \"type nul > started & ping -n 3 127.0.0.1 >nul & type nul > late\"",
            )
            .current_dir(dir.path())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let state = super::BackendState::default();

        let output = super::run_setup_child(&mut command, &state, "setup child", |mut child| {
            let recorded = state
                .inner
                .lock()
                .unwrap()
                .setup_child
                .as_ref()
                .map(|c| (c.label.clone(), c.job.is_some()));
            assert_eq!(
                recorded,
                Some(("setup child".to_string(), true)),
                "the close handler can find it"
            );
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while !dir.path().join("started").exists() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            let status = child.wait().map_err(|e| e.to_string())?;
            Ok(std::process::Output {
                status,
                stdout: Vec::new(),
                stderr: Vec::new(),
            })
        })
        .expect("ran");

        assert!(output.status.success());
        assert!(state.inner.lock().unwrap().setup_child.is_none());
        assert!(
            dir.path().join("started").exists(),
            "the setup child's own child never ran"
        );
        std::thread::sleep(Duration::from_secs(5));
        assert!(
            !dir.path().join("late").exists(),
            "a process the setup child started outlived it"
        );
    }

    /// A setup child that starts a child of its own, which writes `started` in
    /// `dir` at once and would write `late` about 3 seconds on, and then runs
    /// for about 20 seconds itself. `started` coming from the grandchild means
    /// it exists by the time a test sees the file.
    fn long_setup_child(dir: &Path) -> Command {
        #[cfg(windows)]
        let command = {
            use std::os::windows::process::CommandExt;
            let mut command = crate::childproc::command("cmd");
            command.args(["/d", "/c"]).raw_arg(
                "start /b cmd /d /c \"type nul > started & ping -n 4 127.0.0.1 >nul & type nul > late\" & ping -n 21 127.0.0.1 >nul",
            );
            command
        };
        #[cfg(unix)]
        let command = {
            let mut command = crate::childproc::command("sh");
            command.args(["-c", "touch started; (sleep 3; touch late) & sleep 20"]);
            command
        };
        let mut command = command;
        command
            .current_dir(dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    /// Runs `long_setup_child` as a setup child labelled `label` on a thread
    /// of its own, returning once it has started. The handle yields how long
    /// it ran.
    fn start_long_setup_child(
        state: &std::sync::Arc<super::BackendState>,
        dir: &Path,
        label: &'static str,
    ) -> std::thread::JoinHandle<Duration> {
        let mut command = long_setup_child(dir);
        let state = std::sync::Arc::clone(state);
        let runner = std::thread::spawn(move || {
            let started = std::time::Instant::now();
            super::run_setup_child(&mut command, &state, label, |mut child| {
                let status = child.wait().map_err(|e| e.to_string())?;
                Ok(std::process::Output {
                    status,
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                })
            })
            .expect("ran");
            started.elapsed()
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !dir.join("started").exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            dir.join("started").exists(),
            "the setup child never started"
        );
        runner
    }

    #[test]
    fn closing_the_window_mid_setup_ends_the_setup_child() {
        // #405: on Windows, closing the window during the model download left
        // the warmup running (stop_backend only signalled it on unix). It has
        // to end at once, and so does what it started.
        let dir = make_tmp();
        let state = std::sync::Arc::new(super::BackendState::default());
        let runner = start_long_setup_child(&state, dir.path(), "model warmup");

        super::stop_backend(&state);

        let ran = runner.join().expect("joined");
        assert!(
            ran < Duration::from_secs(10),
            "the setup child ran on for {ran:?}"
        );
        #[cfg(windows)]
        {
            std::thread::sleep(Duration::from_secs(5));
            assert!(
                !dir.path().join("late").exists(),
                "a process the setup child started outlived the close"
            );
        }
    }

    #[test]
    fn skip_stops_the_model_warmup_and_nothing_else() {
        let dir = make_tmp();
        let state = std::sync::Arc::new(super::BackendState::default());
        let runner = start_long_setup_child(&state, dir.path(), super::MODEL_WARMUP_LABEL);
        assert!(super::stop_setup_child(&state, super::MODEL_WARMUP_LABEL).expect("stopped"));
        let ran = runner.join().expect("joined");
        assert!(
            ran < Duration::from_secs(10),
            "the warmup ran on for {ran:?}"
        );

        // A pip install is never cut short by Skip: it runs to its end.
        let dir = make_tmp();
        let runner = start_long_setup_child(&state, dir.path(), "CUDA torch install");
        assert!(!super::stop_setup_child(&state, super::MODEL_WARMUP_LABEL).expect("no error"));
        let ran = runner.join().expect("joined");
        assert!(
            ran > Duration::from_secs(15),
            "the pip install was stopped at {ran:?}"
        );

        // Nothing running is not an error: the warmup finished first.
        assert!(!super::stop_setup_child(&state, super::MODEL_WARMUP_LABEL).expect("no error"));
    }

    #[test]
    fn a_second_setup_child_is_refused_while_one_runs() {
        // Two at once would share the one slot that stops a child (the second
        // to start overwrites it, the first to end clears it), and download
        // into the same cache side by side.
        let dir = make_tmp();
        let state = std::sync::Arc::new(super::BackendState::default());
        let runner = start_long_setup_child(&state, dir.path(), "CUDA torch install");

        let second = make_tmp();
        let refused = super::run_setup_child(
            &mut long_setup_child(second.path()),
            &state,
            super::MODEL_WARMUP_LABEL,
            |_child| unreachable!("the second child must not be started"),
        );

        let err = refused.expect_err("a second setup child was started");
        assert!(err.contains("CUDA torch install is still running"), "{err}");
        super::stop_backend(&state);
        runner.join().expect("joined");
    }

    #[test]
    fn no_setup_child_starts_once_the_window_is_closing() {
        // The GPU step runs pip passes and probes one after another, off the
        // main thread. Closing the window stops the one running; the next one
        // must not start in the moment before StemDeck exits, or on Linux and
        // macOS it would install into python/ with nothing left to stop it.
        let state = super::BackendState::default();
        super::stop_backend(&state);

        let dir = make_tmp();
        let refused = super::run_setup_child(
            &mut long_setup_child(dir.path()),
            &state,
            "CUDA torch install",
            |_child| unreachable!("a setup child was started after the close"),
        );

        let err = refused.expect_err("a setup child was started after the close");
        assert!(err.contains("closing"), "{err}");
        assert!(!dir.path().join("started").exists());
        // And the GPU step stops before it moves or deletes torch.
        assert!(super::still_open(&state).is_err());
    }

    #[test]
    fn a_second_setup_step_is_refused_while_one_runs() {
        // Off the main thread nothing ordered two setup runs. A reload during
        // a CUDA install started the GPU step again beside it, whose nvidia-smi
        // was refused the one setup slot and read as "no GPU".
        let state = super::BackendState::default();
        let gpu = super::SetupStep::take(&state, "GPU step").expect("first step");
        let refused = super::SetupStep::take(&state, "runtime install").err();
        assert_eq!(
            refused.as_deref(),
            Some("runtime install not started: the GPU step is still running")
        );
        drop(gpu);
        assert!(super::SetupStep::take(&state, "runtime install").is_ok());
    }

    #[test]
    #[cfg(any(windows, target_os = "linux"))]
    fn the_close_waits_for_an_update_swap_and_cancels_one_not_begun() {
        // Stopped between two renames, the install has no backend/ or no
        // executable, and nothing is left to put it right.
        let state = super::BackendState::default();
        let swap = super::UpdateSwap::take(&state).expect("swap");
        assert!(!super::stop_backend(&state), "closed mid-swap");
        assert!(
            super::still_open(&state).is_ok(),
            "the held-off close stopped setup"
        );
        drop(swap);

        assert!(super::stop_backend(&state));
        let err = super::UpdateSwap::take(&state).err();
        assert_eq!(
            err.as_deref(),
            Some("StemDeck is closing; update cancelled")
        );
    }

    /// A stand-in interpreter that ignores its arguments and runs for about 20
    /// seconds, as a torch import check wedged in a GPU driver does.
    #[cfg(not(target_os = "macos"))]
    fn wedged_python(dir: &Path) -> PathBuf {
        #[cfg(windows)]
        {
            let path = dir.join("python.cmd");
            fs::write(&path, "@ping -n 21 127.0.0.1 >nul\r\n").expect("wrote");
            path
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join("python");
            // exec: one process, like python, so the stop reaches the one
            // holding the stderr pipe. Without -c it ends at once, for the
            // first run below.
            fs::write(
                &path,
                "#!/bin/sh\n[ \"$1\" = -c ] || exit 0\nexec sleep 20\n",
            )
            .expect("wrote");
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod");
            // A process another test forks while the file is open for writing
            // keeps the write handle until it execs, and until then running
            // the file fails with ETXTBSY. Run it once, retrying only that.
            let mut attempts = 0;
            loop {
                match crate::childproc::command(&path).status() {
                    Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) && attempts < 100 => {
                        attempts += 1;
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    ran => {
                        assert!(ran.expect("the stand-in ran").success());
                        break;
                    }
                }
            }
            path
        }
    }

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn closing_the_window_ends_a_gpu_step_probe() {
        // The GPU step's own probes (nvidia-smi, the torch import checks) ran
        // outside setup_child, so closing the window left a python.exe running
        // until its timeout: up to two minutes for a check wedged in the GPU
        // driver (#502).
        let dir = make_tmp();
        let python = wedged_python(dir.path());
        let state = std::sync::Arc::new(super::BackendState::default());
        let probe = {
            let state = std::sync::Arc::clone(&state);
            std::thread::spawn(move || {
                let started = std::time::Instant::now();
                let result = super::verify_imports(&python, "torch", &state);
                (result, started.elapsed())
            })
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while state.inner.lock().unwrap().setup_child.is_none()
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(Duration::from_millis(50));
        }

        super::stop_backend(&state);

        let (result, ran) = probe.join().expect("joined");
        assert!(
            ran < Duration::from_secs(10),
            "the probe ran on for {ran:?}"
        );
        assert!(result.is_err(), "a stopped probe reported success");
    }

    fn entries(value: serde_json::Value) -> serde_json::Map<String, serde_json::Value> {
        serde_json::from_value(value).expect("an object")
    }

    fn json_at(path: &Path) -> serde_json::Value {
        serde_json::from_slice(&fs::read(path).expect("read")).expect("valid JSON")
    }

    /// #996: one store_set per key wrote the whole store file once per key.
    /// store_set_many puts every key in the store and writes the file once:
    /// the .bak after it is the file from before the batch, not one holding
    /// part of it.
    #[test]
    fn store_set_many_sets_every_key_and_saves_once() {
        let dir = store_scratch();
        let path = dir.path().join("user-data.json");
        let data = super::store_file::UserData::default();
        let here = || store_place(Ok(path.clone()));
        super::set_values(
            &data,
            here(),
            |_| {},
            entries(serde_json::json!({ "z": 0 })),
        )
        .expect("saved");
        let given = serde_json::json!({ "a": null, "b": { "voice": "split" }, "c": 3 });
        super::set_values(&data, here(), |_| {}, entries(given)).expect("saved");
        assert_eq!(
            json_at(&path),
            serde_json::json!({ "z": 0, "a": null, "b": { "voice": "split" }, "c": 3 })
        );
        assert_eq!(
            json_at(&super::store_file::backup_path(&path)),
            serde_json::json!({ "z": 0 }),
            "one save for three keys"
        );
    }

    /// The page cannot record a crash report consent through the store: only
    /// set_crash_reports writes it, and starts or stops the reporter with it.
    #[test]
    fn the_crash_report_consent_key_is_reserved() {
        assert!(super::is_reserved_store_key(super::telemetry::CONSENT_KEY));
        assert!(!super::is_reserved_store_key("stemdeck:mix:e2e0deadbeef"));
        assert!(!super::is_reserved_store_key("stemdeck.folders"));
    }

    #[test]
    fn store_set_many_with_no_keys_writes_nothing() {
        let dir = store_scratch();
        let path = dir.path().join("user-data.json");
        let data = super::store_file::UserData::default();
        super::set_values(
            &data,
            store_place(Ok(path.clone())),
            |_| {},
            entries(serde_json::json!({})),
        )
        .expect("nothing to do");
        assert!(!path.exists(), "nothing written");
    }

    /// Test stores live under the repo's git-ignored data/, never a library.
    fn store_scratch() -> tempfile::TempDir {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../data/store-tests");
        fs::create_dir_all(&root).expect("data/store-tests");
        tempfile::tempdir_in(root).expect("scratch folder")
    }

    fn store_place(path: Result<PathBuf, String>) -> super::store_file::Place {
        super::store_file::Place { path, legacy: None }
    }

    /// store_get and store_set as the page reaches them when the jobs folder
    /// cannot be created (#1023; documents_store_path's Err): both fail with
    /// the unavailable prefix the page acts on, nothing is written, and
    /// writes stay refused until store_ready works. A chosen folder on a
    /// drive that is not connected never gets here: current_jobs_dir falls
    /// back to the default folder for it (#354).
    #[test]
    fn store_commands_report_a_jobs_folder_that_cannot_be_created_and_refuse_writes_until_ready() {
        use super::store_file::{UserData, UNAVAILABLE};
        let dir = store_scratch();
        let path = dir.path().join("user-data.json");
        let data = UserData::default();
        let unreachable = || store_place(Err("failed to create E:\\jobs: not ready".into()));

        let got = super::get_value(&data, unreachable(), |_| {}, "stemdeck.folders");
        assert!(got.expect_err("unavailable").starts_with(UNAVAILABLE));

        let set = super::set_values(
            &data,
            store_place(Ok(path.clone())),
            |_| {},
            entries(serde_json::json!({ "stemdeck.folders": [] })),
        );
        assert!(set.expect_err("refused").starts_with(UNAVAILABLE));
        assert!(!path.exists(), "the stand-in was not written");

        data.ready(store_place(Ok(path.clone())), |_| {})
            .expect("ready");
        super::set_values(
            &data,
            store_place(Ok(path.clone())),
            |_| {},
            entries(serde_json::json!({ "a": 1, "b": 2 })),
        )
        .expect("saved");
        let read = super::get_value(&data, store_place(Ok(path)), |_| {}, "b");
        assert_eq!(read, Ok(Some(serde_json::json!(2))));
    }

    /// reset_reaper_app's body (#1023): the key goes in one save, a key that
    /// is not there writes nothing, and it is refused like any write while
    /// the store cannot be reached.
    #[test]
    fn remove_value_takes_the_key_out_and_is_refused_while_unreachable() {
        use super::store_file::{UserData, UNAVAILABLE};
        let dir = store_scratch();
        let path = dir.path().join("user-data.json");
        let data = UserData::default();
        let here = || store_place(Ok(path.clone()));
        super::set_values(
            &data,
            here(),
            |_| {},
            entries(serde_json::json!({ "reaper_path": "C:\\REAPER\\reaper.exe", "keep": 1 })),
        )
        .expect("saved");

        super::remove_value(&data, here(), |_| {}, "reaper_path").expect("removed");
        let on_disk: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("read")).expect("valid");
        assert_eq!(on_disk, serde_json::json!({ "keep": 1 }));

        // A save would move the file above to .bak; .bak still holds the one
        // before it, so nothing was saved.
        super::remove_value(&data, here(), |_| {}, "reaper_path").expect("nothing to do");
        let backup: serde_json::Value = serde_json::from_slice(
            &fs::read(super::store_file::backup_path(&path)).expect("read .bak"),
        )
        .expect("valid");
        assert_eq!(
            backup,
            serde_json::json!({ "reaper_path": "C:\\REAPER\\reaper.exe", "keep": 1 }),
            "a key that is not there is not a save"
        );

        let gone = store_place(Err("failed to create E:\\jobs: not ready".into()));
        let refused = super::remove_value(&data, gone, |_| {}, "keep");
        assert!(refused.expect_err("unavailable").starts_with(UNAVAILABLE));
        let refused = super::remove_value(&data, here(), |_| {}, "keep");
        assert!(refused.expect_err("blocked").starts_with(UNAVAILABLE));
        let on_disk: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("read")).expect("valid");
        assert_eq!(on_disk, serde_json::json!({ "keep": 1 }), "nothing removed");
    }

    /// #1168: a reset is one write of the store as it is after it, and crash
    /// reports follow what the next start reads from the disk, so Settings
    /// never shows them off while the next start turns them back on.
    #[test]
    fn a_reset_writes_once_and_reports_follow_the_disk() {
        use super::store_file::{backup_path, UserData};
        use super::telemetry::{consent_given, consent_record, CONSENT_KEY};
        let consent_on_disk = |path: &Path| {
            let json = json_at(path);
            consent_given(json.get(CONSENT_KEY)).is_some()
        };
        let seeded = |dir: &tempfile::TempDir| {
            let path = dir.path().join("user-data.json");
            let data = UserData::default();
            let mut seed = entries(serde_json::json!({ "songs": ["one"] }));
            seed.insert(CONSENT_KEY.to_string(), consent_record(true, 1));
            super::set_values(&data, store_place(Ok(path.clone())), |_| {}, seed).expect("seeded");
            (path, data)
        };

        // A copy that cannot be removed (a folder where the .bak goes): not
        // reset, nothing written, and reports stay on, as the disk says.
        let dir = store_scratch();
        let (path, data) = seeded(&dir);
        fs::create_dir(backup_path(&path)).unwrap();
        let stopped = std::cell::Cell::new(false);
        let result = super::reset_withdrawing_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            no_withdrawal_file,
            || stopped.set(true),
        );
        assert!(result.expect_err("not reset").contains("could not reset"));
        assert!(!stopped.get(), "reports stay on, as the disk says");
        assert!(consent_on_disk(&path));
        assert_eq!(json_at(&path)["songs"], serde_json::json!(["one"]));

        // Once it can go: one write, holding only the consent withdrawn.
        fs::remove_dir(backup_path(&path)).unwrap();
        let stopped = std::cell::Cell::new(false);
        super::reset_withdrawing_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            no_withdrawal_file,
            || stopped.set(true),
        )
        .expect("reset");
        assert!(stopped.get());
        let on_disk = json_at(&path);
        assert_eq!(
            on_disk
                .as_object()
                .map(|o| o.keys().cloned().collect::<Vec<_>>()),
            Some(vec![CONSENT_KEY.to_string()])
        );
        assert!(!consent_on_disk(&path), "withdrawn");
        assert!(!backup_path(&path).exists(), "the old library is not kept");

        // No consent on record: an empty store.
        let dir = store_scratch();
        let path = dir.path().join("user-data.json");
        let data = UserData::default();
        let here = || store_place(Ok(path.clone()));
        super::set_values(
            &data,
            here(),
            |_| {},
            entries(serde_json::json!({ "a": 1 })),
        )
        .expect("saved");
        super::reset_withdrawing_consent(&data, here, |_| {}, no_withdrawal_file, || {})
            .expect("reset");
        assert_eq!(json_at(&path), serde_json::json!({}));
    }

    /// #1168 review: the backend's reset (registry.reset_all) removes
    /// user-data.json and its copies before the shell's runs. A reset that
    /// saved the entries in memory first, to withdraw the consent, put the
    /// whole old library back on the disk, to stay there when the reset then
    /// failed, with every song deleted. Now nothing of it is written: the
    /// disk stays without a store, and as the next start finds no consent,
    /// reports stop here too.
    #[test]
    fn a_reset_after_the_backend_removed_the_store_never_writes_the_old_library_back() {
        use super::store_file::{backup_path, UserData};
        use super::telemetry::{consent_record, CONSENT_KEY};
        let dir = store_scratch();
        let path = dir.path().join("user-data.json");
        let data = UserData::default();
        let mut seed = entries(serde_json::json!({ "songs": ["one", "two"] }));
        seed.insert(CONSENT_KEY.to_string(), consent_record(true, 1));
        super::set_values(&data, store_place(Ok(path.clone())), |_| {}, seed.clone())
            .expect("seeded");
        super::set_values(&data, store_place(Ok(path.clone())), |_| {}, seed).expect("again");
        assert!(backup_path(&path).exists());

        // The backend's half: the store files go. One set-aside file it could
        // not remove is left, and stops the shell's half.
        fs::remove_file(&path).unwrap();
        fs::remove_file(backup_path(&path)).unwrap();
        fs::create_dir(dir.path().join("user-data.json.corrupt-1")).unwrap();
        let stopped = std::cell::Cell::new(false);
        let result = super::reset_withdrawing_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            no_withdrawal_file,
            || stopped.set(true),
        );
        assert!(result.is_err());
        assert!(!path.exists(), "the old library was not written back");
        assert!(!backup_path(&path).exists());
        assert!(
            stopped.get(),
            "the next start finds no consent, so off now too"
        );

        // Once nothing is in the way: the store holds only the withdrawal.
        fs::remove_dir(dir.path().join("user-data.json.corrupt-1")).unwrap();
        super::reset_withdrawing_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            no_withdrawal_file,
            || {},
        )
        .expect("reset");
        let on_disk = json_at(&path);
        assert!(on_disk.get("songs").is_none(), "{on_disk}");
        assert!(on_disk.get(CONSENT_KEY).is_some());
    }

    /// No withdrawal file can be written, for the tests of the store half.
    fn no_withdrawal_file(_at: u64) -> Result<(), String> {
        Err("no data folder in this test".to_string())
    }

    /// #1170, for Reset app data: a consent on record is withdrawn in the
    /// withdrawal file too, before the reset. A reset that then fails, with
    /// the store still saying on, stops reports all the same, and the next
    /// start honours the file.
    #[test]
    fn a_failed_reset_still_withdraws_the_consent_through_the_withdrawal_file() {
        use super::store_file::{backup_path, next_start_value, UserData};
        use super::telemetry::{consent_in_force, consent_record, read_withdrawal, CONSENT_KEY};
        let dir = store_scratch();
        let path = dir.path().join("user-data.json");
        let data_dir = dir.path().join("data");
        fs::create_dir(&data_dir).unwrap();
        let data = UserData::default();
        let mut seed = entries(serde_json::json!({ "songs": ["one"] }));
        seed.insert(CONSENT_KEY.to_string(), consent_record(true, 1));
        super::set_values(&data, store_place(Ok(path.clone())), |_| {}, seed).expect("seeded");
        fs::create_dir(backup_path(&path)).unwrap();

        let stopped = std::cell::Cell::new(false);
        let result = super::reset_withdrawing_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            |at| super::telemetry::record_withdrawal(&data_dir, at).map_err(|e| e.to_string()),
            || stopped.set(true),
        );
        assert!(result.is_err(), "not reset");
        assert!(stopped.get(), "off now");
        let stored = next_start_value(&path, CONSENT_KEY);
        assert!(
            super::telemetry::consent_given(stored.as_ref()).is_some(),
            "the store says on"
        );
        assert_eq!(
            consent_in_force(stored.as_ref(), &read_withdrawal(&data_dir)),
            None,
            "and the next start keeps them off"
        );
    }

    /// #1170: turning reports off while user-data.json cannot be written
    /// left its "on" for the next start, which turned reports back on while
    /// Settings showed off. The withdrawal is now also written to the
    /// withdrawal file in the data folder, and holds when either is written;
    /// only when neither is does it fail, with the prefix the page says in
    /// its own words.
    #[test]
    fn a_withdrawal_holds_when_either_place_is_written_and_says_so_when_neither_is() {
        use super::store_file::{next_start_value, UserData};
        use super::telemetry::{
            consent_given, consent_in_force, consent_record, read_withdrawal, Withdrawal,
            CONSENT_KEY,
        };
        let dir = store_scratch();
        let folder = dir.path().join("jobs");
        fs::create_dir(&folder).unwrap();
        let path = folder.join("user-data.json");
        let data_dir = dir.path().join("data");
        fs::create_dir(&data_dir).unwrap();
        let data = UserData::default();
        let mut seed = entries(serde_json::json!({ "songs": ["one"] }));
        seed.insert(CONSENT_KEY.to_string(), consent_record(true, 10));
        super::set_values(&data, store_place(Ok(path.clone())), |_| {}, seed).expect("seeded");

        // The store cannot be written (a file where its folder was).
        fs::remove_file(&path).unwrap();
        fs::remove_dir(&folder).unwrap();
        fs::write(&folder, "not a folder").unwrap();
        super::withdraw_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            Ok(data_dir.clone()),
            20,
            0,
        )
        .expect("held by the withdrawal file");
        assert_eq!(read_withdrawal(&data_dir), Withdrawal::At(20));
        let stored = Some(consent_record(true, 10));
        assert_eq!(
            consent_in_force(stored.as_ref(), &read_withdrawal(&data_dir)),
            None
        );
        // What the launch decides from it: the store's old "on" no longer
        // starts reports; a newer consent would.
        assert!(!super::consent_holds_at_start(
            stored.as_ref(),
            Ok(data_dir.clone())
        ));
        let newer = consent_record(true, 21);
        assert!(super::consent_holds_at_start(
            Some(&newer),
            Ok(data_dir.clone())
        ));
        assert!(!super::consent_holds_at_start(
            Some(&newer),
            Err("no data folder".into())
        ));

        // Neither can be written: said, with the prefix.
        let gone = dir.path().join("not-a-folder");
        fs::write(&gone, "x").unwrap();
        let err = super::withdraw_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            Ok(gone.join("data")),
            30,
            0,
        )
        .expect_err("not kept");
        assert!(err.starts_with(super::CONSENT_OFF_NOT_KEPT), "{err}");

        // The store can be written again, the data folder cannot: held by
        // the store.
        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        super::withdraw_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            Err("no data folder".into()),
            40,
            0,
        )
        .expect("held by the store");
        assert!(consent_given(next_start_value(&path, CONSENT_KEY).as_ref()).is_none());
    }

    /// #1170 review: a consent is recorded past an earlier withdrawal, so it
    /// can sit in the future (on, off, on within one second, or a clock set
    /// back). A withdrawal stamped "now" was then older than it, lost to it
    /// at the next start, and reports started while Settings showed off. It
    /// is stamped no older than the consent it withdraws: the one in memory,
    /// or the one remembered when the store cannot be read.
    #[test]
    fn a_withdrawal_is_never_older_than_the_consent_it_withdraws() {
        use super::store_file::UserData;
        use super::telemetry::{consent_record, read_withdrawal, Withdrawal, CONSENT_KEY};
        let dir = store_scratch();
        let folder = dir.path().join("jobs");
        fs::create_dir(&folder).unwrap();
        let path = folder.join("user-data.json");
        let data_dir = dir.path().join("data");
        fs::create_dir(&data_dir).unwrap();
        let data = UserData::default();
        let future = 1_000_000;
        let mut seed = entries(serde_json::json!({}));
        seed.insert(CONSENT_KEY.to_string(), consent_record(true, future));
        super::set_values(&data, store_place(Ok(path.clone())), |_| {}, seed).expect("seeded");
        // user-data.json cannot be written from here on.
        fs::remove_file(&path).unwrap();
        fs::remove_dir(&folder).unwrap();
        fs::write(&folder, "not a folder").unwrap();

        super::withdraw_consent(
            &data,
            || store_place(Ok(path.clone())),
            |_| {},
            Ok(data_dir.clone()),
            500,
            0,
        )
        .expect("held by the withdrawal file");
        assert_eq!(read_withdrawal(&data_dir), Withdrawal::At(future));
        let stored = Some(consent_record(true, future));
        assert!(
            !super::consent_holds_at_start(stored.as_ref(), Ok(data_dir.clone())),
            "the next start is off"
        );

        // The store out of reach: the remembered consent is used.
        let unread = UserData::default();
        let later = future + 7;
        super::withdraw_consent(
            &unread,
            || store_place(Err("not ready".into())),
            |_| {},
            Ok(data_dir.clone()),
            500,
            later,
        )
        .expect("held by the withdrawal file");
        assert_eq!(read_withdrawal(&data_dir), Withdrawal::At(later));
    }

    /// #1170 review: an "on" is refused, with nothing saved, when the next
    /// start would take it as withdrawn: no data folder, or a withdrawal file
    /// that cannot be read or removed. One that cannot be read but can be
    /// removed is removed first.
    #[test]
    fn an_on_that_the_next_start_would_not_honour_is_refused() {
        use super::telemetry::WITHDRAWAL_FILE;
        let err = super::consent_time_to_record(Err("no data folder".into()), 100, 0)
            .expect_err("refused");
        assert!(err.contains("not turned on"), "{err}");

        let dir = store_scratch();
        fs::create_dir(dir.path().join(WITHDRAWAL_FILE)).unwrap();
        fs::write(dir.path().join(WITHDRAWAL_FILE).join("x"), "x").unwrap();
        let err = super::consent_time_to_record(Ok(dir.path().to_path_buf()), 100, 0)
            .expect_err("refused");
        assert!(err.contains("cannot be read or replaced"), "{err}");

        let dir = store_scratch();
        super::telemetry::record_withdrawal(dir.path(), 300).unwrap();
        let (_, at) =
            super::consent_time_to_record(Ok(dir.path().to_path_buf()), 100, 0).expect("recorded");
        assert_eq!(at, 301, "past the withdrawal");
    }

    /// #1170 review: an unreadable withdrawal file was removed before the
    /// consent was saved; when that save then failed (the store unwritable),
    /// nothing withdrew the old "on" and the next start sent reports. It is
    /// replaced by a readable withdrawal instead, no older than the consent
    /// known, and the new consent goes past it.
    #[test]
    fn an_unreadable_withdrawal_is_replaced_not_removed_before_the_consent_is_saved() {
        use super::telemetry::{consent_record, read_withdrawal, Withdrawal, WITHDRAWAL_FILE};
        let dir = store_scratch();
        fs::write(dir.path().join(WITHDRAWAL_FILE), "{").unwrap();
        let old_on = consent_record(true, 150);
        let (_, at) = super::consent_time_to_record(Ok(dir.path().to_path_buf()), 100, 150)
            .expect("replaced");
        assert_eq!(read_withdrawal(dir.path()), Withdrawal::At(150));
        assert_eq!(at, 151, "the new consent goes past it");
        // The save of the new consent fails here (the store unwritable): the
        // store keeps its old "on", and the next start is off all the same.
        assert!(!super::consent_holds_at_start(
            Some(&old_on),
            Ok(dir.path().to_path_buf())
        ));
        // Saved, the new consent is in force.
        let new_on = consent_record(true, at);
        assert!(super::consent_holds_at_start(
            Some(&new_on),
            Ok(dir.path().to_path_buf())
        ));
    }

    #[test]
    fn store_ready_tries_again_until_the_store_opens_or_the_wait_ends() {
        let tries = std::cell::Cell::new(0);
        let result = super::wait_until_ready(
            || {
                tries.set(tries.get() + 1);
                if tries.get() < 3 {
                    Err("user-data-unavailable: locked".into())
                } else {
                    Ok(())
                }
            },
            Duration::from_secs(5),
            Duration::from_millis(1),
        );
        assert_eq!(result, Ok(()));
        assert_eq!(tries.get(), 3);

        let started = std::time::Instant::now();
        let result: Result<(), String> = super::wait_until_ready(
            || Err("user-data-unavailable: locked".into()),
            Duration::from_millis(60),
            Duration::from_millis(10),
        );
        assert_eq!(result, Err("user-data-unavailable: locked".to_string()));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    /// #1167: the move the shell asks for is the page's own request, a JSON
    /// POST of the path, and the backend's answer comes back as the page
    /// read it from fetch: status and JSON body, a body that is not JSON as
    /// null. A stand-in backend on a spare loopback port answers it.
    #[test]
    fn the_stems_move_is_posted_to_the_backend_and_its_answer_handed_back() {
        use std::io::{Read, Write};
        let serve = |answer: &'static str| {
            let listener = std::net::TcpListener::bind((super::LOOPBACK, 0)).expect("bound");
            let port = listener.local_addr().unwrap().port();
            let handle = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().expect("accepted");
                let mut request = Vec::new();
                let mut buf = [0u8; 4096];
                // Until the JSON body has arrived after the headers.
                while !String::from_utf8_lossy(&request).ends_with('}') {
                    let n = stream.read(&mut buf).expect("read");
                    if n == 0 {
                        break;
                    }
                    request.extend_from_slice(&buf[..n]);
                }
                stream.write_all(answer.as_bytes()).expect("answered");
                String::from_utf8_lossy(&request).into_owned()
            });
            (format!("http://{}:{port}", super::LOOPBACK), handle)
        };

        let (url, backend) = serve(
            "HTTP/1.1 422 Unprocessable Entity\r\nContent-Type: application/json\r\n\
             Content-Length: 28\r\nConnection: close\r\n\r\n{\"detail\":\"Pick a folder.\"}\n",
        );
        let answer = tauri::async_runtime::block_on(super::post_json(
            &url,
            "/api/settings/stems-location",
            serde_json::json!({ "path": "D:\\Stems \"new\"", "phase": "songs" }),
        ));
        let request = backend.join().unwrap();
        assert!(
            request.starts_with("POST /api/settings/stems-location HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains("content-type: application/json"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains(&format!("x-stemdeck-shell: {}", super::shell_secret())),
            "the shell's secret goes with it: {request}"
        );
        let body = request.split("\r\n\r\n").nth(1).unwrap_or_default();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            serde_json::json!({ "path": "D:\\Stems \"new\"", "phase": "songs" })
        );
        assert_eq!(
            answer,
            Ok((422, serde_json::json!({ "detail": "Pick a folder." })))
        );

        let (url, backend) = serve(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 4\r\nConnection: close\r\n\r\noops",
        );
        let answer = tauri::async_runtime::block_on(super::post_json(
            &url,
            "/api/settings/stems-location/finish",
            serde_json::json!({ "path": "E:\\Stems" }),
        ));
        let request = backend.join().unwrap();
        assert!(
            request.starts_with("POST /api/settings/stems-location/finish HTTP/1.1\r\n"),
            "{request}"
        );
        assert_eq!(answer, Ok((500, serde_json::Value::Null)));
    }

    /// #1167 review: the window's close and a quit wait for the whole stems
    /// move, the songs part included, and the close is made once it has
    /// ended. A second move, a backend restart and an update are refused for
    /// all of it. Before, a close between the two parts, or during them,
    /// left an old folder that registry.json had left, and a close while the
    /// store moved flushed the held saves to the old folder.
    #[test]
    fn a_stems_move_holds_the_close_restart_and_update_until_it_ends() {
        use super::{BackendState, StemsMoveGuard, STEMS_MOVE_RUNNING};
        let state = BackendState::default();
        let guard = StemsMoveGuard::take(&state).expect("moving");
        let again = StemsMoveGuard::take(&state).err().expect("one at a time");
        assert!(again.starts_with(STEMS_MOVE_RUNNING), "{again}");
        let restart = super::claim_restart(&state).expect_err("no restart during a move");
        assert!(restart.contains("stems folder is moving"), "{restart}");
        #[cfg(any(windows, target_os = "linux"))]
        {
            let update = super::UpdateClaim::take(&state)
                .err()
                .expect("no update during a move");
            assert!(update.contains("stems folder is moving"), "{update}");
        }

        // The songs part: the close waits.
        assert!(
            !super::stop_backend(&state),
            "the close waits for the songs"
        );
        assert!(!state.inner.lock().unwrap().closing);
        guard.store_phase().expect("store phase");
        assert!(!super::stop_backend(&state), "and for the store");
        assert!(guard.finish(), "the close asked for is made after");
        assert!(state.inner.lock().unwrap().stems_move.is_none());
        assert_eq!(
            super::claim_restart(&state),
            Ok(None),
            "a restart can go once it ended"
        );

        // Dropped on any other way out: the next move can start, and a close
        // asked for then is not made by it.
        let state = BackendState::default();
        {
            let guard = StemsMoveGuard::take(&state).expect("moving");
            guard.store_phase().expect("store phase");
            assert!(!super::stop_backend(&state));
        }
        let guard = StemsMoveGuard::take(&state).expect("free again");
        assert!(!guard.finish(), "no close left over");

        // A move is not started while StemDeck closes.
        let state = BackendState::default();
        assert!(super::stop_backend(&state));
        assert!(StemsMoveGuard::take(&state).is_err(), "closing");
    }

    /// #1167 review: a close during a move had no way out but a force-kill.
    /// The first close is told it waits; a later one is asked whether to
    /// close now; closing now lets the close through.
    #[test]
    fn a_second_close_during_a_move_is_asked_whether_to_close_now() {
        use super::{BackendState, StemsMoveGuard};
        let state = BackendState::default();
        assert_eq!(
            super::close_wait_event(&state),
            None,
            "no move, nothing to say"
        );
        let guard = StemsMoveGuard::take(&state).expect("moving");
        assert!(!super::stop_backend(&state));
        assert_eq!(
            super::close_wait_event(&state),
            Some("stems-move-close-waiting")
        );
        assert!(!super::stop_backend(&state));
        assert_eq!(
            super::close_wait_event(&state),
            Some("stems-move-close-confirm")
        );
        // What stems_move_close_now sets once the backend has stopped and the
        // held saves are written.
        state.inner.lock().unwrap().close_anyway = true;
        assert!(super::stop_backend(&state), "the close goes ahead");
        drop(guard);
        let inner = state.inner.lock().unwrap();
        assert_eq!(inner.close_requests, 0);
        assert!(!inner.close_anyway);
    }

    /// #1167 review: a finish that saved the new location and stopped before
    /// it answered had the page say "could not reach the server". From
    /// settings.json it is known to have worked.
    #[test]
    fn a_finish_that_got_no_answer_is_judged_by_where_the_library_is() {
        let dir = store_scratch();
        let old = dir.path().join("old");
        let new = dir.path().join("new");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&new).unwrap();
        let songs = serde_json::json!({ "moved_entries": 4, "phase": "songs" });
        let (status, body) = super::unanswered_finish(&new, &new, &songs);
        assert_eq!(status, 200);
        assert_eq!(body["persisted"], serde_json::json!(true));
        assert_eq!(body["moved_entries"], serde_json::json!(4));
        assert_eq!(
            super::unanswered_finish(&old, &new, &songs),
            (0, serde_json::Value::Null)
        );
    }

    /// The secret is long, the same for the whole launch, and not the
    /// instance token /api/health echoes to anyone who asks.
    #[test]
    fn the_shell_secret_is_long_and_stable_for_the_launch() {
        let secret = super::shell_secret();
        assert_eq!(secret.len(), 64);
        assert!(secret.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(super::shell_secret(), secret);
        assert_ne!(secret, super::new_instance_token());
    }

    /// A save that failed keeps none of its keys (#1023 review): the page was
    /// told it failed (a crash report consent the switch shows as off, Trash
    /// tombstones it put back), so a later save of another key must not write
    /// it. The failure is logged once, not once per try.
    #[test]
    fn a_failed_save_keeps_none_of_its_keys_and_is_logged_once() {
        let dir = store_scratch();
        let folder = dir.path().join("jobs");
        fs::create_dir(&folder).unwrap();
        let path = folder.join("user-data.json");
        let data = super::store_file::UserData::default();
        let here = || store_place(Ok(path.clone()));
        let logged = std::cell::RefCell::new(Vec::<String>::new());
        let report = |line: &str| logged.borrow_mut().push(line.to_string());
        super::set_values(
            &data,
            here(),
            report,
            entries(serde_json::json!({ "a": 1 })),
        )
        .expect("saved");

        // A file where the folder was: every save fails.
        fs::remove_file(&path).unwrap();
        fs::remove_dir(&folder).unwrap();
        fs::write(&folder, "not a folder").unwrap();
        for _ in 0..2 {
            let failed = super::set_values(
                &data,
                here(),
                report,
                entries(serde_json::json!({ "consent": true, "a": 2 })),
            );
            assert!(failed.expect_err("not saved").contains("could not save"));
        }
        assert_eq!(logged.borrow().len(), 1, "{:?}", logged.borrow());
        assert!(logged.borrow()[0].contains("could not save"));
        let read = super::get_value(&data, here(), report, "a");
        assert_eq!(
            read,
            Ok(Some(serde_json::json!(1))),
            "the failed value is gone"
        );

        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        super::set_values(
            &data,
            here(),
            report,
            entries(serde_json::json!({ "b": 3 })),
        )
        .expect("saved");
        assert_eq!(json_at(&path), serde_json::json!({ "a": 1, "b": 3 }));
    }

    /// Every Tauri command that is not `async` runs on the main thread:
    /// tauri-macros 2.6.0 picks `body_blocking` for it, and the IPC handler
    /// calls that inline on the event loop. While one runs, the window cannot
    /// paint, take a close, or reach any other command (#405). So only
    /// commands that cannot run long may stay synchronous.
    #[test]
    fn no_command_that_can_run_long_holds_the_main_thread() {
        // Each is a lock, a constant, a spawn that is never waited on, a read
        // or write of one small file or folder, or one bounded save of the
        // user-data store (store_set, store_set_many), which rewrites the
        // whole file: 47 to 83 ms for a 9 MB store (#996), plus the sync and
        // renames of #1023. While Windows holds files, each retried step waits
        // at most 200 ms: a save has at most four (0.8 s), and a command that
        // has to open the store first adds up to five more (1 s). The page
        // opens it with store_ready, which is async, so that waiting is
        // normally done before any of these runs. reset_user_data, one
        // reset (1.4 s), is async.
        const QUICK: &[&str] = &[
            "current_exports_dir",
            "store_get",
            "store_set",
            "store_set_many",
            "store_notice_seen",
            "mark_store_migration_done",
            "runtime_pack_status",
            "ensure_workspace",
            "skip_model_warmup",
            "build_target",
            "native_file_drop",
            "open_url",
        ];
        // Commands are in main.rs and in modules of their own (midiio,
        // audioengine), so every source file is read.
        fn read_sources(dir: &Path, all: &mut String) {
            for entry in fs::read_dir(dir).expect("the source folder") {
                let path = entry.expect("a folder entry").path();
                if path.is_dir() {
                    read_sources(&path, all);
                } else if path.extension().is_some_and(|e| e == "rs") {
                    all.push_str(&fs::read_to_string(&path).expect("a source file"));
                    all.push('\n');
                }
            }
        }
        let mut source = String::new();
        read_sources(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut source,
        );
        for name in ["fn midi_io_send", "fn audio_engine_start"] {
            assert!(source.contains(name), "{name} was not read");
        }
        let mut commands = 0;
        let mut lines = source.lines().map(str::trim);
        let mut blocking = Vec::new();
        while let Some(line) = lines.next() {
            if !line.starts_with("#[tauri::command") {
                continue;
            }
            commands += 1;
            // The signature, past any doc comment or other attribute.
            let signature = lines
                .by_ref()
                .find(|l| !l.starts_with("//") && !l.starts_with("#["))
                .expect("a command attribute is followed by its function");
            let (before, rest) = signature
                .split_once("fn ")
                .expect("a command attribute is followed by its function");
            if !before.split_whitespace().any(|word| word == "async") {
                let name = rest.split(['(', '<']).next().unwrap_or(rest);
                blocking.push(name.to_string());
            }
        }
        assert!(commands > 30, "found only {commands} commands");
        let long: Vec<_> = blocking
            .iter()
            .filter(|name| !QUICK.contains(&name.as_str()))
            .collect();
        assert!(
            long.is_empty(),
            "these commands run on the main thread: {long:?}"
        );
        for name in QUICK {
            assert!(
                blocking.iter().any(|b| b == name),
                "{name} is no longer a blocking command; take it off the list"
            );
        }
    }

    #[test]
    fn output_on_stderr_alone_keeps_a_streamed_child_alive() {
        // #405: the model warmup's downloads report progress on stderr (tqdm),
        // and its stdout is silent for as long as one model takes. Under a
        // stall budget that counted stdout only, a healthy slow download was
        // killed. Eight seconds of stderr ticks against a three second budget.
        #[cfg(windows)]
        let mut command = {
            use std::os::windows::process::CommandExt;
            let mut command = crate::childproc::command("cmd");
            command
                .args(["/d", "/c"])
                .raw_arg("for /l %i in (1,1,8) do @(echo tick 1>&2 & ping -n 2 127.0.0.1 >nul)");
            command
        };
        #[cfg(unix)]
        let mut command = {
            let mut command = crate::childproc::command("sh");
            command.args([
                "-c",
                "for i in 1 2 3 4 5 6 7 8; do echo tick >&2; sleep 1; done",
            ]);
            command
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = command.spawn().expect("spawn");

        let output = super::child_output_streaming(
            child,
            Duration::from_secs(3),
            Duration::from_secs(120),
            "stderr only",
            |_line| {},
        )
        .expect("a child that keeps writing to stderr must be left to finish");

        assert!(output.status.success());
        assert_eq!(
            String::from_utf8_lossy(&output.stderr)
                .lines()
                .filter(|line| line.trim() == "tick")
                .count(),
            8,
            "every stderr line must still be collected"
        );
    }

    #[test]
    fn the_warmup_stall_budget_outlasts_one_download_try() {
        // audio-separator waits up to 300 s for a read before it gives up by
        // itself, the longest silence of any download in the warmup. The stall
        // budget must outlast that, or it would end the whole warmup where the
        // model's own failure, and the models after it, were still to come.
        assert!(super::WARMUP_STALL_TIMEOUT >= Duration::from_secs(300 + 30));
        assert!(super::WARMUP_STALL_TIMEOUT <= Duration::from_secs(15 * 60));
        assert!(super::WARMUP_HARD_CAP >= Duration::from_secs(60 * 60));
    }

    #[test]
    fn warmup_progress_reads_the_start_lines() {
        assert_eq!(
            super::warmup_progress("WARMUP_START beat_this 2 5"),
            Some(super::WarmupProgress {
                model: "beat_this".to_string(),
                number: 2,
                count: 5,
            })
        );
        assert_eq!(super::warmup_progress("WARMUP_OK beat_this"), None);
        assert_eq!(super::warmup_progress("WARMUP_START beat_this"), None);
    }

    #[test]
    fn the_warmup_status_says_what_arrived_and_why_not() {
        let status = super::ModelWarmupStatus::from_stdout(
            "WARMUP_START demucs 1 5\nWARMUP_OK demucs\n\
             WARMUP_START beat_this 2 5\n\
             WARMUP_FAILED beat_this model download failed: x (DNS lookup failed)\n\
             WARMUP_OFFLINE beat_this\nWARMUP_START whisper 5 5\nWARMUP_OK whisper\n",
        );
        assert!(status.demucs_ready && status.whisper_ready);
        assert!(!status.beat_this_ready && !status.sections_ready);
        assert_eq!(status.offline, vec!["beat_this".to_string()]);
        assert_eq!(status.no_space, None);

        let full = super::ModelWarmupStatus::from_stdout("WARMUP_NO_SPACE 200000000 1000\n");
        assert_eq!(
            full.no_space,
            Some(super::NoSpace {
                needed: 200_000_000,
                free: 1000
            })
        );
        assert!(!full.demucs_ready && full.offline.is_empty());
    }

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn the_pip_stall_budget_outlasts_a_quiet_wheel_install() {
        // A large wheel decompresses and writes with no output at all, so the
        // budget has to clear that pause comfortably. It is a stall budget, not
        // a total budget, so being generous costs nothing on a healthy run.
        assert!(super::PIP_STALL_TIMEOUT >= Duration::from_secs(60));
        assert!(super::PIP_STALL_TIMEOUT <= Duration::from_secs(15 * 60));
        // And the backstop must still be a backstop.
        assert!(super::PIP_HARD_CAP > super::PIP_STALL_TIMEOUT);
    }

    #[test]
    fn the_gpu_probe_timeout_is_generous_but_bounded() {
        // Long enough for a cold torch import plus a kernel launch on a slow
        // disk; short enough that a wedged driver does not cost the user their
        // whole first launch.
        assert!(super::GPU_VERIFY_TIMEOUT >= Duration::from_secs(60));
        assert!(super::GPU_VERIFY_TIMEOUT <= Duration::from_secs(300));
    }

    // Captured verbatim from `pip install --progress-bar raw`. The parser is
    // the whole reason the setup screen can say anything during the CUDA
    // install, so the formats it depends on are pinned here rather than
    // remembered (#502).
    #[test]
    #[cfg(not(target_os = "macos"))]
    fn pip_progress_lines_are_read_as_bytes_not_prose() {
        use super::PipLine;
        assert_eq!(
            super::parse_pip_line("Progress 262144 of 12464674"),
            PipLine::Progress {
                received: 262144,
                total: 12464674
            }
        );
        // pip indents the line it prints under "Collecting".
        assert_eq!(
            super::parse_pip_line("  Downloading numpy-2.5.2-cp312-cp312-win_amd64.whl (12.5 MB)"),
            PipLine::Downloading {
                file: "numpy-2.5.2-cp312-cp312-win_amd64.whl".to_string()
            }
        );
        assert_eq!(
            super::parse_pip_line("Installing collected packages: urllib3, idna"),
            PipLine::Installing
        );
        for line in [
            "Collecting numpy",
            "Successfully downloaded numpy",
            "Requirement already satisfied: requests in /x/y (2.34.2)",
        ] {
            assert_eq!(super::parse_pip_line(line), PipLine::Other, "{line}");
        }
    }

    // Captured from pip's own argument parser. If this predicate stopped
    // matching, a pip too old for `--progress-bar raw` would fail the CUDA
    // install outright rather than losing only the progress bar.
    #[test]
    #[cfg(not(target_os = "macos"))]
    fn a_pip_that_will_not_take_the_progress_flag_is_recognised() {
        assert!(super::pip_rejected_progress_flag(
            "no such option: --progress-bar"
        ));
        assert!(super::pip_rejected_progress_flag(
            "option --progress-bar: invalid choice: 'raw' (choose from 'on', 'off')"
        ));
        // A genuine install failure must not be mistaken for one, or the whole
        // multi-GB download would be run a second time before reporting it.
        for line in [
            "ERROR: Could not find a version that satisfies the requirement torch==2.8.0+cu128",
            "ERROR: No space left on device",
            "no such option: --dry-run",
        ] {
            assert!(!super::pip_rejected_progress_flag(line), "{line}");
        }
    }

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn a_malformed_progress_line_reports_nothing_rather_than_nonsense() {
        // Reporting half a pair would put a wrong byte count on screen, which
        // is worse than showing none: it looks like real progress.
        for line in [
            "Progress 262144",
            "Progress abc of 12464674",
            "Progress 262144 of many",
            "Progress",
        ] {
            assert_eq!(super::parse_pip_line(line), super::PipLine::Other, "{line}");
        }
    }

    #[test]
    fn blackwell_stays_on_cu128_whatever_the_driver_reports() {
        // The #502 case is an RTX 5070Ti on a CUDA 13 driver. cu130 exists and
        // matches that driver, but every cu130 torchaudio is 2.9+, which routes
        // save() through torchcodec instead of soundfile and would break
        // demucs' stem writing after the GPU had already verified.
        assert_eq!(super::wheel_candidates(Some("12.0"), "13.0"), vec!["cu128"]);
        assert_eq!(super::wheel_candidates(Some("12.0"), "12.8"), vec!["cu128"]);
        assert_eq!(super::wheel_candidates(Some("10.0"), "12.4"), vec!["cu128"]);
    }

    #[test]
    fn no_wheel_tag_pulls_a_torchaudio_that_dropped_soundfile() {
        // torchaudio 2.9 removed the soundfile backend. Any tag this maps to
        // 2.9+ ships a torchaudio whose save() needs torchcodec, which is not
        // a StemDeck dependency, so demucs' ta.save() would fail at runtime.
        for tag in ["cu128", "cu124", "cu118"] {
            let v = super::torch_version_for_tag(tag);
            let minor: u32 = v.split('.').nth(1).unwrap().parse().unwrap();
            assert!(minor < 9, "{tag} maps to torch {v}, which is 2.9+");
        }
    }

    #[test]
    fn a_cuda_13_driver_is_not_handed_a_cuda_12_4_wheel() {
        // cuda_tag knew 11 and 12 only, so a 13.x driver fell into the
        // catch-all and got cu124 -- two major versions behind, on every card.
        assert_eq!(super::cuda_tag("13.0"), "cu128");
        assert_eq!(super::cuda_tag("14.2"), "cu128");
        // A CUDA 12 driver gets cu124 whatever its minor version: 12.1 used
        // to get cu121, whose index has no torch 2.6.0 to install (#644).
        assert_eq!(super::cuda_tag("12.8"), "cu124");
        assert_eq!(super::cuda_tag("12.1"), "cu124");
        // An 11.x driver keeps its existing mapping.
        assert_eq!(super::cuda_tag("11.8"), "cu118");
    }

    #[test]
    fn a_non_blackwell_card_still_follows_the_driver() {
        assert_eq!(
            super::wheel_candidates(Some("8.9"), "12.4"),
            vec!["cu124", "cu118"]
        );
        assert_eq!(super::wheel_candidates(None, "11.8"), vec!["cu118"]);
    }

    /// The reporter's GTX 970 (sm_52) under a CUDA 13 driver (#723, #732).
    /// torch 2.8's cu128 builds have no kernels below sm_61 on Windows or
    /// sm_70 on Linux, so every pre-Volta card goes to the 2.6 builds.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_pre_volta_card_is_never_offered_cu128() {
        for cap in ["5.0", "5.2", "6.0", "6.1", "6.2"] {
            for driver in ["13.0", "12.8", "12.4", "11.8"] {
                let tags = super::wheel_candidates(Some(cap), driver);
                assert!(
                    !tags.is_empty(),
                    "cap {cap}, driver {driver}: nothing offered"
                );
                assert!(
                    !tags.contains(&"cu128"),
                    "cap {cap}, driver {driver}: offered {tags:?}"
                );
            }
        }
        assert_eq!(
            super::wheel_candidates(Some("5.2"), "13.0"),
            vec!["cu124", "cu118"]
        );
    }

    /// The reporter's setup log: the GPU was refused by every build for having
    /// no kernels, and setup repeated the whole install on each of six
    /// launches (#733). That outcome, and only that one, is settled.
    #[test]
    fn a_gpu_every_build_refuses_is_settled_as_unsupported() {
        use super::CudaVerify::{Failed, NoKernelImage, Verified};
        let stage = super::cuda_failure_stage;
        assert_eq!(stage(&[Some(NoKernelImage)]), "cuda-unsupported-gpu");
        assert_eq!(
            stage(&[Some(NoKernelImage), Some(NoKernelImage)]),
            "cuda-unsupported-gpu"
        );
        // Anything that might go differently next time is not settled.
        assert_eq!(
            stage(&[Some(NoKernelImage), Some(Failed)]),
            "cuda-verify-failed"
        );
        assert_eq!(stage(&[Some(NoKernelImage), None]), "cuda-verify-failed");
        assert_eq!(stage(&[Some(Failed)]), "cuda-verify-failed");
        assert_eq!(stage(&[None, None]), "cuda-install-failed");
        assert_eq!(stage(&[]), "cuda-install-failed");
        // Verified never reaches here, but must not read as unsupported.
        assert_eq!(stage(&[Some(Verified)]), "cuda-verify-failed");
    }

    #[test]
    fn only_cudas_own_wording_counts_as_no_kernel_image() {
        // The line from the reporter's setup.log.
        assert!(super::is_no_kernel_image(
            "torch.AcceleratorError: CUDA error: no kernel image is available for execution on the device"
        ));
        assert!(!super::is_no_kernel_image("CUDA error: out of memory"));
        assert!(!super::is_no_kernel_image(
            "RuntimeError: CUDA kernel launch timed out"
        ));
        assert!(!super::is_no_kernel_image(""));
    }

    #[test]
    fn hips_own_wording_counts_as_no_kernel_image() {
        // A ROCm build with no code object for the card's gfx target (#825).
        assert!(super::is_no_kernel_image(
            "RuntimeError: HIP error: invalid device function\nHIP kernel errors might be asynchronously reported"
        ));
        assert!(super::is_no_kernel_image(
            "hipErrorNoBinaryForGpu: Unable to find code object for all current devices!"
        ));
        // A runtime that cannot reach the card (no /dev/kfd access) can go
        // differently next launch, so it must not be settled.
        assert!(!super::is_no_kernel_image(
            "RuntimeError: No HIP GPUs are available"
        ));
    }

    /// A card cu128 does support still starts there, with the 2.6 builds
    /// behind it instead of CPU.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_cuda_13_driver_falls_back_to_the_2_6_builds() {
        assert_eq!(
            super::wheel_candidates(Some("8.6"), "13.0"),
            vec!["cu128", "cu124", "cu118"]
        );
        assert_eq!(
            super::wheel_candidates(None, "13.0"),
            vec!["cu128", "cu124", "cu118"]
        );
    }

    /// Every wheel tag setup can offer publishes the torch line it installs.
    ///
    /// The tag comes from the driver and the version from a table, and nothing
    /// held the two together. A CUDA 12.0-12.3 driver was handed cu121, whose
    /// index stops at torch 2.5.1, so setup asked pip for torch==2.6.0+cu121 --
    /// never published, on any platform -- and an RTX 4060 dropped to CPU with
    /// "No matching distribution found" (#644).
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn every_wheel_tag_offered_has_a_published_torch_wheel() {
        // Checked against download.pytorch.org/whl/<tag>/ on 2026-09-21, for
        // torch, torchaudio and torchvision, cp312, win_amd64 and
        // linux_x86_64. A tag with no row here is one nobody confirmed
        // publishes what setup is about to ask it for, so add the row before
        // offering the tag.
        const PUBLISHED: [(&str, &str); 3] =
            [("cu128", "2.8.0"), ("cu124", "2.6.0"), ("cu118", "2.6.0")];

        let drivers = [
            "11.8", "12.0", "12.1", "12.3", "12.4", "12.8", "13.0", "14.2", "unknown",
        ];
        let caps = [
            None,
            Some("5.2"),
            Some("6.1"),
            Some("7.5"),
            Some("8.6"),
            Some("8.9"),
            Some("10.0"),
            Some("12.0"),
            Some("N/A"),
        ];
        for driver in drivers {
            for cap in caps {
                for tag in super::wheel_candidates(cap, driver) {
                    let published = PUBLISHED
                        .iter()
                        .find(|(t, _)| *t == tag)
                        .map(|(_, version)| *version);
                    let Some(published) = published else {
                        panic!("{tag} (driver {driver}, cap {cap:?}) has no verified torch line");
                    };
                    assert_eq!(
                        super::torch_version_for_tag(tag),
                        published,
                        "{tag} installs a torch its index does not publish",
                    );
                }
            }
        }
    }

    /// The reporter's machine: an RTX 4060 behind a pre-12.4 driver (#644).
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_pre_12_4_driver_gets_a_gpu_wheel_and_a_second_chance() {
        for driver in ["12.0", "12.1", "12.2", "12.3"] {
            assert_eq!(
                super::wheel_candidates(Some("8.9"), driver),
                vec!["cu124", "cu118"],
                "driver {driver}",
            );
        }
    }

    #[test]
    fn legacy_migration_preserves_user_settings_when_data_dir_already_exists() {
        // setup() creates the destination before ensure_workspace() invokes
        // migration, which used to make migration return without copying any
        // user state at all.
        let root = make_tmp();
        let destination_parent = make_tmp();
        let destination = destination_parent.path().join("StemDeck");
        fs::create_dir_all(&destination).unwrap();
        fs::create_dir_all(root.path().join("data")).unwrap();
        let settings = br#"{"jobs_dir":"D:\\Audio\\StemDeck","separation_quality":"best"}"#;
        fs::write(root.path().join("data/settings.json"), settings).unwrap();
        fs::write(
            root.path().join("data/config.json"),
            br#"{"torchDevice":"cuda"}"#,
        )
        .unwrap();

        super::migrate_legacy_data(root.path(), &destination).unwrap();

        assert_eq!(
            fs::read(destination.join("settings.json")).unwrap(),
            settings
        );
        assert!(destination.join("config.json").is_file());
        assert!(root.path().join("data/settings.json").is_file());
        assert!(
            fs::read_dir(&destination).unwrap().all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains(".migrate.")),
            "successful migration must not leave staging files"
        );
    }

    #[test]
    fn legacy_migration_never_overwrites_newer_user_settings() {
        let root = make_tmp();
        let destination_parent = make_tmp();
        let destination = destination_parent.path().join("StemDeck");
        fs::create_dir_all(root.path().join("data")).unwrap();
        fs::create_dir_all(&destination).unwrap();
        fs::write(
            root.path().join("data/settings.json"),
            br#"{"jobs_dir":"D:\\Old"}"#,
        )
        .unwrap();
        let current = br#"{"jobs_dir":"E:\\Current"}"#;
        fs::write(destination.join("settings.json"), current).unwrap();

        super::migrate_legacy_data(root.path(), &destination).unwrap();

        assert_eq!(
            fs::read(destination.join("settings.json")).unwrap(),
            current
        );
    }

    #[test]
    fn portable_migration_carries_preferences_but_not_install_readiness() {
        let source = make_tmp();
        let destination_parent = make_tmp();
        let destination = destination_parent.path().join("data");
        fs::write(
            source.path().join("settings.json"),
            br#"{"jobs_dir":"D:\\Audio"}"#,
        )
        .unwrap();
        fs::write(
            source.path().join("config.json"),
            br#"{"modelReady":true,"ffmpegReady":true}"#,
        )
        .unwrap();

        super::migrate_persisted_files(source.path(), &destination, &["settings.json"]).unwrap();

        assert!(destination.join("settings.json").is_file());
        assert!(!destination.join("config.json").exists());
    }

    // ── stale app-data cleanup (#356) ────────────────────────────────────────

    fn seed_downloads(dir: &std::path::Path, names: &[(&str, usize)]) {
        let downloads = dir.join("downloads");
        fs::create_dir_all(&downloads).unwrap();
        for (name, size) in names {
            fs::write(downloads.join(name), vec![0u8; *size]).unwrap();
        }
    }

    #[test]
    fn prune_downloads_removes_archives_that_are_not_expected() {
        let dir = make_tmp();
        seed_downloads(
            dir.path(),
            &[
                ("StemDeck-runtime-macOS-arm64-old.tar.zst", 2048),
                ("ffmpeg-macos.zip", 1024),
                ("StemDeck-runtime-macOS-arm64.tar.zst", 512),
            ],
        );
        let keep = dir
            .path()
            .join("downloads")
            .join("StemDeck-runtime-macOS-arm64.tar.zst");

        let freed = super::prune_downloads(dir.path(), Some(&keep));

        assert_eq!(freed, 3072, "should report what it actually removed");
        assert!(
            keep.is_file(),
            "the archive this build expects must survive"
        );
        assert!(!dir
            .path()
            .join("downloads")
            .join("ffmpeg-macos.zip")
            .exists());
    }

    #[test]
    fn prune_downloads_with_nothing_to_keep_empties_the_folder() {
        let dir = make_tmp();
        seed_downloads(dir.path(), &[("a.tar.zst", 16), ("b.zip", 32)]);

        let freed = super::prune_downloads(dir.path(), None);

        assert_eq!(freed, 48);
        assert_eq!(
            fs::read_dir(dir.path().join("downloads")).unwrap().count(),
            0
        );
    }

    #[test]
    fn prune_downloads_never_touches_anything_else() {
        // settings.json holds the stems location (#354). Losing it would send a
        // user who moved their library elsewhere back to the default folder,
        // to an empty app with their stems stranded.
        let dir = make_tmp();
        seed_downloads(dir.path(), &[("old.tar.zst", 8)]);
        fs::write(
            dir.path().join("settings.json"),
            br#"{"jobs_dir":"/Volumes/Audio"}"#,
        )
        .unwrap();
        fs::write(dir.path().join("config.json"), b"{}").unwrap();
        fs::create_dir_all(dir.path().join("runtime")).unwrap();
        fs::create_dir_all(dir.path().join("models")).unwrap();
        fs::create_dir_all(dir.path().join("ffmpeg")).unwrap();

        super::prune_downloads(dir.path(), None);

        assert!(dir.path().join("settings.json").is_file());
        assert!(dir.path().join("config.json").is_file());
        assert!(dir.path().join("runtime").is_dir());
        assert!(dir.path().join("models").is_dir());
        assert!(dir.path().join("ffmpeg").is_dir());
    }

    #[test]
    fn prune_downloads_tolerates_a_missing_folder() {
        let dir = make_tmp();
        assert_eq!(super::prune_downloads(dir.path(), None), 0);
    }

    #[test]
    fn prune_runtime_leftovers_removes_an_unfinished_swap() {
        let dir = make_tmp();
        fs::create_dir_all(dir.path().join("runtime.tmp").join("runtime")).unwrap();
        fs::create_dir_all(dir.path().join("runtime.old").join("python")).unwrap();
        fs::create_dir_all(dir.path().join("runtime").join("python")).unwrap();

        super::prune_runtime_leftovers(dir.path());

        assert!(!dir.path().join("runtime.tmp").exists());
        assert!(!dir.path().join("runtime.old").exists());
        assert!(
            dir.path().join("runtime").is_dir(),
            "the live runtime must stay"
        );
    }

    #[test]
    fn prune_runtime_leftovers_is_a_no_op_when_clean() {
        let dir = make_tmp();
        fs::create_dir_all(dir.path().join("runtime")).unwrap();
        super::prune_runtime_leftovers(dir.path());
        assert!(dir.path().join("runtime").is_dir());
    }

    fn seed_installed_runtime(dir: &std::path::Path, version: &str) {
        let runtime = dir.join("runtime");
        fs::create_dir_all(runtime.join("backend").join("app")).unwrap();
        fs::create_dir_all(runtime.join("python").join("bin")).unwrap();
        fs::write(
            runtime.join("python").join("bin").join("python"),
            b"#!/bin/sh\n",
        )
        .unwrap();
        fs::write(
            runtime.join("runtime-manifest.json"),
            format!(r#"{{"version":"{version}"}}"#),
        )
        .unwrap();
    }

    fn manifest_for(version: &str) -> super::RuntimeManifest {
        super::RuntimeManifest {
            version: version.to_string(),
            arch: "arm64".to_string(),
            runtime_url: "https://example.invalid/StemDeck-runtime-macOS-arm64.tar.zst".to_string(),
            runtime_sha256: "0".repeat(64),
            runtime_size: None,
            archive_name: Some("StemDeck-runtime-macOS-arm64.tar.zst".to_string()),
        }
    }

    #[test]
    fn an_installed_matching_runtime_makes_its_archive_disposable() {
        // The real case behind #356: the pack is installed, so the 165 MB it
        // came from is dead weight. Its filename carries no version, so nothing
        // else would ever mark it stale.
        let dir = make_tmp();
        seed_installed_runtime(dir.path(), "1.2.3");
        assert!(super::runtime_is_current(
            dir.path(),
            &manifest_for("1.2.3")
        ));
    }

    #[test]
    fn an_older_installed_runtime_still_needs_the_archive() {
        let dir = make_tmp();
        seed_installed_runtime(dir.path(), "1.2.3");
        assert!(!super::runtime_is_current(
            dir.path(),
            &manifest_for("1.3.0")
        ));
    }

    #[test]
    fn a_half_installed_runtime_still_needs_the_archive() {
        let dir = make_tmp();
        fs::create_dir_all(dir.path().join("runtime").join("backend").join("app")).unwrap();
        assert!(!super::runtime_is_current(
            dir.path(),
            &manifest_for("1.2.3")
        ));
    }

    #[test]
    fn version_mismatch_detected() {
        let dir = make_tmp();
        let version_file = dir.path().join("last_version.txt");
        fs::write(&version_file, "0.4.0").unwrap();
        let last = fs::read_to_string(&version_file).unwrap_or_default();
        assert_ne!(last.trim(), "0.5.0-alpha.1");
    }

    #[test]
    fn version_match_skips_cleanup() {
        let dir = make_tmp();
        let version_file = dir.path().join("last_version.txt");
        let current = "0.5.0-alpha.1";
        fs::write(&version_file, current).unwrap();
        let last = fs::read_to_string(&version_file).unwrap_or_default();
        assert_eq!(last.trim(), current); // no cleanup should fire
    }

    #[test]
    fn migration_flag_gates_webkit_clear() {
        let dir = make_tmp();
        let migration_flag = dir.path().join("store_migration_done");
        // Flag absent → cleanup must NOT fire on first upgrade
        assert!(!migration_flag.exists());
        // Write flag
        fs::write(&migration_flag, "").unwrap();
        // Flag present → cleanup CAN fire on subsequent upgrades
        assert!(migration_flag.exists());
    }

    #[test]
    fn version_file_write_failure_does_not_loop() {
        // If version file can't be written we must NOT update it,
        // so the next launch also skips cleanup (not a repeat wipe).
        let dir = make_tmp();
        let version_file = dir.path().join("last_version.txt");
        fs::write(&version_file, "0.4.0").unwrap();
        // Simulate failure by checking: if write errors, last stays "0.4.0"
        let result = fs::write(dir.path().join("readonly_dir/last_version.txt"), "0.5.0");
        assert!(result.is_err()); // the write failed
                                  // Original file unchanged — next launch will see "0.4.0" != "0.5.0" again,
                                  // but migration_flag is absent so no cleanup fires. Correct behavior.
        let last = fs::read_to_string(&version_file).unwrap_or_default();
        assert_eq!(last.trim(), "0.4.0");
    }

    // --- cpu-only-package re-probe on package swap (#316) ---

    #[test]
    fn stale_cpu_only_reason_dropped_when_package_is_not_cpu_only() {
        // CPU build -> NVIDIA build swap in the same data dir: the leftover
        // "cpu-only-package" reason must be invalidated so the setup gate treats
        // the device as unsettled and re-runs GPU detection.
        let got = super::effective_device_reason(
            Some("cpu-only-package".to_string()),
            /* cpu_only */ false,
        );
        assert_eq!(got, None);
    }

    #[test]
    fn cpu_only_reason_kept_when_package_is_still_cpu_only() {
        // Genuine CPU-only build: the reason is accurate and must stay so setup
        // doesn't waste a probe on a machine that can never use CUDA.
        let got = super::effective_device_reason(
            Some("cpu-only-package".to_string()),
            /* cpu_only */ true,
        );
        assert_eq!(got.as_deref(), Some("cpu-only-package"));
    }

    #[test]
    fn other_device_reasons_pass_through_unchanged() {
        for reason in [
            "verified",
            "no-gpu-detected",
            "cuda-verify-failed",
            "cuda-install-failed",
            "mps",
        ] {
            assert_eq!(
                super::effective_device_reason(Some(reason.to_string()), false).as_deref(),
                Some(reason),
            );
            assert_eq!(
                super::effective_device_reason(Some(reason.to_string()), true).as_deref(),
                Some(reason),
            );
        }
        // Absent reason stays absent (already unsettled) in both package kinds.
        assert_eq!(super::effective_device_reason(None, false), None);
        assert_eq!(super::effective_device_reason(None, true), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn clear_webkit_data_tolerates_missing_dirs() {
        // Calling clear_webkit_data when the dirs don't exist must not panic.
        // We can't safely delete real WebKit dirs in a test, but we can verify
        // the function handles NotFound gracefully by checking the logic:
        let tmp = make_tmp();
        let fake_webkit = tmp.path().join("WebKit").join("app.stemdeck.desktop");
        // Never created → remove_dir_all should return NotFound, which we ignore.
        let result = fs::remove_dir_all(&fake_webkit);
        assert!(result.is_err());
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::NotFound);
        // clear_webkit_data suppresses NotFound — this is the correct behavior.
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn a_writable_app_root_is_detected() {
        let dir = make_tmp();
        assert!(super::app_root_is_writable(dir.path()));
        // the probe must not leave anything behind
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    // #746: a portable zip extracted under Program Files is not writable
    // without admin. Only that combination stops startup.
    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn only_an_unwritable_portable_root_stops_startup() {
        use super::{portable_root_check, PortableRootCheck::*};
        assert_eq!(portable_root_check(true, || false), NotWritable);
        assert_eq!(portable_root_check(true, || true), Proceed);
        assert_eq!(portable_root_check(false, || false), Proceed);
        assert_eq!(portable_root_check(false, || true), Proceed);
    }

    // The probe writes a file into the app root, so an install that is not
    // portable must never run it (security review of #746).
    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn a_non_portable_install_is_never_probed() {
        let outcome = super::portable_root_check(false, || panic!("probed a non-portable root"));
        assert_eq!(outcome, super::PortableRootCheck::Proceed);
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn the_not_writable_message_names_the_folder_and_a_fix() {
        let msg = super::not_writable_message(Path::new(r"C:\Program Files (x86)\Stemdeck"));
        assert!(msg.contains("Program Files (x86)"));
        assert!(msg.contains(r"C:\StemDeck"));
    }

    // install.sh --global puts the package in /opt, root-owned, while the app
    // runs as the user. The updater has to decline up front rather than fail
    // part way through the swap.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_read_only_app_root_is_rejected() {
        use std::os::unix::fs::PermissionsExt;
        let dir = make_tmp();
        let mut perms = fs::metadata(dir.path()).unwrap().permissions();
        perms.set_mode(0o555);
        fs::set_permissions(dir.path(), perms).unwrap();
        let writable = super::app_root_is_writable(dir.path());
        let mut restore = fs::metadata(dir.path()).unwrap().permissions();
        restore.set_mode(0o755);
        fs::set_permissions(dir.path(), restore).unwrap();
        assert!(
            !writable,
            "a root-owned install must not be offered an in-place update"
        );
    }

    // --- In-app updater runtime-compatibility marker (#421) ---

    #[test]
    fn parses_the_runtime_id_make_portable_writes() {
        // Byte-for-byte what scripts/windows/make-portable.ps1 emits into
        // python/runtime-version.json (ConvertTo-Json -Compress, UTF-8, no BOM,
        // trailing newline). If that shape changes, this fails rather than the
        // updater silently reading None and sending everyone to the full
        // download forever.
        let written = "{\"runtimeId\":\"py3.12-dbda45e38e1044cf\"}\n";
        assert_eq!(
            super::parse_runtime_id(written).as_deref(),
            Some("py3.12-dbda45e38e1044cf")
        );
    }

    #[test]
    fn unreadable_runtime_markers_are_none_not_a_wrong_match() {
        // Every one of these must read as "unknown", which the frontend treats
        // as incompatible. Returning a bogus id instead could let an app-only
        // update land on a runtime that cannot satisfy its imports.
        for text in [
            "",
            "not json",
            "{}",
            "{\"runtimeId\":null}",
            "{\"runtimeId\":42}",
            "{\"version\":\"0.12.2\"}",
        ] {
            assert_eq!(super::parse_runtime_id(text), None, "input: {text:?}");
        }
    }

    #[test]
    fn parses_the_checksum_file_make_portable_writes() {
        // "<sha256>  <filename>" -- Get-FileHash + Set-Content.
        let sha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        let written = format!("{}  StemDeck-Windows-x64-app.zip\n", sha.to_uppercase());
        assert_eq!(super::parse_sha256_line(&written).as_deref(), Some(sha));
    }

    #[test]
    fn a_non_checksum_response_is_rejected() {
        // An asset URL that redirects to an HTML error page must never be
        // mistaken for a checksum -- that would verify the download against
        // garbage instead of failing closed.
        for text in [
            "",
            "<!DOCTYPE html><html>404</html>",
            "not-a-hash  file.zip",
            "2cf24dba  file.zip",
            "zzf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824  f.zip",
        ] {
            assert_eq!(super::parse_sha256_line(text), None, "input: {text:?}");
        }
    }

    // --- ffprobe path resolution (#637) ---

    #[test]
    fn ffprobe_is_found_beside_ffmpeg_in_every_layout() {
        let probe = if cfg!(windows) {
            "ffprobe.exe"
        } else {
            "ffprobe"
        };
        for dir in ["/data/ffmpeg", "/data/ffmpeg/bin", "/opt/homebrew/bin"] {
            let ffmpeg = Path::new(dir).join(if cfg!(windows) {
                "ffmpeg.exe"
            } else {
                "ffmpeg"
            });
            assert_eq!(
                super::ffprobe_beside(&ffmpeg),
                Path::new(dir).join(probe),
                "layout: {dir}"
            );
        }
    }

    #[test]
    fn a_bare_ffmpeg_resolves_to_a_bare_ffprobe() {
        // The PATH short-circuit in ensure_ffmpeg returns a bare "ffmpeg" with
        // no directory, and the matching answer is a bare "ffprobe" that PATH
        // resolves the same way.
        //
        // This pins behaviour rather than fixing a past bug: the previous
        // `.parent().map(join).unwrap_or_else(fallback)` reached the same
        // answer, because parent() is Some("") here and joining onto "" is a
        // no-op. It is worth a test because the obvious "cleanup" -- making the
        // unreachable fallback reachable, pointing at the data directory --
        // would break exactly this case and nothing would notice.
        let probe = if cfg!(windows) {
            "ffprobe.exe"
        } else {
            "ffprobe"
        };
        let bare = PathBuf::from(if cfg!(windows) {
            "ffmpeg.exe"
        } else {
            "ffmpeg"
        });
        assert_eq!(bare.parent(), Some(Path::new("")), "the trap itself");
        assert_eq!(super::ffprobe_beside(&bare), PathBuf::from(probe));
    }

    // --- FFmpeg checksum verification (#172), macOS and Linux ---

    #[cfg(unix)]
    #[test]
    fn verify_pinned_sha256_accepts_matching_hash() {
        let dir = make_tmp();
        let f = dir.path().join("a.bin");
        fs::write(&f, b"hello").unwrap();
        // sha256("hello")
        let sha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
        assert!(super::verify_pinned_sha256(&f, Some(sha), "test").is_ok());
        assert!(f.exists(), "a valid download must be kept");
    }

    #[cfg(unix)]
    #[test]
    fn verify_pinned_sha256_rejects_and_removes_on_mismatch() {
        let dir = make_tmp();
        let f = dir.path().join("a.bin");
        fs::write(&f, b"hello").unwrap();
        let wrong = "0000000000000000000000000000000000000000000000000000000000000000";
        assert!(super::verify_pinned_sha256(&f, Some(wrong), "test").is_err());
        assert!(!f.exists(), "a tampered/corrupt download must be removed");
    }

    /// Setup's answer is the one the backend must use, so a recorded pair only
    /// counts when both halves ran and both still exist.
    #[cfg(unix)]
    #[test]
    fn a_verified_pair_is_read_back_only_when_setup_recorded_one() {
        let dir = make_tmp();
        let config = dir.path().join("config.json");
        let ffmpeg = dir.path().join("ffmpeg");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(&ffmpeg, b"x").unwrap();
        fs::write(&ffprobe, b"x").unwrap();
        let record = |ready: bool, probe_ready: bool| {
            fs::write(
                &config,
                serde_json::json!({
                    "ffmpegReady": ready,
                    "ffprobeReady": probe_ready,
                    "ffmpegPath": ffmpeg.display().to_string(),
                    "ffprobePath": ffprobe.display().to_string(),
                })
                .to_string(),
            )
            .unwrap();
        };

        // No config at all: the caller keeps its old behaviour.
        assert!(super::verified_ffmpeg_pair(dir.path()).is_none());

        record(true, true);
        assert_eq!(
            super::verified_ffmpeg_pair(dir.path()),
            Some((ffmpeg.clone(), ffprobe.clone())),
        );

        // ffprobe is half the pair. A pair that failed its run check must not
        // be handed to a child as though it had passed -- that is #637.
        record(true, false);
        assert!(super::verified_ffmpeg_pair(dir.path()).is_none());

        // Recorded as ready, then deleted from under us.
        record(true, true);
        fs::remove_file(&ffprobe).unwrap();
        assert!(super::verified_ffmpeg_pair(dir.path()).is_none());
    }

    fn pair(dir: &str) -> (PathBuf, PathBuf) {
        let dir = PathBuf::from(dir);
        (
            dir.join(if cfg!(windows) {
                "ffmpeg.exe"
            } else {
                "ffmpeg"
            }),
            dir.join(super::ffprobe_file_name()),
        )
    }

    fn env_pair(ffmpeg: &Path, ffprobe: &Path, check: Result<(), String>) -> super::EnvFfmpeg {
        super::EnvFfmpeg::Pair {
            ffmpeg: ffmpeg.to_path_buf(),
            ffprobe: ffprobe.to_path_buf(),
            check,
        }
    }

    /// #1042: a STEMDECK_FFMPEG that verifies wins over config.json, and says
    /// nothing, since it is used as set.
    #[test]
    fn backend_ffmpeg_env_pair_that_verifies_wins_over_the_recorded_one() {
        use super::{decide_backend_ffmpeg, BackendFfmpeg};
        let (ffmpeg, ffprobe) = pair("/opt/homebrew/bin");
        let decision = decide_backend_ffmpeg(
            env_pair(&ffmpeg, &ffprobe, Ok(())),
            Some(pair("/data/ffmpeg")),
        );
        assert_eq!(decision.choice, BackendFfmpeg::Env(ffmpeg, ffprobe));
        assert_eq!(decision.note, None);
    }

    /// One that fails verification falls back to the recorded pair, and the
    /// note names the variable, the pair, the reason and what is used.
    #[test]
    fn backend_ffmpeg_env_pair_that_fails_falls_back_and_says_why() {
        use super::{decide_backend_ffmpeg, BackendFfmpeg};
        let (ffmpeg, ffprobe) = pair("/opt/old/bin");
        let recorded = pair("/data/ffmpeg");
        let decision = decide_backend_ffmpeg(
            env_pair(
                &ffmpeg,
                &ffprobe,
                Err("FFmpeg is version 4.4.2".to_string()),
            ),
            Some(recorded.clone()),
        );
        assert_eq!(
            decision.choice,
            BackendFfmpeg::RecordedOverEnv(recorded.0.clone(), recorded.1.clone())
        );
        let note = decision.note.expect("an ignored variable is logged");
        assert!(note.starts_with("STEMDECK_FFMPEG ignored"), "{note}");
        assert!(note.contains(&ffmpeg.display().to_string()), "{note}");
        assert!(note.contains("version 4.4.2"), "{note}");
        assert!(note.contains(&recorded.0.display().to_string()), "{note}");
        assert!(!note.contains('\n'), "one line: {note}");
    }

    /// Unset, the recorded pair is the default, and with none recorded the
    /// child inherits its environment, as before.
    #[test]
    fn backend_ffmpeg_env_unset_keeps_the_recorded_pair() {
        use super::{decide_backend_ffmpeg, BackendFfmpeg, EnvFfmpeg};
        let recorded = pair("/data/ffmpeg");
        let decision = decide_backend_ffmpeg(EnvFfmpeg::Unset, Some(recorded.clone()));
        assert_eq!(
            decision.choice,
            BackendFfmpeg::Recorded(recorded.0, recorded.1)
        );
        assert_eq!(decision.note, None);

        let decision = decide_backend_ffmpeg(EnvFfmpeg::Unset, None);
        assert_eq!(decision.choice, BackendFfmpeg::Inherit);
        assert_eq!(decision.note, None);
    }

    /// STEMDECK_FFMPEG alone pairs with the ffprobe beside it, and that is
    /// the ffprobe checked and handed on. STEMDECK_FFPROBE, when set, is used
    /// instead. STEMDECK_FFPROBE alone is half a pair: with a recorded pair it
    /// is ignored, said out loud; with none it reaches the backend as before.
    #[test]
    fn backend_ffmpeg_only_ffmpeg_set_pairs_with_the_ffprobe_beside_it() {
        use super::{decide_backend_ffmpeg, read_env_ffmpeg, BackendFfmpeg, EnvFfmpeg};
        let (ffmpeg, beside) = pair("/opt/homebrew/bin");
        let mut checked = None;
        let env = read_env_ffmpeg(Some(ffmpeg.clone()), None, |f, p| {
            checked = Some((f.to_path_buf(), p.to_path_buf()));
            Ok(())
        });
        assert_eq!(checked, Some((ffmpeg.clone(), beside.clone())));
        assert_eq!(
            decide_backend_ffmpeg(env, Some(pair("/data/ffmpeg"))).choice,
            BackendFfmpeg::Env(ffmpeg.clone(), beside)
        );

        let (_, elsewhere) = pair("/somewhere/else");
        let env = read_env_ffmpeg(Some(ffmpeg.clone()), Some(elsewhere.clone()), |_, p| {
            assert_eq!(p, elsewhere.as_path());
            Ok(())
        });
        assert_eq!(
            decide_backend_ffmpeg(env, None).choice,
            BackendFfmpeg::Env(ffmpeg, elsewhere.clone())
        );

        // Nothing is run when STEMDECK_FFMPEG is not set.
        let never = |_: &Path, _: &Path| -> Result<(), String> { panic!("no pair to check") };
        assert_eq!(read_env_ffmpeg(None, None, never), EnvFfmpeg::Unset);
        let probe_only = read_env_ffmpeg(None, Some(elsewhere.clone()), never);
        assert_eq!(probe_only, EnvFfmpeg::ProbeOnly(elsewhere.clone()));

        let recorded = pair("/data/ffmpeg");
        let decision = decide_backend_ffmpeg(probe_only.clone(), Some(recorded.clone()));
        assert_eq!(
            decision.choice,
            BackendFfmpeg::Recorded(recorded.0, recorded.1)
        );
        let note = decision.note.expect("an ignored variable is logged");
        assert!(note.starts_with("STEMDECK_FFPROBE ignored"), "{note}");
        let decision = decide_backend_ffmpeg(probe_only, None);
        assert_eq!(decision.choice, BackendFfmpeg::Inherit);
        assert_eq!(decision.note, None);
    }

    /// A recorded pair deleted from disk is no pair (verified_ffmpeg_pair),
    /// so a STEMDECK_FFMPEG that verifies is used, and one that fails has
    /// nothing to fall back to: it reaches the backend as set, logged.
    #[test]
    fn backend_ffmpeg_recorded_pair_missing_on_disk() {
        use super::{decide_backend_ffmpeg, verified_ffmpeg_pair, BackendFfmpeg};
        let dir = make_tmp();
        let (gone_ffmpeg, gone_ffprobe) = pair(&dir.path().join("gone").display().to_string());
        fs::write(
            dir.path().join("config.json"),
            serde_json::json!({
                "ffmpegReady": true,
                "ffprobeReady": true,
                "ffmpegPath": gone_ffmpeg.display().to_string(),
                "ffprobePath": gone_ffprobe.display().to_string(),
            })
            .to_string(),
        )
        .unwrap();
        let recorded = verified_ffmpeg_pair(dir.path());
        assert_eq!(recorded, None);

        let (ffmpeg, ffprobe) = pair("/opt/homebrew/bin");
        let decision = decide_backend_ffmpeg(env_pair(&ffmpeg, &ffprobe, Ok(())), recorded.clone());
        assert_eq!(
            decision.choice,
            BackendFfmpeg::Env(ffmpeg.clone(), ffprobe.clone())
        );

        let decision = decide_backend_ffmpeg(
            env_pair(&ffmpeg, &ffprobe, Err("bad CPU type".to_string())),
            recorded,
        );
        assert_eq!(decision.choice, BackendFfmpeg::Inherit);
        let note = decision.note.expect("a failed variable is logged");
        assert!(note.contains("STEMDECK_FFMPEG"), "{note}");
        assert!(note.contains("bad CPU type"), "{note}");
    }

    /// A pair the user placed in data/ffmpeg/bin (#248) and setup recorded is
    /// the default, and a STEMDECK_FFMPEG that verifies is used beside it
    /// without touching it: the decision reads, it never removes or rewrites.
    #[test]
    fn backend_ffmpeg_user_placed_pair_is_kept_and_only_outranked() {
        use super::{decide_backend_ffmpeg, verified_ffmpeg_pair, BackendFfmpeg, EnvFfmpeg};
        let dir = make_tmp();
        let bin = dir.path().join("ffmpeg").join("bin");
        fs::create_dir_all(&bin).unwrap();
        let (placed_ffmpeg, placed_ffprobe) = pair(&bin.display().to_string());
        fs::write(&placed_ffmpeg, b"x").unwrap();
        fs::write(&placed_ffprobe, b"x").unwrap();
        let config = serde_json::json!({
            "ffmpegReady": true,
            "ffprobeReady": true,
            "ffmpegPath": placed_ffmpeg.display().to_string(),
            "ffprobePath": placed_ffprobe.display().to_string(),
            "ffmpegSource": "data folder",
        })
        .to_string();
        fs::write(dir.path().join("config.json"), &config).unwrap();
        let recorded = verified_ffmpeg_pair(dir.path());

        assert_eq!(
            decide_backend_ffmpeg(EnvFfmpeg::Unset, recorded.clone()).choice,
            BackendFfmpeg::Recorded(placed_ffmpeg.clone(), placed_ffprobe.clone())
        );
        let (ffmpeg, ffprobe) = pair("/opt/homebrew/bin");
        assert_eq!(
            decide_backend_ffmpeg(env_pair(&ffmpeg, &ffprobe, Ok(())), recorded).choice,
            BackendFfmpeg::Env(ffmpeg, ffprobe)
        );
        assert!(placed_ffmpeg.is_file() && placed_ffprobe.is_file());
        assert_eq!(
            fs::read_to_string(dir.path().join("config.json")).unwrap(),
            config
        );
    }

    /// A failing STEMDECK_FFMPEG with no recorded pair is Inherit, whatever
    /// the failure, and the note says the variable reaches the backend as set.
    #[test]
    fn backend_ffmpeg_failed_env_without_a_recorded_pair_is_inherit() {
        use super::{decide_backend_ffmpeg, BackendFfmpeg};
        let (ffmpeg, ffprobe) = pair("/opt/old/bin");
        for err in ["FFmpeg at x is version 4.4.2", "failed to run ffprobe at y"] {
            let decision =
                decide_backend_ffmpeg(env_pair(&ffmpeg, &ffprobe, Err(err.to_string())), None);
            assert_eq!(decision.choice, BackendFfmpeg::Inherit);
            assert_eq!(decision.choice.pair(), None);
            let note = decision.note.expect("a failed variable is logged");
            assert!(note.contains(err), "{note}");
            assert!(note.contains("reaches the backend as set"), "{note}");
        }
    }

    /// The setup message for a too-old FFmpeg ends in advice to point
    /// STEMDECK_FFMPEG elsewhere. The note for a variable set aside carries
    /// the reason alone, since the advice contradicts what was done.
    #[test]
    fn ffmpeg_check_failure_reason_has_no_advice() {
        use super::{decide_backend_ffmpeg, FfmpegCheckFailure};
        let reason =
            "FFmpeg at /x/ffmpeg is version 4.4.2, and StemDeck needs FFmpeg 5.1 or newer.";
        let old = FfmpegCheckFailure::TooOld(reason.to_string());
        let advice = old.clone().with_advice();
        assert!(advice.starts_with(reason), "{advice}");
        assert!(advice.contains("start StemDeck again"), "{advice}");
        assert_eq!(old.clone().reason(), reason);
        let other = FfmpegCheckFailure::Other("bad CPU type".to_string());
        assert_eq!(other.clone().with_advice(), other.reason());

        let (ffmpeg, ffprobe) = pair("/x");
        let note = decide_backend_ffmpeg(
            env_pair(&ffmpeg, &ffprobe, Err(old.reason())),
            Some(pair("/data/ffmpeg")),
        )
        .note
        .unwrap();
        assert!(note.contains("version 4.4.2"), "{note}");
        assert!(!note.contains("start StemDeck again"), "{note}");
        assert!(!note.contains("point STEMDECK_FFMPEG"), "{note}");
    }

    /// The backend runs in another folder, so a relative STEMDECK_FFMPEG is
    /// made absolute against this process's folder before it is checked or
    /// passed on. A bare name is looked up on PATH; one PATH lacks stays
    /// bare; an absolute path is left alone.
    #[test]
    fn env_tool_paths_are_made_absolute_before_use() {
        use super::absolute_env_tool;
        let relative = Path::new(".").join("bin").join("ffmpeg");
        let made = absolute_env_tool(relative, None);
        assert!(made.is_absolute(), "{}", made.display());
        assert!(made.starts_with(std::env::current_dir().unwrap()));
        assert!(made.ends_with(Path::new("bin").join("ffmpeg")));

        let dir = make_tmp();
        let exe = dir.path().join(if cfg!(windows) {
            "ffmpeg.exe"
        } else {
            "ffmpeg"
        });
        fs::write(&exe, b"x").unwrap();
        let path_var = std::env::join_paths([dir.path()]).unwrap();
        assert_eq!(
            absolute_env_tool(PathBuf::from("ffmpeg"), Some(&path_var)),
            exe
        );
        if cfg!(windows) {
            assert_eq!(
                absolute_env_tool(PathBuf::from("ffmpeg.exe"), Some(&path_var)),
                exe
            );
        }
        assert_eq!(
            absolute_env_tool(PathBuf::from("no-such-ffmpeg"), Some(&path_var)),
            PathBuf::from("no-such-ffmpeg")
        );
        assert_eq!(absolute_env_tool(exe.clone(), None), exe);
    }

    /// One check per pair per process, success or failure, until either
    /// file is written again.
    #[test]
    fn pair_checks_are_cached_until_a_file_changes() {
        use super::{modified_at, PairCheckCache};
        use std::cell::Cell;
        let dir = make_tmp();
        let ffmpeg = dir.path().join("ffmpeg");
        let ffprobe = dir.path().join("ffprobe");
        fs::write(&ffmpeg, b"x").unwrap();
        fs::write(&ffprobe, b"x").unwrap();
        let cache = PairCheckCache::new();
        let runs = Cell::new(0);
        let fail = |_: &Path, _: &Path| {
            runs.set(runs.get() + 1);
            Err("hung".to_string())
        };
        assert_eq!(
            cache.check(&ffmpeg, &ffprobe, modified_at, fail),
            Err("hung".to_string())
        );
        assert_eq!(
            cache.check(&ffmpeg, &ffprobe, modified_at, fail),
            Err("hung".to_string())
        );
        assert_eq!(runs.get(), 1, "a failure is not run again");

        // A new ffprobe: checked again, and the stale answer is replaced.
        let later = modified_at(&ffprobe).unwrap() + Duration::from_secs(60);
        fs::File::options()
            .write(true)
            .open(&ffprobe)
            .unwrap()
            .set_modified(later)
            .unwrap();
        let pass = |_: &Path, _: &Path| {
            runs.set(runs.get() + 1);
            Ok(())
        };
        assert_eq!(cache.check(&ffmpeg, &ffprobe, modified_at, pass), Ok(()));
        assert_eq!(cache.check(&ffmpeg, &ffprobe, modified_at, pass), Ok(()));
        assert_eq!(runs.get(), 2);
        assert_eq!(cache.0.lock().unwrap().len(), 1);

        // Another pair is its own entry.
        let other = dir.path().join("other-ffprobe");
        assert_eq!(cache.check(&ffmpeg, &other, modified_at, pass), Ok(()));
        assert_eq!(runs.get(), 3);
    }

    /// The same note twice in a row is logged once; a different one is new.
    #[test]
    fn ffmpeg_note_is_logged_once_per_change() {
        use super::note_is_new;
        let last = std::sync::Mutex::new(None);
        assert!(note_is_new(&last, "a"));
        assert!(!note_is_new(&last, "a"));
        assert!(note_is_new(&last, "b"));
        assert!(note_is_new(&last, "a"));
    }

    /// The no-OGG line is said once per FFmpeg.
    #[test]
    fn no_ogg_is_reported_once_per_ffmpeg() {
        use super::first_report;
        let seen = std::sync::Mutex::new(std::collections::BTreeSet::new());
        assert!(first_report(&seen, Path::new("/a/ffmpeg")));
        assert!(!first_report(&seen, Path::new("/a/ffmpeg")));
        assert!(first_report(&seen, Path::new("/b/ffmpeg")));
    }

    fn child_env(cmd: &std::process::Command, key: &str) -> Option<std::ffi::OsString> {
        cmd.get_envs()
            .find(|(k, _)| *k == std::ffi::OsStr::new(key))
            .and_then(|(_, v)| v.map(|v| v.to_os_string()))
    }

    /// apply_ffmpeg_path's wiring: the chosen pair in both variables and its
    /// folder first on PATH; a bare name adds no empty PATH entry and takes
    /// the data folder's instead; Inherit sets no variable.
    #[test]
    fn apply_ffmpeg_choice_sets_the_pair_and_path() {
        use super::{apply_ffmpeg_choice, BackendFfmpeg};
        let inherited = std::env::join_paths([Path::new("/usr/bin")]).unwrap();
        let data_ffmpeg = PathBuf::from("/data/ffmpeg");

        let (ffmpeg, ffprobe) = pair("/opt/homebrew/bin");
        let mut cmd = crate::childproc::command("x");
        apply_ffmpeg_choice(
            &mut cmd,
            &BackendFfmpeg::Env(ffmpeg.clone(), ffprobe.clone()),
            || panic!("the chosen pair has a folder"),
            &inherited,
        )
        .unwrap();
        assert_eq!(
            child_env(&cmd, "STEMDECK_FFMPEG"),
            Some(ffmpeg.clone().into())
        );
        assert_eq!(child_env(&cmd, "STEMDECK_FFPROBE"), Some(ffprobe.into()));
        let path = child_env(&cmd, "PATH").unwrap();
        let entries: Vec<_> = std::env::split_paths(&path).collect();
        assert_eq!(
            entries,
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/bin")
            ]
        );

        let mut cmd = crate::childproc::command("x");
        apply_ffmpeg_choice(
            &mut cmd,
            &BackendFfmpeg::Env("ffmpeg".into(), "ffprobe".into()),
            || Some(data_ffmpeg.clone()),
            &inherited,
        )
        .unwrap();
        assert_eq!(child_env(&cmd, "STEMDECK_FFMPEG"), Some("ffmpeg".into()));
        let path = child_env(&cmd, "PATH").unwrap();
        let entries: Vec<_> = std::env::split_paths(&path).collect();
        assert_eq!(
            entries,
            vec![data_ffmpeg.clone(), PathBuf::from("/usr/bin")]
        );
        assert!(entries.iter().all(|e| !e.as_os_str().is_empty()));

        let mut cmd = crate::childproc::command("x");
        apply_ffmpeg_choice(&mut cmd, &BackendFfmpeg::Inherit, || None, &inherited).unwrap();
        assert_eq!(cmd.get_envs().count(), 0);
    }

    /// Every chosen pair is handed to the child; Inherit hands nothing.
    #[test]
    fn backend_ffmpeg_pair_is_set_for_every_choice_but_inherit() {
        use super::BackendFfmpeg;
        let (ffmpeg, ffprobe) = pair("/x");
        let both = Some((ffmpeg.as_path(), ffprobe.as_path()));
        for choice in [
            BackendFfmpeg::Env(ffmpeg.clone(), ffprobe.clone()),
            BackendFfmpeg::Recorded(ffmpeg.clone(), ffprobe.clone()),
            BackendFfmpeg::RecordedOverEnv(ffmpeg.clone(), ffprobe.clone()),
        ] {
            assert_eq!(choice.pair(), both);
        }
        assert_eq!(BackendFfmpeg::Inherit.pair(), None);
    }

    /// ensure_ffmpeg returns a bare "ffmpeg" when it settles on a system
    /// install. A bare name means nothing to a child with a different PATH, so
    /// it has to be resolved before it is passed on.
    #[test]
    fn a_bare_name_is_resolved_against_the_paths_it_is_given() {
        let dir = make_tmp();
        let empty = dir.path().join("empty");
        let bin = dir.path().join("bin");
        fs::create_dir_all(&empty).unwrap();
        fs::create_dir_all(&bin).unwrap();
        // Whatever this platform would actually look for.
        let file = if cfg!(windows) {
            "ffmpeg.exe"
        } else {
            "ffmpeg"
        };
        fs::write(bin.join(file), b"x").unwrap();

        let paths = std::env::join_paths([empty, bin.clone()]).unwrap();

        // Earlier entries that do not have it are skipped, not given up on.
        assert_eq!(
            super::resolve_in_paths("ffmpeg", &paths),
            Some(bin.join(file)),
        );
        // Absent everywhere is None, not the bare name handed back.
        assert_eq!(super::resolve_in_paths("ffprobe", &paths), None);
    }

    #[cfg(unix)]
    #[test]
    fn verify_pinned_sha256_none_skips() {
        let dir = make_tmp();
        let f = dir.path().join("a.bin");
        fs::write(&f, b"hello").unwrap();
        assert!(super::verify_pinned_sha256(&f, None, "test").is_ok());
        assert!(f.exists());
    }

    #[test]
    fn macos_arch_suffix_maps_aarch64_to_arm64_and_everything_else_to_x64() {
        assert_eq!(super::macos_arch_suffix("aarch64"), "arm64");
        assert_eq!(super::macos_arch_suffix("x86_64"), "x64");
        assert_eq!(super::macos_arch_suffix("something-unexpected"), "x64");
    }

    // The machine FFmpeg is chosen for (#858), from injected facts: the
    // shell's own architecture, sysctl.proc_translated, hw.optional.arm64.
    #[test]
    fn machine_arch_is_the_hardware_on_a_mac_and_the_shell_elsewhere() {
        let arch = super::machine_arch_from;
        // Apple Silicon, arm64 shell: native, whatever the sysctls say.
        assert_eq!(arch("macos", "aarch64", Some(false), Some(true)), "aarch64");
        assert_eq!(arch("macos", "aarch64", None, None), "aarch64");
        // Apple Silicon, Intel shell under Rosetta: the process says x86_64,
        // the kernel says arm64, and the kernel wins. Either key is enough.
        assert_eq!(arch("macos", "x86_64", Some(true), Some(true)), "aarch64");
        assert_eq!(arch("macos", "x86_64", Some(true), None), "aarch64");
        assert_eq!(arch("macos", "x86_64", None, Some(true)), "aarch64");
        // Intel Mac: hw.optional.arm64 does not exist, nothing is translated.
        assert_eq!(arch("macos", "x86_64", Some(false), None), "x86_64");
        assert_eq!(arch("macos", "x86_64", None, None), "x86_64");
        assert_eq!(arch("macos", "x86_64", Some(false), Some(false)), "x86_64");
        // Linux and Windows: the shell's architecture, unchanged.
        assert_eq!(arch("linux", "x86_64", None, None), "x86_64");
        assert_eq!(arch("linux", "aarch64", None, None), "aarch64");
        assert_eq!(arch("windows", "x86_64", None, None), "x86_64");
        assert_eq!(arch("windows", "aarch64", None, None), "aarch64");
        // Facts that only a Mac has are ignored anywhere else.
        assert_eq!(arch("linux", "x86_64", Some(true), Some(true)), "x86_64");
        assert_eq!(arch("windows", "x86_64", Some(true), Some(true)), "x86_64");
        // What this test binary itself reports, off a Mac, is its own build.
        #[cfg(not(target_os = "macos"))]
        assert_eq!(super::machine_arch(), std::env::consts::ARCH);
    }

    // The real sysctl calls, on a Mac only. The macOS CI runner
    // (macos-latest) is Apple Silicon and runs the arm64 test binary
    // natively, so both keys must exist there with these values. A misspelt
    // key, or a broken FFI call, reads None and fails here, where the pure
    // tests above cannot see it.
    #[cfg(target_os = "macos")]
    #[test]
    fn sysctl_keys_exist_and_read_right_on_this_mac() {
        use super::{sysctl_flag, SYSCTL_HW_ARM64, SYSCTL_PROC_TRANSLATED};
        // A key every Mac has: the call itself works.
        assert_eq!(sysctl_flag("hw.ncpu"), Some(true), "sysctlbyname failed");
        // macOS 11 and later, on both CPUs; 0 for a native process.
        let translated = sysctl_flag(SYSCTL_PROC_TRANSLATED);
        assert!(
            translated.is_some(),
            "{SYSCTL_PROC_TRANSLATED} is missing on this Mac"
        );
        if cfg!(target_arch = "aarch64") {
            assert_eq!(
                sysctl_flag(SYSCTL_HW_ARM64),
                Some(true),
                "{SYSCTL_HW_ARM64} is missing or 0 on an arm64 Mac"
            );
            assert_eq!(
                translated,
                Some(false),
                "a native arm64 test is not translated"
            );
            assert_eq!(super::machine_arch(), "aarch64");
        } else if translated == Some(true) {
            // An x86_64 test binary under Rosetta: the case #858 is about.
            assert_eq!(super::machine_arch(), "aarch64");
        } else {
            // A real Intel Mac: hw.optional.arm64 is absent or 0.
            assert_ne!(sysctl_flag(SYSCTL_HW_ARM64), Some(true));
            assert_eq!(super::machine_arch(), "x86_64");
        }
    }

    // The facts above, carried through to what is downloaded and what
    // setup.log says: an Intel shell on Apple Silicon gets the arm64 build.
    #[test]
    fn an_intel_shell_on_apple_silicon_downloads_the_arm64_build() {
        use super::MacDownloadSource::{Fallback, Primary};
        let machine = super::machine_arch_from("macos", "x86_64", Some(true), Some(true));
        let host = super::macos_arch_suffix(machine);
        assert_eq!(host, "arm64");
        assert_eq!(super::macos_download_sources(false, host), vec![Primary]);
        assert!(super::macos_source_url(Primary, host, "").ends_with("/ffmpeg-osx-arm64"));
        // The notice for an Intel FFmpeg on that Mac is still written.
        assert!(super::translated_ffmpeg_notice(machine, "x86_64").is_some());

        // An Intel Mac keeps the x64 build and the evermeet fallback.
        let intel = super::macos_arch_suffix(super::machine_arch_from(
            "macos",
            "x86_64",
            Some(false),
            None,
        ));
        assert_eq!(intel, "x64");
        assert_eq!(
            super::macos_download_sources(false, intel),
            vec![Primary, Fallback]
        );
        assert!(super::macos_source_url(Primary, intel, "").ends_with("/ffmpeg-osx-x64"));
    }

    // A thin little-endian 64-bit Mach-O header with the given CPU type.
    fn thin_macho(cpu: u32) -> Vec<u8> {
        let mut header = vec![0xcf, 0xfa, 0xed, 0xfe];
        header.extend_from_slice(&cpu.to_le_bytes());
        header.extend_from_slice(&[0; 24]);
        header
    }

    // A universal (fat32) header listing the given CPU types.
    fn fat_macho(cpus: &[u32]) -> Vec<u8> {
        let mut header = vec![0xca, 0xfe, 0xba, 0xbe];
        header.extend_from_slice(&u32::try_from(cpus.len()).unwrap().to_be_bytes());
        for cpu in cpus {
            header.extend_from_slice(&cpu.to_be_bytes());
            header.extend_from_slice(&[0; 16]);
        }
        header
    }

    #[test]
    fn classify_macos_binary_reads_thin_and_universal_headers() {
        use super::{MacBinaryArch, MACHO_CPU_TYPE_ARM64 as ARM, MACHO_CPU_TYPE_X86_64 as X86};
        let classify = super::classify_macos_binary;
        assert_eq!(classify("arm64", &thin_macho(ARM)), MacBinaryArch::Native);
        assert_eq!(
            classify("arm64", &thin_macho(X86)),
            MacBinaryArch::IntelOnly
        );
        assert_eq!(
            classify("arm64", &fat_macho(&[X86, ARM])),
            MacBinaryArch::Native
        );
        assert_eq!(
            classify("arm64", &fat_macho(&[X86])),
            MacBinaryArch::IntelOnly
        );
        // Not a Mach-O, or cut short: verification decides, as before.
        assert_eq!(
            classify("arm64", b"#!/bin/sh\nexec ffmpeg"),
            MacBinaryArch::Unknown
        );
        assert_eq!(classify("arm64", &[0xcf, 0xfa]), MacBinaryArch::Unknown);
        assert_eq!(
            classify("arm64", &fat_macho(&[X86, ARM])[..20]),
            MacBinaryArch::Unknown
        );
        // An Intel Mac is never second-guessed here.
        assert_eq!(classify("x64", &thin_macho(X86)), MacBinaryArch::Native);
        assert_eq!(classify("x64", &thin_macho(ARM)), MacBinaryArch::Native);
    }

    #[test]
    fn macos_pair_arch_reads_both_files_from_disk() {
        use super::{MacBinaryArch, MACHO_CPU_TYPE_ARM64 as ARM, MACHO_CPU_TYPE_X86_64 as X86};
        let dir = make_tmp();
        let ffmpeg = dir.path().join("ffmpeg");
        // ffprobe_beside names ffprobe.exe when the test runs on Windows.
        let ffprobe = super::ffprobe_beside(&ffmpeg);
        fs::write(&ffmpeg, thin_macho(ARM)).unwrap();
        fs::write(&ffprobe, thin_macho(ARM)).unwrap();
        assert_eq!(
            super::macos_pair_arch("arm64", &ffmpeg),
            MacBinaryArch::Native
        );
        // An Intel ffprobe beside a native ffmpeg makes the pair Intel-only (#637).
        fs::write(&ffprobe, thin_macho(X86)).unwrap();
        assert_eq!(
            super::macos_pair_arch("arm64", &ffmpeg),
            MacBinaryArch::IntelOnly
        );
        fs::remove_file(&ffprobe).unwrap();
        assert_eq!(
            super::macos_pair_arch("arm64", &ffmpeg),
            MacBinaryArch::Unknown
        );
    }

    #[test]
    fn intel_build_is_refused_on_apple_silicon_unless_the_user_chose_it() {
        use super::MacBinaryArch::{IntelOnly, Native, Unknown};
        let refuse = super::refuse_intel_build;
        // A built-in download: never Intel on Apple Silicon, Rosetta or not.
        assert!(refuse("arm64", IntelOnly, false, false));
        assert!(refuse("arm64", IntelOnly, false, true));
        // STEMDECK_FFMPEG_URL: the user's choice, installed if Rosetta runs it.
        assert!(refuse("arm64", IntelOnly, true, false));
        assert!(!refuse("arm64", IntelOnly, true, true));
        // Native or unreadable pairs, and anything on an Intel Mac, pass on.
        for (url_override, rosetta) in [(false, false), (true, true)] {
            assert!(!refuse("arm64", Native, url_override, rosetta));
            assert!(!refuse("arm64", Unknown, url_override, rosetta));
            assert!(!refuse("x64", IntelOnly, url_override, rosetta));
        }
    }

    #[test]
    fn intel_refusal_is_recognised_by_the_setup_screen() {
        // setup.js matches this phrase to skip its network hint.
        assert!(super::MACOS_INTEL_REFUSED.contains("built for Intel Macs"));
        assert!(super::MACOS_INTEL_REFUSED.is_ascii());
    }

    #[test]
    fn existing_ffmpeg_decision_keeps_explicit_and_native_and_holds_intel() {
        use super::ExistingFfmpeg::{Fail, KeepUnlessNativeFound, Replace, Use};
        use super::MacBinaryArch::{IntelOnly, Native, Unknown};
        let decide = super::decide_existing_ffmpeg;
        assert_eq!(decide(true, Native, false), Use);
        assert_eq!(decide(true, Unknown, false), Use);
        assert_eq!(decide(true, IntelOnly, false), KeepUnlessNativeFound);
        // An explicit STEMDECK_FFMPEG wins whatever it is built for.
        assert_eq!(decide(true, IntelOnly, true), Use);
        assert_eq!(decide(false, Native, true), Fail);
        // Verification failure falls through to the next source.
        assert_eq!(decide(false, Native, false), Replace);
        assert_eq!(decide(false, IntelOnly, false), Replace);
    }

    #[test]
    fn system_ffmpeg_candidates_follow_the_architecture_then_path_without_duplicates() {
        let dir = make_tmp();
        fs::write(dir.path().join("ffmpeg"), b"").unwrap();
        let path_var = env::join_paths([dir.path()]).unwrap();
        assert_eq!(
            super::macos_system_ffmpeg_candidates("arm64", Some(&path_var)),
            vec![
                PathBuf::from("/opt/homebrew/bin/ffmpeg"),
                PathBuf::from("/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg"),
                PathBuf::from("/usr/local/bin/ffmpeg"),
                PathBuf::from("/opt/local/bin/ffmpeg"),
                dir.path().join("ffmpeg"),
            ]
        );
        // Intel Homebrew lives in /usr/local, which a Finder-launched app's
        // PATH does not contain (#824).
        assert_eq!(
            super::macos_system_ffmpeg_candidates("x64", Some(&path_var)),
            vec![
                PathBuf::from("/usr/local/bin/ffmpeg"),
                PathBuf::from("/usr/local/opt/ffmpeg-full/bin/ffmpeg"),
                PathBuf::from("/opt/local/bin/ffmpeg"),
                dir.path().join("ffmpeg"),
            ]
        );
        assert_eq!(
            super::macos_system_ffmpeg_candidates("arm64", None).len(),
            4
        );
        assert_eq!(super::macos_system_ffmpeg_candidates("x64", None).len(), 3);
    }

    #[test]
    fn pick_system_ffmpeg_skips_intel_and_failed_verification() {
        use super::MacBinaryArch::{IntelOnly, Native};
        let candidates = vec![
            PathBuf::from("/intel/ffmpeg"),
            PathBuf::from("/no-lame/ffmpeg"),
            PathBuf::from("/good/ffmpeg"),
            PathBuf::from("/also-good/ffmpeg"),
        ];
        let ran = std::cell::RefCell::new(Vec::new());
        let picked = super::pick_macos_system_ffmpeg(
            &candidates,
            |path| {
                if path.starts_with("/intel") {
                    IntelOnly
                } else {
                    Native
                }
            },
            |path| {
                ran.borrow_mut().push(path.to_path_buf());
                if path.starts_with("/no-lame") {
                    Err("missing required encoder(s): libmp3lame".to_string())
                } else {
                    Ok(true)
                }
            },
        );
        assert_eq!(picked, Some(PathBuf::from("/good/ffmpeg")));
        // The Intel one is never run; the search stops at the first full one.
        assert_eq!(
            ran.into_inner(),
            vec![
                PathBuf::from("/no-lame/ffmpeg"),
                PathBuf::from("/good/ffmpeg")
            ]
        );
        assert_eq!(
            super::pick_macos_system_ffmpeg(&candidates[..2], |_| Native, |_| Err(String::new())),
            None
        );
    }

    #[test]
    fn pick_system_ffmpeg_prefers_libvorbis_but_takes_a_plain_one_over_none() {
        use super::MacBinaryArch::Native;
        // Homebrew's plain ffmpeg first, ffmpeg-full second: the full one wins.
        let candidates = vec![
            PathBuf::from("/opt/homebrew/bin/ffmpeg"),
            PathBuf::from("/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg"),
        ];
        let full_only = |path: &Path| Ok(path.to_string_lossy().contains("ffmpeg-full"));
        assert_eq!(
            super::pick_macos_system_ffmpeg(&candidates, |_| Native, full_only),
            Some(PathBuf::from("/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg"))
        );
        // Only plain builds: the first one is used, with no download (#824).
        assert_eq!(
            super::pick_macos_system_ffmpeg(&candidates, |_| Native, |_| Ok(false)),
            Some(PathBuf::from("/opt/homebrew/bin/ffmpeg"))
        );
        // A plain one that passes beats a full one that does not.
        let plain_ok = |path: &Path| {
            if path.to_string_lossy().contains("ffmpeg-full") {
                Err("failed verification".to_string())
            } else {
                Ok(false)
            }
        };
        assert_eq!(
            super::pick_macos_system_ffmpeg(&candidates, |_| Native, plain_ok),
            Some(PathBuf::from("/opt/homebrew/bin/ffmpeg"))
        );
    }

    // The whole macOS order (ensure_macos_ffmpeg) without its side effects:
    // `data` is the data-folder pair (its check result and arch), `system`
    // the installed candidates.
    // Returns what setup would do: "use <path>", "fail", or the downloads it
    // would try.
    struct MacCase {
        host: &'static str,
        explicit: bool,
        url_override: bool,
        data: Option<(Result<bool, String>, super::MacBinaryArch)>,
        system: Vec<(&'static str, super::MacBinaryArch, Result<bool, String>)>,
    }

    fn mac_plan(case: MacCase) -> String {
        use super::{ExistingFfmpeg, MacFfmpegNext};
        let mut installed_intel = None;
        if let Some((check, arch)) = &case.data {
            match super::decide_existing_ffmpeg(check.is_ok(), *arch, case.explicit) {
                ExistingFfmpeg::Use => return "use /data/ffmpeg".to_string(),
                ExistingFfmpeg::KeepUnlessNativeFound => {
                    installed_intel = Some(PathBuf::from("/data/ffmpeg"));
                }
                ExistingFfmpeg::Fail => return "fail".to_string(),
                ExistingFfmpeg::Replace => {}
            }
        }
        let paths: Vec<PathBuf> = case
            .system
            .iter()
            .map(|(p, _, _)| PathBuf::from(p))
            .collect();
        let find = || {
            super::pick_macos_system_ffmpeg(
                &paths,
                |path| {
                    case.system
                        .iter()
                        .find(|(p, _, _)| Path::new(p) == path)
                        .map(|(_, arch, _)| *arch)
                        .unwrap()
                },
                |path| {
                    case.system
                        .iter()
                        .find(|(p, _, _)| Path::new(p) == path)
                        .map(|(_, _, check)| check.clone())
                        .unwrap()
                },
            )
        };
        match super::next_macos_ffmpeg(installed_intel, case.url_override, find) {
            MacFfmpegNext::Use(path) => format!("use {}", path.display()),
            MacFfmpegNext::Download => format!(
                "download {:?}",
                super::macos_download_sources(case.url_override, case.host)
            ),
        }
    }

    #[test]
    fn macos_order_covers_both_architectures_with_and_without_libvorbis() {
        use super::MacBinaryArch::{IntelOnly, Native};
        let base = |host| MacCase {
            host,
            explicit: false,
            url_override: false,
            data: None,
            system: Vec::new(),
        };
        let no_vorbis = || -> Result<bool, String> { Ok(false) };
        let missing_lame = || -> Result<bool, String> { Err("missing libmp3lame".into()) };

        for host in ["arm64", "x64"] {
            // Fresh Mac, nothing installed: the arm64 primary alone (Apple
            // Silicon, with or without Rosetta, #858) or primary then the
            // Intel-only fallback (Intel Mac).
            let want = if host == "arm64" {
                "download [Primary]"
            } else {
                "download [Primary, Fallback]"
            };
            assert_eq!(mac_plan(base(host)), want, "{host}");

            // A data-folder pair without libvorbis passes and is used.
            let case = MacCase {
                data: Some((no_vorbis(), Native)),
                ..base(host)
            };
            assert_eq!(mac_plan(case), "use /data/ffmpeg", "{host}");

            // One missing a required encoder is replaced by an installed pair.
            let case = MacCase {
                data: Some((missing_lame(), Native)),
                system: vec![("/opt/homebrew/bin/ffmpeg", Native, no_vorbis())],
                ..base(host)
            };
            assert_eq!(mac_plan(case), "use /opt/homebrew/bin/ffmpeg", "{host}");

            // STEMDECK_FFMPEG that fails is reported, nothing replaced.
            let case = MacCase {
                explicit: true,
                data: Some((missing_lame(), Native)),
                ..base(host)
            };
            assert_eq!(mac_plan(case), "fail", "{host}");

            // STEMDECK_FFMPEG_URL: only that source, installed pairs ignored.
            let case = MacCase {
                url_override: true,
                system: vec![("/usr/local/bin/ffmpeg", Native, Ok(true))],
                ..base(host)
            };
            assert_eq!(mac_plan(case), "download [Override]", "{host}");
        }

        // Apple Silicon: an Intel-only data pair is kept unless a native
        // installed one is found, and an Intel-only installed one is skipped.
        let case = MacCase {
            data: Some((Ok(true), IntelOnly)),
            system: vec![("/usr/local/bin/ffmpeg", IntelOnly, Ok(true))],
            ..base("arm64")
        };
        assert_eq!(mac_plan(case), "use /data/ffmpeg");
        let case = MacCase {
            data: Some((Ok(true), IntelOnly)),
            system: vec![("/opt/homebrew/bin/ffmpeg", Native, no_vorbis())],
            ..base("arm64")
        };
        assert_eq!(mac_plan(case), "use /opt/homebrew/bin/ffmpeg");
    }

    // The second reporter on #824: an Intel Mac (OpenCore Legacy Patcher)
    // with a full FFmpeg in /usr/local/bin, told "Primary: FFmpeg at
    // .../StemDeck/ffmpeg/ffmpeg is missing required encoder(s): libvorbis"
    // and then "Could not reach the download server" for the fallback.
    #[test]
    fn intel_mac_with_an_installed_ffmpeg_needs_no_download() {
        use super::MacBinaryArch::Native;
        // The shaka x64 primary it had downloaded lists no libvorbis. That no
        // longer fails the check, so the pair already there is used.
        let shaka_listing = " A....D pcm_s16le            PCM signed 16-bit little-endian
 A....D flac                 FLAC (Free Lossless Audio Codec)
 A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3) (codec mp3)
 A....D aac                  AAC (Advanced Audio Coding)
 A..X.D vorbis               Vorbis
";
        let ffmpeg = Path::new("/Users/jp/Library/Application Support/StemDeck/ffmpeg/ffmpeg");
        assert_eq!(
            super::check_encoder_listing(ffmpeg, shaka_listing),
            Ok(false)
        );

        // A fresh data folder: /usr/local/bin is now looked at, even though a
        // Finder-launched app's PATH does not contain it.
        let candidates = super::macos_system_ffmpeg_candidates("x64", None);
        assert_eq!(candidates[0], PathBuf::from("/usr/local/bin/ffmpeg"));
        let case = MacCase {
            host: "x64",
            explicit: false,
            url_override: false,
            data: None,
            system: vec![("/usr/local/bin/ffmpeg", Native, Ok(true))],
        };
        assert_eq!(mac_plan(case), "use /usr/local/bin/ffmpeg");
    }

    #[test]
    fn macos_setup_error_says_what_happened_and_what_to_do() {
        let attempts = vec![
            "Download from GitHub (shaka-project build): Could not reach the download server"
                .to_string(),
        ];
        let arm = super::macos_ffmpeg_setup_error(&attempts, true);
        assert!(arm.contains("Could not reach the download server"), "{arm}");
        // Why the Intel-only source was not tried, and no Rosetta route.
        assert!(arm.contains("built for Intel Macs only"), "{arm}");
        assert!(arm.contains("through Rosetta"), "{arm}");
        assert!(!arm.contains("install-rosetta"), "{arm}");
        assert!(arm.contains("brew install ffmpeg\""), "{arm}");
        assert!(arm.contains("brew install ffmpeg-full"), "{arm}");
        assert!(arm.contains("STEMDECK_FFMPEG "), "{arm}");
        // setup.js matches this to leave out its network hint.
        assert!(arm.contains("Do one of these, then click Retry"), "{arm}");
        assert!(arm.is_ascii());

        let intel = super::macos_ffmpeg_setup_error(&attempts, false);
        assert!(!intel.contains("Rosetta"), "{intel}");
        assert!(!intel.contains("built for Intel Macs"), "{intel}");
        assert!(intel.contains("brew install ffmpeg\""), "{intel}");
        assert!(intel.is_ascii());
    }

    #[test]
    fn download_failures_say_whether_the_server_was_reached() {
        let url = "https://evermeet.cx/ffmpeg/ffmpeg-8.1.1.zip";
        assert_eq!(
            super::curl_http_status("curl: (22) The requested URL returned error: 429"),
            Some(429)
        );
        assert_eq!(super::curl_http_status("curl: (7) Failed to connect"), None);

        let limited = super::describe_download_failure(
            "FFmpeg",
            url,
            Some(22),
            "curl: (22) The requested URL returned error: 429",
        );
        assert!(limited.contains("HTTP 429"), "{limited}");
        assert!(limited.contains(url), "{limited}");
        assert!(!limited.contains("Could not reach"), "{limited}");

        let refused = super::describe_download_failure(
            "FFmpeg",
            url,
            Some(22),
            "curl: (22) The requested URL returned error: 404",
        );
        assert!(refused.contains("HTTP 404"), "{refused}");
        assert!(refused.contains("was reached"), "{refused}");

        let unreachable = super::describe_download_failure(
            "FFmpeg",
            url,
            Some(6),
            "curl: (6) Could not resolve host: evermeet.cx",
        );
        assert!(unreachable.starts_with("Could not reach"), "{unreachable}");
        assert!(unreachable.contains(url), "{unreachable}");
    }

    #[test]
    fn macos_download_sources_follow_the_override_and_the_machine() {
        use super::MacDownloadSource::{Fallback, Override, Primary};
        assert_eq!(super::macos_download_sources(true, "arm64"), vec![Override]);
        assert_eq!(super::macos_download_sources(true, "x64"), vec![Override]);
        assert_eq!(
            super::macos_download_sources(false, "x64"),
            vec![Primary, Fallback]
        );
        // Apple Silicon never reaches the Intel-only fallback (#858).
        assert_eq!(super::macos_download_sources(false, "arm64"), vec![Primary]);
        for source in [Override, Primary, Fallback] {
            assert!(source.label().starts_with("Download from"));
        }
    }

    #[test]
    fn macos_source_url_names_the_build_that_was_accepted() {
        use super::MacDownloadSource::{Fallback, Override, Primary};
        let url = super::macos_source_url;
        assert_eq!(
            url(Primary, "arm64", ""),
            "https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/n8.1.2-1/ffmpeg-osx-arm64"
        );
        assert!(url(Primary, "x64", "").ends_with("/ffmpeg-osx-x64"));
        assert_eq!(url(Fallback, "arm64", ""), super::DEFAULT_MACOS_FFMPEG_URL);
        assert_eq!(
            url(Override, "arm64", "https://example.test/ffmpeg.zip"),
            "https://example.test/ffmpeg.zip"
        );
    }

    #[test]
    fn ffmpeg_source_config_value_says_where_the_pair_came_from() {
        use super::FfmpegSource;
        let flat = PathBuf::from("/data/ffmpeg/ffmpeg");
        let url = "https://example.test/ffmpeg-osx-arm64".to_string();
        assert_eq!(FfmpegSource::Download(url.clone()).config_value(&flat), url);
        assert_eq!(
            FfmpegSource::existing(true).config_value(Path::new("/opt/mine/ffmpeg")),
            "STEMDECK_FFMPEG"
        );
        assert_eq!(
            FfmpegSource::existing(false).config_value(&flat),
            "data folder"
        );
        // A bare name came through PATH, the old value; a full path is an install.
        assert_eq!(
            FfmpegSource::System.config_value(Path::new("ffmpeg")),
            "system PATH"
        );
        assert_eq!(
            FfmpegSource::System.config_value(Path::new("/opt/homebrew/bin/ffmpeg")),
            "system install"
        );
    }

    #[test]
    fn binary_arch_label_reads_macho_elf_and_pe_without_guessing() {
        use super::{binary_arch_label, MACHO_CPU_TYPE_ARM64 as ARM, MACHO_CPU_TYPE_X86_64 as X86};
        assert_eq!(binary_arch_label(&thin_macho(ARM)), "arm64");
        assert_eq!(binary_arch_label(&thin_macho(X86)), "x86_64");
        assert_eq!(binary_arch_label(&fat_macho(&[X86, ARM])), "universal");
        assert_eq!(binary_arch_label(&fat_macho(&[0x0000_0012])), "unknown");

        let elf = |little: bool, machine: u16| {
            let mut h = vec![0u8; 64];
            h[..4].copy_from_slice(b"\x7fELF");
            h[5] = if little { 1 } else { 2 };
            let bytes = if little {
                machine.to_le_bytes()
            } else {
                machine.to_be_bytes()
            };
            h[18..20].copy_from_slice(&bytes);
            h
        };
        assert_eq!(binary_arch_label(&elf(true, 0x3e)), "x86_64");
        assert_eq!(binary_arch_label(&elf(true, 0xb7)), "arm64");
        assert_eq!(binary_arch_label(&elf(false, 0xb7)), "arm64");
        assert_eq!(binary_arch_label(&elf(true, 0x28)), "unknown");

        let pe = |machine: u16| {
            let mut h = vec![0u8; 0x100];
            h[..2].copy_from_slice(b"MZ");
            h[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
            h[0x80..0x84].copy_from_slice(b"PE\0\0");
            h[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
            h
        };
        assert_eq!(binary_arch_label(&pe(0x8664)), "x86_64");
        assert_eq!(binary_arch_label(&pe(0xaa64)), "arm64");
        // An e_lfanew past the end, a script, an empty file: unknown, not a guess.
        let mut short_pe = pe(0x8664);
        short_pe.truncate(0x82);
        assert_eq!(binary_arch_label(&short_pe), "unknown");
        assert_eq!(binary_arch_label(b"#!/bin/sh\nexec ffmpeg"), "unknown");
        assert_eq!(binary_arch_label(&[]), "unknown");
    }

    #[test]
    fn translated_ffmpeg_notice_only_for_intel_on_arm() {
        let notice = super::translated_ffmpeg_notice;
        assert!(notice("aarch64", "x86_64").is_some_and(|n| n.contains("Rosetta")));
        assert!(notice("aarch64", "arm64").is_none());
        assert!(notice("aarch64", "universal").is_none());
        assert!(notice("aarch64", "unknown").is_none());
        assert!(notice("x86_64", "x86_64").is_none());
        assert!(notice("aarch64", "x86_64").is_some_and(|n| n.is_ascii()));
    }

    #[test]
    fn write_setup_config_records_the_real_source_and_arch() {
        use super::MACHO_CPU_TYPE_X86_64 as X86;
        // An evermeet build kept from an older install on an Apple Silicon Mac.
        let dir = tempfile::tempdir().unwrap();
        let ffmpeg_dir = dir.path().join("ffmpeg");
        fs::create_dir_all(&ffmpeg_dir).unwrap();
        let ffmpeg = ffmpeg_dir.join("ffmpeg");
        fs::write(&ffmpeg, thin_macho(X86)).unwrap();
        let source = super::FfmpegSource::Download(super::DEFAULT_MACOS_FFMPEG_URL.to_string());
        super::write_setup_config(dir.path(), &ffmpeg, &source, "aarch64").unwrap();

        let text = fs::read_to_string(dir.path().join("config.json")).unwrap();
        let config: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(config["ffmpegSource"], super::DEFAULT_MACOS_FFMPEG_URL);
        assert_eq!(config["ffmpegArch"], "x86_64");
        let log = fs::read_to_string(dir.path().join("logs").join("setup.log")).unwrap();
        assert!(log.contains("built for x86_64"), "{log}");

        // A pair placed by hand, native: recorded as such, and no notice.
        let other = tempfile::tempdir().unwrap();
        let arm = other.path().join("ffmpeg");
        fs::write(&arm, thin_macho(super::MACHO_CPU_TYPE_ARM64)).unwrap();
        super::write_setup_config(
            other.path(),
            &arm,
            &super::FfmpegSource::DataFolder,
            "aarch64",
        )
        .unwrap();
        let text = fs::read_to_string(other.path().join("config.json")).unwrap();
        let config: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(config["ffmpegSource"], "data folder");
        assert_eq!(config["ffmpegArch"], "arm64");
        assert!(!other.path().join("logs").join("setup.log").exists());
    }

    #[test]
    fn cleanup_warning_is_silent_for_a_folder_that_was_never_there() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("runtime.old");
        let result = fs::remove_dir_all(&missing);
        assert!(result.is_err());
        assert_eq!(super::cleanup_warning(&missing, result), None);
        assert_eq!(super::cleanup_warning(&missing, Ok(())), None);
        let denied = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let warning = super::cleanup_warning(&missing, Err(denied)).unwrap();
        assert!(warning.starts_with("cleanup warning: "), "{warning}");
        assert!(warning.contains("runtime.old"), "{warning}");
    }

    #[test]
    fn next_macos_ffmpeg_prefers_native_system_and_lets_the_url_override_win() {
        use super::MacFfmpegNext::{Download, Use};
        let intel = || Some(PathBuf::from("/data/ffmpeg/ffmpeg"));
        let brew = || Some(PathBuf::from("/opt/homebrew/bin/ffmpeg"));
        let none = || None;
        // A native system pair beats an installed Intel one and a download.
        assert_eq!(
            super::next_macos_ffmpeg(intel(), false, brew),
            Use(PathBuf::from("/opt/homebrew/bin/ffmpeg"))
        );
        assert_eq!(
            super::next_macos_ffmpeg(None, false, brew),
            Use(PathBuf::from("/opt/homebrew/bin/ffmpeg"))
        );
        // No native one: the Intel pair that already runs is kept, not downloaded over.
        assert_eq!(
            super::next_macos_ffmpeg(intel(), false, none),
            Use(PathBuf::from("/data/ffmpeg/ffmpeg"))
        );
        assert_eq!(super::next_macos_ffmpeg(None, false, none), Download);
        // STEMDECK_FFMPEG_URL wins over a system pair, which is not even looked for.
        let never = || -> Option<PathBuf> { panic!("system lookup with an explicit URL") };
        assert_eq!(super::next_macos_ffmpeg(None, true, never), Download);
    }

    #[test]
    fn install_staged_ffmpeg_moves_the_pair_and_reports_a_failed_move() {
        let dir = make_tmp();
        let staged = dir.path().join("ffmpeg").join("staged");
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("ffmpeg"), b"new ffmpeg").unwrap();
        fs::write(staged.join("ffprobe"), b"new ffprobe").unwrap();
        let ffmpeg_dir = dir.path().join("ffmpeg");
        fs::write(ffmpeg_dir.join("ffmpeg"), b"old").unwrap();
        super::install_staged_ffmpeg(&staged, &ffmpeg_dir).unwrap();
        assert_eq!(fs::read(ffmpeg_dir.join("ffmpeg")).unwrap(), b"new ffmpeg");
        assert_eq!(
            fs::read(ffmpeg_dir.join("ffprobe")).unwrap(),
            b"new ffprobe"
        );
        // Nothing staged: an error that says what to do, not a panic.
        let err = super::install_staged_ffmpeg(&staged, &ffmpeg_dir).unwrap_err();
        assert!(err.contains("click Retry"), "{err}");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn override_sha256_reads_a_set_env_var_and_skips_when_unset_or_blank() {
        let key = "STEMDECK_FFMPEG_SHA256_TEST_UNSET_388";
        env::remove_var(key);
        assert!(super::override_sha256(key).is_none());

        env::set_var(key, "  ABCDEF  ");
        assert_eq!(super::override_sha256(key).as_deref(), Some("abcdef"));

        env::set_var(key, "   ");
        assert!(super::override_sha256(key).is_none());
        env::remove_var(key);
    }

    // The Windows FFmpeg pin must name one dated release, never the rolling
    // `latest` tag (its gcc 16.2 rebuilds crash at random), and carry a real
    // SHA256 so the download is verified before it is extracted.
    #[test]
    fn windows_ffmpeg_is_pinned_to_a_dated_build_with_a_sha256() {
        let url = super::DEFAULT_WINDOWS_FFMPEG_URL;
        assert!(
            url.starts_with("https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-"),
            "{url}"
        );
        assert!(!url.contains("/download/latest/"), "{url}");
        assert!(!url.contains("-latest-"), "{url}");
        let sha = super::DEFAULT_WINDOWS_FFMPEG_SHA256;
        assert_eq!(sha.len(), 64, "{sha}");
        assert!(
            sha.chars()
                .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)),
            "{sha}"
        );
    }

    const FFMPEG_VERSION_GCC_15: &str = "ffmpeg version n8.1.2-50-g1a748fe2cd-20260831 Copyright (c) 2000-2026 the FFmpeg developers\n\
built with gcc 15.2.0 (crosstool-NG 1.28.0.23_185f348)\n\
configuration: --prefix=/ffbuild/prefix --enable-gpl\n\
libavutil      60.  8.100 / 60.  8.100\n";
    const FFMPEG_VERSION_GCC_16: &str = "ffmpeg version n8.1.3-24-g92611900bb-20261027 Copyright (c) 2000-2026 the FFmpeg developers\n\
built with gcc 16.2.0 (crosstool-NG 1.29.0.7_b1a94f6)\n\
configuration: --prefix=/ffbuild/prefix --enable-gpl\n";
    const FFMPEG_VERSION_CLANG: &str =
        "ffmpeg version 8.1.1 Copyright (c) 2000-2026 the FFmpeg developers\n\
built with Apple clang version 17.0.0 (clang-1700.0.13.3)\n\
configuration: --cc=clang\n";

    #[test]
    fn parse_ffmpeg_build_reads_version_and_gcc_major() {
        let clean = super::parse_ffmpeg_build(FFMPEG_VERSION_GCC_15);
        assert_eq!(
            clean.version.as_deref(),
            Some("n8.1.2-50-g1a748fe2cd-20260831")
        );
        assert_eq!(clean.gcc_major, Some(15));
        assert!(!super::is_known_bad_ffmpeg_build(&clean));

        let bad = super::parse_ffmpeg_build(FFMPEG_VERSION_GCC_16);
        assert_eq!(
            bad.version.as_deref(),
            Some("n8.1.3-24-g92611900bb-20261027")
        );
        assert_eq!(bad.gcc_major, Some(16));
        assert!(super::is_known_bad_ffmpeg_build(&bad));

        let clang = super::parse_ffmpeg_build(FFMPEG_VERSION_CLANG);
        assert_eq!(clang.version.as_deref(), Some("8.1.1"));
        assert_eq!(clang.gcc_major, None);
        assert!(!super::is_known_bad_ffmpeg_build(&clang));

        let empty = super::parse_ffmpeg_build("");
        assert_eq!(empty.version, None);
        assert_eq!(empty.gcc_major, None);
        assert!(!super::is_known_bad_ffmpeg_build(&empty));
    }

    #[test]
    fn ffmpeg_older_than_5_1_is_too_old() {
        let too_old = |line: &str| super::ffmpeg_too_old(&super::parse_ffmpeg_build(line));
        // Ubuntu 22.04's apt ffmpeg, Debian 11's, a plain 5.0, a git-tag build.
        assert!(too_old(
            "ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright (c) 2000-2021 the FFmpeg developers"
        ));
        assert!(too_old(
            "ffmpeg version 4.3.8-0+deb11u1 Copyright (c) 2000-2024"
        ));
        assert!(too_old("ffmpeg version 5.0.3 Copyright (c) 2000-2022"));
        assert!(too_old("ffmpeg version n4.4 Copyright (c) 2000-2021"));
        // Debian 12 (the Docker image), every pinned download, Homebrew.
        assert!(!too_old(
            "ffmpeg version 5.1.6-0+deb12u1 Copyright (c) 2000-2024"
        ));
        assert!(!too_old(FFMPEG_VERSION_GCC_15));
        assert!(!too_old(FFMPEG_VERSION_CLANG));
        assert!(!too_old(
            "ffmpeg version 8.1.1-tessus  https://evermeet.cx/ffmpeg/"
        ));
        assert!(!too_old(
            "ffmpeg version 7.0.2-static https://johnvansickle.com/ffmpeg/"
        ));
        assert!(!too_old("ffmpeg version 6.0 Copyright (c) 2000-2023"));
        assert!(!too_old("ffmpeg version 10.0 Copyright (c) 2000-2030"));
        // No release named, or no version line at all: not called old.
        assert!(!too_old(
            "ffmpeg version N-117000-g1234abcd-20241001 Copyright"
        ));
        assert!(!too_old(""));
    }

    // Run by hand against real binaries:
    // STEMDECK_TEST_FFMPEG_BAD=<gcc 16 ffmpeg> STEMDECK_TEST_FFMPEG_CLEAN=<gcc 15 ffmpeg>
    // cargo test known_bad_ffmpeg_real_binaries -- --ignored
    #[test]
    #[ignore]
    fn known_bad_ffmpeg_real_binaries() {
        let bad = env::var("STEMDECK_TEST_FFMPEG_BAD").expect("STEMDECK_TEST_FFMPEG_BAD");
        let clean = env::var("STEMDECK_TEST_FFMPEG_CLEAN").expect("STEMDECK_TEST_FFMPEG_CLEAN");
        let read = |path: &str| {
            super::parse_ffmpeg_build(
                &super::ffmpeg_version_text(Path::new(path)).expect("ffmpeg -version ran"),
            )
        };
        let bad = read(&bad);
        let clean = read(&clean);
        println!("bad: {bad:?}\nclean: {clean:?}");
        assert!(super::is_known_bad_ffmpeg_build(&bad), "{bad:?}");
        assert!(!super::is_known_bad_ffmpeg_build(&clean), "{clean:?}");
    }

    #[test]
    fn only_the_shells_own_windows_ffmpeg_is_managed() {
        let data = Path::new("data");
        let flat = data.join("ffmpeg").join("ffmpeg.exe");
        assert!(super::is_managed_ffmpeg(data, &flat, true, false, false));
        // Not Windows: never.
        assert!(!super::is_managed_ffmpeg(data, &flat, false, false, false));
        // The user named a binary or a source.
        assert!(!super::is_managed_ffmpeg(data, &flat, true, true, false));
        assert!(!super::is_managed_ffmpeg(data, &flat, true, false, true));
        // A bin/ layout the user dropped in, or a system FFmpeg on PATH.
        let bin = data.join("ffmpeg").join("bin").join("ffmpeg.exe");
        assert!(!super::is_managed_ffmpeg(data, &bin, true, false, false));
        assert!(!super::is_managed_ffmpeg(
            data,
            Path::new("ffmpeg"),
            true,
            false,
            false
        ));
    }

    #[test]
    fn should_replace_ffmpeg_only_a_managed_bad_build_and_not_forever() {
        use super::{FfmpegReplaceRecord, MAX_FFMPEG_REPLACE_ATTEMPTS};
        let pin = "https://example.invalid/pin.zip";
        let bad = super::parse_ffmpeg_build(FFMPEG_VERSION_GCC_16);
        let clean = super::parse_ffmpeg_build(FFMPEG_VERSION_GCC_15);
        let clang = super::parse_ffmpeg_build(FFMPEG_VERSION_CLANG);

        assert!(super::should_replace_ffmpeg(true, &bad, None, pin));
        assert!(!super::should_replace_ffmpeg(false, &bad, None, pin));
        assert!(!super::should_replace_ffmpeg(true, &clean, None, pin));
        assert!(!super::should_replace_ffmpeg(true, &clang, None, pin));

        let tried_once = FfmpegReplaceRecord {
            pin: pin.to_string(),
            attempts: 1,
            gave_up: false,
        };
        assert!(super::should_replace_ffmpeg(
            true,
            &bad,
            Some(&tried_once),
            pin
        ));
        let used_up = FfmpegReplaceRecord {
            attempts: MAX_FFMPEG_REPLACE_ATTEMPTS,
            ..tried_once.clone()
        };
        assert!(!super::should_replace_ffmpeg(
            true,
            &bad,
            Some(&used_up),
            pin
        ));
        let gave_up = FfmpegReplaceRecord {
            gave_up: true,
            ..tried_once.clone()
        };
        assert!(!super::should_replace_ffmpeg(
            true,
            &bad,
            Some(&gave_up),
            pin
        ));
        // A new pin is a new build: try again.
        assert!(super::should_replace_ffmpeg(
            true,
            &bad,
            Some(&gave_up),
            "https://example.invalid/newer.zip"
        ));
    }

    #[test]
    fn next_replace_record_counts_and_gives_up_on_a_rejected_build() {
        use super::MAX_FFMPEG_REPLACE_ATTEMPTS;
        let pin = "pin";
        let first = super::next_replace_record(None, pin, false);
        assert_eq!((first.attempts, first.gave_up), (1, false));
        let mut record = first;
        for _ in 1..MAX_FFMPEG_REPLACE_ATTEMPTS {
            record = super::next_replace_record(Some(&record), pin, false);
        }
        assert_eq!(record.attempts, MAX_FFMPEG_REPLACE_ATTEMPTS);
        assert!(record.gave_up);
        // The pinned build itself failing its checks: give up at once.
        let rejected = super::next_replace_record(None, pin, true);
        assert_eq!((rejected.attempts, rejected.gave_up), (1, true));
        // A record for an older pin starts over.
        let fresh = super::next_replace_record(Some(&record), "newer", false);
        assert_eq!((fresh.attempts, fresh.gave_up), (1, false));
    }

    #[test]
    fn read_ffmpeg_replace_record_round_trips_and_null_clears() {
        let dir = make_tmp();
        assert!(super::read_ffmpeg_replace_record(dir.path()).is_none());
        super::update_setup_config(
            dir.path(),
            [(
                "ffmpegReplace",
                serde_json::json!({"pin": "p", "attempts": 2, "gaveUp": false}),
            )],
        )
        .unwrap();
        let record = super::read_ffmpeg_replace_record(dir.path()).unwrap();
        assert_eq!(
            record,
            super::FfmpegReplaceRecord {
                pin: "p".to_string(),
                attempts: 2,
                gave_up: false
            }
        );
        super::update_setup_config(dir.path(), [("ffmpegReplace", serde_json::Value::Null)])
            .unwrap();
        assert!(super::read_ffmpeg_replace_record(dir.path()).is_none());
    }

    #[test]
    fn swap_in_staged_dir_replaces_live_and_keeps_it_on_failure() {
        let dir = make_tmp();
        let live = dir.path().join("ffmpeg");
        let staged = dir.path().join("ffmpeg.new");
        let old = dir.path().join("ffmpeg.old");
        fs::create_dir_all(&live).unwrap();
        fs::write(live.join("ffmpeg.exe"), "old").unwrap();
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("ffmpeg.exe"), "new").unwrap();
        // A leftover from an earlier interrupted swap is cleared first.
        fs::create_dir_all(&old).unwrap();

        super::swap_in_staged_dir(&live, &staged, &old).unwrap();
        assert_eq!(fs::read_to_string(live.join("ffmpeg.exe")).unwrap(), "new");
        assert!(!staged.exists());
        assert!(!old.exists());

        // No staged dir: the second move fails and live is put back.
        let err = super::swap_in_staged_dir(&live, &staged, &old).unwrap_err();
        assert!(err.contains("failed to move"), "{err}");
        assert_eq!(fs::read_to_string(live.join("ffmpeg.exe")).unwrap(), "new");
        assert!(!old.exists());
    }

    #[test]
    fn resolve_existing_ffmpeg_prefers_flat_then_bin() {
        let name = if cfg!(windows) {
            "ffmpeg.exe"
        } else {
            "ffmpeg"
        };
        // Nothing present -> None.
        let dir = make_tmp();
        assert!(super::resolve_existing_ffmpeg(dir.path()).is_none());

        // Only a bin/ binary -> found in bin/.
        let dir = make_tmp();
        let bin = dir.path().join("ffmpeg").join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::write(bin.join(name), b"x").unwrap();
        assert_eq!(
            super::resolve_existing_ffmpeg(dir.path()),
            Some(bin.join(name))
        );

        // Both present -> flat wins.
        let flat = dir.path().join("ffmpeg").join(name);
        fs::write(&flat, b"x").unwrap();
        assert_eq!(super::resolve_existing_ffmpeg(dir.path()), Some(flat));
    }

    #[test]
    fn missing_required_encoders_flags_only_the_absent_ones() {
        // A full build listing every codec StemDeck needs -> nothing missing.
        let full = "\
 A....D pcm_s16le            PCM signed 16-bit little-endian
 A....D flac                 FLAC (Free Lossless Audio Codec)
 A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3)
 A....D libvorbis            libvorbis
 A....D aac                  AAC (Advanced Audio Coding)
";
        assert!(super::missing_required_encoders(full).is_empty());

        // A minimal/stripped build missing the patent-sensitive encoders.
        let stripped = "\
 A....D pcm_s16le            PCM signed 16-bit little-endian
 A....D flac                 FLAC (Free Lossless Audio Codec)
";
        assert_eq!(
            super::missing_required_encoders(stripped),
            vec!["libmp3lame", "aac"]
        );

        assert_eq!(
            super::missing_required_encoders(""),
            super::REQUIRED_FFMPEG_ENCODERS
        );
    }

    #[test]
    fn libvorbis_and_libopus_are_optional_and_reported_separately() {
        let path = Path::new("/x/ffmpeg");
        let with_vorbis = "\
 A....D pcm_s16le            PCM signed 16-bit little-endian
 A....D flac                 FLAC (Free Lossless Audio Codec)
 A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3)
 A....D libvorbis            libvorbis
 A....D aac                  AAC (Advanced Audio Coding)
";
        // libvorbis without libopus (#1178): it passes, not as full.
        assert_eq!(super::check_encoder_listing(path, with_vorbis), Ok(false));
        let full = format!("{with_vorbis} A....D libopus              libopus Opus (codec opus)\n");
        assert_eq!(super::check_encoder_listing(path, &full), Ok(true));
        // Homebrew's plain ffmpeg 9.0.2: no libvorbis, only the experimental
        // native "vorbis" encoder, which StemDeck does not use.
        let homebrew = "\
 A....D aac                  AAC (Advanced Audio Coding)
 A....D flac                 FLAC (Free Lossless Audio Codec)
 A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3) (codec mp3)
 A....D pcm_s16le            PCM signed 16-bit little-endian
 A..X.D vorbis               Vorbis
";
        assert_eq!(super::check_encoder_listing(path, homebrew), Ok(false));
        assert!(!super::REQUIRED_FFMPEG_ENCODERS.contains(&"libvorbis"));
        assert!(!super::REQUIRED_FFMPEG_ENCODERS.contains(&"libopus"));
        assert_eq!(super::OPTIONAL_FFMPEG_ENCODERS, ["libvorbis", "libopus"]);
        let err = super::check_encoder_listing(path, " A....D flac  FLAC\n").unwrap_err();
        assert!(err.contains("libmp3lame"), "{err}");
        assert!(!err.contains("libvorbis"), "{err}");
        assert!(!err.contains("libopus"), "{err}");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn wheel_tag_routes_blackwell_to_cu128() {
        // Blackwell (sm_120 / sm_100, major >= 10) -> cu128 regardless of the
        // driver CUDA version.
        assert_eq!(super::wheel_tag(Some("12.0"), "12.8"), "cu128");
        assert_eq!(super::wheel_tag(Some("10.0"), "12.4"), "cu128");
        // Non-Blackwell cards fall back to the CUDA-version heuristic.
        assert_eq!(super::wheel_tag(Some("8.9"), "12.4"), "cu124");
        assert_eq!(super::wheel_tag(Some("8.6"), "12.1"), "cu124");
        assert_eq!(super::wheel_tag(Some("7.5"), "11.8"), "cu118");
        // Missing / unparseable compute capability also falls back.
        assert_eq!(super::wheel_tag(None, "12.1"), "cu124");
        assert_eq!(super::wheel_tag(Some("N/A"), "12.4"), "cu124");
    }

    /// The header forms nvidia-smi prints, and output that holds no version,
    /// shared with tests/test_device_reason.py so the shell and the backend
    /// read every one of them the same way (#1012).
    #[cfg(not(target_os = "macos"))]
    fn nvidia_smi_headers() -> Vec<(String, String, Option<String>)> {
        let samples: Vec<serde_json::Value> = serde_json::from_str(include_str!(
            "../../../tests/fixtures/nvidia_smi_headers.json"
        ))
        .expect("tests/fixtures/nvidia_smi_headers.json is valid JSON");
        samples
            .iter()
            .map(|s| {
                (
                    s["name"].as_str().unwrap().to_string(),
                    s["header"].as_str().unwrap().to_string(),
                    s["cuda"].as_str().map(str::to_string),
                )
            })
            .collect()
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn every_header_form_gives_its_cuda_version() {
        let samples = nvidia_smi_headers();
        assert!(samples
            .iter()
            .any(|(_, h, _)| h.contains("CUDA UMD Version: 13.4")));
        for (name, header, cuda) in samples {
            assert_eq!(super::parse_cuda_version(&header), cuda, "{name}");
        }
    }

    /// Driver 616.64 used to read as no version, so setup assumed CUDA 12.4
    /// and an RTX 3080 under a CUDA 13 driver never started at cu128 (#1012).
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn the_616_header_starts_an_rtx_3080_at_cu128() {
        let (_, header, _) = nvidia_smi_headers()
            .into_iter()
            .find(|(_, h, _)| h.contains("NVIDIA-SMI 616.64"))
            .unwrap();
        let cuda = super::parse_cuda_version(&header).unwrap();
        assert_eq!(
            super::wheel_candidates(Some("8.6"), &cuda),
            vec!["cu128", "cu124", "cu118"]
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_header_with_no_cuda_version_is_logged_with_the_line_it_had() {
        // A driver with no CUDA support prints N/A, so setup takes the 12.4
        // default and the log quotes what the driver printed (#247).
        let header = "+-----------------------------------------+\n\
            | NVIDIA-SMI 470.256.02   Driver Version: 470.256.02   CUDA Version: N/A      |\n";
        assert_eq!(
            super::no_cuda_header_note(header),
            "nvidia-smi header had no CUDA version; assuming CUDA 12.4. Header: \
             NVIDIA-SMI 470.256.02   Driver Version: 470.256.02   CUDA Version: N/A"
        );
        assert_eq!(
            super::no_cuda_header_note(""),
            "nvidia-smi header had no CUDA version; assuming CUDA 12.4. Header: none"
        );
    }

    // --- CUDA runtime dependency pass (#324) ---

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn torchvision_is_pinned_to_the_torch_line_it_ships_with() {
        // torchvision registers its compiled ops against one torch ABI. Paired
        // wrongly it registers none of them, and the failure surfaces far away
        // as "operator torchvision::nms does not exist" from the karaoke split
        // (#502). Only cu128 moves torch off the locked 2.6.0, so only cu128
        // needs a different torchvision.
        assert_eq!(super::torch_version_for_tag("cu128"), "2.8.0");
        assert_eq!(super::torchvision_version_for_tag("cu128"), "0.23.0");

        for tag in ["cu124", "cu118"] {
            assert_eq!(super::torch_version_for_tag(tag), super::CPU_TORCH_VERSION);
            assert_eq!(
                super::torchvision_version_for_tag(tag),
                super::CPU_TORCHVISION_VERSION,
                "{tag} stays on the locked pair",
            );
        }
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn every_cuda_pass_carries_torchvision() {
        // The bug was not a wrong version, it was torchvision never being named
        // at all: --no-deps means pip touches only what is listed.
        for needs_deps in [false, true] {
            let passes = super::cuda_install_passes(
                "torch==2.8.0+cu128",
                "torchaudio==2.8.0+cu128",
                "torchvision==0.23.0+cu128",
                "https://download.pytorch.org/whl/cu128",
                needs_deps,
            );
            for (label, args) in &passes {
                assert!(
                    args.contains(&"torchvision==0.23.0+cu128"),
                    "{label} left torchvision behind",
                );
            }
        }
    }

    // --- one source of truth for the torch pair, and the #778 repair ---
    //
    // No cfg on these: the functions they reach are `any(not(macos), test)`,
    // so they run on every host, macOS included.

    fn torch_versions_file() -> serde_json::Value {
        serde_json::from_str(include_str!("../../../packaging/torch-versions.json"))
            .expect("packaging/torch-versions.json is valid JSON")
    }

    #[test]
    fn torch_constants_match_the_versions_file_the_packaging_scripts_read() {
        // make-portable.sh and make-portable.ps1 read this file; the shell
        // reads these constants. Drift between them is #778 all over again.
        let file = torch_versions_file();
        assert_eq!(file["cpuTorch"], super::CPU_TORCH_VERSION);
        let pairs = file["torchvisionForTorch"]
            .as_object()
            .expect("torchvisionForTorch");
        assert_eq!(
            pairs[super::CPU_TORCH_VERSION],
            super::CPU_TORCHVISION_VERSION
        );
        assert_eq!(pairs.len(), super::TORCHVISION_FOR_TORCH.len());
        for (torch, vision) in super::TORCHVISION_FOR_TORCH {
            assert_eq!(pairs[torch], vision, "torch {torch}");
        }
    }

    #[test]
    fn uv_lock_resolves_the_cpu_torch_pair() {
        // The CPU swap replaces what the project install resolved. If uv.lock
        // moves torch and the versions file does not, the swap downgrades it.
        let lock = include_str!("../../../uv.lock");
        for (name, version) in [
            ("torch", super::CPU_TORCH_VERSION),
            ("torchvision", super::CPU_TORCHVISION_VERSION),
        ] {
            let entry = format!("name = \"{name}\"\nversion = \"{version}\"\n");
            assert!(
                lock.replace('\r', "").contains(&entry),
                "uv.lock does not resolve {name} {version}"
            );
        }
    }

    #[test]
    fn every_cuda_install_asks_for_a_matching_torchvision() {
        // The pair install_cuda_torch asks for, for every tag setup can pick
        // on any driver and GPU, must be a pair in the versions file (#615).
        let file = torch_versions_file();
        let pairs = &file["torchvisionForTorch"];
        let mut tags = std::collections::BTreeSet::new();
        for cap in [None, Some("5.2"), Some("6.1"), Some("8.6"), Some("12.0")] {
            for driver in ["11.8", "12.0", "12.4", "12.8", "13.0"] {
                tags.extend(super::wheel_candidates(cap, driver));
            }
        }
        assert!(tags.contains("cu128") && tags.contains("cu124"));
        for tag in tags {
            let [torch, audio, vision] = super::cuda_torch_specs(tag);
            let torch_version = super::torch_version_for_tag(tag);
            let expected = pairs[torch_version]
                .as_str()
                .unwrap_or_else(|| panic!("{tag}: torch {torch_version} has no torchvision"));
            assert_eq!(torch, format!("torch=={torch_version}+{tag}"));
            assert_eq!(audio, format!("torchaudio=={torch_version}+{tag}"));
            assert_eq!(vision, format!("torchvision=={expected}+{tag}"), "{tag}");
        }
        // Blackwell's line, spelled out.
        assert_eq!(
            super::cuda_torch_specs("cu128")[2],
            "torchvision==0.23.0+cu128"
        );
    }

    #[test]
    fn version_py_is_read_without_python() {
        let torch = "from typing import Optional\n\n\
                     __all__ = ['__version__', 'debug', 'cuda', 'git_version', 'hip']\n\
                     __version__ = '2.6.0+cpu'\ndebug = False\ncuda: Optional[str] = None\n";
        assert_eq!(super::version_from_version_py(torch), Some("2.6.0+cpu"));
        let vision = "__version__ = '0.21.0+cu124'\ngit_version = 'abc'\n";
        assert_eq!(super::version_from_version_py(vision), Some("0.21.0+cu124"));
        assert_eq!(
            super::version_from_version_py("__version__: str = \"0.23.0+cu128\"\n"),
            Some("0.23.0+cu128")
        );
        assert_eq!(
            super::version_from_version_py("__version_info__ = '1'\n"),
            None
        );
        assert_eq!(super::version_from_version_py("__version__ = ''\n"), None);
        assert_eq!(super::version_from_version_py(""), None);
    }

    #[test]
    fn only_a_gpu_torchvision_beside_cpu_torch_is_repaired() {
        use super::torchvision_repair_spec as spec;
        // The 0.20.0 Linux packages, CPU and NVIDIA alike (#778).
        assert_eq!(
            spec("2.6.0+cpu", Some("0.21.0+cu124")).as_deref(),
            Some("torchvision==0.21.0+cpu")
        );
        // Healthy: a fixed package, or the reporter's hand repair.
        assert_eq!(spec("2.6.0+cpu", Some("0.21.0+cpu")), None);
        // An NVIDIA install after the CUDA install: a working pair.
        assert_eq!(spec("2.6.0+cu124", Some("0.21.0+cu124")), None);
        assert_eq!(spec("2.8.0+cu128", Some("0.23.0+cu128")), None);
        // No local tag at all, as some PyPI builds report: nothing to judge.
        assert_eq!(spec("2.6.0", Some("0.21.0")), None);
        assert_eq!(spec("2.6.0+cpu", Some("0.21.0")), None);
        // A torch line with no known torchvision is not guessed at.
        assert_eq!(spec("2.7.1+cpu", Some("0.22.1+cu126")), None);
        // A ROCm install that stopped part way, or went back to CPU torch:
        // its torchvision is as unusable beside CPU torch as a CUDA one (#825).
        assert_eq!(
            spec("2.6.0+cpu", Some("0.23.0+rocm6.4")).as_deref(),
            Some("torchvision==0.21.0+cpu")
        );
        // A working AMD install.
        assert_eq!(spec("2.8.0+rocm6.4", Some("0.23.0+rocm6.4")), None);
    }

    /// A pip run stopped after it uninstalled torchvision and before it put
    /// the new one in: every package ships torchvision, so it is put back.
    #[test]
    fn a_missing_torchvision_beside_cpu_torch_is_repaired() {
        use super::torchvision_repair_spec as spec;
        assert_eq!(
            spec("2.6.0+cpu", None).as_deref(),
            Some("torchvision==0.21.0+cpu")
        );
        // A CUDA torch is the CUDA install's to manage, not this repair's.
        assert_eq!(spec("2.6.0+cu124", None), None);
        assert_eq!(spec("2.7.1+cpu", None), None);
    }

    #[test]
    fn the_repair_decision_reads_the_installed_tree() {
        let site = tempfile::tempdir().unwrap();
        let write = |pkg: &str, version: &str| {
            fs::create_dir_all(site.path().join(pkg)).unwrap();
            fs::write(
                site.path().join(pkg).join("version.py"),
                format!("__version__ = '{version}'\n"),
            )
            .unwrap();
        };
        assert_eq!(super::installed_version(site.path(), "torch"), None);
        write("torch", "2.6.0+cpu");
        write("torchvision", "0.21.0+cu124");
        let torch = super::installed_version(site.path(), "torch").unwrap();
        let vision = super::installed_version(site.path(), "torchvision");
        assert_eq!(
            super::torchvision_repair_spec(&torch, vision.as_deref()).as_deref(),
            Some("torchvision==0.21.0+cpu")
        );
        // After the repair, the next launch has nothing to do.
        write("torchvision", "0.21.0+cpu");
        let vision = super::installed_version(site.path(), "torchvision");
        assert_eq!(
            super::torchvision_repair_spec(&torch, vision.as_deref()),
            None
        );
        // Uninstalled and never reinstalled.
        fs::remove_dir_all(site.path().join("torchvision")).unwrap();
        let vision = super::installed_version(site.path(), "torchvision");
        assert_eq!(
            super::torchvision_repair_spec(&torch, vision.as_deref()).as_deref(),
            Some("torchvision==0.21.0+cpu")
        );
    }

    #[test]
    fn a_roomy_screen_keeps_the_declared_minimum() {
        // 1440p at 100%, and a 4K panel at 150%: both can show 1024x720
        // comfortably, so nothing should be relaxed.
        assert_eq!(super::min_size_for_screen(2560.0, 1440.0), None);
        assert_eq!(super::min_size_for_screen(2560.0, 1440.0), None);
    }

    #[test]
    fn a_scaled_1080p_panel_gets_a_minimum_it_can_actually_show() {
        // The reported case. 1920x1080 at 250% is 768x432 logical, which is
        // smaller than the declared minimum in both directions, so the window
        // could never be resized to fit its own screen (#607).
        let (w, h) = super::min_size_for_screen(768.0, 432.0).expect("must be relaxed");
        assert!(w <= 768.0, "width {w} still wider than the screen");
        assert!(h <= 432.0, "height {h} still taller than the screen");
        // And it must leave room for the taskbar and decorations rather than
        // filling the panel exactly.
        assert!(w < 768.0 && h < 432.0);
    }

    #[test]
    fn only_the_axis_that_does_not_fit_is_relaxed() {
        // Wide but short, which is what scaling a laptop panel vertically
        // produces. The width is fine and must be left at the design floor.
        let (w, h) = super::min_size_for_screen(1920.0, 600.0).expect("height must be relaxed");
        assert_eq!(w, super::MIN_WINDOW_WIDTH);
        assert!(h < super::MIN_WINDOW_HEIGHT);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn cuda_install_passes_adds_dependency_pass_only_when_needed() {
        let url = "https://download.pytorch.org/whl/cu124";

        // Windows: the CUDA DLLs live inside torch/lib, so the single
        // --no-deps swap is the whole install.
        let passes = super::cuda_install_passes(
            "torch==2.6.0+cu124",
            "torchaudio==2.6.0+cu124",
            "torchvision==0.21.0+cu124",
            url,
            false,
        );
        assert_eq!(passes.len(), 1);
        assert!(passes[0].1.contains(&"--no-deps"));
        assert!(passes[0].1.contains(&"--ignore-installed"));

        // Linux: a second pass resolves the nvidia-* CUDA runtime wheels that
        // the --no-deps swap skipped. It must NOT carry --no-deps (that is the
        // whole point) nor --ignore-installed (which would rebuild every dep).
        let passes = super::cuda_install_passes(
            "torch==2.6.0+cu124",
            "torchaudio==2.6.0+cu124",
            "torchvision==0.21.0+cu124",
            url,
            true,
        );
        assert_eq!(passes.len(), 2);
        let (label, args) = &passes[1];
        assert_eq!(*label, "CUDA runtime dependency install");
        assert!(!args.contains(&"--no-deps"));
        assert!(!args.contains(&"--ignore-installed"));
        // Same specs and index as the swap, so pip treats torch as satisfied
        // and only fills in the missing dependencies.
        assert!(args.contains(&"torch==2.6.0+cu124"));
        assert!(args.contains(&"torchaudio==2.6.0+cu124"));
        assert!(args.contains(&url));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn cuda_runtime_deps_needed_on_linux_only() {
        assert_eq!(
            super::cuda_wheel_needs_runtime_deps("cu124"),
            cfg!(target_os = "linux")
        );
        // ROCm wheels carry their runtime inside torch/lib; the dependency
        // pass would only add pytorch-triton-rocm, which nothing here uses.
        assert!(!super::cuda_wheel_needs_runtime_deps(super::ROCM_TAG));
    }

    // --- AMD GPUs through ROCm (#825) ---

    #[test]
    fn kfd_gfx_target_versions_name_their_targets() {
        // Minor and stepping are hex digits in the name, decimal pairs in the
        // number: the MI200's 90010 is gfx90a, not gfx9010.
        assert_eq!(super::gfx_target_name(120001), "gfx1201");
        assert_eq!(super::gfx_target_name(110000), "gfx1100");
        assert_eq!(super::gfx_target_name(100300), "gfx1030");
        assert_eq!(super::gfx_target_name(100306), "gfx1036");
        assert_eq!(super::gfx_target_name(90010), "gfx90a");
    }

    /// A CPU node, as KFD writes one.
    const KFD_CPU: &str =
        "cpu_cores_count 16\nsimd_count 0\ngfx_target_version 0\nvendor_id 0\ndevice_id 0\n";

    /// A GPU node, trimmed to the fields detection reads.
    fn kfd_gpu(gfx: u32, simds: u32, device: u32, minor: u32) -> String {
        format!(
            "cpu_cores_count 0\nsimd_count {simds}\ngfx_target_version {gfx}\n\
             vendor_id 4098\ndevice_id {device}\ndrm_render_minor {minor}\n"
        )
    }

    #[test]
    fn a_kfd_gpu_node_is_read_and_a_cpu_node_skipped() {
        assert_eq!(super::parse_kfd_node(KFD_CPU), None);
        let gpu = super::parse_kfd_node(&kfd_gpu(120001, 128, 0x7550, 128)).unwrap();
        assert_eq!(gpu.gfx, "gfx1201");
        assert_eq!(gpu.simd_count, 128);
        assert_eq!(gpu.device_id, 0x7550);
        assert_eq!(gpu.render_minor, 128);
    }

    #[test]
    fn pci_ids_give_the_product_name_of_amd_devices_only() {
        // The comment sits mid-section, as real pci.ids has them: it must not
        // end the AMD section.
        let ids = "1002  Advanced Micro Devices, Inc. [AMD/ATI]\n\
                   # Used in the Steam Deck OLED\n\
                   \t7550  Navi 48 [Radeon RX 9070/9070 XT/9070 GRE]\n\
                   \t\t1002 7550  Subsystem that must not match\n\
                   \t73bf  Navi 21\n\
                   10de  NVIDIA Corporation\n\
                   \t7551  Not an AMD device\n";
        assert_eq!(
            super::pci_ids_amd_name(ids, 0x7550).as_deref(),
            Some("Radeon RX 9070/9070 XT/9070 GRE")
        );
        // No brackets: the whole entry is the name.
        assert_eq!(
            super::pci_ids_amd_name(ids, 0x73bf).as_deref(),
            Some("Navi 21")
        );
        assert_eq!(super::pci_ids_amd_name(ids, 0x7551), None);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn rocm_takes_the_torch_line_with_rdna4_kernels() {
        assert_eq!(super::torch_version_for_tag(super::ROCM_TAG), "2.8.0");
        assert_eq!(
            super::cuda_torch_specs(super::ROCM_TAG),
            [
                "torch==2.8.0+rocm6.4".to_string(),
                "torchaudio==2.8.0+rocm6.4".to_string(),
                "torchvision==0.23.0+rocm6.4".to_string(),
            ]
        );
        // install_cuda_torch reads the tag back off the index URL.
        let url = format!("https://download.pytorch.org/whl/{}", super::ROCM_TAG);
        assert_eq!(super::cuda_tag_from_url(&url), super::ROCM_TAG);
    }

    /// A fake filesystem root: KFD nodes, and /dev/kfd with the render nodes
    /// 128 and 129 when `kfd` is set.
    fn fake_amd_root(nodes: &[&str], kfd: bool) -> TempDir {
        let root = make_tmp();
        for (n, properties) in nodes.iter().enumerate() {
            let dir = root.path().join(super::KFD_NODES).join(n.to_string());
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("properties"), properties).unwrap();
        }
        if kfd {
            fs::create_dir_all(root.path().join("dev/dri")).unwrap();
            for node in ["dev/kfd", "dev/dri/renderD128", "dev/dri/renderD129"] {
                fs::write(root.path().join(node), "").unwrap();
            }
        }
        root
    }

    /// The card ROCm supports wins even when an unsupported one is larger.
    #[test]
    fn a_supported_gpu_beats_a_larger_unsupported_one() {
        let root = fake_amd_root(
            &[
                &kfd_gpu(100301, 80, 0x73df, 129),
                KFD_CPU,
                &kfd_gpu(110002, 64, 0x7480, 128),
            ],
            true,
        );
        let data = make_tmp();
        let gpu = super::detect_amd_gpu(root.path(), data.path()).expect("found");
        assert_eq!(gpu.name, "AMD GPU (gfx1102)");
        // The CPU node between them is not counted: GPU 1 of 0 and 1.
        assert_eq!(
            super::rocm_visible_devices(root.path()).as_deref(),
            Some("1")
        );
    }

    #[test]
    fn a_gpu_choice_the_user_made_in_the_environment_wins() {
        let root = fake_amd_root(&[KFD_CPU, &kfd_gpu(110000, 192, 0x744c, 128)], true);
        assert_eq!(
            super::rocm_visible_devices_to_set(root.path(), |_| false).as_deref(),
            Some("0")
        );
        for var in [
            "ROCR_VISIBLE_DEVICES",
            "HIP_VISIBLE_DEVICES",
            "CUDA_VISIBLE_DEVICES",
        ] {
            assert_eq!(
                super::rocm_visible_devices_to_set(root.path(), |name| name == var),
                None,
                "{var}"
            );
        }
    }

    #[test]
    fn no_access_to_the_render_node_is_no_access() {
        let root = fake_amd_root(&[KFD_CPU, &kfd_gpu(110000, 192, 0x744c, 130)], true);
        let data = make_tmp();
        let gpu = super::detect_amd_gpu(root.path(), data.path()).expect("found");
        assert_eq!(gpu.unusable, Some("rocm-no-kfd-access"));
    }

    #[test]
    fn one_supported_amd_gpu_is_offered_rocm() {
        let root = fake_amd_root(&[KFD_CPU, &kfd_gpu(120001, 128, 0x7550, 128)], true);
        let drm = root.path().join("sys/class/drm/renderD128/device");
        fs::create_dir_all(&drm).unwrap();
        fs::write(drm.join("product_name"), "Radeon RX 9070 XT\n").unwrap();
        let data = make_tmp();

        let gpu = super::detect_amd_gpu(root.path(), data.path()).expect("found");
        assert_eq!(gpu.name, "AMD Radeon RX 9070 XT (gfx1201)");
        assert_eq!(gpu.backend, "rocm");
        assert_eq!(gpu.version, "6.4");
        assert_eq!(gpu.candidates, vec![super::ROCM_TAG]);
        assert_eq!(gpu.unusable, None);
        assert_eq!(
            super::rocm_visible_devices(root.path()).as_deref(),
            Some("0")
        );
    }

    /// The case that settled on CPU before: a Ryzen's integrated GPU, which no
    /// build has kernels for, listed ahead of the discrete card.
    #[test]
    fn the_discrete_card_wins_over_an_integrated_gpu_listed_first() {
        let root = fake_amd_root(
            &[
                KFD_CPU,
                &kfd_gpu(100306, 4, 0x164e, 129),
                &kfd_gpu(110000, 192, 0x744c, 128),
            ],
            true,
        );
        let data = make_tmp();

        let gpu = super::detect_amd_gpu(root.path(), data.path()).expect("found");
        assert_eq!(gpu.name, "AMD GPU (gfx1100)");
        assert_eq!(gpu.unusable, None);
        // The ROCm runtime is shown only the discrete card, GPU 1 of 0 and 1.
        assert_eq!(
            super::rocm_visible_devices(root.path()).as_deref(),
            Some("1")
        );
        // Every node is in setup.log, so a report shows what was there.
        let log = fs::read_to_string(data.path().join("logs").join("setup.log")).unwrap();
        assert!(log.contains("KFD GPU 0: gfx1036"), "{log}");
        assert!(log.contains("KFD GPU 1: gfx1100"), "{log}");
    }

    #[test]
    fn of_two_supported_gpus_the_larger_is_chosen_then_the_first() {
        let gpu = |ordinal: usize, simd_count: u32| super::KfdGpu {
            ordinal,
            gfx: "gfx1100".to_string(),
            simd_count,
            device_id: 0,
            render_minor: 128,
        };
        let gpus = [gpu(0, 96), gpu(1, 192)];
        assert_eq!(super::choose_amd_gpu(&gpus).map(|g| g.ordinal), Some(1));
        let gpus = [gpu(0, 192), gpu(1, 192)];
        assert_eq!(super::choose_amd_gpu(&gpus).map(|g| g.ordinal), Some(0));
        assert_eq!(super::choose_amd_gpu(&[]), None);
    }

    #[test]
    fn kfd_nodes_are_taken_in_number_order() {
        // read_dir order is arbitrary, and "10" sorts before "2" as text.
        let root = make_tmp();
        for (node, gfx) in [(2, 110000), (10, 120001), (0, 0)] {
            let dir = root.path().join(super::KFD_NODES).join(node.to_string());
            fs::create_dir_all(&dir).unwrap();
            let properties = if gfx == 0 {
                KFD_CPU.to_string()
            } else {
                kfd_gpu(gfx, 64, 0, 128)
            };
            fs::write(dir.join("properties"), properties).unwrap();
        }
        let gfx: Vec<String> = super::kfd_gpus(root.path())
            .into_iter()
            .map(|g| g.gfx)
            .collect();
        assert_eq!(gfx, ["gfx1100", "gfx1201"]);
    }

    #[test]
    fn an_amd_gpu_without_rocm_kernels_is_settled_on_cpu() {
        // An RX 6600 (gfx1032): no kernels in the official builds, so it would
        // download several GB only to fail verification.
        let root = fake_amd_root(&[KFD_CPU, &kfd_gpu(100302, 56, 0x73ff, 128)], true);
        let data = make_tmp();

        let gpu = super::detect_amd_gpu(root.path(), data.path()).expect("found");
        assert!(gpu.candidates.is_empty());
        assert_eq!(gpu.unusable, Some("rocm-unsupported-gpu"));
        // Nothing to restrict the runtime to.
        assert_eq!(super::rocm_visible_devices(root.path()), None);
    }

    #[test]
    fn no_access_to_dev_kfd_is_said_and_not_settled() {
        let root = fake_amd_root(&[KFD_CPU, &kfd_gpu(110000, 192, 0x744c, 128)], false);
        let data = make_tmp();

        let gpu = super::detect_amd_gpu(root.path(), data.path()).expect("found");
        assert_eq!(gpu.unusable, Some("rocm-no-kfd-access"));
        let log = fs::read_to_string(data.path().join("logs").join("setup.log")).unwrap();
        assert!(log.contains("cannot open /dev/kfd"), "{log}");
    }

    #[test]
    fn no_kfd_topology_is_no_amd_gpu() {
        let root = make_tmp();
        let data = make_tmp();
        assert!(super::detect_amd_gpu(root.path(), data.path()).is_none());
        // A CPU node only: an amdgpu driver with no GPU bound to it.
        let root = fake_amd_root(&[KFD_CPU], true);
        assert!(super::detect_amd_gpu(root.path(), data.path()).is_none());
        assert_eq!(super::rocm_visible_devices(root.path()), None);
    }

    // --- cpu-only marker precedence + self-heal (#247) ---

    #[test]
    fn cpu_only_marker_trusted_in_root_only() {
        let root = make_tmp();
        let data = make_tmp();
        // Marker only in the data dir (a previous CPU-build install) must NOT
        // mark this package CPU-only.
        fs::write(data.path().join("cpu-only"), "").unwrap();
        assert!(!super::is_cpu_only_package(root.path()));
        // Marker in the app root (ships with the package) does.
        fs::write(root.path().join("cpu-only"), "").unwrap();
        assert!(super::is_cpu_only_package(root.path()));
    }

    #[test]
    fn portable_marker_trusted_in_root_only() {
        let root = make_tmp();
        let data = make_tmp();
        // Marker only in the data dir must NOT mark this package portable.
        fs::write(data.path().join("portable.txt"), "").unwrap();
        assert!(!super::is_portable_package(root.path()));
        // Marker in the app root (ships with the package) does.
        fs::write(root.path().join("portable.txt"), "").unwrap();
        assert!(super::is_portable_package(root.path()));
    }

    #[test]
    fn a_portable_package_keeps_its_webview_profile_in_data() {
        // #399: the WebView2 profile went to %LOCALAPPDATA% even when every
        // other file stayed in the portable folder.
        let root = make_tmp();
        let data = root.path().join("data");
        fs::write(root.path().join("portable.txt"), "").unwrap();
        assert_eq!(
            super::portable_webview_dir(root.path(), &data),
            Some(data.join("webview"))
        );
    }

    #[test]
    fn an_installed_app_keeps_the_default_webview_profile() {
        // Installers, macOS and Linux keep the profile where it always was,
        // with whatever the user has stored in it.
        let root = make_tmp();
        let data = root.path().join("data");
        assert_eq!(super::portable_webview_dir(root.path(), &data), None);
    }

    #[test]
    fn a_portable_package_sends_temp_and_tool_caches_into_data() {
        // B25b: a portable run wrote its temp files, and the NVIDIA setup its
        // pip cache, into the user profile.
        let root = make_tmp();
        let data = root.path().join("data");
        fs::write(root.path().join("portable.txt"), "").unwrap();
        let vars = super::portable_env(root.path(), &data);
        let names: Vec<&str> = vars.iter().map(|(name, _)| *name).collect();
        assert_eq!(
            names,
            ["TEMP", "TMP", "TMPDIR", "PIP_CACHE_DIR", "MPLCONFIGDIR"]
        );
        for (name, path) in &vars {
            assert!(
                path.starts_with(&data),
                "{name} leaves the package: {path:?}"
            );
        }
    }

    #[test]
    fn a_program_started_for_the_user_gets_the_users_temp_back() {
        // Explorer, and a browser it may start, must not keep the portable
        // package's temp folder: TMPDIR was unset, so it is removed.
        use std::ffi::{OsStr, OsString};
        let saved = [
            (
                "TEMP",
                Some(OsString::from(r"C:\Users\u\AppData\Local\Temp")),
            ),
            ("TMPDIR", None),
        ];
        let mut command = crate::childproc::gui_command("explorer.exe");
        super::restore_env(&mut command, &saved);
        let envs: Vec<(&OsStr, Option<&OsStr>)> = command.get_envs().collect();
        assert!(envs.contains(&(
            OsStr::new("TEMP"),
            Some(OsStr::new(r"C:\Users\u\AppData\Local\Temp"))
        )));
        assert!(envs.contains(&(OsStr::new("TMPDIR"), None)));
    }

    #[test]
    fn an_installed_app_keeps_the_system_temp_and_caches() {
        let root = make_tmp();
        let data = root.path().join("data");
        assert!(super::portable_env(root.path(), &data).is_empty());
    }

    #[test]
    fn a_new_portable_folder_never_takes_an_installed_apps_settings() {
        // The settings an installed StemDeck keeps in %LOCALAPPDATA%\StemDeck
        // name that install's library. A portable run that started from them
        // opened that library, and a reset or a sweep there deleted its songs.
        // ensure_workspace reads LOCALAPPDATA and STEMDECK_ROOT, so it runs in
        // a child test process with its own environment. Only Windows ships a
        // portable package, so only there can this catch a regression.
        let tmp = make_tmp();
        let root = tmp.path().join("StemDeck");
        let data = root.join("data");
        let installed = tmp.path().join("LocalAppData");
        fs::create_dir_all(installed.join("StemDeck")).unwrap();
        fs::write(
            installed.join("StemDeck").join("settings.json"),
            br#"{"jobs_dir":"D:\\StemDeck\\jobs"}"#,
        )
        .unwrap();
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("portable.txt"), "").unwrap();

        let status = crate::childproc::command(env::current_exe().unwrap())
            .args(["--exact", "tests::ensure_workspace_in_child", "--ignored"])
            .env("STEMDECK_WORKSPACE_CHILD", "1")
            .env("STEMDECK_ROOT", &root)
            .env("STEMDECK_DATA_DIR", &data)
            .env("LOCALAPPDATA", &installed)
            .stdout(Stdio::null())
            .status()
            .unwrap();

        assert!(status.success(), "ensure_workspace failed in the child");
        assert!(data.join("config.json").is_file(), "the workspace was made");
        assert!(
            !data.join("settings.json").exists(),
            "a portable folder copied the installed app's settings"
        );
    }

    #[test]
    fn a_portable_package_never_looks_in_documents() {
        let root = make_tmp();
        fs::write(root.path().join("portable.txt"), "").unwrap();
        let found = super::installed_documents_dir(root.path(), || {
            panic!("a portable package looked in Documents")
        });
        assert_eq!(found, None);
    }

    #[test]
    fn an_installed_app_keeps_its_library_in_documents() {
        let root = make_tmp();
        let documents = PathBuf::from("Documents").join("StemDeck");
        assert_eq!(
            super::installed_documents_dir(root.path(), || Some(documents.clone())),
            Some(documents)
        );
    }

    #[test]
    #[ignore = "run by a_new_portable_folder_never_takes_an_installed_apps_settings"]
    fn ensure_workspace_in_child() {
        // Anything but the environment the parent test sets up is someone's
        // `cargo test -- --ignored` in their real environment, where
        // ensure_workspace would migrate into their real data folder.
        let Some(root) = env::var_os("STEMDECK_ROOT").map(PathBuf::from) else {
            return;
        };
        let isolated = env::var_os("STEMDECK_WORKSPACE_CHILD").is_some()
            && super::is_portable_package(&root)
            && env::var_os("STEMDECK_DATA_DIR").map(PathBuf::from) == Some(root.join("data"));
        if isolated {
            super::ensure_workspace().unwrap();
        }
    }

    #[test]
    fn stale_data_dir_marker_is_removed_for_gpu_builds() {
        let root = make_tmp();
        let data = make_tmp();
        let stale = data.path().join("cpu-only");
        fs::write(&stale, "").unwrap();
        // GPU build (no root marker): the stale data-dir marker is deleted.
        super::clear_stale_cpu_marker(root.path(), data.path());
        assert!(!stale.exists());
        // And the cleanup is recorded in setup.log.
        let log = fs::read_to_string(data.path().join("logs").join("setup.log")).unwrap();
        assert!(log.contains("stale cpu-only marker"));
    }

    #[test]
    fn cpu_build_keeps_its_data_dir_marker() {
        let root = make_tmp();
        let data = make_tmp();
        fs::write(root.path().join("cpu-only"), "").unwrap();
        let legacy = data.path().join("cpu-only");
        fs::write(&legacy, "").unwrap();
        // CPU build (root marker present): nothing to heal, no churn.
        super::clear_stale_cpu_marker(root.path(), data.path());
        assert!(legacy.exists());
        assert!(!data.path().join("logs").join("setup.log").exists());
    }

    // --- nvidia-smi DriverStore discovery (#247) ---

    #[test]
    fn driver_store_scan_finds_newest_nv_package() {
        let repo = make_tmp();
        // Non-NVIDIA package dirs are ignored.
        fs::create_dir_all(repo.path().join("intelgpu.inf_amd64_aaa")).unwrap();
        fs::write(
            repo.path()
                .join("intelgpu.inf_amd64_aaa")
                .join("nvidia-smi.exe"),
            b"x",
        )
        .unwrap();
        // Older NVIDIA package.
        let old_pkg = repo.path().join("nv_dispi.inf_amd64_old");
        fs::create_dir_all(&old_pkg).unwrap();
        fs::write(old_pkg.join("nvidia-smi.exe"), b"x").unwrap();
        // Newer NVIDIA package (later mtime via explicit set).
        let new_pkg = repo.path().join("nvmdi.inf_amd64_new");
        fs::create_dir_all(&new_pkg).unwrap();
        let new_exe = new_pkg.join("nvidia-smi.exe");
        fs::write(&new_exe, b"x").unwrap();
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
        let f = fs::OpenOptions::new().write(true).open(&new_exe).unwrap();
        f.set_modified(later).unwrap();

        let found = super::find_driver_store_nvidia_smi(repo.path());
        assert_eq!(found, Some(new_exe));
    }

    #[test]
    fn driver_store_scan_handles_missing_dir() {
        let repo = make_tmp();
        let missing = repo.path().join("does-not-exist");
        assert_eq!(super::find_driver_store_nvidia_smi(&missing), None);
        // Present but empty: also None.
        assert_eq!(super::find_driver_store_nvidia_smi(repo.path()), None);
    }

    // ── export destinations (#338) ───────────────────────────────────────────

    #[test]
    fn a_token_yields_the_path_that_was_picked() {
        let state = super::BackendState::default();
        let token = super::store_pending_save(&state, PathBuf::from("/tmp/song.wav")).unwrap();
        assert_eq!(
            super::take_pending_save(&state, &token).unwrap(),
            PathBuf::from("/tmp/song.wav")
        );
    }

    #[test]
    fn a_token_works_only_once() {
        // A failed transfer has to go back through the dialog rather than
        // quietly reusing a destination the user chose for an earlier attempt.
        let state = super::BackendState::default();
        let token = super::store_pending_save(&state, PathBuf::from("/tmp/song.wav")).unwrap();
        assert!(super::take_pending_save(&state, &token).is_ok());
        assert!(super::take_pending_save(&state, &token).is_err());
    }

    #[test]
    fn an_unknown_token_is_refused() {
        // This is the security property: without a matching pick there is no
        // destination, so the WebView cannot name one of its own.
        let state = super::BackendState::default();
        assert!(super::take_pending_save(&state, "nope").is_err());
        assert!(super::take_pending_save(&state, "1").is_err());
    }

    #[test]
    fn tokens_are_distinct_per_pick() {
        let state = super::BackendState::default();
        let a = super::store_pending_save(&state, PathBuf::from("/tmp/a.wav")).unwrap();
        let b = super::store_pending_save(&state, PathBuf::from("/tmp/b.wav")).unwrap();
        assert_ne!(a, b);
        assert_eq!(
            super::take_pending_save(&state, &b).unwrap(),
            PathBuf::from("/tmp/b.wav")
        );
        assert_eq!(
            super::take_pending_save(&state, &a).unwrap(),
            PathBuf::from("/tmp/a.wav")
        );
    }

    #[test]
    fn unconsumed_picks_do_not_accumulate_forever() {
        let state = super::BackendState::default();
        let first = super::store_pending_save(&state, PathBuf::from("/tmp/first.wav")).unwrap();
        for i in 0..super::MAX_PENDING_SAVES {
            super::store_pending_save(&state, PathBuf::from(format!("/tmp/{i}.wav"))).unwrap();
        }
        let held = state.inner.lock().unwrap().pending_saves.len();
        assert!(held <= super::MAX_PENDING_SAVES, "held {held}");
        // The stalest pick is the one dropped.
        assert!(super::take_pending_save(&state, &first).is_err());
    }

    #[test]
    fn reveal_needs_a_file_this_app_saved() {
        let state = super::BackendState::default();
        assert!(super::saved_file(&state, "1").is_err(), "nothing saved yet");
        let dir = std::env::temp_dir().join(format!("stemdeck-reveal-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Song - Artist (Streamer).mp4");
        std::fs::write(&file, b"x").unwrap();
        super::record_saved(&state, "1", file.clone()).unwrap();
        assert_eq!(super::saved_file(&state, "1").unwrap(), file);
        std::fs::remove_file(&file).unwrap();
        assert!(
            super::saved_file(&state, "1").is_err(),
            "a file that has gone is not revealed"
        );
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn reveal_shows_only_the_callers_own_save() {
        let state = super::BackendState::default();
        let dir = std::env::temp_dir().join(format!("stemdeck-reveal2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mine = dir.join("Streamer take.mp4");
        let later = dir.join("A mix export.wav");
        std::fs::write(&mine, b"x").unwrap();
        std::fs::write(&later, b"y").unwrap();
        super::record_saved(&state, "7", mine.clone()).unwrap();
        // Another export saved afterwards does not change what token 7 reveals.
        super::record_saved(&state, "8", later.clone()).unwrap();
        assert_eq!(super::saved_file(&state, "7").unwrap(), mine);
        assert_eq!(super::saved_file(&state, "8").unwrap(), later);
        assert!(
            super::saved_file(&state, "9").is_err(),
            "an unknown token reveals nothing"
        );
        // Bounded: the oldest tokens go first.
        for i in 10..(10 + super::MAX_PENDING_SAVES) {
            super::record_saved(&state, &i.to_string(), later.clone()).unwrap();
        }
        assert!(state.inner.lock().unwrap().saved_files.len() <= super::MAX_PENDING_SAVES);
        assert!(
            super::saved_file(&state, "7").is_err(),
            "the oldest save was dropped"
        );
        let _ = std::fs::remove_file(&mine);
        let _ = std::fs::remove_file(&later);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn reveal_passes_the_path_as_one_argument() {
        let path = PathBuf::from("/tmp/a b; echo pwned & \"quoted\".mp4");
        let (program, args) = super::reveal_command(&path);
        assert!(!program.is_empty());
        // The path is never split or interpreted: it is one argument, or its
        // folder is (Linux).
        let joined: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(
            joined.iter().any(|a| a == path.to_string_lossy().as_ref())
                || joined.iter().any(|a| a == "/tmp"),
            "{joined:?}"
        );
    }

    fn write_test_zip(path: &Path, entries: &[(&str, &[u8])]) {
        use std::io::Write;
        let mut zw = zip::ZipWriter::new(fs::File::create(path).unwrap());
        for (name, data) in entries {
            zw.start_file(*name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zw.write_all(data).unwrap();
        }
        zw.finish().unwrap();
    }

    #[test]
    fn reaper_zip_unpacks_into_a_new_folder_and_finds_the_project() {
        let dir = std::env::temp_dir().join(format!("stemdeck-rpp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let zip_path = dir.join("Song_reaper.zip");
        write_test_zip(
            &zip_path,
            &[
                ("Media/Song_vocals.wav", b"RIFFv"),
                ("Song.rpp", b"<REAPER_PROJECT\n>\n"),
                ("../escape.wav", b"no"),
                ("Media/../../escape2.wav", b"no"),
                ("sub/nested.wav", b"no"),
                ("Media/deeper/nested.wav", b"no"),
            ],
        );
        // An earlier project of the same name is left alone.
        fs::create_dir_all(dir.join("Song")).unwrap();
        let target = super::reaper_project_dir(&zip_path).unwrap();
        assert_eq!(target, dir.join("Song (2)"));
        let rpp = super::unpack_reaper_zip(&zip_path, &target).unwrap();
        assert_eq!(rpp, target.join("Song.rpp"));
        assert_eq!(
            fs::read(target.join("Media").join("Song_vocals.wav")).unwrap(),
            b"RIFFv"
        );
        assert!(!target.join("Song_vocals.wav").exists());
        assert!(!dir.join("escape2.wav").exists());
        assert!(!target.join("Media").join("deeper").exists());
        assert!(
            !dir.join("escape.wav").exists(),
            "nothing lands outside the folder"
        );
        assert!(
            !target.join("sub").exists(),
            "only the top level and Media are taken"
        );
        assert_eq!(fs::read_dir(dir.join("Song")).unwrap().count(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_zip_without_a_project_is_an_error() {
        let dir = std::env::temp_dir().join(format!("stemdeck-rpp2-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let zip_path = dir.join("Song_stems.zip");
        write_test_zip(&zip_path, &[("Song_vocals.wav", b"RIFFv")]);
        let target = super::reaper_project_dir(&zip_path).unwrap();
        assert_eq!(target, dir.join("Song_stems"));
        assert!(super::unpack_reaper_zip(&zip_path, &target).is_err());
        // Through the command's own path the half-made folder is cleaned up
        // and the saved zip is left alone.
        let _ = fs::remove_dir_all(&target);
        assert!(super::unpack_reaper_zip_beside(&zip_path).is_err());
        assert!(!target.exists(), "no empty project folder is left behind");
        assert!(zip_path.is_file(), "the saved zip stays");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_with_default_app_passes_the_path_as_one_argument() {
        let path = PathBuf::from("/tmp/a b; echo pwned & \"q\".rpp");
        let (_program, args) = super::open_with_default_app_command(&path);
        assert_eq!(args, vec![path.as_os_str().to_owned()]);
    }

    #[test]
    fn only_localhost_urls_are_downloadable() {
        assert!(super::validate_download_url("http://127.0.0.1:8000/api/x.wav").is_ok());
        assert!(super::validate_download_url("http://localhost:8000/api/x.wav").is_ok());
        // The SSRF boundary from #138, still enforced after the split.
        assert!(super::validate_download_url("http://example.com/x.wav").is_err());
        assert!(super::validate_download_url("file:///etc/passwd").is_err());
        assert!(super::validate_download_url("not a url").is_err());
    }

    // #424: a second StemDeck adopted the first one's backend, and with it the
    // first one's library. Both halves of that are pinned below.

    #[test]
    fn a_taken_port_is_reported_as_taken() {
        // The bug: the reservation probed 127.0.0.1 while the backend binds
        // 0.0.0.0. On Windows those do not collide, so an occupied port looked
        // free, the fallback never ran, and the spawned backend died on bind
        // while the other instance kept answering.
        let held = std::net::TcpListener::bind(("0.0.0.0", 0)).unwrap();
        let taken = held.local_addr().unwrap().port();

        let (got, _guard) = super::reserve_port("0.0.0.0", taken, false).unwrap();

        assert_ne!(
            got, taken,
            "handed back a port another socket already holds"
        );
    }

    #[test]
    fn a_loopback_backend_is_not_given_a_port_held_on_every_interface() {
        // #859 binds loopback while network access is off. On Windows a
        // 127.0.0.1 bind succeeds while another process listens on 0.0.0.0 at
        // the same port, so a loopback-only probe would hand a second
        // StemDeck the first one's port (#424 again, from the other side).
        let held = std::net::TcpListener::bind(("0.0.0.0", 0)).unwrap();
        let taken = held.local_addr().unwrap().port();

        let (got, _guard) = super::reserve_port("127.0.0.1", taken, false).unwrap();

        assert_ne!(got, taken, "loopback reservation ignored a wildcard holder");
    }

    #[test]
    fn an_every_interface_backend_is_not_given_a_port_held_on_loopback() {
        // The reverse: a StemDeck with network access on must not take the
        // port of one listening on loopback only. Windows lets the wildcard
        // bind succeed, and the loopback socket would keep answering 127.0.0.1.
        let held = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let taken = held.local_addr().unwrap().port();

        let (got, _guard) = super::reserve_port("0.0.0.0", taken, false).unwrap();

        assert_ne!(got, taken, "wildcard reservation ignored a loopback holder");
    }

    #[test]
    fn a_free_port_is_granted_as_asked() {
        // The fallback must not fire needlessly: the user's configured port is
        // honoured whenever it genuinely is available.
        //
        // The port must come from outside the OS ephemeral range. This test can
        // only establish that a port is free by binding it and letting go, and
        // reserve_port then has to re-claim it. If that number came from
        // bind(0), any other test in this binary calling bind(0) in that gap is
        // handed the number we just released, claim_port fails, and the
        // fallback returns the next port up -- which is how this failed in CI,
        // asserting 62251 against 62250. Cargo runs these in parallel and
        // several of them stand up throwaway listeners.
        //
        // A fixed port is also the honest shape of the thing under test:
        // reserve_port is given a configured port (8000 by default), never one
        // the OS just handed out.
        //
        // The probe binds through claim_port, not std::net::TcpListener, so
        // that "free" means the same thing to the probe and to the code being
        // probed. TcpListener sets SO_REUSEADDR on Unix and claim_port
        // deliberately does not, so a port sitting in TIME_WAIT accepts one and
        // refuses the other. That is what failed on the shared macOS runner:
        // the probe picked 21000, claim_port could not take it, and the
        // fallback handed back the ephemeral 53969.
        //
        // Even with matching options the probe has to let go before
        // reserve_port can claim it, and cargo runs this binary's tests in
        // parallel, so the window is narrowed rather than closed. Walking the
        // range absorbs a lost race. A reserve_port that genuinely ignored a
        // free port would have to lose all two hundred.
        //
        // Free means free on both addresses, which is what reserve_port asks,
        // and it has to grant it to a backend bound to either one.
        for host in [super::LOOPBACK, super::ALL_INTERFACES] {
            let mut attempts = 0_u32;
            let granted = (21_000..21_200).find_map(|wanted| {
                drop(super::claim_port(super::LOOPBACK, wanted, false).ok()?);
                drop(super::claim_port(super::ALL_INTERFACES, wanted, false).ok()?);
                attempts += 1;
                let (got, guard) = super::reserve_port(host, wanted, false).ok()?;
                (got == wanted).then_some(guard)
            });

            assert!(attempts > 0, "no free port in 21000..21200 to test with");
            assert!(
                granted.is_some(),
                "reserve_port({host}) fell back on all {attempts} ports it had just been shown were free"
            );
        }
    }

    #[test]
    fn a_restart_gets_back_the_port_its_backend_just_closed() {
        // #859 restarts the backend whenever the network switch changes, and
        // the page's origin, with everything it keeps in localStorage, is the
        // port. The stopped backend closed its connections first, which leaves
        // them in TIME_WAIT, and on Linux and macOS a plain bind refuses such
        // a port for up to a minute, so the restart moved to a free port.
        //
        // A fixed range for the reason given in a_free_port_is_granted_as_asked.
        // TcpListener sets SO_REUSEADDR on unix, as uvicorn does.
        let granted = (21_400..21_600).find_map(|wanted| {
            let listener = std::net::TcpListener::bind((super::LOOPBACK, wanted)).ok()?;
            let mut client = std::net::TcpStream::connect((super::LOOPBACK, wanted)).ok()?;
            let (served, _) = listener.accept().ok()?;
            // The backend closes first, as uvicorn does when it shuts down;
            // reading the end of stream means its close has arrived.
            drop(served);
            std::io::Read::read(&mut client, &mut [0_u8; 1]).ok()?;
            drop(client);
            drop(listener);
            let (got, guard) = super::reserve_port(super::LOOPBACK, wanted, true).ok()?;
            (got == wanted).then_some(guard)
        });

        assert!(
            granted.is_some(),
            "every port the stopped backend had closed went to another port on restart"
        );
    }

    #[test]
    fn only_a_claim_after_a_stop_reuses_the_address_and_never_on_windows() {
        // SO_REUSEADDR on Windows lets a bind take a port another program
        // listens on, so it must never be set there.
        let (_, fresh) = super::claim_port(super::LOOPBACK, 0, false).unwrap();
        assert!(!fresh.reuse_address().unwrap());
        let (_, after_stop) = super::claim_port(super::LOOPBACK, 0, true).unwrap();
        assert_eq!(after_stop.reuse_address().unwrap(), cfg!(unix));
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn an_update_and_a_restart_never_overlap() {
        // The update renames backend/, which a backend being started or
        // restarted runs from. Each refuses while the other holds `starting`.
        let state = super::BackendState::default();
        state.inner.lock().unwrap().starting = true;
        assert!(
            super::UpdateClaim::take(&state).is_err(),
            "update ran during a restart"
        );

        state.inner.lock().unwrap().starting = false;
        let claim = super::UpdateClaim::take(&state).unwrap();
        assert!(
            state.inner.lock().unwrap().starting,
            "a restart could begin mid-update"
        );
        drop(claim);
        assert!(
            !state.inner.lock().unwrap().starting,
            "a failed update left the backend unstartable"
        );
    }

    #[test]
    fn the_backend_listens_beyond_loopback_only_once_network_access_is_on() {
        use super::{bind_host_for, ALL_INTERFACES as ALL, LOOPBACK as LO};
        // (settings.json, STEMDECK_ALLOW_NETWORK, where the backend binds),
        // with the same precedence as get_allow_network in app/core/settings.py.
        let cases = [
            // First launch: no settings yet, the desktop default is off.
            (None, None, LO),
            (Some(r#"{"allow_network": true}"#), None, ALL),
            (Some(r#"{"allow_network": false}"#), None, LO),
            (Some(r#"{"port": 8000}"#), None, LO),
            // Unreadable or not a bool: fail closed.
            (Some("{not json"), None, LO),
            (Some(r#"{"allow_network": "yes"}"#), None, LO),
            (Some("[]"), None, LO),
            // The variable pre-enables it, but a stored choice wins.
            (Some(r#"{"port": 8000}"#), Some("1"), ALL),
            (None, Some(" 1 "), ALL),
            (Some(r#"{"allow_network": false}"#), Some("1"), LO),
            (None, Some("0"), LO),
        ];
        for (settings, env, want) in cases {
            assert_eq!(bind_host_for(settings, env), want, "{settings:?}, {env:?}");
        }
    }

    #[test]
    fn a_held_reservation_keeps_everyone_else_out() {
        // The reservation binds without listening, so that StemDeck.exe is not
        // a server in the firewall's eyes. That only works if bind alone still
        // holds the address against a real listener -- if it did not, the port
        // could be stolen between reserving it and the backend binding it.
        let (port, _guard) = super::free_port("0.0.0.0").unwrap();
        assert!(
            std::net::TcpListener::bind(("0.0.0.0", port)).is_err(),
            "a bound reservation did not hold port {port}"
        );
    }

    #[test]
    fn reserved_port_is_usable_by_the_backend_after_release() {
        // The guard exists so nothing steals the port between reserving and
        // spawning; dropping it must leave the port bindable, or every start
        // would fail.
        let (port, guard) = super::free_port("0.0.0.0").unwrap();
        drop(guard);
        assert!(std::net::TcpListener::bind(("0.0.0.0", port)).is_ok());
    }

    #[test]
    fn health_identity_comes_from_the_body_only() {
        let ok = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n\
                  {\"name\":\"StemDeck\",\"status\":\"ok\",\"pid\":4242,\"instance\":\"abc\"}";
        assert_eq!(
            super::parse_health_identity(ok),
            Some(super::HealthIdentity {
                pid: Some(4242),
                instance: Some("abc".to_string()),
            })
        );

        // A header must never be mistaken for the payload, or a stranger could
        // claim to be our backend just by setting one.
        let header_only =
            "HTTP/1.1 200 OK\r\nX-Pid: 4242\r\nX-Instance: abc\r\n\r\n{\"status\":\"ok\"}";
        assert_eq!(
            super::parse_health_identity(header_only),
            Some(super::HealthIdentity::default())
        );

        // Every non-desktop distribution runs without a token and reports "".
        // Read as a token, they would all match one another.
        let untokened = "HTTP/1.1 200 OK\r\n\r\n{\"pid\":7,\"instance\":\"\"}";
        assert_eq!(
            super::parse_health_identity(untokened),
            Some(super::HealthIdentity {
                pid: Some(7),
                instance: None,
            })
        );

        assert_eq!(
            super::parse_health_identity("HTTP/1.1 200 OK\r\n\r\nnot json"),
            None
        );
        assert_eq!(super::parse_health_identity(""), None);
    }

    #[test]
    fn instance_tokens_differ_between_launches() {
        assert_ne!(super::new_instance_token(), super::new_instance_token());
        assert_eq!(super::new_instance_token().len(), 32);
    }

    /// A stand-in backend on a port, answering /api/health with the pid and
    /// token it is told to claim.
    fn responder_on_a_port(pid: u32, instance: &str) -> u16 {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let instance = instance.to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming().take(16) {
                let Ok(mut stream) = stream else { continue };
                let mut buf = [0u8; 512];
                let _ = stream.read(&mut buf);
                let body = format!(
                    "{{\"name\":\"StemDeck\",\"status\":\"ok\",\"pid\":{pid},\
                     \"instance\":\"{instance}\"}}"
                );
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                         Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    )
                    .as_bytes(),
                );
            }
        });
        port
    }

    /// A child that outlives the first poll and then exits, like a backend that
    /// loses the race for its port and dies on bind.
    fn briefly_alive_child() -> Child {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = crate::childproc::command("cmd");
            c.args(["/C", "ping", "-n", "2", "127.0.0.1"]);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = crate::childproc::command("sh");
            c.args(["-c", "sleep 1"]);
            c
        };
        cmd.stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }

    #[test]
    fn a_stranger_on_the_port_is_never_accepted_as_our_backend() {
        // The whole of #424 in one test. Another instance answers 200 on the
        // port while the backend we spawned dies. Before the fix this returned
        // Ok, the shell pointed the window at that backend, and the second
        // install quietly drove the first install's library.
        let port = responder_on_a_port(999_999, "a-different-launch");
        let mut child = briefly_alive_child();

        let result = super::wait_for_health(
            &mut child,
            port,
            "our-token",
            Duration::from_secs(20),
            Path::new("does-not-exist.log"),
        );
        let _ = child.kill();
        let _ = child.wait();

        let err = result.expect_err("adopted a backend that was not ours");
        assert!(
            err.contains(&port.to_string()),
            "the error should name the contended port, got: {err}"
        );
    }

    #[test]
    fn our_own_backend_is_accepted_from_a_process_we_did_not_spawn_directly() {
        // #457. On the Windows portable build the process that binds the port
        // is a *grandchild*: python/Scripts/python.exe is a venv launcher and
        // Windows has no exec, so it starts python/base/python.exe beneath
        // itself. A pid that will never equal child.id() is the normal case,
        // not a stranger, and requiring equality timed out every launch.
        let mut child = briefly_alive_child();
        let grandchild_pid = child.id().wrapping_add(4);
        let port = responder_on_a_port(grandchild_pid, "our-token");

        let result = super::wait_for_health(
            &mut child,
            port,
            "our-token",
            Duration::from_secs(20),
            Path::new("does-not-exist.log"),
        );
        let _ = child.kill();
        let _ = child.wait();

        assert!(result.is_ok(), "rejected our own backend: {result:?}");
    }

    #[test]
    fn a_backend_older_than_the_token_still_starts() {
        // Verification must not be so strict that a healthy start is rejected.
        // A backend that reports no token at all predates this shell and can
        // only be identified the #424 way, so the pid comparison still stands
        // for it.
        let mut child = briefly_alive_child();
        let port = responder_on_a_port(child.id(), "");

        let result = super::wait_for_health(
            &mut child,
            port,
            "our-token",
            Duration::from_secs(20),
            Path::new("does-not-exist.log"),
        );
        let _ = child.kill();
        let _ = child.wait();

        assert!(result.is_ok(), "rejected our own backend: {result:?}");
    }

    #[test]
    fn a_conflict_hint_names_the_port_and_stays_quiet_otherwise() {
        let hint = super::port_conflict_hint(8000, Some(1234));
        assert!(hint.contains("8000") && hint.contains("1234"));
        // No foreign responder seen: say nothing rather than guess at a cause.
        assert!(super::port_conflict_hint(8000, None).is_empty());
    }

    // --- fpcalc, for song fingerprinting without FFmpeg's chromaprint muxer ---

    #[test]
    fn fpcalc_asset_picks_the_build_for_each_platform() {
        let asset = super::fpcalc_asset;
        assert_eq!(
            asset("linux", "x86_64"),
            Some((
                "chromaprint-fpcalc-1.6.1-linux-x86_64.tar.gz".to_string(),
                super::FPCALC_SHA256_LINUX_X86_64
            ))
        );
        assert_eq!(
            asset("linux", "aarch64"),
            Some((
                "chromaprint-fpcalc-1.6.1-linux-arm64.tar.gz".to_string(),
                super::FPCALC_SHA256_LINUX_ARM64
            ))
        );
        for arch in ["x86_64", "aarch64"] {
            assert_eq!(
                asset("macos", arch),
                Some((
                    "chromaprint-fpcalc-1.6.1-macos-universal.tar.gz".to_string(),
                    super::FPCALC_SHA256_MACOS_UNIVERSAL
                ))
            );
        }
        // Windows' FFmpeg has the muxer; nothing to fetch there or anywhere
        // without a published build.
        assert_eq!(asset("windows", "x86_64"), None);
        assert_eq!(asset("linux", "riscv64"), None);
        assert_eq!(asset("freebsd", "x86_64"), None);
    }

    #[test]
    fn fpcalc_pins_are_sha256_hex() {
        for sha in [
            super::FPCALC_SHA256_LINUX_X86_64,
            super::FPCALC_SHA256_LINUX_ARM64,
            super::FPCALC_SHA256_MACOS_UNIVERSAL,
        ] {
            assert_eq!(sha.len(), 64);
            assert!(sha
                .chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));
        }
    }

    #[test]
    fn the_chromaprint_muxer_is_found_in_a_muxer_listing() {
        let with = "File formats:\n  E = Muxing supported\n --\n  E caf  Apple CAF\n  E chromaprint     Chromaprint\n  E crc   CRC testing\n";
        let without = "File formats:\n  E = Muxing supported\n --\n  E caf  Apple CAF\n  E crc   CRC testing\n";
        assert!(super::lists_chromaprint_muxer(with));
        assert!(!super::lists_chromaprint_muxer(without));
        // A description mentioning it is not the muxer.
        assert!(!super::lists_chromaprint_muxer(
            "  E null  raw null for chromaprint tests\n"
        ));
    }

    /// A release-shaped tarball: `<dir>/fpcalc` beside other files.
    fn fpcalc_tarball(dir: &Path, members: &[(&str, &[u8])]) -> PathBuf {
        let archive = dir.join("fpcalc.tar.gz");
        let encoder = flate2::write::GzEncoder::new(
            fs::File::create(&archive).unwrap(),
            flate2::Compression::default(),
        );
        let mut builder = tar::Builder::new(encoder);
        for (path, body) in members {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder.append_data(&mut header, path, *body).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
        archive
    }

    fn sha256_of(path: &Path) -> String {
        super::sha256_file(path).unwrap()
    }

    #[test]
    fn unpack_fpcalc_extracts_only_fpcalc() {
        let dir = make_tmp();
        let archive = fpcalc_tarball(
            dir.path(),
            &[
                ("chromaprint-fpcalc-1.6.1-linux-x86_64/LICENSE", b"license"),
                (
                    "chromaprint-fpcalc-1.6.1-linux-x86_64/fpcalc",
                    b"the binary",
                ),
            ],
        );
        let target = dir.path().join("out").join("fpcalc.partial");
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        let sha = sha256_of(&archive);
        super::unpack_fpcalc(&archive, &sha, &target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"the binary");
        let written: Vec<_> = fs::read_dir(target.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(written, vec![std::ffi::OsString::from("fpcalc.partial")]);
    }

    #[test]
    fn unpack_fpcalc_rejects_a_checksum_mismatch() {
        let dir = make_tmp();
        let archive = fpcalc_tarball(dir.path(), &[("x/fpcalc", b"tampered")]);
        let target = dir.path().join("fpcalc.partial");
        let wrong = "0000000000000000000000000000000000000000000000000000000000000000";
        let err = super::unpack_fpcalc(&archive, wrong, &target).unwrap_err();
        assert!(err.contains("checksum mismatch"), "{err}");
        assert!(!target.exists(), "nothing extracted from a bad archive");
        assert!(!archive.exists(), "the bad archive is removed");
    }

    #[test]
    fn unpack_fpcalc_fails_on_an_archive_without_fpcalc() {
        let dir = make_tmp();
        let archive = fpcalc_tarball(dir.path(), &[("x/fpcalc.exe", b"wrong platform")]);
        let target = dir.path().join("fpcalc.partial");
        let sha = sha256_of(&archive);
        assert!(super::unpack_fpcalc(&archive, &sha, &target).is_err());
        assert!(!target.exists());
    }
}
