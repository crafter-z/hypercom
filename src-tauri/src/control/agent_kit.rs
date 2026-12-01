//! Agent Kit packaging, CLI/MCP environment probing, user PATH management,
//! and Agent Skill installation for HyperCom.

use std::collections::HashMap;
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use hypercom_protocol::PluginToolDescriptorDto;

use crate::commands::CommandError;
use crate::{serial, AppState};

pub const SKILL_MD: &str = include_str!("../../hypercomctl/assets/SKILL.md");
pub const REF_CLI_MD: &str = include_str!("../../hypercomctl/assets/references/cli-reference.md");
pub const REF_MCP_MD: &str = include_str!("../../hypercomctl/assets/references/mcp-tools.md");
pub const REF_WORKFLOWS_MD: &str = include_str!("../../hypercomctl/assets/references/workflows.md");
pub const SCRIPT_INSTALL_PS1: &str = include_str!("../../hypercomctl/assets/scripts/install.ps1");
pub const SCRIPT_INSTALL_SH: &str = include_str!("../../hypercomctl/assets/scripts/install.sh");
pub const README_TEMPLATE: &str = include_str!("../../hypercomctl/assets/README.md");

const SKILL_DIR_NAME: &str = "hypercom-serial";

const SKILL_TARGETS: [(&str, &str); 4] = [
    ("agents", ".agents"),
    ("claude", ".claude"),
    ("codex", ".codex"),
    ("cursor", ".cursor"),
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInstallTargetDto {
    pub id: String,
    pub label: String,
    pub path: String,
    pub detected: bool,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliMcpEnvironmentDto {
    pub app_version: String,
    pub platform: String,
    pub arch: String,
    pub cli_available: bool,
    pub cli_path: Option<String>,
    pub cli_source: String,
    pub cli_version: Option<String>,
    pub in_user_path: bool,
    pub path_entry_dir: Option<String>,
    pub local_endpoint: String,
    pub skill_targets: Vec<SkillInstallTargetDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureCliPathResultDto {
    pub added: bool,
    pub already_present: bool,
    pub in_user_path: bool,
    pub target_dir: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAgentKitRequest {
    pub destination_path: String,
    pub format: String,
    pub include_binary: bool,
    pub include_snapshot: bool,
    pub mcp_command_mode: String,
    pub profile_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportAgentKitResultDto {
    pub output_path: String,
    pub format: String,
    pub included_binary: bool,
    pub binary_name: Option<String>,
    pub file_count: usize,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallAgentSkillRequest {
    pub target_dir: String,
    pub include_snapshot: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallAgentSkillResultDto {
    pub installed_dir: String,
    pub skill_file: String,
    pub file_count: usize,
}

#[derive(Debug, Clone)]
pub struct ResolvedCliBinary {
    pub path: PathBuf,
    pub source: &'static str,
}

#[derive(Debug, Clone)]
pub struct SnapshotPortInfo {
    pub port_id: String,
    pub alias: Option<String>,
    pub status: String,
    pub port_type: String,
    pub baud_rate: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct SnapshotProfileInfo {
    pub id: String,
    pub label: String,
    pub role: String,
    pub status: String,
    pub allow_loan: bool,
    pub device_plugins: bool,
    pub ports: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct HostSnapshotData {
    pub app_version: String,
    pub platform: String,
    pub arch: String,
    pub local_endpoint: String,
    pub ports: Vec<SnapshotPortInfo>,
    pub remote_profiles: Vec<SnapshotProfileInfo>,
    pub plugin_tools: Vec<PluginToolDescriptorDto>,
}

pub fn cli_binary_name() -> &'static str {
    if cfg!(windows) {
        "hypercomctl.exe"
    } else {
        "hypercomctl"
    }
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

#[cfg(test)]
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

pub fn find_binary_in_path(bin_name: &str) -> Option<PathBuf> {
    let path_os = env::var_os("PATH")?;
    for dir in env::split_paths(&path_os) {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(not(windows))]
fn is_dir_in_process_path(dir: &Path) -> bool {
    let sep = if cfg!(windows) { ';' } else { ':' };
    let case_insensitive = cfg!(windows);
    let raw = env::var("PATH").unwrap_or_default();
    contains_path_entry(&raw, &dir.to_string_lossy(), sep, case_insensitive)
}

#[cfg(debug_assertions)]
fn find_dev_sidecar_in_binaries_dir() -> Option<PathBuf> {
    let bin_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries");
    let entries = fs::read_dir(&bin_dir).ok()?;
    let prefix = format!("hypercomctl-{}-", env::consts::ARCH);
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let os_ok = if cfg!(windows) {
            name.ends_with(".exe")
        } else {
            !name.ends_with(".exe")
        };
        if os_ok && name.starts_with(&prefix) {
            return Some(path);
        }
    }
    None
}

pub fn resolve_bundled_or_sibling_cli(resource_dir: Option<&Path>) -> Option<ResolvedCliBinary> {
    let bin_name = cli_binary_name();
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            let sibling = parent.join(bin_name);
            if sibling.is_file() {
                let source = if cfg!(debug_assertions) {
                    "sibling"
                } else {
                    "bundled"
                };
                return Some(ResolvedCliBinary {
                    path: sibling,
                    source,
                });
            }
        }
    }

    if let Some(res_dir) = resource_dir {
        for candidate in [res_dir.join(bin_name), res_dir.join("binaries").join(bin_name)] {
            if candidate.is_file() {
                return Some(ResolvedCliBinary {
                    path: candidate,
                    source: "bundled",
                });
            }
        }
    }

    #[cfg(debug_assertions)]
    if let Some(dev_sidecar) = find_dev_sidecar_in_binaries_dir() {
        return Some(ResolvedCliBinary {
            path: dev_sidecar,
            source: "sibling",
        });
    }

    None
}

pub fn resolve_cli_binary(resource_dir: Option<&Path>) -> Option<ResolvedCliBinary> {
    if let Some(local) = resolve_bundled_or_sibling_cli(resource_dir) {
        return Some(local);
    }
    find_binary_in_path(cli_binary_name()).map(|path| ResolvedCliBinary {
        path,
        source: "path",
    })
}

pub fn collect_skill_targets(home: Option<&Path>) -> Vec<SkillInstallTargetDto> {
    let Some(home) = home else {
        return Vec::new();
    };
    SKILL_TARGETS
        .iter()
        .map(|(id, dot_dir)| {
            let tool_dir = home.join(dot_dir);
            let install_dir = tool_dir.join("skills").join(SKILL_DIR_NAME);
            SkillInstallTargetDto {
                id: (*id).to_string(),
                label: format!("~/{dot_dir}/skills"),
                path: install_dir.to_string_lossy().into_owned(),
                detected: tool_dir.is_dir(),
                installed: install_dir.join("SKILL.md").is_file(),
            }
        })
        .collect()
}

#[cfg(windows)]
mod windows_path {
    use super::{add_path_entry, CommandError};
    use windows::Win32::Foundation::{LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
    };
    use winreg::enums::{RegType, HKEY_CURRENT_USER, KEY_READ};
    use winreg::types::FromRegValue;
    use winreg::{RegKey, RegValue};

    pub fn read_hkcu_path() -> Result<String, CommandError> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let env_key = match hkcu.open_subkey_with_flags("Environment", KEY_READ) {
            Ok(key) => key,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
            Err(err) => {
                return Err(CommandError::System(format!(
                    "Failed to open HKCU\\Environment: {err}"
                )))
            }
        };

        let raw_val = match env_key.get_raw_value("Path") {
            Ok(val) => val,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(String::new()),
            Err(err) => {
                return Err(CommandError::System(format!(
                    "Failed to read HKCU\\Environment\\Path: {err}"
                )))
            }
        };

        String::from_reg_value(&raw_val).map_err(|err| {
            CommandError::System(format!(
                "Failed to decode HKCU\\Environment\\Path as UTF-16: {err}"
            ))
        })
    }

    pub fn write_hkcu_path_expand_sz(value: &str) -> Result<(), CommandError> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (env_key, _) = hkcu.create_subkey("Environment").map_err(|err| {
            CommandError::System(format!("Failed to open HKCU\\Environment for write: {err}"))
        })?;
        let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes: Vec<u8> = wide.iter().flat_map(|w| w.to_le_bytes()).collect();
        let reg_value = RegValue {
            bytes,
            vtype: RegType::REG_EXPAND_SZ,
        };
        env_key
            .set_raw_value("Path", &reg_value)
            .map_err(|err| {
                CommandError::System(format!("Failed to write HKCU\\Environment\\Path: {err}"))
            })?;
        Ok(())
    }

    pub fn broadcast_environment_change() {
        let env_wide: Vec<u16> = "Environment"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut result: usize = 0;
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                WPARAM(0),
                LPARAM(env_wide.as_ptr() as isize),
                SMTO_ABORTIFHUNG,
                3_000,
                Some(&mut result),
            );
        }
    }

    pub fn ensure_dir_in_hkcu_path(target_dir: &str) -> Result<(bool, bool), CommandError> {
        let current = read_hkcu_path()?;
        let (updated, changed) = add_path_entry(&current, target_dir, ';', true);
        if changed {
            write_hkcu_path_expand_sz(&updated)?;
            broadcast_environment_change();
            Ok((true, false))
        } else {
            Ok((false, true))
        }
    }
}

fn check_user_path_status(cli: Option<&ResolvedCliBinary>) -> (bool, Option<String>) {
    #[cfg(windows)]
    {
        let target_dir = cli.and_then(|c| c.path.parent()).map(Path::to_path_buf);
        let path_entry_dir = target_dir
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned());
        let reachable_in_process = find_binary_in_path(cli_binary_name()).is_some();
        let in_registry = target_dir
            .as_ref()
            .and_then(|dir| {
                windows_path::read_hkcu_path()
                    .ok()
                    .map(|raw| contains_path_entry(&raw, &dir.to_string_lossy(), ';', true))
            })
            .unwrap_or(false);
        let in_user_path = cli.is_some() && (in_registry || reachable_in_process);
        (in_user_path, path_entry_dir)
    }

    #[cfg(unix)]
    {
        let local_bin = dirs::home_dir().map(|h| h.join(".local").join("bin"));
        let path_entry_dir = local_bin
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .or_else(|| {
                cli.and_then(|c| c.path.parent())
                    .map(|p| p.to_string_lossy().into_owned())
            });

        let reachable_in_path = find_binary_in_path(cli_binary_name()).is_some();
        let local_bin_linked = local_bin
            .as_ref()
            .is_some_and(|dir| dir.join(cli_binary_name()).exists() && is_dir_in_process_path(dir));
        let cli_dir_in_path = cli
            .and_then(|c| c.path.parent())
            .is_some_and(is_dir_in_process_path);
        let in_user_path = reachable_in_path || local_bin_linked || cli_dir_in_path;
        (in_user_path, path_entry_dir)
    }

    #[cfg(not(any(windows, unix)))]
    {
        let path_entry_dir = cli
            .and_then(|c| c.path.parent())
            .map(|p| p.to_string_lossy().into_owned());
        let in_user_path = find_binary_in_path(cli_binary_name()).is_some();
        (in_user_path, path_entry_dir)
    }
}

pub async fn get_cli_mcp_environment(
    app: &AppHandle,
    state: &AppState,
) -> Result<CliMcpEnvironmentDto, CommandError> {
    let app_version = app.package_info().version.to_string();
    let resource_dir = app.path().resource_dir().ok();
    let local_endpoint = state.control_hub.collaboration_status(None).await.local_endpoint;

    tokio::task::spawn_blocking(move || {
        let resolved = resolve_cli_binary(resource_dir.as_deref());
        let (cli_available, cli_path, cli_source, cli_version) = match &resolved {
            Some(bin) => {
                let version = if matches!(bin.source, "bundled" | "sibling") {
                    Some(app_version.clone())
                } else {
                    None
                };
                (
                    true,
                    Some(bin.path.to_string_lossy().into_owned()),
                    bin.source.to_string(),
                    version,
                )
            }
            None => (false, None, "missing".to_string(), None),
        };
        let (in_user_path, path_entry_dir) = check_user_path_status(resolved.as_ref());
        let skill_targets = collect_skill_targets(dirs::home_dir().as_deref());

        Ok(CliMcpEnvironmentDto {
            app_version,
            platform: env::consts::OS.to_string(),
            arch: env::consts::ARCH.to_string(),
            cli_available,
            cli_path,
            cli_source,
            cli_version,
            in_user_path,
            path_entry_dir,
            local_endpoint,
            skill_targets,
        })
    })
    .await
    .map_err(|err| CommandError::Other(format!("CLI environment probe panicked: {err}")))?
}

#[cfg(unix)]
fn symlink_points_to_target(link: &Path, expected: &Path) -> bool {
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
}

#[cfg(unix)]
fn ensure_unix_symlink(cli_path: &Path) -> Result<EnsureCliPathResultDto, CommandError> {
    let home = dirs::home_dir()
        .ok_or_else(|| CommandError::System("HOME directory could not be resolved".into()))?;
    let local_bin = home.join(".local").join("bin");
    let link_path = local_bin.join(cli_binary_name());
    let target_dir = local_bin.to_string_lossy().into_owned();

    fs::create_dir_all(&local_bin).map_err(|err| {
        CommandError::Io(format!("Failed to create {}: {err}", local_bin.display()))
    })?;

    let added = match fs::symlink_metadata(&link_path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if symlink_points_to_target(&link_path, cli_path) {
                false
            } else {
                fs::remove_file(&link_path).map_err(|err| {
                    CommandError::Io(format!(
                        "Failed to replace symlink {}: {err}",
                        link_path.display()
                    ))
                })?;
                std::os::unix::fs::symlink(cli_path, &link_path).map_err(|err| {
                    CommandError::Io(format!(
                        "Failed to create symlink {}: {err}",
                        link_path.display()
                    ))
                })?;
                true
            }
        }
        Ok(_) => {
            if fs::canonicalize(&link_path).ok() == fs::canonicalize(cli_path).ok()
                && fs::canonicalize(&link_path).is_ok()
            {
                false
            } else {
                return Err(CommandError::Io(format!(
                    "{} already exists and is not a symlink",
                    link_path.display()
                )));
            }
        }
        Err(_) => {
            std::os::unix::fs::symlink(cli_path, &link_path).map_err(|err| {
                CommandError::Io(format!(
                    "Failed to create symlink {}: {err}",
                    link_path.display()
                ))
            })?;
            true
        }
    };

    let in_user_path = is_dir_in_process_path(&local_bin);
    let message = if !in_user_path {
        format!(
            "Symlinked hypercomctl at {}. Add {} to your shell PATH (e.g. export PATH=\"$HOME/.local/bin:$PATH\").",
            link_path.display(),
            local_bin.display()
        )
    } else if added {
        format!("Symlinked hypercomctl at {}.", link_path.display())
    } else {
        format!("Symlink already configured at {}.", link_path.display())
    };

    Ok(EnsureCliPathResultDto {
        added,
        already_present: !added,
        in_user_path,
        target_dir,
        message,
    })
}

pub async fn ensure_cli_in_user_path(app: &AppHandle) -> Result<EnsureCliPathResultDto, CommandError> {
    let resource_dir = app.path().resource_dir().ok();
    tokio::task::spawn_blocking(move || {
        let local_cli = resolve_bundled_or_sibling_cli(resource_dir.as_deref());
        let resolved = match local_cli {
            Some(bin) => bin,
            None => match find_binary_in_path(cli_binary_name()) {
                Some(path) => {
                    let target_dir = path
                        .parent()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    return Ok(EnsureCliPathResultDto {
                        added: false,
                        already_present: true,
                        in_user_path: true,
                        target_dir,
                        message: format!(
                            "hypercomctl is already available in PATH at {}.",
                            path.display()
                        ),
                    });
                }
                None => {
                    return Err(CommandError::Other(
                        "hypercomctl executable was not found next to HyperCom".into(),
                    ))
                }
            },
        };

        #[cfg(windows)]
        {
            let target_dir_path = resolved.path.parent().ok_or_else(|| {
                CommandError::Other(format!(
                    "Executable '{}' has no parent directory",
                    resolved.path.display()
                ))
            })?;
            let target_dir = target_dir_path.to_string_lossy().into_owned();
            let (added, already_present) = windows_path::ensure_dir_in_hkcu_path(&target_dir)?;
            let message = if added {
                format!(
                    "Added {target_dir} to user PATH (HKCU\\Environment\\Path) and broadcast WM_SETTINGCHANGE."
                )
            } else {
                format!("{target_dir} is already present in user PATH.")
            };
            Ok(EnsureCliPathResultDto {
                added,
                already_present,
                in_user_path: true,
                target_dir,
                message,
            })
        }

        #[cfg(unix)]
        {
            ensure_unix_symlink(&resolved.path)
        }

        #[cfg(not(any(windows, unix)))]
        {
            let target_dir = resolved
                .path
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            let in_path = resolved
                .path
                .parent()
                .is_some_and(is_dir_in_process_path);
            Ok(EnsureCliPathResultDto {
                added: false,
                already_present: in_path,
                in_user_path: in_path,
                target_dir,
                message: "Automatic user PATH registration is only supported on Windows and Unix.".into(),
            })
        }
    })
    .await
    .map_err(|err| CommandError::Other(format!("Ensure CLI PATH panicked: {err}")))?
}

pub fn escape_toml_basic_string(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}

pub fn resolve_mcp_command_and_args(
    mode: &str,
    include_binary: bool,
    cli_path: Option<&Path>,
    in_user_path: bool,
    profile_id: Option<&str>,
    local_endpoint: &str,
) -> Result<(String, Vec<String>), CommandError> {
    let relative_bin = format!("./bin/{}", cli_binary_name());
    let command = match mode {
        "bundled-relative" => relative_bin,
        "installed-absolute" => cli_path
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "hypercomctl".to_string()),
        "path" => "hypercomctl".to_string(),
        "auto" => {
            if include_binary && cli_path.is_some() {
                relative_bin
            } else if in_user_path {
                "hypercomctl".to_string()
            } else if let Some(path) = cli_path {
                path.to_string_lossy().into_owned()
            } else {
                "hypercomctl".to_string()
            }
        }
        other => {
            return Err(CommandError::Other(format!(
                "Unsupported mcpCommandMode '{other}'; expected auto, bundled-relative, path, or installed-absolute"
            )))
        }
    };

    let mut args = Vec::new();
    if let Some(pid) = profile_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--profile".to_string());
        args.push(pid.to_string());
    } else if !local_endpoint.is_empty() && local_endpoint != "default" {
        args.push("--host".to_string());
        args.push(local_endpoint.to_string());
    }
    args.push("mcp".to_string());

    Ok((command, args))
}

