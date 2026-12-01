use crate::{
    args::{EnvPathAction, Format},
    write_json, Failure,
};
use serde::Serialize;
use std::{
    env,
    io::Write,
    path::{Path, PathBuf},
};
#[cfg(unix)]
use std::fs;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvPathReport {
    pub action: String,
    pub platform: String,
    pub target_dir: String,
    pub target_bin: String,
    pub configured: bool,
    pub changed: bool,
    pub in_process_path: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_in_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

pub fn split_path_entries(raw: &str, sep: char) -> Vec<String> {
    raw.split(sep)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn normalize_path_entry(entry: &str, case_insensitive: bool) -> String {
    let mut s = entry.trim().trim_matches('"').trim().to_owned();
    if s.is_empty() {
        return s;
    }
    if case_insensitive {
        s = s.replace('/', "\\");
    }
    loop {
        let bytes = s.as_bytes();
        let is_drive_root = bytes.len() == 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/');
        if s.len() > 1 && !is_drive_root && (s.ends_with('\\') || s.ends_with('/')) {
            s.pop();
        } else {
            break;
        }
    }
    if case_insensitive {
        s.to_lowercase()
    } else {
        s
    }
}

pub fn contains_path_entry(raw: &str, entry: &str, sep: char, case_insensitive: bool) -> bool {
    let target = normalize_path_entry(entry, case_insensitive);
    if target.is_empty() {
        return false;
    }
    split_path_entries(raw, sep)
        .into_iter()
        .any(|existing| normalize_path_entry(&existing, case_insensitive) == target)
}

#[cfg(any(windows, test))]
pub fn add_path_entry(raw: &str, entry: &str, sep: char, case_insensitive: bool) -> (String, bool) {
    let cleaned_entry = entry.trim().trim_matches('"').trim();
    let target = normalize_path_entry(cleaned_entry, case_insensitive);
    if target.is_empty() {
        return (raw.to_owned(), false);
    }

    let entries = split_path_entries(raw, sep);
    let mut deduped = Vec::with_capacity(entries.len() + 1);
    let mut seen = std::collections::HashSet::with_capacity(entries.len() + 1);
    let mut had_duplicates = false;
    let mut found_target = false;

    for existing in entries {
        let norm = normalize_path_entry(&existing, case_insensitive);
        if norm == target {
            found_target = true;
        }
        if seen.insert(norm) {
            deduped.push(existing);
        } else {
            had_duplicates = true;
        }
    }

    if found_target && !had_duplicates {
        return (raw.to_owned(), false);
    }

    if !found_target {
        deduped.push(cleaned_entry.to_owned());
    }

    let sep_str = sep.to_string();
    (deduped.join(&sep_str), true)
}

#[cfg(any(windows, test))]
pub fn remove_path_entry(
    raw: &str,
    entry: &str,
    sep: char,
    case_insensitive: bool,
) -> (String, bool) {
    let target = normalize_path_entry(entry, case_insensitive);
    if target.is_empty() {
        return (raw.to_owned(), false);
    }

    let entries = split_path_entries(raw, sep);
    let mut kept = Vec::with_capacity(entries.len());
    let mut removed_any = false;

    for existing in entries {
        if normalize_path_entry(&existing, case_insensitive) == target {
            removed_any = true;
        } else {
            kept.push(existing);
        }
    }

    if !removed_any {
        return (raw.to_owned(), false);
    }

    let sep_str = sep.to_string();
    (kept.join(&sep_str), true)
}

pub fn current_exe_path() -> Result<PathBuf, Failure> {
    env::current_exe().map_err(|err| {
        Failure::new(
            "internal_error",
            format!("cannot resolve current hypercomctl executable: {err}"),
        )
    })
}

fn resolve_target_paths(dir: Option<&str>) -> Result<(PathBuf, PathBuf), Failure> {
    let exe_name = if cfg!(windows) {
        "hypercomctl.exe"
    } else {
        "hypercomctl"
    };
    match dir {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(Failure::new("usage", "--dir cannot be empty"));
            }
            let dir_path = PathBuf::from(trimmed);
            let bin_path = dir_path.join(exe_name);
            Ok((dir_path, bin_path))
        }
        None => {
            let exe = current_exe_path()?;
            let parent = exe
                .parent()
                .ok_or_else(|| {
                    Failure::new(
                        "internal_error",
                        format!("executable `{}` has no parent directory", exe.display()),
                    )
                })?
                .to_path_buf();
            Ok((parent, exe))
        }
    }
}

