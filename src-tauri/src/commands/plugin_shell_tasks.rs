//! Pull-based stdout/stderr for explicitly started Worker shell tasks. Each pipe
//! has its own bounded queue and one reader; cancellation is independent of both.
use super::{
    finish_process, plugin, require_shell_access, spawn_child_with_output, validate_request,
    wait_cancel, AppState, AsyncRead, AsyncReadExt, CommandError, HashMap, Instant, ManagedChild,
    Mutex, PluginShellRequest, ProcessFailure, ReaderFailure, Serialize, State, Stdio,
    WebviewWindow,
};
use crate::commands::{plugin_serial, SerialWorkGuard};
use crate::serial::ManagedPortLoan;
use base64::Engine as _;
use serde::Deserialize;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, watch, Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;

// Transport reservations, not command/output quotas. Legacy execute does not
// spend these slots; a retired-but-still-reaping process retains its reservation.
const MAX_PROCESS_SESSIONS: usize = 128;
const MAX_SHELL_TASKS: usize = 64;
const MAX_TASKS_PER_SESSION: usize = 8;
const CHUNK_BYTES: usize = 16 * 1024;
const BUFFER_CHUNKS: usize = 2;
const MAX_STDIN_WRITE_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum StdinMode {
    #[default]
    Null,
    Pipe,
}

