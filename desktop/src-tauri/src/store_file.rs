//! The desktop user-data store: `user-data.json` in the jobs folder (#403),
//! holding the library list, folders, per-song mixes and takes, and the
//! settings the page keeps there.
//!
//! tauri-plugin-store 2.4.3 saved it with `fs::write`, which truncates the
//! file and then writes it, so a crash or power loss during a save could leave
//! it empty or cut short. The plugin then opened an empty store without a word
//! and the next save wrote over the damaged file (#1023).
//!
//! Here a save writes `user-data.json.tmp`, puts it on the disk, moves the
//! current file to `user-data.json.bak`, and renames the new one into its
//! place. At every moment one complete copy is on the disk under one of the
//! three names. On open, only damage (a missing, empty or invalid file) falls
//! back to a copy; a damaged file is set aside as
//! `user-data.json.corrupt-<n>` rather than written over. A file that is
//! there but cannot be read right now (a lock, a sync client) is not damage:
//! the store stays closed, every command says so, and writes stay refused
//! until the page loads it again (`UserData`).
//!
//! No code here is compiled for one platform only: the platform differences
//! are `cfg!` branches every platform compiles. `fs::rename` replaces an
//! existing file on Windows, macOS and Linux alike.

use serde::Serialize;
use serde_json::{Map, Value};
use std::{
    fs, io,
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, PoisonError},
    thread,
    time::Duration,
};

/// The store's contents: one JSON value per key.
pub type Entries = Map<String, Value>;

/// The start of every error a command returns while the store cannot be
/// opened, or for a write it refused because of that. The page stops and
/// offers to load again on it (static/js/utils.js) rather than going on with
/// stand-ins for what it could not read.
pub const UNAVAILABLE: &str = "user-data-unavailable";

/// How many set-aside damaged files are kept.
const CORRUPT_KEPT: usize = 2;

/// The file a save writes before it renames it into place.
pub fn temp_path(path: &Path) -> PathBuf {
    with_suffix(path, ".tmp")
}

/// The copy of the file as it was before the last save.
pub fn backup_path(path: &Path) -> PathBuf {
    with_suffix(path, ".bak")
}

/// The file the first-run copy of the pre-#403 file writes before it renames
/// it into place (`copy_legacy_in`).
pub fn copying_path(path: &Path) -> PathBuf {
    with_suffix(path, ".copying")
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The damaged files set aside beside `path`, `<name>.corrupt-<n>`, in the
/// order they were set aside (`n` counts up). Err when the folder cannot be
/// listed; a missing folder holds none.
pub fn corrupt_copies(path: &Path) -> io::Result<Vec<(u64, PathBuf)>> {
    let prefix = format!("{}.corrupt-", file_name(path));
    let Some(dir) = path.parent() else {
        return Ok(Vec::new());
    };
    let listing = match fs::read_dir(dir) {
        Ok(listing) => listing,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let mut found = Vec::new();
    for entry in listing {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(n) = name.strip_prefix(&prefix).and_then(|n| n.parse().ok()) {
            found.push((n, entry.path()));
        }
    }
    found.sort();
    Ok(found)
}

/// Whether nothing of a store is at `path`: not the file, not a copy, not a
/// set-aside damaged one. Only then is it a first run, the one time the
/// pre-#403 file may be copied in. Anything that cannot be checked (a locked
/// file, a folder that cannot be listed) counts as there.
pub fn no_store_files(path: &Path) -> bool {
    let absent =
        |p: &Path| matches!(fs::symlink_metadata(p), Err(e) if e.kind() == io::ErrorKind::NotFound);
    absent(path)
        && absent(&temp_path(path))
        && absent(&backup_path(path))
        && corrupt_copies(path).is_ok_and(|found| found.is_empty())
}

/// Where the entries came from when the store was opened.
#[derive(Debug, PartialEq)]
pub enum Opened {
    /// The store file itself.
    Main,
    /// No store file and no copy: a first start, or one after a reset.
    Fresh,
    /// The store file was missing, empty or not valid JSON, and a copy was
    /// good.
    Recovered { from: PathBuf, problem: String },
    /// The store file was missing, empty or not valid JSON, and so was every
    /// copy there was.
    Lost { problem: String },
}

impl Opened {
    /// The line for the log, or None when there is nothing to say.
    pub fn warning(&self, path: &Path) -> Option<String> {
        match self {
            Opened::Main | Opened::Fresh => None,
            Opened::Recovered { from, problem } => Some(format!(
                "{} {problem}; restored the library list from {}",
                path.display(),
                from.display()
            )),
            Opened::Lost { problem } => Some(format!(
                "{} {problem}, and no copy of it could be read; \
                 starting with an empty library list",
                path.display()
            )),
        }
    }
}

/// What the page tells the person after an open that did not find the store
/// whole (#1169): the library list came back from the backup, one save older,
/// or started empty because the backup could not be read either. Before, only
/// logs/setup.log said so. `kept` is every damaged file this open set aside,
/// in full, so the person can send it in or repair it by hand.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub kind: NoticeKind,
    pub kept: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NoticeKind {
    /// Restored from `.bak`.
    Restored,
    /// Started empty: no copy could be read.
    Empty,
}

impl Notice {
    /// The notice for an open, or None when the person lost nothing: the store
    /// file itself, a first start, or a store recovered from a complete
    /// `.tmp`, which holds the newest save.
    fn for_open(path: &Path, opened: &Opened, kept: &[PathBuf]) -> Option<Notice> {
        let kind = match opened {
            Opened::Recovered { from, .. } if *from == backup_path(path) => NoticeKind::Restored,
            Opened::Lost { .. } => NoticeKind::Empty,
            _ => return None,
        };
        Some(Notice {
            kind,
            kept: kept
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
        })
    }
}

/// Why a file could not give a store.
enum Unreadable {
    Missing,
    Empty,
    Invalid(String),
    /// There, but not readable now. Not damage: never a reason to fall back.
    Io(io::Error),
}

impl Unreadable {
    fn describe(&self) -> String {
        match self {
            Unreadable::Missing => "is missing".to_string(),
            Unreadable::Empty => "is empty".to_string(),
            Unreadable::Invalid(e) => format!("is not valid JSON ({e})"),
            Unreadable::Io(e) => format!("could not be read ({e})"),
        }
    }
}

fn read_bytes(path: &Path) -> Result<Vec<u8>, Unreadable> {
    retrying(|| fs::read(path)).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            Unreadable::Missing
        } else {
            Unreadable::Io(e)
        }
    })
}

fn parse_entries(bytes: &[u8]) -> Result<Entries, Unreadable> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Err(Unreadable::Empty);
    }
    serde_json::from_slice(bytes).map_err(|e| Unreadable::Invalid(e.to_string()))
}

fn read_entries(path: &Path) -> Result<Entries, Unreadable> {
    parse_entries(&read_bytes(path)?)
}

/// Read the store at `path`, falling back to the copies only when the file is
/// damaged: missing, empty or not valid JSON. Err, with the reason, when the
/// file or a copy that is needed is there but cannot be read now; opening a
/// copy then could put older contents over newer ones.
///
/// A good `.tmp` is tried before the `.bak`: a save leaves one behind only
/// when it stopped after writing the new contents in full and before renaming
/// them into place, so it is newer than the backup. A `.tmp` cut short is not
/// valid JSON (the closing brace is the last byte written) and is passed over.
pub fn read_store(path: &Path) -> Result<(Entries, Opened), String> {
    let problem = match read_entries(path) {
        Ok(entries) => return Ok((entries, Opened::Main)),
        Err(Unreadable::Io(e)) => {
            return Err(format!("{} could not be read ({e})", path.display()));
        }
        Err(problem) => problem,
    };
    let mut damaged_copy = false;
    for copy in [temp_path(path), backup_path(path)] {
        match read_entries(&copy) {
            Ok(entries) => {
                let problem = problem.describe();
                return Ok((
                    entries,
                    Opened::Recovered {
                        from: copy,
                        problem,
                    },
                ));
            }
            Err(Unreadable::Missing) => {}
            Err(Unreadable::Io(e)) => {
                return Err(format!(
                    "{} {}, and {} could not be read ({e})",
                    path.display(),
                    problem.describe(),
                    copy.display()
                ));
            }
            Err(_) => damaged_copy = true,
        }
    }
    if matches!(problem, Unreadable::Missing) && !damaged_copy {
        return Ok((Entries::new(), Opened::Fresh));
    }
    let problem = problem.describe();
    Ok((Entries::new(), Opened::Lost { problem }))
}

/// The value of `key` as the next start would read the store at `path` from
/// the disk (`read_store`), whatever this process holds in memory. None when
/// it is not there, or nothing can be read: a start that cannot read the
/// store does not take anything from it either.
pub fn next_start_value(path: &Path, key: &str) -> Option<Value> {
    read_store(path)
        .ok()
        .and_then(|(entries, _)| entries.get(key).cloned())
}

/// Errors that clear by themselves: on Windows a virus scanner, the search
/// indexer or a sync client holding the file (ERROR_ACCESS_DENIED for one
/// opened without delete sharing, ERROR_SHARING_VIOLATION,
/// ERROR_LOCK_VIOLATION), elsewhere EBUSY. Windows reports a read-only file
/// with the same ERROR_ACCESS_DENIED, so that one is tried again too and
/// fails after the budget. A missing file, a read-only disk or a path through
/// a file never clear, and fail at once.
fn is_transient(e: &io::Error) -> bool {
    if cfg!(windows) {
        matches!(e.raw_os_error(), Some(5 | 32 | 33))
    } else {
        e.kind() == io::ErrorKind::ResourceBusy
    }
}

/// How often one file step is tried: 200 ms of pauses per step. A save has at
/// most four retried steps (write the .tmp, move the file to .bak, rename the
/// .tmp, put the file back), so its worst case is 0.8 s; it runs on the main
/// thread (see `no_command_that_can_run_long_holds_the_main_thread`).
const ATTEMPTS: u32 = 5;
const PAUSE: Duration = Duration::from_millis(50);

/// Run `op`, trying again while its error is transient.
fn retrying<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    let mut attempt = 1;
    loop {
        match op() {
            Err(e) if is_transient(&e) && attempt < ATTEMPTS => {
                attempt += 1;
                thread::sleep(PAUSE);
            }
            result => return result,
        }
    }
}

fn write_synced(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = retrying(|| fs::File::create(path))?;
    file.write_all(bytes)?;
    // On the disk before the rename, or a power loss could leave the new name
    // pointing at contents that never got there.
    file.sync_all()
}

fn sync_folder(dir: &Path) {
    // The renames are entries in the folder, and on Linux and macOS they reach
    // the disk only when the folder does. Windows cannot sync a folder through
    // std and NTFS journals the rename, so nothing is tried there.
    if cfg!(unix) {
        if let Ok(folder) = fs::File::open(dir) {
            let _ = folder.sync_all();
        }
    }
}

