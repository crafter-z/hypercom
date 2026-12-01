use crate::{
    args::{Format, Target},
    connect_target, env_path, parse_ports_value,
    plugin_cmd::{parse_plugin_tools_value, ControlCaller},
    remote_cmd, target_label, write_json, Failure,
};
use hypercom_protocol::{ControlCommand, LoanInfoDto};
use serde::Serialize;
use serde_json::Value;
use std::{env, io::Write};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorHostError {
    pub code: String,
    pub message: String,
    pub hint: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub version: String,
    pub platform: String,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_path: Option<env_path::EnvPathReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_profiles: Option<Vec<String>>,
    pub host_reachable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_info: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_loans_count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_tools_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_error: Option<DoctorHostError>,
}

pub fn extract_active_loans_count(info: &Value) -> Option<u64> {
    info.get("activeLoans")
        .and_then(Value::as_array)
        .map(|a| a.len() as u64)
        .or_else(|| info.get("activeLoans").and_then(Value::as_u64))
        .or_else(|| info.get("activeLoansCount").and_then(Value::as_u64))
        .or_else(|| {
            info.get("loans")
                .and_then(Value::as_array)
                .map(|a| a.len() as u64)
        })
}

pub async fn execute(
    target: &Target,
    format: Format,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let report = collect_doctor_report(target).await;
    let exit_code = if report.host_reachable { 0 } else { 3 };

    if format != Format::Text {
        write_json(out, &serde_json::to_value(&report)?)?;
    } else {
        print_doctor_text(out, &report)?;
    }
    Ok(exit_code)
}

async fn collect_doctor_report(target: &Target) -> DoctorReport {
    let executable_path = env_path::current_exe_path()
        .ok()
        .map(|p| p.display().to_string());
    let env_report = env_path::probe_status(None).ok();
    let remote_profiles = match target {
        Target::Local(_) => remote_cmd::open_profile_store()
            .ok()
            .and_then(|store| store.list().ok())
            .map(|list| list.into_iter().map(|p| p.id).collect::<Vec<_>>()),
        Target::Profile(_) => None,
    };

    let mut report = DoctorReport {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        platform: format!("{}/{}", env::consts::OS, env::consts::ARCH),
        target: target_label(target),
        executable_path,
        env_path: env_report,
        remote_profiles,
        host_reachable: false,
        host_id: None,
        host_info: None,
        port_count: None,
        active_loans_count: None,
        plugin_tools_count: None,
        host_error: None,
    };

    match connect_target(target).await {
        Ok(mut client) => {
            let host_id = client.host_id().to_owned();
            populate_host_probe(&mut report, Some(host_id), &mut client).await;
        }
        Err(err) => {
            report.host_error = Some(DoctorHostError {
                hint: unreachable_hint(target, &err.code),
                code: err.code,
                message: err.message,
            });
        }
    }

    report
}

async fn populate_host_probe<C: ControlCaller>(
    report: &mut DoctorReport,
    known_host_id: Option<String>,
    caller: &mut C,
) {
    match caller.call_cmd(ControlCommand::HostInfo).await {
        Ok(info) => {
            report.host_reachable = true;
            report.host_id = known_host_id.or_else(|| {
                info.get("hostId")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            });

            let active_loans = match extract_active_loans_count(&info) {
                Some(n) => Some(n),
                None => caller
                    .call_cmd(ControlCommand::ListLoans)
                    .await
                    .ok()
                    .and_then(|v| serde_json::from_value::<Vec<LoanInfoDto>>(v).ok())
                    .map(|l| l.len() as u64),
            };
            report.active_loans_count = active_loans;
            report.host_info = Some(info);

            if let Ok(ports_val) = caller.call_cmd(ControlCommand::Ports).await {
                if let Ok(ports) = parse_ports_value(ports_val) {
                    report.port_count = Some(ports.len());
                }
            }
            if let Ok(tools_val) = caller.call_cmd(ControlCommand::ListPluginTools).await {
                if let Ok(tools) = parse_plugin_tools_value(tools_val) {
                    report.plugin_tools_count = Some(tools.len());
                }
            }
        }
        Err(err) => {
            report.host_reachable = false;
            report.host_error = Some(DoctorHostError {
                hint: "Connected to transport, but HostInfo RPC failed. Check protocol compatibility and permissions.".into(),
                code: err.code,
                message: err.message,
            });
        }
    }
}

fn unreachable_hint(target: &Target, code: &str) -> String {
    match (target, code) {
        (Target::Profile(name), "pin_mismatch") => format!(
            "Certificate pin mismatch for profile '{name}'. Re-pair with `hypercomctl remote pair --profile {name}`."
        ),
        (Target::Profile(name), _) => format!(
            "Remote host '{name}' is unreachable. Verify the host listener is running (`remote start`) and test with `hypercomctl remote check --profile {name}`."
        ),
        (Target::Local(endpoint), _) => format!(
            "Local HyperCom host (endpoint '{endpoint}') is offline. Start HyperCom desktop app or set --host / HYPERCOM_HOST_ENDPOINT."
        ),
    }
}

