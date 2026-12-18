/**
 * HyperCom 串口调试工具 - 全局类型定义
 * 涵盖串口、配置、日志、UI状态等所有核心数据结构
 */
import type { PluginViewDeclaration, PluginViewPreference } from './pluginViews';
export * from './pluginViews';


// ==================== 串口相关 ====================

/** 串口连接状态 */
export type PortStatus = 'disconnected' | 'connecting' | 'error' | 'connected';

/** 端口工作模式：trx=传统收发 | tty=终端模式（issue #11） */
export type PortMode = 'trx' | 'tty';

/** 发布通道（issue #12）：stable=正式版 | preview=预览版 */
export type ReleaseChannel = 'stable' | 'preview';

/** 串口类型 */
export type PortType = 'real' | 'virtual' | 'sim' | 'remote';

/** 远程访问权限角色 */
export type RemoteRole = 'observe' | 'write' | 'control';

/** 串口借用租约信息（CLI / Agent / 远端协作） */
export interface PortLoanInfo {
  leaseId: string;
  holder: string;
  reason?: string;
  acquiredAtMs: number;
  expiresAtMs?: number;
  autoReopen: boolean;
  connectionBound: boolean;
}

/** 串口数据结构 */
export interface SerialPort {
  id: string;              // 唯一标识，如 "COM3" 或 "remote::<profileId>::<portId>"
  name: string;            // 显示名称
  alias?: string;          // 用户备注名
  status: PortStatus;
  type: PortType;
  isHidden: boolean;       // 是否被隐藏
  groupId?: string;        // 所属分组ID
  // 连接参数（连接后有效）
  baudRate?: number;
  dataBits?: DataBits;
  parity?: Parity;
  stopBits?: StopBits;
  handshake?: Handshake;
  // 协议解析绑定（可选，绑定后接收数据按协议模板解析字段着色）
  protocolTemplateId?: string;
  // 外部工具是否正在运行（运行期间串口关闭，工具输出显示在终端）
  toolRunning?: boolean;
  /** A plugin-owned native tool holds the port; not a legacy killPortTool target. */
  pluginToolRunning?: boolean;
  // 端口工作模式：trx=传统收发 | tty=终端模式（issue #11）
  mode?: PortMode;
  displayView?: PluginViewPreference | null;
  /** Backend connection identity from the last connected status event. */
  connectionGeneration?: number;
  /** USB metadata from the backend `PortInfo` (absent for non-USB ports). */
  manufacturer?: string;
  product?: string;
  /** 远程宿主及借用租约元数据（仅远程端口 / 借用态存在） */
  hostId?: string;
  hostLabel?: string;
  remotePortId?: string;
  remoteRole?: RemoteRole;
  remoteAllowLoan?: boolean;
  loan?: PortLoanInfo;
}

/** 数据位 */
export type DataBits = 5 | 6 | 7 | 8;

/** 校验位（S-A2 后与后端一致：`parse_parity` 对未知值直接报错，serialport 也只支持这三种） */
export type Parity = 'None' | 'Even' | 'Odd';

/** 停止位（S-A2 后与后端一致：serialport 只支持 One/Two） */
export type StopBits = 'One' | 'Two';

/** 握手协议 */
export type Handshake = 'None' | 'XonXoff' | 'RequestToSend' | 'RequestToSendXonXoff';

/** 换行方式 */
export type LineEnding = '\\r\\n' | '\\r' | '\\n' | 'None';

/** 编码格式 */
export type Encoding = 'ASCII' | 'UTF-8' | 'GBK' | 'ISO-8859-1';

/** 显示格式 */
export type DisplayFormat = 'string' | 'hex' | 'binary';

/** 时间戳格式 */
export type TimestampFormat = 'absolute' | 'relative' | 'uptime';

// ==================== 分组相关 ====================

/** 串口分组 */
export interface PortGroup {
  id: string;
  name: string;
  isExpanded: boolean;
  portIds: string[];       // 组内串口ID列表
  order: number;           // 排序权重
}

// ==================== 标签页相关 ====================

interface WorkspaceTabItem {
  id: string;
  title: string;
  isPinned: boolean;
  splitPaneId: string;
}

export interface SerialTabItem extends WorkspaceTabItem {
  kind: 'serial';
  portId: string;
  poppedOut?: boolean;
}

