use crate::{
    args::{
        ConfigAction, DiagAction, FlowAction, Format, LogsAction, SendFileAction, Target,
        UiAction,
    },
    connect_target, write_json, Failure,
};
use hypercom_protocol::{
    ControlCommand, DiagLogResultDto, LogFileInfoDto, LogReadResultDto, SerialFileTransferDto,
};
use serde_json::Value;
use std::{fs, io::Write};

pub fn load_json_input(inline: Option<String>, file_path: Option<String>) -> Result<Value, Failure> {
    let raw = match (inline, file_path) {
        (Some(s), None) => s,
        (None, Some(path)) => fs::read_to_string(&path).map_err(|err| {
            Failure::new("input_io", format!("failed to read JSON file `{path}`: {err}"))
        })?,
        _ => {
            return Err(Failure::new(
                "usage",
                "provide exactly one of --json or --file",
            ))
        }
    };
    serde_json::from_str::<Value>(&raw)
        .map_err(|err| Failure::new("usage", format!("invalid JSON payload: {err}")))
}

pub async fn execute_config(
    target: &Target,
    format: Format,
    action: ConfigAction,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let mut client = connect_target(target).await?;
    match action {
        ConfigAction::Get => {
            let val = client.call(ControlCommand::GetConfig).await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "configPath: {}",
                    val.get("configPath").and_then(Value::as_str).unwrap_or("?")
                )?;
                writeln!(
                    out,
                    "{}",
                    serde_json::to_string_pretty(val.get("config").unwrap_or(&val))?
                )?;
                out.flush()?;
            }
            Ok(0)
        }
        ConfigAction::Patch {
            json_str,
            file_path,
            expected_revision,
            replace_all,
        } => {
            let patch = load_json_input(json_str, file_path)?;
            if !patch.is_object() {
                return Err(Failure::new("usage", "config patch JSON must be an object"));
            }
            let val = client
                .call(ControlCommand::PatchConfig {
                    patch,
                    expected_revision,
                    replace_all: if replace_all { Some(true) } else { None },
                })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                let rev = val["config"]["revision"].as_u64().unwrap_or(0);
                writeln!(out, "Config updated (revision {rev}).")?;
                out.flush()?;
            }
            Ok(0)
        }
        ConfigAction::SetEntity {
            kind,
            json_str,
            file_path,
            expected_revision,
        } => {
            let item = load_json_input(json_str, file_path)?;
            if !item.is_object() {
                return Err(Failure::new("usage", "entity JSON must be an object"));
            }
            let val = client
                .call(ControlCommand::UpsertConfigEntity {
                    kind,
                    item,
                    expected_revision,
                })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "Upserted {} id={} (revision {}).",
                    val["kind"].as_str().unwrap_or("?"),
                    val["id"].as_str().unwrap_or("?"),
                    val["revision"].as_u64().unwrap_or(0)
                )?;
                out.flush()?;
            }
            Ok(0)
        }
        ConfigAction::DeleteEntity {
            kind,
            id,
            expected_revision,
        } => {
            let val = client
                .call(ControlCommand::DeleteConfigEntity {
                    kind,
                    id,
                    expected_revision,
                })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                let deleted = val["deleted"].as_bool().unwrap_or(false);
                writeln!(
                    out,
                    "Delete {} id={}: deleted={} (revision {}).",
                    val["kind"].as_str().unwrap_or("?"),
                    val["id"].as_str().unwrap_or("?"),
                    deleted,
                    val["revision"].as_u64().unwrap_or(0)
                )?;
                out.flush()?;
            }
            Ok(0)
        }
    }
}

pub async fn execute_logs(
    target: &Target,
    format: Format,
    action: LogsAction,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let mut client = connect_target(target).await?;
    match action {
        LogsAction::List { port } => {
            let files: Vec<LogFileInfoDto> = client
                .call_typed(ControlCommand::ListLogFiles { port_id: port })
                .await?;
            if format != Format::Text {
                write_json(out, &serde_json::to_value(&files)?)?;
            } else if files.is_empty() {
                writeln!(out, "No log files found.")?;
            } else {
                for f in &files {
                    writeln!(
                        out,
                        "{}\tport={}\tsize={}\tcreatedAt={}",
                        f.rel_path, f.port_id, f.size, f.created_at
                    )?;
                }
            }
            out.flush()?;
            Ok(0)
        }
        LogsAction::Read {
            target: host_target,
            path,
            offset,
            tail_bytes,
            max_bytes,
        } => {
            let res: LogReadResultDto = client
                .call_typed(ControlCommand::ReadLogFile {
                    target: host_target,
                    path,
                    offset,
                    tail_bytes,
                    max_bytes,
                })
                .await?;
            if format != Format::Text {
                write_json(out, &serde_json::to_value(&res)?)?;
            } else {
                out.write_all(res.text.as_bytes())?;
                if !res.text.ends_with('\n') && !res.text.is_empty() {
                    writeln!(out)?;
                }
                out.flush()?;
            }
            Ok(0)
        }
        LogsAction::Start { port } => {
            let val = client
                .call(ControlCommand::StartLogging { port_id: port })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "Logging started on {}.",
                    val["portId"].as_str().unwrap_or("?")
                )?;
                out.flush()?;
            }
            Ok(0)
        }
        LogsAction::Stop { port } => {
            let val = client
                .call(ControlCommand::StopLogging { port_id: port })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "Logging stopped on {}.",
                    val["portId"].as_str().unwrap_or("?")
                )?;
                out.flush()?;
            }
            Ok(0)
        }
    }
}

