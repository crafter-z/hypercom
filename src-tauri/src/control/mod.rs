//! Unified local IPC and remote TLS 1.3 control plane for HyperCom.
//!
//! Hosts a same-user local IPC listener (`LocalListener`), an optional pinned
//! TLS 1.3 remote host (`Authority` + `build_tls_acceptor`), and a 1-second TTL
//! lease reaper over `PortLeaseRegistry` and `SerialEventHub`.

pub mod agent_kit;
pub mod artifacts;
mod dispatch;
pub mod host_ops;
pub mod host_ui_bridge;
pub mod plugin_bridge;
mod server;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::Emitter;
use tokio::sync::watch;
use uuid::Uuid;

use hypercom_protocol::{
    validate_endpoint_name, Access, Authority, HostError, LoanInfoDto, Peer, RemoteClientDto,
    RemoteInvite, RemotePermissions, RemoteRole, RemoteStatusDto, DEFAULT_ENDPOINT,
    PROTOCOL_VERSION,
};

use crate::{logger, serial};

pub(crate) use dispatch::loan_meta_to_dto;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollaborationStatusDto {
    pub host_id: String,
    pub protocol: u32,
    pub local_endpoint: String,
    pub local_running: bool,
    pub local_clients: usize,
    pub remote: RemoteStatusDto,
    pub remote_clients: usize,
    pub active_loans: Vec<LoanInfoDto>,
}

#[derive(Clone)]
pub(crate) enum Actor {
    Local {
        conn_owner: String,
    },
    Remote {
        peer: Arc<Peer>,
        conn_owner: String,
    },
}

/// Stable owner across connections: local IPC is already same-user, and a
/// remote caller must authenticate as the same peer after reconnecting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ControlPrincipal {
    Local,
    Remote(String),
}

impl Actor {
    pub(crate) fn principal(&self) -> ControlPrincipal {
        match self {
            Self::Local { .. } => ControlPrincipal::Local,
            Self::Remote { peer, .. } => ControlPrincipal::Remote(peer.id().to_string()),
        }
    }

    pub(crate) fn is_local(&self) -> bool {
        matches!(self, Self::Local { .. })
    }

    pub(crate) fn conn_owner(&self) -> &str {
        match self {
            Self::Local { conn_owner } | Self::Remote { conn_owner, .. } => conn_owner,
        }
    }

    pub(crate) fn check_access(&self, access: Access, port_id: Option<&str>) -> Result<(), HostError> {
        match self {
            Self::Local { .. } => Ok(()),
            Self::Remote { peer, .. } => peer.check(access, port_id),
        }
    }

    pub(crate) fn default_source(&self) -> String {
        match self {
            Self::Local { .. } => "local".to_string(),
            Self::Remote { peer, .. } => format!("remote:{}", peer.label()),
        }
    }
}

struct RemoteServerHandle {
    listen_addr: String,
    advertise_addr: String,
    authority: Arc<Authority>,
    remote_clients: Arc<AtomicUsize>,
    stop_tx: watch::Sender<bool>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Debug, Clone)]
pub(crate) struct RemoteLeaseTrack {
    pub(crate) profile_id: String,
    pub(crate) namespaced_port_id: String,
    pub(crate) conn_owner: String,
    pub(crate) connection_bound: bool,
}

pub struct ControlHub {
    host_id: String,
    endpoint_name: String,
    state_dir: PathBuf,
    serial_manager: Arc<Mutex<serial::SerialManager>>,
    event_hub: Arc<serial::SerialEventHub>,
    lease_registry: Arc<serial::PortLeaseRegistry>,
    log_manager: Arc<logger::LogManager>,
    app_handle: Mutex<Option<tauri::AppHandle>>,
    remote_clients: Mutex<Option<Arc<crate::remote_client::RemoteClientManager>>>,
    remote_leases: Mutex<HashMap<String, RemoteLeaseTrack>>,
    artifact_store: Arc<artifacts::ArtifactStore>,
    plugin_bridge: Arc<plugin_bridge::PluginControlBridge>,
    host_ui_bridge: Arc<host_ui_bridge::HostUiBridge>,
    file_transfers: Arc<host_ops::SerialFileSendRegistry>,
    config_manager: OnceLock<Arc<Mutex<crate::config::ConfigManager>>>,
    diag_logger: OnceLock<Arc<crate::diaglog::DiagLogger>>,
    serial_work: OnceLock<Arc<crate::commands::SerialWorkState>>,
    file_send_cancel: OnceLock<Arc<Mutex<HashMap<String, crate::commands::FileSendRegistration>>>>,
    local_running: AtomicBool,
    local_clients: AtomicUsize,
    remote_state: tokio::sync::Mutex<Option<RemoteServerHandle>>,
    authority_io: tokio::sync::Mutex<()>,
    authority_cache: Mutex<Option<Arc<Authority>>>,
    shutdown_tx: watch::Sender<bool>,
}

