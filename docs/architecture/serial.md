# 串口管理模块

串口枚举、连接生命周期、参数/流控、读写句柄、虚拟端口（SIM:Loopback）、模拟终端（GIT:BASH，渲染细节见 [`tty.md`](tty.md)）、外部工具（flasher）以及串口事件总线/借用租约。后端 `serial/{mod,codec,events,event_hub,lease,managed_loan,ports_real,ports_sim,ports_tty}.rs` + `tty_sim.rs`，命令层 `commands/{serial,control,simulation,tty_sim}.rs`；前端 `useSerialPorts` / `useSerialConnection` / [`serialConnectionRuntime`](../../src/utils/serialConnectionRuntime.ts) / [`serialPlugin`](../../src/utils/serialPlugin.ts) / [`portCapabilities`](../../src/utils/portCapabilities.ts) / `useSimulation` / `useGitBashSim` / `usePortToolActions`。

## 架构总览

```
Sidebar 端口列表 ◄── 3s 轮询 useSerialPorts ──► list_available_ports（后端枚举）
Sidebar/TabBar 连接按钮 ──► useSerialConnection ──► serialConnectionRuntime ──► open_serial_port / close_serial_port
                                                        │
                                              SerialManager（全局，Arc<Mutex>）
                                              ┌──────────────────────────────┐
                                              │ ports: HashMap<portId,       │
                                              │   SerialPortHandle>          │
                                              │   read_port / write_port 双句柄│
                                              │ sim_ports / tty_sim_ports     │
                                              │ simulate / gitbash_sim 开关   │
                                              └──────────────────────────────┘
```

## 模块布局与端口类别分派

`serial/` 按职责拆分，`mod.rs` 只保留「注册表 + 策略」，每类端口的 I/O 各在自己的模块里：

| 文件 | 职责 |
|------|------|
| `serial/mod.rs` | `SerialManager`（`ports` / `sim_ports` / `tty_sim_ports` 三张注册表 + `simulate` / `gitbash_sim` 能力开关 + `last_params`）、`PortKind` / `check_virtual_enabled`、全局串口锁纪律；`open_port` / `close_port` / `send_data` / `write_raw` 按 `PortKind` 分派 |
| `serial/codec.rs` | TX 编码：`parse_hex_string` / `build_tx_bytes`（入参 → 字节的**唯一实现**）/ `normalize_tty_line_ending` / `write_all_with_deadline` + `WRITE_TOTAL_DEADLINE` / `TxOutcome`；纯逻辑，不碰 `serialport` |
| `serial/events.rs` | 前端事件载荷与派发助手（`serial:data` / `serial:status` / `serial:reconnect_hint` / `serial:note` / `serial:external-tx` / `serial:tool-loan`）+ RX 数据落盘与 `SerialEventHub` 记录；`PortStatus` 枚举收口状态字符串 |
| `serial/event_hub.rs` | `SerialEventHub`：纯 Rust 按端口隔离的事件环形缓冲（4096 条 / 2 MiB）与广播通道，供本地 IPC / 远端 TLS / `request` 共享 |
| `serial/lease.rs` | `PortLeaseRegistry`：显式串口借用租约注册表、心跳续期、TTL 超时回收、连接绑定释放与强制回收 |
| `serial/managed_loan.rs` | `ManagedPortLoan`：`reserve`（插件工具）/ `reserve_legacy`（旧外部工具）/ `reserve_lease`（显式借用租约）共用的关闭/重开独占屏障 |
| `serial/ports_real.rs` | 真实串口：`SerialPortHandle` 读写句柄拆分、帧格式映射、热插拔幽灵句柄回收、`open_blocking` / `reconnect_blocking` / `enumerate_system_ports` |
| `serial/ports_windows.rs` | Windows 默认端口列表：按 `HKLM\HARDWARE\DEVICEMAP\SERIALCOMM` 的值枚举顺序返回 COM 端口，与 SuperCom 的 .NET `SerialPort.GetPortNames()` 路径对齐；`is_com_name` 只放行 `COM<数字>`，`dedupe_names` 按不区分大小写保留首次出现；`serialport::available_ports`（SetupAPI）仅补充 USB 元数据，键/元数据缺失都不影响枚举成员与顺序 |
| `serial/ports_sim.rs` | 两路模拟串口 SIM:Loopback / SIM:Loopback2：独立回显 + 周期输出（`virtual_port_infos` / `parse_sim_rate_command` / `sim_due_lines`） |
| `serial/ports_tty.rs` | 模拟终端 GIT:BASH 的打开/关闭/读写路由与行结束符归一（pty 细节在 `tty_sim`） |
| `serial/tty_sim.rs` | `TtySimPortHandle`：`portable-pty` 0.9（Windows = ConPTY）spawn 本地 git bash pty、DSR 应答、尺寸调整 |

