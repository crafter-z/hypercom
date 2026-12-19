//! Host config, disk log, diagnostic log, simulation, and streamed serial file
//! transfer handlers for `ControlHub`.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget};
use tokio::sync::Notify;
use uuid::Uuid;

use hypercom_protocol::{
    Access, ConfigEntityDeleteDto, ConfigEntityMutationDto, ConfigSnapshotDto, ControlCommand,
    DiagLogResultDto, HostError, LogFileInfoDto, LogReadResultDto, PortRef,
    SerialFileTransferDto, MAX_FRAME_BYTES, MAX_LOG_READ_BYTES, MAX_POLL_MS,
    MAX_SERIAL_FILE_CHUNK_BYTES,
};

use crate::commands::{
    preserve_plugin_configs, run_streamed_file_send, set_simulation_enabled, CommandError,
    StreamedFileSendRequest,
};
use crate::config::{
    self, ConfigManager, HighlightRuleSetEntry, PortGroupEntry, PortMetaEntry, PortPresetEntry,
    PortToolConfigEntry, ProtocolTemplateEntry, SendCommandSetEntry, TriggerRuleEntry,
};

use super::dispatch::{require_local, resolve_target_host, TargetHost};
use super::{Actor, ControlHub, ControlPrincipal};

const FINISHED_TRANSFER_TTL_MS: i64 = 30 * 60 * 1000;
const MAX_FINISHED_TRANSFERS: usize = 256;
/// Keep serialized control replies comfortably below MAX_FRAME_BYTES (2 MiB).
const MAX_SAFE_REPLY_JSON_BYTES: usize = MAX_FRAME_BYTES - 64 * 1024;

fn truncate_diag_content_for_frame(mut content: String, max_json_bytes: usize) -> String {
    let fits = |s: &str| serde_json::to_vec(s).map(|b| b.len()).unwrap_or(usize::MAX) <= max_json_bytes;
    if fits(&content) {
        return content;
    }
    const MARKER: &str = "...[truncated older diagnostic log lines to fit control frame limit]...\n";
    let target_budget = max_json_bytes.saturating_sub(MARKER.len() * 2);
    while content.len() > 1 && !fits(&content) {
        let drop_at = (content.len() / 2).max(1);
        let mut split = drop_at;
        while split < content.len() && !content.is_char_boundary(split) {
            split += 1;
        }
        if let Some(nl) = content[split..].find('\n') {
            content.drain(..split + nl + 1);
        } else {
            content.drain(..split);
        }
        if content.len() <= target_budget && fits(&content) {
            break;
        }
    }
    if content.is_empty() {
        return MARKER.to_string();
    }
    format!("{MARKER}{content}")
}

#[derive(Clone)]
struct SerialFileTransferEntry {
    owner: ControlPrincipal,
    dto: SerialFileTransferDto,
    finished_at_ms: Option<i64>,
    notify: Arc<Notify>,
}

pub struct SerialFileSendRegistry {
    transfers: Mutex<HashMap<String, SerialFileTransferEntry>>,
}