export interface PluginTabItem extends WorkspaceTabItem {
  kind: 'plugin';
  pluginId: string;
  installGeneration: string;
  viewId: string;
  boundPortId: string | null;
  instanceKey: string;
  restoreOnStartup: boolean;
  remoteProfileId?: string;
  remoteHostLabel?: string;
  remotePluginName?: string;
}

export interface ReplayTabItem extends WorkspaceTabItem { kind: 'replay'; sessionId: string; trackId: string }
export type TabItem = SerialTabItem | PluginTabItem | ReplayTabItem;

/** 分屏方向 */
export type SplitDirection = 'horizontal' | 'vertical';

/** 分屏叶子节点（承载标签页） */
export interface LeafPane {
  id: string;
  type: 'leaf';
  tabIds: string[];
  size: number;            // 在父分支子节点中的相对占比 (0-1)
}

/** 分屏分支节点（包含子节点，可嵌套） */
export interface BranchPane {
  id: string;
  type: 'branch';
  direction: SplitDirection;
  children: PaneNode[];
  size: number;            // 在父分支子节点中的相对占比 (0-1)
}

/** 分屏树节点（叶子或分支的联合类型） */
export type PaneNode = LeafPane | BranchPane;

// ==================== 终端内容相关 ====================

/** 协议解析字段标注（运行时生成，不持久化） */
export interface ParsedField {
  name: string;            // 字段名: "Header" | "Length" | "Payload" | "Checksum" | "Footer"
  byteStart: number;       // 在行 rawData 中的起始字节偏移
  byteEnd: number;         // 结束字节偏移（不含）
  color: string;           // 字段着色 (hex color)
}

/** 单行终端数据（方案B：行流存储层重构，issue #14） */
export interface TerminalLine {
  timestamp: number;       // 时间戳
  /** 行方向：RX=接收 / TX=发送回显 / TOOL=外部工具输出 / NOTE=插件旁注行
   *   （issue #17：插件 terminal.append 写旁注，非 TX——不进流量统计/历史）。 */
  direction: 'RX' | 'TX' | 'TOOL' | 'NOTE';
  /** 文本内容（TX/TOOL/回放行）。RX 行**省略**——由 `getLineText` 按
   *   rawData + 当前编码惰性解码（省内存：不再冗余存一份解码字符串）。 */
  content?: string;
  /** 原始字节（RX 行必填；HEX 显示 / 编码切换重解码 / 协议解析字段着色）。
   *   issue #6-2：由 number[] 改为 Uint8Array——内存 8 倍削减（number[] 每
   *   元素占 8B 装箱/指针 vs 每字节 1B）。 */
  rawData?: Uint8Array;
  isHex: boolean;          // 是否为HEX显示
  parsedFields?: ParsedField[]; // 协议解析字段标注（存在时按字段着色渲染）
  toolStream?: 'stdout' | 'stderr'; // TOOL 方向行的来源流
}

/** 终端视图状态（方案B：行缓冲移入 TerminalViewportManager 环形缓冲区，issue #14） */
export interface TerminalState {
  scrollLocked: boolean;   // 是否滚动锁定
  showTimestamp: boolean;
  displayFormat: DisplayFormat;
  encoding: Encoding;
  /** Opt-in ASCII-log heuristic; hides noisy RX rows in text view only. */
  hideAsciiNoise?: boolean;
  /** Optional display-only soft wrap; effective in text mode, never changes records. */
  wordWrap?: boolean;
  connectedAt: number | null; // 端口连接成功时间戳 (ms)
}

// ==================== 高亮规则相关 ====================

/** 单条高亮规则 */
export interface HighlightRule {
  id: string;
  name: string;
  pattern: string;         // 正则或关键词
  isRegex: boolean;
  color?: string;          // 颜色 (hex)
  bold?: boolean;
  italic?: boolean;
}

/** 高亮规则集 */
export interface HighlightRuleSet {
  id: string;
  name: string;
  rules: HighlightRule[];
  isEnabled: boolean;
}

// ==================== 发送命令相关 ====================

/**
 * 命令列表里的动作类型：缺省（旧数据）与 `'send'` 都是发送数据；`'setParams'`
 * 是修改本机串口参数。
 *
 * 刻意**没有**独立的「等待」动作：等待时长是每一步自带的 `delay`（见下），
 * 与「执行后多久做下一步」是同一件事——再单独立一种行类型会让同一语义有两个表达。
 */