pub fn render_mcp_json(command: &str, args: &[String]) -> Result<String, CommandError> {
    let payload = json!({
        "mcpServers": {
            "hypercom": {
                "command": command,
                "args": args,
            }
        }
    });
    let mut rendered = serde_json::to_string_pretty(&payload)
        .map_err(|err| CommandError::Other(format!("Failed to serialize MCP JSON: {err}")))?;
    rendered.push('\n');
    Ok(rendered)
}

pub fn render_codex_toml(command: &str, args: &[String]) -> String {
    let escaped_cmd = escape_toml_basic_string(command);
    let escaped_args: Vec<String> = args
        .iter()
        .map(|arg| format!("\"{}\"", escape_toml_basic_string(arg)))
        .collect();
    format!(
        "[mcp_servers.hypercom]\ncommand = \"{escaped_cmd}\"\nargs = [{}]\n",
        escaped_args.join(", ")
    )
}

pub async fn collect_host_snapshot(
    app: &AppHandle,
    state: &AppState,
) -> Result<HostSnapshotData, CommandError> {
    let app_version = app.package_info().version.to_string();
    let local_endpoint = state.control_hub.collaboration_status(None).await.local_endpoint;

    let remote_profiles: Vec<SnapshotProfileInfo> = state
        .remote_clients
        .list_profiles()
        .await?
        .into_iter()
        .map(|p| SnapshotProfileInfo {
            id: p.id,
            label: p.label,
            role: p.role,
            status: p.status,
            allow_loan: p.allow_loan,
            device_plugins: p.device_plugins,
            ports: p.ports,
        })
        .collect();

    let mut plugin_tools = state.control_hub.plugin_bridge().list_local_tools();
    plugin_tools.extend(state.remote_clients.list_connected_remote_plugin_tools().await);

    let manager = Arc::clone(&state.serial_manager);
    let raw_ports = tokio::task::spawn_blocking(move || serial::list_ports_blocking(&manager))
        .await
        .map_err(|err| CommandError::Other(format!("List ports panicked: {err}")))?
        .map_err(|err| CommandError::Serial(err.to_string()))?;

    let aliases: HashMap<String, Option<String>> = {
        let cfg = state
            .config_manager
            .lock()
            .map_err(|err| CommandError::Lock(err.to_string()))?;
        cfg.get_config()
            .entities
            .port_meta
            .iter()
            .map(|m| (m.port_id.clone(), m.alias.clone()))
            .collect()
    };

    let ports = {
        let mgr = state
            .serial_manager
            .lock()
            .map_err(|err| CommandError::Lock(err.to_string()))?;
        let mut seen_ids = std::collections::HashSet::with_capacity(raw_ports.len());
        let mut list = Vec::with_capacity(raw_ports.len());
        for port in raw_ports {
            seen_ids.insert(port.id.clone());
            list.push(SnapshotPortInfo {
                alias: aliases.get(&port.id).and_then(|a| a.clone()),
                status: if mgr.connection_is_live(&port.id) {
                    "connected".to_string()
                } else {
                    "disconnected".to_string()
                },
                port_type: port.port_type,
                baud_rate: mgr.get_last_params(&port.id).map(|p| p.baud_rate),
                port_id: port.id,
            });
        }
        for active_id in mgr.active_port_ids() {
            if seen_ids.contains(&active_id) {
                continue;
            }
            let kind = serial::PortKind::of(&active_id);
            list.push(SnapshotPortInfo {
                alias: aliases.get(&active_id).and_then(|a| a.clone()),
                status: if mgr.connection_is_live(&active_id) {
                    "connected".to_string()
                } else {
                    "disconnected".to_string()
                },
                port_type: if kind == serial::PortKind::Real {
                    "real".to_string()
                } else {
                    "sim".to_string()
                },
                baud_rate: mgr.get_last_params(&active_id).map(|p| p.baud_rate),
                port_id: active_id,
            });
        }
        list
    };

    Ok(HostSnapshotData {
        app_version,
        platform: env::consts::OS.to_string(),
        arch: env::consts::ARCH.to_string(),
        local_endpoint,
        ports,
        remote_profiles,
        plugin_tools,
    })
}