impl Default for SerialFileSendRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl SerialFileSendRegistry {
    pub fn new() -> Self {
        Self {
            transfers: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn insert_running(&self, owner: ControlPrincipal, dto: SerialFileTransferDto) -> Arc<Notify> {
        let notify = Arc::new(Notify::new());
        if let Ok(mut guard) = self.transfers.lock() {
            Self::prune_locked(&mut guard);
            guard.insert(
                dto.transfer_id.clone(),
                SerialFileTransferEntry {
                    owner,
                    dto,
                    finished_at_ms: None,
                    notify: Arc::clone(&notify),
                },
            );
        }
        notify
    }

    pub(crate) fn update_progress(&self, transfer_id: &str, sent_bytes: u64, total_bytes: u64, generation: u64) {
        if let Ok(mut guard) = self.transfers.lock() {
            if let Some(entry) = guard.get_mut(transfer_id) {
                entry.dto.sent_bytes = sent_bytes;
                entry.dto.total_bytes = total_bytes;
                if generation > 0 {
                    entry.dto.generation = generation;
                }
                entry.notify.notify_waiters();
            }
        }
    }

    pub(crate) fn finish(
        &self,
        transfer_id: &str,
        state: &str,
        sent_bytes: Option<u64>,
        generation: Option<u64>,
        error: Option<String>,
    ) {
        if let Ok(mut guard) = self.transfers.lock() {
            if let Some(entry) = guard.get_mut(transfer_id) {
                entry.dto.state = state.to_string();
                if let Some(sent) = sent_bytes {
                    entry.dto.sent_bytes = sent;
                }
                if let Some(gen) = generation.filter(|g| *g > 0) {
                    entry.dto.generation = gen;
                }
                entry.dto.error = error;
                entry.finished_at_ms = Some(now_ms());
                entry.notify.notify_waiters();
            }
            Self::prune_locked(&mut guard);
        }
    }

    pub(crate) async fn poll(
        &self,
        owner: &ControlPrincipal,
        port_id: &str,
        transfer_id: &str,
        wait_ms: u64,
    ) -> Result<SerialFileTransferDto, HostError> {
        let clamped_wait = wait_ms.min(MAX_POLL_MS);
        let (snapshot, notify, terminal) = self.snapshot_for(owner, port_id, transfer_id)?;
        if terminal || clamped_wait == 0 {
            return Ok(snapshot);
        }
        let _ = tokio::time::timeout(Duration::from_millis(clamped_wait), notify.notified()).await;
        let (latest, _, _) = self.snapshot_for(owner, port_id, transfer_id)?;
        Ok(latest)
    }

    pub(crate) fn check_cancel_access(
        &self,
        owner: &ControlPrincipal,
        port_id: &str,
        transfer_id: &str,
    ) -> Result<bool, HostError> {
        let guard = self
            .transfers
            .lock()
            .map_err(|err| HostError::new("host_unavailable", err))?;
        let entry = guard.get(transfer_id).ok_or_else(|| {
            HostError::new("not_found", format!("file transfer '{transfer_id}' not found"))
        })?;
        if !matches!(owner, ControlPrincipal::Local) && &entry.owner != owner {
            return Err(HostError::new(
                "forbidden",
                format!("file transfer '{transfer_id}' belongs to another principal"),
            ));
        }
        if entry.dto.port_id != port_id {
            return Err(HostError::new(
                "invalid_request",
                format!("file transfer '{transfer_id}' does not belong to port '{port_id}'"),
            ));
        }
        Ok(entry.finished_at_ms.is_none())
    }

    fn snapshot_for(
        &self,
        owner: &ControlPrincipal,
        port_id: &str,
        transfer_id: &str,
    ) -> Result<(SerialFileTransferDto, Arc<Notify>, bool), HostError> {
        let guard = self
            .transfers
            .lock()
            .map_err(|err| HostError::new("host_unavailable", err))?;
        let entry = guard.get(transfer_id).ok_or_else(|| {
            HostError::new("not_found", format!("file transfer '{transfer_id}' not found"))
        })?;
        if !matches!(owner, ControlPrincipal::Local) && &entry.owner != owner {
            return Err(HostError::new(
                "forbidden",
                format!("file transfer '{transfer_id}' belongs to another principal"),
            ));
        }
        if entry.dto.port_id != port_id {
            return Err(HostError::new(
                "invalid_request",
                format!("file transfer '{transfer_id}' does not belong to port '{port_id}'"),
            ));
        }
        Ok((
            entry.dto.clone(),
            Arc::clone(&entry.notify),
            entry.finished_at_ms.is_some(),
        ))
    }

    fn prune_locked(transfers: &mut HashMap<String, SerialFileTransferEntry>) {
        let cutoff = now_ms().saturating_sub(FINISHED_TRANSFER_TTL_MS);
        transfers.retain(|_, entry| entry.finished_at_ms.is_none_or(|ts| ts >= cutoff));
        let finished_count = transfers
            .values()
            .filter(|entry| entry.finished_at_ms.is_some())
            .count();
        if finished_count > MAX_FINISHED_TRANSFERS {
            let mut finished: Vec<(String, i64)> = transfers
                .iter()
                .filter_map(|(id, entry)| entry.finished_at_ms.map(|ts| (id.clone(), ts)))
                .collect();
            finished.sort_by_key(|(_, ts)| *ts);
            let remove_count = finished_count - MAX_FINISHED_TRANSFERS;
            for (id, _) in finished.into_iter().take(remove_count) {
                transfers.remove(&id);
            }
        }
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn to_json<T: serde::Serialize>(val: T) -> Result<Value, HostError> {
    serde_json::to_value(val).map_err(|err| HostError::new("internal_error", err))
}

fn map_cmd_error(err: CommandError) -> HostError {
    match err {
        CommandError::Serial(msg) => {
            if msg.contains("generation") || msg.contains("changed") {
                HostError::new("generation_changed", msg)
            } else if msg.contains("not found") || msg.contains("Port not found") {
                HostError::new("not_found", msg)
            } else if msg.contains("already in progress") || msg.contains("occupied") {
                HostError::new("port_busy", msg)
            } else if msg.contains("not connected") || msg.contains("Not connected") {
                HostError::new("not_connected", msg)
            } else {
                HostError::new("serial_error", msg)
            }
        }
        CommandError::Io(msg) => HostError::new("io_error", msg),
        CommandError::Config(msg) => HostError::new("config_error", msg),
        CommandError::Log(msg) => HostError::new("log_error", msg),
        CommandError::Lock(msg) => HostError::new("host_unavailable", msg),
        CommandError::System(msg) => HostError::new("system_error", msg),
        CommandError::Other(msg) => {
            if msg.contains("only available in development") {
                HostError::new("forbidden", msg)
            } else {
                HostError::new("invalid_request", msg)
            }
        }
    }
}

fn merge_json_patch(target: &mut Value, patch: &Value) {
    match (target, patch) {
        (Value::Object(target_map), Value::Object(patch_map)) => {
            for (key, value) in patch_map {
                if value.is_null() {
                    target_map.remove(key);
                } else {
                    match target_map.get_mut(key) {
                        Some(existing) => merge_json_patch(existing, value),
                        None => {
                            let mut empty = Value::Object(serde_json::Map::new());
                            if value.is_object() {
                                merge_json_patch(&mut empty, value);
                                target_map.insert(key.clone(), empty);
                            } else {
                                target_map.insert(key.clone(), value.clone());
                            }
                        }
                    }
                }
            }
        }
        (target_slot, patch_val) => {
            *target_slot = patch_val.clone();
        }
    }
}

fn patch_attempts_plugin_configs_change(patch: &Value, current_cfg_json: &Value) -> bool {
    let current_plugins = current_cfg_json.get("pluginConfigs");
    if let Some(obj) = patch.as_object() {
        if let Some(proposed) = obj.get("pluginConfigs") {
            if current_plugins != Some(proposed) {
                return true;
            }
        }
        if let Some(entities) = obj.get("entities").and_then(Value::as_object) {
            if let Some(proposed) = entities.get("pluginConfigs") {
                if current_plugins != Some(proposed) {
                    return true;
                }
            }
        }
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConfigEntityKind {
    SendCommandSets,
    HighlightRuleSets,
    ProtocolTemplates,
    TriggerRules,
    PortPresets,
    PortToolConfigs,
    PortGroups,
    PortMeta,
}

impl ConfigEntityKind {
    fn parse(raw: &str) -> Result<Self, HostError> {
        match raw.trim() {
            "sendCommandSets" | "send_command_sets" | "commandSets" => Ok(Self::SendCommandSets),
            "highlightRuleSets" | "highlight_rule_sets" | "highlightSets" => {
                Ok(Self::HighlightRuleSets)
            }
            "protocolTemplates" | "protocol_templates" => Ok(Self::ProtocolTemplates),
            "triggerRules" | "trigger_rules" => Ok(Self::TriggerRules),
            "portPresets" | "port_presets" => Ok(Self::PortPresets),
            "portToolConfigs" | "port_tool_configs" => Ok(Self::PortToolConfigs),
            "portGroups" | "port_groups" => Ok(Self::PortGroups),
            "portMeta" | "port_meta" => Ok(Self::PortMeta),
            "pluginConfigs" | "plugin_configs" => Err(HostError::new(
                "forbidden",
                "pluginConfigs cannot be modified via control config API",
            )),
            other => Err(HostError::new(
                "invalid_request",
                format!("unknown config entity kind '{other}'"),
            )),
        }
    }

    fn canonical_name(self) -> &'static str {
        match self {
            Self::SendCommandSets => "sendCommandSets",
            Self::HighlightRuleSets => "highlightRuleSets",
            Self::ProtocolTemplates => "protocolTemplates",
            Self::TriggerRules => "triggerRules",
            Self::PortPresets => "portPresets",
            Self::PortToolConfigs => "portToolConfigs",
            Self::PortGroups => "portGroups",
            Self::PortMeta => "portMeta",
        }
    }
}

fn upsert_by_id<T>(
    items: &mut Vec<T>,
    mut entry: T,
    get_id: impl Fn(&T) -> &str,
    set_id: impl Fn(&mut T, String),
) -> String {
    let id = if get_id(&entry).trim().is_empty() {
        Uuid::new_v4().to_string()
    } else {
        get_id(&entry).trim().to_string()
    };
    set_id(&mut entry, id.clone());
    match items.iter_mut().find(|existing| get_id(existing) == id) {
        Some(slot) => *slot = entry,
        None => items.push(entry),
    }
    id
}

fn emit_config_updated(app: Option<&AppHandle>, cfg: &config::AppConfig) {
    let Some(app) = app else {
        return;
    };
    let _ = app.emit_to(
        EventTarget::webview_window("main"),
        "config:updated",
        json!({
            "source": "control",
            "config": cfg,
        }),
    );
}

fn normalize_rel_path(path: &Path, root: &Path) -> String {
    let stripped = path.strip_prefix(root).unwrap_or(path);
    stripped
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join("/")
}

fn scoped_existing_log_path(raw: &str, log_root: &Path) -> Result<PathBuf, HostError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(HostError::new("invalid_request", "log path cannot be empty"));
    }
    let root_canon = log_root.canonicalize().map_err(|err| {
        HostError::new("not_found", format!("log directory unavailable: {err}"))
    })?;
    let candidate = {
        let p = Path::new(trimmed);
        if p.is_relative() {
            root_canon.join(p)
        } else {
            p.to_path_buf()
        }
    };
    let meta = std::fs::symlink_metadata(&candidate).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            HostError::new("not_found", format!("log file not found: '{trimmed}'"))
        } else {
            HostError::new("io_error", format!("cannot stat log file '{trimmed}': {err}"))
        }
    })?;
    if meta.file_type().is_symlink() {
        return Err(HostError::new("forbidden", "log symlinks are not allowed"));
    }
    let target_canon = candidate.canonicalize().map_err(|err| {
        HostError::new("io_error", format!("cannot resolve log file '{trimmed}': {err}"))
    })?;
    if !target_canon.starts_with(&root_canon) {
        return Err(HostError::new(
            "forbidden",
            "log path is outside the configured log directory",
        ));
    }
    if !target_canon.is_file() {
        return Err(HostError::new(
            "invalid_request",
            format!("'{trimmed}' is not a regular file"),
        ));
    }
    Ok(target_canon)
}