type OutputChunk = Box<[u8]>;
type OutputTx = mpsc::Sender<OutputChunk>;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum OutputMode {
    #[default]
    Pipe,
    Discard,
}
impl OutputMode {
    fn stdio(self) -> Stdio {
        match self {
            Self::Pipe => Stdio::piped(),
            Self::Discard => Stdio::null(),
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginShellOutputOptions {
    stdin: StdinMode,
    stdout: OutputMode,
    stderr: OutputMode,
    serial_loan: Option<SerialLoanRequest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SerialLoanRequest {
    port_id: String,
    expected_connection_generation: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
struct SerialRecovery {
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

// Owned cleanup runs exactly once, after the child is reaped and before its terminal status is published.
type PendingPortRecovery =
    std::pin::Pin<Box<dyn std::future::Future<Output = SerialRecovery> + Send>>;

/// Keep shutdown admission until the OS handles and the recovery path have both settled.
struct ManagedHandoff {
    loan: ManagedPortLoan,
    _work: SerialWorkGuard,
}
impl ManagedHandoff {
    async fn finish(self) -> SerialRecovery {
        let result = tokio::task::spawn_blocking(move || {
            let Self { loan, _work } = self;
            loan.finish().map_err(|error| error.to_string())
        })
        .await
        .map_err(|error| error.to_string())
        .and_then(|result| result);
        match result {
            Ok(state) => SerialRecovery { state, error: None },
            Err(error) => {
                log::warn!("Plugin tool port recovery failed: {error}");
                SerialRecovery {
                    state: "failed",
                    error: Some(error),
                }
            }
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PluginShellStream {
    Stdout,
    Stderr,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ProcessPhase {
    Running,
    Cancelling,
    Exited,
    Cancelled,
    TimedOut,
    Failed,
}
impl ProcessPhase {
    fn terminal(self) -> bool {
        !matches!(self, Self::Running | Self::Cancelling)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginShellTaskStatus {
    state: ProcessPhase,
    exit_code: Option<i32>,
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    serial_recovery: Option<SerialRecovery>,
}
impl PluginShellTaskStatus {
    fn new(state: ProcessPhase) -> Self {
        Self {
            state,
            exit_code: None,
            error: None,
            serial_recovery: None,
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum PluginShellRead {
    Chunk { base64: String },
    Eof,
}

struct ProcessTask {
    stdin: AsyncMutex<Option<tokio::process::ChildStdin>>,
    stdout: AsyncMutex<mpsc::Receiver<OutputChunk>>,
    stderr: AsyncMutex<mpsc::Receiver<OutputChunk>>,
    cancel: watch::Sender<bool>,
    status: watch::Sender<PluginShellTaskStatus>,
    waiter: AsyncMutex<()>,
    released: AtomicBool,
    managed_port: AtomicBool,
    _permit: OwnedSemaphorePermit,
}
impl ProcessTask {
    async fn write_input(
        &self,
        session: &ProcessSession,
        bytes: &[u8],
    ) -> Result<(), CommandError> {
        if bytes.len() > MAX_STDIN_WRITE_BYTES {
            return Err(other("stdin 写入块超过 64 KiB"));
        }
        let mut retired = session.retired.subscribe();
        let mut cancelled = self.cancel.subscribe();
        tokio::select! {
            biased;
            _ = wait_cancel(&mut retired) => Err(inactive_session()),
            _ = wait_cancel(&mut cancelled) => Err(inactive_task()),
            result = async {
                let mut stdin = self.stdin.lock().await;
                self.require_retained()?;
                let pipe = stdin.as_mut().ok_or_else(|| other("stdin pipe 未打开或已关闭"))?;
                pipe.write_all(bytes).await.map_err(|e| CommandError::Io(e.to_string()))?;
                pipe.flush().await.map_err(|e| CommandError::Io(e.to_string()))
            } => result,
        }
    }

    async fn close_input(&self) {
        let pipe = self.stdin.lock().await.take();
        if let Some(mut pipe) = pipe {
            let _ = pipe.shutdown().await;
        }
    }
    fn snapshot(&self) -> PluginShellTaskStatus {
        self.status.borrow().clone()
    }

    fn request_cancel(&self) -> PluginShellTaskStatus {
        let requested = self.status.send_if_modified(|status| {
            if status.state != ProcessPhase::Running {
                return false;
            }
            status.state = ProcessPhase::Cancelling;
            true
        });
        if requested || self.snapshot().state == ProcessPhase::Cancelling {
            self.cancel.send_replace(true);
        }
        self.snapshot()
    }

    fn require_retained(&self) -> Result<(), CommandError> {
        if self.released.load(Ordering::Acquire) {
            return Err(inactive_task());
        }
        Ok(())
    }

    async fn read(
        &self,
        session: &ProcessSession,
        stream: PluginShellStream,
    ) -> Result<Option<OutputChunk>, CommandError> {
        let receiver = match stream {
            PluginShellStream::Stdout => &self.stdout,
            PluginShellStream::Stderr => &self.stderr,
        };
        let mut receiver = receiver
            .try_lock()
            .map_err(|_| other("当前 shell 输出流已有读取请求"))?;
        let mut retired = session.retired.subscribe();
        let mut cancelled = self.cancel.subscribe();
        tokio::select! {
            biased;
            _ = wait_cancel(&mut retired) => Err(inactive_session()),
            _ = wait_cancel(&mut cancelled) => Ok(None),
            chunk = receiver.recv() => Ok(chunk),
        }
    }

    async fn wait(&self, session: &ProcessSession) -> Result<PluginShellTaskStatus, CommandError> {
        let _waiter = self
            .waiter
            .try_lock()
            .map_err(|_| other("该 shell 任务已有等待请求"))?;
        let mut retired = session.retired.subscribe();
        let mut status = self.status.subscribe();
        tokio::select! {
            biased;
            _ = wait_cancel(&mut retired) => Err(inactive_session()),
            result = status.wait_for(|status| status.state.terminal()) => {
                result.map(|current| current.clone()).map_err(|_| inactive_task())
            }
        }
    }
}

#[tauri::command]
pub async fn plugin_shell_write_stdin(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    task_id: String,
    base64: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let session = authority(
        &window,
        &state,
        &plugin_id,
        &expected_generation,
        &session_id,
    )?;
    let task = session
        .lookup(parse_id(&task_id)?)?
        .ok_or_else(inactive_task)?;
    task.require_retained()?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64)
        .map_err(|e| other(&format!("stdin base64 无效: {e}")))?;
    task.write_input(&session, &bytes).await
}

#[tauri::command]
pub async fn plugin_shell_close_stdin(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    task_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let session = authority(
        &window,
        &state,
        &plugin_id,
        &expected_generation,
        &session_id,
    )?;
    let task = session
        .lookup(parse_id(&task_id)?)?
        .ok_or_else(inactive_task)?;
    task.require_retained()?;
    task.close_input().await;
    Ok(())
}

struct SessionTasks {
    tasks: HashMap<Uuid, Arc<ProcessTask>>,
    retired: bool,
}
struct ProcessSession {
    plugin_id: String,
    generation: String,
    inner: Mutex<SessionTasks>,
    retired: watch::Sender<bool>,
}
impl ProcessSession {
    fn owns(&self, plugin_id: &str, generation: &str) -> bool {
        self.plugin_id == plugin_id && self.generation == generation
    }

    fn require_live(&self) -> Result<(), CommandError> {
        if *self.retired.borrow() {
            return Err(inactive_session());
        }
        Ok(())
    }

    fn retire(&self) {
        if let Ok(mut inner) = self.inner.lock() {
            // The same short lock surrounds spawn; a retired token cannot spawn
            // later even if a queued start previously acquired the session Arc.
            inner.retired = true;
            self.retired.send_replace(true);
            inner.tasks.clear();
        }
    }

    fn admit(self: &Arc<Self>, slots: &Arc<Semaphore>) -> Result<Admission, CommandError> {
        let mut inner = self.inner.lock().map_err(lock_error)?;
        if inner.retired {
            return Err(inactive_session());
        }
        if inner.tasks.len() >= MAX_TASKS_PER_SESSION {
            return Err(other("该 Worker 的 shell 流任务槽已满"));
        }
        let permit = slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| other("shell 流任务槽已满"))?;
        let (stdout_tx, stdout) = mpsc::channel(BUFFER_CHUNKS);
        let (stderr_tx, stderr) = mpsc::channel(BUFFER_CHUNKS);
        let (cancel, _) = watch::channel(false);
        let (status, _) = watch::channel(PluginShellTaskStatus::new(ProcessPhase::Running));
        let task = Arc::new(ProcessTask {
            stdin: AsyncMutex::new(None),
            stdout: AsyncMutex::new(stdout),
            stderr: AsyncMutex::new(stderr),
            cancel,
            status,
            waiter: AsyncMutex::new(()),
            released: AtomicBool::new(false),
            managed_port: AtomicBool::new(false),
            _permit: permit,
        });
        let id = unused_id(&inner.tasks);
        inner.tasks.insert(id, task.clone());
        Ok(Admission {
            session: self.clone(),
            id,
            task,
            pipes: Some((stdout_tx, stderr_tx)),
        })
    }

    fn spawn(
        &self,
        request: &PluginShellRequest,
        options: PluginShellOutputOptions,
    ) -> Result<ManagedChild, CommandError> {
        let inner = self.inner.lock().map_err(lock_error)?;
        if inner.retired {
            return Err(inactive_session());
        }
        if options.stdin == StdinMode::Pipe && request.stdin.is_some() {
            return Err(other(
                "shell.start 的 options.stdin='pipe' 与 request.stdin 互斥",
            ));
        }
        spawn_child_with_output(
            request,
            options.stdout.stdio(),
            options.stderr.stdio(),
            options.stdin == StdinMode::Pipe,
        )
    }

    fn lookup(&self, id: Uuid) -> Result<Option<Arc<ProcessTask>>, CommandError> {
        let inner = self.inner.lock().map_err(lock_error)?;
        if inner.retired {
            return Err(inactive_session());
        }
        Ok(inner.tasks.get(&id).cloned())
    }

    fn remove(&self, id: Uuid) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.tasks.remove(&id);
        }
    }

    fn release(&self, id: Uuid) -> Result<(), CommandError> {
        if let Some(task) = self.lookup(id)? {
            task.released.store(true, Ordering::Release);
            if task.request_cancel().state.terminal() {
                self.remove(id);
            }
            // For a still-running task, the runner keeps its global reservation
            // through reaping, and removes the released entry on termination.
        }
        Ok(())
    }
}

pub(super) struct ProcessSessions {
    sessions: Mutex<HashMap<Uuid, Arc<ProcessSession>>>,
    slots: Arc<Semaphore>,
}
impl Default for ProcessSessions {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            slots: Arc::new(Semaphore::new(MAX_SHELL_TASKS)),
        }
    }
}
impl ProcessSessions {
    fn open(&self, plugin_id: String, generation: String) -> Result<Uuid, CommandError> {
        let mut sessions = self.sessions.lock().map_err(lock_error)?;
        if sessions.len() >= MAX_PROCESS_SESSIONS {
            return Err(other("shell 流会话槽已满"));
        }
        let id = unused_id(&sessions);
        let (retired, _) = watch::channel(false);
        sessions.insert(
            id,
            Arc::new(ProcessSession {
                plugin_id,
                generation,
                retired,
                inner: Mutex::new(SessionTasks {
                    tasks: HashMap::new(),
                    retired: false,
                }),
            }),
        );
        Ok(id)
    }

    fn lookup(
        &self,
        id: Uuid,
        plugin_id: &str,
        generation: &str,
    ) -> Result<Arc<ProcessSession>, CommandError> {
        let sessions = self.sessions.lock().map_err(lock_error)?;
        sessions
            .get(&id)
            .filter(|session| session.owns(plugin_id, generation))
            .cloned()
            .ok_or_else(inactive_session)
    }

    fn close(&self, id: Uuid, plugin_id: &str, generation: &str) -> Result<(), CommandError> {
        let mut sessions = self.sessions.lock().map_err(lock_error)?;
        if let Some(session) = sessions.get(&id) {
            if !session.owns(plugin_id, generation) {
                return Err(inactive_session());
            }
            session.retire();
            sessions.remove(&id);
        }
        Ok(())
    }

    pub(super) fn cancel_managed(&self, plugin_id: &str) {
        if let Ok(sessions) = self.sessions.lock() {
            for session in sessions.values().filter(|s| s.plugin_id == plugin_id) {
                if let Ok(inner) = session.inner.lock() {
                    for task in inner
                        .tasks
                        .values()
                        .filter(|t| t.managed_port.load(Ordering::Acquire))
                    {
                        task.request_cancel();
                    }
                }
            }
        }
    }

    pub(super) fn retire(&self, plugin_id: Option<&str>) {
        if let Ok(mut sessions) = self.sessions.lock() {
            sessions.retain(|_, session| {
                if plugin_id.is_none_or(|id| id == session.plugin_id) {
                    session.retire();
                    false
                } else {
                    true
                }
            });
        }
    }
}

fn other(message: &str) -> CommandError {
    CommandError::Other(message.into())
}
fn lock_error<T>(error: std::sync::PoisonError<T>) -> CommandError {
    CommandError::Lock(error.to_string())
}
fn inactive_session() -> CommandError {
    other("PLUGIN_SHELL_SESSION_INACTIVE: shell 流会话已失效")
}
fn inactive_task() -> CommandError {
    other("shell 流任务已失效")
}
fn parse_id(id: &str) -> Result<Uuid, CommandError> {
    Uuid::parse_str(id).map_err(|_| other("shell 流会话或任务标识无效"))
}
fn unused_id<T>(entries: &HashMap<Uuid, T>) -> Uuid {
    loop {
        let id = Uuid::new_v4();
        if !entries.contains_key(&id) {
            return id;
        }
    }
}

struct Admission {
    session: Arc<ProcessSession>,
    id: Uuid,
    task: Arc<ProcessTask>,
    pipes: Option<(OutputTx, OutputTx)>,
}
impl Admission {
    fn run(
        mut self,
        child: Result<ManagedChild, CommandError>,
        deadline: Option<Instant>,
        stdin: Option<String>,
        recovery: Option<PendingPortRecovery>,
    ) -> impl std::future::Future<Output = ()> {
        let child = child.map(|mut child| {
            if stdin.is_none() {
                *self.task.stdin.try_lock().expect("new task stdin") = child.stdin.take();
            }
            child
        });
        let pipes = self
            .pipes
            .take()
            .expect("process pipes are transferred once");
        run_task(
            self.session.clone(),
            self.id,
            self.task.clone(),
            child,
            (deadline, stdin),
            pipes,
            recovery,
        )
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        // Start failure or a cancelled command before spawn: no abandoned task.
        if self.pipes.is_some() {
            self.session.remove(self.id);
        }
    }
}

async fn push_pipe<R: AsyncRead + Unpin>(
    reader: Option<R>,
    name: &'static str,
    tx: OutputTx,
) -> Result<(), ReaderFailure> {
    let Some(mut pipe) = reader else {
        return Ok(());
    }; // intentionally discarded stdio
    let mut bytes = [0; CHUNK_BYTES];
    loop {
        // No more than BUFFER_CHUNKS buffered packets per pipe. Waiting for
        // capacity backpressures the OS pipe instead of gathering whole output.
        let slot = tx
            .reserve()
            .await
            .map_err(|_| ReaderFailure::Io(name, "输出接收端已关闭".into()))?;
        let count = pipe
            .read(&mut bytes)
            .await
            .map_err(|error| ReaderFailure::Io(name, error.to_string()))?;
        if count == 0 {
            return Ok(());
        }
        slot.send(bytes[..count].into());
    }
}

async fn run_task(
    session: Arc<ProcessSession>,
    id: Uuid,
    task: Arc<ProcessTask>,
    child: Result<ManagedChild, CommandError>,
    (deadline, stdin): (Option<Instant>, Option<String>),
    pipes: (OutputTx, OutputTx),
    recovery: Option<PendingPortRecovery>,
) {
    let (stdout, stderr) = pipes;
    let mut retired = session.retired.subscribe();
    let mut cancelled = task.cancel.subscribe();
    let stop = async {
        tokio::select! {
            _ = wait_cancel(&mut retired) => (),
            _ = wait_cancel(&mut cancelled) => (),
        }
    };
    let result = match child {
        Err(error) => {
            drop((stdout, stderr));
            Err(ProcessFailure::Io(error))
        }
        Ok(child) => {
            finish_process(child, deadline, stop, stdin, |out, err| async move {
                tokio::try_join!(
                    push_pipe(out, "stdout", stdout),
                    push_pipe(err, "stderr", stderr)
                )
            })
            .await
        }
    };
    task.stdin.lock().await.take();
    let recovery = match recovery {
        Some(cleanup) => Some(cleanup.await),
        None => None,
    };
    let terminal = match result {
        Ok((exit, ((), ()))) => PluginShellTaskStatus {
            exit_code: exit.code(),
            ..PluginShellTaskStatus::new(ProcessPhase::Exited)
        },
        Err(ProcessFailure::Cancelled) => PluginShellTaskStatus::new(ProcessPhase::Cancelled),
        Err(ProcessFailure::TimedOut) => PluginShellTaskStatus::new(ProcessPhase::TimedOut),
        Err(ProcessFailure::Io(error)) => PluginShellTaskStatus {
            error: Some(error.to_string()),
            ..PluginShellTaskStatus::new(ProcessPhase::Failed)
        },
    };
    task.status.send_modify(|status| {
        *status = if recovery.is_none()
            && status.state == ProcessPhase::Cancelling
            && terminal.state != ProcessPhase::Failed
        {
            PluginShellTaskStatus::new(ProcessPhase::Cancelled)
        } else {
            terminal
        };
        status.serial_recovery = recovery;
    });
    if task.released.load(Ordering::Acquire) {
        session.remove(id);
    }
}

fn authority(
    window: &WebviewWindow,
    state: &AppState,
    plugin_id: &str,
    generation: &str,
    session_id: &str,
) -> Result<Arc<ProcessSession>, CommandError> {
    super::super::plugin::require_main_window(window)?;
    require_shell_access(state, plugin_id, generation)?;
    state
        .plugin_shell
        .process_sessions
        .lookup(parse_id(session_id)?, plugin_id, generation)
}

#[tauri::command]
pub async fn plugin_shell_open_session(
    plugin_id: String,
    expected_generation: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<String, CommandError> {
    super::super::plugin::require_main_window(&window)?;
    plugin::validate_plugin_id(&plugin_id).map_err(CommandError::Other)?;
    let _gate = super::super::plugin::acquire_plugin_io(&state).await?;
    require_shell_access(&state, &plugin_id, &expected_generation)?;
    state
        .plugin_shell
        .process_sessions
        .open(plugin_id, expected_generation)
        .map(|id| id.to_string())
}

#[tauri::command]
pub async fn plugin_shell_start(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    request: PluginShellRequest,
    options: Option<PluginShellOutputOptions>,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<String, CommandError> {
    let session = authority(
        &window,
        &state,
        &plugin_id,
        &expected_generation,
        &session_id,
    )?;
    let deadline = validate_request(&request)?;
    let admission = session.admit(&state.plugin_shell.process_sessions.slots)?;
    let task_id = admission.id;
    let mut retired = session.retired.subscribe();
    let gate = tokio::select! {
        biased;
        _ = wait_cancel(&mut retired) => return Err(inactive_session()),
        gate = super::super::plugin::acquire_plugin_io(&state) => gate?,
    };
    require_shell_access(&state, &plugin_id, &expected_generation)?;
    if deadline.is_some_and(|deadline| deadline <= Instant::now()) {
        return Err(other("插件 shell 启动前已超时"));
    }
    let plugins_dir = state
        .config_manager
        .lock()
        .map_err(lock_error)?
        .plugins_dir()
        .to_path_buf();
    let request = super::resolve_request_for_plugin(&plugins_dir, &plugin_id, &request)?;
    let mut options = options.unwrap_or_default();
    if options.stdin == StdinMode::Pipe && request.stdin.is_some() {
        return Err(other("shell.start stdin pipe 与 request.stdin 互斥"));
    }
    if let Some(target) = options.serial_loan.take() {
        plugin_serial::validate_target(&plugin_id, &target.port_id)?;
        if crate::serial::PortKind::of(&target.port_id) != crate::serial::PortKind::Real {
            return Err(CommandError::Serial("插件工具只能借用操作系统串口".into()));
        }
        let authorize = || {
            require_shell_access(&state, &plugin_id, &expected_generation)?;
            let manifest = plugin_serial::require_scoped_serial_access(
                &state,
                &plugin_id,
                &expected_generation,
                Some(&target.port_id),
                None,
            )?;
            if !manifest.permissions.iter().any(|p| p == "shell:execute") {
                return Err(other("插件未声明 shell:execute 权限"));
            }
            Ok(())
        };
        authorize()?;
        let work = state
            .serial_work
            .admit()
            .ok_or_else(|| CommandError::Serial("Serial work is shutting down".into()))?;
        let loan = {
            let inner = session.inner.lock().map_err(lock_error)?;
            if inner.retired {
                return Err(inactive_session());
            }
            admission.task.managed_port.store(true, Ordering::Release);
            ManagedPortLoan::reserve(
                state.serial_manager.clone(),
                target.port_id.clone(),
                target.expected_connection_generation,
            )
            .map_err(|error| CommandError::Serial(error.to_string()))?
        };
        drop(gate);
        // The blocking owner retains the loan if an invoke/Worker disappears during the close barrier.
        let (handoff, ready) = tokio::task::spawn_blocking(move || {
            let mut handoff = ManagedHandoff { loan, _work: work };
            let ready = handoff.loan.wait_ready();
            (handoff, ready)
        })
        .await
        .map_err(|error| other(&error.to_string()))?;
        let child = async {
            ready.map_err(|error| CommandError::Serial(error.to_string()))?;
            let _gate = super::super::plugin::acquire_plugin_io(&state).await?;
            authorize()?;
            if *admission.task.cancel.borrow()
                || state.serial_work.shutting_down.load(Ordering::Acquire)
            {
                return Err(other("插件工具启动前已取消"));
            }
            if deadline.is_some_and(|d| d <= Instant::now()) {
                return Err(other("插件工具启动前已超时"));
            }
            session.spawn(&request, options)
        }
        .await;
        // After physical handoff, even spawn failures are observable terminal tasks with a separate recovery result.
        tauri::async_runtime::spawn(admission.run(
            child,
            deadline,
            request.stdin,
            Some(Box::pin(handoff.finish())),
        ));
    } else {
        let child = session.spawn(&request, options)?;
        drop(gate);
        tauri::async_runtime::spawn(admission.run(Ok(child), deadline, request.stdin, None));
    }
    session.require_live()?;
    Ok(task_id.to_string())
}

#[tauri::command]
pub async fn plugin_shell_read(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    task_id: String,
    stream: PluginShellStream,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<PluginShellRead, CommandError> {
    let session = authority(
        &window,
        &state,
        &plugin_id,
        &expected_generation,
        &session_id,
    )?;
    let task = session
        .lookup(parse_id(&task_id)?)?
        .ok_or_else(inactive_task)?;
    task.require_retained()?;
    let output = match task.read(&session, stream).await? {
        Some(bytes) => PluginShellRead::Chunk {
            base64: base64::engine::general_purpose::STANDARD.encode(bytes),
        },
        None => PluginShellRead::Eof,
    };
    require_shell_access(&state, &plugin_id, &expected_generation)?;
    session.require_live()?;
    task.require_retained()?;
    if matches!(
        task.snapshot().state,
        ProcessPhase::Cancelling | ProcessPhase::Cancelled
    ) {
        return Ok(PluginShellRead::Eof);
    }
    Ok(output)
}

#[tauri::command]
pub async fn plugin_shell_status(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    task_id: String,
    wait: bool,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<PluginShellTaskStatus, CommandError> {
    let session = authority(
        &window,
        &state,
        &plugin_id,
        &expected_generation,
        &session_id,
    )?;
    let task = session
        .lookup(parse_id(&task_id)?)?
        .ok_or_else(inactive_task)?;
    task.require_retained()?;
    let current = if wait {
        task.wait(&session).await?
    } else {
        task.snapshot()
    };
    require_shell_access(&state, &plugin_id, &expected_generation)?;
    session.require_live()?;
    task.require_retained()?;
    Ok(current)
}

#[tauri::command]
pub fn plugin_shell_cancel(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    task_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<PluginShellTaskStatus, CommandError> {
    let session = authority(
        &window,
        &state,
        &plugin_id,
        &expected_generation,
        &session_id,
    )?;
    let task = session
        .lookup(parse_id(&task_id)?)?
        .ok_or_else(inactive_task)?;
    task.require_retained()?;
    let current = task.request_cancel();
    session.require_live()?;
    Ok(current)
}

#[tauri::command]
pub fn plugin_shell_release(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    task_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    let session = authority(
        &window,
        &state,
        &plugin_id,
        &expected_generation,
        &session_id,
    )?;
    session.release(parse_id(&task_id)?)
}

#[tauri::command]
pub fn plugin_shell_close_session(
    plugin_id: String,
    expected_generation: String,
    session_id: String,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<(), CommandError> {
    // Cleanup can still reclaim an owned token after loss of authorization;
    // this operation never delivers status, output, or any fresh capability.
    super::super::plugin::require_main_window(&window)?;
    state.plugin_shell.process_sessions.close(
        parse_id(&session_id)?,
        &plugin_id,
        &expected_generation,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::PluginShellRegistry;
    use std::time::Duration;

    const PLUGIN: &str = "com.example.shell";
    const GEN: &str = "generation-a";
    const TEST_LIMIT: Duration = Duration::from_secs(10);

    #[cfg(windows)]
    fn local_program(unix: &str, windows: &str) -> PluginShellRequest {
        let _ = unix;
        request(
            "powershell.exe",
            &["-NoProfile", "-NonInteractive", "-Command", windows],
        )
    }
    #[cfg(not(windows))]
    fn local_program(unix: &str, windows: &str) -> PluginShellRequest {
        let _ = windows;
        request("sh", &["-c", unix])
    }
    fn request(program: &str, args: &[&str]) -> PluginShellRequest {
        PluginShellRequest {
            program: program.into(),
            args: args.iter().map(|arg| (*arg).into()).collect(),
            program_scope: None,
            cwd_scope: None,
            cwd: None,
            env: HashMap::new(),
            stdin: None,
            timeout_ms: None,
        }
    }
    fn new_session(registry: &ProcessSessions, id: &str) -> (Uuid, Arc<ProcessSession>) {
        let token = registry.open(id.to_string(), GEN.to_string()).unwrap();
        (token, registry.lookup(token, id, GEN).unwrap())
    }
    fn start(
        registry: &ProcessSessions,
        session: &Arc<ProcessSession>,
        request: PluginShellRequest,
        output: PluginShellOutputOptions,
        deadline: Option<Instant>,
    ) -> (Uuid, Arc<ProcessTask>, tokio::task::JoinHandle<()>) {
        let admission = session.admit(&registry.slots).unwrap();
        let (id, task) = (admission.id, admission.task.clone());
        let child = session.spawn(&request, output).unwrap();
        (
            id,
            task,
            tokio::spawn(admission.run(Ok(child), deadline, request.stdin, None)),
        )
    }
    async fn read_all(
        task: &ProcessTask,
        session: &ProcessSession,
        stream: PluginShellStream,
    ) -> Vec<u8> {
        let mut output = Vec::new();
        while let Some(bytes) = task.read(session, stream).await.unwrap() {
            output.extend_from_slice(&bytes);
        }
        output
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn cancellation_kills_grandchild_job() {
        tokio::time::timeout(TEST_LIMIT, async {
            let registry = ProcessSessions::default();
            let (_, session) = new_session(&registry, PLUGIN);
            let request = local_program("", "$p = Start-Process powershell.exe -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 60' -PassThru; [Console]::Out.WriteLine($p.Id); Start-Sleep -Seconds 60");
            let (_, task, runner) = start(&registry, &session, request, Default::default(), None);
            let mut line = Vec::new();
            while !line.contains(&b'\n') {
                line.extend_from_slice(&task.read(&session, PluginShellStream::Stdout).await.unwrap().unwrap());
            }
            let pid: u32 = String::from_utf8(line).unwrap().trim().parse().unwrap();
            use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
            let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }.unwrap();
            task.request_cancel();
            runner.await.unwrap();
            let result = unsafe { WaitForSingleObject(handle, 2000) };
            unsafe { windows::Win32::Foundation::CloseHandle(handle).unwrap(); }
            assert_eq!(result, windows::Win32::Foundation::WAIT_OBJECT_0);
        }).await.unwrap();
    }

    #[tokio::test]
    async fn interactive_stdin_round_trip_and_eof() {
        tokio::time::timeout(TEST_LIMIT, async {
            let registry = ProcessSessions::default();
            let (_, session) = new_session(&registry, PLUGIN);
            let request = local_program("cat", "[Console]::Out.Write([Console]::In.ReadToEnd())");
            let (_, task, runner) = start(
                &registry,
                &session,
                request.clone(),
                PluginShellOutputOptions {
                    stdin: StdinMode::Pipe,
                    ..Default::default()
                },
                None,
            );
            task.write_input(&session, b"hello stdin").await.unwrap();
            task.close_input().await;
            task.close_input().await;
            assert!(task.write_input(&session, b"").await.is_err());
            assert_eq!(
                read_all(&task, &session, PluginShellStream::Stdout).await,
                b"hello stdin"
            );
            assert_eq!(task.wait(&session).await.unwrap().exit_code, Some(0));
            runner.await.unwrap();
            let mut conflicting = request;
            conflicting.stdin = Some("input".into());
            assert!(session
                .spawn(
                    &conflicting,
                    PluginShellOutputOptions {
                        stdin: StdinMode::Pipe,
                        ..Default::default()
                    }
                )
                .is_err());
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn streaming_delivers_both_pipes_before_exit_and_only_cancels_target() {
        tokio::time::timeout(TEST_LIMIT, async {
            let registry = ProcessSessions::default();
            let (_, session) = new_session(&registry, PLUGIN);
            let continuous = local_program(
                "printf 'first-out'; printf 'first-err' >&2; while :; do :; done",
                "[Console]::Out.Write('first-out'); [Console]::Error.Write('first-err'); while ($true) { Start-Sleep -Milliseconds 40 }",
            );
            let (_, first, first_runner) = start(&registry, &session, continuous.clone(), Default::default(), None);
            let (_, second, second_runner) = start(&registry, &session, continuous, Default::default(), None);
            let (out, err) = tokio::join!(first.read(&session, PluginShellStream::Stdout), first.read(&session, PluginShellStream::Stderr));
            assert_eq!(&*out.unwrap().unwrap(), b"first-out");
            assert_eq!(&*err.unwrap().unwrap(), b"first-err");
            assert_eq!(first.snapshot().state, ProcessPhase::Running);
            assert!(matches!(first.request_cancel().state, ProcessPhase::Cancelling | ProcessPhase::Cancelled));
            assert_eq!(first.wait(&session).await.unwrap().state, ProcessPhase::Cancelled);
            assert_eq!(first.request_cancel().state, ProcessPhase::Cancelled);
            assert!(first.read(&session, PluginShellStream::Stdout).await.unwrap().is_none());
            assert_eq!(second.snapshot().state, ProcessPhase::Running);
            second.request_cancel();
            assert_eq!(second.wait(&session).await.unwrap().state, ProcessPhase::Cancelled);
            first_runner.await.unwrap(); second_runner.await.unwrap();
        }).await.unwrap();
    }

    #[tokio::test]
    async fn streaming_finishes_with_independent_eof_and_delivers_all_bytes_when_drained() {
        tokio::time::timeout(TEST_LIMIT, async {
            let registry = ProcessSessions::default();
            let (_, session) = new_session(&registry, PLUGIN);
            let output = local_program(
                "printf 'a'; printf 'b' >&2; printf 'c'; exit 7",
                "[Console]::Out.Write('a'); [Console]::Error.Write('b'); [Console]::Out.Write('c'); exit 7",
            );
            let (id, task, runner) = start(&registry, &session, output.clone(), Default::default(), None);
            let (stdout, stderr, final_state) = tokio::join!(
                read_all(&task, &session, PluginShellStream::Stdout),
                read_all(&task, &session, PluginShellStream::Stderr), task.wait(&session),
            );
            assert_eq!(stdout, b"ac"); assert_eq!(stderr, b"b");
            let state = final_state.unwrap();
            assert_eq!(state.state, ProcessPhase::Exited); assert_eq!(state.exit_code, Some(7));
            assert_eq!(task.request_cancel(), state);
            runner.await.unwrap();
            session.release(id).unwrap();
            assert!(session.lookup(id).unwrap().is_none());

            let options = PluginShellOutputOptions { stderr: OutputMode::Discard, ..Default::default() };
            let (_, discard, done) = start(&registry, &session, output, options, None);
            assert!(discard.read(&session, PluginShellStream::Stderr).await.unwrap().is_none());
            let (retained, status) = tokio::join!(read_all(&discard, &session, PluginShellStream::Stdout), discard.wait(&session));
            assert_eq!(retained, b"ac"); assert_eq!(status.unwrap().exit_code, Some(7));
            done.await.unwrap();
        }).await.unwrap();
    }

    #[tokio::test]
    async fn streaming_release_and_timeout_are_not_blocked_by_full_unread_pipe() {
        tokio::time::timeout(TEST_LIMIT, async {
            let registry = ProcessSessions::default();
            let (_, session) = new_session(&registry, PLUGIN);
            let loud = local_program(
                "while :; do printf '12345678901234567890123456789012345678901234567890'; done",
                "while ($true) { [Console]::Out.Write('x' * 65536) }",
            );
            let (id, task, runner) =
                start(&registry, &session, loud.clone(), Default::default(), None);
            while task.stdout.lock().await.len() < BUFFER_CHUNKS {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            assert_eq!(task.stdout.lock().await.len(), BUFFER_CHUNKS);
            assert_eq!(task.snapshot().state, ProcessPhase::Running);
            session.release(id).unwrap();
            assert_eq!(
                task.wait(&session).await.unwrap().state,
                ProcessPhase::Cancelled
            );
            runner.await.unwrap();
            assert!(session.lookup(id).unwrap().is_none());

            let deadline = Instant::now() + Duration::from_millis(150);
            let (_, timed, runner) = start(
                &registry,
                &session,
                loud,
                Default::default(),
                Some(deadline),
            );
            assert_eq!(
                timed.wait(&session).await.unwrap().state,
                ProcessPhase::TimedOut
            );
            runner.await.unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn streaming_lifecycle_retires_owned_handles_and_reaps_without_affecting_other_plugin() {
        tokio::time::timeout(TEST_LIMIT, async {
            let shell = PluginShellRegistry::new();
            let registry = &shell.process_sessions;
            let (old_id, old) = new_session(registry, PLUGIN);
            let (_, untouched) = new_session(registry, "com.example.other");
            assert!(registry.lookup(old_id, PLUGIN, "other-generation").is_err());
            assert!(registry.close(old_id, "com.example.other", GEN).is_err());
            let continuous = local_program(
                "while :; do :; done",
                "while ($true) { Start-Sleep -Milliseconds 40 }",
            );
            let (_, task, runner) =
                start(registry, &old, continuous.clone(), Default::default(), None);
            let queued = old.admit(&registry.slots).unwrap();
            shell.cancel_plugin(PLUGIN);
            assert!(registry.lookup(old_id, PLUGIN, GEN).is_err());
            assert!(old.spawn(&continuous, Default::default()).is_err());
            assert!(task.read(&old, PluginShellStream::Stdout).await.is_err());
            assert!(task.wait(&old).await.is_err());
            assert!(untouched.require_live().is_ok());
            runner.await.unwrap();
            assert_eq!(task.snapshot().state, ProcessPhase::Cancelled);
            drop(task);
            drop(queued);
            assert_eq!(registry.slots.available_permits(), MAX_SHELL_TASKS);
            let (fresh_id, fresh) = new_session(registry, PLUGIN);
            assert_ne!(fresh_id, old_id);
            registry.close(old_id, PLUGIN, GEN).unwrap();
            assert!(fresh.require_live().is_ok());
            shell.cancel_all();
            assert!(fresh.require_live().is_err());
            assert!(untouched.require_live().is_err());
        })
        .await
        .unwrap();
    }

    #[cfg(not(windows))] // Windows test harness cannot link the native serial driver without its app manifest.
    #[tokio::test]
    async fn managed_tasks_recover_on_spawn_failure_and_do_not_reopen_a_disconnected_port() {
        let registry = ProcessSessions::default();
        let (_, session) = new_session(&registry, PLUGIN);
        let serial = Arc::new(Mutex::new(crate::serial::SerialManager::new()));
        let port = "COM-MOCK-DISCONNECTED";
        let mut loan = ManagedPortLoan::reserve(serial.clone(), port.into(), 0).unwrap();
        loan.wait_ready().unwrap();
        assert!(ManagedPortLoan::reserve(serial.clone(), port.into(), 0).is_err());
        let admission = session.admit(&registry.slots).unwrap();
        let task = admission.task.clone();
        let work = Arc::new(crate::commands::SerialWorkState::new());
        let handoff = ManagedHandoff {
            loan,
            _work: work.admit().unwrap(),
        };
        let child = session.spawn(
            &request("__hypercom_missing_tool__", &[]),
            Default::default(),
        );
        assert!(child.is_err());
        admission
            .run(child, None, None, Some(Box::pin(handoff.finish())))
            .await;
        let status = task.wait(&session).await.unwrap();
        assert_eq!(status.state, ProcessPhase::Failed);
        assert_eq!(status.serial_recovery.unwrap().state, "not-connected");
        assert!(status.error.is_some());
        assert_eq!(work.active.load(Ordering::Acquire), 0);
        assert!(ManagedPortLoan::reserve(serial, port.into(), 0).is_ok());
    }

    #[tokio::test]
    async fn managed_exit_keeps_actual_exit_code_and_waits_for_port_recovery_even_after_cancel() {
        let registry = ProcessSessions::default();
        let (_, session) = new_session(&registry, PLUGIN);
        let admission = session.admit(&registry.slots).unwrap();
        let task = admission.task.clone();
        let (cleaning, cleaning_started) = tokio::sync::oneshot::channel();
        let (release_cleanup, cleanup_done) = tokio::sync::oneshot::channel();
        let recovery = Box::pin(async move {
            cleaning.send(()).unwrap();
            cleanup_done.await.unwrap();
            SerialRecovery {
                state: "failed",
                error: Some("unplugged".into()),
            }
        });
        let request = local_program("exit 7", "exit 7");
        let child = session.spawn(&request, Default::default());
        let runner = tokio::spawn(admission.run(child, None, None, Some(recovery)));
        tokio::time::timeout(TEST_LIMIT, cleaning_started)
            .await
            .unwrap()
            .unwrap();
        assert!(!task.snapshot().state.terminal());
        task.request_cancel(); // a late cancel cannot change an exit code that already happened
        release_cleanup.send(()).unwrap();
        let result = task.wait(&session).await.unwrap();
        assert_eq!(result.exit_code, Some(7));
        assert_eq!(result.state, ProcessPhase::Exited);
        assert_eq!(result.serial_recovery.unwrap().state, "failed");
        runner.await.unwrap();
    }

    #[tokio::test]
    async fn revocation_cancels_only_loans_for_the_affected_plugin() {
        let registry = ProcessSessions::default();
        let (_, session) = new_session(&registry, PLUGIN);
        let (_, other) = new_session(&registry, "com.example.other");
        let managed = session.admit(&registry.slots).unwrap();
        let plain = session.admit(&registry.slots).unwrap();
        let unaffected = other.admit(&registry.slots).unwrap();
        for task in [&managed.task, &unaffected.task] {
            task.managed_port.store(true, Ordering::Release);
        }
        registry.cancel_managed(PLUGIN);
        assert_eq!(managed.task.snapshot().state, ProcessPhase::Cancelling);
        assert_eq!(plain.task.snapshot().state, ProcessPhase::Running);
        assert_eq!(unaffected.task.snapshot().state, ProcessPhase::Running);
    }

    #[tokio::test]
    async fn streaming_spawn_failure_and_unstarted_admission_release_slots() {
        let registry = ProcessSessions::default();
        let (_, session) = new_session(&registry, PLUGIN);
        let missing = request("__hypercom_intentionally_missing_shell_fixture__", &[]);
        let admission = session.admit(&registry.slots).unwrap();
        let id = admission.id;
        assert!(matches!(
            session.spawn(&missing, Default::default()),
            Err(CommandError::Io(_))
        ));
        drop(admission);
        assert!(session.lookup(id).unwrap().is_none());
        assert_eq!(registry.slots.available_permits(), MAX_SHELL_TASKS);
        let bounded: Vec<_> = (0..MAX_TASKS_PER_SESSION)
            .map(|_| session.admit(&registry.slots).unwrap())
            .collect();
        assert!(session.admit(&registry.slots).is_err());
        drop(bounded);
        assert_eq!(registry.slots.available_permits(), MAX_SHELL_TASKS);
    }
}
