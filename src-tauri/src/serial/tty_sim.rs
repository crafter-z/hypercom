//! 模拟终端（git bash pty，仅调试构建，issue #11）。
//! 用 portable-pty（Windows = ConPTY）spawn 本地 git bash，作为「虚拟串口」：
//! pty stdout → serial:data（RX）；send_serial_data → pty stdin（TX）。
//!
//! 为什么用 pty 而不是普通管道：仅 `std::process` 管道会让 bash 进入**非交互
//! 模式**（无提示符、无 readline 行编辑、不自动上色、不能跑 vim），验证不了
//! TTY 前端（xterm.js）的交互式渲染。ConPTY 是 Windows Terminal / VS Code
//! 跑 bash 的方式，portable-pty 是 wezterm/alacritty 同款封装。
//!
//! 门控收敛在命令层一处：`commands/tty_sim.rs` 的三个命令都由 `dev_only` 守卫
//! 在入口拒绝 release 构建（守卫实现见 `commands::system_cmds::dev_only`），
//! 前端 `import.meta.env.DEV` 同时隐藏 UI。本模块自身不 gate：release 编译但
//! 无入口。
//!
//! 端口可用性还有一道运行时门（契约，实现在 `serial/mod.rs` 的
//! `SerialManager::open_port`）：按 `PortKind::of(port_id)` 分派，GIT: 端口要求
//! `gitbash_sim` 能力开关已启用，否则返回错误且**不 spawn 任何进程**——因此
//! 即使 `enable_gitbash_sim` 被绕过（或处于 release 构建），也不会凭空起 pty。

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

pub struct TtyWriteHandle {
    pub writer: Arc<Mutex<Box<dyn std::io::Write + Send>>>,
    pub running: Arc<AtomicBool>,
}

/// 模拟终端（git bash pty）端口句柄。
pub struct TtySimPortHandle {
    pub running: Arc<AtomicBool>,
    pub ready: Arc<AtomicBool>,
    pub emit_disconnect: Arc<AtomicBool>,
    pub writer: Option<Arc<Mutex<Box<dyn std::io::Write + Send>>>>,
    pub master: Option<Arc<Mutex<Box<dyn portable_pty::MasterPty + Send>>>>,
    pub child: Option<Box<dyn portable_pty::Child + Send + Sync>>,
    pub read_thread: Option<thread::JoinHandle<()>>,
}
impl TtySimPortHandle {
    /// 向 pty stdin 写入字节（TX）。锁 writer 后循环 write，处理 Interrupted。
    pub fn write(&self, bytes: &[u8]) -> anyhow::Result<usize> {
        let writer = self
            .writer
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("TTY sim port not open"))?;
        let mut w = writer
            .lock()
            .map_err(|e| anyhow::anyhow!("Lock error: {}", e))?;
        let mut written = 0usize;
        while written < bytes.len() {
            match w.write(&bytes[written..]) {
                Ok(0) => return Err(anyhow::anyhow!("TTY sim write returned 0 bytes")),
                Ok(n) => written += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(anyhow::anyhow!("TTY sim write error: {}", e)),
            }
        }
        Ok(written)
    }

    /// 调整 pty 尺寸（全屏应用 vim/top 需要正确 cols/rows 才会触发对端重绘）。
    pub fn resize(&self, cols: u16, rows: u16) -> anyhow::Result<()> {
        let master = self
            .master
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("TTY sim port not open"))?;
        let m = master
            .lock()
            .map_err(|e| anyhow::anyhow!("Lock error: {}", e))?;
        m.resize(portable_pty::PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
    }

    /// 终止 bash 子进程（child 被 drop，pty 关闭 → 读线程读到 EOF 退出）。
    pub fn kill(&mut self) {
        if let Some(mut child) = self.child.take() {
            if let Err(e) = child.kill() {
                log::warn!("Failed to kill TTY sim child: {}", e);
            }
        }
    }
    pub fn write_handle(&self) -> anyhow::Result<TtyWriteHandle> {
        Ok(TtyWriteHandle {
            writer: Arc::clone(
                self.writer
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("TTY sim port not open"))?,
            ),
            running: Arc::clone(&self.running),
        })
    }

    pub fn shutdown(mut self) {
        self.emit_disconnect.store(false, Ordering::Release);
        self.running.store(false, Ordering::Release);
        if let Some(mut child) = self.child.take() {
            if let Err(e) = child.kill() {
                log::warn!("Failed to kill TTY sim child: {}", e);
            }
            if let Err(e) = child.wait() {
                log::warn!("Failed to reap TTY sim child: {}", e);
            }
        }
        self.master = None;
        self.writer = None;
        if let Some(thread) = self.read_thread.take() {
            // A descendant process can keep the ConPTY slave open, leaving the
            // reader blocked in `read()` forever. Join with a bound (the master
            // was dropped, so a healthy reader exits immediately) instead of
            // making close/shutdown hang the app.
            let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
            std::thread::spawn(move || {
                let _ = thread.join();
                let _ = done_tx.send(());
            });
            let _ = done_rx.recv_timeout(std::time::Duration::from_secs(2));
        }
    }
}