impl ControlHub {
    fn require_config_manager(&self) -> Result<&Arc<Mutex<ConfigManager>>, HostError> {
        self.config_manager.get().ok_or_else(|| {
            HostError::new("host_unavailable", "configuration manager is not attached")
        })
    }

    fn apply_and_broadcast_config(&self, cfg: &config::AppConfig) {
        self.log_manager
            .apply_settings(&crate::logger::LogSettings::from_config(cfg));
        if let Some(diag) = self.diag_logger.get() {
            diag.set_enabled(cfg.diag_log_enabled);
        }
        emit_config_updated(self.app_handle().as_ref(), cfg);
    }

    pub(crate) fn handle_get_config(&self, actor: &Actor) -> Result<Value, HostError> {
        require_local(actor)?;
        let mgr_arc = self.require_config_manager()?;
        let mgr = mgr_arc
            .lock()
            .map_err(|err| HostError::new("host_unavailable", err))?;
        let dto = ConfigSnapshotDto {
            config_path: mgr.config_path().display().to_string(),
            config: serde_json::to_value(mgr.get_config())
                .map_err(|err| HostError::new("internal_error", err))?,
        };
        to_json(dto)
    }

    pub(crate) fn handle_patch_config(
        &self,
        patch: Value,
        expected_revision: Option<u64>,
        replace_all: Option<bool>,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        require_local(actor)?;
        if !patch.is_object() {
            return Err(HostError::new(
                "invalid_request",
                "config patch must be a JSON object",
            ));
        }
        let mgr_arc = self.require_config_manager()?;
        let (config_path, committed) = {
            let mut mgr = mgr_arc
                .lock()
                .map_err(|err| HostError::new("host_unavailable", err))?;
            let current = mgr.get_config().clone();
            if let Some(expected) = expected_revision {
                if current.revision != expected {
                    return Err(HostError::new(
                        "stale_revision",
                        format!(
                            "config revision mismatch: expected {}, current {}",
                            expected, current.revision
                        ),
                    ));
                }
            }
            let current_json = serde_json::to_value(&current)
                .map_err(|err| HostError::new("internal_error", err))?;
            if patch_attempts_plugin_configs_change(&patch, &current_json) {
                return Err(HostError::new(
                    "forbidden",
                    "pluginConfigs cannot be modified via control config API",
                ));
            }
            let merged_json = if replace_all.unwrap_or(false) {
                patch
            } else {
                let mut base = current_json;
                merge_json_patch(&mut base, &patch);
                base
            };
            let mut next_cfg: config::AppConfig =
                serde_json::from_value(merged_json).map_err(|err| {
                    HostError::new("invalid_request", format!("invalid config payload: {err}"))
                })?;
            preserve_plugin_configs(&mut next_cfg, &current, false);
            mgr.set_config(next_cfg)
                .map_err(|err| HostError::new("config_error", err))?;
            (
                mgr.config_path().display().to_string(),
                mgr.get_config().clone(),
            )
        };
        self.apply_and_broadcast_config(&committed);
        to_json(ConfigSnapshotDto {
            config_path,
            config: serde_json::to_value(&committed)
                .map_err(|err| HostError::new("internal_error", err))?,
        })
    }