pub fn find_binary_in_path(bin_name: &str) -> Option<String> {
    let path_os = env::var_os("PATH")?;
    for dir in env::split_paths(&path_os) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate.display().to_string());
        }
    }
    None
}

fn is_dir_in_process_path(dir: &Path) -> bool {
    let sep = if cfg!(windows) { ';' } else { ':' };
    let case_insensitive = cfg!(windows);
    let raw = env::var("PATH").unwrap_or_default();
    contains_path_entry(&raw, &dir.to_string_lossy(), sep, case_insensitive)
}

pub fn probe_status(dir: Option<&str>) -> Result<EnvPathReport, Failure> {
    run_env_op(EnvPathMode::Status, dir)
}

pub fn add_to_user_path(dir: Option<&str>) -> Result<EnvPathReport, Failure> {
    run_env_op(EnvPathMode::Add, dir)
}

pub fn remove_from_user_path(dir: Option<&str>) -> Result<EnvPathReport, Failure> {
    run_env_op(EnvPathMode::Remove, dir)
}

pub fn execute(action: EnvPathAction, format: Format, out: &mut impl Write) -> Result<(), Failure> {
    let report = match action {
        EnvPathAction::Status { dir } => probe_status(dir.as_deref())?,
        EnvPathAction::Add { dir } => add_to_user_path(dir.as_deref())?,
        EnvPathAction::Remove { dir } => remove_from_user_path(dir.as_deref())?,
    };

    if format != Format::Text {
        write_json(out, &serde_json::to_value(&report)?)?;
    } else {
        writeln!(out, "action: {}", report.action)?;
        writeln!(out, "platform: {}", report.platform)?;
        writeln!(out, "targetDir: {}", report.target_dir)?;
        writeln!(out, "targetBin: {}", report.target_bin)?;
        writeln!(out, "configured: {}", report.configured)?;
        writeln!(out, "changed: {}", report.changed)?;
        writeln!(out, "inProcessPath: {}", report.in_process_path)?;
        if let Some(resolved) = &report.resolved_in_path {
            writeln!(out, "resolvedInPath: {resolved}")?;
        }
        if let Some(link) = &report.symlink_path {
            writeln!(out, "symlinkPath: {link}")?;
        }
        if let Some(detail) = &report.detail {
            writeln!(out, "detail: {detail}")?;
        }
        out.flush()?;
    }
    Ok(())
}

pub fn execute_install_hook(add: bool, dir: &str) -> Result<(), Failure> {
    if add {
        add_to_user_path(Some(dir))?;
    } else {
        remove_from_user_path(Some(dir))?;
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnvPathMode {
    Status,
    Add,
    Remove,
}

impl EnvPathMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Add => "add",
            Self::Remove => "remove",
        }
    }
}

