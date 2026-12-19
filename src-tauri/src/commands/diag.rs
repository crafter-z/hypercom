use serde::Deserialize;
use tauri::State;

use super::CommandError;
use crate::AppState;

/// 前端 `console.*` 转发来的日志条目（由前端诊断日志捕获器批量上报）。
#[derive(Debug, Deserialize)]
pub struct DiagLogEntry {
    pub timestamp: String,
    pub level: String,
    pub message: String,
}

/// 返回诊断日志文件路径（活跃文件）。
#[tauri::command]
pub fn get_diag_log_path(state: State<AppState>) -> Result<String, CommandError> {
    Ok(state.diag_logger.file_path().display().to_string())
}

/// 读取最近 `limit` 行诊断日志（缺省 2000）。
#[tauri::command]
pub async fn read_diag_log(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<String, CommandError> {
    let limit = limit.unwrap_or(2000).clamp(100, 20000);
    let diag = std::sync::Arc::clone(&state.diag_logger);
    tokio::task::spawn_blocking(move || diag.read(limit))
        .await
        .map_err(|e| CommandError::Other(format!("Read diag log task failed: {e}")))
}

/// 清空全部诊断日志（活跃文件 + 轮转备份 + 前端待刷缓冲由前端一并清空）。
#[tauri::command]
pub async fn clear_diag_log(state: State<'_, AppState>) -> Result<(), CommandError> {
    let diag = std::sync::Arc::clone(&state.diag_logger);
    tokio::task::spawn_blocking(move || diag.clear())
        .await
        .map_err(|e| CommandError::Other(format!("Clear diag log task failed: {e}")))
}

/// 追加一批前端 `console.*` 日志到诊断日志文件（与后端日志同一文件）。
#[tauri::command]
pub async fn append_diag_log(
    state: State<'_, AppState>,
    entries: Vec<DiagLogEntry>,
) -> Result<(), CommandError> {
    // Bound one forwarded batch and strip embedded line breaks: a single
    // console call must not forge multiple log lines or flood the 512 KiB
    // rotating window.
    const MAX_ENTRIES: usize = 256;
    const MAX_MESSAGE_CHARS: usize = 8192;
    let diag = std::sync::Arc::clone(&state.diag_logger);
    tokio::task::spawn_blocking(move || {
        for entry in entries.iter().take(MAX_ENTRIES) {
            let clean = |value: &str, max: usize| -> String {
                value
                    .chars()
                    .map(|c| if c == '\r' || c == '\n' { ' ' } else { c })
                    .take(max)
                    .collect()
            };
            let timestamp = clean(&entry.timestamp, 64);
            let level = clean(&entry.level, 16);
            let message = clean(&entry.message, MAX_MESSAGE_CHARS);
            diag.append_external(&timestamp, &level, &message);
        }
    })
    .await
    .map_err(|e| CommandError::Other(format!("Append diag log task failed: {e}")))
}
