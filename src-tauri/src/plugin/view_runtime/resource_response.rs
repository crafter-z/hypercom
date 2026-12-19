//! Shared production WebResourceRequested admission and COM response adapter.
use std::{
    collections::HashMap,
    rc::Rc,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, WebResourceRequestedEventHandler};
use windows::{
    core::{Interface, HSTRING, PWSTR},
    Win32::{System::Com::IStream, UI::Shell::SHCreateMemStream},
};

use super::super::resources::{Resource, ResourceContents};

pub(super) fn isolated_csp(origin: &str, projected: bool) -> String {
    let connect = if projected {
        "'none'".to_string()
    } else {
        format!("{origin}/__host/service/ {origin}/__host/binary/")
    };
    format!("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; connect-src {connect}; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox allow-scripts allow-same-origin")
}

/// Isolated-view browser features. Clipboard is the only plugin-grantable
/// exception; every other listed feature stays denied for the document.
fn isolated_permissions(clipboard: bool) -> String {
    let clipboard = if clipboard {
        "clipboard-read=(self), clipboard-write=(self)"
    } else {
        "clipboard-read=(), clipboard-write=()"
    };
    format!("camera=(), microphone=(), geolocation=(), {clipboard}, usb=(), serial=(), hid=(), bluetooth=(), display-capture=(), payment=()")
}

pub(super) type UiDispatch = Arc<dyn Fn(Box<dyn FnOnce() + Send>) + Send + Sync>;

pub(super) struct ResourceServer {
    pub origin: String,
    pub projected: bool,
    pub view_instance_id: String,
    pub local_services: Arc<std::sync::Mutex<HashMap<String, super::super::LocalServiceBinding>>>,
    pub ui_dispatch: UiDispatch,
    pub runtime_handle: Option<tokio::runtime::Handle>,
    pub fast_binary: Arc<super::super::FastBinaryStore>,
    pub current_document: Arc<dyn Fn() -> Option<String> + Send + Sync>,
    pub trusted: bool,
    /// Effective plugin-level `clipboard` grant frozen for this isolated view at
    /// creation. Ignored for trusted pages, which do not receive this header.
    pub clipboard: bool,
    pub resources: Rc<HashMap<String, Resource>>,
    pub alive: Arc<AtomicBool>,
}

pub(super) struct SelectedResponse {
    pub status: i32,
    pub mime: &'static str,
    pub length: u64,
    pub body: Option<IStream>,
}

impl SelectedResponse {
    fn forbidden() -> Self {
        Self {
            status: 403,
            mime: "text/plain",
            length: 0,
            body: None,
        }
    }
    fn ok(mime: &'static str, length: u64, body: Option<IStream>) -> Self {
        Self {
            status: 200,
            mime,
            length,
            body,
        }
    }
}

impl ResourceServer {
    pub fn select(
        &self,
        uri: &str,
        method: &str,
        kind: COREWEBVIEW2_WEB_RESOURCE_CONTEXT,
        source_kind: COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS,
    ) -> SelectedResponse {
        if !self.alive.load(Ordering::Acquire)
            || !(method == "GET" || (self.trusted && method == "HEAD"))
            || kind == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_WEBSOCKET
        {
            return SelectedResponse::forbidden();
        }
        if !self.projected {
            if let Some(id) = uri.strip_prefix(&format!("{}/__host/binary/", self.origin)) {
                if super::super::valid_binary_transfer_id(id) {
                    if let Some(document) = (self.current_document)() {
                        if let Some(bytes) = self.fast_binary.take(id, Some(&document)) {
                            let body = unsafe { SHCreateMemStream(Some(&bytes)) };
                            if body.is_some() {
                                return SelectedResponse::ok(
                                    "application/octet-stream",
                                    bytes.len() as u64,
                                    body,
                                );
                            }
                        }
                    }
                }
                return SelectedResponse::forbidden();
            }
        }
        let path = uri
            .strip_prefix(self.origin.as_str())
            .and_then(|path| path.strip_prefix('/'))
            .and_then(|path| {
                let path = if self.trusted {
                    path.split(['?', '#']).next().unwrap_or("")
                } else if path.contains(['?', '#']) {
                    return None;
                } else {
                    path
                };
                percent_encoding::percent_decode_str(path)
                    .decode_utf8()
                    .ok()
            });
        let Some(path) =
            path.filter(|path| crate::plugin::validate_view_resource_path(path).is_ok())
        else {
            return SelectedResponse::forbidden();
        };
        if !self.trusted
            && source_kind != COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_DOCUMENT
            && !self.resources.contains_key(path.as_ref())
        {
            return SelectedResponse::forbidden();
        }
        let Some(resource) = self.resources.get(path.as_ref()) else {
            return SelectedResponse::forbidden();
        };
        let response = match &resource.contents {
            ResourceContents::Declared(declared) => {
                // HEAD also verifies the actual file, but does not retain an
                // open handle. A failed open is never a successful empty body.
                let Ok(opened) = declared.open() else {
                    return SelectedResponse::forbidden();
                };
                let length = opened.len;
                let body = (method == "GET").then(|| {
                    hypercom_plugin_resource_stream::from_file(
                        opened.file,
                        length,
                        Arc::clone(&self.alive),
                    )
                });
                SelectedResponse::ok(resource.mime, length, body)
            }
            ResourceContents::Generated(bytes) => {
                let body = if method == "GET" {
                    let Some(stream) = (unsafe { SHCreateMemStream(Some(bytes)) }) else {
                        return SelectedResponse::forbidden();
                    };
                    Some(stream)
                } else {
                    None
                };
                SelectedResponse::ok(resource.mime, bytes.len() as u64, body)
            }
        };
        if self.alive.load(Ordering::Acquire) {
            response
        } else {
            SelectedResponse::forbidden()
        }
    }