pub fn render_host_snapshot_md(snapshot: &HostSnapshotData) -> String {
    let mut out = String::new();
    out.push_str("# HyperCom Host Environment Snapshot\n\n");
    out.push_str("Generated by HyperCom desktop app. Contains operational metadata only.\n\n");
    out.push_str("## Host Overview\n\n");
    out.push_str(&format!("- **App Version**: `{}`\n", snapshot.app_version));
    out.push_str(&format!(
        "- **Platform**: `{}/{}`\n",
        snapshot.platform, snapshot.arch
    ));
    out.push_str(&format!(
        "- **Local IPC Endpoint**: `{}`\n\n",
        snapshot.local_endpoint
    ));

    out.push_str("## Local Serial Ports\n\n");
    if snapshot.ports.is_empty() {
        out.push_str("_No local serial ports detected at snapshot time._\n\n");
    } else {
        out.push_str("| Port ID | Alias | Type | Status | Last Baud |\n");
        out.push_str("|---|---|---|---|---|\n");
        for p in &snapshot.ports {
            let alias = p.alias.as_deref().filter(|s| !s.is_empty()).unwrap_or("-");
            let baud = p
                .baud_rate
                .map(|b| b.to_string())
                .unwrap_or_else(|| "-".to_string());
            out.push_str(&format!(
                "| `{}` | {} | {} | {} | {} |\n",
                escape_md_cell(&p.port_id),
                escape_md_cell(alias),
                escape_md_cell(&p.port_type),
                escape_md_cell(&p.status),
                baud
            ));
        }
        out.push('\n');
    }

    out.push_str("## Paired Remote Profiles\n\n");
    if snapshot.remote_profiles.is_empty() {
        out.push_str("_No paired remote host profiles._\n\n");
    } else {
        out.push_str("| Profile ID | Label | Role | Status | Allow Loan | Device Plugins | Allowed Ports |\n");
        out.push_str("|---|---|---|---|---|---|---|\n");
        for rp in &snapshot.remote_profiles {
            let ports = if rp.ports.is_empty() {
                "*".to_string()
            } else {
                rp.ports.join(", ")
            };
            out.push_str(&format!(
                "| `{}` | {} | `{}` | {} | {} | {} | {} |\n",
                escape_md_cell(&rp.id),
                escape_md_cell(&rp.label),
                escape_md_cell(&rp.role),
                escape_md_cell(&rp.status),
                rp.allow_loan,
                rp.device_plugins,
                escape_md_cell(&ports)
            ));
        }
        out.push('\n');
    }

    out.push_str("## Exposed Plugin Tools\n\n");
    if snapshot.plugin_tools.is_empty() {
        out.push_str("_No plugin tools currently advertised._\n");
    } else {
        out.push_str("| Host | Plugin ID | Tool | Access | Mode | Accepts Artifacts |\n");
        out.push_str("|---|---|---|---|---|---|\n");
        for tool in &snapshot.plugin_tools {
            out.push_str(&format!(
                "| `{}` | `{}` | `{}` | `{}` | `{}` | {} |\n",
                escape_md_cell(&tool.host),
                escape_md_cell(&tool.plugin_id),
                escape_md_cell(&tool.tool),
                escape_md_cell(&tool.access),
                escape_md_cell(&tool.mode),
                tool.accepts_artifacts
            ));
        }
    }
    out
}