impl TtyWriteHandle {
    pub fn write(&self, bytes: &[u8]) -> anyhow::Result<usize> {
        let mut written = 0;
        self.write_progress(bytes, &mut written)?;
        Ok(written)
    }

    pub(crate) fn write_progress(&self, bytes: &[u8], written: &mut usize) -> anyhow::Result<()> {
        let mut w = self
            .writer
            .lock()
            .map_err(|e| anyhow::anyhow!("Lock error: {}", e))?;
        while *written < bytes.len() {
            if !self.running.load(Ordering::Acquire) {
                return Err(anyhow::anyhow!("TTY sim port is closing"));
            }
            match w.write(&bytes[*written..]) {
                Ok(0) => return Err(anyhow::anyhow!("TTY sim write returned 0 bytes")),
                Ok(n) => *written += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(anyhow::anyhow!("TTY sim write error: {}", e)),
            }
        }
        Ok(())
    }
}

/// 定位 git bash 可执行文件。
///
/// 依次检查：PATH 上的 `bash`/`bash.exe`，再查常见 Git for Windows 安装路径。
/// 返回第一个 `Path::new(p).exists()` 的路径；找不到返回 None。
pub(crate) fn find_bash() -> Option<std::path::PathBuf> {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            for name in ["bash.exe", "bash"] {
                let p = dir.join(name);
                if std::path::Path::new(&p).exists() {
                    return Some(p);
                }
            }
        }
    }
    const CANDIDATES: [&str; 4] = [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files\Git\usr\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\usr\bin\bash.exe",
    ];
    for c in CANDIDATES {
        let p = std::path::PathBuf::from(c);
        if p.exists() {
            return Some(p);
        }
    }
    None
}

