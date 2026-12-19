/**
 * 串口事件 (Serial Events)
 * 推送给前端的事件载荷与派发助手，另附 RX 数据落盘（日志管理器）。
 *
 * 事件名与字段名是前后端线上契约（`serial:data` / `serial:status` /
 * `serial:reconnect_hint`），改动必须同步前端。
 */
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

/// 串口数据事件（推送给前端）
#[derive(Debug, Clone, Serialize)]
pub struct SerialDataEvent<'a> {
    pub port_id: &'a str,
    pub timestamp: i64,
    /// Connection identity for stale-data rejection in the frontend.
    pub generation: u64,
    /// 恒为 "RX"：后端只在接收侧派发数据事件，发送回显由前端按自己的发送记录合成。
    pub direction: &'static str,
    pub data: &'a [u8],
    /// 恒为 false：后端一律派发原始字节，HEX 展示由前端决定。
    pub is_hex: bool,
}

/// 串口状态变化事件（推送给前端）
#[derive(Debug, Clone, Serialize)]
pub struct SerialStatusEvent {
    pub port_id: String,
    pub status: String,
    /// Connection identity for stale-send rejection (optional for older frontends).
    pub generation: Option<u64>,
}

/// 串口自动重连提示事件（推送给前端）
#[derive(Debug, Clone, Serialize)]
pub struct SerialReconnectHintEvent {
    pub port_name: String,
}

/// 协作备注事件（推送给前端）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialNoteEvent {
    pub port_id: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub timestamp: i64,
    pub generation: u64,
}

/// 外部发送镜像事件（CLI / 远端 / 协作写入后同步给前端）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SerialExternalTxEvent {
    pub port_id: String,
    pub timestamp: i64,
    pub generation: u64,
    pub data: Vec<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// 端口借用事件（本地 & 远端统一结构）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ToolLoanEvent<'a> {
    pub port_id: &'a str,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lease_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

/// `SerialStatusEvent.status` 的取值集合——用枚举收口，避免同一状态字符串
/// 在「开/关/读线程异常退出」多条路径里各写一遍而拼错（拼错只会表现为前端
/// 状态不更新，没有任何报错）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PortStatus {
    Connected,
    Disconnected,
    Error,
}

impl PortStatus {
    fn as_str(self) -> &'static str {
        match self {
            PortStatus::Connected => "connected",
            PortStatus::Disconnected => "disconnected",
            PortStatus::Error => "error",
        }
    }
}

use super::event_hub::SerialEventHub;

/// 派发串口状态事件并维护该连接代次的日志 writer。
pub(crate) fn emit_status(
    app_handle: &AppHandle,
    port_id: &str,
    status: PortStatus,
    generation: Option<u64>,
) {
    if let Some(state) = app_handle.try_state::<crate::AppState>() {
        record_status_in_hub(
            &state.event_hub,
            port_id,
            status,
            generation,
            chrono::Utc::now().timestamp_millis(),
        );
        match status {
            PortStatus::Connected => {
                // Snapshot the two fields and release config_manager before the
                // log manager touches the filesystem: this function is called
                // while the serial manager lock is held, and a slow log volume
                // must not block every other serial command.
                let log_config = state.config_manager.lock().ok().map(|config| {
                    let cfg = config.get_config();
                    (cfg.log_format.clone(), cfg.log_encoding.clone())
                });
                if let Some((format, encoding)) = log_config {
                    if let Err(e) = state
                        .log_manager
                        .create_writer_with_encoding_for_generation(
                            port_id,
                            &format,
                            &encoding,
                            generation,
                        )
                    {
                        log::warn!("Failed to create log writer for {}: {}", port_id, e);
                    }
                }
            }
            PortStatus::Disconnected | PortStatus::Error => {
                if let Err(e) = state
                    .log_manager
                    .close_writer_if_generation(port_id, generation)
                {
                    log::warn!("Failed to close log writer for {}: {}", port_id, e);
                }
            }
        }
    }
    let _ = app_handle.emit(
        "serial:status",
        SerialStatusEvent {
            port_id: port_id.to_string(),
            status: status.as_str().to_string(),
            generation,
        },
    );
}