pub(crate) fn resolve_artifacts_dir(state_dir: &Path) -> PathBuf {
    state_dir
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.join("control-artifacts"))
        .unwrap_or_else(|| state_dir.join("artifacts"))
}

impl ControlHub {
    pub fn new(
        serial_manager: Arc<Mutex<serial::SerialManager>>,
        event_hub: Arc<serial::SerialEventHub>,
        lease_registry: Arc<serial::PortLeaseRegistry>,
        log_manager: Arc<logger::LogManager>,
        state_dir: PathBuf,
    ) -> Self {
        let endpoint_name = resolve_endpoint_name();
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let artifact_store = Arc::new(artifacts::ArtifactStore::new(resolve_artifacts_dir(&state_dir)));
        let plugin_bridge = Arc::new(plugin_bridge::PluginControlBridge::new());
        let host_ui_bridge = Arc::new(host_ui_bridge::HostUiBridge::new());
        let file_transfers = Arc::new(host_ops::SerialFileSendRegistry::new());
        Self {
            host_id: Uuid::new_v4().to_string(),
            endpoint_name,
            state_dir,
            serial_manager,
            event_hub,
            lease_registry,
            log_manager,
            app_handle: Mutex::new(None),
            remote_clients: Mutex::new(None),
            remote_leases: Mutex::new(HashMap::new()),
            artifact_store,
            plugin_bridge,
            host_ui_bridge,
            file_transfers,
            config_manager: OnceLock::new(),
            diag_logger: OnceLock::new(),
            serial_work: OnceLock::new(),
            file_send_cancel: OnceLock::new(),
            local_running: AtomicBool::new(false),
            local_clients: AtomicUsize::new(0),
            remote_state: tokio::sync::Mutex::new(None),
            authority_io: tokio::sync::Mutex::new(()),
            authority_cache: Mutex::new(None),
            shutdown_tx,
        }
    }

    pub fn host_id(&self) -> &str {
        &self.host_id
    }

    pub fn endpoint_name(&self) -> &str {
        &self.endpoint_name
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    pub fn set_app_handle(&self, handle: tauri::AppHandle) {
        if let Ok(mut guard) = self.app_handle.lock() {
            *guard = Some(handle);
        }
    }

    pub(crate) fn app_handle(&self) -> Option<tauri::AppHandle> {
        self.app_handle
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    }

    pub fn artifact_store(&self) -> &Arc<artifacts::ArtifactStore> {
        &self.artifact_store
    }

    pub fn plugin_bridge(&self) -> &Arc<plugin_bridge::PluginControlBridge> {
        &self.plugin_bridge
    }

    pub fn host_ui_bridge(&self) -> &Arc<host_ui_bridge::HostUiBridge> {
        &self.host_ui_bridge
    }

    pub fn set_host_services(
        &self,
        config_manager: Arc<Mutex<crate::config::ConfigManager>>,
        diag_logger: Arc<crate::diaglog::DiagLogger>,
        serial_work: Arc<crate::commands::SerialWorkState>,
        file_send_cancel: Arc<Mutex<HashMap<String, crate::commands::FileSendRegistration>>>,
    ) {
        let _ = self.config_manager.set(config_manager);
        let _ = self.diag_logger.set(diag_logger);
        let _ = self.serial_work.set(serial_work);
        let _ = self.file_send_cancel.set(file_send_cancel);
    }

    pub fn set_remote_clients(&self, clients: Arc<crate::remote_client::RemoteClientManager>) {
        if let Ok(mut guard) = self.remote_clients.lock() {
            *guard = Some(clients);
        }
    }

    pub(crate) fn remote_clients(&self) -> Option<Arc<crate::remote_client::RemoteClientManager>> {
        self.remote_clients
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(Arc::clone))
    }

