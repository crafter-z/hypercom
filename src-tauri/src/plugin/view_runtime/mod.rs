pub(crate) mod resources;
mod timeline;
#[cfg(windows)]
mod windows;

use crate::{
    commands::CommandError,
    plugin::{self, UiView},
    AppState,
};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use std::time::Instant;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
};
#[cfg(windows)]
use tauri::Emitter;
use tauri::Manager;

pub const MAX_MESSAGE_BYTES: usize = 256 * 1024;
/// Page -> native binary frames get their own token bucket instead of the
/// ordinary interaction bucket (ACK pacing must not be starved by page
/// interactions), but they must not be completely unthrottled either: every
/// frame is parsed/emitted on the native UI thread.
#[cfg(any(windows, test))]
pub const BINARY_MESSAGE_RATE_PER_SECOND: f64 = 512.0;
#[cfg(any(windows, test))]
pub const BINARY_MESSAGE_BURST: f64 = 1024.0;
/// Cheap pre-parse bounds: both of our senders use UUIDs (36 chars), a bounded
/// upper seq keeps malformed page values from being forwarded to the frontend.
pub const MAX_BINARY_TRANSFER_ID_LEN: usize = 128;
pub const MAX_BINARY_SEQ: u64 = 16_777_216;
#[cfg(any(windows, test))]
const TIMELINE_PREVIEW_RATE: f64 = 20.0;
#[cfg(any(windows, test))]
const TIMELINE_CONTROL_RATE: f64 = 64.0;
#[cfg(any(windows, test))]
const INTERACTION_RATE: f64 = 64.0;
#[cfg(any(windows, test))]
const INTERACTION_BUSY_RATE: f64 = 16.0;
#[cfg(any(windows, test))]
const PAGE_MESSAGE_BYTES: usize = 16 * 1024;
// Preserve the original application envelope, allowing only fixed receipt metadata.
#[cfg(any(windows, test))]
const INTERACTION_METADATA_BYTES: usize = 76;

/// Simple monotonic token bucket (fractional refill, capped burst).
#[cfg(any(windows, test))]
struct TokenBucket {
    tokens: f64,
    updated: Instant,
}
#[cfg(any(windows, test))]
impl TokenBucket {
    fn new(burst: f64) -> Self {
        Self {
            tokens: burst,
            updated: Instant::now(),
        }
    }
    fn try_take(&mut self, rate: f64, burst: f64) -> bool {
        self.try_take_at(rate, burst, Instant::now())
    }
    fn try_take_at(&mut self, rate: f64, burst: f64, now: Instant) -> bool {
        let elapsed = now.saturating_duration_since(self.updated).as_secs_f64();
        self.tokens = (self.tokens + elapsed * rate).min(burst);
        self.updated = now;
        if self.tokens < 1.0 {
            return false;
        }
        self.tokens -= 1.0;
        true
    }
}