export type CommandStepKind = 'send' | 'setParams';

/** Command-step wire shape keeps legacy send fields for backwards-compatible loading. */
export interface SendCommand {
  kind?: CommandStepKind;
  /** `setParams` 动作的本机波特率（MVP 只开放这一个参数）。 */
  baudRate?: number;
  id: string;
  name: string;
  order: number;           // 执行顺序
  /**
   * 本步骤执行后、同轮下一步之前的间隔 (ms)。
   *
   * 对**任何**动作类型（发送 / 改参）都生效；本轮最后一步之后改用集合级
   * `loopDelay`（轮间间隔），因为轮边界属于「轮与轮之间」而不是「步骤之间」。
   */
  delay: number;
  type: 'string' | 'hex';
  content: string;
  appendLineEnding: LineEnding;
}

/** 发送命令规则集 */
export interface SendCommandSet {
  /** Omitted for legacy sets; enhanced sets keep version 2 even if steps are later removed. */
  schemaVersion?: 2;
  id: string;
  name: string;
  commands: SendCommand[];
  isLoop: boolean;         // 是否循环发送
  loopDelay: number;       // 轮间间隔 (ms)
  repeatCount: number;     // 重复轮数: 0 = 跟随 isLoop, >0 = 发送 N 轮后停止
}

/** 发送历史条目 — 仅内存态（不持久化，关应用即清空），按端口隔离 */
export interface SendHistoryEntry {
  content: string;
  format: 'hex' | 'string';
  lineEnding: LineEnding;
}

/** 外部工具配置：端口号 → 命令行工具的映射（config.json 持久化，不依赖串口存在） */
export interface PortToolConfig {
  id: string;
  name: string;            // 配置名称，如 "STM32 烧录"
  portId: string;          // 端口号，如 "COM5"
  command: string;         // 命令模板，{port} 运行时替换
  workdir: string;         // 工作目录（可选，空串表示默认）
}

/** 串口参数预设（config.json 持久化） */
export interface PortPreset {
  id: string;
  name: string;
  baudRate: number;
  dataBits: number;
  parity: string;
  stopBits: string;
  handshake: string;
  dtr: boolean;
  rts: boolean;
}

// ==================== 协议解析相关 ====================

/** 校验和算法 */
export type ChecksumAlgorithm = 'none' | 'sum8' | 'xor' | 'crc8';

/** 长度字段字节序 */
export type LengthEndian = 'little' | 'big';

/** 协议解析模板（定义帧结构，用于自动解析接收到的串口数据） */
export interface ProtocolTemplate {
  id: string;
  name: string;
  isEnabled: boolean;
  // 帧结构定义
  headerBytes: string;           // 帧头 hex 字符串，如 "AA BB"（空 = 无帧头，从字节 0 开始解析）
  lengthFieldOffset: number;     // 长度字段在帧中的字节偏移（从帧起始计）
  lengthFieldSize: 1 | 2;        // 长度字段字节数
  lengthEndian: LengthEndian;    // 长度字段字节序
  lengthAdjust: number;          // 长度修正值: 实际负载长度 = 原始长度值 - lengthAdjust
  checksumAlgorithm: ChecksumAlgorithm; // 校验和算法
  checksumOffset: number;        // 校验和位置偏移（0 = 自动，置于帧尾之前）
  footerBytes: string;           // 帧尾 hex 字符串，如 "0D 0A"（空 = 无帧尾）
  // 各结构字段着色
  colorHeader: string;
  colorLength: string;
  colorPayload: string;
  colorChecksum: string;
  colorFooter: string;
}

// ==================== 配置相关 ====================

/** 应用程序全局配置 */
export interface AppConfig {
  /** Backend config.json revision; absent only from legacy/hand-built frontend snapshots. */
  revision?: number;
  // 通用设置
  closeBehavior: 'minimize' | 'exit';
  /** 每端口终端最大显示行数，超限逐行覆盖最旧（issue #16 改版，默认 100000） */
  maxDisplayLines: number;
  language: 'zh-CN' | 'en-US';
  theme: 'light' | 'dark' | 'system';
  preventScreenOff: boolean;
  preventSleep: boolean;

