fn main() {
    // telemetry.rs reads the crash report address at compile time
    // (option_env!), so a build with a new or removed value must recompile.
    println!("cargo:rerun-if-env-changed=STEMDECK_SENTRY_DSN");

    // One name for "this build can open an audio interface": Core Audio on
    // macOS, and on Windows a build with the `asio` feature (Cargo.toml).
    println!("cargo:rustc-check-cfg=cfg(native_audio)");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let asio = std::env::var_os("CARGO_FEATURE_ASIO").is_some();
    if os == "macos" || (os == "windows" && asio) {
        println!("cargo:rustc-cfg=native_audio");
    }

    tauri_build::build()
}