/// spawn 一个本地 git bash，跑在 pty 上，作为「虚拟串口」。
/// 返回的句柄持有：writer（TX）、master（resize）、child（kill）、读线程。
/// `cols`/`rows` 是前端 xterm 的当前尺寸（issue #11）：pty 以正确尺寸初始化，
/// 全屏应用（vim/top）才按真实显示尺寸渲染。
pub(crate) fn spawn_bash(
    app_handle: &tauri::AppHandle,
    port_id: &str,
    cols: u16,
    rows: u16,
    generation: u64,
) -> anyhow::Result<TtySimPortHandle> {
    let bash = find_bash()
        .ok_or_else(|| anyhow::anyhow!("git bash not found — install Git for Windows"))?;
    let pty_system = portable_pty::native_pty_system();
    // 防御：上游传入非法尺寸（0/NaN 序列化失败等）时回退 80×24，避免 ConPTY 异常。
    let cols = if cols > 0 { cols } else { 80 };
    let rows = if rows > 0 { rows } else { 24 };
    let pair = pty_system.openpty(portable_pty::PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })?;
    let cmd = portable_pty::CommandBuilder::new(bash);
    let child = pair.slave.spawn_command(cmd)?;

    // take_writer 只能调用一次：先 clone reader（读线程用），再 take writer（TX 用），
    // master 本身保留给 resize。
    let master = pair.master;
    let mut reader = master.try_clone_reader()?;
    let writer = master.take_writer()?;

    let master_arc = Arc::new(Mutex::new(master));
    let writer_arc = Arc::new(Mutex::new(writer));

    let running = Arc::new(AtomicBool::new(true));
    let ready = Arc::new(AtomicBool::new(false));
    let emit_disconnect = Arc::new(AtomicBool::new(true));
    let running_clone = Arc::clone(&running);
    let ready_clone = Arc::clone(&ready);
    let emit_disconnect_clone = Arc::clone(&emit_disconnect);
    let thread_port_id = port_id.to_string();
    let app_handle_clone = app_handle.clone();
    let writer_clone = Arc::clone(&writer_arc);

    let read_thread = thread::spawn(move || {
        let port_id = thread_port_id;
        while running_clone.load(Ordering::Acquire) && !ready_clone.load(Ordering::Acquire) {
            thread::yield_now();
        }
        let mut buf = [0u8; 4096];
        let mut dsr_tail: Vec<u8> = Vec::new();
        // At most one helper may wait for a busy writer; repeated DSR queries
        // must not spawn an unbounded number of blocked threads.
        let dsr_pending = Arc::new(AtomicBool::new(false));
        loop {
            if !running_clone.load(Ordering::Relaxed) {
                break;
            }
            match reader.read(&mut buf) {
                Ok(0) => break, // EOF（bash 退出 / pty 关闭）
                Ok(n) => {
                    if !running_clone.load(Ordering::Acquire) {
                        break;
                    }
                    let chunk = &buf[..n];
                    crate::serial::emit_rx_event(&app_handle_clone, &port_id, chunk, generation);
                    // DSR 应答（issue #11）：bash/readline 启动时查询光标位置
                    // （\x1b[6n）并阻塞等待应答——TRX 模式没有终端模拟器，后端必须
                    // 应答否则 bash 永不处理输入（发送面板命令全部无响应）。应答
                    // \x1b[1;1R（新建会话的真实光标位置，与真实终端一致）而非
                    // 终端尺寸——按尺寸应答会把提示符画到右下角。TTY 模式由 xterm
                    // 自动应答，前端 TtyView 已对 GIT: 端口过滤 xterm 的应答，
                    // 保证 pty 输入只收到一次应答。
                    if scan_dsr(&mut dsr_tail, chunk) {
                        // Never block the RX loop on the TX writer: a large paste
                        // can hold it while bash is waiting for this DSR reply.
                        // Try once; a missed reply is preferable to freezing RX
                        // (the session can still be closed, which unblocks TX).
                        match writer_clone.try_lock() {
                            Ok(mut w) => {
                                let _ = w.write_all(b"\x1b[1;1R");
                            }
                            Err(_) => {
                                // A large TX is holding the writer (possibly
                                // while bash waits for this reply). Never block
                                // the RX loop; let one helper wait it out.
                                if !dsr_pending.swap(true, Ordering::AcqRel) {
                                    let writer = Arc::clone(&writer_clone);
                                    let pending = Arc::clone(&dsr_pending);
                                    let running = Arc::clone(&running_clone);
                                    thread::spawn(move || {
                                        loop {
                                            if !running.load(Ordering::Acquire) {
                                                break;
                                            }
                                            match writer.try_lock() {
                                                Ok(mut w) => {
                                                    if running.load(Ordering::Acquire) {
                                                        let _ = w.write_all(b"\x1b[1;1R");
                                                    }
                                                    break;
                                                }
                                                Err(std::sync::TryLockError::WouldBlock) => {
                                                    thread::sleep(std::time::Duration::from_millis(10));
                                                }
                                                Err(std::sync::TryLockError::Poisoned(_)) => break,
                                            }
                                        }
                                        pending.store(false, Ordering::Release);
                                    });
                                }
                            }
                        }
                    }
                }
                // 超时和 POSIX 信号中断（EINTR）均是正常现象，继续等待；其它错误退出。
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::TimedOut | std::io::ErrorKind::Interrupted
                    ) =>
                {
                    continue
                }
                Err(e) => {
                    log::warn!("TTY sim read error on {}: {}", port_id, e);
                    break;
                }
            }
        }
        running_clone.store(false, Ordering::Relaxed);

        if emit_disconnect_clone.load(Ordering::Acquire) {
            crate::serial::emit_status_if_current(
                &app_handle_clone,
                &port_id,
                crate::serial::PortStatus::Disconnected,
                generation,
            );
        }
    });

    Ok(TtySimPortHandle {
        running,
        ready,
        emit_disconnect,
        writer: Some(writer_arc),
        master: Some(master_arc),
        child: Some(child),
        read_thread: Some(read_thread),
    })
}