- **`PortKind::of(port_id)`（`Real` / `Sim` / `Tty`）是端口类别分派的唯一入口**：`GIT:` 前缀 → `Tty`、`SIM:` 前缀 → `Sim`、其余 → `Real`（前缀必须从头匹配，`XSIM:x` 属于真实端口）。打开/关闭/发送/原始写四条路径都先取 `kind` 再分派——全仓**没有** `port_id.starts_with("GIT:")` 这类散落字符串分派（历史上 8 处分派点各写一遍前缀判断，漏改任何一处都会把虚拟端口当真实串口打开）。
- **虚拟端口门控在分派之前执行**：`check_virtual_enabled(kind, simulate, gitbash_sim)` —— `Real` 恒通过、`Sim` 需 `simulate`、`Tty` 需 `gitbash_sim`，端口类别与开关不匹配直接报错、不创建任何句柄。这是「release 构建下 `open_serial_port {portId:'GIT:BASH'}` 不会 spawn 任何进程」的保证（命令层 open 命令不区分端口类别）。纯函数，`port_kind_is_decided_by_id_prefix` / `virtual_port_gate_requires_capability_flag` 在所有平台运行，端到端行为由 `open_port_rejects_virtual_ports_until_capability_enabled` 覆盖。

## 端口枚举与热插拔

### 轮询与合并（`useSerialPorts` + `mergePorts`）

- `useSerialPorts(3000)` 每 3s 轮询 `list_available_ports`；`mapPortInfo()` 对本地端口恒置 `status:'disconnected'`，对 `port_type === 'remote'` 映射 `remote_status`、`remote_baud_rate`、`remote_generation`、`remote_role`、`remote_allow_loan` 与 `loan`。
- `commands/serial.rs` 中的 `open_serial_port` / `close_serial_port` / `send_serial_data` / `send_file` / `set_serial_params` / `set_flow_control` 均先由 `hypercom_protocol::PortRef::parse` 路由：`remote::<profileId>::<portId>` 转发至 `RemoteClientManager`（详见 [`collaboration.md`](collaboration.md)），本地端口走 `SerialManager`。
- Windows 的 `enumerate_system_ports` 委托 `ports_windows::enumerate`，以注册表值顺序作为默认添加顺序，不按 COM 编号排序，也不读取设备添加时间。只接受 `REG_SZ` / `REG_EXPAND_SZ` 且形如 `COM<数字>` 的值；重名（不区分大小写，如 `COM10` / `com10`）保留首次出现，避免把同一端口渲染成两个 dnd-kit 项。键不存在返回空列表；读取错误正常上报；元数据（厂商/产品）失败只记录告警，不改变端口成员与顺序。其他平台沿用 `serialport::available_ports()`。
- `mergePorts(incoming, existing, portOrder)` 独立合并运行态（status/alias/isHidden/groupId/连接参数/`protocolTemplateId`/`toolRunning`/`pluginToolRunning`/`loan`/`mode`/`displayView`/连接代次）。远端端口以最新枚举上报的 `status`/`baudRate`/`connectionGeneration`/`loan` 为准，保留本地 UI 元数据。会话默认 `portOrder='added'`，每次刷新按本次枚举排列，暂时缺失的活动端口放在末尾并保留原有宽限期；处于 `pluginToolRunning` 或持有 `loan` 的端口在借用期间（如烧录器重启枚举瞬断）也会保留。拖拽或端口号排序切到 `manual`，保留现有顺序并追加新端口；选择「按添加顺序排序」切回 `added` 并立即刷新。响应完成时读取最新排序意图，迟到响应不会覆盖用户刚选的规则。