fn run_env_op(mode: EnvPathMode, dir: Option<&str>) -> Result<EnvPathReport, Failure> {
    let (target_dir, target_bin) = resolve_target_paths(dir)?;
    let exe_name = if cfg!(windows) {
        "hypercomctl.exe"
    } else {
        "hypercomctl"
    };
    let resolved_in_path = find_binary_in_path(exe_name);
    let in_process_path = is_dir_in_process_path(&target_dir);

    #[cfg(windows)]
    {
        windows_env_op(mode, &target_dir, &target_bin, in_process_path, resolved_in_path)
    }

    #[cfg(unix)]
    {
        unix_env_op(mode, &target_dir, &target_bin, in_process_path, resolved_in_path)
    }

    #[cfg(not(any(windows, unix)))]
    {
        let _ = mode;
        Ok(EnvPathReport {
            action: mode.as_str().to_owned(),
            platform: env::consts::OS.to_owned(),
            target_dir: target_dir.display().to_string(),
            target_bin: target_bin.display().to_string(),
            configured: in_process_path,
            changed: false,
            in_process_path,
            resolved_in_path,
            symlink_path: None,
            detail: Some("Automatic user PATH management is only implemented on Windows and Unix.".into()),
        })
    }
}

#[cfg(windows)]
fn windows_env_op(
    mode: EnvPathMode,
    target_dir: &Path,
    target_bin: &Path,
    in_process_path: bool,
    resolved_in_path: Option<String>,
) -> Result<EnvPathReport, Failure> {
    let target_dir_str = target_dir.to_string_lossy().into_owned();
    let (current_raw, reg_type) = windows_reg::read_hkcu_path()?;

    let (configured, changed, detail) = match mode {
        EnvPathMode::Status => {
            let present = contains_path_entry(&current_raw, &target_dir_str, ';', true);
            let hint = if present && !in_process_path {
                Some("Registered in HKCU\\Environment\\Path; open a new terminal for PATH updates to take effect.".into())
            } else if !present {
                Some("Not registered in HKCU\\Environment\\Path; run `hypercomctl env-path add`.".into())
            } else {
                None
            };
            (present, false, hint)
        }
        EnvPathMode::Add => {
            let (updated, changed) = add_path_entry(&current_raw, &target_dir_str, ';', true);
            if changed {
                windows_reg::write_hkcu_path(&updated, reg_type)?;
                windows_reg::broadcast_environment_change();
            }
            let hint = if changed {
                Some("Updated HKCU\\Environment\\Path and broadcast WM_SETTINGCHANGE.".into())
            } else {
                Some("Already present in HKCU\\Environment\\Path.".into())
            };
            (true, changed, hint)
        }
        EnvPathMode::Remove => {
            let (updated, changed) = remove_path_entry(&current_raw, &target_dir_str, ';', true);
            if changed {
                windows_reg::write_hkcu_path(&updated, reg_type)?;
                windows_reg::broadcast_environment_change();
            }
            let hint = if changed {
                Some("Removed from HKCU\\Environment\\Path and broadcast WM_SETTINGCHANGE.".into())
            } else {
                Some("Target directory was not present in HKCU\\Environment\\Path.".into())
            };
            (false, changed, hint)
        }
    };

    Ok(EnvPathReport {
        action: mode.as_str().to_owned(),
        platform: "windows".to_owned(),
        target_dir: target_dir_str,
        target_bin: target_bin.display().to_string(),
        configured,
        changed,
        in_process_path,
        resolved_in_path,
        symlink_path: None,
        detail,
    })
}