/// 在 (tail + chunk) 拼接流中检测 `\x1b[6n`（DSR 光标位置查询）。
/// 找到返回 true 并清空 tail；未找到则把 chunk 末尾不足序列长度的字节存入 tail
/// 供下一次拼接（跨 chunk 的序列能正确识别）。纯函数，便于单测。
fn scan_dsr(tail: &mut Vec<u8>, chunk: &[u8]) -> bool {
    const DSR: &[u8] = b"\x1b[6n";
    tail.extend_from_slice(chunk);
    if tail.windows(DSR.len()).any(|w| w == DSR) {
        tail.clear();
        return true;
    }
    // 保留末尾最多 len-1 字节（序列可能跨 chunk）
    let keep = tail.len().min(DSR.len() - 1);
    if keep < tail.len() {
        tail.drain(..tail.len() - keep);
    }
    false
}

#[cfg(test)]
mod tests {
    // 显式导入而非 `use super::*`：与 serial/mod.rs 测试约定一致，避免把
    // portable-pty FFI 拉进 *测试* 二进制。构造空句柄（None 字段）不触碰 FFI，
    // 因此这些错误路径测试在 Windows 上也能运行。
    use std::sync::atomic::AtomicBool;
    use std::sync::Arc;

    use super::TtySimPortHandle;

    fn empty_handle() -> TtySimPortHandle {
        TtySimPortHandle {
            running: Arc::new(AtomicBool::new(true)),
            ready: Arc::new(AtomicBool::new(false)),
            emit_disconnect: Arc::new(AtomicBool::new(false)),
            writer: None,
            master: None,
            child: None,
            read_thread: None,
        }
    }

    #[test]
    fn find_bash_does_not_panic() {
        // 环境相关：装了 Git for Windows 返回 Some，否则 None；两种都应正常返回。
        let _ = super::find_bash();
    }

    #[test]
    fn tty_sim_write_errors_without_writer() {
        let handle = empty_handle();
        let err = handle.write(b"x").unwrap_err().to_string();
        assert!(err.contains("not open"), "{err}");
    }

    #[test]
    fn tty_sim_resize_errors_without_master() {
        let handle = empty_handle();
        assert!(handle.resize(80, 24).is_err());
    }

    // ---------- scan_dsr（纯函数，各平台可运行）----------

    #[test]
    fn scan_dsr_finds_whole_sequence_in_chunk() {
        let mut tail = Vec::new();
        assert!(super::scan_dsr(&mut tail, b"hello\x1b[6nworld"));
        assert!(tail.is_empty(), "找到后应清空 tail");
    }

    #[test]
    fn scan_dsr_handles_sequence_split_across_chunks() {
        let mut tail = Vec::new();
        // 序列被切成两半：\x1b[ 和 6n
        assert!(!super::scan_dsr(&mut tail, b"\x1b["));
        assert_eq!(tail, b"\x1b[", "未找到时应保留末尾残片");
        assert!(super::scan_dsr(&mut tail, b"6n"), "跨 chunk 拼接后应识别");
        assert!(tail.is_empty());
    }

    #[test]
    fn scan_dsr_handles_sequence_split_into_three_chunks() {
        let mut tail = Vec::new();
        assert!(!super::scan_dsr(&mut tail, b"\x1b"));
        assert!(!super::scan_dsr(&mut tail, b"[6"));
        assert!(super::scan_dsr(&mut tail, b"n"), "三段拼接后应识别");
    }

    #[test]
    fn scan_dsr_ignores_unrelated_escape_sequences() {
        let mut tail = Vec::new();
        // \x1b[2J（清屏）等其它 CSI 序列不应误判为 DSR
        assert!(!super::scan_dsr(&mut tail, b"\x1b[2J\x1b[31m"));
        assert!(!super::scan_dsr(&mut tail, b"plain text"));
        assert!(tail.len() <= 3, "tail 最多保留 3 字节：{:?}", tail);
    }

    #[test]
    fn scan_dsr_keeps_at_most_three_tail_bytes() {
        let mut tail = Vec::new();
        for i in 0..10u8 {
            let _ = super::scan_dsr(&mut tail, &[i]);
            assert!(tail.len() <= 3, "tail 不应超过 3 字节（第 {} 次）", i);
        }
    }
}