/// Write `bytes` to `path` so that a crash at any point leaves a complete
/// store on the disk: written to `.tmp` and synced first, then the current
/// file becomes `.bak` (when `keep_previous`) and `.tmp` is renamed into its
/// place.
///
/// `keep_previous` is false when the file at `path` is not a store this
/// process read or wrote, so a store opened from a copy never moves anything
/// over that copy, and a reset never keeps the library it clears.
///
/// When the final rename fails, the previous file is put back. If that fails
/// as well, the `.tmp` stays: it is the newest complete copy and the next
/// start reads it. The error then says so, since until that start there is no
/// `user-data.json`.
pub fn write_replacing(path: &Path, bytes: &[u8], keep_previous: bool) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other(format!("{} has no folder", path.display())))?;
    fs::create_dir_all(dir)?;
    let temp = temp_path(path);
    if let Err(e) = write_synced(&temp, bytes) {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    let backup = backup_path(path);
    let kept = keep_previous
        && match retrying(|| fs::rename(path, &backup)) {
            Ok(()) => true,
            Err(e) if e.kind() == io::ErrorKind::NotFound => false,
            Err(e) => {
                // The current file is untouched and still the store.
                remove_temp_beside_a_store(path, &temp);
                return Err(e);
            }
        };
    if let Err(e) = retrying(|| fs::rename(&temp, path)) {
        if kept {
            if let Err(back) = retrying(|| fs::rename(&backup, path)) {
                return Err(io::Error::new(
                    e.kind(),
                    format!(
                        "{e}; putting {} back as {} failed too ({back}), so the next start \
                         restores the library list from {}",
                        backup.display(),
                        path.display(),
                        temp.display()
                    ),
                ));
            }
        }
        remove_temp_beside_a_store(path, &temp);
        return Err(e);
    }
    sync_folder(dir);
    Ok(())
}

/// After a save that failed: the .tmp goes only when a complete store is at
/// `path`, the save that failed being all it holds then (#1168 review: a
/// reset on a locked file left one). With none there (the file missing after
/// an earlier failed save, or not readable), the .tmp is the newest complete
/// copy, which the next start reads, and stays.
fn remove_temp_beside_a_store(path: &Path, temp: &Path) {
    if read_entries(path).is_ok() {
        let _ = fs::remove_file(temp);
    }
}

/// Move `file`, a damaged store file or copy of the store at `path`, aside as
/// `<name>.corrupt-<n>`, `n` one above the highest already there, so no save
/// writes over what may still be repaired by hand. Only the newest
/// `CORRUPT_KEPT` are kept, by that number, so the one just set aside is never
/// the one removed, whatever the clock says. Returns the new name.
fn set_aside(path: &Path, file: &Path) -> io::Result<PathBuf> {
    let existing = corrupt_copies(path)?;
    let next = existing.last().map_or(1, |(n, _)| n + 1);
    let aside = with_suffix(path, &format!(".corrupt-{next}"));
    retrying(|| fs::rename(file, &aside))?;
    let surplus = (existing.len() + 1).saturating_sub(CORRUPT_KEPT);
    for (_, old) in existing.iter().take(surplus) {
        let _ = fs::remove_file(old);
    }
    Ok(aside)
}

/// Set `file` aside as damaged, logging where it went. Returns the new name.
fn set_aside_reported(path: &Path, file: &Path, report: impl Fn(&str)) -> Result<PathBuf, String> {
    let aside = set_aside(path, file).map_err(|e| {
        format!(
            "{} is damaged and could not be set aside ({e})",
            file.display()
        )
    })?;
    report(&format!(
        "{} could not be opened; kept it as {}",
        file.display(),
        aside.display()
    ));
    Ok(aside)
}

fn absent(p: &Path) -> bool {
    matches!(fs::symlink_metadata(p), Err(e) if e.kind() == io::ErrorKind::NotFound)
}

/// What a first-run copy of the pre-#403 file (`copy_legacy_in`) left when it
/// stopped before its rename (#1169). That file is only ever a copy of the
/// legacy file, which StemDeck never moves or deletes, so it is never the only
/// copy of anything. A complete one, in a folder that still holds no store
/// file, is put in place, as the copy would have been. Any other is removed:
/// one cut short is not a store (set aside as damaged, it would count as a
/// store file and stop every later first-run copy, and the list would open
/// empty while the legacy file is still on the disk), and a complete one
/// beside a store is a copy of a file the store replaced. Err when it cannot
/// be read or removed now.
fn finish_legacy_copy(path: &Path, report: impl Fn(&str)) -> Result<(), String> {
    let copying = copying_path(path);
    if absent(&copying) {
        return Ok(());
    }
    match read_entries(&copying) {
        Ok(_) if no_store_files(path) => {
            retrying(|| fs::rename(&copying, path))
                .map_err(|e| format!("{} could not be put in place ({e})", copying.display()))?;
            if let Some(dir) = path.parent() {
                sync_folder(dir);
            }
            report(&format!(
                "put {} in place: a first-run copy that stopped before its last step",
                copying.display()
            ));
        }
        Err(Unreadable::Io(e)) => {
            return Err(format!("{} could not be read ({e})", copying.display()));
        }
        _ => {
            match retrying(|| fs::remove_file(&copying)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => {
                    return Err(format!("{} could not be removed ({e})", copying.display()));
                }
                _ => {}
            }
            report(&format!(
                "removed {}: a first-run copy that was not put in place",
                copying.display()
            ));
        }
    }
    Ok(())
}

/// Whether this is a first run: no store file of any kind (`no_store_files`),
/// or nothing but a `.tmp` that is empty or not valid JSON. That `.tmp` is the
/// first save of an empty store cut short by a crash; it never held a library.
/// It is set aside (and logged), not left to stop every later first-run copy.
/// Err when that `.tmp` cannot be read or set aside now. (The first-run copy
/// itself writes `.copying`, not `.tmp`: `finish_legacy_copy`.)
fn first_run(path: &Path, report: impl Fn(&str)) -> Result<bool, String> {
    if no_store_files(path) {
        return Ok(true);
    }
    let temp = temp_path(path);
    let only_a_tmp = absent(path)
        && absent(&backup_path(path))
        && corrupt_copies(path).is_ok_and(|found| found.is_empty())
        && !absent(&temp);
    if !only_a_tmp {
        return Ok(false);
    }
    match read_entries(&temp) {
        Err(Unreadable::Empty | Unreadable::Invalid(_)) => {
            set_aside_reported(path, &temp, &report)?;
            Ok(true)
        }
        Err(Unreadable::Io(e)) => Err(format!("{} could not be read ({e})", temp.display())),
        // A complete .tmp is a store, and Missing is a race with nothing left.
        Ok(_) | Err(Unreadable::Missing) => Ok(false),
    }
}

/// The first-run copy of the pre-#403 file into `path`: written to
/// `.copying` and synced, then renamed into place, so a crash during the copy
/// leaves either no store or a complete one. Its own name, not the `.tmp` a
/// save writes, so what a crash leaves is known for a copy of a file still on
/// the disk, which the next start removes and copies again
/// (`finish_legacy_copy`), however many times it is stopped (#1169). A
/// `.tmp` cut short would be set aside as damaged, and once one is, the copy
/// is never tried again. A legacy file that is empty or not valid JSON is left
/// where it is and not copied: the store starts empty and the log says why.
/// Err when the legacy file is there but cannot be read now, so the first run
/// is not spent on an empty store.
fn copy_legacy_in(legacy: &Path, path: &Path, report: impl Fn(&str)) -> Result<(), String> {
    let checked = read_bytes(legacy).and_then(|bytes| parse_entries(&bytes).map(|_| bytes));
    let bytes = match checked {
        Ok(bytes) => bytes,
        Err(Unreadable::Io(e)) => {
            return Err(format!("{} could not be read ({e})", legacy.display()));
        }
        Err(problem) => {
            report(&format!(
                "did not copy the library list from {}: it {} (first run)",
                legacy.display(),
                problem.describe()
            ));
            return Ok(());
        }
    };
    // The bytes as they are, so the copy is the file exactly as it was.
    let copying = copying_path(path);
    let copied = path
        .parent()
        .ok_or_else(|| io::Error::other(format!("{} has no folder", path.display())))
        .and_then(|dir| {
            fs::create_dir_all(dir)?;
            write_synced(&copying, &bytes)?;
            // No store file is there (first_run), so nothing is replaced.
            retrying(|| fs::rename(&copying, path))?;
            sync_folder(dir);
            Ok(())
        });
    if let Err(e) = copied {
        let _ = fs::remove_file(&copying);
        return Err(format!("{} could not be copied in ({e})", legacy.display()));
    }
    report(&format!(
        "copied the library list from {} (first run)",
        legacy.display()
    ));
    Ok(())
}

/// One change to the store.
#[derive(Debug)]
pub enum Edit {
    Set(String, Value),
    Remove(String),
}

/// The store as it is open in this process. Its entries are always what the
/// file holds: a change reaches them only once it is saved (`commit`), so a
/// save that failed is never written later by another one.
pub struct OpenStore {
    path: PathBuf,
    entries: Entries,
    /// Whether the file at `path` is a store this process read or wrote, so a
    /// save may keep it as the backup. False after an open that recovered from
    /// the backup or started empty, until the first save replaces that file.
    main_good: bool,
    /// The last save error logged, so a save failing the same way again and
    /// again (a held file, a full disk) is logged once; cleared by a save that
    /// works.
    last_failure: Option<String>,
    /// What the page tells the person about this open (`Notice`), until
    /// `UserData` takes it.
    notice: Option<Notice>,
}

impl OpenStore {
    /// Open the store at `path`, passing what it did about damage to
    /// `report`. Err when the store cannot be opened now; nothing on the disk
    /// has changed then, and opening again later is safe.
    ///
    /// On a first run (`first_run`) the pre-#403 file at `legacy` is copied
    /// in first, and only then: never into a folder that holds a store file,
    /// so never over a store that is damaged, locked or open. What an earlier
    /// copy left when it was stopped is dealt with before that
    /// (`finish_legacy_copy`).
    ///
    /// A damaged file is set aside first, and so is a damaged `.bak`, which a
    /// later save would otherwise rename the store over. A store recovered
    /// from a complete `.tmp` is renamed into place at once, so the next save,
    /// which writes a new `.tmp`, can never truncate the only copy of it. An
    /// open from the `.bak` or to an empty store leaves a `Notice`.
    pub fn open(
        path: &Path,
        legacy: Option<&Path>,
        report: impl Fn(&str),
    ) -> Result<OpenStore, String> {
        finish_legacy_copy(path, &report)?;
        let first = first_run(path, &report)?;
        if let Some(legacy) = legacy {
            if first && legacy != path && legacy.is_file() {
                copy_legacy_in(legacy, path, &report)?;
            }
        }
        let (entries, opened) = read_store(path)?;
        let mut kept = Vec::new();
        if opened != Opened::Main && path.exists() {
            kept.push(set_aside_reported(path, path, &report)?);
        }
        if opened != Opened::Main {
            let backup = backup_path(path);
            if matches!(
                read_entries(&backup),
                Err(Unreadable::Empty | Unreadable::Invalid(_))
            ) {
                kept.push(set_aside_reported(path, &backup, &report)?);
            }
        }
        let notice = Notice::for_open(path, &opened, &kept);
        let mut main_good = opened == Opened::Main;
        if let Opened::Recovered { from, .. } = &opened {
            if *from == temp_path(path) {
                retrying(|| fs::rename(from, path))
                    .map_err(|e| format!("{} could not be put in place ({e})", from.display()))?;
                if let Some(dir) = path.parent() {
                    sync_folder(dir);
                }
                main_good = true;
            }
        }
        if let Some(warning) = opened.warning(path) {
            report(&warning);
        }
        Ok(OpenStore {
            path: path.to_path_buf(),
            entries,
            main_good,
            last_failure: None,
            notice,
        })
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        self.entries.get(key).cloned()
    }