### 热插拔语义

- fresh 枚举命中的端口保留 `connected`/`connecting`（真实会话），**不保留 `error`**——重置为 `disconnected`，否则本次 open 失败的状态被每次轮询永久重建，刷新按钮（与轮询同一条 `refreshPorts`→`mergePorts` 链）永远救不回。
- 从枚举消失的 `connected`/`connecting` 端口经 union-back 保留**最多 `MAX_MISSING_POLLS=3` 轮**（模块级 `ghostMissingPolls`），超限放弃——拔出后读线程可能永不发 `disconnected`（空闲），无上限保留会产生幽灵端口。
- 后端 `ports_real::open_blocking` stale 守卫交叉核对系统枚举（`system_port_present`）：设备已消失 → 回收幽灵句柄（停线程 + join ≤100ms）允许重插后直开；设备仍存在 → 才报 `already open`。

## 连接生命周期

### 打开（`open_serial_port`）

```
openPort(portId, baud)
  → useAppStore.updatePort(portId, { status: 'connected' })      // 乐观更新
  → serialService.openSerialPort({ port_id, baud_rate, data_bits, parity, stop_bits, handshake, dtr, rts })
    → invoke('open_serial_port')
      → SerialManager::open_port()：先 PortKind::of(port_id) 取类别
                          再 check_virtual_enabled(kind, simulate, gitbash_sim) 门控
        → ports_real::open() / ports_sim::open() / ports_tty::open()
        → serialport::new().open()、创建 mpsc channel 或 spawn pty
        → spawn 读线程（阻塞 read，100ms 读超时，见 transmission.md）
        → emit serial:status("connected")
```

- 打开时在 `ports_real::open` 内设置 DTR/RTS（clone 前，设备级共享），随后 `port.try_clone()`（Windows = DuplicateHandle）得写句柄、原句柄作读句柄——**不能对同一 COM 口二次 CreateFile**（crate 以 dwShareMode=0 打开）。
- `SerialPortHandle`：`read_port`（读线程独占，只锁读）/`write_port`（发送路径独占，只锁写）双 `Arc<Mutex<Box<dyn SerialPort>>>`；`set_params`/`set_flow_control` 改在写句柄上（DCB/COMMTIMEOUTS 设备级、两句柄共享）。
- **陈旧句柄守卫**：异常断线后陈旧句柄留在 `ports`，`open_port` 通过 live/session generation 与系统枚举交叉核对；旧会话只在身份仍匹配时回收，避免并发打开误删新会话。
- 每个成功打开会话分配单调 `connection_generation`，`serial:status` 事件携带该值。文件发送、读线程终态、TTY reader 和外部工具恢复都必须验证会话代次；旧 reader/旧工具不能覆盖新连接的 `connected` / `disconnected` / `error` 状态。普通发送（`send_serial_data`）与文件发送还接受前端观察到的 `expected_generation`，排队跨重连的旧发送在校验写句柄前被拒绝。
- `send_serial_data` 的真实串口和 GIT:BASH 写入都在全局 `SerialManager` 锁外执行：锁内只领取 session-bound 写租约，关闭在锁外等待租约/reader/child 收尾。TTY 写入检查 `running`，关闭会 detach 句柄后再 kill、drop master、join 和 reap。
- **发送异步化**：`send_serial_data` 是 async fn + `tokio::task::spawn_blocking`——原同步命令在事件循环主线程执行 write_all+flush+日志写，每次 TX 无条件卡顿 + tao `NewEvents`/`RedrawEventsCleared` 警告白屏。`AppState.serial_manager` 是 `Arc<Mutex<SerialManager>>`、`log_manager` 是 `Arc<LogManager>`（无外层 Mutex，写路径 `&self` + 内部细粒度锁），`spawn_blocking` 闭包克隆这两个 `Arc` 供 `'static` 使用。
- `openPort`/`closePort`/自动重连共用前端 per-port operation lane；迟到的 invoke 完成和 `serial:status` 事件按意图/代次丢弃，不再用旧结果覆盖手动关闭。手动打开另持有覆盖排队与 invoke 的租约：旧 reader 的终态不能取消尚未建立新会话的打开；租约期间重连提示先合并，待打开完成后仍断线才交给恢复流程。
- 关闭时由 `close_serial_port` 在全局 manager 锁外等待 reader、TTY child、真实写租约和关闭屏障；完成后清理已完成 barrier，避免按历史 portId 无限保留所有权记录。
- 正常退出先关闭新串口工作准入，取消文件/工具任务，锁外 join/reap 所有会话，再 flush 日志和电源抑制；重复 shutdown 幂等。
- 文件发送携带 `transfer_id`，每个传输绑定启动时的 connection generation；端口关闭/重开后剩余分块拒绝写入新会话，取消只作用于同一端口同一 transfer。
- `SerialManager` 的 SIM/GIT:BASH 能力在 teardown 前先关闭，随后锁外销毁句柄；关闭期间不能重新打开一个最终会脱离枚举的虚拟端口。

