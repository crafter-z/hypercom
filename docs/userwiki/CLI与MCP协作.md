# CLI 与 MCP 协作

HyperCom 内置本机控制面、命令行工具 `hypercomctl` 和标准 stdio MCP Server，无需另外运行代理进程，即可用脚本或 AI Agent 统一控制本机串口、执行独占借用烧录、调用插件工具并连接远程实验室宿主。

## 安装与开箱即用

桌面安装包已通过 sidecar 内置对应平台的 `hypercomctl` 可执行文件，无需单独下载再配置：

- **Windows（NSIS / MSI）**：安装程序会自动将应用安装目录注册到当前用户的 `PATH`（`HKCU\Environment\Path`），卸载时自动移除；安装完成后重开终端即可直接运行 `hypercomctl`。
- **Linux（`.deb`）**：安装器会将 `hypercomctl` 一并部署到 `/usr/bin/hypercomctl`，开箱可用。
- **macOS / Linux（便携包或 AppImage）**：可在「[设置 → 协作与远程](设置.md#协作与远程)」点击一键注册 `PATH`，或在终端使用内嵌二进制执行：

```sh
hypercomctl env-path status
hypercomctl env-path add
```

`env-path add` 在 Windows 上写入用户级 `PATH` 并广播环境变更；在 macOS / Linux 上创建 `~/.local/bin/hypercomctl` 软链接。

### 一键自检（`doctor`）

接入终端或 AI Agent 前，建议先打开 HyperCom 桌面端，再运行自检命令确认二进制路径、`PATH` 状态、已保存的远程配置以及与宿主的连接情况：

```sh
hypercomctl doctor
hypercomctl --format json doctor
```

宿主可达时 `doctor` 返回退出码 `0`，宿主未启动或不可达时返回 `3`，并附带排查提示。在无桌面安装包的纯远端或无头（headless）Linux/CI 服务器上，也可从对应版本发布页单独下载独立签名的 `hypercomctl` 二进制使用。

## 一键导出 Skill 与配置给第三方 / AI Agent

打开「[设置 → 协作与远程](设置.md#协作与远程)」，无需手写 JSON 或 TOML，即可直接把 HyperCom 的使用规范和接入配置交给 AI 编码助手：

- **一键安装 Skill 到本机 Agent 目录**：将符合 `SKILL.md` 规范的 `hypercom-serial` Skill（含 `SKILL.md`、`references/cli-reference.md`、`references/mcp-tools.md`、`references/workflows.md`）直接安装到本机 Agent 技能目录，同时可配合一键注册 `PATH`。
- **打包导出 Agent 套件（`.zip`）**：生成可跨机器或离线分享的集成套件，内容包含 `skills/hypercom-serial/`、各主流客户端现成配置 `mcp-configs/`、安装脚本 `scripts/install.ps1` / `scripts/install.sh`、当前环境快照 `README.md`，以及可选的 `bin/hypercomctl` 可执行文件。

也可以在命令行中直接生成配置或导出套件目录：

```sh
# 输出可直接粘贴的 MCP 客户端配置（支持 generic / cursor / claude / codex / antigravity）
hypercomctl mcp config --client cursor
hypercomctl mcp config --client antigravity --abs-path
hypercomctl mcp config --client codex

# 导出完整 Agent Skill 与配置套件到指定目录（可选附带二进制）
hypercomctl skill export ./hypercom-kit --include-bin
```

如果指定了全局 `--host <NAME>` 或 `--profile <NAME>`，`mcp config` 与 `skill export` 生成的配置会自动保留该目标参数。

## MCP Server 接入与工具能力

`hypercomctl mcp` 运行遵循 JSON-RPC 2.0 规范的 stdio MCP Server（协议版本 `2024-11-05`），适合接入 **Antigravity**、**Claude Code**、**Cursor**、**Claude Desktop**、**Codex** 等支持 MCP 的客户端：

```json
{
  "mcpServers": {
    "hypercom": {
      "command": "hypercomctl",
      "args": ["mcp"]
    }
  }
}
```

若客户端未继承用户 `PATH`，可用 `hypercomctl mcp config --client <CLIENT> --abs-path` 生成带绝对路径的配置；若要直连某台已配对的远程宿主，将 `args` 设为 `["--profile", "lab-bench", "mcp"]`。

### 21 个内置静态工具

| 分类 | 工具名称 | 主要用途 |
| --- | --- | --- |
| 宿主与端口生命周期 | `get_host_info`、`list_ports`、`get_port_status`、`open_port`、`close_port`、`set_serial_params`、`set_flow_control` | 查询宿主与端口状态、开关串口、调整波特率/校验/流控，以及控制或脉冲翻转 DTR/RTS 复位脚（`pulseDtrMs` / `pulseRtsMs`，范围 `1..=10000` ms） |
| 串口收发与终端观察 | `read_recent_rx`、`send_serial`、`request_serial`、`add_terminal_note` | 游标分页拉取缓冲区事件（`rx`/`tx`/`status`/`loan`/`note`，支持 `includeHex`/`maxChars`）、发送文本或 HEX、原子请求-期望匹配，以及写入终端 `[NOTE]` 标记 |
| 独占串口借用 | `acquire_serial_loan`、`heartbeat_serial_loan`、`release_serial_loan`、`list_active_leases`、`run_with_serial_loan` | 让外部烧录器安全独占串口并在退出后自动恢复连接（支持 `{port}` 替换与 `HYPERCOM_PORT` 环境变量） |
| 插件工具与 Artifact | `list_plugin_tools`、`invoke_plugin_tool`、`poll_plugin_job`、`cancel_plugin_job`、`upload_artifact` | 发现并调用已授权 `control:expose` 的插件工具、跟踪或取消异步任务，以及分块上传固件镜像并获取 `artifactId` |

### 动态插件工具

当本地或已连接的远程宿主启用了具备 `control:expose` 权限的插件工具时，MCP `tools/list` 会自动把它们合并为可直接调用的工具：

- 本地插件工具映射为 `plugin_<pluginSeg>_<tool>`，远程插件工具映射为 `remote_<profile>_<pluginSeg>_<tool>`。
- 若插件工具声明接受文件（`acceptsArtifacts`），请先调用 `upload_artifact` 上传本地固件获取 `artifactId`，再传入 `artifacts` 参数。
- 若插件工具为异步任务模式（`mode == "job"`），参数中会自动提供可选 `wait: true` 与 `timeoutMs`，可一步等待任务完成；也可手动配合 `poll_plugin_job` / `cancel_plugin_job` 跟踪或中止。

### MCP Resources 与 Prompts

除工具外，MCP Server 还提供只读上下文资源（`resources/list` / `resources/read`）和引导模板（`prompts/list` / `prompts/get`）：

- **Resources**：`hypercom://host`（宿主元数据、端点与租约计数）、`hypercom://ports`（全部本地与已连接远程端口快照）、`hypercom://leases`（当前活跃串口借用租约）、`hypercom://plugin-tools`（全部可用插件工具描述）。
- **Prompts**：`serial-at-probe`（AT / UART 命令探测流程）、`flash-with-loan`（独占借用串口执行外部烧录器）、`diagnose-serial-log`（诊断串口状态与近期日志）、`plugin-firmware-workflow`（上传 Artifact 并调用插件刷写流程）。

## CLI 高频实战场景

### 查看、打开与调参复位

```sh
hypercomctl --format json ports
hypercomctl status COM3
hypercomctl open COM3 --baud 115200 --data-bits 8 --parity none --stop-bits 1
hypercomctl set-params COM3 --baud 921600 --handshake rtscts

# 将 DTR/RTS 置低并对 DTR 发送 150ms 脉冲复位（1ms..=10s）
hypercomctl flow COM3 --dtr off --rts off --pulse-dtr 150ms
```

带状态变更的命令支持 `--generation <N>` 乐观并发校验，防止端口重连或被借用后误操作旧会话。

### 原子 `request` 期望匹配与 `send` / `tail`

发送命令并等待设备回包时，**优先使用 `request`**：宿主会在发出 TX 字节前预先在事件总线上注册匹配器，彻底消除「先发送后订阅」漏掉高速应答的竞态：

```sh
# 原子发送 AT+GMR 并等待包含 OK 的完整行
hypercomctl --format json request COM3 --text "AT+GMR" --eol crlf --expect-line "OK" --timeout 3s

# 从标准输入或文件读取待发内容
printf "AT\r\n" | hypercomctl request COM3 --stdin --expect-text "OK"
hypercomctl send COM3 --file ./payload.bin
hypercomctl send COM3 --hex "AA 55 01 00"
```

需要持续监听串口流水时，使用 `tail` 并配合 `--format ndjson`：

```sh
hypercomctl --format ndjson tail COM3 --recent 20 --idle-timeout 10s
```

注意：`send` 与 `request` 的 `--hex` 要求去除空白后为偶数个十六进制字符，且不能与 `--eol` 同时使用。

### `loan` 独占借用串口跑烧录工具

当 HyperCom 正在打开某个串口时，切勿直接运行 `esptool.py`、`openocd`、`pyocd` 或 `stm32flash`，否则会报端口占用错误。使用 `loan` 包裹烧录命令：

```sh
hypercomctl loan COM3 --reason "ESP32 firmware update" -- \
  esptool.py --port {port} --baud 921600 write_flash 0x10000 build/app.bin
```

执行过程由 HyperCom 统一托管：

1. 自动暂停该端口的自动重连并安全关闭系统串口句柄，释放独占权限。
2. 将命令行参数中的 `{port}` 替换为目标端口（如 `COM3`），并向子进程注入 `HYPERCOM_PORT`、`HYPERCOM_LEASE_ID` 和 `HYPERCOM_TARGET` 环境变量。
3. 运行期间自动续期租约心跳；子进程正常退出或按 `Ctrl-C` 中断后，立即释放租约并按原参数自动重新打开串口（如不需要自动重连可加 `--no-reopen`）。

### 输出格式与退出码

通过全局 `--format text|json|ndjson` 切换输出格式；选择 `json` 或 `ndjson` 时，错误信息也会以 JSON `{"code": ..., "message": ...}` 打印到标准错误输出。自动化脚本可根据进程退出码精确分支：

| 退出码 | 含义 |
| --- | --- |
| `0` | 执行成功（`doctor` 在宿主可达时也返回 `0`） |
| `1` | 内部错误、I/O 错误、子进程启动失败或传输结果未知 |
| `2` | 命令行参数或语法错误 |
| `3` | 宿主不可达、证书指纹不匹配或协议版本不匹配 |
| `4` | 宿主业务/权限拒绝（如无权访问、代次过期、端口忙、插件任务失败） |
| `5` | `request` 期望匹配超时或 `tail` 空闲超时 |

## 远程串口协作（实验室端 → 办公室端）

跨机器共享物理串口基于 PIN 校验的 **TLS 1.3** 加密连接，可在图形界面「[设置 → 协作与远程](设置.md#协作与远程)」或完全通过 CLI 完成：

1. **实验室端启动远程宿主并生成一次性邀请**：

```sh
hypercomctl remote start --listen 0.0.0.0:7372
hypercomctl remote invite --label lab-bench --port COM3 --role control --allow-loan --device-plugins --ttl 900 > invite.json
```

2. **办公室端配对并连通远程宿主**：

```sh
hypercomctl remote pair --profile lab-bench --invite-file invite.json
hypercomctl remote check --profile lab-bench
```

3. **直接控制或通过本机桥接端口调用**：
   - 使用 `--profile lab-bench` 直连远程宿主：`hypercomctl --profile lab-bench --format json ports`、`hypercomctl --profile lab-bench mcp`。
   - 若办公室端桌面应用已在侧边栏连接该远程主机，也可通过本机宿主以 `remote::<profile>::<port>`（例如 `remote::lab-bench::COM3`）透明操作远程串口；权限边界与强制回收方式见[串口管理 → 远程主机与串口借用](串口管理.md#远程主机与串口借用)。

## 相关

- [设置 → 协作与远程](设置.md#协作与远程)
- [串口管理 → 远程主机与串口借用](串口管理.md#远程主机与串口借用)
- [外部工具](外部工具.md)
- [插件使用](插件.md)