#[cfg(any(windows, test))]
struct InteractionRate {
    messages: TokenBucket,
    busy_receipts: TokenBucket,
}
#[cfg(any(windows, test))]
#[derive(Debug, PartialEq, Eq)]
enum InteractionAdmission {
    Forward,
    Busy,
    Drop,
}
#[cfg(any(windows, test))]
impl InteractionRate {
    fn new() -> Self {
        Self {
            messages: TokenBucket::new(INTERACTION_RATE),
            busy_receipts: TokenBucket::new(INTERACTION_BUSY_RATE),
        }
    }
    fn take(&mut self, now: Instant) -> InteractionAdmission {
        if self
            .messages
            .try_take_at(INTERACTION_RATE, INTERACTION_RATE, now)
        {
            InteractionAdmission::Forward
        } else if self
            .busy_receipts
            .try_take_at(INTERACTION_BUSY_RATE, INTERACTION_BUSY_RATE, now)
        {
            InteractionAdmission::Busy
        } else {
            InteractionAdmission::Drop
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub plugin_id: String,
    pub install_generation: String,
    pub view_id: String,
    pub tab_id: String,
    pub placement: String,
    pub bound_port_id: Option<String>,
    pub tab_session_id: String,
    pub view_instance_id: String,
    #[serde(default)]
    pub port_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_window: Option<String>,
    pub worker_epoch: u64,
    pub stream_epoch: u64,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OcclusionRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub zoom_percent: f64,
    #[cfg_attr(not(windows), allow(dead_code))]
    #[serde(default)]
    pub input_blocked: bool,
}

#[derive(Default)]
struct DocumentState {
    current: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalServiceBinding {
    pub port: u16,
    pub token: Option<String>,
    pub allowed_methods: Vec<String>,
}
pub fn validate_local_service_binding(
    service_id: &str,
    port: u16,
    token: Option<&str>,
    allowed_methods: Option<&[String]>,
) -> Result<LocalServiceBinding, String> {
    if service_id.is_empty()
        || service_id.len() > 64
        || !service_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("invalid service id".into());
    }
    if port < 1024 {
        return Err("invalid service port".into());
    }
    if token.is_some_and(|t| {
        t.is_empty() || t.len() > 512 || !t.bytes().all(|b| (0x21..=0x7e).contains(&b))
    }) {
        return Err("invalid service token".into());
    }
    let defaults = vec!["GET".into(), "POST".into()];
    let methods = allowed_methods.unwrap_or(&defaults);
    if methods.is_empty()
        || methods
            .iter()
            .any(|m| !["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"].contains(&m.as_str()))
    {
        return Err("invalid service methods".into());
    }
    let mut unique = Vec::new();
    for method in methods {
        if !unique.contains(method) {
            unique.push(method.clone());
        }
    }
    Ok(LocalServiceBinding {
        port,
        token: token.map(str::to_owned),
        allowed_methods: unique,
    })
}
pub const MAX_FAST_BINARY_ENTRY_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_FAST_BINARY_SESSION_BYTES: usize = 512 * 1024 * 1024;
pub const MAX_FAST_BINARY_ENTRIES: usize = 8;
const FAST_BINARY_TTL: Duration = Duration::from_secs(60);
struct StagedBinary {
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    document_id: String,
    bytes: Vec<u8>,
    expires_at: Instant,
}
#[derive(Default)]
pub struct FastBinaryStore {
    entries: Mutex<HashMap<String, StagedBinary>>,
}
impl FastBinaryStore {
    pub fn stage(
        &self,
        transfer_id: String,
        document_id: String,
        bytes: Vec<u8>,
    ) -> Result<(), String> {
        let mut entries = self.entries.lock().map_err(|e| e.to_string())?;
        entries.retain(|_, e| e.expires_at > Instant::now());
        if entries.contains_key(&transfer_id)
            || bytes.len() > MAX_FAST_BINARY_ENTRY_BYTES
            || entries.len() >= MAX_FAST_BINARY_ENTRIES
            || entries.values().map(|e| e.bytes.len()).sum::<usize>() + bytes.len()
                > MAX_FAST_BINARY_SESSION_BYTES
        {
            return Err("fast binary capacity exceeded or duplicate transfer".into());
        }
        entries.insert(
            transfer_id,
            StagedBinary {
                document_id,
                bytes,
                expires_at: Instant::now() + FAST_BINARY_TTL,
            },
        );
        Ok(())
    }
    #[cfg(any(windows, test))]
    pub fn take(&self, transfer_id: &str, expected_document_id: Option<&str>) -> Option<Vec<u8>> {
        let mut entries = self.entries.lock().ok()?;
        entries.retain(|_, e| e.expires_at > Instant::now());
        if expected_document_id
            .is_some_and(|id| entries.get(transfer_id).is_none_or(|e| e.document_id != id))
        {
            return None;
        }
        entries.remove(transfer_id).map(|e| e.bytes)
    }
    pub fn remove(&self, id: &str) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }
    pub fn clear(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}
pub struct Session {
    pub local_services: Arc<Mutex<HashMap<String, LocalServiceBinding>>>,
    pub fast_binary: Arc<FastBinaryStore>,
    pub binding: Binding,
    pub alive: Arc<AtomicBool>,
    permission: Option<&'static str>,
    pub trusted_web: bool,
    /// Plugin-level `clipboard` grant, frozen into this view's Permissions-Policy
    /// and native paste policy at creation. Revoking it retires the view.
    pub clipboard: bool,
    pub projected: bool,
    #[cfg(windows)]
    interaction_rate: Mutex<InteractionRate>,
    #[cfg(any(windows, test))]
    control_rate: Mutex<TokenBucket>,
    #[cfg(any(windows, test))]
    timeline_preview_rate: Mutex<TokenBucket>,
    #[cfg(any(windows, test))]
    timeline_control_rate: Mutex<TokenBucket>,
    /// Once set, the first binary rate-limit violation has already retired the
    /// view via `native_error`; later hostile frames must stay silent.
    #[cfg(windows)]
    binary_rate_reported: AtomicBool,
    document: Mutex<DocumentState>,
}
impl Session {
    /// Each top-level navigation retires the previous document identity before
    /// any new page can report ready, so old ACKs/data can never initialize it.
    #[cfg(any(windows, test))]
    pub fn begin_document(&self, id: &str) {
        self.fast_binary.clear();
        if let Ok(mut document) = self.document.lock() {
            document.current = Some(id.to_string());
        }
    }
    #[cfg(windows)]
    pub fn current_document(&self) -> Option<String> {
        self.document
            .lock()
            .ok()
            .and_then(|document| document.current.clone())
    }
    fn accepts_document(&self, id: &str) -> bool {
        self.document
            .lock()
            .map(|document| document.current.as_deref() == Some(id))
            .unwrap_or(false)
    }
}
#[derive(Default)]
struct Registry {
    live: HashMap<String, Arc<Session>>,
    #[cfg(any(windows, test))]
    binary_rates: HashMap<String, TokenBucket>,
}
fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(Mutex::default);
    &REGISTRY
}

pub fn require_main(source: &tauri::Webview) -> Result<(), CommandError> {
    if source.label() != "main" || source.window().label() != "main" {
        return Err(CommandError::Other(
            "插件视图命令仅允许主 WebView 调用".into(),
        ));
    }
    Ok(())
}
fn error(message: impl Into<String>) -> CommandError {
    CommandError::Other(message.into())
}

fn authorized(app: &tauri::AppHandle, session: &Session) -> bool {
    if !session.alive.load(Ordering::Acquire) {
        return false;
    }
    if session.projected {
        return true;
    }
    let state = app.state::<AppState>();
    let Ok(manager) = state.config_manager.lock() else {
        return false;
    };
    manager
        .get_config()
        .entities
        .plugin_configs
        .iter()
        .any(|entry| {
            entry.id == session.binding.plugin_id
                && entry.enabled
                && entry.install_generation == session.binding.install_generation
                && (!session.trusted_web || entry.trusted_web_granted)
                && entry.granted_permissions.iter().any(|p| p == "ui:view")
                && session.permission.is_none_or(|permission| {
                    entry.granted_permissions.iter().any(|p| p == permission)
                })
                && (!session.clipboard
                    || entry.granted_permissions.iter().any(|p| p == "clipboard"))
        })
}
fn session(id: &str, app: &tauri::AppHandle) -> Result<Arc<Session>, CommandError> {
    let session = registry()
        .lock()
        .map_err(|e| error(e.to_string()))?
        .live
        .get(id)
        .cloned()
        .ok_or_else(|| error("视图实例已失效"))?;
    if !authorized(app, &session) {
        return Err(error("视图授权或安装代次已失效"));
    }
    Ok(session)
}

pub async fn create(
    source: tauri::Webview,
    state: &AppState,
    binding: Binding,
) -> Result<(), CommandError> {
    require_main(&source)?;
    for identity in [
        &binding.view_instance_id,
        &binding.tab_session_id,
        &binding.tab_id,
        &binding.install_generation,
    ] {
        if uuid::Uuid::parse_str(identity).is_err() {
            return Err(error("视图会话身份必须为 UUID"));
        }
    }
    plugin::validate_plugin_id(&binding.plugin_id).map_err(error)?;
    let _io = crate::commands::acquire_plugin_io(state).await?;
    // Snapshot memory-only authority under config lock. Full resource reads must
    // never block unrelated configuration saves while holding that lock.
    let (plugins_dir, entry) = {
        let manager = state
            .config_manager
            .lock()
            .map_err(|e| error(e.to_string()))?;
        let entry = manager
            .get_config()
            .entities
            .plugin_configs
            .iter()
            .find(|e| e.id == binding.plugin_id)
            .cloned()
            .ok_or_else(|| error("插件未安装"))?;
        if !entry.enabled || entry.install_generation != binding.install_generation {
            return Err(error("插件未启用或安装代次失效"));
        }
        (manager.plugins_dir().to_path_buf(), entry)
    };
    let dir = plugins_dir.join(&binding.plugin_id);
    let manifest_dir = dir.clone();
    let manifest = tokio::task::spawn_blocking(move || plugin::load_manifest_lite(&manifest_dir))
        .await
        .map_err(|e| error(e.to_string()))?
        .map_err(error)?;
    if manifest.id != binding.plugin_id {
        return Err(error("插件目录身份不匹配"));
    }
    let declaration = manifest
        .ui
        .as_ref()
        .and_then(|ui| ui.views.iter().find(|v| v.id == binding.view_id))
        .ok_or_else(|| error("未声明视图"))?
        .clone();
    if declaration.is_trusted_web() && !entry.trusted_web_granted {
        return Err(error("可信网页尚未获得独立授权"));
    }
    for permission in std::iter::once("ui:view").chain(input_permission(&declaration)) {
        if !manifest.permissions.iter().any(|p| p == permission)
            || !entry.granted_permissions.iter().any(|p| p == permission)
        {
            return Err(error(format!("视图缺少权限 {permission}")));
        }
    }
    // The plugin-level clipboard grant is the only path that relaxes isolated
    // view clipboard policy. Freeze it here: the Permissions-Policy response
    // header cannot be changed for an already loaded document, so a later grant
    // or revoke retires the view instead of mutating it in place.
    let clipboard = manifest.permissions.iter().any(|p| p == "clipboard")
        && entry.granted_permissions.iter().any(|p| p == "clipboard");
    validate_binding(&binding, &declaration)?;
    if binding.bound_port_id.is_some() {
        let mode = binding
            .port_mode
            .as_deref()
            .ok_or_else(|| error("视图缺少当前端口工作模式"))?;
        if !["trx", "tty"].contains(&mode) || !declaration.modes.iter().any(|m| m == mode) {
            return Err(error("视图不支持端口工作模式"));
        }
    } else if binding.port_mode.is_some() {
        return Err(error("无端口视图不得声明端口模式"));
    }
    let web_data_dir = if declaration.is_trusted_web() {
        Some(
            plugin::web_data_dir(
                &plugins_dir,
                &binding.plugin_id,
                &binding.install_generation,
            )
            .map_err(error)?,
        )
    } else {
        None
    };
    if let Some(port) = binding.bound_port_id.clone() {
        if hypercom_protocol::PortRef::is_remote_str(&port) {
            let remote_ports = state.remote_clients.list_available_remote_ports();
            if !remote_ports.iter().any(|candidate| candidate.id == port) {
                return Err(error("视图绑定端口不存在"));
            }
        } else {
            let manager = state.serial_manager.clone();
            let ports =
                tokio::task::spawn_blocking(move || crate::serial::list_ports_blocking(&manager))
                    .await
                    .map_err(|e| error(e.to_string()))?
                    .map_err(|e| error(e.to_string()))?;
            if !ports.iter().any(|candidate| candidate.id == port) {
                return Err(error("视图绑定端口不存在"));
            }
        }
    }
    // Validate and snapshot only the selected view, once, off the async worker.
    // Install/enable/reload retain their complete package validation boundary.
    let resource_view = declaration.clone();
    let resources =
        tokio::task::spawn_blocking(move || resources::snapshot_lazy(&dir, &resource_view))
            .await
            .map_err(|e| error(e.to_string()))?
            .map_err(error)?;
    let session = Arc::new(Session {
        binding,
        alive: Arc::new(AtomicBool::new(true)),
        trusted_web: declaration.is_trusted_web(),
        clipboard,
        projected: false,
        permission: input_permission(&declaration),
        // Only the native Windows backend receives page callbacks. Keep the pure
        // rate-limit and document checks available to tests on every platform.
        #[cfg(windows)]
        interaction_rate: Mutex::new(InteractionRate::new()),
        #[cfg(any(windows, test))]
        control_rate: Mutex::new(TokenBucket::new(128.0)),
        #[cfg(any(windows, test))]
        timeline_preview_rate: Mutex::new(TokenBucket::new(TIMELINE_PREVIEW_RATE)),
        #[cfg(any(windows, test))]
        timeline_control_rate: Mutex::new(TokenBucket::new(TIMELINE_CONTROL_RATE)),
        #[cfg(windows)]
        binary_rate_reported: AtomicBool::new(false),
        document: Mutex::new(DocumentState::default()),
        local_services: Arc::new(Mutex::new(HashMap::new())),
        fast_binary: Arc::new(FastBinaryStore::default()),
    });
    if !authorized(source.app_handle(), &session) {
        return Err(error("视图创建期间授权或安装代次已失效"));
    }
    {
        let mut registry = registry().lock().map_err(|e| error(e.to_string()))?;
        if registry.live.len() >= 16
            || registry
                .live
                .values()
                .filter(|s| s.binding.plugin_id == session.binding.plugin_id)
                .count()
                >= 8
        {
            return Err(error("原生视图实例额度已满"));
        }
        if registry
            .live
            .contains_key(&session.binding.view_instance_id)
        {
            return Err(error("原生视图身份已存在"));
        }
        registry
            .live
            .insert(session.binding.view_instance_id.clone(), session.clone());
    }
    let target_window = resolve_host_window(&source, session.binding.host_window.as_deref())?;
    let id = session.binding.view_instance_id.clone();
    let app = source.app_handle().clone();
    let result = on_ui(&app, move || {
        #[cfg(windows)]
        {
            windows::create(
                &target_window,
                session,
                declaration,
                resources,
                web_data_dir,
            )
        }
        #[cfg(not(windows))]
        {
            let _ = (target_window, session, declaration, resources, web_data_dir);
            Err("此平台尚未通过原生隔离策略验收，不开放插件视图".into())
        }
    })
    .await;
    if result.is_err() {
        retire_registry(Some(&id), None);
    }
    result
}

// Projections do not inherit permissions on the viewing computer.
const PROJECTED_VIEW_CLIPBOARD: bool = false;

pub async fn create_projected(
    source: tauri::Webview,
    binding: Binding,
    session_dto: hypercom_protocol::RemoteViewSessionDto,
) -> Result<(), CommandError> {
    require_main(&source)?;
    for identity in [
        &binding.view_instance_id,
        &binding.tab_session_id,
        &binding.tab_id,
        &binding.install_generation,
    ] {
        if uuid::Uuid::parse_str(identity).is_err() {
            return Err(error("视图会话身份必须为 UUID"));
        }
    }
    plugin::validate_plugin_id(&binding.plugin_id).map_err(error)?;
    if binding.plugin_id != session_dto.plugin_id || binding.view_id != session_dto.view_id {
        return Err(error("投影视图身份不匹配"));
    }
    plugin::validate_view_resource_path(&session_dto.entry).map_err(error)?;
    if session_dto.entry.starts_with("__host/") || !session_dto.entry.ends_with(".js") {
        return Err(error("投影视图 entry 非法"));
    }
    for style in &session_dto.styles {
        plugin::validate_view_resource_path(style).map_err(error)?;
        if style.starts_with("__host/") || !style.ends_with(".css") {
            return Err(error("投影视图 style 非法"));
        }
    }
    let mut resources = HashMap::new();
    let mut extra_assets = Vec::new();
    for asset in &session_dto.assets {
        plugin::validate_view_resource_path(&asset.rel_path).map_err(error)?;
        if asset.rel_path.starts_with("__host/") {
            return Err(error("投影视图资源不得覆盖宿主命名空间"));
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&asset.data_base64)
            .map_err(|_| error(format!("投影视图资源解码失败: {}", asset.rel_path)))?;
        resources.insert(
            asset.rel_path.clone(),
            resources::generated_resource(&asset.rel_path, decoded),
        );
        if asset.rel_path != session_dto.entry && !session_dto.styles.contains(&asset.rel_path) {
            extra_assets.push(asset.rel_path.clone());
        }
    }
    if !resources.contains_key(&session_dto.entry)
        || session_dto
            .styles
            .iter()
            .any(|style| !resources.contains_key(style))
    {
        return Err(error("投影视图缺少必需入口或样式资源"));
    }
    let declaration = UiView {
        id: session_dto.view_id.clone(),
        label: session_dto.label.clone(),
        entry: session_dto.entry.clone(),
        mode: plugin::ViewMode::Isolated,
        styles: session_dto.styles.clone(),
        assets: extra_assets,
        modes: vec!["trx".into(), "tty".into()],
        input: "none".into(),
        placements: vec!["workspace-tab".into()],
        port_binding: "optional".into(),
        restore_on_startup: false,
        worker: true,
    };
    validate_binding(&binding, &declaration)?;
    if let Some(mode) = binding.port_mode.as_deref() {
        if binding.bound_port_id.is_none() || !["trx", "tty"].contains(&mode) {
            return Err(error("视图端口工作模式非法"));
        }
    }
    let session = Arc::new(Session {
        binding,
        alive: Arc::new(AtomicBool::new(true)),
        trusted_web: false,
        clipboard: PROJECTED_VIEW_CLIPBOARD,
        projected: true,
        permission: None,
        #[cfg(windows)]
        interaction_rate: Mutex::new(InteractionRate::new()),
        #[cfg(any(windows, test))]
        control_rate: Mutex::new(TokenBucket::new(128.0)),
        #[cfg(any(windows, test))]
        timeline_preview_rate: Mutex::new(TokenBucket::new(TIMELINE_PREVIEW_RATE)),
        #[cfg(any(windows, test))]
        timeline_control_rate: Mutex::new(TokenBucket::new(TIMELINE_CONTROL_RATE)),
        #[cfg(windows)]
        binary_rate_reported: AtomicBool::new(false),
        document: Mutex::new(DocumentState::default()),
        local_services: Arc::new(Mutex::new(HashMap::new())),
        fast_binary: Arc::new(FastBinaryStore::default()),
    });
    {
        let mut registry = registry().lock().map_err(|e| error(e.to_string()))?;
        if registry.live.len() >= 16
            || registry
                .live
                .values()
                .filter(|s| s.binding.plugin_id == session.binding.plugin_id)
                .count()
                >= 8
        {
            return Err(error("原生视图实例额度已满"));
        }
        if registry
            .live
            .contains_key(&session.binding.view_instance_id)
        {
            return Err(error("原生视图身份已存在"));
        }
        registry
            .live
            .insert(session.binding.view_instance_id.clone(), session.clone());
    }
    let id = session.binding.view_instance_id.clone();
    let app = source.app_handle().clone();
    let result = on_ui(&app, move || {
        #[cfg(windows)]
        {
            windows::create(&source.window(), session, declaration, resources, None)
        }
        #[cfg(not(windows))]
        {
            let _ = (source, session, declaration, resources);
            Err("此平台尚未通过原生隔离策略验收，不开放插件视图".into())
        }
    })
    .await;
    if result.is_err() {
        retire_registry(Some(&id), None);
    }
    result
}
fn resolve_host_window(
    source: &tauri::Webview,
    host_window: Option<&str>,
) -> Result<tauri::Window, CommandError> {
    if host_window == Some("quick-send") {
        let webview_window = source
            .app_handle()
            .get_webview_window("quick-send")
            .ok_or_else(|| error("目标弹出窗口未打开"))?;
        Ok(webview_window.as_ref().window())
    } else {
        Ok(source.window())
    }
}

fn input_permission(view: &UiView) -> Option<&'static str> {
    match view.input.as_str() {
        "bytes" => Some("rx:bytes"),
        "lines" => Some("terminal:read"),
        _ => None,
    }
}
fn validate_binding(binding: &Binding, view: &UiView) -> Result<(), CommandError> {
    if !view.placements.contains(&binding.placement)
        || binding
            .bound_port_id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 512)
        || ((view.input != "none"
            || view.port_binding == "required"
            || binding.placement == "serial-content")
            && binding.bound_port_id.is_none())
        || (view.port_binding == "none" && binding.bound_port_id.is_some())
    {
        return Err(error("视图端口绑定或放置方式非法"));
    }
    if binding.placement == "quick-send-panel" {
        if binding.host_window.as_deref() != Some("quick-send") {
            return Err(error("快捷发送弹出视图必须绑定 quick-send 宿主窗口"));
        }
    } else if !matches!(binding.host_window.as_deref(), None | Some("main")) {
        return Err(error("视图宿主窗口非法"));
    }
    Ok(())
}