### 关闭

- 用户显式关闭经 `useSerialConnection.closePort(portId)`：先发布关闭意图、取消重连，再经同端口 operation lane 调 `close_serial_port`，完成后更新状态；日志 writer 跟随后端连接代次收尾，前端不再另调 `stopLogging` 镜像该生命周期。
- `close_serial_port` 在全局 manager 锁外等待读线程和已经取出的真实串口写入租约，待最后的写句柄释放后才返回；关闭期间同端口重开等待完成信号，不再与仍在飞的发送抢独占 COM 句柄。异步 join/等待由阻塞线程池承载，其他端口命令不被全局锁拖住。
- `attempt_reconnect` 在进入阻塞线程池前登记每端口意图令牌；用户关闭、显式打开或较新的重连会取消旧令牌。旧尝试在摘除句柄前与最终打开前都于 manager 锁内复查，锁外枚举/join 期间发生关闭也不能重新打开端口或发出新的 connected；旧任务结束不会删除较新的令牌。公开 invoke 参数不变。
- **标签页关闭 ≠ 端口关闭**：`Pane.cleanupClosedTab(tabId)` 先退休插件视图与时间组成员；serial 标签按 `tab.portId` detach TTY、关闭终端弹窗、释放 viewport 并 `discardTerminalQueue`，不把 workspace UUID 当端口 ID，也不调用 `pipeline.disconnect` 冒充断线。store 移除标签后 `releaseUnusedPortState(portId)` 仅在没有其他显示/行消费者时回收终端显示态、流量统计与 TX 历史；其他插件输入租约继续工作。串口连接与后端日志保持，重开原始终端从新的显示缓冲开始。批量关闭先用 `getClosingTabIds(tabId, scope)` 取 store 关闭动作的同一集合，再统一回收涉及的端口。

### 插件串口控制（`serial:control`）