    pub(crate) fn handle_upsert_config_entity(
        &self,
        raw_kind: &str,
        item: Value,
        expected_revision: Option<u64>,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        require_local(actor)?;
        let kind = ConfigEntityKind::parse(raw_kind)?;
        let mgr_arc = self.require_config_manager()?;
        let (committed, id, stored_item) = {
            let mut mgr = mgr_arc
                .lock()
                .map_err(|err| HostError::new("host_unavailable", err))?;
            if let Some(expected) = expected_revision {
                if mgr.get_config().revision != expected {
                    return Err(HostError::new(
                        "stale_revision",
                        format!(
                            "config revision mismatch: expected {}, current {}",
                            expected,
                            mgr.get_config().revision
                        ),
                    ));
                }
            }
            let previous = mgr.get_config().clone();
            let id = match kind {
                ConfigEntityKind::SendCommandSets => {
                    let entry: SendCommandSetEntry = serde_json::from_value(item).map_err(|err| {
                        HostError::new("invalid_request", format!("invalid SendCommandSet: {err}"))
                    })?;
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.send_command_sets,
                        entry,
                        |e| &e.id,
                        |e, id| e.id = id,
                    )
                }
                ConfigEntityKind::HighlightRuleSets => {
                    let entry: HighlightRuleSetEntry =
                        serde_json::from_value(item).map_err(|err| {
                            HostError::new(
                                "invalid_request",
                                format!("invalid HighlightRuleSet: {err}"),
                            )
                        })?;
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.highlight_rule_sets,
                        entry,
                        |e| &e.id,
                        |e, id| e.id = id,
                    )
                }
                ConfigEntityKind::ProtocolTemplates => {
                    let entry: ProtocolTemplateEntry =
                        serde_json::from_value(item).map_err(|err| {
                            HostError::new(
                                "invalid_request",
                                format!("invalid ProtocolTemplate: {err}"),
                            )
                        })?;
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.protocol_templates,
                        entry,
                        |e| &e.id,
                        |e, id| e.id = id,
                    )
                }
                ConfigEntityKind::TriggerRules => {
                    let entry: TriggerRuleEntry = serde_json::from_value(item).map_err(|err| {
                        HostError::new("invalid_request", format!("invalid TriggerRule: {err}"))
                    })?;
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.trigger_rules,
                        entry,
                        |e| &e.id,
                        |e, id| e.id = id,
                    )
                }
                ConfigEntityKind::PortPresets => {
                    let entry: PortPresetEntry = serde_json::from_value(item).map_err(|err| {
                        HostError::new("invalid_request", format!("invalid PortPreset: {err}"))
                    })?;
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.port_presets,
                        entry,
                        |e| &e.id,
                        |e, id| e.id = id,
                    )
                }
                ConfigEntityKind::PortToolConfigs => {
                    let entry: PortToolConfigEntry =
                        serde_json::from_value(item).map_err(|err| {
                            HostError::new(
                                "invalid_request",
                                format!("invalid PortToolConfig: {err}"),
                            )
                        })?;
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.port_tool_configs,
                        entry,
                        |e| &e.id,
                        |e, id| e.id = id,
                    )
                }
                ConfigEntityKind::PortGroups => {
                    let entry: PortGroupEntry = serde_json::from_value(item).map_err(|err| {
                        HostError::new("invalid_request", format!("invalid PortGroup: {err}"))
                    })?;
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.port_groups,
                        entry,
                        |e| &e.id,
                        |e, id| e.id = id,
                    )
                }
                ConfigEntityKind::PortMeta => {
                    let entry: PortMetaEntry = serde_json::from_value(item).map_err(|err| {
                        HostError::new("invalid_request", format!("invalid PortMeta: {err}"))
                    })?;
                    if entry.port_id.trim().is_empty() {
                        return Err(HostError::new(
                            "invalid_request",
                            "portMeta item requires a non-empty `portId`",
                        ));
                    }
                    upsert_by_id(
                        &mut mgr.get_config_mut().entities.port_meta,
                        entry,
                        |e| &e.port_id,
                        |e, id| e.port_id = id,
                    )
                }
            };
            ConfigManager::validate_and_clamp(mgr.get_config_mut());
            if let Err(err) = mgr.save() {
                *mgr.get_config_mut() = previous;
                return Err(HostError::new("config_error", err));
            }
            let committed = mgr.get_config().clone();
            let stored_item = find_entity_json(&committed, kind, &id);
            (committed, id, stored_item)
        };
        self.apply_and_broadcast_config(&committed);
        to_json(ConfigEntityMutationDto {
            kind: kind.canonical_name().to_string(),
            id,
            revision: committed.revision,
            item: stored_item,
        })
    }

    pub(crate) fn handle_delete_config_entity(
        &self,
        raw_kind: &str,
        id: &str,
        expected_revision: Option<u64>,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        require_local(actor)?;
        let kind = ConfigEntityKind::parse(raw_kind)?;
        let trimmed_id = id.trim();
        if trimmed_id.is_empty() {
            return Err(HostError::new("invalid_request", "entity id cannot be empty"));
        }
        let mgr_arc = self.require_config_manager()?;
        let (committed, deleted) = {
            let mut mgr = mgr_arc
                .lock()
                .map_err(|err| HostError::new("host_unavailable", err))?;
            if let Some(expected) = expected_revision {
                if mgr.get_config().revision != expected {
                    return Err(HostError::new(
                        "stale_revision",
                        format!(
                            "config revision mismatch: expected {}, current {}",
                            expected,
                            mgr.get_config().revision
                        ),
                    ));
                }
            }
            let previous = mgr.get_config().clone();
            let deleted = delete_entity_by_id(mgr.get_config_mut(), kind, trimmed_id);
            if deleted {
                if let Err(err) = mgr.save() {
                    *mgr.get_config_mut() = previous;
                    return Err(HostError::new("config_error", err));
                }
            }
            (mgr.get_config().clone(), deleted)
        };
        if deleted {
            self.apply_and_broadcast_config(&committed);
        }
        to_json(ConfigEntityDeleteDto {
            kind: kind.canonical_name().to_string(),
            id: trimmed_id.to_string(),
            revision: committed.revision,
            deleted,
        })
    }

    pub(crate) async fn handle_list_log_files(
        &self,
        port_id: Option<String>,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        if let Some(raw_port) = port_id.as_deref() {
            match PortRef::parse(raw_port)? {
                PortRef::Remote {
                    profile_id,
                    port_id: remote_port_id,
                } => {
                    if !actor.is_local() {
                        return Err(HostError::new(
                            "forbidden",
                            "remote clients cannot proxy to another remote host",
                        ));
                    }
                    let val = self
                        .forward_to_remote(
                            profile_id,
                            ControlCommand::ListLogFiles {
                                port_id: Some(remote_port_id.to_string()),
                            },
                        )
                        .await?;
                    let mut list: Vec<LogFileInfoDto> = serde_json::from_value(val)
                        .map_err(|err| HostError::new("protocol_mismatch", err))?;
                    for item in &mut list {
                        if let Ok(prefixed) = PortRef::format_remote(profile_id, &item.port_id) {
                            item.port_id = prefixed;
                        }
                    }
                    return to_json(list);
                }
                PortRef::Local(local_id) => {
                    actor.check_access(Access::Observe, Some(local_id))?;
                }
            }
        } else {
            actor.check_access(Access::Observe, None)?;
        }

        let log_manager = Arc::clone(&self.log_manager);
        let root = log_manager.get_directory();
        let files = tokio::task::spawn_blocking(move || log_manager.list_files())
            .await
            .map_err(|err| HostError::new("host_unavailable", format!("list logs panicked: {err}")))?
            .map_err(|err| HostError::new("log_error", err))?;

        let filter_port = port_id.as_deref();
        let mut out = Vec::new();
        for f in files {
            if let Some(target_port) = filter_port {
                if f.port_id != target_port {
                    continue;
                }
            }
            if !actor.is_local()
                && (f.port_id.is_empty()
                    || f.port_id == "unknown"
                    || actor.check_access(Access::Observe, Some(&f.port_id)).is_err())
            {
                continue;
            }
            let rel_path = normalize_rel_path(Path::new(&f.path), &root);
            out.push(LogFileInfoDto {
                path: f.path,
                rel_path,
                port_id: f.port_id,
                created_at: f.created_at,
                size: f.size,
            });
        }
        out.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| a.rel_path.cmp(&b.rel_path)));
        to_json(out)
    }

    pub(crate) async fn handle_read_log_file(
        &self,
        target: Option<String>,
        path: String,
        offset: Option<u64>,
        tail_bytes: Option<u64>,
        max_bytes: Option<usize>,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        if offset.is_some() && tail_bytes.is_some() {
            return Err(HostError::new(
                "invalid_request",
                "`offset` and `tailBytes` are mutually exclusive",
            ));
        }
        match resolve_target_host(target.as_deref(), actor)? {
            TargetHost::Remote(profile_id) => {
                self.forward_to_remote(
                    profile_id,
                    ControlCommand::ReadLogFile {
                        target: None,
                        path,
                        offset,
                        tail_bytes,
                        max_bytes,
                    },
                )
                .await
            }
            TargetHost::Local => {
                actor.check_access(Access::Observe, None)?;
                let log_manager = Arc::clone(&self.log_manager);
                let actor_clone = actor.clone();
                let limit = max_bytes.unwrap_or(64 * 1024).clamp(1, MAX_LOG_READ_BYTES);
                tokio::task::spawn_blocking(move || -> Result<LogReadResultDto, HostError> {
                    let root = log_manager.get_directory();
                    let target_canon = scoped_existing_log_path(&path, &root)?;
                    let root_canon = root.canonicalize().unwrap_or_else(|_| root.clone());
                    let active_port = log_manager.flush_active_file(&target_canon).ok().flatten();
                    let listed_port = if active_port.is_none() {
                        log_manager.list_files().ok().and_then(|files| {
                            files.into_iter().find_map(|entry| {
                                Path::new(&entry.path)
                                    .canonicalize()
                                    .ok()
                                    .filter(|p| p == &target_canon)
                                    .map(|_| entry.port_id)
                            })
                        })
                    } else {
                        None
                    };
                    let port_id = active_port
                        .or(listed_port)
                        .unwrap_or_else(|| "unknown".to_string());
                    if !actor_clone.is_local() {
                        if port_id.is_empty() || port_id == "unknown" {
                            return Err(HostError::new(
                                "forbidden",
                                "remote clients cannot read unattributed log files",
                            ));
                        }
                        actor_clone.check_access(Access::Observe, Some(&port_id))?;
                    }
                    let mut file = File::open(&target_canon).map_err(|err| {
                        HostError::new("io_error", format!("failed to open log file: {err}"))
                    })?;
                    let total_bytes = file
                        .metadata()
                        .map_err(|err| HostError::new("io_error", err))?
                        .len();
                    let start = match (offset, tail_bytes) {
                        (Some(off), None) => off.min(total_bytes),
                        (None, Some(tail)) => total_bytes.saturating_sub(tail.min(limit as u64)),
                        (None, None) => 0,
                        (Some(_), Some(_)) => unreachable!(),
                    };
                    file.seek(SeekFrom::Start(start))
                        .map_err(|err| HostError::new("io_error", err))?;
                    let to_read = (total_bytes.saturating_sub(start)).min(limit as u64) as usize;
                    let mut buf = vec![0u8; to_read];
                    if to_read > 0 {
                        let mut total_read = 0usize;
                        while total_read < to_read {
                            let n = file
                                .read(&mut buf[total_read..])
                                .map_err(|err| HostError::new("io_error", err))?;
                            if n == 0 {
                                buf.truncate(total_read);
                                break;
                            }
                            total_read += n;
                        }
                    }
                    let rel_path = normalize_rel_path(&target_canon, &root_canon);
                    let build_dto = |slice: &[u8]| {
                        let next_offset = start.saturating_add(slice.len() as u64);
                        let eof = next_offset >= total_bytes;
                        LogReadResultDto {
                            path: target_canon.to_string_lossy().into_owned(),
                            rel_path: rel_path.clone(),
                            port_id: port_id.clone(),
                            total_bytes,
                            offset: start,
                            next_offset,
                            eof,
                            data_base64: STANDARD.encode(slice),
                            text: String::from_utf8_lossy(slice).into_owned(),
                        }
                    };
                    let mut dto = build_dto(&buf);
                    while buf.len() > 1
                        && serde_json::to_vec(&dto)
                            .map(|b| b.len())
                            .unwrap_or(usize::MAX)
                            > MAX_SAFE_REPLY_JSON_BYTES
                    {
                        buf.truncate(buf.len() / 2);
                        dto = build_dto(&buf);
                    }
                    Ok(dto)
                })
                .await
                .map_err(|err| {
                    HostError::new("host_unavailable", format!("read log panicked: {err}"))
                })?
                .and_then(to_json)
            }
        }
    }

    pub(crate) async fn handle_start_logging(
        &self,
        port_id: &str,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        match super::dispatch::resolve_target_port(port_id, actor)? {
            super::dispatch::TargetPort::Remote {
                profile_id,
                port_id: remote_port_id,
                namespaced_port_id,
            } => {
                let mut val = self
                    .forward_to_remote(
                        profile_id,
                        ControlCommand::StartLogging {
                            port_id: remote_port_id.to_string(),
                        },
                    )
                    .await?;
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("portId".into(), Value::String(namespaced_port_id));
                }
                Ok(val)
            }
            super::dispatch::TargetPort::Local(local_id) => {
                actor.check_access(Access::Control, Some(local_id))?;
                let (format, encoding) = if let Some(mgr_arc) = self.config_manager.get() {
                    let mgr = mgr_arc
                        .lock()
                        .map_err(|err| HostError::new("host_unavailable", err))?;
                    let cfg = mgr.get_config();
                    (cfg.log_format.clone(), cfg.log_encoding.clone())
                } else {
                    ("string".to_string(), "UTF-8".to_string())
                };
                let log_manager = Arc::clone(&self.log_manager);
                let pid = local_id.to_string();
                tokio::task::spawn_blocking(move || {
                    log_manager.create_writer_with_encoding(&pid, &format, &encoding)
                })
                .await
                .map_err(|err| {
                    HostError::new("host_unavailable", format!("start logging panicked: {err}"))
                })?
                .map_err(|err| HostError::new("log_error", err))?;
                Ok(json!({ "portId": local_id, "logging": true }))
            }
        }
    }

    pub(crate) async fn handle_stop_logging(
        &self,
        port_id: &str,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        match super::dispatch::resolve_target_port(port_id, actor)? {
            super::dispatch::TargetPort::Remote {
                profile_id,
                port_id: remote_port_id,
                namespaced_port_id,
            } => {
                let mut val = self
                    .forward_to_remote(
                        profile_id,
                        ControlCommand::StopLogging {
                            port_id: remote_port_id.to_string(),
                        },
                    )
                    .await?;
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("portId".into(), Value::String(namespaced_port_id));
                }
                Ok(val)
            }
            super::dispatch::TargetPort::Local(local_id) => {
                actor.check_access(Access::Control, Some(local_id))?;
                let log_manager = Arc::clone(&self.log_manager);
                let pid = local_id.to_string();
                tokio::task::spawn_blocking(move || log_manager.close_writer(&pid))
                    .await
                    .map_err(|err| {
                        HostError::new("host_unavailable", format!("stop logging panicked: {err}"))
                    })?
                    .map_err(|err| HostError::new("log_error", err))?;
                Ok(json!({ "portId": local_id, "logging": false }))
            }
        }
    }

    pub(crate) fn handle_read_diag_log(
        &self,
        limit: Option<usize>,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        require_local(actor)?;
        let diag = self.diag_logger.get().ok_or_else(|| {
            HostError::new("host_unavailable", "diagnostic logger is not attached")
        })?;
        let lines_requested = limit.unwrap_or(2000).clamp(1, 20_000);
        let path_str = diag.file_path().display().to_string();
        let overhead = path_str.len().saturating_add(256);
        let content_budget = MAX_SAFE_REPLY_JSON_BYTES.saturating_sub(overhead);
        let content = truncate_diag_content_for_frame(diag.read(lines_requested), content_budget);
        to_json(DiagLogResultDto {
            path: path_str,
            enabled: diag.is_enabled(),
            lines_requested,
            content,
        })
    }

    pub(crate) fn handle_clear_diag_log(&self, actor: &Actor) -> Result<Value, HostError> {
        require_local(actor)?;
        let diag = self.diag_logger.get().ok_or_else(|| {
            HostError::new("host_unavailable", "diagnostic logger is not attached")
        })?;
        diag.clear();
        Ok(json!({ "cleared": true }))
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn handle_start_serial_file_send(
        self: &Arc<Self>,
        port_id: String,
        file_path: Option<String>,
        artifact_id: Option<String>,
        chunk_size: Option<usize>,
        delay_ms: Option<u64>,
        expected_generation: Option<u64>,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        match (file_path.as_deref(), artifact_id.as_deref()) {
            (Some(_), Some(_)) => {
                return Err(HostError::new(
                    "invalid_request",
                    "provide only one of `filePath` or `artifactId`",
                ));
            }
            (None, None) => {
                return Err(HostError::new(
                    "invalid_request",
                    "provide one of `filePath` or `artifactId`",
                ));
            }
            _ => {}
        }

        match super::dispatch::resolve_target_port(&port_id, actor)? {
            super::dispatch::TargetPort::Remote {
                profile_id,
                port_id: remote_port_id,
                namespaced_port_id,
            } => {
                if file_path.is_some() {
                    return Err(HostError::new(
                        "invalid_request",
                        "local `filePath` is not supported on remote ports; upload an artifact with `upload_artifact` and pass `artifactId`",
                    ));
                }
                let val = self
                    .forward_to_remote(
                        profile_id,
                        ControlCommand::StartSerialFileSend {
                            port_id: remote_port_id.to_string(),
                            file_path: None,
                            artifact_id,
                            chunk_size,
                            delay_ms,
                            expected_generation,
                        },
                    )
                    .await?;
                let mut dto: SerialFileTransferDto = serde_json::from_value(val)
                    .map_err(|err| HostError::new("protocol_mismatch", err))?;
                dto.port_id = namespaced_port_id;
                to_json(dto)
            }
            super::dispatch::TargetPort::Local(local_id) => {
                actor.check_access(Access::Write, Some(local_id))?;
                let resolved_path = if let Some(fp) = file_path {
                    require_local(actor)?;
                    fp
                } else {
                    let art_id = artifact_id.expect("checked above");
                    let (path, _info) =
                        self.artifact_store
                            .resolve(&actor.principal(), &art_id)
                            .ok_or_else(|| {
                                HostError::new(
                                    "not_found",
                                    format!("artifact '{art_id}' not found or expired"),
                                )
                            })?;
                    path.to_string_lossy().into_owned()
                };
                let serial_work = self.serial_work.get().ok_or_else(|| {
                    HostError::new("host_unavailable", "serial work coordinator is not attached")
                })?;
                let file_send_cancel = self.file_send_cancel.get().ok_or_else(|| {
                    HostError::new(
                        "host_unavailable",
                        "serial file send registry is not attached",
                    )
                })?;

                const MAX_FILE_SIZE: u64 = 100 * 1024 * 1024;
                let meta = tokio::fs::metadata(&resolved_path).await.map_err(|err| {
                    HostError::new("io_error", format!("failed to stat '{resolved_path}': {err}"))
                })?;
                if !meta.is_file() {
                    return Err(HostError::new(
                        "invalid_request",
                        format!("'{resolved_path}' is not a regular file"),
                    ));
                }
                if meta.len() > MAX_FILE_SIZE {
                    return Err(HostError::new(
                        "invalid_request",
                        format!("file exceeds {MAX_FILE_SIZE} byte limit"),
                    ));
                }
                let generation = {
                    let mgr = self
                        .serial_manager
                        .lock()
                        .map_err(|err| HostError::new("host_unavailable", err))?;
                    if let Some(expected) = expected_generation {
                        mgr.check_control_generation(local_id, expected)
                            .map_err(|err| HostError::new("generation_changed", err))?;
                    }
                    if !mgr.connection_is_live(local_id) {
                        return Err(HostError::new(
                            "not_connected",
                            format!("port '{local_id}' is not connected"),
                        ));
                    }
                    mgr.connection_generation(local_id).unwrap_or(0)
                };
                {
                    let sends = file_send_cancel
                        .lock()
                        .map_err(|err| HostError::new("host_unavailable", err))?;
                    if sends.contains_key(local_id) {
                        return Err(HostError::new(
                            "port_busy",
                            format!("file send already in progress for '{local_id}'"),
                        ));
                    }
                }

                let transfer_id = Uuid::new_v4().to_string();
                let effective_chunk = chunk_size
                    .unwrap_or(4096)
                    .clamp(1, MAX_SERIAL_FILE_CHUNK_BYTES);
                let effective_delay = delay_ms.unwrap_or(0).min(60_000);
                let initial_dto = SerialFileTransferDto {
                    transfer_id: transfer_id.clone(),
                    port_id: local_id.to_string(),
                    state: "running".to_string(),
                    sent_bytes: 0,
                    total_bytes: meta.len(),
                    generation,
                    error: None,
                };
                self.file_transfers
                    .insert_running(actor.principal(), initial_dto.clone());

                let hub = Arc::clone(self);
                let serial_work_arc = Arc::clone(serial_work);
                let cancel_map_arc = Arc::clone(file_send_cancel);
                let serial_mgr_arc = Arc::clone(&self.serial_manager);
                let log_mgr_arc = Arc::clone(&self.log_manager);
                let pid = local_id.to_string();
                let tid = transfer_id.clone();
                let app_opt = self.app_handle();
                let registry = Arc::clone(&self.file_transfers);
                let progress_cb: Arc<dyn Fn(usize, usize, u64) + Send + Sync> = {
                    let registry = Arc::clone(&registry);
                    let tid = transfer_id.clone();
                    Arc::new(move |sent, total, gen| {
                        registry.update_progress(&tid, sent as u64, total as u64, gen);
                    })
                };

                tokio::spawn(async move {
                    let outcome = run_streamed_file_send(StreamedFileSendRequest {
                        app: app_opt.as_ref(),
                        serial_work: &serial_work_arc,
                        file_send_cancel: &cancel_map_arc,
                        serial_manager: &serial_mgr_arc,
                        log_manager: &log_mgr_arc,
                        port_id: &pid,
                        path: &resolved_path,
                        chunk_size: effective_chunk,
                        delay_ms: effective_delay,
                        transfer_id: &tid,
                        expected_generation,
                        on_progress: Some(progress_cb),
                    })
                    .await;
                    match outcome {
                        Ok((sent, gen, cancelled)) => {
                            let state = if cancelled { "cancelled" } else { "completed" };
                            registry.finish(&tid, state, Some(sent as u64), Some(gen), None);
                            let note_text = if cancelled {
                                format!("[文件] 已取消发送 ({sent} bytes)")
                            } else {
                                format!("[文件] 发送完成 ({sent} bytes)")
                            };
                            let _ = hub.event_hub.publish_note(
                                &pid,
                                gen,
                                now_ms(),
                                note_text,
                                Some("control".to_string()),
                            );
                        }
                        Err(err) => {
                            let msg = err.to_string();
                            registry.finish(&tid, "failed", None, None, Some(msg));
                        }
                    }
                });

                to_json(initial_dto)
            }
        }
    }

    pub(crate) async fn handle_poll_serial_file_send(
        &self,
        port_id: &str,
        transfer_id: &str,
        wait_ms: u64,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        match super::dispatch::resolve_target_port(port_id, actor)? {
            super::dispatch::TargetPort::Remote {
                profile_id,
                port_id: remote_port_id,
                namespaced_port_id,
            } => {
                let val = self
                    .forward_to_remote(
                        profile_id,
                        ControlCommand::PollSerialFileSend {
                            port_id: remote_port_id.to_string(),
                            transfer_id: transfer_id.to_string(),
                            wait_ms,
                        },
                    )
                    .await?;
                let mut dto: SerialFileTransferDto = serde_json::from_value(val)
                    .map_err(|err| HostError::new("protocol_mismatch", err))?;
                dto.port_id = namespaced_port_id;
                to_json(dto)
            }
            super::dispatch::TargetPort::Local(local_id) => {
                actor.check_access(Access::Observe, Some(local_id))?;
                let dto = self
                    .file_transfers
                    .poll(&actor.principal(), local_id, transfer_id, wait_ms)
                    .await?;
                to_json(dto)
            }
        }
    }

    pub(crate) async fn handle_cancel_serial_file_send(
        &self,
        port_id: &str,
        transfer_id: &str,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        match super::dispatch::resolve_target_port(port_id, actor)? {
            super::dispatch::TargetPort::Remote {
                profile_id,
                port_id: remote_port_id,
                namespaced_port_id,
            } => {
                let mut val = self
                    .forward_to_remote(
                        profile_id,
                        ControlCommand::CancelSerialFileSend {
                            port_id: remote_port_id.to_string(),
                            transfer_id: transfer_id.to_string(),
                        },
                    )
                    .await?;
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("portId".into(), Value::String(namespaced_port_id));
                }
                Ok(val)
            }
            super::dispatch::TargetPort::Local(local_id) => {
                actor.check_access(Access::Write, Some(local_id))?;
                let active =
                    self.file_transfers
                        .check_cancel_access(&actor.principal(), local_id, transfer_id)?;
                let mut signalled = false;
                if active {
                    if let Some(sends_arc) = self.file_send_cancel.get() {
                        let guard = sends_arc
                            .lock()
                            .map_err(|err| HostError::new("host_unavailable", err))?;
                        if let Some(entry) = guard.get(local_id) {
                            if entry.transfer_id == transfer_id {
                                entry.cancel.store(true, Ordering::Release);
                                signalled = true;
                            }
                        }
                    }
                }
                Ok(json!({
                    "portId": local_id,
                    "transferId": transfer_id,
                    "cancelled": signalled,
                }))
            }
        }
    }

    pub(crate) async fn handle_set_simulation(
        &self,
        enabled: bool,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        require_local(actor)?;
        set_simulation_enabled(&self.serial_manager, enabled)
            .await
            .map_err(map_cmd_error)?;
        Ok(json!({ "enabled": enabled }))
    }

    pub(crate) async fn handle_host_ui_action(
        &self,
        action: &str,
        payload: Value,
        actor: &Actor,
    ) -> Result<Value, HostError> {
        require_local(actor)?;
        let app = self
            .app_handle()
            .ok_or_else(|| HostError::new("host_unavailable", "application window is not ready"))?;
        self.host_ui_bridge.call(&app, action, payload).await
    }
}