async fn on_ui<T: Send + 'static>(
    app: &tauri::AppHandle,
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, CommandError> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(operation());
    })
    .map_err(|e| error(e.to_string()))?;
    rx.await
        .map_err(|_| error("原生 UI 线程已退出"))?
        .map_err(error)
}

/// Teardown runs synchronously on the native UI thread (WebView2 `Close`,
/// `DestroyWindow`, profile deletion). A stuck browser process must not hold the
/// command forever: the UI thread may stay wedged, but the caller gets an error
/// and the plugin IO gate is released.
const VIEW_TEARDOWN_TIMEOUT: Duration = Duration::from_secs(15);
const VIEW_DATA_CLEAR_TIMEOUT: Duration = Duration::from_secs(30);

async fn on_ui_bounded<T: Send + 'static>(
    app: &tauri::AppHandle,
    wait: Duration,
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, CommandError> {
    match tokio::time::timeout(wait, on_ui(app, operation)).await {
        Ok(result) => result,
        Err(_) => Err(error("原生 UI 线程未在期限内完成视图销毁")),
    }
}

pub async fn update(
    source: tauri::Webview,
    id: String,
    rect: Rect,
    occlusions: Option<Vec<OcclusionRect>>,
    visible: bool,
    revision: u64,
) -> Result<(), CommandError> {
    require_main(&source)?;
    let session = session(&id, source.app_handle())?;
    validate_rect(&rect).map_err(error)?;
    validate_occlusions(occlusions.as_deref()).map_err(error)?;
    let target_window = resolve_host_window(&source, session.binding.host_window.as_deref())?;
    let app = source.app_handle().clone();
    on_ui(&app, move || {
        if !session.alive.load(Ordering::Acquire) {
            return Err("视图已退休".into());
        }
        #[cfg(windows)]
        {
            windows::update(&target_window, &id, rect, occlusions, visible, revision)
        }
        #[cfg(not(windows))]
        {
            let _ = (target_window, id, rect, occlusions, visible, revision);
            Err("不支持原生隔离视图".into())
        }
    })
    .await
}
fn document_identity(message: &Value) -> Result<String, CommandError> {
    message
        .get("documentId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 64)
        .map(str::to_string)
        .ok_or_else(|| error("视图消息缺少文档身份"))
}
fn bounded_text<'a>(message: &'a Value, key: &str, maximum: usize) -> Result<&'a str, String> {
    message
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= maximum)
        .ok_or_else(|| format!("视图消息 {key} 非法"))
}
/// Cheap transfer-id gate applied to both directions before emitting/parsing
/// further: our senders only produce UUIDs, so a strict charset keeps malformed
/// or hostile frames from reaching the browser process at all.
fn valid_binary_transfer_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_BINARY_TRANSFER_ID_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}
fn binary_transfer_id(message: &Value) -> Result<&str, String> {
    let transfer_id = bounded_text(message, "transferId", MAX_BINARY_TRANSFER_ID_LEN)?;
    if !valid_binary_transfer_id(transfer_id) {
        return Err("视图二进制传输标识非法".into());
    }
    Ok(transfer_id)
}
fn bounded_binary_seq(message: &Value) -> Option<u64> {
    message
        .get("seq")
        .and_then(Value::as_u64)
        .filter(|seq| *seq < MAX_BINARY_SEQ)
}
fn validate_binary_chunk(message: &Value) -> Result<(), String> {
    binary_transfer_id(message)?;
    bounded_text(message, "transferType", 128)?;
    bounded_binary_seq(message).ok_or("视图二进制序号非法")?;
    message
        .get("done")
        .and_then(Value::as_bool)
        .ok_or("视图二进制完成标记非法")?;
    let data = message
        .get("data")
        .and_then(Value::as_str)
        .ok_or("视图二进制分片非法")?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| "视图二进制分片编码非法")?;
    if bytes.len() > 8 * 1024 {
        return Err("视图二进制分片超过 8 KiB".into());
    }
    Ok(())
}
fn validate_binary_ack(message: &Value) -> Result<(), String> {
    binary_transfer_id(message)?;
    bounded_binary_seq(message).ok_or("视图二进制确认序号非法")?;
    message
        .get("done")
        .and_then(Value::as_bool)
        .ok_or("视图二进制确认完成标记非法")?;
    message
        .get("ok")
        .and_then(Value::as_bool)
        .ok_or("视图二进制确认状态非法")?;
    if message.get("error").is_some_and(|value| {
        !value.is_string() || value.as_str().is_some_and(|text| text.len() > 2048)
    }) {
        return Err("视图二进制确认错误文本非法".into());
    }
    Ok(())
}
fn interaction_request_id(message: &Value) -> Option<&str> {
    let id = message.get("requestId")?.as_str()?;
    (id.len() == 36 && uuid::Uuid::parse_str(id).is_ok()).then_some(id)
}
fn validate_interaction_ack(message: &Value) -> bool {
    interaction_request_id(message).is_some()
        && matches!(
            message.get("status").and_then(Value::as_str),
            Some("accepted" | "busy" | "unavailable" | "unknown")
        )
}
pub async fn send(
    source: tauri::Webview,
    id: String,
    mut message: Value,
) -> Result<(), CommandError> {
    require_main(&source)?;
    let session = session(&id, source.app_handle())?;
    let document_id = document_identity(&message)?;
    if !session.accepts_document(&document_id) {
        return Err(error("视图文档身份已失效"));
    }
    let message_type = message
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match message_type.as_str() {
        "init" => {
            message["context"] =
                serde_json::to_value(&session.binding).map_err(|e| error(e.to_string()))?;
        }
        "state" | "environment" => {}
        "interaction-ack" if validate_interaction_ack(&message) => {}
        "binary-chunk" => validate_binary_chunk(&message).map_err(error)?,
        "binary-ack" => validate_binary_ack(&message).map_err(error)?,
        "timeline-seek" | "timeline-cancel" => {
            if !timeline::validate_host(&message) {
                return Err(error("视图时间控制消息非法"));
            }
        }
        _ => return Err(error("视图消息类型或大小非法")),
    }
    let serialized = serde_json::to_string(&message).map_err(|e| error(e.to_string()))?;
    let max_bytes = match message_type.as_str() {
        "state" => MAX_MESSAGE_BYTES + 8 * 1024,
        "binary-chunk" | "binary-ack" => 16 * 1024,
        "timeline-seek" | "timeline-cancel" => 8 * 1024,
        "interaction-ack" => 512,
        _ => MAX_MESSAGE_BYTES,
    };
    if serialized.len() > max_bytes {
        return Err(error("视图消息类型或大小非法"));
    }
    if message_type == "state"
        && serde_json::to_vec(&message["snapshot"])
            .map_err(|e| error(e.to_string()))?
            .len()
            > MAX_MESSAGE_BYTES
    {
        return Err(error("视图快照超过 256 KiB"));
    }
    dispatch_to_document(source.app_handle(), session, id, document_id, &serialized).await
}