fn escape_md_cell(raw: &str) -> String {
    raw.replace('|', "\\|").replace(['\r', '\n'], " ")
}

enum KitEntryContent {
    Bytes(Vec<u8>),
    File(PathBuf),
}

struct KitEntry {
    rel_path: String,
    content: KitEntryContent,
    executable: bool,
}

fn build_readme(
    app_version: &str,
    mcp_command: &str,
    mcp_args: &[String],
    local_endpoint: &str,
    cli: Option<&ResolvedCliBinary>,
    in_user_path: bool,
) -> String {
    let platform = format!("{}/{}", env::consts::OS, env::consts::ARCH);
    let full_cmd = format!("{mcp_command} {}", mcp_args.join(" "));
    let mut snapshot_lines = vec![
        format!("localEndpoint: {local_endpoint}"),
        format!("inUserPath: {in_user_path}"),
    ];
    match cli {
        Some(bin) => {
            snapshot_lines.push(format!("cliSource: {}", bin.source));
            snapshot_lines.push(format!("cliPath: {}", bin.path.display()));
        }
        None => {
            snapshot_lines.push("cliSource: missing".to_string());
        }
    }
    README_TEMPLATE
        .replace("{{VERSION}}", app_version)
        .replace("{{PLATFORM}}", &platform)
        .replace("{{MCP_COMMAND}}", &full_cmd)
        .replace("{{ENV_SNAPSHOT}}", &snapshot_lines.join("\n"))
}