#[cfg(windows)]
mod windows_reg {
    use crate::Failure;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS},
        System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
            KEY_READ, KEY_WRITE, REG_EXPAND_SZ, REG_SZ,
        },
        UI::WindowsAndMessaging::{
            SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
        },
    };

    struct RegKeyGuard(HKEY);

    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    RegCloseKey(self.0);
                }
            }
        }
    }

    fn to_wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub(super) fn read_hkcu_path() -> Result<(String, u32), Failure> {
        let subkey = to_wide("Environment");
        let value_name = to_wide("Path");
        let mut hkey: HKEY = null_mut();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok((String::new(), REG_EXPAND_SZ));
        }
        if status != ERROR_SUCCESS {
            return Err(Failure::new(
                "internal_error",
                format!("failed to open HKCU\\Environment (win32 error {status})"),
            ));
        }
        let _guard = RegKeyGuard(hkey);

        let mut reg_type: u32 = 0;
        let mut byte_len: u32 = 0;
        loop {
            let q = unsafe {
                RegQueryValueExW(
                    hkey,
                    value_name.as_ptr(),
                    null(),
                    &mut reg_type,
                    null_mut(),
                    &mut byte_len,
                )
            };
            if q == ERROR_FILE_NOT_FOUND {
                return Ok((String::new(), REG_EXPAND_SZ));
            }
            if q != ERROR_SUCCESS {
                return Err(Failure::new(
                    "internal_error",
                    format!("failed to query HKCU\\Environment\\Path (win32 error {q})"),
                ));
            }
            if byte_len == 0 {
                let effective_type = if reg_type == REG_SZ || reg_type == REG_EXPAND_SZ {
                    reg_type
                } else {
                    REG_EXPAND_SZ
                };
                return Ok((String::new(), effective_type));
            }

            let word_len = (byte_len as usize).div_ceil(2);
            let mut buf = vec![0u16; word_len];
            let mut actual_bytes = (buf.len() * 2) as u32;
            let r = unsafe {
                RegQueryValueExW(
                    hkey,
                    value_name.as_ptr(),
                    null(),
                    &mut reg_type,
                    buf.as_mut_ptr().cast::<u8>(),
                    &mut actual_bytes,
                )
            };
            if r == ERROR_MORE_DATA {
                byte_len = actual_bytes;
                continue;
            }
            if r != ERROR_SUCCESS {
                return Err(Failure::new(
                    "internal_error",
                    format!("failed to read HKCU\\Environment\\Path (win32 error {r})"),
                ));
            }

            let actual_words = ((actual_bytes as usize) / 2).min(buf.len());
            let mut slice = &buf[..actual_words];
            while let Some(&0) = slice.last() {
                slice = &slice[..slice.len() - 1];
            }
            let decoded = String::from_utf16_lossy(slice);
            let effective_type = if reg_type == REG_SZ || reg_type == REG_EXPAND_SZ {
                reg_type
            } else {
                REG_EXPAND_SZ
            };
            return Ok((decoded, effective_type));
        }
    }

    pub(super) fn write_hkcu_path(value: &str, reg_type: u32) -> Result<(), Failure> {
        let subkey = to_wide("Environment");
        let value_name = to_wide("Path");
        let mut hkey: HKEY = null_mut();
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_READ | KEY_WRITE,
                &mut hkey,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(Failure::new(
                "internal_error",
                format!("failed to open HKCU\\Environment for write (win32 error {status})"),
            ));
        }
        let _guard = RegKeyGuard(hkey);

        let effective_type = if reg_type == REG_SZ || reg_type == REG_EXPAND_SZ {
            reg_type
        } else {
            REG_EXPAND_SZ
        };
        let wide = to_wide(value);
        let byte_len = u32::try_from(wide.len() * 2).map_err(|_| {
            Failure::new("internal_error", "PATH value exceeds Windows registry limit")
        })?;
        let w = unsafe {
            RegSetValueExW(
                hkey,
                value_name.as_ptr(),
                0,
                effective_type,
                wide.as_ptr().cast::<u8>(),
                byte_len,
            )
        };
        if w != ERROR_SUCCESS {
            return Err(Failure::new(
                "internal_error",
                format!("failed to write HKCU\\Environment\\Path (win32 error {w})"),
            ));
        }
        Ok(())
    }

    pub(super) fn broadcast_environment_change() {
        let env_wide = to_wide("Environment");
        let mut result: usize = 0;
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                env_wide.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                3_000,
                &mut result,
            );
        }
    }
}