  // 自动重连设置
  autoReconnect: boolean;
  maxRetries: number;

  // 字体设置
  terminalFont: string;
  terminalFontSize: number;
  uiFont: string;
  uiFontSize: number;
  uiScalePercent: number;

  // 背景图设置（自定义背景图片，issue #13）：全应用毛玻璃——启用后各面板表面
  // 变为半透明，露出全局背景图（不透明度/模糊度可调）。
  backgroundImage: string;          // 图片绝对路径，'' = 未设置
  backgroundImageEnabled: boolean;  // 是否启用背景图（触发毛玻璃）
  backgroundImageOpacity: number;   // 不透明度 0–100（%）
  backgroundImageBlur: number;      // 模糊度 0–64（px）
  
  // 串口默认设置
  defaultBaudRates: number[];
  defaultLineEnding: LineEnding;
  sendPrefix: string;      // 发送提示前缀，默认空（issue #7-3：终端已有 TX/RX 方向标识）
  showPortType: boolean;   // 显示串口类型
  sendOnEnter: boolean;     // 聚焦发送框时 Enter 是否直接发送
  clearSendInputAfterSend: boolean; // 点击发送后是否清空输入框（issue #13，默认保留）
  quickSendInlineCount: number; // 快捷发送内联条显示条数（0 = 隐藏内联条，纯弹出窗模式）
  ignoreEmptyChars: boolean; // 是否忽略仅空白的接收字符
  fileSendChunkSize: number; // 文件分块发送字节大小
  fileSendDelayMs: number;   // 文件分块发送间隔 (ms)
  flowPulseMs: number;       // DTR/RTS 脉冲持续时间 (ms)
  ttyScrollback: number;     // TTY 终端回滚缓冲行数

  // 时间戳设置
  timestampMode: 'perLine' | 'perRound';
  timestampFormat: TimestampFormat;
  
  // 日志设置
  autoSaveLog: boolean;
  logDirectory: string;
  logFilenameFormat: string;  // 默认 "[com]-[datetime]"
  logFormat: DisplayFormat;
  logEncoding: Encoding;
  logSplitEnabled: boolean;
  logSplitSizeMb: number;
  logIncludeTimestamp: boolean; // 日志行前缀是否包含时间戳（issue #3-4）
  logIncludeDirection: boolean; // 日志行前缀是否包含 RX/TX 方向标记（issue #3-4）
  logSubdirMode: LogSubdirMode; // 日志子目录策略：none | date | port（issue #5-10，默认 date）
  logNewFilePerSession: boolean; // 每次打开串口新建日志文件（不续写已有文件）
  
  // 会话恢复
  restoreSession: boolean;   // 启动时是否恢复上次会话

  // 诊断日志
  diagLogEnabled: boolean; // 是否启用应用自身维测日志（前后端统一落盘；wire 名为 diagLogEnabled，issue #5-2 对齐）

  // 自动更新（issue #12）
  updateCheckMode: UpdateCheckMode; // 自动检查更新模式：none | stable | preview

  // 插件代理（issue #17）：宿主显式给插件出站配置的 HTTP 代理。
  // 缺省空串 + 关闭：插件出站继承系统代理；开启且非空时用该代理覆盖系统代理。
  pluginProxy: string;          // http://[user:pass@]host:port，''=不覆盖
  pluginProxyEnabled: boolean;  // 是否启用插件代理
  /** URL of the plugin marketplace index; saved with ordinary settings. */
  pluginMarketplaceUrl: string;
  /** Active plugin-contributed theme ID (null = host default). */
  pluginThemeId?: string | null;
  pluginThemeGeneration?: string | null;
  /** Remembered plugin view preference for the right dock panel. */
  rightDockView?: PluginViewPreference | null;
  /** Remembered plugin view preference taking over the quick-send popout window. */
  quickSendView?: PluginViewPreference | null;

  // 设置实体（全部存入 config.json）
  sendCommandSets: SendCommandSet[];
  highlightRuleSets: HighlightRuleSet[];
  protocolTemplates: ProtocolTemplate[];
  triggerRules: TriggerRule[];
  portPresets: PortPreset[];
  portToolConfigs: PortToolConfig[];
  portGroups: PortGroup[];   // 串口分组布局（issue #2-3 起 config.json 持久化 + 自动保存）
  portMeta: PortMetaEntry[]; // 串口备注名/隐藏状态（issue #4-9 起 config.json 持久化 + 自动保存）
  /** 插件状态实体（issue #17 第 9 类）：仅状态（enabled/授予权限），KV 不落 config。 */
  pluginConfigs: PluginConfigEntry[];
}