- Worker 的 `serial.open({portId, params?})` / `serial.close({portId, expectedConnectionGeneration})` 经 `pluginHostApi.executeHostApi` → `serialPlugin.executePluginSerialOpen` / `executePluginSerialClose` → `serialConnectionRuntime`，与用户按钮和自动重连共用同一 per-port operation lane，而不是在桥上直接 invoke。插件打开不主动创建/激活串口标签、改变当前焦点或发送数据；成功连接仍正常进入接收、日志、流控和统计生命周期。用户按钮保留原有可视交互。
- `serial:control` 与 `serial:send` 独立；两者都受 manifest `serial.portWhitelist` 精确端口 ID 作用域约束（未声明不限、空数组全拒）。主窗 Worker 每次准入、入 lane 和交付前检查启用态、安装身份及实时授权。未知字段、非法枚举/数值被拒绝，不能通过 clamp 悄悄改成别的连接参数。
- 原生命令 `plugin_serial_open/close` 再校验主窗来源、`expectedGeneration` 安装 UUID、manifest/当前 `serial:control` 与白名单；打开时的共享关闭屏障、虚拟端口门控、锁外阻塞收尾及连接代次规则与宿主相同。已连接时返回 `already-open`，不重开或暗改现有连接参数。
- 关闭的 `expectedConnectionGeneration` 必须是非负安全整数，来自成功 `serial.open` 的 `connectionGeneration` 或权威 `ports.status/list` 摘要。旧代次关闭不能误关用户或其他插件重开的新连接；匹配但已经关闭时返回 `already-closed`。它不是端口所有权令牌：授权插件可关闭白名单内由用户或其他插件打开、且代次仍匹配的端口。关闭不等于关闭标签。
- `ports.list/status` 分别走 `plugin_serial_list/status` 读取 native 权威摘要，含 `connectionGeneration`，只要求主窗、启用态及安装 UUID，不额外要求控制权限。status 对未知且从未成功打开的端口返回 null；已消失但有历史连接代次的端口可返回 disconnected 摘要。连接状态和代次始终以 native 为准；仅 `mode` 是宿主 UI metadata，已有端口时保留用户的 TRX/TTY 显示模式（真实端口也可使用 TTY），缺失时回退 native 类别默认值。查询失败明确 reject，不退回过期 store 连接缓存。
- open/close 没有通用 RPC 隐式截止，真实 native 失败必须 reject；不能把过期意图、撤权或串口错误伪装为成功。撤权/禁用/替换阻止尚未执行的旧请求，迟到回执不交付；不承诺回滚已完成的物理打开/关闭副作用。

### 自动重连预算与诊断

- `serialConnectionRuntime.runReconnectLoop` 每端口只运行一个恢复循环，每轮使用启动时的 `maxRetries` 预算，仅实际发起 `attemptReconnect` 时计数；入 lane 前已失效而未执行的排队操作不扣次数，但仍退避避免空转。首次立即尝试，失败或本次会话在 invoke 返回前已经终止时，继续剩余预算；轮间等待为 1s、2s、4s，之后封顶 5s。活动期间重复 hint 不开启新循环或重置次数。
- `serial:status error/disconnected` 只使单次连接完成结果失效，不等同用户取消恢复。真实串口先发 connected 再放行 reader，reader 可在 invoke 返回之前再次断线；该时序仍由当前循环恢复，不能因 hint 已合并而提前退出。
- 手动 `openPort` / `closePort` 立即撤销旧恢复循环和退避计时器；每次 await 后与入 lane 前验证循环令牌所有权，旧循环收尾不能删除新循环。关闭意图、禁用自动重连或工具接管均阻止后续尝试。
- 次数用尽后结束本轮恢复并保留耗尽标记，避免最后一个 reader 的迟到 hint 重置预算；只有新手动打开/关闭意图或被接受的新 connected 事件清除该标记。不驻留后台等待设备重现，单纯端口列表轮询不会重新发起恢复。退避在前端 `setTimeout` 执行，实际间隔还受调用耗时和 WebView/系统调度影响，不是固定墙钟期限。
- 前端诊断日志 `[serial-reconnect]` 记录 loopId、实际尝试次数/预算、下一次等待和退出原因（succeeded / exhausted / cancelled）。后端真实打开错误标注 native open、DTR/RTS、句柄复制/继承设置阶段，同时保留底层 OS 错误文本；`Auto-reconnect failed` 仍代表单次命令失败，而非整轮预算耗尽。

## 参数与流控

- `set_serial_params` / `set_flow_control`：更新 DCB（波特率/数据位/校验/停止位）与流控（handshake/DTR/RTS）。
- `set_params` 的 `data_bits` 走 `u8` 直传（命令层去掉 `to_string()` 往返）。
- 参数预设（`portPresets`）是 config 实体，由设置页管理、ParamsSection 下拉使用（见 config.md）。

## 读写句柄分离与发送期限