fn format_dispatch_script(serialized: &str) -> Result<String, CommandError> {
    // JSON is embedded as a string literal, never as plugin-provided JavaScript source.
    let literal = serde_json::to_string(serialized).map_err(|e| error(e.to_string()))?;
    Ok(format!("globalThis.__hypercomViewDispatch(JSON.parse({literal}));"))
}

async fn dispatch_to_document(
    app: &tauri::AppHandle,
    session: Arc<Session>,
    id: String,
    sent_document: String,
    serialized: &str,
) -> Result<(), CommandError> {
    let script = format_dispatch_script(serialized)?;
    on_ui(app, move || {
        // Navigation may have started between validation and this dispatch;
        // never execute a stale document's message in its replacement.
        if !session.alive.load(Ordering::Acquire) {
            return Err("视图已退休".into());
        }
        if !session.accepts_document(&sent_document) {
            return Err("视图文档身份已失效".into());
        }
        #[cfg(windows)]
        {
            windows::send(&id, &script)
        }
        #[cfg(not(windows))]
        {
            let _ = (id, script);
            Err("不支持原生隔离视图".into())
        }
    })
    .await
}
fn retire_matching(mut predicate: impl FnMut(&Session) -> bool) -> Vec<String> {
    let mut registry = registry().lock().unwrap_or_else(|e| e.into_inner());
    let ids: Vec<_> = registry
        .live
        .iter()
        .filter(|(_, session)| predicate(session))
        .map(|(id, _)| id.clone())
        .collect();
    for id in &ids {
        if let Some(session) = registry.live.remove(id) {
            session.alive.store(false, Ordering::Release);
            session.fast_binary.clear();
            session
                .local_services
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
        }
    }
    #[cfg(any(windows, test))]
    prune_binary_rates(&mut registry);
    ids
}
fn retire_registry(id: Option<&str>, plugin: Option<&str>) -> Vec<String> {
    retire_matching(|session| {
        id.is_none_or(|id| id == session.binding.view_instance_id)
            && plugin.is_none_or(|plugin| !session.projected && plugin == session.binding.plugin_id)
    })
}
pub fn sync_host_window(app: &tauri::AppHandle, window_label: &str) {
    if !matches!(window_label, "main" | "quick-send") {
        return;
    }
    let handle = app.clone();
    let label = window_label.to_string();
    let _ = app.run_on_main_thread(move || {
        #[cfg(windows)]
        if let Some(webview_window) = handle.get_webview_window(&label) {
            let window = webview_window.as_ref().window();
            windows::reapply_window(&window);
        }
        #[cfg(not(windows))]
        let _ = (handle, label);
    });
}
pub fn retire_host_window(app: &tauri::AppHandle, window_label: &str) {
    let ids =
        retire_matching(|session| session.binding.host_window.as_deref() == Some(window_label));
    if ids.is_empty() {
        return;
    }
    let _ = app.run_on_main_thread(move || {
        #[cfg(windows)]
        for id in ids {
            windows::destroy(&id);
        }
        #[cfg(not(windows))]
        let _ = ids;
    });
}
#[cfg(any(windows, test))]
fn prune_binary_rates(registry: &mut Registry) {
    let live = &registry.live;
    registry.binary_rates.retain(|plugin, _| {
        live.values()
            .any(|session| session.binding.plugin_id == *plugin)
    });
}
pub async fn retire_plugin(app: &tauri::AppHandle, plugin: &str) -> Result<(), CommandError> {
    let ids = retire_registry(None, Some(plugin));
    on_ui_bounded(app, VIEW_TEARDOWN_TIMEOUT, move || {
        #[cfg(windows)]
        for id in ids {
            windows::destroy(&id);
        }
        #[cfg(not(windows))]
        let _ = ids;
        Ok(())
    })
    .await
}
pub async fn clear_web_data(
    app: &tauri::AppHandle,
    directory: &std::path::Path,
) -> Result<(), CommandError> {
    match std::fs::symlink_metadata(directory) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(cause) => return Err(error(format!("无法读取网页数据目录: {cause}"))),
        Ok(metadata) if !metadata.is_dir() || plugin::is_link_or_reparse(&metadata) => {
            return Err(error("网页数据目录不是普通目录"))
        }
        Ok(_) => {}
    }
    let directory = directory.to_path_buf();
    on_ui_bounded(app, VIEW_DATA_CLEAR_TIMEOUT, move || {
        #[cfg(windows)]
        {
            windows::clear_web_data(&directory)
        }
        #[cfg(not(windows))]
        {
            let _ = directory;
            Err("此平台不支持可信网页数据管理".into())
        }
    })
    .await
}
/// Whether a committed grant set no longer matches a live view's frozen
/// capabilities. Clipboard is frozen into an isolated view's Permissions-Policy
/// and native paste policy at creation, so both granting and revoking it retire
/// the view; the next create applies the new policy. Trusted-web views keep their
/// own clipboard behavior and are not retired by clipboard-only changes.
fn view_retired_by_grants(session: &Session, grants: &[String]) -> bool {
    (!grants.iter().any(|p| p == "shell:execute") && !session.local_services.lock().unwrap_or_else(|e| e.into_inner()).is_empty())
        || !grants.iter().any(|p| p == "ui:view")
        || session
            .permission
            .is_some_and(|permission| !grants.iter().any(|p| p == permission))
        || (!session.trusted_web && session.clipboard != grants.iter().any(|p| p == "clipboard"))
}
pub async fn retire_denied(
    app: &tauri::AppHandle,
    plugin: &str,
    grants: &[String],
) -> Result<(), CommandError> {
    let ids = retire_matching(|session| {
        !session.projected
            && session.binding.plugin_id == plugin
            && view_retired_by_grants(session, grants)
    });
    on_ui_bounded(app, VIEW_TEARDOWN_TIMEOUT, move || {
        #[cfg(windows)]
        for id in ids {
            windows::destroy(&id);
        }
        #[cfg(not(windows))]
        let _ = ids;
        Ok(())
    })
    .await
}
pub async fn destroy(source: tauri::Webview, id: String) -> Result<(), CommandError> {
    require_main(&source)?;
    retire_registry(Some(&id), None);
    on_ui_bounded(source.app_handle(), VIEW_TEARDOWN_TIMEOUT, move || {
        #[cfg(windows)]
        windows::destroy(&id);
        #[cfg(not(windows))]
        let _ = id;
        Ok(())
    })
    .await
}
pub fn clear_all() {
    retire_registry(None, None);
    #[cfg(windows)]
    windows::clear();
}

#[cfg(any(windows, test))]
fn inbound_binary_chunk(value: &Value, mut event: Value) -> Option<Value> {
    let transfer_id = binary_transfer_id(value).ok()?;
    let transfer_type = bounded_text(value, "transferType", 128).ok()?;
    let seq = bounded_binary_seq(value)?;
    let done = value.get("done").and_then(Value::as_bool)?;
    let data = value.get("data").and_then(Value::as_str)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .ok()?;
    if bytes.len() > 8 * 1024 {
        return None;
    }
    event["type"] = "binary".into();
    event["transferId"] = transfer_id.into();
    event["transferType"] = transfer_type.into();
    event["seq"] = seq.into();
    event["done"] = done.into();
    event["data"] = data.into();
    Some(event)
}
#[cfg(any(windows, test))]
fn inbound_binary_ack(value: &Value, mut event: Value) -> Option<Value> {
    let transfer_id = binary_transfer_id(value).ok()?;
    let seq = bounded_binary_seq(value)?;
    let done = value.get("done").and_then(Value::as_bool)?;
    let ok = value.get("ok").and_then(Value::as_bool)?;
    event["type"] = "binary-ack".into();
    event["transferId"] = transfer_id.into();
    event["seq"] = seq.into();
    event["done"] = done.into();
    event["ok"] = ok.into();
    if let Some(error) = value.get("error").and_then(Value::as_str) {
        event["error"] = error.chars().take(2048).collect::<String>().into();
    }
    Some(event)
}