fn print_doctor_text(out: &mut impl Write, report: &DoctorReport) -> std::io::Result<()> {
    writeln!(out, "HyperCom Doctor")?;
    writeln!(out, "  version:          {}", report.version)?;
    writeln!(out, "  platform:         {}", report.platform)?;
    writeln!(out, "  target:           {}", report.target)?;
    writeln!(
        out,
        "  executable:       {}",
        report.executable_path.as_deref().unwrap_or("<unknown>")
    )?;

    if let Some(ep) = &report.env_path {
        let path_state = if ep.configured && ep.in_process_path {
            "ok (registered & active)"
        } else if ep.configured {
            "registered (restart shell for PATH)"
        } else if ep.in_process_path {
            "active in current PATH"
        } else {
            "not configured (run `hypercomctl env-path add`)"
        };
        writeln!(out, "  env-path:         {path_state}")?;
        if let Some(resolved) = &ep.resolved_in_path {
            writeln!(out, "  resolvedInPath:   {resolved}")?;
        }
    }

    if let Some(profiles) = &report.remote_profiles {
        let summary = if profiles.is_empty() {
            "0".to_owned()
        } else {
            format!("{} ({})", profiles.len(), profiles.join(", "))
        };
        writeln!(out, "  remoteProfiles:   {summary}")?;
    }

    writeln!(out, "  hostReachable:    {}", report.host_reachable)?;
    if report.host_reachable {
        if let Some(id) = &report.host_id {
            writeln!(out, "  hostId:           {id}")?;
        }
        if let Some(ports) = report.port_count {
            writeln!(out, "  portCount:        {ports}")?;
        }
        if let Some(loans) = report.active_loans_count {
            writeln!(out, "  activeLoans:      {loans}")?;
        }
        if let Some(tools) = report.plugin_tools_count {
            writeln!(out, "  pluginTools:      {tools}")?;
        }
    } else if let Some(err) = &report.host_error {
        writeln!(out, "  hostError:        {}: {}", err.code, err.message)?;
        writeln!(out, "  hint:             {}", err.hint)?;
    }

    out.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use hypercom_protocol::HostError;
    use serde_json::json;

    struct MockCaller<F>(F);

    impl<F> ControlCaller for MockCaller<F>
    where
        F: FnMut(ControlCommand) -> Result<Value, HostError> + Send,
    {
        async fn call_cmd(&mut self, cmd: ControlCommand) -> Result<Value, HostError> {
            (self.0)(cmd)
        }
    }

    #[tokio::test]
    async fn doctor_populates_reachable_host_metrics() {
        let mut report = DoctorReport {
            version: "0.1.0".into(),
            platform: "windows/x86_64".into(),
            target: "default".into(),
            executable_path: Some("C:\\HyperCom\\hypercomctl.exe".into()),
            env_path: None,
            remote_profiles: Some(vec!["lab-a".into()]),
            host_reachable: false,
            host_id: None,
            host_info: None,
            port_count: None,
            active_loans_count: None,
            plugin_tools_count: None,
            host_error: None,
        };

        let mut caller = MockCaller(|cmd| match cmd {
            ControlCommand::HostInfo => Ok(json!({
                "hostId": "host-xyz",
                "activeLoans": [
                    {
                        "leaseId": "lease-1",
                        "portId": "COM3",
                        "holder": "esptool",
                        "acquiredAtMs": 1000,
                        "generation": 1,
                        "autoReopen": true,
                        "connectionBound": true
                    }
                ]
            })),
            ControlCommand::Ports => Ok(json!([
                { "id": "COM3", "name": "COM3", "portType": "USB", "status": "connected", "generation": 1 },
                { "id": "COM4", "name": "COM4", "portType": "USB", "status": "disconnected", "generation": 1 }
            ])),
            ControlCommand::ListPluginTools => Ok(json!([
                {
                    "host": "local",
                    "pluginId": "diag",
                    "pluginName": "Diag",
                    "installGeneration": "g1",
                    "tool": "ping",
                    "description": "Ping",
                    "access": "observe",
                    "mode": "sync",
                    "portScoped": false,
                    "acceptsArtifacts": false,
                    "inputSchema": { "type": "object", "properties": {} }
                }
            ])),
            other => Err(HostError::new("invalid_request", format!("unexpected {other:?}"))),
        });

        populate_host_probe(&mut report, Some("host-xyz".into()), &mut caller).await;
        assert!(report.host_reachable);
        assert_eq!(report.host_id.as_deref(), Some("host-xyz"));
        assert_eq!(report.port_count, Some(2));
        assert_eq!(report.active_loans_count, Some(1));
        assert_eq!(report.plugin_tools_count, Some(1));

        let mut text = Vec::new();
        print_doctor_text(&mut text, &report).unwrap();
        let rendered = String::from_utf8(text).unwrap();
        assert!(rendered.contains("hostReachable:    true"));
        assert!(rendered.contains("portCount:        2"));
        assert!(rendered.contains("activeLoans:      1"));
        assert!(rendered.contains("pluginTools:      1"));
    }

    #[test]
    fn unreachable_hint_distinguishes_local_and_remote_targets() {
        let local_hint = unreachable_hint(&Target::Local("default".into()), "host_unavailable");
        assert!(local_hint.contains("default"));
        assert!(local_hint.contains("HYPERCOM_HOST_ENDPOINT"));

        let pin_hint = unreachable_hint(&Target::Profile("bench".into()), "pin_mismatch");
        assert!(pin_hint.contains("bench"));
        assert!(pin_hint.contains("remote pair"));
    }
}