    fn response(
        &self,
        env: &ICoreWebView2Environment,
        response: &SelectedResponse,
    ) -> windows::core::Result<ICoreWebView2WebResourceResponse> {
        let mut headers = format!("Content-Type: {}\r\nContent-Length: {}\r\nX-Content-Type-Options: nosniff\r\nCache-Control: no-store\r\n", response.mime, response.length);
        if !self.trusted {
            headers.push_str(&format!(
                "Content-Security-Policy: {}\r\nPermissions-Policy: {}\r\n",
                isolated_csp(&self.origin, self.projected),
                isolated_permissions(self.clipboard)
            ));
        }
        unsafe {
            env.CreateWebResourceResponse(
                response.body.as_ref(),
                response.status,
                &HSTRING::from(if response.status == 200 {
                    "OK"
                } else {
                    "Forbidden"
                }),
                &HSTRING::from(headers),
            )
        }
    }

    /// This is the only WebView2 registration for plugin resources. The native
    /// smoke uses the same filter, selector, file stream and response creation.
    pub fn install(
        self,
        core: &ICoreWebView2,
        env: ICoreWebView2Environment,
    ) -> windows::core::Result<()> {
        // Trusted pages only intercept their local origin; isolated pages
        // handle every request so an unknown path never falls back to network.
        let filter = if self.trusted {
            format!("{}/*", self.origin)
        } else {
            "*".into()
        };
        let mut token = 0;
        unsafe {
            core.cast::<ICoreWebView2_22>()?
                .AddWebResourceRequestedFilterWithRequestSourceKinds(
                    &HSTRING::from(filter),
                    COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
                    COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
                )?;
            core.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    // Fail closed even if extracting method, URI or request source fails.
                    args.SetResponse(&self.response(&env, &SelectedResponse::forbidden())?)?;
                    let request = args.Request()?;
                    let mut uri = PWSTR::null();
                    request.Uri(&mut uri)?;
                    let uri = super::take_string(uri);
                    let mut method = PWSTR::null();
                    request.Method(&mut method)?;
                    let method = super::take_string(method);
                    let mut kind = COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL;
                    args.ResourceContext(&mut kind)?;
                    let mut source_kind = COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL;
                    args.cast::<ICoreWebView2WebResourceRequestedEventArgs2>()?
                        .RequestedSourceKind(&mut source_kind)?;
                    if self.start_service(&uri, &method, kind, &request, &args, &env)? {
                        return Ok(());
                    }
                    let response = self.select(&uri, &method, kind, source_kind);
                    if response.status == 200 {
                        args.SetResponse(&self.response(&env, &response)?)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::isolated_permissions;

    #[test]
    fn clipboard_policy_follows_the_plugin_grant() {
        let denied = isolated_permissions(false);
        assert!(denied.contains("clipboard-read=(), clipboard-write=()"));
        assert!(!denied.contains("clipboard-read=(self)"));
        let granted = isolated_permissions(true);
        assert!(granted.contains("clipboard-read=(self), clipboard-write=(self)"));
        assert!(!granted.contains("clipboard-read=()"));
        // Non-clipboard features stay denied in both modes.
        for policy in [denied, granted] {
            assert!(policy.contains("camera=()"));
            assert!(policy.contains("serial=()"));
            assert!(!policy.contains("clipboard-read=*"));
        }
    }
}

pub(super) fn parse_service_route(origin: &str, uri: &str) -> Option<(String, String)> {
    let route = uri
        .strip_prefix(&format!("{origin}/__host/service/"))?
        .split('#')
        .next()?;
    if route.contains(['\0', '\r', '\n', '\\']) {
        return None;
    }
    let end = route.find(['/', '?']).unwrap_or(route.len());
    let id = &route[..end];
    super::super::validate_local_service_binding(id, 1024, None, None).ok()?;
    let rest = &route[end..];
    let path = if rest.starts_with('/') {
        rest.to_string()
    } else {
        format!("/{rest}")
    };
    let decoded = percent_encoding::percent_decode_str(&path)
        .decode_utf8()
        .ok()?;
    if decoded.contains(['\0', '\r', '\n', '\\'])
        || decoded.split('?').next()?.split('/').any(|s| s == "..")
    {
        return None;
    }
    Some((id.into(), path))
}
struct PendingServiceRequest {
    owner: String,
    args: ICoreWebView2WebResourceRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
    env: ICoreWebView2Environment,
    alive: Arc<AtomicBool>,
    abort_handle: Option<tokio::task::AbortHandle>,
}
impl Drop for PendingServiceRequest {
    fn drop(&mut self) {
        if let Some(handle) = self.abort_handle.take() {
            handle.abort();
        }
        let _ = unsafe { self.deferral.Complete() };
    }
}
const MAX_CONCURRENT_SERVICE_REQUESTS_PER_VIEW: usize = 8;
const MAX_GLOBAL_SERVICE_REQUESTS: usize = 16;
const MAX_SERVICE_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const MAX_TOTAL_SERVICE_RESPONSE_BYTES: usize = 256 * 1024 * 1024;
const SERVICE_READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const SERVICE_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

static SERVICE_IN_FLIGHT_BYTES: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

struct ServiceByteBudgetGuard(usize);
impl ServiceByteBudgetGuard {
    fn try_reserve(&mut self, add: usize) -> bool {
        let mut current = SERVICE_IN_FLIGHT_BYTES.load(Ordering::Relaxed);
        loop {
            let Some(next) = current.checked_add(add) else {
                return false;
            };
            if next > MAX_TOTAL_SERVICE_RESPONSE_BYTES {
                return false;
            }
            match SERVICE_IN_FLIGHT_BYTES.compare_exchange_weak(
                current,
                next,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => {
                    self.0 = self.0.saturating_add(add);
                    return true;
                }
                Err(actual) => current = actual,
            }
        }
    }
}
impl Drop for ServiceByteBudgetGuard {
    fn drop(&mut self) {
        if self.0 > 0 {
            SERVICE_IN_FLIGHT_BYTES.fetch_sub(self.0, Ordering::AcqRel);
        }
    }
}

thread_local! { static PENDING_SERVICE_REQUESTS: std::cell::RefCell<HashMap<String, PendingServiceRequest>> = std::cell::RefCell::new(HashMap::new()); }
pub(super) fn cancel_pending_service_requests(owner: &str) {
    let removed = PENDING_SERVICE_REQUESTS.with(|requests| {
        let mut requests = requests.borrow_mut();
        let ids: Vec<_> = requests
            .iter()
            .filter(|(_, p)| p.owner == owner)
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| requests.remove(&id))
            .collect::<Vec<_>>()
    });
    for mut pending in removed {
        if let Some(handle) = pending.abort_handle.take() {
            handle.abort();
        }
        set_service_response(&pending, 403, "text/plain", &[], &[]);
    }
}
fn set_service_response(
    p: &PendingServiceRequest,
    status: i32,
    mime: &str,
    bytes: &[u8],
    extra: &[(String, String)],
) {
    let mut headers = format!("Content-Type: {mime}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n", bytes.len());
    for (name, value) in extra {
        headers.push_str(&format!("{name}: {value}\r\n"));
    }
    unsafe {
        let body = SHCreateMemStream(Some(bytes));
        if let Ok(response) = p.env.CreateWebResourceResponse(
            body.as_ref(),
            status,
            &HSTRING::from(
                http::StatusCode::from_u16(status as u16)
                    .ok()
                    .and_then(|s| s.canonical_reason())
                    .unwrap_or("Error"),
            ),
            &HSTRING::from(headers),
        ) {
            let _ = p.args.SetResponse(&response);
        }
    }
}
fn safe_header(value: &str) -> bool {
    !value.bytes().any(|b| b < 0x20 || b == 0x7f)
}
type ServiceOutcome = Result<(i32, String, Vec<u8>, Vec<(String, String)>), String>;
fn finish_service_request(id: &str, outcome: ServiceOutcome) {
    let pending = PENDING_SERVICE_REQUESTS.with(|r| r.borrow_mut().remove(id));
    if let Some(p) = pending {
        if !p.alive.load(Ordering::Acquire) {
            set_service_response(&p, 403, "text/plain", &[], &[]);
        } else {
            match outcome {
                Ok((status, mime, bytes, headers)) => {
                    set_service_response(&p, status, &mime, &bytes, &headers)
                }
                Err(error) => set_service_response(&p, 502, "text/plain", error.as_bytes(), &[]),
            }
        }
    }
}
impl ResourceServer {
    #[allow(clippy::too_many_arguments)]
    fn start_service(
        &self,
        uri: &str,
        method: &str,
        kind: COREWEBVIEW2_WEB_RESOURCE_CONTEXT,
        request: &ICoreWebView2WebResourceRequest,
        args: &ICoreWebView2WebResourceRequestedEventArgs,
        env: &ICoreWebView2Environment,
    ) -> windows::core::Result<bool> {
        let Some((id, path)) = parse_service_route(&self.origin, uri) else {
            return Ok(false);
        };
        if self.projected
            || !self.alive.load(Ordering::Acquire)
            || kind == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_WEBSOCKET
        {
            return Ok(true);
        }
        let binding = self
            .local_services
            .lock()
            .ok()
            .and_then(|s| s.get(&id).cloned());
        let Some(binding) = binding.filter(|b| b.allowed_methods.iter().any(|m| m == method))
        else {
            return Ok(true);
        };
        let mut body = Vec::new();
        unsafe {
            if let Ok(stream) = request.Content() {
                loop {
                    let mut chunk = [0u8; 65536];
                    let mut read = 0;
                    stream
                        .Read(
                            chunk.as_mut_ptr().cast(),
                            chunk.len() as u32,
                            Some(&mut read),
                        )
                        .ok()?;
                    if read == 0 {
                        break;
                    }
                    if body.len() + read as usize > 16 * 1024 * 1024 {
                        let response = env.CreateWebResourceResponse(
                            None::<&IStream>,
                            413,
                            &HSTRING::from("Payload Too Large"),
                            &HSTRING::from("Cache-Control: no-store\r\n"),
                        )?;
                        args.SetResponse(&response)?;
                        return Ok(true);
                    }
                    body.extend_from_slice(&chunk[..read as usize]);
                }
            }
        }
        let mut headers = Vec::new();
        unsafe {
            let iterator = request.Headers()?.GetIterator()?;
            let mut has = windows::core::BOOL(0);
            iterator.HasCurrentHeader(&mut has)?;
            while has.as_bool() {
                let mut name = PWSTR::null();
                let mut value = PWSTR::null();
                iterator.GetCurrentHeader(&mut name, &mut value)?;
                let name = super::take_string(name);
                let value = super::take_string(value);
                let lower = name.to_ascii_lowercase();
                if safe_header(&name)
                    && safe_header(&value)
                    && (matches!(lower.as_str(), "content-type" | "accept" | "range")
                        || (lower.starts_with("x-") && lower != "x-hypercom-service-token"))
                {
                    headers.push((name, value));
                }
                iterator.MoveNext(&mut has)?;
            }
        }
        let too_many = PENDING_SERVICE_REQUESTS.with(|requests| {
            let requests = requests.borrow();
            let view_count = requests
                .values()
                .filter(|p| p.owner == self.view_instance_id)
                .count();
            view_count >= MAX_CONCURRENT_SERVICE_REQUESTS_PER_VIEW
                || requests.len() >= MAX_GLOBAL_SERVICE_REQUESTS
        });
        if too_many {
            unsafe {
                let response = env.CreateWebResourceResponse(
                    None::<&IStream>,
                    429,
                    &HSTRING::from("Too Many Requests"),
                    &HSTRING::from("Cache-Control: no-store\r\n"),
                )?;
                args.SetResponse(&response)?;
            }
            return Ok(true);
        }
        let req_id = uuid::Uuid::new_v4().to_string();
        let pending = PendingServiceRequest {
            owner: self.view_instance_id.clone(),
            args: args.clone(),
            deferral: unsafe { args.GetDeferral()? },
            env: env.clone(),
            alive: self.alive.clone(),
            abort_handle: None,
        };
        PENDING_SERVICE_REQUESTS.with(|r| r.borrow_mut().insert(req_id.clone(), pending));
        let dispatch = self.ui_dispatch.clone();
        let method = method.to_string();
        let alive = self.alive.clone();
        let task_req_id = req_id.clone();
        let task = async move {
            let outcome = async {
                static CLIENT: std::sync::LazyLock<Result<reqwest::Client, reqwest::Error>> =
                    std::sync::LazyLock::new(|| {
                        reqwest::Client::builder()
                            .no_proxy()
                            .redirect(reqwest::redirect::Policy::none())
                            .connect_timeout(std::time::Duration::from_secs(5))
                            .read_timeout(SERVICE_READ_TIMEOUT)
                            .timeout(SERVICE_REQUEST_TIMEOUT)
                            .build()
                    });
                let client = CLIENT.as_ref().map_err(|e| e.to_string())?;
                let mut request = client
                    .request(
                        reqwest::Method::from_bytes(method.as_bytes())
                            .map_err(|e| e.to_string())?,
                        format!("http://127.0.0.1:{}{path}", binding.port),
                    )
                    .body(body);
                for (name, value) in headers {
                    request = request.header(name, value);
                }
                if let Some(token) = binding.token {
                    request = request.header("X-HyperCom-Service-Token", token);
                }
                let mut response = request.send().await.map_err(|e| e.to_string())?;
                let status = i32::from(response.status().as_u16());
                let mime = response
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .filter(|v| safe_header(v))
                    .unwrap_or("application/octet-stream")
                    .to_string();
                let headers = response
                    .headers()
                    .iter()
                    .filter_map(|(n, v)| {
                        let v = v.to_str().ok()?;
                        (n.as_str().starts_with("x-") && safe_header(v))
                            .then(|| (n.to_string(), v.to_string()))
                    })
                    .collect();
                let mut bytes = Vec::new();
                let mut budget = ServiceByteBudgetGuard(0);
                while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
                    if !alive.load(Ordering::Acquire) {
                        return Err("service view closed".into());
                    }
                    if bytes.len().saturating_add(chunk.len()) > MAX_SERVICE_RESPONSE_BYTES {
                        return Err("service response too large".into());
                    }
                    if !budget.try_reserve(chunk.len()) {
                        return Err("aggregate service response buffer limit reached".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Ok((status, mime, bytes, headers))
            }
            .await;
            dispatch(Box::new(move || finish_service_request(&task_req_id, outcome)));
        };
        let abort_handle = if let Some(handle) = &self.runtime_handle {
            handle.spawn(task).abort_handle()
        } else {
            tauri::async_runtime::spawn(task).inner().abort_handle()
        };
        PENDING_SERVICE_REQUESTS.with(|r| {
            if let Some(p) = r.borrow_mut().get_mut(&req_id) {
                p.abort_handle = Some(abort_handle);
            } else {
                abort_handle.abort();
            }
        });
        Ok(true)
    }
}

#[cfg(test)]
mod channel_tests {
    use super::*;
    #[test]
    fn csp_scopes_connect_and_keeps_projection_offline() {
        assert!(isolated_csp("https://view.test", true).contains("connect-src 'none'"));
        let policy = isolated_csp("https://view.test", false);
        assert!(policy.contains(
            "connect-src https://view.test/__host/service/ https://view.test/__host/binary/"
        ));
        assert!(policy.contains("'wasm-unsafe-eval'"));
    }
    #[test]
    fn service_routes_reject_decoded_traversal() {
        let origin = "https://view.test";
        assert_eq!(
            parse_service_route(
                origin,
                "https://view.test/__host/service/scope/frame?ch=1#f"
            ),
            Some(("scope".into(), "/frame?ch=1".into()))
        );
        for path in ["/../x", "/%2e%2e/x", "/%00", "/%5c.."] {
            assert!(
                parse_service_route(origin, &format!("{origin}/__host/service/scope{path}"))
                    .is_none()
            );
        }
    }
}
