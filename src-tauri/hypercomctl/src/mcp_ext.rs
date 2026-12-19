use super::{
    opt_bool, opt_bounded_u64, opt_positive_u64, opt_positive_usize, opt_str, opt_u64,
    parse_opt_bool, parse_opt_non_empty_str, parse_string_array, req_str, tool_err,
    tool_err_host, tool_ok, McpState,
};
use crate::remote_cmd::{open_profile_store, redacted_profile_json};
use hypercom_protocol::{
    AsyncControlClient, ControlCommand, DiagLogResultDto, LogFileInfoDto, LogReadResultDto,
    RemoteClientDto, RemoteInvite, RemoteRole, RemoteStatusDto, SerialFileTransferDto,
    SerialRecoveryDto, MAX_LOG_READ_BYTES, MAX_POLL_MS, MAX_SERIAL_FILE_CHUNK_BYTES,
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::Instant;

pub(super) fn is_extended_tool(name: &str) -> bool {
    matches!(
        name,
        "reclaim_serial_loan"
            | "remote_host_status"
            | "remote_host_start"
            | "remote_host_stop"
            | "remote_host_create_invite"
            | "remote_host_list_clients"
            | "remote_host_revoke_client"
            | "remote_list_profiles"
            | "remote_pair"
            | "remote_check"
            | "remote_forget"
            | "get_config"
            | "patch_config"
            | "upsert_config_entity"
            | "delete_config_entity"
            | "list_log_files"
            | "read_log_file"
            | "start_logging"
            | "stop_logging"
            | "read_diag_log"
            | "clear_diag_log"
            | "send_serial_file"
            | "poll_serial_file_send"
            | "cancel_serial_file_send"
            | "set_simulation"
            | "get_workspace_state"
            | "focus_port_tab"
            | "start_command_set"
            | "stop_cyclic_send"
    )
}

pub(super) async fn execute_extended_tool(
    state: &mut McpState,
    name: &str,
    args: Value,
) -> Value {
    match name {
        "reclaim_serial_loan" => {
            let Some(port_id) = req_str(&args, "portId") else {
                return tool_err("invalid_request", "missing required string field `portId`");
            };
            match state
                .call_host_typed::<SerialRecoveryDto>(ControlCommand::ReclaimLoan { port_id })
                .await
            {
                Ok(recovery) => tool_ok(serde_json::to_value(recovery).unwrap_or(Value::Null)),
                Err(e) => tool_err_host(e),
            }
        }
        "remote_host_status" => match state
            .call_host_typed::<RemoteStatusDto>(ControlCommand::RemoteStatus)
            .await
        {
            Ok(status) => tool_ok(serde_json::to_value(status).unwrap_or(Value::Null)),
            Err(e) => tool_err_host(e),
        },
        "remote_host_start" => {
            let Some(listen) = req_str(&args, "listen") else {
                return tool_err("invalid_request", "missing required string field `listen`");
            };
            let advertise = match parse_opt_non_empty_str(&args, "advertise") {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host_typed::<RemoteStatusDto>(ControlCommand::RemoteStart {
                    listen,
                    advertise,
                })
                .await
            {
                Ok(status) => tool_ok(serde_json::to_value(status).unwrap_or(Value::Null)),
                Err(e) => tool_err_host(e),
            }
        }
        "remote_host_stop" => match state.call_host(ControlCommand::RemoteStop).await {
            Ok(val) => tool_ok(val),
            Err(e) => tool_err_host(e),
        },
        "remote_host_create_invite" => {
            let Some(label) = req_str(&args, "label") else {
                return tool_err("invalid_request", "missing required string field `label`");
            };
            let Some(raw_ports) = args.get("ports") else {
                return tool_err("invalid_request", "missing required array field `ports`");
            };
            let ports = match parse_string_array(raw_ports, "ports") {
                Ok(list) if !list.is_empty() => list,
                Ok(_) => return tool_err("invalid_request", "`ports` cannot be empty"),
                Err(msg) => return tool_err("invalid_request", msg),
            };
            let role_raw = opt_str(&args, "role").unwrap_or_else(|| "observe".to_owned());
            if let Err(err) = role_raw.parse::<RemoteRole>() {
                return tool_err("invalid_request", err.message);
            }
            let allow_loan = match parse_opt_bool(&args, "allowLoan") {
                Ok(v) => v.unwrap_or(false),
                Err(msg) => return tool_err("invalid_request", msg),
            };
            let device_plugins = match parse_opt_bool(&args, "devicePlugins") {
                Ok(v) => v.unwrap_or(false),
                Err(msg) => return tool_err("invalid_request", msg),
            };
            let ttl_secs = match opt_bounded_u64(&args, "ttlSecs", 1, 3600) {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host_typed::<RemoteInvite>(ControlCommand::RemoteCreateInvite {
                    label,
                    ports,
                    role: role_raw,
                    allow_loan,
                    device_plugins,
                    ttl_secs,
                })
                .await
            {
                Ok(invite) => tool_ok(serde_json::to_value(invite).unwrap_or(Value::Null)),
                Err(e) => tool_err_host(e),
            }
        }
        "remote_host_list_clients" => match state
            .call_host_typed::<Vec<RemoteClientDto>>(ControlCommand::RemoteListClients)
            .await
        {
            Ok(clients) => tool_ok(json!({ "clients": clients })),
            Err(e) => tool_err_host(e),
        },
        "remote_host_revoke_client" => {
            let Some(client_id) = req_str(&args, "clientId") else {
                return tool_err("invalid_request", "missing required string field `clientId`");
            };
            match state
                .call_host_typed::<RemoteClientDto>(ControlCommand::RemoteRevokeClient {
                    client_id,
                })
                .await
            {
                Ok(client) => tool_ok(serde_json::to_value(client).unwrap_or(Value::Null)),
                Err(e) => tool_err_host(e),
            }
        }
        "remote_list_profiles" => {
            let store = match open_profile_store() {
                Ok(s) => s,
                Err(f) => return tool_err(&f.code, f.message),
            };
            match store.list() {
                Ok(list) => {
                    let profiles: Vec<Value> = list
                        .iter()
                        .map(|p| redacted_profile_json(&p.id, &p.profile))
                        .collect();
                    tool_ok(json!({ "profiles": profiles }))
                }
                Err(e) => tool_err_host(e),
            }
        }
        "remote_pair" => {
            let Some(profile) = req_str(&args, "profile") else {
                return tool_err("invalid_request", "missing required string field `profile`");
            };
            let invite: RemoteInvite = match args.get("invite") {
                Some(Value::String(s)) => match serde_json::from_str(s) {
                    Ok(inv) => inv,
                    Err(e) => return tool_err("invalid_request", format!("invalid invite JSON: {e}")),
                },
                Some(val) if val.is_object() => match serde_json::from_value(val.clone()) {
                    Ok(inv) => inv,
                    Err(e) => return tool_err("invalid_request", format!("invalid invite object: {e}")),
                },
                _ => return tool_err("invalid_request", "missing `invite` object or JSON string"),
            };
            let store = match open_profile_store() {
                Ok(s) => s,
                Err(f) => return tool_err(&f.code, f.message),
            };
            if let Err(e) = store.preflight(&profile) {
                return tool_err_host(e);
            }
            let reservation = match store.reserve(&profile) {
                Ok(r) => r,
                Err(e) => return tool_err_host(e),
            };
            if let Err(e) = reservation.prepare_create() {
                return tool_err_host(e);
            }
            let paired = match AsyncControlClient::pair_remote(&invite).await {
                Ok(p) => p,
                Err(e) => return tool_err_host(e),
            };
            if let Err(e) = reservation.create(&paired) {
                return tool_err(
                    "outcome_unknown",
                    format!(
                        "pairing succeeded on server {} (clientId {}), but saving local profile failed ({}): {}",
                        paired.server_id, paired.client_id, e.code, e.message
                    ),
                );
            }
            tool_ok(redacted_profile_json(&profile, &paired))
        }
        "remote_check" => {
            let Some(profile_name) = req_str(&args, "profile") else {
                return tool_err("invalid_request", "missing required string field `profile`");
            };
            let store = match open_profile_store() {
                Ok(s) => s,
                Err(f) => return tool_err(&f.code, f.message),
            };
            let profile = match store.load(&profile_name) {
                Ok(p) => p,
                Err(e) => return tool_err_host(e),
            };
            let mut client = match AsyncControlClient::connect_remote(&profile).await {
                Ok(c) => c,
                Err(e) => return tool_err_host(e),
            };
            let hello = client
                .call(ControlCommand::Hello)
                .await
                .unwrap_or_else(|_| client.hello_info().clone());
            let mut summary = redacted_profile_json(&profile_name, &profile);
            if let Some(obj) = summary.as_object_mut() {
                obj.insert("hostId".into(), json!(client.host_id()));
                obj.insert("hello".into(), hello);
            }
            tool_ok(summary)
        }
        "remote_forget" => {
            let Some(profile) = req_str(&args, "profile") else {
                return tool_err("invalid_request", "missing required string field `profile`");
            };
            let store = match open_profile_store() {
                Ok(s) => s,
                Err(f) => return tool_err(&f.code, f.message),
            };
            match store.remove(&profile) {
                Ok(()) => tool_ok(json!({ "profile": profile, "forgotten": true })),
                Err(e) => tool_err_host(e),
            }
        }
        "get_config" => match state.call_host(ControlCommand::GetConfig).await {
            Ok(val) => tool_ok(val),
            Err(e) => tool_err_host(e),
        },
        "patch_config" => {
            let Some(patch) = args.get("patch").filter(|v| v.is_object()).cloned() else {
                return tool_err("invalid_request", "`patch` must be a JSON object");
            };
            let expected_revision = opt_u64(&args, "expectedRevision");
            let replace_all = match parse_opt_bool(&args, "replaceAll") {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host(ControlCommand::PatchConfig {
                    patch,
                    expected_revision,
                    replace_all,
                })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "upsert_config_entity" => {
            let Some(kind) = req_str(&args, "kind") else {
                return tool_err("invalid_request", "missing required string field `kind`");
            };
            let Some(item) = args.get("item").filter(|v| v.is_object()).cloned() else {
                return tool_err("invalid_request", "`item` must be a JSON object");
            };
            let expected_revision = opt_u64(&args, "expectedRevision");
            match state
                .call_host(ControlCommand::UpsertConfigEntity {
                    kind,
                    item,
                    expected_revision,
                })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "delete_config_entity" => {
            let Some(kind) = req_str(&args, "kind") else {
                return tool_err("invalid_request", "missing required string field `kind`");
            };
            let Some(id) = req_str(&args, "id") else {
                return tool_err("invalid_request", "missing required string field `id`");
            };
            let expected_revision = opt_u64(&args, "expectedRevision");
            match state
                .call_host(ControlCommand::DeleteConfigEntity {
                    kind,
                    id,
                    expected_revision,
                })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "list_log_files" => {
            let port_id = match parse_opt_non_empty_str(&args, "portId") {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host_typed::<Vec<LogFileInfoDto>>(ControlCommand::ListLogFiles { port_id })
                .await
            {
                Ok(files) => tool_ok(json!({ "files": files })),
                Err(e) => tool_err_host(e),
            }
        }
        "read_log_file" => {
            let Some(path) = req_str(&args, "path") else {
                return tool_err("invalid_request", "missing required string field `path`");
            };
            let target = match parse_opt_non_empty_str(&args, "target") {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            let offset = opt_u64(&args, "offset");
            let tail_bytes = match opt_positive_u64(&args, "tailBytes") {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            if offset.is_some() && tail_bytes.is_some() {
                return tool_err(
                    "invalid_request",
                    "`offset` and `tailBytes` are mutually exclusive",
                );
            }
            let max_bytes = match opt_positive_usize(&args, "maxBytes") {
                Ok(Some(n)) if n <= MAX_LOG_READ_BYTES => Some(n),
                Ok(Some(_)) => {
                    return tool_err(
                        "invalid_request",
                        format!("`maxBytes` must be 1..={MAX_LOG_READ_BYTES}"),
                    )
                }
                Ok(None) => None,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host_typed::<LogReadResultDto>(ControlCommand::ReadLogFile {
                    target,
                    path,
                    offset,
                    tail_bytes,
                    max_bytes,
                })
                .await
            {
                Ok(res) => tool_ok(serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => tool_err_host(e),
            }
        }
        "start_logging" => {
            let Some(port_id) = req_str(&args, "portId") else {
                return tool_err("invalid_request", "missing required string field `portId`");
            };
            match state
                .call_host(ControlCommand::StartLogging { port_id })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "stop_logging" => {
            let Some(port_id) = req_str(&args, "portId") else {
                return tool_err("invalid_request", "missing required string field `portId`");
            };
            match state
                .call_host(ControlCommand::StopLogging { port_id })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "read_diag_log" => {
            let limit = match opt_bounded_u64(&args, "limit", 1, 20_000) {
                Ok(v) => v.map(|n| n as usize),
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host_typed::<DiagLogResultDto>(ControlCommand::ReadDiagLog { limit })
                .await
            {
                Ok(res) => tool_ok(serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(e) => tool_err_host(e),
            }
        }
        "clear_diag_log" => match state.call_host(ControlCommand::ClearDiagLog).await {
            Ok(val) => tool_ok(val),
            Err(e) => tool_err_host(e),
        },
        "send_serial_file" => send_serial_file_mcp(state, args).await,
        "poll_serial_file_send" => {
            let Some(port_id) = req_str(&args, "portId") else {
                return tool_err("invalid_request", "missing required string field `portId`");
            };
            let Some(transfer_id) = req_str(&args, "transferId") else {
                return tool_err("invalid_request", "missing required string field `transferId`");
            };
            let wait_ms = opt_u64(&args, "waitMs").unwrap_or(0).min(MAX_POLL_MS);
            match state
                .call_host_typed::<SerialFileTransferDto>(ControlCommand::PollSerialFileSend {
                    port_id,
                    transfer_id,
                    wait_ms,
                })
                .await
            {
                Ok(status) => tool_ok(serde_json::to_value(status).unwrap_or(Value::Null)),
                Err(e) => tool_err_host(e),
            }
        }
        "cancel_serial_file_send" => {
            let Some(port_id) = req_str(&args, "portId") else {
                return tool_err("invalid_request", "missing required string field `portId`");
            };
            let Some(transfer_id) = req_str(&args, "transferId") else {
                return tool_err("invalid_request", "missing required string field `transferId`");
            };
            match state
                .call_host(ControlCommand::CancelSerialFileSend {
                    port_id,
                    transfer_id,
                })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "set_simulation" => {
            let Some(enabled) = opt_bool(&args, "enabled") else {
                return tool_err("invalid_request", "missing required boolean field `enabled`");
            };
            match state
                .call_host(ControlCommand::SetSimulation { enabled })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "get_workspace_state" => match state.call_host(ControlCommand::GetWorkspaceState).await {
            Ok(val) => tool_ok(val),
            Err(e) => tool_err_host(e),
        },
        "focus_port_tab" => {
            let Some(port_id) = req_str(&args, "portId") else {
                return tool_err("invalid_request", "missing required string field `portId`");
            };
            let open_if_missing = match parse_opt_bool(&args, "openIfMissing") {
                Ok(v) => v.unwrap_or(false),
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host(ControlCommand::FocusPortTab {
                    port_id,
                    open_if_missing,
                })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "start_command_set" => {
            let Some(set_id) = req_str(&args, "setId") else {
                return tool_err("invalid_request", "missing required string field `setId`");
            };
            let port_id = match parse_opt_non_empty_str(&args, "portId") {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host(ControlCommand::StartCommandSet { set_id, port_id })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        "stop_cyclic_send" => {
            let port_id = match parse_opt_non_empty_str(&args, "portId") {
                Ok(v) => v,
                Err(msg) => return tool_err("invalid_request", msg),
            };
            match state
                .call_host(ControlCommand::StopCyclicSend { port_id })
                .await
            {
                Ok(val) => tool_ok(val),
                Err(e) => tool_err_host(e),
            }
        }
        _ => tool_err("unknown_tool", format!("Unknown tool: {name}")),
    }
}

async fn send_serial_file_mcp(state: &mut McpState, args: Value) -> Value {
    let Some(port_id) = req_str(&args, "portId") else {
        return tool_err("invalid_request", "missing required string field `portId`");
    };
    let file_path = match parse_opt_non_empty_str(&args, "filePath") {
        Ok(v) => v,
        Err(msg) => return tool_err("invalid_request", msg),
    };
    let artifact_id = match parse_opt_non_empty_str(&args, "artifactId") {
        Ok(v) => v,
        Err(msg) => return tool_err("invalid_request", msg),
    };
    if file_path.is_some() == artifact_id.is_some() {
        return tool_err(
            "invalid_request",
            "provide exactly one of `filePath` or `artifactId`",
        );
    }
    let chunk_size = match opt_positive_usize(&args, "chunkSize") {
        Ok(Some(n)) if n <= MAX_SERIAL_FILE_CHUNK_BYTES => Some(n),
        Ok(Some(_)) => {
            return tool_err(
                "invalid_request",
                format!("`chunkSize` must be 1..={MAX_SERIAL_FILE_CHUNK_BYTES}"),
            )
        }
        Ok(None) => None,
        Err(msg) => return tool_err("invalid_request", msg),
    };
    let delay_ms = match opt_bounded_u64(&args, "delayMs", 0, 60_000) {
        Ok(v) => v,
        Err(msg) => return tool_err("invalid_request", msg),
    };
    let expected_generation = opt_u64(&args, "expectedGeneration");
    let wait = match parse_opt_bool(&args, "wait") {
        Ok(v) => v.unwrap_or(false),
        Err(msg) => return tool_err("invalid_request", msg),
    };
    let timeout_ms = match opt_positive_u64(&args, "timeoutMs") {
        Ok(v) => v.unwrap_or(120_000),
        Err(msg) => return tool_err("invalid_request", msg),
    };
    if wait
        && Instant::now()
            .checked_add(Duration::from_millis(timeout_ms))
            .is_none()
    {
        return tool_err("invalid_request", "timeoutMs exceeds representable instant range");
    }

    let mut status: SerialFileTransferDto = match state
        .call_host_typed(ControlCommand::StartSerialFileSend {
            port_id: port_id.clone(),
            file_path,
            artifact_id,
            chunk_size,
            delay_ms,
            expected_generation,
        })
        .await
    {
        Ok(s) => s,
        Err(e) => return tool_err_host(e),
    };

    if wait && status.state == "running" {
        let Some(deadline) = Instant::now().checked_add(Duration::from_millis(timeout_ms)) else {
            return tool_err("invalid_request", "timeoutMs exceeds representable instant range");
        };
        while status.state == "running" {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return tool_err(
                    "timeout",
                    format!(
                        "serial file transfer `{}` still running after {timeout_ms}ms",
                        status.transfer_id
                    ),
                );
            }
            let wait_ms = u64::try_from(remaining.as_millis().min(500)).unwrap_or(500);
            status = match state
                .call_host_typed(ControlCommand::PollSerialFileSend {
                    port_id: port_id.clone(),
                    transfer_id: status.transfer_id.clone(),
                    wait_ms,
                })
                .await
            {
                Ok(s) => s,
                Err(e) => return tool_err_host(e),
            };
        }
    }

    let val = serde_json::to_value(&status).unwrap_or(Value::Null);
    if wait && status.state != "completed" {
        let text = serde_json::to_string_pretty(&val).unwrap_or_else(|_| val.to_string());
        return json!({
            "content": [{ "type": "text", "text": text }],
            "isError": true,
        });
    }
    tool_ok(val)
}

pub(super) fn extended_tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "reclaim_serial_loan",
            "description": "Force-reclaim an active exclusive serial port loan lease on a local or connected remote port.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Port identifier (e.g. COM9 or remote::<profile>::<port>)" }
                },
                "required": ["portId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "remote_host_status",
            "description": "Get local TLS 1.3 remote listener status, serverId, endpoint, and certificateSha256.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "remote_host_start",
            "description": "Start the local HyperCom TLS 1.3 remote host listener.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "listen": { "type": "string", "description": "Bind IP:PORT (e.g. 0.0.0.0:9443)" },
                    "advertise": { "type": "string", "description": "Optional advertised HOST:PORT for invites" }
                },
                "required": ["listen"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "remote_host_stop",
            "description": "Stop the local HyperCom TLS 1.3 remote host listener.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "remote_host_create_invite",
            "description": "Create a one-time pairing invite for a remote HyperCom client or agent.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "label": { "type": "string", "description": "Client label" },
                    "ports": { "type": "array", "items": { "type": "string" }, "description": "Allowed port IDs (1..=64)" },
                    "role": { "type": "string", "enum": ["observe", "write", "control"], "description": "Access role (default observe)" },
                    "allowLoan": { "type": "boolean", "description": "Allow exclusive port loans (control role)" },
                    "devicePlugins": { "type": "boolean", "description": "Allow remote plugin tool & view access" },
                    "ttlSecs": { "type": "integer", "minimum": 1, "maximum": 3600, "description": "Invite expiration in seconds" }
                },
                "required": ["label", "ports"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "remote_host_list_clients",
            "description": "List paired remote clients registered on the local HyperCom host.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "remote_host_revoke_client",
            "description": "Revoke a paired remote client by clientId and release its connection-bound leases.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "clientId": { "type": "string", "description": "Client ID from remote_host_list_clients" }
                },
                "required": ["clientId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "remote_list_profiles",
            "description": "List locally stored paired remote HyperCom profiles.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "remote_pair",
            "description": "Redeem a one-time remote invite JSON and store the paired profile locally.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profile": { "type": "string", "description": "Local profile name to save" },
                    "invite": { "description": "Invite JSON object or JSON string from remote_host_create_invite" }
                },
                "required": ["profile", "invite"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "remote_check",
            "description": "Verify PIN-pinned TLS 1.3 connectivity to a saved remote profile.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profile": { "type": "string", "description": "Saved profile name" }
                },
                "required": ["profile"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "remote_forget",
            "description": "Delete a saved remote profile from local storage.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "profile": { "type": "string", "description": "Saved profile name" }
                },
                "required": ["profile"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "get_config",
            "description": "Read the live HyperCom config.json snapshot (configPath, revision, settings, and all entities including sendCommandSets, triggerRules, highlightRuleSets, protocolTemplates, portPresets, portToolConfigs, portGroups, portMeta).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "patch_config",
            "description": "Safely merge-patch (or replace) HyperCom config.json through ConfigManager with schema validation, bounds clamping, revision CAS, runtime log/diag sync, and live GUI synchronization. `pluginConfigs` cannot be modified via this tool.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "patch": { "type": "object", "description": "Partial AppConfig JSON object (RFC 7396 merge patch) or full config when replaceAll=true" },
                    "expectedRevision": { "type": "integer", "minimum": 0, "description": "Optional revision CAS guard" },
                    "replaceAll": { "type": "boolean", "description": "If true, replace entire config (preserving pluginConfigs)" }
                },
                "required": ["patch"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "upsert_config_entity",
            "description": "Create or update a single configuration entity in config.json (sendCommandSets, highlightRuleSets, protocolTemplates, triggerRules, portPresets, portToolConfigs, portGroups, or portMeta) and sync live UI immediately.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["sendCommandSets", "highlightRuleSets", "protocolTemplates", "triggerRules", "portPresets", "portToolConfigs", "portGroups", "portMeta"],
                        "description": "Entity collection key"
                    },
                    "item": { "type": "object", "description": "Entity JSON object (omit or leave `id` empty to auto-generate UUID; portMeta requires `portId`)" },
                    "expectedRevision": { "type": "integer", "minimum": 0, "description": "Optional revision CAS guard" }
                },
                "required": ["kind", "item"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "delete_config_entity",
            "description": "Delete a single configuration entity by id (or portId for portMeta) from config.json and sync live UI.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "kind": {
                        "type": "string",
                        "enum": ["sendCommandSets", "highlightRuleSets", "protocolTemplates", "triggerRules", "portPresets", "portToolConfigs", "portGroups", "portMeta"],
                        "description": "Entity collection key"
                    },
                    "id": { "type": "string", "description": "Entity `id` (or `portId` for portMeta)" },
                    "expectedRevision": { "type": "integer", "minimum": 0, "description": "Optional revision CAS guard" }
                },
                "required": ["kind", "id"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "list_log_files",
            "description": "List persisted serial log files in the host log directory (optionally filtered by portId or remote::<profile>::<port>).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Optional port filter (local or remote::<profile>::<port>)" }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_log_file",
            "description": "Read a bounded slice (by offset or tailBytes) of a persisted serial log file from the host log directory.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Relative `relPath` or path returned by list_log_files" },
                    "target": { "type": "string", "description": "Optional host target ('local' or 'remote::<profile>')" },
                    "offset": { "type": "integer", "minimum": 0, "description": "Byte offset to start reading from (mutually exclusive with tailBytes)" },
                    "tailBytes": { "type": "integer", "minimum": 1, "description": "Read up to N bytes from the end of the file" },
                    "maxBytes": { "type": "integer", "minimum": 1, "maximum": 524288, "description": "Maximum bytes to return (default 65536, max 524288)" }
                },
                "required": ["path"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "start_logging",
            "description": "Start/open disk serial log recording for a port using current config log format & encoding.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Port identifier (local or remote::<profile>::<port>)" }
                },
                "required": ["portId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "stop_logging",
            "description": "Flush and close the active disk serial log writer for a port.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Port identifier (local or remote::<profile>::<port>)" }
                },
                "required": ["portId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "read_diag_log",
            "description": "Read recent lines from HyperCom's own diagnostic log (hypercom-debug.log).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "limit": { "type": "integer", "minimum": 1, "maximum": 20000, "description": "Maximum trailing lines (default 2000)" }
                },
                "additionalProperties": false
            }
        }),
        json!({
            "name": "clear_diag_log",
            "description": "Clear HyperCom's diagnostic log files.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "send_serial_file",
            "description": "Stream a file (>64 KiB up to 100 MiB) in chunks directly over an open serial port (local `filePath` or uploaded `artifactId`, supporting remote::<profile>::<port>).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Open serial port (local or remote::<profile>::<port>)" },
                    "filePath": { "type": "string", "description": "Local host file path (local port only; mutually exclusive with artifactId)" },
                    "artifactId": { "type": "string", "description": "Uploaded artifact ID from upload_artifact (works for local and remote ports)" },
                    "chunkSize": { "type": "integer", "minimum": 1, "maximum": 1048576, "description": "Bytes per chunk (default 4096)" },
                    "delayMs": { "type": "integer", "minimum": 0, "maximum": 60000, "description": "Inter-chunk delay in milliseconds (default 0)" },
                    "expectedGeneration": { "type": "integer", "minimum": 0, "description": "Optional generation CAS guard" },
                    "wait": { "type": "boolean", "description": "Wait until transfer reaches terminal state (default false)" },
                    "timeoutMs": { "type": "integer", "minimum": 1, "description": "Wait timeout in ms when wait=true (default 120000)" }
                },
                "required": ["portId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "poll_serial_file_send",
            "description": "Poll progress and terminal state of an active or finished streamed serial file transfer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Port identifier used in send_serial_file" },
                    "transferId": { "type": "string", "description": "Transfer ID returned by send_serial_file" },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 1000, "description": "Long-poll wait in ms (max 1000)" }
                },
                "required": ["portId", "transferId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "cancel_serial_file_send",
            "description": "Cancel an active streamed serial file transfer.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Port identifier" },
                    "transferId": { "type": "string", "description": "Transfer ID to cancel" }
                },
                "required": ["portId", "transferId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "set_simulation",
            "description": "Enable or disable development virtual simulation serial ports (SIM:Loopback / SIM:Loopback2). Only available in dev builds.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "enabled": { "type": "boolean", "description": "true to enable simulation ports, false to disable" }
                },
                "required": ["enabled"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "get_workspace_state",
            "description": "Inspect live HyperCom UI workspace state (active tab/port, open tabs, port metadata/aliases, and running cyclic loops).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        }),
        json!({
            "name": "focus_port_tab",
            "description": "Focus (and optionally open) a serial port tab in the live HyperCom workspace.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Port identifier to focus" },
                    "openIfMissing": { "type": "boolean", "description": "Open a new tab if not already open (default false)" }
                },
                "required": ["portId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "start_command_set",
            "description": "Start a saved SendCommandSet (one-shot or cyclic) on a connected writable port in the live HyperCom workspace.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "setId": { "type": "string", "description": "Command set ID from get_config" },
                    "portId": { "type": "string", "description": "Optional target port (defaults to currently active tab port)" }
                },
                "required": ["setId"],
                "additionalProperties": false
            }
        }),
        json!({
            "name": "stop_cyclic_send",
            "description": "Stop an active cyclic command set loop on a port in the live HyperCom workspace.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "portId": { "type": "string", "description": "Optional target port (defaults to currently active tab port)" }
                },
                "additionalProperties": false
            }
        }),
    ]
}