发送和接收使用独立句柄与锁，避免发送阻塞影响读线程。发送路径不调用无界 `flush()`，改用带总期限的写入。当前实现：`SerialPortHandle` try_clone 拆 read/write 双句柄；读线程只锁读、发送只锁写；热路径去 flush + `write_all_with_deadline` 总写期限（`WRITE_TOTAL_DEADLINE` 2s，Ok(0) 立即报错、TimedOut 与 Interrupted 都重试至总期限）。发送改**两段式**：全局锁内 `get_write_handle` 查找并取得写租约 → 释放全局锁 → 锁外只持 per-port 写锁写；关闭先从注册表摘除端口、停止读线程，再锁外等待所有已取得的写租约完成并释放写句柄。端口列表轮询/其它端口命令不被 TX 阻塞拖死；当前端口快速关闭/重开不会冲撞仍被 TX 占用的独占句柄。

## 虚拟端口（SIM:Loopback）

- `enable_simulation` / `disable_simulation`（`commands/simulation.rs`）创建虚拟串口，flask 图标在侧边栏工具栏（`useSimulation` hook）。
- **能力门控（仅 debug 构建可用）**：前端 `DEV_FEATURES_ENABLED = import.meta.env.DEV`（`utils/devMode.ts`）隐藏全部 SIM UI 并在 hook 内兜底 no-op；后端命令入口由 `commands/system_cmds.rs` 的 **`dev_only(capability)`** 守卫拒绝 release 构建——**`dev_only()` / `is_debug_build()` 是构建期能力门控的唯一实现**，命令体只有一份实现，不得再写 `#[cfg(debug_assertions)]` 双主体。端口层另有第二道门 `check_virtual_enabled`（见「模块布局与端口类别分派」）；仅 `npm run tauri dev` 可用。
- 开启模拟模式后同时枚举 `SIM:Loopback` 与 `SIM:Loopback2`，各自拥有独立连接代次、消息队列、输出频率与心跳序号；单路停止输出或断开不影响另一路。关闭模拟模式仍统一关闭并移除全部 SIM 会话。
- **周期输出频率命令**：向任一路模拟串口发送**文本模式纯数字**（trim 后为数字，如 `100`）即把周期输出频率切到每秒 N 次（0 = 停止；上限 `MAX_SIM_RATE = 10000`，超限 clamp），命令本身不回显——输出为 `[SIM] Heartbeat #<seq>` 序号行，积分器补发保证平均频率精确（`sim_due_lines` 纯函数，100ms 循环节拍不限制高频）。HEX 模式/非数字 TX 保持原回显。默认 2/s。
- GIT:BASH 读线程在 EOF/错误/正常停止后先把 `running` 置 false，再发 disconnected；bash 自行 `exit` 后可以重新打开，不会把已退出会话误判为存活句柄。

## 外部工具（flasher）