#[cfg(unix)]
fn unix_env_op(
    mode: EnvPathMode,
    target_dir: &Path,
    target_bin: &Path,
    in_process_path: bool,
    resolved_in_path: Option<String>,
) -> Result<EnvPathReport, Failure> {
    let home = env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| Failure::new("internal_error", "HOME environment variable is not set"))?;
    let local_bin = home.join(".local").join("bin");
    let link_path = local_bin.join("hypercomctl");
    let local_bin_in_path = is_dir_in_process_path(&local_bin);

    let symlink_points_to_target = |link: &Path, expected: &Path| -> bool {
        let Ok(dest) = fs::read_link(link) else {
            return false;
        };
        if dest == expected {
            return true;
        }
        match (fs::canonicalize(link), fs::canonicalize(expected)) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        }
    };

    let (configured, changed, detail) = match mode {
        EnvPathMode::Status => {
            let linked = symlink_points_to_target(&link_path, target_bin);
            let reachable = linked && local_bin_in_path || in_process_path || resolved_in_path.is_some();
            let hint = if linked && !local_bin_in_path && !in_process_path {
                Some(format!(
                    "Symlink exists at {}, but {} is not in $PATH.",
                    link_path.display(),
                    local_bin.display()
                ))
            } else if !reachable {
                Some("Run `hypercomctl env-path add` or add ~/.local/bin to your shell PATH.".into())
            } else {
                None
            };
            (linked || in_process_path, false, hint)
        }
        EnvPathMode::Add => {
            fs::create_dir_all(&local_bin).map_err(|err| {
                Failure::new(
                    "internal_error",
                    format!("cannot create {}: {err}", local_bin.display()),
                )
            })?;
            let changed = match fs::symlink_metadata(&link_path) {
                Ok(meta) if meta.file_type().is_symlink() => {
                    if symlink_points_to_target(&link_path, target_bin) {
                        false
                    } else {
                        fs::remove_file(&link_path).map_err(|err| {
                            Failure::new(
                                "internal_error",
                                format!("cannot replace symlink {}: {err}", link_path.display()),
                            )
                        })?;
                        std::os::unix::fs::symlink(target_bin, &link_path).map_err(|err| {
                            Failure::new(
                                "internal_error",
                                format!("cannot create symlink {}: {err}", link_path.display()),
                            )
                        })?;
                        true
                    }
                }
                Ok(_) => {
                    if fs::canonicalize(&link_path).ok() == fs::canonicalize(target_bin).ok()
                        && fs::canonicalize(&link_path).is_ok()
                    {
                        false
                    } else {
                        return Err(Failure::new(
                            "internal_error",
                            format!(
                                "{} already exists and is not a symlink",
                                link_path.display()
                            ),
                        ));
                    }
                }
                Err(_) => {
                    std::os::unix::fs::symlink(target_bin, &link_path).map_err(|err| {
                        Failure::new(
                            "internal_error",
                            format!("cannot create symlink {}: {err}", link_path.display()),
                        )
                    })?;
                    true
                }
            };
            let hint = if !local_bin_in_path {
                Some(format!(
                    "Symlinked at {}; ensure {} is in your PATH (e.g. export PATH=\"$HOME/.local/bin:$PATH\").",
                    link_path.display(),
                    local_bin.display()
                ))
            } else if changed {
                Some(format!("Symlinked hypercomctl at {}.", link_path.display()))
            } else {
                Some(format!("Already symlinked at {}.", link_path.display()))
            };
            (true, changed, hint)
        }
        EnvPathMode::Remove => {
            let changed = match fs::symlink_metadata(&link_path) {
                Ok(meta) if meta.file_type().is_symlink()
                    && symlink_points_to_target(&link_path, target_bin) =>
                {
                    fs::remove_file(&link_path).map_err(|err| {
                        Failure::new(
                            "internal_error",
                            format!("cannot remove symlink {}: {err}", link_path.display()),
                        )
                    })?;
                    true
                }
                _ => false,
            };
            let hint = if changed {
                Some(format!("Removed symlink {}.", link_path.display()))
            } else {
                Some(format!(
                    "No symlink pointing to {} found at {}.",
                    target_bin.display(),
                    link_path.display()
                ))
            };
            (false, changed, hint)
        }
    };

    Ok(EnvPathReport {
        action: mode.as_str().to_owned(),
        platform: env::consts::OS.to_owned(),
        target_dir: target_dir.display().to_string(),
        target_bin: target_bin.display().to_string(),
        configured,
        changed,
        in_process_path: in_process_path || local_bin_in_path,
        resolved_in_path,
        symlink_path: Some(link_path.display().to_string()),
        detail,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_path_entries_skips_empty_and_trims() {
        let parsed = split_path_entries(" C:\\Windows ; ; D:\\Tools\\bin ; ", ';');
        assert_eq!(parsed, vec!["C:\\Windows", "D:\\Tools\\bin"]);

        let unix = split_path_entries("/usr/local/bin::/usr/bin:", ':');
        assert_eq!(unix, vec!["/usr/local/bin", "/usr/bin"]);
    }

    #[test]
    fn contains_path_entry_normalizes_slashes_trailing_sep_and_case() {
        let win_path = r#"C:\Windows\System32;C:\Users\Alice\AppData\Local\HyperCom\bin\"#;
        assert!(contains_path_entry(
            win_path,
            r"c:\users\alice\appdata\local\hypercom\bin",
            ';',
            true
        ));
        assert!(contains_path_entry(
            win_path,
            "C:/Users/Alice/AppData/Local/HyperCom/bin/",
            ';',
            true
        ));
        assert!(!contains_path_entry(
            win_path,
            r"C:\Users\Alice\AppData\Local\HyperCom",
            ';',
            true
        ));

        let unix_path = "/usr/local/bin:/home/bob/.local/bin/";
        assert!(contains_path_entry(
            unix_path,
            "/home/bob/.local/bin",
            ':',
            false
        ));
        assert!(!contains_path_entry(
            unix_path,
            "/HOME/bob/.local/bin",
            ':',
            false
        ));
    }

    #[test]
    fn add_path_entry_is_idempotent_and_deduplicates_existing_entries() {
        let (added, changed) = add_path_entry(
            r"C:\Windows;C:\Tools",
            r"C:\Users\Test\HyperCom\bin",
            ';',
            true,
        );
        assert!(changed);
        assert_eq!(added, r"C:\Windows;C:\Tools;C:\Users\Test\HyperCom\bin");

        // Adding same entry with different case and trailing slash does not modify
        let (unchanged, changed2) = add_path_entry(
            &added,
            r"c:\users\test\hypercom\bin\",
            ';',
            true,
        );
        assert!(!changed2);
        assert_eq!(unchanged, added);

        // Pre-existing duplicates in PATH are collapsed
        let (deduped, changed3) = add_path_entry(
            r"C:\A;c:\a\;C:\B",
            r"C:\A",
            ';',
            true,
        );
        assert!(changed3);
        assert_eq!(deduped, r"C:\A;C:\B");

        // Empty PATH and very long PATH (> 2048 chars, no truncation)
        let long_prefix = (0..60)
            .map(|i| format!(r"C:\VeryLongDirectorySegmentNameNumber_{i:02}\bin"))
            .collect::<Vec<_>>()
            .join(";");
        assert!(long_prefix.len() > 2048);
        let (long_added, changed4) = add_path_entry(
            &long_prefix,
            r"C:\HyperCom\bin",
            ';',
            true,
        );
        assert!(changed4);
        assert!(long_added.len() > 2048);
        assert!(contains_path_entry(&long_added, r"C:\HyperCom\bin", ';', true));
    }

    #[test]
    fn remove_path_entry_removes_all_normalized_matches() {
        let raw = r#"C:\Windows;"C:\HyperCom\bin\";D:\Tools;c:/hypercom/bin"#;
        let (removed, changed) = remove_path_entry(raw, r"C:\HyperCom\bin", ';', true);
        assert!(changed);
        assert_eq!(removed, r"C:\Windows;D:\Tools");

        let (still, changed2) = remove_path_entry(&removed, r"C:\HyperCom\bin", ';', true);
        assert!(!changed2);
        assert_eq!(still, removed);
    }
}