pub(crate) fn emit_status_if_current(
    app_handle: &AppHandle,
    port_id: &str,
    status: PortStatus,
    generation: u64,
) {
    let Some(state) = app_handle.try_state::<crate::AppState>() else {
        return;
    };
    let is_current = || {
        state
            .serial_manager
            .lock()
            .map(|manager| manager.status_generation(port_id) == Some(generation))
            .unwrap_or(false)
    };
    if !is_current() {
        return;
    }
    record_status_in_hub(
        &state.event_hub,
        port_id,
        status,
        Some(generation),
        chrono::Utc::now().timestamp_millis(),
    );
    match status {
        PortStatus::Connected => {
            let log_config = state.config_manager.lock().ok().map(|config| {
                let cfg = config.get_config();
                (cfg.log_format.clone(), cfg.log_encoding.clone())
            });
            if let Some((format, encoding)) = log_config {
                if is_current() {
                    if let Err(e) = state
                        .log_manager
                        .create_writer_with_encoding_for_generation(
                            port_id,
                            &format,
                            &encoding,
                            Some(generation),
                        )
                    {
                        log::warn!("Failed to create log writer for {}: {}", port_id, e);
                    }
                }
            }
        }
        PortStatus::Disconnected | PortStatus::Error => {
            if let Err(e) = state
                .log_manager
                .close_writer_if_generation(port_id, Some(generation))
            {
                log::warn!("Failed to close log writer for {}: {}", port_id, e);
            }
        }
    }
    if is_current() {
        let _ = app_handle.emit(
            "serial:status",
            SerialStatusEvent {
                port_id: port_id.to_string(),
                status: status.as_str().to_string(),
                generation: Some(generation),
            },
        );
    }
}

/// 派发 RX 数据事件：推送给前端 + 写接收日志。
///
/// 方向恒为 RX、字节恒为原始字节——这两点由「接收路径」本身决定，因此不再作为
/// 参数传入（旧签名里的 `direction` / `is_hex` 在所有调用点都是常量，等于把常量
/// 抄了四遍，还让人以为存在 TX 事件通道）。TX 字节由发送命令在写入成功后记录
/// （`TxOutcome::bytes` 是唯一来源）。
pub(crate) fn emit_rx_event(app_handle: &AppHandle, port_id: &str, data: &[u8], generation: u64) {
    // 只取一次当前时间：格式化字符串与毫秒时间戳同源，避免两次 now() 跨毫秒不一致。
    let now = chrono::Local::now();
    let timestamp_str = now.format("%Y-%m-%d %H:%M:%S%.3f").to_string();
    let timestamp_ms = now.timestamp_millis();
    let _ = app_handle.emit(
        "serial:data",
        // Emitter serializes synchronously; the reader buffer remains borrowed
        // only for this call, not retained by the frontend delivery queue.
        SerialDataEvent {
            port_id,
            timestamp: timestamp_ms,
            generation,
            direction: "RX",
            data,
            is_hex: false,
        },
    );
    // 日志落盘走 write_rx：字节级行聚合，完整行才落盘，跨事件的响应不再被切成碎片行。
    if let Some(state) = app_handle.try_state::<crate::AppState>() {
        record_rx_in_hub(&state.event_hub, port_id, data, generation, timestamp_ms);
        if let Err(e) = state.log_manager.write_rx(port_id, &timestamp_str, data) {
            log::warn!("Failed to write RX log for {}: {}", port_id, e);
        }
    }
}

/// 派发自动重连提示（读线程**异常**退出时一次；正常关闭不发，避免噪音）。
pub(crate) fn emit_reconnect_hint(app_handle: &AppHandle, port_id: &str) {
    let _ = app_handle.emit(
        "serial:reconnect_hint",
        SerialReconnectHintEvent {
            port_name: port_id.to_string(),
        },
    );
}

/// Record an RX chunk into `SerialEventHub` without locking `SerialManager`.
pub(crate) fn record_rx_in_hub(
    hub: &SerialEventHub,
    port_id: &str,
    data: &[u8],
    generation: u64,
    timestamp_ms: i64,
) {
    hub.publish_rx(port_id, generation, timestamp_ms, data);
}

/// Record a status transition into `SerialEventHub` without locking `SerialManager`.
pub(crate) fn record_status_in_hub(
    hub: &SerialEventHub,
    port_id: &str,
    status: PortStatus,
    generation: Option<u64>,
    timestamp_ms: i64,
) {
    hub.publish_status(port_id, generation.unwrap_or(0), timestamp_ms, status.as_str());
}

#[cfg(test)]
mod tests {
    use super::SerialDataEvent;

    #[test]
    fn borrowed_rx_payload_preserves_raw_byte_wire_contract() {
        let data = [0, 127, 128, 255];
        let event = SerialDataEvent {
            port_id: "COM1",
            timestamp: 123,
            generation: 7,
            direction: "RX",
            data: &data,
            is_hex: false,
        };
        assert_eq!(event.data.as_ptr(), data.as_ptr());
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            serde_json::json!({
                "port_id": "COM1", "timestamp": 123, "generation": 7, "direction": "RX",
                "data": [0, 127, 128, 255], "is_hex": false,
            })
        );
    }
}