- `run_port_tool` / `kill_port_tool`（`commands/serial.rs`）+ `useToolOutput` hook + ToolSettings 页。
- close→spawn→stream→reopen 闭环；配置在设置弹窗「外部工具」页；同一端口通过 owner token 单飞，旧调用不能替换或移除新调用的 child。
- `commands/serial.rs` 的 `render_port_tool_command` 和 `src/services/tool.ts` 的 `previewPortToolCommand` 使用相同的 `{port}` 规则：`COM`（不区分大小写）后紧跟纯数字时只取数字，否则保留端口名。替换只影响命令文本，不影响配置匹配、串口身份或恢复。
- `stream_tool_output` 对 stdout/stderr 保持短行与空行语义，超长无换行输出以最多 16 KiB 原始字节分段发 `tool:output`；跨块 UTF-8/CRLF 尾部留至下一段，非法 UTF-8 仍用 lossy 解码。共用 256 项有界通道，避免单行缓冲无限增长；这是后端读取队列边界，不是 Tauri/WebView 事件队列的总内存保证。
- 工具 reader、子进程和串口恢复共享同一 owner；工具退出/恢复完成后才发 `tool:exit`，程序性关闭不触发错误的用户回贴。Windows 克隆句柄不继承到工具；Unix/Windows 进程树终止与 reader 收尾必须纳入 owner teardown。
- `run_port_tool` 在全局串口锁外等待读线程和写租约；真实串口的 Windows 写克隆句柄必须清除 `HANDLE_FLAG_INHERIT`，否则并行启动的兄弟工具可能继承尚未关闭的 COM 句柄，导致 HyperCom 关闭后仍由子进程占有端口。写租约在释放实际 Arc 句柄后才通知关闭完成。正常工具退出立即重开串口。工作目录错误、进程启动失败等「已关串口、工具未启动」路径也按原连接参数尝试重开，并保留原工具错误（如恢复再失败则一并报告）；工具接管期间的预期 disconnected 不触发掉线横幅。正常退出后重开失败仍发 `serial:status error`。
- 插件流式工具可通过 `shell.start` 的 `serialLoan` 选项临时独占一个宿主串口，同时要求 `serial:control` 和 `shell:execute`；插件亦可通过 `plugin.serial.loan`（`PortLeaseRegistry`）显式借用/续期/归还本地非 TTY 串口（详见 [`plugins.md`](plugins.md) 与 [`collaboration.md`](collaboration.md)）。原生预留、关闭屏障和任务收尾不依赖 Worker 存活；只恢复借出前实际连着且未被新意图取代的会话，`task.wait()` 将进程结果与 `serialRecovery` 分开报告。详见[插件接口](../plugin-development.md#将一个串口临时借给工具)。
- 分组整组执行：`usePortToolActions.runToolForGroup` + `GroupToolDialog`——严格配置判定=配置存在+portId 匹配+`command.trim() !== ''`；`utils/groupTool.ts` `partitionGroupPorts` 纯函数；**`Promise.all` 并行**运行已配置端口（跳过运行中端口，单端口失败不中断整组）。
- 标签页菜单与侧边栏同源（`usePortToolActions`），文案复用 `sidebar.port.contextMenu.*` key。

## 端口排序与分组

- **排序一次性动作**：`sortPortsByNumber()`（重排 ports + 各分组 portIds，自然序）；Sidebar **无持久 sortMode 开关**，拖拽/分组始终可用。`naturalCompare`（`utils/portSort.ts`）数字段按数值比较（COM1<COM2<COM12）。组内顺序随 `save_port_groups` 持久化、未分组顺序不保存。
- **添加顺序为默认**：「按添加顺序排序」与「按端口号排序」同级，当前添加顺序项高亮；选择后重新枚举，并在后续轮询中持续跟随。排序意图仅存在本次会话，不新增配置字段，重启回到添加顺序；分组成员及隐藏状态不受排序切换影响。
- **分组控制**：按端口分组态动态渲染右键菜单项——未分组且有组→逐组「移入分组『{{name}}』」；未分组无组→「新建分组并移入」；已在组里→「移出分组」。i18n keys `sidebar.port.contextMenu.{removeFromGroup,addToGroup,createGroupWithPort}`。
- 分组是第 7 类 config 实体（`PortGroupEntry`），启动经 `get_config` 恢复并回填 `ports.groupId`；变更 500ms 防抖自动保存（无手动「保存布局」按钮）。

## 单元测试纪律（`serial/`）

- 测试用**显式导入**（`use super::{...}` 指名符号），绝不 `use super::*`：glob 会把 `serialport` FFI 拖进测试二进制，Windows `cargo test` harness 因缺应用清单而 `0xc0000139` 加载失败。
- 纯函数测试（`PortKind::of`、`check_virtual_enabled`、hex 解析、`build_tx_bytes` 各分支、`write_all_with_deadline` 的 std mock writer）在 Windows 运行；引用 `serialport` 类型 / `SerialManager` 的测试标 `#[cfg(not(target_os = "windows"))]`，在 Linux/macOS CI 运行。
- `build_tx_bytes` 是「入参 → 写入字节」的唯一实现，`send_data` 与 TX 日志同走它；`TxOutcome::bytes` 是**实际上线字节**的唯一来源——TTY 行结束符归一、SIM 频率命令被吞、行结束符追加都只发生一次，TX 日志与前端字节数不再按入参重算（否则会出现「日志记 7 字节、线上 6 字节」这类不一致）。`emit_rx_event` 只取一次 `now()`，格式化串与毫秒同源。

## 数据流

连接 / 端口列表刷新两条数据流见 [`transmission.md`](transmission.md) 的连接与端口轮询章节；字节收发完整链路亦在 transmission.md。