/** 日志保存的子目录策略（issue #5-10）。 */
export type LogSubdirMode = 'none' | 'date' | 'port';

/** 自动检查更新模式（issue #12）：none=不检查，stable=定期到正式版，preview=定期到 preview 版。 */
export type UpdateCheckMode = 'none' | 'stable' | 'preview';

/** 更新检查返回（Rust `UpdatePayload`，camelCase wire 对齐）。 */
export interface UpdatePayload {
  version: string;
  currentVersion: string;
  /** unix 秒（RFC3339 pub_date 转来，前端本地化展示） */
  date: number | null;
  /** 更新日志（latest.json 的 notes 字段） */
  notes: string | null;
  /** 本次检查的通道：stable | preview */
  channel: ReleaseChannel;
}

/** `update:progress` 事件载荷（Rust `UpdateProgressPayload`）。 */
export interface UpdateProgressPayload {
  /** Cumulative downloaded bytes, not the latest chunk size. */
  downloaded: number;
  total: number | null;
  phase: 'download' | 'install';
}

/** 快捷发送面板参数，按弹窗 localStorage 持久化；顺序运行另冻结目标端口。 */
export interface TextSendConfig {
  portId: string;          // 目标串口（空 = 跟随主窗活动标签）
  lineEnding: LineEnding;
  isHex: boolean;
  sendIntervalMs: number;  // 行间发送间隔
  roundIntervalMs: number; // 轮次间循环间隔
}

// ==================== 串口元数据相关 ====================

/** 串口元数据（备注名 / 隐藏状态 / 工作模式，随 config.json 持久化，issue #4-9；模式字段 issue #11） */
export interface PortMetaEntry {
  portId: string;
  alias?: string;
  isHidden: boolean;
  mode?: PortMode;
  displayView?: PluginViewPreference | null;
}

// ==================== 系统状态相关 ====================

/** 系统资源状态 */
export interface SystemStatus {
  status: string;          // 运行状态文本
  memoryUsedMb: number;
  cpuUsage: number;        // CPU占用率 (%)
}

/** 串口流量统计 */
export interface TrafficStats {
  portId: string;
  txTotal: number;         // 发送总字节
  rxTotal: number;         // 接收总字节
}

// ==================== UI 状态相关 ====================

/** 应用全局UI状态 */
export interface UIState {
  isConfigOpen: boolean;   // 配置弹窗是否打开
  configActiveTab: string; // 配置弹窗当前激活的Tab
  sidebarWidth: number;    // 左侧边栏宽度 (px)
  rightDockWidth: number;  // 右侧插件停靠栏宽度 (px)
  rightDockOpen: boolean;  // 右侧插件停靠栏是否展开
  operationPanelHeight: number; // 操作区高度 (px)
  isOperationPanelCollapsed: boolean;
  isHotkeyHelpOpen: boolean; // 快捷键帮助弹窗是否打开
  isAboutOpen: boolean;    // 关于对话框是否打开
  isHelpOpen: boolean;     // UserWiki 帮助窗口是否已请求打开
  helpArticleId: string | null; // 最近一次请求打开的帮助文章
  sidebarCollapsed: boolean; // 左侧边栏是否折叠（仅本次会话有效，不进入重启快照）
  // 更新弹窗（issue #12）：isUpdateOpen + 待展示的更新载荷（null = 仅提示无更新）
  isUpdateOpen: boolean;
  updateCandidate: UpdatePayload | null;
  isUpdateInstalling: boolean;
  // config.json 加载完成信号（issue #12 复审）：useConfigPersistence.loadConfig
  // 结束（成功/失败同）置 true；useAutoUpdate 等它就绪再评估，替代 3s 启发式窗口。
  configReady: boolean;
}

// ==================== 条件触发相关 ====================

/** 条件触发器匹配方式 */
export type TriggerMatchType = 'contains' | 'exact' | 'regex' | 'hex';

/** 条件触发器动作类型 */
export type TriggerActionType = 'alert' | 'respond';