/// Binary traffic has a separate budget from ordinary UI messages. The native
/// receive callback is synchronous, so an over-budget frame is dropped before
/// base64 decoding or event construction; this bounds native UI-thread work even
/// when a page sends malformed or excessive frames.
#[cfg(any(windows, test))]
fn take_plugin_binary_token(registry: &mut Registry, plugin_id: &str, now: Instant) -> bool {
    registry
        .binary_rates
        .entry(plugin_id.to_string())
        .or_insert_with(|| TokenBucket::new(BINARY_MESSAGE_BURST))
        .try_take_at(BINARY_MESSAGE_RATE_PER_SECOND, BINARY_MESSAGE_BURST, now)
}
#[cfg(windows)]
fn take_binary_token(session: &Session) -> bool {
    registry()
        .lock()
        .map(|mut registry| {
            take_plugin_binary_token(&mut registry, &session.binding.plugin_id, Instant::now())
        })
        .unwrap_or(false)
}
/// State ACK/ready/error must not compete with the 64/s interaction bucket.
/// These small controls remain bounded independently, including hostile errors.
#[cfg(any(windows, test))]
fn take_control_token(session: &Session) -> bool {
    session
        .control_rate
        .lock()
        .map(|mut bucket| bucket.try_take(128.0, 128.0))
        .unwrap_or(false)
}
#[cfg(any(windows, test))]
fn take_timeline_token(session: &Session, preview: bool, now: Instant) -> bool {
    let (bucket, limit) = if preview {
        (&session.timeline_preview_rate, TIMELINE_PREVIEW_RATE)
    } else {
        (&session.timeline_control_rate, TIMELINE_CONTROL_RATE)
    };
    bucket
        .lock()
        .map(|mut bucket| bucket.try_take_at(limit, limit, now))
        .unwrap_or(false)
}
#[cfg(any(windows, test))]
fn is_control_message(event_type: &str) -> bool {
    matches!(event_type, "state-ack" | "ready" | "error")
}
#[cfg(any(windows, test))]
fn claim_binary_rate_report(reported: &AtomicBool) -> bool {
    reported
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
}
#[cfg(any(windows, test))]
fn interaction_fields(value: &Value) -> Option<(&str, &str, &str)> {
    let request_id = interaction_request_id(value)?;
    let interaction = value.get("interaction")?.as_str()?;
    if !matches!(interaction, "action" | "preview") {
        return None;
    }
    let message_type = value.get("messageType")?.as_str()?;
    if message_type.is_empty() || message_type.encode_utf16().count() > 128 {
        return None;
    }
    Some((request_id, interaction, message_type))
}
#[cfg(any(windows, test))]
fn inbound_interaction(
    value: &Value,
    fields: (&str, &str, &str),
    admission: InteractionAdmission,
    mut event: Value,
) -> Option<Value> {
    let (request_id, interaction, message_type) = fields;
    match admission {
        InteractionAdmission::Drop => return None,
        InteractionAdmission::Busy => event["type"] = "interaction-busy".into(),
        InteractionAdmission::Forward => {
            event["type"] = "message".into();
            event["messageType"] = message_type.into();
            event["payload"] = value["payload"].clone();
        }
    }
    event["requestId"] = request_id.into();
    event["interaction"] = interaction.into();
    Some(event)
}
#[cfg(any(windows, test))]
fn page_message_fits(body_len: usize, event_type: &str) -> bool {
    body_len
        <= PAGE_MESSAGE_BYTES
            + if event_type == "ui-message" {
                INTERACTION_METADATA_BYTES
            } else {
                0
            }
}
#[cfg(windows)]
pub fn receive(app: &tauri::AppHandle, session: &Session, body: &str) {
    if !page_message_fits(body.len(), "ui-message") || !authorized(app, session) {
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return;
    };
    let Some(document_id) = value.get("documentId").and_then(Value::as_str) else {
        return;
    };
    if uuid::Uuid::parse_str(document_id).is_err() || !session.accepts_document(document_id) {
        return;
    }
    let event_type = value.get("type").and_then(Value::as_str).unwrap_or("");
    if !page_message_fits(body.len(), event_type) {
        return;
    }
    if event_type == "ui-message" {
        if session.binding.worker_epoch == 0 {
            return;
        }
        let Some(fields) = interaction_fields(&value) else {
            return;
        };
        let admission = session
            .interaction_rate
            .lock()
            .map(|mut rate| rate.take(Instant::now()))
            .unwrap_or(InteractionAdmission::Drop);
        let base = serde_json::json!({"instanceId": session.binding.view_instance_id, "documentId": document_id});
        if let Some(event) = inbound_interaction(&value, fields, admission, base) {
            let _ = app.emit_to(
                tauri::EventTarget::webview("main"),
                "plugin:view-message",
                event,
            );
        }
        return;
    }
    if event_type == "binary-chunk" || event_type == "binary-ack" {
        // Binary traffic has its own budget so a burst of frames cannot starve
        // ordinary interaction messages (or spend their bucket). This check is
        // deliberately before base64 decoding and event construction. Retire
        // once on the first violation so legitimate senders settle their pending
        // ACKs, then stay silent for any hostile follow-up burst.
        if !take_binary_token(session) {
            if claim_binary_rate_report(&session.binary_rate_reported) {
                native_error(app, session, "插件视图二进制帧速率超限");
            }
            return;
        }
    } else if event_type == "timeline" {
        // End/ACK/registration never spend preview tokens. An ordinary time-lane
        // timeout or dropped preview does not retire the business page.
        let preview = timeline::preview(&value["payload"]);
        if !take_timeline_token(session, preview, Instant::now()) {
            return;
        }
    } else if is_control_message(event_type) {
        if !take_control_token(session) {
            return;
        }
    } else {
        return;
    }
    let base = serde_json::json!({"instanceId": session.binding.view_instance_id, "documentId": document_id});
    let event = match event_type {
        "ready" => {
            let mut event = base;
            event["type"] = "ready".into();
            event
        }
        "state-ack" if value.get("revision").and_then(Value::as_u64).is_some() => {
            let mut event = base;
            event["type"] = "ack".into();
            event["revision"] = value["revision"].clone();
            event
        }
        "error" => {
            let mut event = base;
            event["type"] = "error".into();
            event["error"] = value
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("插件 UI 错误")
                .chars()
                .take(2048)
                .collect::<String>()
                .into();
            event
        }
        "timeline"
            if timeline::validate_page(&value["payload"])
                && (value["payload"]["registration"]["clock"]["kind"] != "bound-input"
                    || (session.binding.worker_epoch > 0
                        && session.binding.bound_port_id.is_some()
                        && session.permission.is_some())) =>
        {
            let mut event = base;
            event["type"] = "timeline".into();
            event["payload"] = value["payload"].clone();
            event
        }
        "binary-chunk" => match inbound_binary_chunk(&value, base) {
            Some(event) => event,
            None => return,
        },
        "binary-ack" => match inbound_binary_ack(&value, base) {
            Some(event) => event,
            None => return,
        },
        // DOM focus-intent is not a trusted native action or focus event.
        _ => return,
    };
    let _ = app.emit_to(
        tauri::EventTarget::webview("main"),
        "plugin:view-message",
        event,
    );
}
#[cfg(windows)]
pub fn native_document(app: &tauri::AppHandle, session: &Session, document_id: &str) {
    if authorized(app, session) {
        let _ = app.emit_to(tauri::EventTarget::webview("main"), "plugin:view-message", serde_json::json!({
            "instanceId": session.binding.view_instance_id, "documentId": document_id, "type": "document",
        }));
    }
}
#[cfg(windows)]
fn event_document(session: &Session) -> Value {
    session
        .current_document()
        .map(Value::String)
        .unwrap_or(Value::Null)
}
/// Report that the current document finished navigating successfully.
///
/// The frontend only arms the (generous) trusted-web ready watchdog after this
/// signal, so a slow page load is never mistaken for a hung document while a page
/// that loads but never calls `ready` still fails closed.
#[cfg(windows)]
pub fn native_navigation_complete(app: &tauri::AppHandle, session: &Session) {
    if authorized(app, session) {
        let _ = app.emit_to(tauri::EventTarget::webview("main"), "plugin:view-message", serde_json::json!({
            "instanceId": session.binding.view_instance_id, "documentId": event_document(session), "type": "navigation-complete",
        }));
    }
}
#[cfg(windows)]
pub fn native_focus(app: &tauri::AppHandle, session: &Session) {
    if authorized(app, session) {
        let _ = app.emit_to(tauri::EventTarget::webview("main"), "plugin:view-message", serde_json::json!({
            "instanceId": session.binding.view_instance_id, "documentId": event_document(session), "type": "focus",
        }));
    }
}
#[cfg(windows)]
pub fn native_error(app: &tauri::AppHandle, session: &Session, message: &str) {
    if authorized(app, session) {
        let _ = app.emit_to(tauri::EventTarget::webview("main"), "plugin:view-message", serde_json::json!({
            "instanceId": session.binding.view_instance_id, "documentId": event_document(session), "type": "error", "error": message,
        }));
    }
}
const MAX_OCCLUSIONS: usize = 64;
const MAX_GEOMETRY_COORD: f64 = 100_000.0;
const MAX_OCCLUSION_SIZE: f64 = 1_000_000.0;

fn validate_rect(rect: &Rect) -> Result<(), String> {
    if [rect.x, rect.y, rect.width, rect.height, rect.zoom_percent]
        .iter()
        .any(|v| !v.is_finite())
        || rect.width < 0.0
        || rect.height < 0.0
        || rect.zoom_percent < 25.0
        || rect.zoom_percent > 500.0
        || [rect.x.abs(), rect.y.abs(), rect.width, rect.height]
            .iter()
            .any(|v| *v > MAX_GEOMETRY_COORD)
    {
        return Err("视图矩形非法".into());
    }
    Ok(())
}