    /// What the page tells the person about this open, once.
    pub fn take_notice(&mut self) -> Option<Notice> {
        self.notice.take()
    }

    /// Apply `edits` and save them in one write, or keep none of them: when
    /// the save fails the entries are put back as they were, so what the page
    /// was told failed is never written later by another save. Ok(false) when
    /// nothing changed (only removals of keys that are not there), and nothing
    /// is written. A failed save is passed to `report` once per distinct
    /// error.
    pub fn commit(&mut self, edits: Vec<Edit>, report: impl Fn(&str)) -> io::Result<bool> {
        let mut undo: Vec<(String, Option<Value>)> = Vec::new();
        for edit in edits {
            match edit {
                Edit::Set(key, value) => {
                    let before = self.entries.insert(key.clone(), value);
                    undo.push((key, before));
                }
                Edit::Remove(key) => {
                    if let Some(before) = self.entries.remove(&key) {
                        undo.push((key, Some(before)));
                    }
                }
            }
        }
        if undo.is_empty() {
            return Ok(false);
        }
        match self.save_entries(report) {
            Ok(()) => Ok(true),
            Err(e) => {
                // Last change first, so a key set twice in one batch ends up
                // as it was before the batch.
                for (key, before) in undo.into_iter().rev() {
                    match before {
                        Some(value) => self.entries.insert(key, value),
                        None => self.entries.remove(&key),
                    };
                }
                Err(e)
            }
        }
    }

    /// Write every entry to the file, through `write_replacing`, logging a
    /// failure once per distinct error.
    fn save_entries(&mut self, report: impl Fn(&str)) -> io::Result<()> {
        // Pretty, as tauri-plugin-store wrote it, so the file reads the same.
        let bytes = serde_json::to_vec_pretty(&self.entries).map_err(io::Error::other)?;
        self.write_logged(&bytes, self.main_good, report)
    }

    fn write_logged(
        &mut self,
        bytes: &[u8],
        keep_previous: bool,
        report: impl Fn(&str),
    ) -> io::Result<()> {
        match write_replacing(&self.path, bytes, keep_previous) {
            Ok(()) => {
                self.main_good = true;
                self.last_failure = None;
                Ok(())
            }
            Err(e) => {
                let line = format!("could not save {}: {e}", self.path.display());
                if self.last_failure.as_deref() != Some(line.as_str()) {
                    report(&line);
                    self.last_failure = Some(line);
                }
                Err(e)
            }
        }
    }

    /// Clear the store for a reset (Settings, "Reset app data") to `keep`:
    /// nothing, or the record of a crash report consent withdrawn (main.rs
    /// reset_withdrawing_consent). The copies go first and the new store is
    /// written in one save, without keeping the file it replaces, so at no
    /// point after a crash can the old library sit in a copy that a later
    /// start would restore. That one save is the only write (#1168 review):
    /// the backend's reset has often removed the store files already, and a
    /// save of the entries still in memory first would put the whole old
    /// library back on the disk.
    ///
    /// Err, with the store file and its entries as they were, when a copy
    /// could not be removed or the set-aside files could not be listed, or
    /// when the empty store could not be written (#1168). A reset that left
    /// any of them would bring the old library back on a later start, so it
    /// is not a reset: the page says it did not happen and offers it again.
    /// The copies already removed by then are copies only; the store file
    /// still holds the library.
    ///
    /// Worst case while Windows holds files: five removals (.bak, .tmp,
    /// .copying, two set-aside files) and a save of two steps (write the
    /// .tmp, rename it; nothing is kept), 200 ms each, so 1.4 s.
    /// reset_user_data runs it off the main thread.
    pub fn reset(&mut self, report: impl Fn(&str) + Copy, keep: Entries) -> io::Result<()> {
        let mut copies = vec![
            backup_path(&self.path),
            temp_path(&self.path),
            copying_path(&self.path),
        ];
        let found = corrupt_copies(&self.path).map_err(|e| {
            report(&format!(
                "reset: could not list the set-aside files ({e}); nothing was reset"
            ));
            e
        })?;
        copies.extend(found.into_iter().map(|(_, p)| p));
        for copy in copies {
            match retrying(|| fs::remove_file(&copy)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => {
                    report(&format!(
                        "reset: could not remove {} ({e}); it holds the library from before \
                         the reset, so nothing was reset",
                        copy.display()
                    ));
                    return Err(io::Error::new(
                        e.kind(),
                        format!("could not remove {} ({e})", copy.display()),
                    ));
                }
                _ => {}
            }
        }
        // Nothing kept: the file replaced is the library being cleared. The
        // entries change only once the new store is on the disk.
        let bytes = serde_json::to_vec_pretty(&keep).map_err(io::Error::other)?;
        self.write_logged(&bytes, false, report)?;
        self.entries = keep;
        Ok(())
    }
}

/// The user-data store, managed as Tauri state. Opened from disk on first
/// use, and again whenever its path changes, which is when the jobs folder
/// moves to a new location (#354), or after an open that could not read it.
///
/// The page loads its state from the store once, after `ready` (the
/// `store_ready` command). From the first time the store cannot be reached
/// until `ready` works again, every write is refused: the page may be holding
/// stand-ins for what it could not read, and those must never be saved over
/// the real records. `ready` is what the page calls when it loads again.
///
/// While the stems folder moves (`begin_move` to `end_move`, #1167), nothing
/// is written: the backend is moving the store's files, and a save to the old
/// folder after `user-data.json` left it would make a new one there, while the
/// moved one, which the next start reads, is a change older. Saves are held,
/// read back by `read`, and written in one save where the library is once the
/// move ends. The move can take minutes; a save never waits for it.
#[derive(Default)]
pub struct UserData {
    state: Mutex<State>,
}

/// Changes saved while the stems folder moves, by key: a value, or None for
/// a removal.
type Held = std::collections::BTreeMap<String, Option<Value>>;

#[derive(Default)]
struct State {
    open: Option<OpenStore>,
    /// Set when the store could not be reached; cleared by `ready`.
    blocked: bool,
    /// Some while the stems folder moves: the changes held until it ends.
    /// The store stays open where it was, whatever the place says by then.
    held: Option<Held>,
    /// What the page tells the person about the last open that did not find
    /// the store whole, until they close it (`notice_seen`). Kept here, not
    /// handed over once, so a page that loads again before then shows it
    /// again: the open is usually made before the page asks, by the launch
    /// reading the crash report consent.
    notice: Option<Notice>,
}

/// Where the store is: its path, or Err when the jobs folder cannot be
/// created (`documents_store_path` in main.rs), and the pre-#403 file a first
/// run copies in. A chosen jobs folder on a drive that is not connected is not
/// an Err: `current_jobs_dir` then falls back to the default folder (#354), and
/// the store opened is the one there.
pub struct Place {
    pub path: Result<PathBuf, String>,
    pub legacy: Option<PathBuf>,
}

impl UserData {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Run `f` on the store at `place`, holding it for the whole call so two
    /// saves never share the `.tmp` file (`open_in`).
    fn run<T>(
        &self,
        place: Place,
        report: impl Fn(&str),
        write: bool,
        f: impl FnOnce(&mut OpenStore) -> T,
    ) -> Result<T, String> {
        let mut state = self.state();
        Self::open_in(&mut state, place, report, write)?;
        match state.open.as_mut() {
            Some(store) => Ok(f(store)),
            None => Err(format!("{UNAVAILABLE}: not open")),
        }
    }