/** 条件触发规则 */
export interface TriggerRule {
  id: string;
  name: string;
  pattern: string;
  isRegex: boolean;
  matchType: TriggerMatchType;
  actionType: TriggerActionType;
  actionContent: string;
  actionIsHex: boolean;
  isEnabled: boolean;
  /** 仅对该串口生效；空/缺省/null = 全部端口（issue #3-1）。Rust Option<String> 读取时 None 以 null 出线。 */
  portId?: string | null;
}

// ==================== 插件相关（issue #17）====================

/** 插件声明的 Control/MCP 工具（与后端 PluginToolDecl 对齐）。 */
export interface PluginToolDecl {
  name: string;
  description: string;
  access?: 'observe' | 'write' | 'control';
  mode?: 'sync' | 'job';
  portScoped?: boolean;
  acceptsArtifacts?: boolean;
  inputSchema?: Record<string, unknown>;
}

/** 插件在状态栏声明的静态/可更新状态项（与后端 UiStatusItem 对齐）。 */
export interface PluginUiStatusItem {
  id: string;
  text: string;
  tooltip?: string | null;
  icon?: string | null;
  color?: string | null;
  alignment?: 'left' | 'right' | null;
  priority?: number;
  clickable?: boolean;
}

/** 插件贡献的安全设计 token 主题（与后端 UiTheme 对齐）。 */
export interface PluginUiTheme {
  id: string;
  name: string;
  base: 'dark' | 'light';
  tokens: Record<string, string>;
}

/** 插件 manifest 的 wire 视图（与后端 PluginManifestView 对齐）。 */
export interface PluginManifestView {
  id: string;
  name: string;
  version: string;
  description: string;
  apiVersion: string;
  /** Absent/empty means no Worker; only trusted-web `input: none` views may then exist. */
  entry?: string;
  permissions: string[];
  requires?: string[];
  hostKind?: 'workbench' | 'host' | 'both';
  tools?: PluginToolDecl[];
  http?: { urlWhitelist: string[] } | null;
  /** Reserved compatibility metadata; shell.execute is controlled only by its grant. */
  shell?: { executableWhitelist: string[] } | null;
  /** serial.open/close/send 的精确端口作用域：非空=仅白名单；空数组=全拒；未声明=不限。 */
  serial?: { portWhitelist: string[] } | null;
  ui?: {
    buttons: { id: string; label: string; icon?: string | null; target?: string | null }[];
    menuItems: { id: string; label: string; target?: string | null }[];
    views?: PluginViewDeclaration[];
    statusItems?: PluginUiStatusItem[];
    themes?: PluginUiTheme[];
  } | null;
}

/** 单插件完整视图（后端 PluginView，camelCase wire 对齐）。
 *  manifest 损坏时（manifest_error 非空）仍列出，前端显示「校验失败」。 */
export interface PluginView {
  id: string;
  dir: string;
  enabled: boolean;
  trustedWebGranted?: boolean;
  grantedPermissions: string[];
  declaredPermissions: string[];
  knownPermissions: string[];
  manifest: PluginManifestView | null;
  manifestError: string | null;
  installedAt: number | null;
  /** Identity of the installed code reviewed by the user; changes on every install. */
  installGeneration: string;
  /** Installation provenance, when available. */
  source?: 'dir' | 'zip' | 'marketplace' | string | null;
  /** Marketplace archive URL, when installed from a marketplace. */
  updateUrl?: string | null;
}

/** Authoritative plugin state, ordered by the backend configuration revision. */
export interface PluginStateSnapshot {
  revision: number;
  pluginConfigs: PluginConfigEntry[];
}

/** Index returned by the configured plugin marketplace source. */
export interface MarketplaceIndex {
  schemaVersion: number;
  /** Marketplace metadata URLs/identifiers published by the source. */
  plugins: string[];
}

/** Metadata document shape used by marketplace entries. */
export interface MarketplacePluginMetadata {
  schemaVersion: number;
  manifest: PluginManifestView;
  downloadUrl: string;
  homepage?: string | null;
  releaseNotes?: string | null;
}

