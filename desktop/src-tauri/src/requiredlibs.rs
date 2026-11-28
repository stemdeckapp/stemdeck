//! The shared libraries a Linux release's executable needs, checked before an
//! in-app update is offered (#1148).
//!
//! The in-app update swaps the executable and `backend/`, then relaunches. If
//! the new executable links a system library this machine does not have, the
//! dynamic loader refuses to start it before any StemDeck code runs, and there
//! is no rollback after the relaunch: the person is left with an app that does
//! not open. The runtime id gate (`check_app_update`) only covers the Python
//! dependency set, not the executable's own native libraries.
//!
//! So every Linux release publishes `StemDeck-Linux-x64-requires.json`, written
//! by `scripts/linux/make-portable.sh` from the `NEEDED` entries of the very
//! executable it packages (`readelf -d`). Listing every entry, not a hand-kept
//! list of new ones, means a library added later is covered without anyone
//! remembering to add it. The running app then asks the dynamic loader for each
//! name. Every library the running executable already links is loaded, so only
//! the new ones can miss.
//!
//! What this does not cover: an install that skips the release that first
//! carries this check, and a glibc symbol version newer than the machine's
//! (the loader also refuses that, and it is not a soname).

use serde::Deserialize;

/// The only file format this build reads. A newer one is refused, so the update
/// falls back to the full download rather than skipping a check it cannot read.
const SCHEMA: u32 = 1;

/// More entries than any real executable links. A file longer than this is not
/// one make-portable.sh wrote.
const MAX_LIBRARIES: usize = 512;

/// Longest soname accepted. Real ones are under 40 characters.
const MAX_NAME_LEN: usize = 128;

#[derive(Deserialize)]
struct RequiresFile {
    schema: u32,
    needed: Vec<String>,
}

/// Parse a requires file. Every name must be a bare soname: no path separator,
/// so the loader only ever searches its own system directories, and only the
/// characters sonames use.
pub fn parse_required_libraries(text: &str) -> Result<Vec<String>, String> {
    let file: RequiresFile = serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .map_err(|e| format!("the release library list could not be parsed: {e}"))?;
    if file.schema != SCHEMA {
        return Err(format!(
            "the release library list has format {}, this StemDeck reads {SCHEMA}",
            file.schema
        ));
    }
    if file.needed.len() > MAX_LIBRARIES {
        return Err("the release library list is too long".to_string());
    }
    if let Some(bad) = file.needed.iter().find(|n| !is_valid_soname(n)) {
        let shown: String = bad.chars().take(40).collect();
        return Err(format!(
            "the release library list names an invalid library: {shown:?}"
        ));
    }
    Ok(file.needed)
}

/// A bare shared-object name such as `libasound.so.2` or `ld-linux-x86-64.so.2`.
fn is_valid_soname(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_NAME_LEN
        && name.contains(".so")
        && name
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'))
}

/// The names `loadable` says are missing, in the file's order, without repeats.
pub fn missing_libraries(names: &[String], loadable: impl Fn(&str) -> bool) -> Vec<String> {
    let mut missing: Vec<String> = Vec::new();
    for name in names {
        if !missing.contains(name) && !loadable(name) {
            missing.push(name.clone());
        }
    }
    missing
}

/// Whether the dynamic loader finds and loads `name` on this machine, the same
/// search the new executable's start will make.
#[cfg(target_os = "linux")]
pub fn library_loadable(name: &str) -> bool {
    let Ok(c_name) = std::ffi::CString::new(name) else {
        return false;
    };
    // SAFETY: c_name is a valid NUL-terminated string that outlives the call;
    // a non-null handle is released straight away and never used otherwise.
    unsafe {
        let handle = libc::dlopen(c_name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
        if handle.is_null() {
            return false;
        }
        libc::dlclose(handle);
    }
    true
}

/// The reason line for the log, naming what is missing.
pub fn missing_reason(missing: &[String]) -> String {
    let verb = if missing.len() == 1 { "is" } else { "are" };
    format!(
        "this update needs {}, which {verb} not installed",
        missing.join(", ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_file_make_portable_writes() {
        let text = "{\"schema\":1,\"needed\":[\"libasound.so.2\",\"libc.so.6\",\"ld-linux-x86-64.so.2\",\"libwebkit2gtk-4.1.so.0\",\"libstdc++.so.6\"]}\n";
        assert_eq!(
            parse_required_libraries(text).unwrap(),
            vec![
                "libasound.so.2",
                "libc.so.6",
                "ld-linux-x86-64.so.2",
                "libwebkit2gtk-4.1.so.0",
                "libstdc++.so.6"
            ]
        );
    }

    #[test]
    fn accepts_a_leading_byte_order_mark_and_an_empty_list() {
        assert!(
            parse_required_libraries("\u{feff}{\"schema\":1,\"needed\":[]}")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn refuses_what_it_cannot_trust() {
        for text in [
            "",
            "<html>Not Found</html>",
            "{\"needed\":[\"libc.so.6\"]}",
            "{\"schema\":2,\"needed\":[\"libc.so.6\"]}",
            "{\"schema\":1,\"needed\":\"libc.so.6\"}",
            "{\"schema\":1,\"needed\":[\"/usr/lib/libevil.so\"]}",
            "{\"schema\":1,\"needed\":[\"../libevil.so.1\"]}",
            "{\"schema\":1,\"needed\":[\"libc\"]}",
            "{\"schema\":1,\"needed\":[\"\"]}",
            "{\"schema\":1,\"needed\":[\"lib c.so.6\"]}",
            "{\"schema\":1,\"needed\":[\".libhidden.so\"]}",
        ] {
            assert!(parse_required_libraries(text).is_err(), "accepted {text:?}");
        }
    }

    #[test]
    fn refuses_an_oversized_list_and_an_oversized_name() {
        let many: Vec<String> = (0..=MAX_LIBRARIES)
            .map(|i| format!("\"lib{i}.so.1\""))
            .collect();
        let text = format!("{{\"schema\":1,\"needed\":[{}]}}", many.join(","));
        assert!(parse_required_libraries(&text).is_err());
        let long = format!(
            "{{\"schema\":1,\"needed\":[\"lib{}.so.1\"]}}",
            "a".repeat(200)
        );
        assert!(parse_required_libraries(&long).is_err());
    }

    #[test]
    fn reports_only_the_missing_names_once_in_order() {
        let names: Vec<String> = ["libc.so.6", "libasound.so.2", "libx.so.1", "libasound.so.2"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let missing = missing_libraries(&names, |n| n == "libc.so.6");
        assert_eq!(missing, vec!["libasound.so.2", "libx.so.1"]);
        assert_eq!(
            missing_reason(&missing),
            "this update needs libasound.so.2, libx.so.1, which are not installed"
        );
        assert_eq!(
            missing_reason(&missing[..1]),
            "this update needs libasound.so.2, which is not installed"
        );
        assert!(missing_libraries(&names, |_| true).is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_loader_finds_libc_and_not_a_made_up_library() {
        assert!(library_loadable("libc.so.6"));
        assert!(!library_loadable("libstemdeck-does-not-exist.so.9"));
        assert!(!library_loadable("lib\0c.so.6"));
    }
}