fn validate_occlusions(occlusions: Option<&[OcclusionRect]>) -> Result<(), String> {
    let Some(occlusions) = occlusions else {
        return Ok(());
    };
    if occlusions.len() > MAX_OCCLUSIONS {
        return Err("视图遮挡矩形数量非法".into());
    }
    if occlusions.iter().any(|rect| {
        [rect.x, rect.y, rect.width, rect.height]
            .iter()
            .any(|value| !value.is_finite())
            || rect.width < 0.0
            || rect.height < 0.0
            || [rect.x.abs(), rect.y.abs(), rect.width, rect.height]
                .iter()
                .any(|value| *value > MAX_OCCLUSION_SIZE)
    }) {
        return Err("视图遮挡矩形非法".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_nonfinite_and_unbounded_geometry() {
        let mut rect = Rect {
            x: 0.0,
            y: 0.0,
            width: 200.0,
            height: 100.0,
            zoom_percent: 125.0,
            input_blocked: false,
        };
        assert!(validate_rect(&rect).is_ok());
        rect.x = f64::NAN;
        assert!(validate_rect(&rect).is_err());
        rect.x = 0.0;
        rect.width = -1.0;
        assert!(validate_rect(&rect).is_err());
        rect.width = 200.0;
        rect.zoom_percent = 0.0;
        assert!(validate_rect(&rect).is_err());
    }
    #[test]
    fn validates_occlusion_contract() {
        let rect = OcclusionRect {
            x: -10.0,
            y: 20.0,
            width: 30.0,
            height: 40.0,
        };
        assert!(validate_occlusions(Some(std::slice::from_ref(&rect))).is_ok());
        assert!(validate_occlusions(Some(&[OcclusionRect {
            width: -1.0,
            ..rect
        }]))
        .is_err());
        let rect = OcclusionRect {
            x: -10.0,
            y: 20.0,
            width: 30.0,
            height: 40.0,
        };
        assert!(validate_occlusions(Some(&[OcclusionRect {
            x: f64::NAN,
            ..rect
        }]))
        .is_err());
        let rect = OcclusionRect {
            x: 0.0,
            y: 0.0,
            width: MAX_OCCLUSION_SIZE + 1.0,
            height: 1.0,
        };
        assert!(validate_occlusions(Some(&[rect])).is_err());
        let rect = OcclusionRect {
            x: -10.0,
            y: 20.0,
            width: 30.0,
            height: 40.0,
        };
        assert!(validate_occlusions(Some(
            &(0..=MAX_OCCLUSIONS)
                .map(|_| rect.clone())
                .collect::<Vec<_>>()
        ))
        .is_err());
    }
    #[test]
    fn validates_binary_chunk_envelopes_and_roundtrips_exact_payloads() {
        let payload = vec![0x5au8; 8 * 1024];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&payload);
        let chunk = serde_json::json!({
            "type": "binary-chunk", "documentId": uuid::Uuid::new_v4().to_string(),
            "transferId": "transfer", "transferType": "data", "seq": 0u64, "done": true, "data": encoded,
        });
        assert!(validate_binary_chunk(&chunk).is_ok());
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(chunk["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(decoded, payload);
        let oversized = serde_json::json!({
            "transferId": "transfer", "transferType": "data", "seq": 0u64, "done": true,
            "data": base64::engine::general_purpose::STANDARD.encode(vec![0u8; 8 * 1024 + 1]),
        });
        assert!(validate_binary_chunk(&oversized).is_err());
        assert!(validate_binary_chunk(&serde_json::json!({"transferId": "", "transferType": "data", "seq": 0u64, "done": true, "data": ""})).is_err());
    }
    #[test]
    fn binary_token_bucket_enforces_burst_and_refills_deterministically() {
        let start = Instant::now();
        let mut bucket = TokenBucket {
            tokens: BINARY_MESSAGE_BURST,
            updated: start,
        };
        for _ in 0..BINARY_MESSAGE_BURST as usize {
            assert!(bucket.try_take_at(
                BINARY_MESSAGE_RATE_PER_SECOND,
                BINARY_MESSAGE_BURST,
                start
            ));
        }
        assert!(!bucket.try_take_at(BINARY_MESSAGE_RATE_PER_SECOND, BINARY_MESSAGE_BURST, start));
        let refilled = start + std::time::Duration::from_millis(2);
        assert!(bucket.try_take_at(
            BINARY_MESSAGE_RATE_PER_SECOND,
            BINARY_MESSAGE_BURST,
            refilled
        ));
    }

    #[test]
    fn binary_rate_is_shared_across_views_of_a_plugin_but_not_other_plugins() {
        let mut registry = Registry::default();
        // A nearly empty shared bucket models two views spending the same owner.
        let now = Instant::now();
        registry.binary_rates.insert(
            "a".into(),
            TokenBucket {
                tokens: 1.0,
                updated: now,
            },
        );
        assert!(take_plugin_binary_token(&mut registry, "a", now));
        assert!(!take_plugin_binary_token(&mut registry, "a", now));
        assert!(take_plugin_binary_token(&mut registry, "b", now));
        prune_binary_rates(&mut registry);
        assert!(registry.binary_rates.is_empty());
    }

    #[test]
    fn state_and_ready_controls_have_an_independent_bounded_bucket() {
        assert!(is_control_message("state-ack"));
        assert!(is_control_message("ready"));
        assert!(is_control_message("error"));
        assert!(!is_control_message("ui-message"));
        assert!(!is_control_message("binary-ack"));
        let mut interactions = InteractionRate::new();
        let now = Instant::now();
        let mut controls = TokenBucket {
            tokens: 128.0,
            updated: now,
        };
        for _ in 0..INTERACTION_RATE as usize {
            assert_eq!(interactions.take(now), InteractionAdmission::Forward);
        }
        for _ in 0..INTERACTION_BUSY_RATE as usize {
            assert_eq!(interactions.take(now), InteractionAdmission::Busy);
        }
        assert_eq!(interactions.take(now), InteractionAdmission::Drop);
        // A full interaction burst and its bounded busy receipts cannot spend state ACK allowance.
        for _ in 0..128 {
            assert!(controls.try_take_at(128.0, 128.0, now));
        }
        assert!(!controls.try_take_at(128.0, 128.0, now));
    }

    #[test]
    fn interaction_receipt_is_bounded_and_does_not_echo_overloaded_payload() {
        let request_id = "ee3fe333-c7d0-4d8b-bace-e5d29cdfa289";
        let value = serde_json::json!({"type":"ui-message", "interaction":"action", "requestId":request_id,
            "messageType":"保存", "payload":{"value":1}});
        let fields = interaction_fields(&value).unwrap();
        let base =
            serde_json::json!({"instanceId":"native-instance", "documentId":"native-document"});
        let busy =
            inbound_interaction(&value, fields, InteractionAdmission::Busy, base.clone()).unwrap();
        assert_eq!(
            busy,
            serde_json::json!({"instanceId":"native-instance", "documentId":"native-document",
            "type":"interaction-busy", "requestId":request_id, "interaction":"action"})
        );
        let forwarded =
            inbound_interaction(&value, fields, InteractionAdmission::Forward, base.clone())
                .unwrap();
        assert_eq!(forwarded["messageType"], "保存");
        assert_eq!(forwarded["payload"], serde_json::json!({"value":1}));
        assert!(inbound_interaction(&value, fields, InteractionAdmission::Drop, base).is_none());
        assert!(page_message_fits(
            PAGE_MESSAGE_BYTES + INTERACTION_METADATA_BYTES,
            "ui-message"
        ));
        assert!(!page_message_fits(
            PAGE_MESSAGE_BYTES + INTERACTION_METADATA_BYTES + 1,
            "ui-message"
        ));
        assert!(!page_message_fits(PAGE_MESSAGE_BYTES + 1, "binary-ack"));
        assert!(!page_message_fits(PAGE_MESSAGE_BYTES + 1, "timeline"));
        let mut invalid = value;
        invalid["interaction"] = "command".into();
        assert!(interaction_fields(&invalid).is_none());
        invalid["interaction"] = "preview".into();
        invalid["requestId"] = "not-an-id".into();
        assert!(interaction_fields(&invalid).is_none());
        assert!(validate_interaction_ack(
            &serde_json::json!({"requestId":request_id, "status":"busy"})
        ));
        assert!(!validate_interaction_ack(
            &serde_json::json!({"requestId":request_id, "status":"executed"})
        ));
    }

    #[test]
    fn documents_reject_replaced_and_unknown_identities() {
        let session = Session {
            binding: Binding {
                plugin_id: "com.example.view".into(),
                install_generation: "generation".into(),
                view_id: "view".into(),
                tab_id: String::new(),
                placement: "workspace-tab".into(),
                bound_port_id: None,
                tab_session_id: String::new(),
                view_instance_id: String::new(),
                port_mode: None,
                host_window: None,
                worker_epoch: 1,
                stream_epoch: 0,
            },
            alive: Arc::new(AtomicBool::new(true)),
            trusted_web: false,
            clipboard: false,
            projected: false,
            permission: None,
            #[cfg(windows)]
            interaction_rate: Mutex::new(InteractionRate::new()),
            control_rate: Mutex::new(TokenBucket::new(128.0)),
            timeline_preview_rate: Mutex::new(TokenBucket::new(TIMELINE_PREVIEW_RATE)),
            timeline_control_rate: Mutex::new(TokenBucket::new(TIMELINE_CONTROL_RATE)),
            #[cfg(windows)]
            binary_rate_reported: AtomicBool::new(false),
            document: Mutex::new(DocumentState::default()),
            local_services: Arc::new(Mutex::new(HashMap::new())),
            fast_binary: Arc::new(FastBinaryStore::default()),
        };
        // An exhausted preview bucket cannot consume the reserved final/ACK
        // controls, nor the unrelated state ACK bucket.
        let now = Instant::now();
        for _ in 0..TIMELINE_PREVIEW_RATE as usize {
            assert!(take_timeline_token(&session, true, now));
        }
        assert!(!take_timeline_token(&session, true, now));
        for _ in 0..TIMELINE_CONTROL_RATE as usize {
            assert!(take_timeline_token(&session, false, now));
        }
        assert!(!take_timeline_token(&session, false, now));
        assert!(take_control_token(&session));
        assert!(!session.accepts_document("unknown"));
        session.begin_document("old-document");
        assert!(session.accepts_document("old-document"));
        session.begin_document("new-document");
        assert!(!session.accepts_document("old-document"));
        assert!(session.accepts_document("new-document"));
        assert!(document_identity(&serde_json::json!({})).is_err());
        assert!(document_identity(&serde_json::json!({ "documentId": "" })).is_err());
        assert!(document_identity(&serde_json::json!({ "documentId": "a".repeat(65) })).is_err());
        assert_eq!(
            document_identity(&serde_json::json!({ "documentId": "new-document" })).unwrap(),
            "new-document"
        );
    }

    #[test]
    fn binary_rate_limit_error_is_claimed_once() {
        let reported = AtomicBool::new(false);
        assert!(claim_binary_rate_report(&reported));
        assert!(reported.load(Ordering::Acquire));
        assert!(!claim_binary_rate_report(&reported));
    }

    #[test]
    fn inbound_binary_envelope_reuses_strict_id_and_sequence_bounds() {
        assert!(inbound_binary_chunk(
            &serde_json::json!({
                "transferId": "transfer-1", "transferType": "data", "seq": 0u64,
                "done": true, "data": ""
            }),
            serde_json::json!({})
        )
        .is_some());
        for transfer_id in ["", "../escape", "含有中文"] {
            assert!(inbound_binary_chunk(
                &serde_json::json!({
                    "transferId": transfer_id, "transferType": "data", "seq": 0u64,
                    "done": true, "data": ""
                }),
                serde_json::json!({})
            )
            .is_none());
        }
        assert!(inbound_binary_chunk(
            &serde_json::json!({
                "transferId": "transfer-1", "transferType": "data", "seq": MAX_BINARY_SEQ,
                "done": true, "data": ""
            }),
            serde_json::json!({})
        )
        .is_none());
        assert!(inbound_binary_ack(
            &serde_json::json!({
                "transferId": "transfer-1", "seq": MAX_BINARY_SEQ, "done": true, "ok": true
            }),
            serde_json::json!({})
        )
        .is_none());
    }

    #[test]
    fn binary_transfer_validation_rejects_unsafe_identifiers() {
        assert!(!valid_binary_transfer_id("../transfer"));
        assert!(!valid_binary_transfer_id("传输"));
        assert!(valid_binary_transfer_id("transfer_1.v2-3"));
    }

    #[test]
    fn validates_fixed_port_and_placement_contract() {
        let view = UiView {
            id: "table".into(),
            label: "Table".into(),
            mode: plugin::ViewMode::Isolated,
            worker: true,
            entry: "ui/main.js".into(),
            styles: vec![],
            assets: vec![],
            modes: vec!["trx".into()],
            input: "bytes".into(),
            placements: vec!["workspace-tab".into()],
            port_binding: "required".into(),
            restore_on_startup: false,
        };
        let mut binding = Binding {
            plugin_id: "com.example.ui".into(),
            install_generation: "generation".into(),
            view_id: "table".into(),
            tab_id: uuid::Uuid::new_v4().to_string(),
            placement: "workspace-tab".into(),
            bound_port_id: Some("COM3".into()),
            tab_session_id: uuid::Uuid::new_v4().to_string(),
            view_instance_id: uuid::Uuid::new_v4().to_string(),
            port_mode: Some("trx".into()),
            host_window: None,
            worker_epoch: 1,
            stream_epoch: 0,
        };
        assert!(validate_binding(&binding, &view).is_ok());
        binding.bound_port_id = None;
        assert!(validate_binding(&binding, &view).is_err());
        binding.bound_port_id = Some("COM3".into());
        binding.placement = "serial-content".into();
        assert!(validate_binding(&binding, &view).is_err());
    }

    #[test]
    fn validates_host_window_for_dock_and_quick_send_placements() {
        let dock_view = UiView {
            id: "dock".into(),
            label: "Dock".into(),
            mode: plugin::ViewMode::Isolated,
            worker: true,
            entry: "ui/dock.js".into(),
            styles: vec![],
            assets: vec![],
            modes: vec!["trx".into()],
            input: "none".into(),
            placements: vec!["right-dock".into()],
            port_binding: "optional".into(),
            restore_on_startup: false,
        };
        let mut dock_binding = Binding {
            plugin_id: "com.example.ui".into(),
            install_generation: "generation".into(),
            view_id: "dock".into(),
            tab_id: uuid::Uuid::new_v4().to_string(),
            placement: "right-dock".into(),
            bound_port_id: None,
            tab_session_id: uuid::Uuid::new_v4().to_string(),
            view_instance_id: uuid::Uuid::new_v4().to_string(),
            port_mode: None,
            host_window: None,
            worker_epoch: 1,
            stream_epoch: 0,
        };
        assert!(validate_binding(&dock_binding, &dock_view).is_ok());
        dock_binding.host_window = Some("main".into());
        assert!(validate_binding(&dock_binding, &dock_view).is_ok());
        dock_binding.host_window = Some("quick-send".into());
        assert!(validate_binding(&dock_binding, &dock_view).is_err());

        let popout_view = UiView {
            placements: vec!["quick-send-panel".into()],
            ..dock_view
        };
        let mut popout_binding = Binding {
            placement: "quick-send-panel".into(),
            host_window: Some("quick-send".into()),
            ..dock_binding
        };
        assert!(validate_binding(&popout_binding, &popout_view).is_ok());
        popout_binding.host_window = None;
        assert!(validate_binding(&popout_binding, &popout_view).is_err());
        popout_binding.host_window = Some("main".into());
        assert!(validate_binding(&popout_binding, &popout_view).is_err());
    }

    #[test]
    fn clipboard_grant_changes_retire_only_isolated_views() {
        fn session(
            trusted_web: bool,
            clipboard: bool,
            permission: Option<&'static str>,
        ) -> Session {
            Session {
                binding: Binding {
                    plugin_id: "com.example.view".into(),
                    install_generation: "generation".into(),
                    view_id: "view".into(),
                    tab_id: String::new(),
                    placement: "workspace-tab".into(),
                    bound_port_id: None,
                    tab_session_id: String::new(),
                    view_instance_id: String::new(),
                    port_mode: None,
                    host_window: None,
                    worker_epoch: 1,
                    stream_epoch: 0,
                },
                alive: Arc::new(AtomicBool::new(true)),
                trusted_web,
                clipboard,
                projected: false,
                permission,
                #[cfg(windows)]
                interaction_rate: Mutex::new(InteractionRate::new()),
                control_rate: Mutex::new(TokenBucket::new(128.0)),
                timeline_preview_rate: Mutex::new(TokenBucket::new(TIMELINE_PREVIEW_RATE)),
                timeline_control_rate: Mutex::new(TokenBucket::new(TIMELINE_CONTROL_RATE)),
                #[cfg(windows)]
                binary_rate_reported: AtomicBool::new(false),
                document: Mutex::new(DocumentState::default()),
                local_services: Arc::new(Mutex::new(HashMap::new())),
                fast_binary: Arc::new(FastBinaryStore::default()),
            }
        }
        let grants = |values: &[&str]| {
            values
                .iter()
                .map(|value| value.to_string())
                .collect::<Vec<_>>()
        };
        let storage = grants(&["ui:view", "storage"]);
        let with_clipboard = grants(&["ui:view", "storage", "clipboard"]);
        assert!(!view_retired_by_grants(
            &session(false, false, None),
            &storage
        ));
        assert!(
            view_retired_by_grants(&session(false, true, None), &storage),
            "revoking clipboard retires the frozen isolated view"
        );
        assert!(
            !view_retired_by_grants(&session(false, true, None), &with_clipboard),
            "matching grant keeps the view"
        );
        assert!(
            view_retired_by_grants(&session(false, false, None), &with_clipboard),
            "granting clipboard retires the view to apply the new policy"
        );
        assert!(
            !view_retired_by_grants(&session(true, true, None), &storage),
            "trusted-web clipboard is not policy-frozen"
        );
        assert!(
            !view_retired_by_grants(&session(true, false, None), &with_clipboard),
            "trusted-web views are not retired by clipboard-only changes"
        );
        assert!(
            view_retired_by_grants(&session(false, false, Some("rx:bytes")), &storage),
            "missing input permission retires"
        );
        assert!(
            view_retired_by_grants(&session(false, false, None), &grants(&["storage"])),
            "missing ui:view retires"
        );
    }

    #[test]
    fn retire_plugin_preserves_projected_remote_views_of_same_plugin_id() {
        let local_id = format!("test-local-{}", uuid::Uuid::new_v4());
        let projected_id = format!("test-projected-{}", uuid::Uuid::new_v4());
        let make_session = |id: &str, projected: bool| {
            Arc::new(Session {
                binding: Binding {
                    plugin_id: "com.example.shared".into(),
                    install_generation: "gen-1".into(),
                    view_id: "main".into(),
                    tab_id: id.into(),
                    placement: "workspace-tab".into(),
                    bound_port_id: None,
                    tab_session_id: id.into(),
                    view_instance_id: id.into(),
                    port_mode: None,
                    host_window: None,
                    worker_epoch: 1,
                    stream_epoch: 0,
                },
                alive: Arc::new(AtomicBool::new(true)),
                trusted_web: false,
                clipboard: false,
                projected,
                permission: None,
                #[cfg(windows)]
                interaction_rate: Mutex::new(InteractionRate::new()),
                control_rate: Mutex::new(TokenBucket::new(128.0)),
                timeline_preview_rate: Mutex::new(TokenBucket::new(TIMELINE_PREVIEW_RATE)),
                timeline_control_rate: Mutex::new(TokenBucket::new(TIMELINE_CONTROL_RATE)),
                #[cfg(windows)]
                binary_rate_reported: AtomicBool::new(false),
                document: Mutex::new(DocumentState::default()),
                local_services: Arc::new(Mutex::new(HashMap::new())),
                fast_binary: Arc::new(FastBinaryStore::default()),
            })
        };

        let local_session = make_session(&local_id, false);
        let projected_session = make_session(&projected_id, true);
        {
            let mut reg = registry().lock().unwrap_or_else(|e| e.into_inner());
            reg.live
                .insert(local_id.clone(), Arc::clone(&local_session));
            reg.live
                .insert(projected_id.clone(), Arc::clone(&projected_session));
        }

        let retired = retire_registry(None, Some("com.example.shared"));
        assert!(retired.contains(&local_id));
        assert!(!retired.contains(&projected_id));
        assert!(!local_session.alive.load(Ordering::Acquire));
        assert!(projected_session.alive.load(Ordering::Acquire));

        // Cleanup the projected test entry by explicit id
        let cleaned = retire_registry(Some(&projected_id), None);
        assert_eq!(cleaned, vec![projected_id]);
    }

    #[test]
    fn retire_matching_retires_sessions_by_host_window() {
        let qs_id = format!("test-qs-{}", uuid::Uuid::new_v4());
        let main_id = format!("test-main-{}", uuid::Uuid::new_v4());
        let make_session = |id: &str, host_window: Option<&str>| {
            Arc::new(Session {
                binding: Binding {
                    plugin_id: "com.example.host".into(),
                    install_generation: "gen-1".into(),
                    view_id: "dock".into(),
                    tab_id: id.into(),
                    placement: if host_window == Some("quick-send") {
                        "quick-send-panel"
                    } else {
                        "right-dock"
                    }
                    .into(),
                    bound_port_id: None,
                    tab_session_id: id.into(),
                    view_instance_id: id.into(),
                    port_mode: None,
                    host_window: host_window.map(str::to_string),
                    worker_epoch: 1,
                    stream_epoch: 0,
                },
                alive: Arc::new(AtomicBool::new(true)),
                trusted_web: false,
                clipboard: false,
                projected: false,
                permission: None,
                #[cfg(windows)]
                interaction_rate: Mutex::new(InteractionRate::new()),
                control_rate: Mutex::new(TokenBucket::new(128.0)),
                timeline_preview_rate: Mutex::new(TokenBucket::new(TIMELINE_PREVIEW_RATE)),
                timeline_control_rate: Mutex::new(TokenBucket::new(TIMELINE_CONTROL_RATE)),
                #[cfg(windows)]
                binary_rate_reported: AtomicBool::new(false),
                document: Mutex::new(DocumentState::default()),
                local_services: Arc::new(Mutex::new(HashMap::new())),
                fast_binary: Arc::new(FastBinaryStore::default()),
            })
        };

        let qs_session = make_session(&qs_id, Some("quick-send"));
        let main_session = make_session(&main_id, None);
        {
            let mut reg = registry().lock().unwrap_or_else(|e| e.into_inner());
            reg.live.insert(qs_id.clone(), Arc::clone(&qs_session));
            reg.live.insert(main_id.clone(), Arc::clone(&main_session));
        }

        let retired =
            retire_matching(|session| session.binding.host_window.as_deref() == Some("quick-send"));
        assert!(retired.contains(&qs_id));
        assert!(!retired.contains(&main_id));
        assert!(!qs_session.alive.load(Ordering::Acquire));
        assert!(main_session.alive.load(Ordering::Acquire));

        let cleaned = retire_registry(Some(&main_id), None);
        assert_eq!(cleaned, vec![main_id]);
    }
}

pub fn bind_local_service(
    source: tauri::Webview,
    instance_id: String,
    service_id: String,
    port: u16,
    token: Option<String>,
    allowed_methods: Option<Vec<String>>,
) -> Result<(), CommandError> {
    require_main(&source)?;
    let session = session(&instance_id, source.app_handle())?;
    if session.projected {
        return Err(error("projected views cannot bind local services"));
    }
    let permitted = {
        let state = source.state::<AppState>();
        let manager = state
            .config_manager
            .lock()
            .map_err(|e| error(e.to_string()))?;
        manager
            .get_config()
            .entities
            .plugin_configs
            .iter()
            .any(|entry| {
                entry.id == session.binding.plugin_id
                    && entry.enabled
                    && entry.install_generation == session.binding.install_generation
                    && entry
                        .granted_permissions
                        .iter()
                        .any(|p| p == "shell:execute")
            })
    };
    if !permitted {
        return Err(error("shell:execute required"));
    }
    let binding = validate_local_service_binding(
        &service_id,
        port,
        token.as_deref(),
        allowed_methods.as_deref(),
    )
    .map_err(error)?;
    let mut services = session
        .local_services
        .lock()
        .map_err(|e| error(e.to_string()))?;
    if services.len() >= 4 && !services.contains_key(&service_id) {
        return Err(error("local service capacity exceeded"));
    }
    services.insert(service_id, binding);
    Ok(())
}
pub fn unbind_local_service(
    source: tauri::Webview,
    instance_id: String,
    service_id: String,
) -> Result<(), CommandError> {
    require_main(&source)?;
    let session = session(&instance_id, source.app_handle())?;
    if session.projected {
        return Err(error("projected views cannot bind local services"));
    }
    validate_local_service_binding(&service_id, 1024, None, None).map_err(error)?;
    session
        .local_services
        .lock()
        .map_err(|e| error(e.to_string()))?
        .remove(&service_id);
    Ok(())
}
pub async fn stage_binary(
    source: tauri::Webview,
    instance_id: String,
    document_id: String,
    transfer_id: String,
    transfer_type: String,
    bytes: Vec<u8>,
) -> Result<(), CommandError> {
    require_main(&source)?;
    let session = session(&instance_id, source.app_handle())?;
    if session.projected
        || !session.accepts_document(&document_id)
        || !valid_binary_transfer_id(&transfer_id)
        || transfer_type.is_empty()
        || transfer_type.len() > 128
    {
        return Err(error("invalid fast binary request"));
    }
    let byte_length = bytes.len();
    session
        .fast_binary
        .stage(transfer_id.clone(), document_id.clone(), bytes)
        .map_err(error)?;
    let serialized = serde_json::json!({"type":"binary-ready", "documentId":document_id,"transferId":transfer_id,"transferType":transfer_type,"byteLength":byte_length}).to_string();
    let result = dispatch_to_document(
        source.app_handle(),
        Arc::clone(&session),
        instance_id,
        document_id,
        &serialized,
    )
    .await;
    if result.is_err() {
        session.fast_binary.remove(&transfer_id);
    }
    result
}

#[cfg(test)]
mod fast_channel_tests {
    use super::*;
    #[test]
    fn validates_local_bindings() {
        assert!(validate_local_service_binding("scope_1", 1024, Some("token"), None).is_ok());
        for id in ["", "../scope", "??"] {
            assert!(validate_local_service_binding(id, 1024, None, None).is_err());
        }
        assert!(validate_local_service_binding("scope", 80, None, None).is_err());
        for token in ["", "a b", "a\r\n"] {
            assert!(validate_local_service_binding("scope", 1024, Some(token), None).is_err());
        }
        assert!(validate_local_service_binding("scope", 1024, None, Some(&[])).is_err());
        assert!(
            validate_local_service_binding("scope", 1024, None, Some(&["get".into()])).is_err()
        );
        assert_eq!(
            validate_local_service_binding(
                "scope",
                65535,
                None,
                Some(&["GET".into(), "GET".into()])
            )
            .unwrap()
            .allowed_methods,
            vec!["GET"]
        );
    }
    #[test]
    fn binary_is_bounded_document_scoped_and_single_use() {
        let store = FastBinaryStore::default();
        store
            .stage("id".into(), "doc".into(), vec![1, 2, 3])
            .unwrap();
        assert!(store.stage("id".into(), "doc".into(), vec![]).is_err());
        assert!(store.take("id", Some("other")).is_none());
        assert_eq!(store.take("id", Some("doc")), Some(vec![1, 2, 3]));
        assert!(store.take("id", Some("doc")).is_none());
        for n in 0..MAX_FAST_BINARY_ENTRIES {
            store.stage(n.to_string(), "doc".into(), vec![]).unwrap();
        }
        assert!(store
            .stage("overflow".into(), "doc".into(), vec![])
            .is_err());
        store.clear();
        assert!(store.take("0", None).is_none());
    }
    #[test]
    fn dispatch_script_wraps_binary_ready_json_as_string_literal() {
        let serialized = serde_json::json!({
            "type": "binary-ready",
            "documentId": "doc-1",
            "transferId": "transfer-1",
            "transferType": "application/octet-stream",
            "byteLength": 42,
        })
        .to_string();
        let script = format_dispatch_script(&serialized).unwrap();
        assert!(script.starts_with("globalThis.__hypercomViewDispatch(JSON.parse(\""));
        assert!(script.ends_with("\"));"));
        let literal =
            &script["globalThis.__hypercomViewDispatch(JSON.parse(".len()..script.len() - 3];
        let inner: String = serde_json::from_str(literal).unwrap();
        let parsed: Value = serde_json::from_str(&inner).unwrap();
        assert_eq!(parsed["type"], "binary-ready");
        assert_eq!(parsed["documentId"], "doc-1");
        assert_eq!(parsed["transferId"], "transfer-1");
        assert_eq!(parsed["transferType"], "application/octet-stream");
        assert_eq!(parsed["byteLength"], 42);
    }
}