    /// Make sure the store at `place` is the one open in `state`. A store
    /// open at another path is closed first without a save: the library has
    /// moved, and writing to the old folder would leave a stale copy there.
    /// While the stems folder moves, the open store stays as it is (`held`).
    /// Err, starting with `UNAVAILABLE`, when the store cannot be reached now,
    /// which blocks every write until `ready`. With `write`, also Err while
    /// blocked.
    fn open_in(
        state: &mut State,
        place: Place,
        report: impl Fn(&str),
        write: bool,
    ) -> Result<(), String> {
        if write && state.blocked {
            return Err(format!(
                "{UNAVAILABLE}: not saved: the library list could not be read earlier, \
                 so it has to be loaded again first"
            ));
        }
        if state.held.is_some() && state.open.is_some() {
            return Ok(());
        }
        let path = match place.path {
            Ok(path) => path,
            Err(e) => {
                state.blocked = true;
                return Err(format!("{UNAVAILABLE}: {e}"));
            }
        };
        if state.open.as_ref().is_some_and(|store| store.path != path) {
            state.open = None;
        }
        if state.open.is_none() {
            match OpenStore::open(&path, place.legacy.as_deref(), &report) {
                Ok(mut store) => {
                    if let Some(notice) = store.take_notice() {
                        state.notice = Some(notice);
                    }
                    state.open = Some(store);
                }
                Err(e) => {
                    state.blocked = true;
                    let error = format!("{UNAVAILABLE}: {e}");
                    report(&error);
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    /// Read from the store, with the changes held during a stems move.
    pub fn read<T>(
        &self,
        place: Place,
        report: impl Fn(&str),
        f: impl FnOnce(&View) -> T,
    ) -> Result<T, String> {
        let mut state = self.state();
        Self::open_in(&mut state, place, report, false)?;
        let state = &*state;
        match state.open.as_ref() {
            Some(store) => Ok(f(&View {
                store,
                held: state.held.as_ref(),
            })),
            None => Err(format!("{UNAVAILABLE}: not open")),
        }
    }

    /// Apply `edits` in one save (`OpenStore::commit`); refused while
    /// blocked. Ok(false) when nothing changed and nothing was written.
    /// While the stems folder moves they are held instead (`end_move`).
    pub fn commit(
        &self,
        place: Place,
        report: impl Fn(&str) + Copy,
        edits: Vec<Edit>,
    ) -> Result<bool, String> {
        let mut state = self.state();
        Self::open_in(&mut state, place, report, true)?;
        let state = &mut *state;
        let Some(store) = state.open.as_mut() else {
            return Err(format!("{UNAVAILABLE}: not open"));
        };
        if let Some(held) = state.held.as_mut() {
            return Ok(hold(held, store, edits));
        }
        store
            .commit(edits, report)
            .map_err(|e| format!("could not save user-data.json: {e}"))
    }

    /// The store is about to move (#1167): from now until `end_move`, nothing
    /// is written and saves are held. The store is opened first, so what is
    /// held is held against it. The hold starts even when it cannot be opened
    /// (Err then, for the log): writes are refused while it is out of reach,
    /// and a page that loads again and opens it before `end_move` must still
    /// find them held. Err too when a hold is already on.
    pub fn begin_move(&self, place: Place, report: impl Fn(&str)) -> Result<(), String> {
        let mut state = self.state();
        if state.held.is_some() {
            return Err("the library list is already held for a move".to_string());
        }
        let opened = Self::open_in(&mut state, place, report, false);
        state.held = Some(Held::new());
        opened
    }

    /// Drop the hold without writing, and say how many keys it held: for a
    /// quit with a move still running, when where the library ends up is not
    /// known (main.rs, RunEvent::Exit).
    pub fn drop_hold(&self) -> usize {
        self.state().held.take().map_or(0, |held| held.len())
    }

    /// The move ended, however it ended: the changes held since `begin_move`
    /// are written in one save to the store at `place`, which is the new
    /// folder when the move saved it and the old one when it did not. Ok with
    /// how many keys were written; Ok(0) when there was no move or nothing
    /// was held. Err, logged with the count, when they could not be saved:
    /// the page then says so, and they are not kept to be written by a later
    /// save, as for any failed save.
    pub fn end_move(&self, place: Place, report: impl Fn(&str) + Copy) -> Result<usize, String> {
        let mut state = self.state();
        let Some(held) = state.held.take() else {
            return Ok(0);
        };
        if held.is_empty() {
            // The next command opens the store wherever the place says.
            return Ok(0);
        }
        let count = held.len();
        let edits = held
            .into_iter()
            .map(|(key, value)| match value {
                Some(value) => Edit::Set(key, value),
                None => Edit::Remove(key),
            })
            .collect();
        let saved = Self::open_in(&mut state, place, report, true).and_then(|()| {
            match state.open.as_mut() {
                Some(store) => store
                    .commit(edits, report)
                    .map_err(|e| format!("could not save user-data.json: {e}")),
                None => Err(format!("{UNAVAILABLE}: not open")),
            }
        });
        match saved {
            Ok(_) => Ok(count),
            Err(e) => {
                report(&format!(
                    "the changes made while the stems folder moved were not saved (keys: {count}): {e}"
                ));
                Err(e)
            }
        }
    }

    /// Open the store for a page that is loading, and lift the block on
    /// writes once it is open. Returns the notice the page shows (#1169),
    /// until `notice_seen`.
    pub fn ready(&self, place: Place, report: impl Fn(&str)) -> Result<Option<Notice>, String> {
        self.run(place, report, false, |_| ())?;
        let mut state = self.state();
        state.blocked = false;
        Ok(state.notice.clone())
    }

    /// The person closed the notice: a page that loads again does not show
    /// it again.
    pub fn notice_seen(&self) {
        self.state().notice = None;
    }

    /// Clear the store (Settings, "Reset app data") to `keep`, or Err with it
    /// as it was (`OpenStore::reset`). Not refused while blocked: nothing the
    /// page holds is written, and the page loads again right after. Refused
    /// while the stems folder moves, as every write is held then. A notice
    /// about an earlier open goes with the library it was about (#1169
    /// review): the files it names are gone.
    pub fn reset(
        &self,
        place: Place,
        report: impl Fn(&str) + Copy,
        keep: Entries,
    ) -> Result<(), String> {
        let mut state = self.state();
        if state.held.is_some() {
            return Err(
                "could not reset user-data.json: the stems folder is moving; \
                 reset once it has finished"
                    .to_string(),
            );
        }
        Self::open_in(&mut state, place, report, false)?;
        let reset = match state.open.as_mut() {
            Some(store) => store
                .reset(report, keep)
                .map_err(|e| format!("could not reset user-data.json: {e}")),
            None => Err(format!("{UNAVAILABLE}: not open")),
        };
        if reset.is_ok() {
            state.notice = None;
        }
        reset
    }
}

/// The store as `UserData::read` shows it: what is on the disk, with the
/// changes held during a stems move over it.
pub struct View<'a> {
    store: &'a OpenStore,
    held: Option<&'a Held>,
}

impl View<'_> {
    pub fn get(&self, key: &str) -> Option<Value> {
        match self.held.and_then(|held| held.get(key)) {
            Some(value) => value.clone(),
            None => self.store.get(key),
        }
    }
}

/// Hold `edits` while the stems folder moves, over what `store` holds.
/// Whether anything changed, as `OpenStore::commit` says it: a set always, a
/// removal only of a key that is there.
fn hold(held: &mut Held, store: &OpenStore, edits: Vec<Edit>) -> bool {
    let mut changed = false;
    for edit in edits {
        match edit {
            Edit::Set(key, value) => {
                held.insert(key, Some(value));
                changed = true;
            }
            Edit::Remove(key) => {
                let there = match held.get(&key) {
                    Some(value) => value.is_some(),
                    None => store.get(&key).is_some(),
                };
                if there {
                    held.insert(key, None);
                    changed = true;
                }
            }
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::time::Instant;

    /// Test stores live under the repo's git-ignored data/, never a library.
    fn scratch() -> tempfile::TempDir {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../data/store-tests");
        fs::create_dir_all(&root).expect("data/store-tests");
        tempfile::tempdir_in(root).expect("scratch folder")
    }

    fn read_json(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).expect("read")).expect("valid JSON")
    }

    /// Opens the store, keeping what it reported.
    fn open(path: &Path) -> (OpenStore, Vec<String>) {
        let reported = RefCell::new(Vec::new());
        let store = OpenStore::open(path, None, |line| {
            reported.borrow_mut().push(line.to_string())
        })
        .expect("opened");
        (store, reported.into_inner())
    }

    /// The set-aside damaged files, oldest first.
    fn aside(path: &Path) -> Vec<PathBuf> {
        corrupt_copies(path)
            .expect("listed")
            .into_iter()
            .map(|(_, p)| p)
            .collect()
    }

    fn place(path: &Path) -> Place {
        Place {
            path: Ok(path.to_path_buf()),
            legacy: None,
        }
    }

    fn mentions(reported: &[String], text: &str) -> bool {
        reported.iter().any(|line| line.contains(text))
    }

    /// Set `key` and save, as a command does.
    fn put(store: &mut OpenStore, key: &str, value: Value) {
        let saved = store.commit(vec![Edit::Set(key.into(), value)], |_| {});
        assert!(saved.expect("saved"), "a set is a change");
    }

    fn put_in(data: &UserData, path: &Path, key: &str, value: Value) -> Result<bool, String> {
        data.commit(place(path), |_| {}, vec![Edit::Set(key.into(), value)])
    }

    #[test]
    fn a_save_writes_the_store_and_keeps_the_previous_one() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let (mut store, reported) = open(&path);
        assert!(reported.is_empty(), "a first start is not a recovery");

        put(&mut store, "a", json!(1));
        assert_eq!(read_json(&path), json!({ "a": 1 }));
        assert!(
            !backup_path(&path).exists(),
            "nothing before the first save"
        );

        put(&mut store, "b", json!({ "voice": "split" }));
        assert_eq!(
            read_json(&path),
            json!({ "a": 1, "b": { "voice": "split" } })
        );
        assert_eq!(read_json(&backup_path(&path)), json!({ "a": 1 }));
        assert!(!temp_path(&path).exists(), "no .tmp left after a save");

        let (reopened, reported) = open(&path);
        assert!(reported.is_empty());
        assert_eq!(reopened.get("b"), Some(json!({ "voice": "split" })));
    }

    /// The crash #1023 is about: the store file cut short mid-write.
    #[test]
    fn a_truncated_store_with_a_good_backup_recovers_from_the_backup() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(backup_path(&path), r#"{"songs":["one","two"]}"#).unwrap();
        fs::write(&path, r#"{"songs":["one","tw"#).unwrap();

        let (mut store, reported) = open(&path);
        assert_eq!(store.get("songs"), Some(json!(["one", "two"])));
        assert!(mentions(&reported, "is not valid JSON"), "{reported:?}");
        assert!(mentions(&reported, "user-data.json.bak"), "{reported:?}");

        // The broken file is kept aside, not written over.
        let set_aside = aside(&path);
        assert_eq!(set_aside.len(), 1, "{set_aside:?}");
        assert_eq!(fs::read(&set_aside[0]).unwrap(), br#"{"songs":["one","tw"#);
        assert!(mentions(&reported, ".corrupt-"), "{reported:?}");

        // And never moved over the good backup.
        put(&mut store, "songs", json!(["one", "two", "three"]));
        assert_eq!(
            read_json(&path),
            json!({ "songs": ["one", "two", "three"] })
        );
        assert_eq!(
            read_json(&backup_path(&path)),
            json!({ "songs": ["one", "two"] })
        );
    }

    #[test]
    fn an_empty_store_recovers_from_the_backup() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(backup_path(&path), r#"{"a":1}"#).unwrap();
        fs::write(&path, "").unwrap();

        let (store, reported) = open(&path);
        assert_eq!(store.get("a"), Some(json!(1)));
        assert!(mentions(&reported, "is empty"), "{reported:?}");
    }

    /// A store file that is there but cannot be read now (here a folder in
    /// its place, which reads as an I/O error on every platform) is not
    /// damage: no fallback, nothing moved. Every write is refused from then on
    /// until `ready` works, even once the file can be read: the page may hold
    /// stand-ins for what it could not read.
    #[test]
    fn an_unreadable_store_blocks_writes_until_ready() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::create_dir(&path).unwrap();
        fs::write(backup_path(&path), r#"{"a":"old"}"#).unwrap();

        let reported = RefCell::new(Vec::new());
        let report = |line: &str| reported.borrow_mut().push(line.to_string());
        let data = UserData::default();
        let err = data.ready(place(&path), report).expect_err("unavailable");
        assert!(err.starts_with(UNAVAILABLE), "{err}");
        assert!(mentions(&reported.borrow(), UNAVAILABLE), "logged");
        assert!(path.is_dir(), "the file in place is untouched");
        assert!(aside(&path).is_empty(), "nothing set aside");
        assert_eq!(read_json(&backup_path(&path)), json!({ "a": "old" }));

        // Readable again, but the page has not loaded again: refused.
        fs::remove_dir(&path).unwrap();
        fs::write(&path, r#"{"a":"new"}"#).unwrap();
        let refused = data.commit(
            place(&path),
            report,
            vec![Edit::Set("a".into(), json!("stand-in"))],
        );
        assert!(refused.expect_err("blocked").starts_with(UNAVAILABLE));
        assert_eq!(read_json(&path), json!({ "a": "new" }), "nothing written");

        // A read works, and does not lift the block.
        let got = data
            .read(place(&path), report, |s| s.get("a"))
            .expect("read");
        assert_eq!(got, Some(json!("new")));
        assert!(data.commit(place(&path), report, Vec::new()).is_err());

        // The page loads again: writes work.
        data.ready(place(&path), report).expect("ready");
        data.commit(
            place(&path),
            report,
            vec![Edit::Set("a".into(), json!("newer"))],
        )
        .expect("saved");
        assert_eq!(read_json(&path), json!({ "a": "newer" }));
    }

    /// A jobs folder that cannot be created (documents_store_path's Err) is
    /// unavailable too, and blocks writes the same way. A chosen folder on a
    /// drive that is not connected is not this case: current_jobs_dir falls
    /// back to the default folder for it (#354).
    #[test]
    fn a_jobs_folder_that_cannot_be_created_is_unavailable_and_blocks_writes() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let data = UserData::default();
        let gone = Place {
            path: Err("failed to create E:\\StemDeck: the device is not ready".into()),
            legacy: None,
        };
        let err = data
            .read(gone, |_| {}, |s| s.get("a"))
            .expect_err("unavailable");
        assert!(err.starts_with(UNAVAILABLE), "{err}");
        assert!(put_in(&data, &path, "a", json!(1)).is_err(), "blocked");
        data.ready(place(&path), |_| {}).expect("ready");
        assert_eq!(put_in(&data, &path, "a", json!(1)), Ok(true));
    }

    /// The pre-#403 file is copied in on a first run only.
    #[test]
    fn the_legacy_file_is_copied_in_only_when_no_store_file_exists() {
        let dir = scratch();
        let legacy = dir.path().join("legacy.json");
        fs::write(&legacy, r#"{"from":"legacy"}"#).unwrap();
        let open_with_legacy =
            |path: &Path| OpenStore::open(path, Some(&legacy), |_| {}).expect("opened");

        // First run: copied.
        let first = dir.path().join("first").join("user-data.json");
        fs::create_dir_all(first.parent().unwrap()).unwrap();
        assert_eq!(open_with_legacy(&first).get("from"), Some(json!("legacy")));

        // A complete .tmp, a .bak or a set-aside file: not a first run,
        // never copied.
        for (name, contents) in [
            ("user-data.json.tmp", "{\"a\":1}"),
            ("user-data.json.bak", "{\"a\":1}"),
            ("user-data.json.corrupt-1", "{"),
        ] {
            let folder = dir.path().join(format!("{name}-{}", contents.len()));
            fs::create_dir_all(&folder).unwrap();
            fs::write(folder.join(name), contents).unwrap();
            let path = folder.join("user-data.json");
            let store = open_with_legacy(&path);
            assert_eq!(store.get("from"), None, "{name} {contents}");
        }

        // Nothing but a cut-short .tmp (#1023 review): a crash during the
        // first save, or during a first-run copy. It never held a library, so
        // it is set aside, logged, and the copy is made; before, it stopped
        // every later first-run copy and the library opened empty.
        for contents in ["", "{\"from\":\"leg"] {
            let path = dir
                .path()
                .join(format!("cut-{}", contents.len()))
                .join("user-data.json");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(temp_path(&path), contents).unwrap();
            let reported = RefCell::new(Vec::new());
            let store = OpenStore::open(&path, Some(&legacy), |line| {
                reported.borrow_mut().push(line.to_string())
            })
            .expect("opened");
            assert_eq!(store.get("from"), Some(json!("legacy")), "{contents:?}");
            let set_aside = aside(&path);
            assert_eq!(set_aside.len(), 1, "{set_aside:?}");
            assert_eq!(fs::read(&set_aside[0]).unwrap(), contents.as_bytes());
            assert!(
                mentions(&reported.borrow(), "user-data.json.tmp could not be opened"),
                "{:?}",
                reported.borrow()
            );
        }

        // All three damaged (the Lost state): never copied into the empty
        // store, which opens with the damaged file set aside.
        let lost = dir.path().join("lost").join("user-data.json");
        fs::create_dir_all(lost.parent().unwrap()).unwrap();
        fs::write(&lost, "{").unwrap();
        fs::write(temp_path(&lost), "{").unwrap();
        fs::write(backup_path(&lost), "").unwrap();
        let store = open_with_legacy(&lost);
        assert_eq!(store.get("from"), None);
        assert!(
            !lost.exists(),
            "the damaged file is set aside, not replaced"
        );
        assert!(!no_store_files(&lost));
    }

    /// The first-run copy is written as a save is: the store is the legacy
    /// file byte for byte and no .tmp is left. A damaged legacy file is not
    /// copied in (a cut-short copy would be set aside as damaged on the next
    /// start, and the legacy file never tried again); it stays where it is,
    /// the store starts empty, and the log says why.
    #[test]
    fn the_legacy_copy_is_whole_or_not_made() {
        let dir = scratch();
        let legacy = dir.path().join("legacy.json");
        let bytes = b"{\n  \"from\": \"legacy\"\n}";
        fs::write(&legacy, bytes).unwrap();
        let path = dir.path().join("good").join("user-data.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let reported = RefCell::new(Vec::new());
        let report = |line: &str| reported.borrow_mut().push(line.to_string());
        OpenStore::open(&path, Some(&legacy), report).expect("opened");
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(!temp_path(&path).exists());
        assert!(mentions(&reported.borrow(), "copied the library list"));

        for damaged in ["", "{\"from\":"] {
            fs::write(&legacy, damaged).unwrap();
            let path = dir
                .path()
                .join(format!("damaged-{}", damaged.len()))
                .join("user-data.json");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            reported.borrow_mut().clear();
            let store = OpenStore::open(&path, Some(&legacy), report).expect("opened");
            assert_eq!(store.get("from"), None, "{damaged:?}");
            assert!(no_store_files(&path), "nothing copied in: {damaged:?}");
            assert_eq!(
                fs::read(&legacy).unwrap(),
                damaged.as_bytes(),
                "left as it is"
            );
            assert!(
                mentions(&reported.borrow(), "did not copy the library list"),
                "{:?}",
                reported.borrow()
            );
        }
    }

    /// #1169: a crash during the first-run copy, then another during the
    /// retry. Each leaves a cut-short `.copying`, which the next start
    /// removes before it copies again, so nothing is ever set aside and the
    /// copy is made on the third start. Before, the copy wrote `.tmp`: the
    /// second cut-short one was set aside beside the first `.corrupt-1`, and
    /// from then on the list opened empty with the legacy file still there.
    #[test]
    fn a_first_run_copy_stopped_twice_is_made_on_the_next_start() {
        let dir = scratch();
        let legacy = dir.path().join("legacy.json");
        let bytes = b"{\"from\":\"legacy\"}";
        fs::write(&legacy, bytes).unwrap();
        let path = dir.path().join("jobs").join("user-data.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        // Start 1 is stopped during its copy. Start 2 clears what it left,
        // is still a first run, and is stopped during its copy too.
        fs::write(copying_path(&path), &bytes[..7]).unwrap();
        finish_legacy_copy(&path, |_| {}).expect("cleared");
        assert!(!copying_path(&path).exists());
        assert_eq!(first_run(&path, |_| {}), Ok(true));
        fs::write(copying_path(&path), &bytes[..7]).unwrap();
        assert!(no_store_files(&path), "a .copying is not a store file");
        // Start 3.
        let reported = RefCell::new(Vec::new());
        let mut store = OpenStore::open(&path, Some(&legacy), |line| {
            reported.borrow_mut().push(line.to_string())
        })
        .expect("opened");
        assert_eq!(store.get("from"), Some(json!("legacy")));
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(!copying_path(&path).exists());
        assert!(aside(&path).is_empty(), "nothing set aside");
        assert_eq!(store.take_notice(), None, "nothing lost, nothing to say");
        assert!(
            mentions(&reported.borrow(), "user-data.json.copying"),
            "{:?}",
            reported.borrow()
        );

        // A copy that was complete but not renamed is put in place, legacy
        // file or not.
        let path = dir.path().join("complete").join("user-data.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(copying_path(&path), bytes).unwrap();
        let store = OpenStore::open(&path, None, |_| {}).expect("opened");
        assert_eq!(store.get("from"), Some(json!("legacy")));
        assert!(!copying_path(&path).exists());

        // Beside a store, a .copying is a copy of a file the store replaced:
        // removed, the store untouched.
        let path = dir.path().join("beside").join("user-data.json");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"a":1}"#).unwrap();
        fs::write(copying_path(&path), bytes).unwrap();
        let store = OpenStore::open(&path, Some(&legacy), |_| {}).expect("opened");
        assert_eq!(store.get("a"), Some(json!(1)));
        assert_eq!(store.get("from"), None);
        assert!(!copying_path(&path).exists());
    }

    /// #1169: the page is told when the library came back from the backup or
    /// started empty, with every file set aside named in full, and not when
    /// nothing was lost.
    #[test]
    fn an_open_from_the_backup_or_to_an_empty_store_leaves_a_notice() {
        let dir = scratch();
        let restored = dir.path().join("restored").join("user-data.json");
        fs::create_dir_all(restored.parent().unwrap()).unwrap();
        fs::write(&restored, r#"{"a":"#).unwrap();
        fs::write(backup_path(&restored), r#"{"a":1}"#).unwrap();
        let (mut store, _) = open(&restored);
        let notice = store.take_notice().expect("a notice");
        assert_eq!(notice.kind, NoticeKind::Restored);
        assert_eq!(
            notice.kept,
            [aside(&restored)[0].to_string_lossy().into_owned()]
        );
        assert_eq!(store.take_notice(), None, "taken once");

        // The store missing, the backup good: restored, nothing set aside.
        let missing = dir.path().join("missing").join("user-data.json");
        fs::create_dir_all(missing.parent().unwrap()).unwrap();
        fs::write(backup_path(&missing), r#"{"a":1}"#).unwrap();
        let (mut store, _) = open(&missing);
        let notice = store.take_notice().expect("a notice");
        assert_eq!(notice.kind, NoticeKind::Restored);
        assert!(notice.kept.is_empty());

        // Both damaged: empty, both named.
        let lost = dir.path().join("lost").join("user-data.json");
        fs::create_dir_all(lost.parent().unwrap()).unwrap();
        fs::write(&lost, "{").unwrap();
        fs::write(backup_path(&lost), "").unwrap();
        let (mut store, _) = open(&lost);
        let notice = store.take_notice().expect("a notice");
        assert_eq!(notice.kind, NoticeKind::Empty);
        let named: Vec<String> = aside(&lost)
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert_eq!(notice.kept.len(), 2);
        assert!(notice.kept.iter().all(|k| named.contains(k)), "{notice:?}");

        // Nothing lost: the store itself, a first start, a complete .tmp.
        let fine = dir.path().join("fine").join("user-data.json");
        fs::create_dir_all(fine.parent().unwrap()).unwrap();
        assert_eq!(open(&fine).0.take_notice(), None);
        fs::write(&fine, r#"{"a":1}"#).unwrap();
        assert_eq!(open(&fine).0.take_notice(), None);
        let newest = dir.path().join("newest").join("user-data.json");
        fs::create_dir_all(newest.parent().unwrap()).unwrap();
        fs::write(temp_path(&newest), r#"{"a":2}"#).unwrap();
        fs::write(backup_path(&newest), r#"{"a":1}"#).unwrap();
        assert_eq!(open(&newest).0.take_notice(), None);
    }

    /// The notice reaches every page that loads, until the person closes it.
    #[test]
    fn ready_hands_the_notice_over_until_it_is_seen() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(&path, "").unwrap();
        fs::write(backup_path(&path), r#"{"a":1}"#).unwrap();
        let data = UserData::default();
        // The launch reads the store first, before the page asks.
        data.read(place(&path), |_| {}, |s| s.get("a"))
            .expect("read");
        for _ in 0..2 {
            let notice = data.ready(place(&path), |_| {}).expect("ready");
            assert_eq!(notice.map(|n| n.kind), Some(NoticeKind::Restored));
        }
        data.notice_seen();
        assert_eq!(data.ready(place(&path), |_| {}).expect("ready"), None);
    }

    /// #1169 review: a reset clears the notice with the library it was
    /// about, so the page that loads after it never names deleted files. A
    /// reset that failed leaves it, as the library is still there.
    #[test]
    fn a_reset_clears_the_notice_and_a_failed_one_keeps_it() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(&path, "").unwrap();
        fs::write(backup_path(&path), r#"{"a":1}"#).unwrap();
        let data = UserData::default();
        assert!(data.ready(place(&path), |_| {}).expect("ready").is_some());

        let blocker = with_suffix(&path, ".corrupt-9");
        fs::remove_file(&blocker).ok();
        fs::create_dir(&blocker).unwrap();
        assert!(data.reset(place(&path), |_| {}, Entries::new()).is_err());
        assert!(data.ready(place(&path), |_| {}).expect("ready").is_some());

        fs::remove_dir(&blocker).unwrap();
        data.reset(place(&path), |_| {}, Entries::new())
            .expect("reset");
        assert_eq!(data.ready(place(&path), |_| {}).expect("ready"), None);
    }

    /// #1169 review: the first-run copy writes `.copying`, never the `.tmp`
    /// a save writes, which a crash would leave to be set aside as damaged.
    /// A folder in the `.copying` place makes the copy fail; one in the
    /// `.tmp` place does not touch it, and leaves the `.tmp` place alone.
    #[test]
    fn the_first_run_copy_writes_copying_and_never_tmp() {
        let dir = scratch();
        let legacy = dir.path().join("legacy.json");
        fs::write(&legacy, r#"{"from":"legacy"}"#).unwrap();

        let path = dir.path().join("blocked").join("user-data.json");
        fs::create_dir_all(copying_path(&path)).unwrap();
        assert!(copy_legacy_in(&legacy, &path, |_| {}).is_err());
        assert!(!path.exists(), "nothing copied in");

        let path = dir.path().join("tmp-taken").join("user-data.json");
        fs::create_dir_all(temp_path(&path)).unwrap();
        copy_legacy_in(&legacy, &path, |_| {}).expect("copied");
        assert_eq!(read_json(&path), json!({ "from": "legacy" }));
        assert!(temp_path(&path).is_dir(), "the .tmp place was not used");
        assert!(!copying_path(&path).exists());
    }

    /// A store that cannot be opened when the move begins is held all the
    /// same: writes are refused while it is out of reach, and a page that
    /// opens it again before the move ends still has its saves held.
    #[test]
    fn a_move_that_begins_while_the_store_is_out_of_reach_still_holds() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let data = UserData::default();
        let gone = Place {
            path: Err("failed to create E:\\jobs: not ready".into()),
            legacy: None,
        };
        assert!(data.begin_move(gone, |_| {}).is_err());
        assert!(put_in(&data, &path, "a", json!(1)).is_err(), "blocked");
        data.ready(place(&path), |_| {}).expect("ready");
        assert_eq!(put_in(&data, &path, "a", json!(1)), Ok(true));
        assert!(!path.exists(), "held, not written");
        assert_eq!(data.end_move(place(&path), |_| {}), Ok(1));
        assert_eq!(read_json(&path), json!({ "a": 1 }));
    }

    #[test]
    fn a_removal_is_saved_and_one_of_a_missing_key_writes_nothing() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let (mut store, _) = open(&path);
        put(&mut store, "a", json!(1));
        let removed = store.commit(vec![Edit::Remove("a".into())], |_| {});
        assert!(removed.expect("saved"), "a removal is saved");
        assert_eq!(read_json(&path), json!({}));
        assert_eq!(read_json(&backup_path(&path)), json!({ "a": 1 }));
        let again = store.commit(vec![Edit::Remove("a".into())], |_| {});
        assert!(!again.expect("nothing to do"), "nothing removed");
        assert_eq!(
            read_json(&backup_path(&path)),
            json!({ "a": 1 }),
            "no save, so .bak is still the one before"
        );
    }

    /// The review finding on #1023: a change whose save failed stayed in the
    /// entries and the next save wrote it. Now none of it is kept, a key set
    /// twice in one batch included, and the failure is logged once.
    #[test]
    fn a_failed_commit_keeps_none_of_its_edits() {
        let dir = scratch();
        let folder = dir.path().join("jobs");
        fs::create_dir(&folder).unwrap();
        let path = folder.join("user-data.json");
        let (mut store, _) = open(&path);
        put(&mut store, "a", json!(1));
        put(&mut store, "gone", json!("still here"));

        // A file where the folder was: every save fails. Swapped after the
        // open, as reading through a file is ENOTDIR on Linux and macOS.
        fs::remove_file(&path).unwrap();
        fs::remove_file(backup_path(&path)).unwrap();
        fs::remove_dir(&folder).unwrap();
        fs::write(&folder, "not a folder").unwrap();
        let reported = RefCell::new(Vec::new());
        let report = |line: &str| reported.borrow_mut().push(line.to_string());
        for _ in 0..2 {
            let failed = store.commit(
                vec![
                    Edit::Set("a".into(), json!(2)),
                    Edit::Set("new".into(), json!(true)),
                    Edit::Set("a".into(), json!(3)),
                    Edit::Remove("gone".into()),
                ],
                report,
            );
            assert!(failed.is_err());
        }
        assert_eq!(store.get("a"), Some(json!(1)));
        assert_eq!(store.get("new"), None);
        assert_eq!(store.get("gone"), Some(json!("still here")));
        assert_eq!(reported.borrow().len(), 1, "{:?}", reported.borrow());
        assert!(mentions(&reported.borrow(), "could not save"));

        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        put(&mut store, "b", json!(4));
        assert_eq!(
            read_json(&path),
            json!({ "a": 1, "gone": "still here", "b": 4 })
        );
    }

    /// The first-run check looks at whether a store file is there, never
    /// whether it reads: a .tmp that is locked (here one that cannot be read
    /// as a file at all) still stops the legacy copy. So does a folder that
    /// cannot be listed for set-aside files.
    #[test]
    fn a_store_file_that_cannot_be_read_still_blocks_the_legacy_copy() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::create_dir(temp_path(&path)).unwrap();
        assert!(read_entries(&temp_path(&path)).is_err(), "unreadable");
        assert!(!no_store_files(&path));

        let blocker = dir.path().join("not-a-folder");
        fs::write(&blocker, "x").unwrap();
        assert!(!no_store_files(&blocker.join("user-data.json")));
    }

    /// A stop between the two renames: no store file, the new contents
    /// complete in .tmp, the previous ones in .bak. The .tmp goes into place
    /// at once, so a second stop during the next save still leaves it.
    #[test]
    fn a_complete_tmp_is_put_in_place_before_the_next_save() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(backup_path(&path), r#"{"a":1}"#).unwrap();
        fs::write(temp_path(&path), r#"{"a":2}"#).unwrap();

        let (_store, reported) = open(&path);
        assert!(mentions(&reported, "is missing"), "{reported:?}");
        assert!(mentions(&reported, "user-data.json.tmp"), "{reported:?}");
        assert_eq!(read_json(&path), json!({ "a": 2 }), "in place at once");
        assert!(!temp_path(&path).exists());
        assert_eq!(read_json(&backup_path(&path)), json!({ "a": 1 }), "kept");

        // A second stop, while the next save writes its .tmp.
        fs::write(temp_path(&path), r#"{"a":"#).unwrap();
        let (store, reported) = open(&path);
        assert!(reported.is_empty(), "{reported:?}");
        assert_eq!(store.get("a"), Some(json!(2)));
    }

    /// A stop while the .tmp was being written: the store file is untouched
    /// and wins, and the next save leaves no .tmp behind.
    #[test]
    fn a_tmp_beside_a_good_store_is_ignored_and_cleared_by_the_next_save() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(&path, r#"{"a":1}"#).unwrap();
        fs::write(temp_path(&path), r#"{"a":"#).unwrap();

        let (mut store, reported) = open(&path);
        assert!(reported.is_empty(), "{reported:?}");
        assert_eq!(store.get("a"), Some(json!(1)));
        put(&mut store, "a", json!(1));
        assert!(!temp_path(&path).exists());
        assert_eq!(read_json(&backup_path(&path)), json!({ "a": 1 }));
    }

    #[test]
    fn a_cut_short_tmp_is_passed_over_for_the_backup() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(backup_path(&path), r#"{"a":1}"#).unwrap();
        fs::write(temp_path(&path), r#"{"a":"#).unwrap();

        let (store, _) = open(&path);
        assert_eq!(store.get("a"), Some(json!(1)));
    }

    #[test]
    fn a_broken_store_and_backup_start_empty_and_say_so() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(&path, r#"{"a":"#).unwrap();
        fs::write(backup_path(&path), "").unwrap();

        let (mut store, reported) = open(&path);
        assert_eq!(store.entries, Entries::new());
        assert!(
            mentions(&reported, "starting with an empty library list"),
            "{reported:?}"
        );
        // The broken file and the broken .bak are both kept, so no save
        // renames the store over the damaged .bak (#1023 review).
        let kept: Vec<Vec<u8>> = aside(&path).iter().map(|p| fs::read(p).unwrap()).collect();
        assert_eq!(kept, [br#"{"a":"#.to_vec(), Vec::new()], "{kept:?}");
        assert!(!backup_path(&path).exists());

        put(&mut store, "a", json!(1));
        put(&mut store, "a", json!(2));
        assert_eq!(read_json(&path), json!({ "a": 2 }));
        assert_eq!(read_json(&backup_path(&path)), json!({ "a": 1 }));
        assert_eq!(aside(&path).len(), 2, "nothing set aside was replaced");
    }

    /// A damaged .bak beside a store recovered from a complete .tmp is set
    /// aside as well.
    #[test]
    fn a_damaged_backup_is_set_aside_when_the_store_is_recovered() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(temp_path(&path), r#"{"a":2}"#).unwrap();
        fs::write(backup_path(&path), "{").unwrap();
        let (mut store, reported) = open(&path);
        assert_eq!(store.get("a"), Some(json!(2)));
        assert!(
            mentions(&reported, "user-data.json.bak could not be opened"),
            "{reported:?}"
        );
        assert!(!backup_path(&path).exists());
        put(&mut store, "a", json!(3));
        assert_eq!(read_json(&backup_path(&path)), json!({ "a": 2 }));
        let kept: Vec<Vec<u8>> = aside(&path).iter().map(|p| fs::read(p).unwrap()).collect();
        assert_eq!(kept, [b"{".to_vec()]);
    }

    /// Numbered one above the highest already there, and pruned by that
    /// number, so the file just set aside is always kept.
    #[test]
    fn only_the_two_newest_damaged_files_are_kept() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        for n in [3, 100, 7] {
            fs::write(with_suffix(&path, &format!(".corrupt-{n}")), "x").unwrap();
        }
        fs::write(&path, "{").unwrap();
        let _ = open(&path);
        let kept: Vec<String> = aside(&path).iter().map(|p| file_name(p)).collect();
        assert_eq!(
            kept,
            ["user-data.json.corrupt-100", "user-data.json.corrupt-101"]
        );
        assert_eq!(fs::read(with_suffix(&path, ".corrupt-101")).unwrap(), b"{");
    }

    #[test]
    fn a_json_value_that_is_not_an_object_is_not_a_store() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(&path, "[]").unwrap();
        let (_, reported) = open(&path);
        assert!(mentions(&reported, "is not valid JSON"), "{reported:?}");
    }

    #[test]
    fn a_missing_store_with_no_copies_is_a_fresh_start() {
        let dir = scratch();
        let (entries, opened) = read_store(&dir.path().join("user-data.json")).unwrap();
        assert_eq!(opened, Opened::Fresh);
        assert!(entries.is_empty());
    }

    /// A reset leaves no copy of the library it cleared, at any step.
    #[test]
    fn a_reset_removes_every_copy_and_keeps_none_of_the_old_library() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let (mut store, _) = open(&path);
        put(&mut store, "songs", json!(["one"]));
        put(&mut store, "songs", json!(["one"]));
        fs::write(temp_path(&path), "{").unwrap();
        fs::write(with_suffix(&path, ".corrupt-100"), "{").unwrap();
        assert!(backup_path(&path).exists());

        let reported = RefCell::new(Vec::new());
        store
            .reset(
                |line| reported.borrow_mut().push(line.to_string()),
                Entries::new(),
            )
            .expect("reset");
        assert!(reported.borrow().is_empty(), "{:?}", reported.borrow());
        assert_eq!(read_json(&path), json!({}));
        assert!(!backup_path(&path).exists(), "the old library is not kept");
        assert!(!temp_path(&path).exists());
        assert!(aside(&path).is_empty());
    }

    /// #1168: a copy the reset could not remove (here a folder in place of
    /// the .bak, which no file removal takes on any platform) holds the old
    /// library, so the reset fails whole: the store file and the entries are
    /// as they were, and the empty store is never written.
    /// Seen in a real run (#1168 review): a reset on a locked user-data.json
    /// left its 2-byte .tmp beside the store until the next save. A save that
    /// fails takes its .tmp away when a complete store is in place, and only
    /// then (#1168 review, a regression): with none there, after an earlier
    /// failed save took the file away, the .tmp is the newest complete copy
    /// and stays for the next start.
    #[test]
    fn a_failed_save_removes_its_tmp_only_beside_a_complete_store() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let temp = temp_path(&path);

        fs::write(&path, r#"{"a":1}"#).unwrap();
        fs::write(&temp, "{}").unwrap();
        remove_temp_beside_a_store(&path, &temp);
        assert!(!temp.exists(), "beside a complete store it goes");

        fs::remove_file(&path).unwrap();
        fs::write(&temp, r#"{"a":2}"#).unwrap();
        remove_temp_beside_a_store(&path, &temp);
        assert_eq!(
            read_json(&temp),
            json!({ "a": 2 }),
            "with none there it stays"
        );

        fs::write(&path, r#"{"a":"#).unwrap();
        remove_temp_beside_a_store(&path, &temp);
        assert!(temp.exists(), "beside a damaged one it stays");
    }

    /// Two failed saves in a row with no complete store in place, the second
    /// reaching the last rename with nothing kept as .bak (the branch a save
    /// takes when an earlier failed one left no file to move aside). Here a
    /// folder stands in that place, which no rename of a file replaces on any
    /// platform. Each save leaves its .tmp, the second the newest, which the
    /// next start reads; the .bak is never touched.
    #[test]
    fn two_failed_saves_in_a_row_keep_the_newest_tmp() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::create_dir(&path).unwrap();
        fs::write(backup_path(&path), r#"{"a":0}"#).unwrap();
        for n in 1..=2 {
            let bytes = format!(r#"{{"a":{n}}}"#);
            assert!(write_replacing(&path, bytes.as_bytes(), false).is_err());
            assert_eq!(read_json(&temp_path(&path)), json!({ "a": n }), "save {n}");
        }
        assert_eq!(
            read_json(&backup_path(&path)),
            json!({ "a": 0 }),
            "untouched"
        );
    }

    /// A complete store that another program holds open for reading only
    /// (Windows: shared for reading, not for delete), so the rename onto it
    /// fails while it can still be read: the .tmp of the failed save goes.
    /// A store held so that it cannot even be read is not known to be
    /// complete, and keeps the .tmp beside it.
    #[cfg(windows)]
    #[test]
    fn a_save_on_a_held_store_leaves_no_tmp() {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(&path, r#"{"a":1}"#).unwrap();
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(&path)
            .unwrap();
        assert!(write_replacing(&path, b"{}", false).is_err());
        drop(held);
        assert!(!temp_path(&path).exists(), "no .tmp left");
        assert_eq!(read_json(&path), json!({ "a": 1 }), "the store untouched");
    }

    #[test]
    fn a_reset_that_cannot_remove_a_copy_fails_and_clears_nothing() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let (mut store, _) = open(&path);
        put(&mut store, "songs", json!(["one"]));
        fs::create_dir(backup_path(&path)).unwrap();
        fs::write(temp_path(&path), "{").unwrap();

        let reported = RefCell::new(Vec::new());
        let failed = store.reset(
            |line| reported.borrow_mut().push(line.to_string()),
            Entries::new(),
        );
        assert!(failed.is_err());
        assert!(
            mentions(&reported.borrow(), "nothing was reset"),
            "{:?}",
            reported.borrow()
        );
        assert_eq!(read_json(&path), json!({ "songs": ["one"] }));
        assert_eq!(store.get("songs"), Some(json!(["one"])));

        // Once the copy can go, the reset works.
        fs::remove_dir(backup_path(&path)).unwrap();
        store.reset(|_| {}, Entries::new()).expect("reset");
        assert_eq!(read_json(&path), json!({}));
        assert_eq!(store.get("songs"), None);
        assert!(!temp_path(&path).exists());
    }

    #[test]
    fn transient_errors_are_the_only_ones_tried_again() {
        let raw = io::Error::from_raw_os_error;
        if cfg!(windows) {
            assert!(is_transient(&raw(32)), "sharing violation");
            assert!(is_transient(&raw(33)), "lock violation");
            assert!(is_transient(&raw(5)), "access denied");
            assert!(!is_transient(&raw(2)), "file not found");
            assert!(!is_transient(&raw(3)), "path not found");
            assert!(!is_transient(&raw(19)), "write protected");
        } else {
            // The same numbers on Linux and macOS.
            assert!(is_transient(&raw(16)), "EBUSY");
            assert!(!is_transient(&raw(2)), "ENOENT");
            assert!(!is_transient(&raw(20)), "ENOTDIR");
            assert!(!is_transient(&raw(30)), "EROFS");
            assert!(!is_transient(&raw(13)), "EACCES");
        }
        let calls = std::cell::Cell::new(0);
        let started = Instant::now();
        let result: io::Result<()> = retrying(|| {
            calls.set(calls.get() + 1);
            Err(io::Error::from(io::ErrorKind::NotFound))
        });
        assert!(result.is_err());
        assert_eq!(calls.get(), 1, "a missing file is not tried again");
        assert!(started.elapsed() < PAUSE);
    }

    #[test]
    fn user_data_opens_again_when_the_path_changes() {
        let dir = scratch();
        let first = dir.path().join("one").join("user-data.json");
        let second = dir.path().join("two").join("user-data.json");
        fs::create_dir_all(second.parent().unwrap()).unwrap();
        fs::write(&second, r#"{"where":"two"}"#).unwrap();

        let data = UserData::default();
        put_in(&data, &first, "where", json!("one")).expect("saved");
        let seen = data
            .read(place(&second), |_| {}, |s| s.get("where"))
            .expect("open");
        assert_eq!(seen, Some(json!("two")));
        assert_eq!(read_json(&first), json!({ "where": "one" }));
    }

    /// #1167: while the stems folder moves, saves are held, not written to
    /// the folder the backend is moving the store out of. They read back,
    /// and once the move ends they are written in one save where the library
    /// is, the new folder, even though the store was open in the old one.
    #[test]
    fn saves_during_a_stems_move_are_held_and_written_where_the_library_went() {
        let dir = scratch();
        let old = dir.path().join("old").join("user-data.json");
        let new = dir.path().join("new").join("user-data.json");
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        fs::create_dir_all(new.parent().unwrap()).unwrap();
        let data = UserData::default();
        data.commit(
            place(&old),
            |_| {},
            vec![
                Edit::Set("a".into(), json!(1)),
                Edit::Set("gone".into(), json!("x")),
            ],
        )
        .expect("saved");

        data.begin_move(place(&old), |_| {}).expect("moving");
        assert!(
            data.begin_move(place(&old), |_| {}).is_err(),
            "one move at a time"
        );
        let changed = data.commit(
            place(&old),
            |_| {},
            vec![
                Edit::Set("a".into(), json!(2)),
                Edit::Remove("gone".into()),
                Edit::Set("new".into(), json!(true)),
            ],
        );
        assert_eq!(changed, Ok(true));
        let nothing = data.commit(place(&old), |_| {}, vec![Edit::Remove("gone".into())]);
        assert_eq!(nothing, Ok(false), "removed already");
        assert_eq!(
            read_json(&old),
            json!({ "a": 1, "gone": "x" }),
            "nothing written"
        );
        let seen = data
            .read(
                place(&old),
                |_| {},
                |s| (s.get("a"), s.get("gone"), s.get("new")),
            )
            .expect("read");
        assert_eq!(seen, (Some(json!(2)), None, Some(json!(true))));

        // The backend moves the store, then saves the new folder as the
        // place; a save after that is held too, and nothing reaches either
        // folder.
        fs::rename(&old, &new).unwrap();
        let after = data.commit(place(&new), |_| {}, vec![Edit::Set("b".into(), json!(3))]);
        assert_eq!(after, Ok(true));
        assert!(
            !old.exists(),
            "no user-data.json made again in the old folder"
        );
        assert_eq!(read_json(&new), json!({ "a": 1, "gone": "x" }));
        assert!(
            data.reset(place(&new), |_| {}, Entries::new()).is_err(),
            "no reset while moving"
        );

        assert_eq!(data.end_move(place(&new), |_| {}), Ok(4));
        assert_eq!(read_json(&new), json!({ "a": 2, "new": true, "b": 3 }));
        assert!(!old.exists());
        assert_eq!(data.end_move(place(&new), |_| {}), Ok(0), "ended once");
        data.commit(place(&new), |_| {}, vec![Edit::Set("c".into(), json!(4))])
            .expect("saved");
        assert_eq!(read_json(&new)["c"], json!(4), "saves go on as before");
    }

    /// A move that failed leaves the place where it was: the held saves go
    /// to the old folder. One that cannot be saved is logged with how many
    /// changes it lost and is not kept for a later save.
    #[test]
    fn held_saves_go_to_the_old_folder_after_a_failed_move_or_are_reported() {
        let dir = scratch();
        let folder = dir.path().join("jobs");
        fs::create_dir(&folder).unwrap();
        let path = folder.join("user-data.json");
        let data = UserData::default();
        put_in(&data, &path, "a", json!(1)).expect("saved");

        data.begin_move(place(&path), |_| {}).expect("moving");
        put_in(&data, &path, "a", json!(2)).expect("held");
        assert_eq!(data.end_move(place(&path), |_| {}), Ok(1));
        assert_eq!(read_json(&path), json!({ "a": 2 }));

        data.begin_move(place(&path), |_| {}).expect("moving");
        put_in(&data, &path, "a", json!(3)).expect("held");
        // A file where the folder was: the save fails.
        fs::remove_file(&path).unwrap();
        fs::remove_file(backup_path(&path)).unwrap();
        fs::remove_dir(&folder).unwrap();
        fs::write(&folder, "not a folder").unwrap();
        let reported = RefCell::new(Vec::new());
        let report = |line: &str| reported.borrow_mut().push(line.to_string());
        assert!(data.end_move(place(&path), report).is_err());
        assert!(
            mentions(&reported.borrow(), "moved were not saved (keys: 1)"),
            "{:?}",
            reported.borrow()
        );
        fs::remove_file(&folder).unwrap();
        fs::create_dir(&folder).unwrap();
        put_in(&data, &path, "b", json!(4)).expect("saved");
        assert_eq!(
            read_json(&path),
            json!({ "a": 2, "b": 4 }),
            "3 was not kept"
        );
    }

    /// What the fixture below holds: the keys and kinds of value the page
    /// keeps, `stemdeck.folders` in its real `{ v, folders, tracks }` shape.
    fn plugin_store_entries() -> HashMap<String, Value> {
        serde_json::from_str(include_str!(
            "../tests/fixtures/user-data-plugin-2.4.3.input.json"
        ))
        .unwrap()
    }

    // tests/fixtures/user-data-plugin-2.4.3.json holds the bytes the real
    // tauri-plugin-store 2.4.3 wrote for those entries: captured once by
    // calling its `Store::save` on a mock Tauri app (tauri's `test` feature),
    // in a scratch worktree of the shell before this change. Not regenerated
    // here, which no longer depends on the plugin.

    /// A store an existing install saved with the plugin opens as it is.
    #[test]
    fn a_store_the_plugin_saved_opens_as_it_is() {
        let fixture = include_bytes!("../tests/fixtures/user-data-plugin-2.4.3.json");
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        fs::write(&path, fixture).unwrap();
        let (store, reported) = open(&path);
        assert!(reported.is_empty(), "{reported:?}");
        let expected: Entries = plugin_store_entries().into_iter().collect();
        assert_eq!(store.entries, expected);
    }

    /// What this saves, the plugin's reader (`from_slice` into a HashMap, as
    /// 0.20 runs it) reads back whole, so a downgrade keeps the library.
    #[test]
    fn what_a_save_writes_the_plugin_reads() {
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let (mut store, _) = open(&path);
        let edits = plugin_store_entries()
            .into_iter()
            .map(|(key, value)| Edit::Set(key, value))
            .collect();
        store.commit(edits, |_| {}).expect("saved");
        let read: HashMap<String, Value> = serde_json::from_slice(&fs::read(&path).unwrap())
            .expect("the plugin's reader accepts it");
        assert_eq!(read, plugin_store_entries());
    }

    /// A store about the size of a 300-song library with every song's mixes:
    /// 9 MB, as measured for #996.
    fn nine_megabytes() -> Entries {
        let mut store = Entries::new();
        for song in 0..300 {
            let lanes: Vec<Value> = (0..98)
                .map(|lane| {
                    json!({
                        "stem": format!("stem-{lane}"),
                        "gain": 0.75, "pan": -0.25, "mute": false, "solo": false,
                        "eq": [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7],
                        "label": "a lane label of an ordinary length",
                    })
                })
                .collect();
            store.insert(
                format!("stemdeck:mix:{song:032x}"),
                json!({ "lanes": lanes }),
            );
        }
        store
    }

    /// Where the crash helper saves, and how: "atomic" through
    /// `write_replacing`, "in-place" as tauri-plugin-store 2.4.3 did.
    const CRASH_DIR: &str = "STEMDECK_STORE_CRASH_DIR";
    const CRASH_MODE: &str = "STEMDECK_STORE_CRASH_MODE";

    /// Not a test: the child process `kill_mid_save` starts and kills. Writes
    /// a 9 MB store forever, the two versions `crash_versions` made, in turn.
    /// They are serialized up front, so nearly all of the time, and so nearly
    /// every kill, falls in the write itself.
    #[test]
    #[ignore]
    fn crash_helper_saves_until_killed() {
        let (Ok(dir), Ok(mode)) = (std::env::var(CRASH_DIR), std::env::var(CRASH_MODE)) else {
            return;
        };
        let dir = Path::new(&dir);
        let path = dir.join("user-data.json");
        let versions: Vec<Vec<u8>> = (0..2)
            .map(|n| fs::read(dir.join(format!("version-{n}"))).expect("version"))
            .collect();
        let mut first = true;
        for bytes in versions.iter().cycle() {
            if mode == "atomic" {
                write_replacing(&path, bytes, true).expect("save");
            } else {
                fs::write(&path, bytes).expect("write");
            }
            if first {
                println!("saved");
                first = false;
            }
        }
    }

    /// The two versions of a 9 MB store the helper writes, made once.
    fn crash_versions() -> [Vec<u8>; 2] {
        let mut entries = nine_megabytes();
        [0, 1].map(|n| {
            entries.insert("n".into(), json!(n));
            serde_json::to_vec_pretty(&entries).unwrap()
        })
    }

    /// Start the helper, let it save for a while, kill it at `delay`, and say
    /// how the store opens afterwards.
    fn kill_mid_save(mode: &str, versions: &[Vec<u8>; 2], delay: Duration) -> (Entries, Opened) {
        use std::io::{BufRead, BufReader};
        use std::process::Stdio;

        let dir = scratch();
        for (n, bytes) in versions.iter().enumerate() {
            fs::write(dir.path().join(format!("version-{n}")), bytes).unwrap();
        }
        let mut child = crate::childproc::command(std::env::current_exe().unwrap())
            .args([
                "store_file::tests::crash_helper_saves_until_killed",
                "--exact",
                "--ignored",
                "--nocapture",
            ])
            .env(CRASH_DIR, dir.path())
            .env(CRASH_MODE, mode)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("helper started");
        let stdout = child.stdout.take().unwrap();
        let saved = BufReader::new(stdout)
            .lines()
            .map_while(Result::ok)
            .any(|line| line == "saved");
        assert!(saved, "the helper never saved");
        // A kill somewhere inside a later save.
        thread::sleep(delay);
        child.kill().expect("killed");
        child.wait().expect("reaped");
        read_store(&dir.path().join("user-data.json")).expect("readable")
    }

    /// The crash #1023 is about, for real: a process killed partway through
    /// saving a 9 MB store, at 24 different moments. Every time the store
    /// opens with its entries, from the file or from a copy. (A process kill
    /// leaves the OS cache intact, so this covers a crash, not a power loss;
    /// the sync before the rename is what covers that.)
    #[test]
    fn a_process_killed_mid_save_always_leaves_a_store_to_open() {
        let versions = crash_versions();
        for step in 0..24 {
            let delay = Duration::from_millis(step * 3);
            let (entries, opened) = kill_mid_save("atomic", &versions, delay);
            assert!(
                !matches!(opened, Opened::Lost { .. } | Opened::Fresh),
                "kill {step}: {opened:?}"
            );
            assert!(entries.contains_key("n"), "kill {step}: no entries");
        }
    }

    /// The same kills against the plugin's in-place write, to show what #1023
    /// fixes. A measurement: `cargo test in_place_kills -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn in_place_kills_lose_the_store() {
        let versions = crash_versions();
        let mut lost = 0;
        for step in 0..24 {
            let delay = Duration::from_millis(step * 3);
            let (_, opened) = kill_mid_save("in-place", &versions, delay);
            if !matches!(opened, Opened::Main) {
                lost += 1;
            }
        }
        println!("in-place write: {lost} of 24 kills left a store that does not open");
    }

    /// Save time before (#1023) and after, for a 9 MB store. "Before" is what
    /// tauri-plugin-store 2.4.3 ran, `to_vec_pretty` then `fs::write`.
    /// Ignored: a measurement, not a check. Run with
    /// `cargo test --release save_time -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn save_time_before_and_after() {
        const RUNS: usize = 30;
        let dir = scratch();
        let path = dir.path().join("user-data.json");
        let store = nine_megabytes();
        let size = serde_json::to_vec_pretty(&store).unwrap().len();

        let median = |mut times: Vec<Duration>| {
            times.sort();
            times[times.len() / 2]
        };
        let mut before = Vec::new();
        for _ in 0..RUNS {
            let start = Instant::now();
            let bytes = serde_json::to_vec_pretty(&store).unwrap();
            fs::write(&path, bytes).unwrap();
            before.push(start.elapsed());
        }
        fs::remove_file(&path).unwrap();

        let mut open = OpenStore {
            path: path.clone(),
            entries: store,
            main_good: true,
            last_failure: None,
            notice: None,
        };
        let mut after = Vec::new();
        for _ in 0..RUNS {
            let start = Instant::now();
            open.save_entries(|_| {}).unwrap();
            after.push(start.elapsed());
        }
        let (b_min, a_min) = (*before.iter().min().unwrap(), *after.iter().min().unwrap());
        let (b_max, a_max) = (*before.iter().max().unwrap(), *after.iter().max().unwrap());
        let (b, a) = (median(before), median(after));
        println!(
            "store {:.1} MB, {RUNS} saves each\n\
             before (fs::write): median {b:?}, min {b_min:?}, max {b_max:?}\n\
             after (tmp, sync, rename): median {a:?}, min {a_min:?}, max {a_max:?}\n\
             ratio of medians {:.2}",
            size as f64 / 1_048_576.0,
            a.as_secs_f64() / b.as_secs_f64()
        );
    }
}