/** Update information returned by check_plugin_updates. */
export interface MarketplaceUpdate {
  id: string;
  currentVersion?: string | null;
  latestVersion: string;
  /** Whether the backend considers this entry newer than the installed version. */
  updateAvailable: boolean;
  /** URL of the metadata document passed as `metadataUrl` to install. */
  descriptionUrl: string;
  downloadUrl: string;
  manifest: PluginManifestView;
  releaseNotes?: string | null;
  homepage?: string | null;
}

/** list_plugins adds scanned manifests to the same ordered state snapshot. */
export interface PluginListResponse extends PluginStateSnapshot {
  plugins: PluginView[];
}

/** Lossless whole-file export payload; text is UTF-8, binary accepts zero bytes. */
export type PluginFileContent =
  | { content: string; bytes?: never }
  | { bytes: Uint8Array | ArrayBuffer; content?: never };

/** Save As hints only: no absolute destination or reusable directory authority. */
export interface PluginSaveFileOptions {
  title?: string;
  /** A basename only, not a path. The user chooses the destination natively. */
  defaultFileName?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}

/** Worker fs.exportFile: create/overwrite inside a user-picked directory grant. */
export type PluginExportFileRequest = PluginFileContent & { grantId: string; rel: string };
/** Worker fs.saveFile: a fresh native Save As on each call; cancel returns null. */
export type PluginSaveFileRequest = PluginFileContent & { options?: PluginSaveFileOptions };
export interface PluginFileSaveResult { path: string; bytesWritten: number }

/** Native program invocation, without implicit shell parsing or interactive stdin. */
export interface PluginShellRequest {
  program: string;
  args?: string[];
  /** Native working directory (absolute or relative); absent inherits the application's directory. */
  cwd?: string;
  programScope?: 'system' | 'package';
  cwdScope?: 'default' | 'package' | 'data';
  /** Variables overlaid on the application's inherited environment. */
  env?: Record<string, string>;
  /** UTF-8 input, closed after writing; absent closes stdin immediately. */
  stdin?: string;
  /** Optional nonnegative integer milliseconds; absent or 0 means no deadline. */
  timeoutMs?: number;
}

/** Nonzero exits are results, not RPC failures. Output uses UTF-8 replacement decoding. */
export interface PluginShellResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Redirect handling for plugin HTTP requests (backend default: follow). */
export type PluginHttpRedirect = 'follow' | 'manual' | 'error';

/** Wire request for native plugin_http_open (raw bytes; no responseType on the wire). */
export interface PluginHttpRequest {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  /** UTF-8 text body; mutually exclusive with bodyBase64. */
  body?: string;
  /** Raw request bytes, base64-encoded; mutually exclusive with body. */
  bodyBase64?: string;
  /** Total deadline in seconds; absent or 0 means no total deadline. */
  timeout?: number;
  redirect?: PluginHttpRedirect;
}

/** Response of native plugin_http_open (headers/status known before the body). */
export interface PluginHttpHead {
  requestId: string;
  status: number;
  headers: Record<string, string>;
  url: string;
}

/** One pulled body chunk from native plugin_http_read. */
export interface PluginHttpChunk {
  base64: string;
  done: boolean;
}

/** Fully accumulated plugin HTTP result exposed to Workers. */
export interface PluginHttpResponse {
  status: number;
  headers: Record<string, string>;
  url: string;
  body: string | Uint8Array;
}

/** Worker-facing options for plugin.http.request / plugin.api['http.request']. */
export interface PluginHttpOptions {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | ArrayBuffer;
  /** Raw bytes body, already base64-encoded; mutually exclusive with `body`. */
  bodyBase64?: string;
  /** Seconds; absent/0 means no total deadline, positive is enforced natively. */
  timeout?: number;
  redirect?: PluginHttpRedirect;
  /** Handled inside the Worker before structured cloning; never sent to the host. */
  signal?: AbortSignal;
  /** text (default) or binary; text decodes the complete body as UTF-8. */
  responseType?: 'text' | 'binary';
  /** Caller-chosen request id so it can be cancelled before `open` resolves. */
  requestId?: string;
}

/** config.json 插件状态实体（仅状态——enabled/权限；KV 存插件目录 data/）。 */
export interface PluginConfigEntry {
  id: string;
  installGeneration: string;
  enabled: boolean;
  trustedWebGranted?: boolean;
  grantedPermissions: string[];
  installedAt?: number | null;
  source?: string | null;
  /** Marketplace download URL, absent for local installs. */
  updateUrl?: string | null;
}