fn find_entity_json(cfg: &config::AppConfig, kind: ConfigEntityKind, id: &str) -> Value {
    let val = match kind {
        ConfigEntityKind::SendCommandSets => cfg
            .entities
            .send_command_sets
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
        ConfigEntityKind::HighlightRuleSets => cfg
            .entities
            .highlight_rule_sets
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
        ConfigEntityKind::ProtocolTemplates => cfg
            .entities
            .protocol_templates
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
        ConfigEntityKind::TriggerRules => cfg
            .entities
            .trigger_rules
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
        ConfigEntityKind::PortPresets => cfg
            .entities
            .port_presets
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
        ConfigEntityKind::PortToolConfigs => cfg
            .entities
            .port_tool_configs
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
        ConfigEntityKind::PortGroups => cfg
            .entities
            .port_groups
            .iter()
            .find(|e| e.id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
        ConfigEntityKind::PortMeta => cfg
            .entities
            .port_meta
            .iter()
            .find(|e| e.port_id == id)
            .and_then(|e| serde_json::to_value(e).ok()),
    };
    val.unwrap_or(Value::Null)
}

fn delete_entity_by_id(cfg: &mut config::AppConfig, kind: ConfigEntityKind, id: &str) -> bool {
    let (before, after) = match kind {
        ConfigEntityKind::SendCommandSets => {
            let before = cfg.entities.send_command_sets.len();
            cfg.entities.send_command_sets.retain(|e| e.id != id);
            (before, cfg.entities.send_command_sets.len())
        }
        ConfigEntityKind::HighlightRuleSets => {
            let before = cfg.entities.highlight_rule_sets.len();
            cfg.entities.highlight_rule_sets.retain(|e| e.id != id);
            (before, cfg.entities.highlight_rule_sets.len())
        }
        ConfigEntityKind::ProtocolTemplates => {
            let before = cfg.entities.protocol_templates.len();
            cfg.entities.protocol_templates.retain(|e| e.id != id);
            (before, cfg.entities.protocol_templates.len())
        }
        ConfigEntityKind::TriggerRules => {
            let before = cfg.entities.trigger_rules.len();
            cfg.entities.trigger_rules.retain(|e| e.id != id);
            (before, cfg.entities.trigger_rules.len())
        }
        ConfigEntityKind::PortPresets => {
            let before = cfg.entities.port_presets.len();
            cfg.entities.port_presets.retain(|e| e.id != id);
            (before, cfg.entities.port_presets.len())
        }
        ConfigEntityKind::PortToolConfigs => {
            let before = cfg.entities.port_tool_configs.len();
            cfg.entities.port_tool_configs.retain(|e| e.id != id);
            (before, cfg.entities.port_tool_configs.len())
        }
        ConfigEntityKind::PortGroups => {
            let before = cfg.entities.port_groups.len();
            cfg.entities.port_groups.retain(|e| e.id != id);
            (before, cfg.entities.port_groups.len())
        }
        ConfigEntityKind::PortMeta => {
            let before = cfg.entities.port_meta.len();
            cfg.entities.port_meta.retain(|e| e.port_id != id);
            (before, cfg.entities.port_meta.len())
        }
    };
    after < before
}
