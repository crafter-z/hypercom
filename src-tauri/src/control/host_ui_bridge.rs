//! Host UI bridge: dispatches local workspace/UI/flow control requests from
//! `ControlHub` to the main Tauri WebView and awaits the frontend reply.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget};
use tokio::sync::oneshot;
use uuid::Uuid;

use hypercom_protocol::HostError;

const DEFAULT_UI_REQUEST_TIMEOUT_MS: u64 = 10_000;

pub struct HostUiBridge {
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, HostError>>>>,
}

impl Default for HostUiBridge {
    fn default() -> Self {
        Self::new()
    }
}

impl HostUiBridge {
    pub fn new() -> Self {
        Self {
            pending: Mutex::new(HashMap::new()),
        }
    }

    pub async fn call(
        &self,
        app: &AppHandle,
        action: &str,
        payload: Value,
    ) -> Result<Value, HostError> {
        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self
                .pending
                .lock()
                .map_err(|err| HostError::new("host_unavailable", err))?;
            guard.insert(request_id.clone(), tx);
        }

        if let Err(err) = app.emit_to(
            EventTarget::webview_window("main"),
            "control:host-ui-request",
            json!({
                "requestId": request_id,
                "action": action,
                "payload": payload,
            }),
        ) {
            if let Ok(mut guard) = self.pending.lock() {
                guard.remove(&request_id);
            }
            return Err(HostError::new(
                "host_unavailable",
                format!("failed to emit host UI request: {err}"),
            ));
        }

        match tokio::time::timeout(Duration::from_millis(DEFAULT_UI_REQUEST_TIMEOUT_MS), rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(HostError::new(
                "host_unavailable",
                "host UI request cancelled before reply",
            )),
            Err(_) => {
                if let Ok(mut guard) = self.pending.lock() {
                    guard.remove(&request_id);
                }
                Err(HostError::new(
                    "timeout",
                    format!("host UI action '{action}' timed out after {DEFAULT_UI_REQUEST_TIMEOUT_MS} ms"),
                ))
            }
        }
    }

    pub fn complete(
        &self,
        request_id: &str,
        ok: bool,
        result: Option<Value>,
        error: Option<String>,
    ) -> bool {
        let sender = self
            .pending
            .lock()
            .ok()
            .and_then(|mut guard| guard.remove(request_id));
        let Some(tx) = sender else {
            return false;
        };
        let outcome = if ok {
            Ok(result.unwrap_or(Value::Null))
        } else {
            Err(HostError::new(
                "ui_error",
                error.unwrap_or_else(|| "host UI action failed".to_string()),
            ))
        };
        let _ = tx.send(outcome);
        true
    }

    pub fn cancel_all(&self) {
        if let Ok(mut guard) = self.pending.lock() {
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err(HostError::new(
                    "host_unavailable",
                    "HyperCom host is shutting down",
                )));
            }
        }
    }
}