    /// Start background control services (local IPC listener + TTL lease reaper).
    pub fn start(self: &Arc<Self>) {
        self.start_local_server();
        self.start_lease_reaper();
    }

    fn start_lease_reaper(self: &Arc<Self>) {
        let hub = Arc::clone(self);
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut ticks: u64 = 0;
            loop {
                tokio::select! {
                    _ = interval.tick() => {
                        let reaped = hub.lease_registry.reap_expired(Some(&hub.event_hub)).await;
                        if reaped > 0 {
                            log::info!("Reaped {reaped} expired port lease(s)");
                        }
                        ticks = ticks.wrapping_add(1);
                        if ticks.is_multiple_of(30) {
                            let store = Arc::clone(&hub.artifact_store);
                            if let Ok(removed) = tokio::task::spawn_blocking(move || store.reap_expired()).await {
                                if removed > 0 {
                                    log::info!("Reaped {removed} expired staged artifact(s)");
                                }
                            }
                            let reaped_jobs = hub.plugin_bridge.reap_finished_jobs();
                            if reaped_jobs > 0 {
                                log::info!("Reaped {reaped_jobs} expired finished plugin job(s)");
                            }
                        }
                    }
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                }
            }
        });
    }

    pub async fn shutdown(&self) {
        self.shutdown_tx.send_replace(true);
        self.local_running.store(false, Ordering::Release);
        let _ = self.stop_remote().await;
        if let Ok(mut guard) = self.remote_clients.lock() {
            *guard = None;
        }
        if let Ok(mut leases) = self.remote_leases.lock() {
            leases.clear();
        }
        self.host_ui_bridge.cancel_all();
        self.artifact_store.cleanup_all();
    }

    pub(crate) fn emit_note(
        &self,
        port_id: &str,
        text: &str,
        source: Option<&str>,
        timestamp: i64,
        generation: u64,
    ) {
        let app = self
            .app_handle
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        if let Some(app) = app {
            let _ = app.emit(
                "serial:note",
                serial::SerialNoteEvent {
                    port_id: port_id.to_string(),
                    text: text.to_string(),
                    source: source.map(str::to_string),
                    timestamp,
                    generation,
                },
            );
        }
    }

    pub(crate) fn emit_external_tx(
        &self,
        port_id: &str,
        timestamp: i64,
        generation: u64,
        data: &[u8],
        source: Option<&str>,
    ) {
        let app = self
            .app_handle
            .lock()
            .ok()
            .and_then(|guard| guard.clone());
        if let Some(app) = app {
            let _ = app.emit(
                "serial:external-tx",
                serial::SerialExternalTxEvent {
                    port_id: port_id.to_string(),
                    timestamp,
                    generation,
                    data: data.to_vec(),
                    source: source.map(str::to_string),
                },
            );
        }
    }

    async fn get_or_open_authority(
        &self,
        desired_endpoint: Option<String>,
    ) -> Result<Arc<Authority>, HostError> {
        let _io_guard = self.authority_io.lock().await;
        self.open_authority_locked(desired_endpoint).await
    }

    async fn get_existing_authority(&self) -> Result<Option<Arc<Authority>>, HostError> {
        let _io_guard = self.authority_io.lock().await;
        if let Some(auth) = self.cached_authority(None)? {
            return Ok(Some(auth));
        }
        let state_dir = self.state_dir.clone();
        let exists = tokio::task::spawn_blocking(move || authority_files_exist(&state_dir))
            .await
            .map_err(|err| {
                HostError::new("host_unavailable", format!("authority probe panicked: {err}"))
            })?
            .map_err(|err| {
                HostError::new(
                    "host_unavailable",
                    format!("failed to open host authority: {err}"),
                )
            })?;
        if !exists {
            return Ok(None);
        }
        self.open_authority_locked(None).await.map(Some)
    }

    fn cached_authority(
        &self,
        desired_endpoint: Option<&str>,
    ) -> Result<Option<Arc<Authority>>, HostError> {
        let guard = self
            .authority_cache
            .lock()
            .map_err(|_| HostError::new("host_unavailable", "authority cache poisoned"))?;
        Ok(guard.as_ref().and_then(|auth| match desired_endpoint {
            None => Some(Arc::clone(auth)),
            Some(ep) if auth.endpoint() == ep => Some(Arc::clone(auth)),
            Some(_) => None,
        }))
    }

    async fn open_authority_locked(
        &self,
        desired_endpoint: Option<String>,
    ) -> Result<Arc<Authority>, HostError> {
        if let Some(auth) = self.cached_authority(desired_endpoint.as_deref())? {
            return Ok(auth);
        }
        if desired_endpoint.is_some() {
            let mut guard = self
                .authority_cache
                .lock()
                .map_err(|_| HostError::new("host_unavailable", "authority cache poisoned"))?;
            *guard = None;
        }
        let state_dir = self.state_dir.clone();
        let endpoint = desired_endpoint.unwrap_or_default();
        let opened = tokio::task::spawn_blocking(move || Authority::open(&state_dir, endpoint))
            .await
            .map_err(|err| {
                HostError::new("host_unavailable", format!("authority open panicked: {err}"))
            })?
            .map_err(|err| {
                HostError::new(
                    "host_unavailable",
                    format!("failed to open host authority: {err}"),
                )
            })?;
        let arc = Arc::new(opened);
        let mut guard = self
            .authority_cache
            .lock()
            .map_err(|_| HostError::new("host_unavailable", "authority cache poisoned"))?;
        *guard = Some(Arc::clone(&arc));
        Ok(arc)
    }

    pub async fn remote_status(&self) -> Result<RemoteStatusDto, HostError> {
        {
            let guard = self.remote_state.lock().await;
            if let Some(handle) = guard.as_ref() {
                return Ok(RemoteStatusDto {
                    enabled: true,
                    endpoint: handle.advertise_addr.clone(),
                    server_id: handle.authority.server_id().to_string(),
                    certificate_sha256: handle.authority.certificate_sha256().to_string(),
                });
            }
        }
        let auth = self.get_or_open_authority(None).await?;
        Ok(RemoteStatusDto {
            enabled: false,
            endpoint: auth.endpoint().to_string(),
            server_id: auth.server_id().to_string(),
            certificate_sha256: auth.certificate_sha256().to_string(),
        })
    }

    pub(crate) async fn collaboration_status(&self, actor: Option<&Actor>) -> CollaborationStatusDto {
        let (remote, remote_clients) = {
            let guard = self.remote_state.lock().await;
            if let Some(handle) = guard.as_ref() {
                (
                    RemoteStatusDto {
                        enabled: true,
                        endpoint: handle.advertise_addr.clone(),
                        server_id: handle.authority.server_id().to_string(),
                        certificate_sha256: handle.authority.certificate_sha256().to_string(),
                    },
                    handle.remote_clients.load(Ordering::Acquire),
                )
            } else {
                let cached = self
                    .authority_cache
                    .lock()
                    .ok()
                    .and_then(|c| c.as_ref().cloned());
                let dto = match cached {
                    Some(auth) => RemoteStatusDto {
                        enabled: false,
                        endpoint: auth.endpoint().to_string(),
                        server_id: auth.server_id().to_string(),
                        certificate_sha256: auth.certificate_sha256().to_string(),
                    },
                    None => RemoteStatusDto {
                        enabled: false,
                        endpoint: String::new(),
                        server_id: String::new(),
                        certificate_sha256: String::new(),
                    },
                };
                (dto, 0)
            }
        };

        CollaborationStatusDto {
            host_id: self.host_id.clone(),
            protocol: PROTOCOL_VERSION,
            local_endpoint: self.endpoint_name.clone(),
            local_running: self.local_running.load(Ordering::Acquire),
            local_clients: self.local_clients.load(Ordering::Acquire),
            remote,
            remote_clients,
            active_loans: self.list_loans_for_actor(actor),
        }
    }

    pub(crate) fn list_loans_for_actor(&self, actor: Option<&Actor>) -> Vec<LoanInfoDto> {
        self.lease_registry
            .list_entries()
            .into_iter()
            .filter(|(port_id, _, _)| {
                actor.is_none_or(|a| a.check_access(Access::Observe, Some(port_id)).is_ok())
            })
            .map(|(port_id, generation, meta)| loan_meta_to_dto(&port_id, generation, meta))
            .collect()
    }

    pub async fn create_invite(
        &self,
        label: String,
        ports: Vec<String>,
        role: RemoteRole,
        allow_loan: bool,
        device_plugins: bool,
        ttl_ms: Option<u64>,
    ) -> Result<RemoteInvite, HostError> {
        let authority = {
            let guard = self.remote_state.lock().await;
            let handle = guard.as_ref().ok_or_else(|| {
                HostError::new(
                    "host_unavailable",
                    "start the remote TLS host before creating an invitation",
                )
            })?;
            Arc::clone(&handle.authority)
        };
        authority.invite(
            label,
            RemotePermissions {
                role,
                ports,
                allow_loan,
                automation: false,
                device_plugins,
                device_tools: false,
            },
            ttl_ms,
        )
    }

    pub async fn list_clients(&self) -> Result<Vec<RemoteClientDto>, HostError> {
        let Some(authority) = self.get_existing_authority().await? else {
            return Ok(Vec::new());
        };
        Ok(authority.list())
    }

    pub async fn revoke_client(&self, client_id: &str) -> Result<RemoteClientDto, HostError> {
        let Some(authority) = self.get_existing_authority().await? else {
            return Err(HostError::new("unknown_client", "no such paired client"));
        };
        let dto = authority.revoke(client_id)?;
        self.release_client_leases(client_id).await;
        Ok(dto)
    }

    pub async fn forget_client(&self, client_id: String) -> Result<(), HostError> {
        let Some(authority) = self.get_existing_authority().await? else {
            return Err(HostError::new("unknown_client", "no such paired client"));
        };
        let id = client_id.clone();
        tokio::task::spawn_blocking(move || authority.forget(&id))
            .await
            .map_err(|error| HostError::new("host_unavailable", format!("forget client failed: {error}")))??;
        self.release_client_leases(&client_id).await;
        Ok(())
    }

    async fn release_client_leases(&self, client_id: &str) {
        // Release even if the socket still has teardown work to drain.
        self.lease_registry
            .release_by_owner_prefix(Some(&self.event_hub), &format!("remote:{client_id}:"))
            .await;
    }

    pub async fn reclaim_loan_local(&self, port_id: &str) -> Result<serial::LeaseRecovery, HostError> {
        let recovery = self
            .lease_registry
            .reclaim_port(Some(&self.event_hub), port_id)
            .await
            .map_err(|err| HostError::new("serial_error", err))?;
        match recovery {
            Some(rec) => {
                let note = format!("[协作] 已强制回收 {port_id} ({})", rec.state);
                let generation = self
                    .serial_manager
                    .lock()
                    .ok()
                    .and_then(|m| m.status_generation(port_id))
                    .unwrap_or(0);
                self.emit_note(
                    port_id,
                    &note,
                    Some("local"),
                    chrono::Utc::now().timestamp_millis(),
                    generation,
                );
                Ok(rec)
            }
            None => Ok(serial::LeaseRecovery {
                state: "not-loaned".to_string(),
                error: None,
            }),
        }
    }
}

fn authority_files_exist(dir: &Path) -> std::io::Result<bool> {
    match std::fs::symlink_metadata(dir) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(err),
    }
    for name in ["identity.protected", "grants.protected"] {
        match std::fs::symlink_metadata(dir.join(name)) {
            Ok(_) => return Ok(true),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
    }
    Ok(false)
}

fn resolve_endpoint_name() -> String {
    match std::env::var("HYPERCOM_HOST_ENDPOINT") {
        Ok(val) if !val.trim().is_empty() => {
            let trimmed = val.trim().to_string();
            if let Err(err) = validate_endpoint_name(&trimmed) {
                log::warn!(
                    "Invalid HYPERCOM_HOST_ENDPOINT '{}': {}; falling back to '{}'",
                    trimmed,
                    err.message,
                    DEFAULT_ENDPOINT
                );
                DEFAULT_ENDPOINT.to_string()
            } else {
                trimmed
            }
        }
        _ => DEFAULT_ENDPOINT.to_string(),
    }
}