pub async fn execute_diag(
    target: &Target,
    format: Format,
    action: DiagAction,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let mut client = connect_target(target).await?;
    match action {
        DiagAction::Read { limit } => {
            let res: DiagLogResultDto = client
                .call_typed(ControlCommand::ReadDiagLog { limit })
                .await?;
            if format != Format::Text {
                write_json(out, &serde_json::to_value(&res)?)?;
            } else {
                out.write_all(res.content.as_bytes())?;
                if !res.content.ends_with('\n') && !res.content.is_empty() {
                    writeln!(out)?;
                }
                out.flush()?;
            }
            Ok(0)
        }
        DiagAction::Clear => {
            let val = client.call(ControlCommand::ClearDiagLog).await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(out, "Diagnostic log cleared.")?;
                out.flush()?;
            }
            Ok(0)
        }
    }
}

pub async fn execute_send_file(
    target: &Target,
    format: Format,
    action: SendFileAction,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let mut client = connect_target(target).await?;
    match action {
        SendFileAction::Start {
            port,
            file_path,
            artifact_id,
            chunk_size,
            delay_ms,
            expected_generation,
            wait,
        } => {
            let mut status: SerialFileTransferDto = client
                .call_typed(ControlCommand::StartSerialFileSend {
                    port_id: port.clone(),
                    file_path,
                    artifact_id,
                    chunk_size,
                    delay_ms,
                    expected_generation,
                })
                .await?;
            if wait {
                while status.state == "running" {
                    status = client
                        .call_typed(ControlCommand::PollSerialFileSend {
                            port_id: port.clone(),
                            transfer_id: status.transfer_id.clone(),
                            wait_ms: 500,
                        })
                        .await?;
                }
            }
            if format != Format::Text {
                write_json(out, &serde_json::to_value(&status)?)?;
            } else {
                writeln!(
                    out,
                    "transferId={} port={} state={} sent={}/{} gen={}",
                    status.transfer_id,
                    status.port_id,
                    status.state,
                    status.sent_bytes,
                    status.total_bytes,
                    status.generation
                )?;
                if let Some(err) = &status.error {
                    writeln!(out, "error: {err}")?;
                }
                out.flush()?;
            }
            if wait && status.state != "completed" {
                Ok(4)
            } else {
                Ok(0)
            }
        }
        SendFileAction::Status { port, transfer_id } => {
            let status: SerialFileTransferDto = client
                .call_typed(ControlCommand::PollSerialFileSend {
                    port_id: port,
                    transfer_id,
                    wait_ms: 0,
                })
                .await?;
            if format != Format::Text {
                write_json(out, &serde_json::to_value(&status)?)?;
            } else {
                writeln!(
                    out,
                    "transferId={} port={} state={} sent={}/{} gen={}",
                    status.transfer_id,
                    status.port_id,
                    status.state,
                    status.sent_bytes,
                    status.total_bytes,
                    status.generation
                )?;
                out.flush()?;
            }
            Ok(0)
        }
        SendFileAction::Cancel { port, transfer_id } => {
            let val = client
                .call(ControlCommand::CancelSerialFileSend {
                    port_id: port,
                    transfer_id,
                })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "Cancel transfer {} on {}: cancelled={}",
                    val["transferId"].as_str().unwrap_or("?"),
                    val["portId"].as_str().unwrap_or("?"),
                    val["cancelled"].as_bool().unwrap_or(false)
                )?;
                out.flush()?;
            }
            Ok(0)
        }
    }
}

pub async fn execute_sim(
    target: &Target,
    format: Format,
    enabled: bool,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let mut client = connect_target(target).await?;
    let val = client
        .call(ControlCommand::SetSimulation { enabled })
        .await?;
    if format != Format::Text {
        write_json(out, &val)?;
    } else {
        writeln!(
            out,
            "Simulation mode {}.",
            if enabled { "enabled" } else { "disabled" }
        )?;
        out.flush()?;
    }
    Ok(0)
}

pub async fn execute_ui(
    target: &Target,
    format: Format,
    action: UiAction,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let mut client = connect_target(target).await?;
    match action {
        UiAction::State => {
            let val = client.call(ControlCommand::GetWorkspaceState).await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(out, "{}", serde_json::to_string_pretty(&val)?)?;
                out.flush()?;
            }
            Ok(0)
        }
        UiAction::Focus {
            port,
            open_if_missing,
        } => {
            let val = client
                .call(ControlCommand::FocusPortTab {
                    port_id: port,
                    open_if_missing,
                })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "Focused tab {} for {}.",
                    val["tabId"].as_str().unwrap_or("?"),
                    val["portId"].as_str().unwrap_or("?")
                )?;
                out.flush()?;
            }
            Ok(0)
        }
    }
}

pub async fn execute_flow(
    target: &Target,
    format: Format,
    action: FlowAction,
    out: &mut impl Write,
) -> Result<i32, Failure> {
    let mut client = connect_target(target).await?;
    match action {
        FlowAction::Run { set_id, port } => {
            let val = client
                .call(ControlCommand::StartCommandSet {
                    set_id,
                    port_id: port,
                })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "Started command set {} on {}.",
                    val["setId"].as_str().unwrap_or("?"),
                    val["portId"].as_str().unwrap_or("?")
                )?;
                out.flush()?;
            }
            Ok(0)
        }
        FlowAction::Stop { port } => {
            let val = client
                .call(ControlCommand::StopCyclicSend { port_id: port })
                .await?;
            if format != Format::Text {
                write_json(out, &val)?;
            } else {
                writeln!(
                    out,
                    "Cyclic send on {}: stopped={}",
                    val["portId"].as_str().unwrap_or("?"),
                    val["stopped"].as_bool().unwrap_or(false)
                )?;
                out.flush()?;
            }
            Ok(0)
        }
    }
}