fn build_kit_entries(
    request: &ExportAgentKitRequest,
    app_version: &str,
    local_endpoint: &str,
    cli: Option<&ResolvedCliBinary>,
    in_user_path: bool,
    host_snapshot_md: Option<String>,
) -> Result<(Vec<KitEntry>, bool, Option<String>), CommandError> {
    let (mcp_command, mcp_args) = resolve_mcp_command_and_args(
        request.mcp_command_mode.trim(),
        request.include_binary,
        cli.map(|b| b.path.as_path()),
        in_user_path,
        request.profile_id.as_deref(),
        local_endpoint,
    )?;

    let readme = build_readme(
        app_version,
        &mcp_command,
        &mcp_args,
        local_endpoint,
        cli,
        in_user_path,
    );

    let mcp_json = render_mcp_json(&mcp_command, &mcp_args)?;
    let codex_toml = render_codex_toml(&mcp_command, &mcp_args);

    let mut entries = vec![
        KitEntry {
            rel_path: format!("skills/{SKILL_DIR_NAME}/SKILL.md"),
            content: KitEntryContent::Bytes(SKILL_MD.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: format!("skills/{SKILL_DIR_NAME}/references/cli-reference.md"),
            content: KitEntryContent::Bytes(REF_CLI_MD.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: format!("skills/{SKILL_DIR_NAME}/references/mcp-tools.md"),
            content: KitEntryContent::Bytes(REF_MCP_MD.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: format!("skills/{SKILL_DIR_NAME}/references/workflows.md"),
            content: KitEntryContent::Bytes(REF_WORKFLOWS_MD.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: "scripts/install.ps1".to_string(),
            content: KitEntryContent::Bytes(SCRIPT_INSTALL_PS1.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: "scripts/install.sh".to_string(),
            content: KitEntryContent::Bytes(SCRIPT_INSTALL_SH.as_bytes().to_vec()),
            executable: true,
        },
        KitEntry {
            rel_path: "README.md".to_string(),
            content: KitEntryContent::Bytes(readme.into_bytes()),
            executable: false,
        },
        KitEntry {
            rel_path: "mcp-configs/mcp-generic.json".to_string(),
            content: KitEntryContent::Bytes(mcp_json.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: "mcp-configs/cursor-mcp.json".to_string(),
            content: KitEntryContent::Bytes(mcp_json.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: "mcp-configs/claude-desktop.json".to_string(),
            content: KitEntryContent::Bytes(mcp_json.into_bytes()),
            executable: false,
        },
        KitEntry {
            rel_path: "mcp-configs/codex-config.toml".to_string(),
            content: KitEntryContent::Bytes(codex_toml.into_bytes()),
            executable: false,
        },
    ];

    if let Some(snapshot_md) = host_snapshot_md {
        entries.push(KitEntry {
            rel_path: format!("skills/{SKILL_DIR_NAME}/references/host-snapshot.md"),
            content: KitEntryContent::Bytes(snapshot_md.into_bytes()),
            executable: false,
        });
    }

    let (included_binary, binary_name) = match (request.include_binary, cli) {
        (true, Some(bin)) if bin.path.is_file() => {
            let name = cli_binary_name().to_string();
            entries.push(KitEntry {
                rel_path: format!("bin/{name}"),
                content: KitEntryContent::File(bin.path.clone()),
                executable: !cfg!(windows),
            });
            (true, Some(name))
        }
        _ => (false, None),
    };

    Ok((entries, included_binary, binary_name))
}

fn write_kit_entries_to_zip(dest: &Path, entries: &[KitEntry]) -> Result<(usize, u64), CommandError> {
    if dest.exists() && dest.is_dir() {
        return Err(CommandError::Io(format!(
            "Destination '{}' is a directory, expected a zip file path",
            dest.display()
        )));
    }
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|err| {
        CommandError::Io(format!("Failed to create {}: {err}", parent.display()))
    })?;

    let tmp_name = format!(
        ".agent-kit-{}.tmp",
        Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);

    let write_res = (|| -> Result<usize, CommandError> {
        let file = fs::File::create(&tmp_path).map_err(|err| {
            CommandError::Io(format!("Failed to create {}: {err}", tmp_path.display()))
        })?;
        let mut writer = zip::ZipWriter::new(BufWriter::new(file));

        for entry in entries {
            let mode = if entry.executable { 0o755 } else { 0o644 };
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated)
                .unix_permissions(mode);
            writer.start_file(&entry.rel_path, opts).map_err(|err| {
                CommandError::Io(format!("Failed to start zip entry '{}': {err}", entry.rel_path))
            })?;
            match &entry.content {
                KitEntryContent::Bytes(bytes) => {
                    writer.write_all(bytes).map_err(|err| {
                        CommandError::Io(format!(
                            "Failed to write zip entry '{}': {err}",
                            entry.rel_path
                        ))
                    })?;
                }
                KitEntryContent::File(src_path) => {
                    let mut src = fs::File::open(src_path).map_err(|err| {
                        CommandError::Io(format!(
                            "Failed to read binary '{}': {err}",
                            src_path.display()
                        ))
                    })?;
                    io::copy(&mut src, &mut writer).map_err(|err| {
                        CommandError::Io(format!(
                            "Failed to copy '{}' into zip: {err}",
                            src_path.display()
                        ))
                    })?;
                }
            }
        }

        let buf = writer
            .finish()
            .map_err(|err| CommandError::Io(format!("Failed to finalize zip archive: {err}")))?;
        let mut file = buf
            .into_inner()
            .map_err(|err| CommandError::Io(format!("Failed to flush zip buffer: {err}")))?;
        file.flush()
            .map_err(|err| CommandError::Io(format!("Failed to flush zip file: {err}")))?;
        Ok(entries.len())
    })();

    let count = match write_res {
        Ok(c) => c,
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(err);
        }
    };

    if let Err(err) = fs::rename(&tmp_path, dest) {
        let _ = fs::remove_file(&tmp_path);
        return Err(CommandError::Io(format!(
            "Failed to move zip archive into '{}': {err}",
            dest.display()
        )));
    }

    let total_bytes = fs::metadata(dest)
        .map(|m| m.len())
        .map_err(|err| CommandError::Io(format!("Failed to stat '{}': {err}", dest.display())))?;

    Ok((count, total_bytes))
}

fn write_kit_entries_to_directory(
    dest_dir: &Path,
    entries: &[KitEntry],
) -> Result<(usize, u64), CommandError> {
    if dest_dir.exists() && !dest_dir.is_dir() {
        return Err(CommandError::Io(format!(
            "Destination '{}' exists and is not a directory",
            dest_dir.display()
        )));
    }
    fs::create_dir_all(dest_dir).map_err(|err| {
        CommandError::Io(format!("Failed to create {}: {err}", dest_dir.display()))
    })?;

    let mut total_bytes = 0u64;
    for entry in entries {
        let target = dest_dir.join(&entry.rel_path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                CommandError::Io(format!("Failed to create {}: {err}", parent.display()))
            })?;
        }
        let size = match &entry.content {
            KitEntryContent::Bytes(bytes) => {
                fs::write(&target, bytes).map_err(|err| {
                    CommandError::Io(format!("Failed to write {}: {err}", target.display()))
                })?;
                bytes.len() as u64
            }
            KitEntryContent::File(src_path) => fs::copy(src_path, &target).map_err(|err| {
                CommandError::Io(format!(
                    "Failed to copy {} to {}: {err}",
                    src_path.display(),
                    target.display()
                ))
            })?,
        };
        if entry.executable {
            set_executable_if_unix(&target)?;
        }
        total_bytes = total_bytes.saturating_add(size);
    }

    Ok((entries.len(), total_bytes))
}

#[cfg(unix)]
fn set_executable_if_unix(path: &Path) -> Result<(), CommandError> {
    use std::os::unix::fs::PermissionsExt;
    let mut perms = fs::metadata(path)
        .map_err(|err| CommandError::Io(format!("Failed to stat {}: {err}", path.display())))?
        .permissions();
    perms.set_mode(0o755);
    fs::set_permissions(path, perms).map_err(|err| {
        CommandError::Io(format!("Failed to chmod {}: {err}", path.display()))
    })?;
    Ok(())
}

#[cfg(not(unix))]
fn set_executable_if_unix(_path: &Path) -> Result<(), CommandError> {
    Ok(())
}

pub fn export_agent_kit_sync(
    request: &ExportAgentKitRequest,
    app_version: &str,
    local_endpoint: &str,
    cli: Option<&ResolvedCliBinary>,
    in_user_path: bool,
    host_snapshot_md: Option<String>,
) -> Result<ExportAgentKitResultDto, CommandError> {
    let dest_trimmed = request.destination_path.trim();
    if dest_trimmed.is_empty() {
        return Err(CommandError::Other("destinationPath cannot be empty".into()));
    }
    let format = request.format.trim();
    if !matches!(format, "zip" | "directory") {
        return Err(CommandError::Other(format!(
            "Unsupported export format '{format}'; expected 'zip' or 'directory'"
        )));
    }

    let (entries, included_binary, binary_name) = build_kit_entries(
        request,
        app_version,
        local_endpoint,
        cli,
        in_user_path,
        host_snapshot_md,
    )?;

    let dest_path = PathBuf::from(dest_trimmed);
    let (file_count, total_bytes) = if format == "zip" {
        write_kit_entries_to_zip(&dest_path, &entries)?
    } else {
        write_kit_entries_to_directory(&dest_path, &entries)?
    };

    Ok(ExportAgentKitResultDto {
        output_path: dest_path.to_string_lossy().into_owned(),
        format: format.to_string(),
        included_binary,
        binary_name,
        file_count,
        total_bytes,
    })
}

pub async fn export_agent_kit(
    request: ExportAgentKitRequest,
    app: &AppHandle,
    state: &AppState,
) -> Result<ExportAgentKitResultDto, CommandError> {
    let app_version = app.package_info().version.to_string();
    let resource_dir = app.path().resource_dir().ok();
    let local_endpoint = state.control_hub.collaboration_status(None).await.local_endpoint;
    let host_snapshot_md = if request.include_snapshot {
        let snapshot = collect_host_snapshot(app, state).await?;
        Some(render_host_snapshot_md(&snapshot))
    } else {
        None
    };

    tokio::task::spawn_blocking(move || {
        let cli = resolve_cli_binary(resource_dir.as_deref());
        let (in_user_path, _) = check_user_path_status(cli.as_ref());
        export_agent_kit_sync(
            &request,
            &app_version,
            &local_endpoint,
            cli.as_ref(),
            in_user_path,
            host_snapshot_md,
        )
    })
    .await
    .map_err(|err| CommandError::Other(format!("Export agent kit panicked: {err}")))?
}

fn expand_home_prefix(raw: &str, home: Option<&Path>) -> PathBuf {
    if raw == "~" {
        if let Some(h) = home {
            return h.to_path_buf();
        }
    } else if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        if let Some(h) = home {
            return h.join(rest);
        }
    }
    PathBuf::from(raw)
}

pub fn resolve_skill_install_root(target_dir: &str) -> Result<PathBuf, CommandError> {
    let trimmed = target_dir.trim();
    if trimmed.is_empty() {
        return Err(CommandError::Other("targetDir cannot be empty".into()));
    }
    let home = dirs::home_dir();
    let path = expand_home_prefix(trimmed, home.as_deref());
    if path.file_name() == Some(OsStr::new(SKILL_DIR_NAME)) {
        Ok(path)
    } else {
        Ok(path.join(SKILL_DIR_NAME))
    }
}

pub fn install_agent_skill_sync(
    target_dir: &str,
    host_snapshot_md: Option<String>,
) -> Result<InstallAgentSkillResultDto, CommandError> {
    let install_root = resolve_skill_install_root(target_dir)?;

    let mut entries = vec![
        KitEntry {
            rel_path: "SKILL.md".to_string(),
            content: KitEntryContent::Bytes(SKILL_MD.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: "references/cli-reference.md".to_string(),
            content: KitEntryContent::Bytes(REF_CLI_MD.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: "references/mcp-tools.md".to_string(),
            content: KitEntryContent::Bytes(REF_MCP_MD.as_bytes().to_vec()),
            executable: false,
        },
        KitEntry {
            rel_path: "references/workflows.md".to_string(),
            content: KitEntryContent::Bytes(REF_WORKFLOWS_MD.as_bytes().to_vec()),
            executable: false,
        },
    ];
    if let Some(snapshot_md) = host_snapshot_md {
        entries.push(KitEntry {
            rel_path: "references/host-snapshot.md".to_string(),
            content: KitEntryContent::Bytes(snapshot_md.into_bytes()),
            executable: false,
        });
    }

    let (file_count, _) = write_kit_entries_to_directory(&install_root, &entries)?;
    let skill_file = install_root.join("SKILL.md");

    Ok(InstallAgentSkillResultDto {
        installed_dir: install_root.to_string_lossy().into_owned(),
        skill_file: skill_file.to_string_lossy().into_owned(),
        file_count,
    })
}

pub async fn install_agent_skill(
    request: InstallAgentSkillRequest,
    app: &AppHandle,
    state: &AppState,
) -> Result<InstallAgentSkillResultDto, CommandError> {
    let host_snapshot_md = if request.include_snapshot {
        let snapshot = collect_host_snapshot(app, state).await?;
        Some(render_host_snapshot_md(&snapshot))
    } else {
        None
    };

    tokio::task::spawn_blocking(move || {
        install_agent_skill_sync(&request.target_dir, host_snapshot_md)
    })
    .await
    .map_err(|err| CommandError::Other(format!("Install agent skill panicked: {err}")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::io::Read;

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("hypercom_{prefix}_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn path_entry_add_dedup_and_remove_helpers_behave_consistently() {
        let (added, changed) = add_path_entry(
            r"C:\Windows;C:\Tools",
            r"C:\Users\Test\HyperCom\bin",
            ';',
            true,
        );
        assert!(changed);
        assert_eq!(added, r"C:\Windows;C:\Tools;C:\Users\Test\HyperCom\bin");

        let (unchanged, changed2) =
            add_path_entry(&added, r"c:\users\test\hypercom\bin\", ';', true);
        assert!(!changed2);
        assert_eq!(unchanged, added);

        let (deduped, changed3) = add_path_entry(r"C:\A;c:\a\;C:\B", r"C:\A", ';', true);
        assert!(changed3);
        assert_eq!(deduped, r"C:\A;C:\B");

        assert!(contains_path_entry(
            r"C:\Windows;C:\Tools\",
            "c:/tools",
            ';',
            true
        ));
        assert!(!contains_path_entry("/usr/bin:/HOME/bin", "/home/bin", ':', false));

        let (removed, changed4) = remove_path_entry(&deduped, r"c:\a\", ';', true);
        assert!(changed4);
        assert_eq!(removed, r"C:\B");

        let (unchanged_remove, changed5) = remove_path_entry(&removed, r"C:\Missing", ';', true);
        assert!(!changed5);
        assert_eq!(unchanged_remove, removed);
    }

    #[test]
    fn mcp_config_rendering_handles_profile_host_and_toml_escaping() {
        let (cmd1, args1) = resolve_mcp_command_and_args(
            "installed-absolute",
            false,
            Some(Path::new(r#"C:\Program Files\HyperCom\hypercomctl.exe"#)),
            false,
            Some("lab-a"),
            "default",
        )
        .unwrap();
        assert_eq!(cmd1, r#"C:\Program Files\HyperCom\hypercomctl.exe"#);
        assert_eq!(args1, vec!["--profile", "lab-a", "mcp"]);

        let toml = render_codex_toml(&cmd1, &args1);
        assert!(toml.contains("[mcp_servers.hypercom]"));
        assert!(toml.contains(r#"command = "C:\\Program Files\\HyperCom\\hypercomctl.exe""#));
        assert!(toml.contains(r#"args = ["--profile", "lab-a", "mcp"]"#));

        let (cmd2, args2) =
            resolve_mcp_command_and_args("path", true, None, false, None, "bench-ipc").unwrap();
        assert_eq!(cmd2, "hypercomctl");
        assert_eq!(args2, vec!["--host", "bench-ipc", "mcp"]);

        let json_str = render_mcp_json(&cmd2, &args2).unwrap();
        let parsed: Value = serde_json::from_str(&json_str).unwrap();
        assert_eq!(parsed["mcpServers"]["hypercom"]["command"], "hypercomctl");
        assert_eq!(
            parsed["mcpServers"]["hypercom"]["args"],
            json!(["--host", "bench-ipc", "mcp"])
        );

        let (cmd3, args3) = resolve_mcp_command_and_args(
            "auto",
            true,
            Some(Path::new("/opt/hypercom/hypercomctl")),
            false,
            None,
            "default",
        )
        .unwrap();
        assert_eq!(cmd3, format!("./bin/{}", cli_binary_name()));
        assert_eq!(args3, vec!["mcp"]);

        let (cmd4, _) = resolve_mcp_command_and_args(
            "auto",
            false,
            Some(Path::new("/opt/hypercom/hypercomctl")),
            true,
            None,
            "default",
        )
        .unwrap();
        assert_eq!(cmd4, "hypercomctl");
    }

    #[test]
    fn export_agent_kit_zip_contains_expected_entries_snapshot_and_binary() {
        let root = make_temp_dir("kit_zip");
        let fake_bin = root.join(cli_binary_name());
        fs::write(&fake_bin, b"fake-hypercomctl-binary").unwrap();
        let zip_path = root.join("hypercom-agent-kit.zip");

        let cli = ResolvedCliBinary {
            path: fake_bin.clone(),
            source: "bundled",
        };
        let req = ExportAgentKitRequest {
            destination_path: zip_path.to_string_lossy().into_owned(),
            format: "zip".to_string(),
            include_binary: true,
            include_snapshot: true,
            mcp_command_mode: "auto".to_string(),
            profile_id: Some("lab-1".to_string()),
        };

        let result = export_agent_kit_sync(
            &req,
            "1.2.2",
            "default",
            Some(&cli),
            false,
            Some("# Snapshot\n\nSafe metadata".to_string()),
        )
        .unwrap();

        assert_eq!(result.format, "zip");
        assert!(result.included_binary);
        assert_eq!(result.binary_name.as_deref(), Some(cli_binary_name()));
        assert!(result.total_bytes > 0);
        assert!(zip_path.is_file());

        let file = fs::File::open(&zip_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        let mut names = Vec::new();
        for i in 0..archive.len() {
            names.push(archive.by_index(i).unwrap().name().to_string());
        }

        assert!(names.contains(&"skills/hypercom-serial/SKILL.md".to_string()));
        assert!(names.contains(&"skills/hypercom-serial/references/cli-reference.md".to_string()));
        assert!(names.contains(&"skills/hypercom-serial/references/mcp-tools.md".to_string()));
        assert!(names.contains(&"skills/hypercom-serial/references/workflows.md".to_string()));
        assert!(names.contains(&"skills/hypercom-serial/references/host-snapshot.md".to_string()));
        assert!(names.contains(&"mcp-configs/mcp-generic.json".to_string()));
        assert!(names.contains(&"mcp-configs/cursor-mcp.json".to_string()));
        assert!(names.contains(&"mcp-configs/claude-desktop.json".to_string()));
        assert!(names.contains(&"mcp-configs/codex-config.toml".to_string()));
        assert!(names.contains(&"scripts/install.ps1".to_string()));
        assert!(names.contains(&"scripts/install.sh".to_string()));
        assert!(names.contains(&"README.md".to_string()));
        let expected_bin_entry = format!("bin/{}", cli_binary_name());
        assert!(names.contains(&expected_bin_entry));
        assert_eq!(result.file_count, names.len());

        let mut readme = String::new();
        archive
            .by_name("README.md")
            .unwrap()
            .read_to_string(&mut readme)
            .unwrap();
        assert!(!readme.contains("{{VERSION}}"));
        assert!(!readme.contains("{{PLATFORM}}"));
        assert!(!readme.contains("{{MCP_COMMAND}}"));
        assert!(!readme.contains("{{ENV_SNAPSHOT}}"));
        assert!(readme.contains("--profile lab-1 mcp"));

        let mut codex = String::new();
        archive
            .by_name("mcp-configs/codex-config.toml")
            .unwrap()
            .read_to_string(&mut codex)
            .unwrap();
        assert!(codex.contains(r#"args = ["--profile", "lab-1", "mcp"]"#));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn export_agent_kit_directory_and_install_agent_skill_work_for_parent_and_leaf_dirs() {
        let root = make_temp_dir("kit_dir_skill");

        let kit_dir = root.join("kit-out");
        let req = ExportAgentKitRequest {
            destination_path: kit_dir.to_string_lossy().into_owned(),
            format: "directory".to_string(),
            include_binary: false,
            include_snapshot: false,
            mcp_command_mode: "path".to_string(),
            profile_id: None,
        };
        let export_res =
            export_agent_kit_sync(&req, "1.2.2", "default", None, true, None).unwrap();
        assert!(!export_res.included_binary);
        assert_eq!(export_res.binary_name, None);
        assert!(kit_dir.join("skills/hypercom-serial/SKILL.md").is_file());
        assert!(kit_dir.join("mcp-configs/mcp-generic.json").is_file());
        assert!(kit_dir.join("mcp-configs/codex-config.toml").is_file());
        assert!(kit_dir.join("README.md").is_file());
        assert!(!kit_dir
            .join("skills/hypercom-serial/references/host-snapshot.md")
            .exists());

        // Passing parent skills directory appends `hypercom-serial`
        let parent_skills = root.join("claude").join("skills");
        let res_parent =
            install_agent_skill_sync(&parent_skills.to_string_lossy(), None).unwrap();
        assert_eq!(res_parent.file_count, 4);
        assert!(parent_skills.join("hypercom-serial/SKILL.md").is_file());
        assert!(parent_skills
            .join("hypercom-serial/references/cli-reference.md")
            .is_file());
        assert!(!parent_skills
            .join("hypercom-serial/references/host-snapshot.md")
            .exists());

        // Passing leaf `.../hypercom-serial` installs directly without nesting
        let leaf_dir = root.join("codex").join("skills").join("hypercom-serial");
        let res_leaf = install_agent_skill_sync(
            &leaf_dir.to_string_lossy(),
            Some("# Host Snapshot\n".to_string()),
        )
        .unwrap();
        assert_eq!(res_leaf.file_count, 5);
        assert!(leaf_dir.join("SKILL.md").is_file());
        assert!(leaf_dir.join("references/host-snapshot.md").is_file());
        assert!(!leaf_dir.join("hypercom-serial").exists());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn host_snapshot_markdown_includes_operational_metadata_and_omits_secrets() {
        let snapshot = HostSnapshotData {
            app_version: "1.2.2".to_string(),
            platform: "windows".to_string(),
            arch: "x86_64".to_string(),
            local_endpoint: "default".to_string(),
            ports: vec![SnapshotPortInfo {
                port_id: "COM3".to_string(),
                alias: Some("MCU Debug".to_string()),
                status: "connected".to_string(),
                port_type: "real".to_string(),
                baud_rate: Some(115200),
            }],
            remote_profiles: vec![SnapshotProfileInfo {
                id: "lab-rack".to_string(),
                label: "Lab Rack".to_string(),
                role: "control".to_string(),
                status: "connected".to_string(),
                allow_loan: true,
                device_plugins: true,
                ports: vec!["COM7".to_string()],
            }],
            plugin_tools: vec![PluginToolDescriptorDto {
                host: "local".to_string(),
                host_label: None,
                plugin_id: "org.vendor.flasher".to_string(),
                plugin_name: "Flasher".to_string(),
                install_generation: "gen-1".to_string(),
                tool: "flash".to_string(),
                description: "Flash firmware".to_string(),
                access: "control".to_string(),
                mode: "job".to_string(),
                port_scoped: true,
                accepts_artifacts: true,
                input_schema: json!({"type": "object"}),
            }],
        };

        let md = render_host_snapshot_md(&snapshot);
        assert!(md.contains("COM3"));
        assert!(md.contains("MCU Debug"));
        assert!(md.contains("lab-rack"));
        assert!(md.contains("Lab Rack"));
        assert!(md.contains("org.vendor.flasher"));
        assert!(md.contains("flash"));
        assert!(!md.contains("certificate"));
        assert!(!md.contains("invite"));
    }
}
