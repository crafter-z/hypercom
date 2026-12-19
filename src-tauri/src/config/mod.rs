/**
 * 配置管理模块 (Config Manager)
 * 负责应用配置的持久化存储与读取
 * 使用 JSON 文件存储在应用数据目录中
 *
 * 配置项涵盖：通用设置、日志设置、备份设置、显示设置、
 * 以及所有设置界面管理的实体（命令集/高亮规则/协议模板/触发规则/端口预设/工具配置）。
 *
 * 会话快照（session_snapshot）独立存储在 session.json，不进入 config.json，
 * 避免高频快照写入破坏 .bak 备份语义。
 *
 * schema 迁移口径：没有 `configVersion` 字段，也没有版本分派。向前兼容只靠三件事——
 * 1) serde：`AppConfig` 容器级 `#[serde(default)]`（缺字段取 `impl Default` 的值），
 *    实体子结构再各自带字段级 `#[serde(default)]`；
 * 2) 解析前的 `strip_legacy_memory_budget_keys`：在 Value 层物理删除已被取代的旧 key；
 * 3) 解析后的 `normalize_legacy_serial_enums`：把持久化实体里已收窄的自由字符串枚举
 *    （端口预设的帧格式、触发规则的 matchType/actionType）一次性收敛到合法取值，
 *    同步触发规则的 legacy isRegex 镜像，并折叠已撤销的 `kind == "wait"` 等待步骤，
 *    下次 save 落盘即已归一。
 *
 * 曾有的 `configVersion` 是「每次 set_config 无条件重写为 1」的装饰品——既不参与分派
 * 也不影响解析（旧值只是被 serde 当未知字段丢弃），故删除。
 */
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 数值设置边界（唯一来源）。必须与前端 `src/utils/bounds.ts` 的 `CONFIG_BOUNDS` 逐项相等，
/// 由 `src/utils/bounds.test.ts` 解析本常量断言——两侧漂移会让用户输入被静默丢弃
/// （曾出现前端允许 8..96 而后端 clamp 到 8..48）。
///
/// 元组格式固定为 `("name", min, max)`：前端测试用正则按此解析，故数值不写下划线分隔符。
pub const CONFIG_BOUNDS: &[(&str, i64, i64)] = &[
    ("terminalFontSize", 8, 48),
    ("uiFontSize", 8, 48),
    ("uiScalePercent", 80, 200),
    ("maxDisplayLines", 1000, 1000000),
    ("maxRetries", 1, 10),
    ("logSplitSizeMb", 1, 10240),
    ("quickSendInlineCount", 0, 20),
    ("backgroundImageOpacity", 0, 100),
    ("backgroundImageBlur", 0, 64),
    ("fileSendChunkSize", 64, 1048576),
    ("fileSendDelayMs", 0, 5000),
    ("flowPulseMs", 10, 10000),
    ("ttyScrollback", 500, 100000),
];

/// 按名字查 `CONFIG_BOUNDS` 收敛数值。
/// 名字缺失是编程错误（调用点与本表一一对应），直接 panic 而非静默不收敛——
/// 静默不收敛正是「非法值落盘」这类缺陷的来源。
fn clamp_bound(name: &str, value: i64) -> i64 {
    let (_, min, max) = CONFIG_BOUNDS
        .iter()
        .find(|(n, _, _)| *n == name)
        .unwrap_or_else(|| panic!("CONFIG_BOUNDS is missing an entry for '{name}'"));
    value.clamp(*min, *max)
}

/// 枚举字段收敛：值不在 `allowed` 内时替换为 `fallback`（该字段的默认值）。
fn restrict(value: &mut String, allowed: &[&str], fallback: &str) {
    if !allowed.contains(&value.as_str()) {
        *value = fallback.to_string();
    }
}

// ==================== 设置实体类型（全部存入 config.json，camelCase 与前端 store 对齐）====================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendCommandEntry {
    pub id: String,
    pub name: String,
    pub order: i32,
    pub delay: i32,
    /// "string" | "hex" — serde rename 使 JSON key 为 "type"（与前端 SendCommand.type 对齐）
    #[serde(rename = "type")]
    pub cmd_type: String,
    pub content: String,
    pub append_line_ending: String,
    /// Missing = legacy send. Keep a string so future step kinds survive config loading;
    /// execution must reject unsupported kinds instead of treating them as text sends.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Explicit wait duration, independent of the legacy inter-command delay.
    /// Invalid values are retained for editor/run validation, never silently clamped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i32>,
    /// Local baud rate for a setParams step; other serial parameters are unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baud_rate: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendCommandSetEntry {
    pub id: String,
    pub name: String,
    /// Enhanced command sets persist their wire schema so a recovered config
    /// cannot silently downgrade a set after a round trip through Rust.
    /// `None` is the legacy send-only shape; unknown values are retained for
    /// the frontend's explicit unsupported-version validation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_version: Option<i64>,
    pub is_loop: bool,
    pub loop_delay: i32,
    /// 重复轮数: 0 = 跟随 is_loop, >0 = 发送 N 轮后停止。
    /// `#[serde(default)]` 保证旧版 config.json（无此字段）反序列化为 0。
    #[serde(default)]
    pub repeat_count: i32,
    pub commands: Vec<SendCommandEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRuleEntry {
    pub id: String,
    pub name: String,
    pub pattern: String,
    pub is_regex: bool,
    pub color: String,
    pub bold: bool,
    pub italic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRuleSetEntry {
    pub id: String,
    pub name: String,
    pub is_enabled: bool,
    pub rules: Vec<HighlightRuleEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtocolTemplateEntry {
    pub id: String,
    pub name: String,
    pub is_enabled: bool,
    pub header_bytes: String,
    pub length_field_offset: i32,
    pub length_field_size: i32,
    pub length_endian: String,
    pub length_adjust: i32,
    pub checksum_algorithm: String,
    pub checksum_offset: i32,
    pub footer_bytes: String,
    pub color_header: String,
    pub color_length: String,
    pub color_payload: String,
    pub color_checksum: String,
    pub color_footer: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerRuleEntry {
    pub id: String,
    pub name: String,
    pub pattern: String,
    pub is_regex: bool,
    pub match_type: String,
    pub action_type: String,
    pub action_content: String,
    pub action_is_hex: bool,
    pub is_enabled: bool,
    /// 仅对该串口生效；None/空 = 全部端口（issue #3-1）
    #[serde(default)]
    pub port_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortPresetEntry {
    pub id: String,
    pub name: String,
    pub baud_rate: i32,
    pub data_bits: i32,
    pub parity: String,
    pub stop_bits: String,
    pub handshake: String,
    pub dtr: bool,
    pub rts: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortToolConfigEntry {
    pub id: String,
    pub name: String,
    pub port_id: String,
    pub command: String,
    pub workdir: String,
}

/// 串口分组（issue #2-3 起持久化到 config.json）。
/// `port_ids` 记录组内成员及顺序；端口的 `groupId` 由前端在启动时
/// 根据成员关系回填到内存态端口列表。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortGroupEntry {
    pub id: String,
    pub name: String,
    pub is_expanded: bool,
    pub port_ids: Vec<String>,
    pub order: i32,
}


#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginViewPreference {
    pub plugin_id: String,
    pub install_generation: String,
    pub view_id: String,
}

pub type DisplayView = PluginViewPreference;
/// 串口元数据（备注名 / 隐藏状态 / 工作模式，issue #4-9；模式字段 issue #11）。
/// 备注名与隐藏状态是端口级 UI 状态，此前仅存内存、重启即丢；
/// 现在随 config.json 持久化，启动时按 `port_id` 回填到端口列表。
/// `#[serde(default)]` 保证旧版 config.json（无此字段）反序列化为空 Vec。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortMetaEntry {
    pub port_id: String,
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub is_hidden: bool,
    /// 端口工作模式（issue #11）：`"trx"`（传统收发）| `"tty"`（终端模式）。
    /// `None` 或缺省 = trx。前端持久化 mode 时经此字段往返——缺失该字段会导致
    /// serde 静默丢弃未知字段，TTY 模式重启即丢（曾为此缺陷）。
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_view: Option<DisplayView>,
}

/// 插件状态（config.json 顶层实体；私有 KV 保存在插件目录 data/state.json）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginConfigEntry {
    pub id: String,
    /// Unique identity of this installed code; timestamps are not identities.
    #[serde(default)]
    pub install_generation: String,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub trusted_web_granted: bool,
    #[serde(default)]
    pub granted_permissions: Vec<String>,
    #[serde(default)]
    pub installed_at: Option<i64>,
    #[serde(default)]
    pub source: Option<String>,
    /// URL used for marketplace updates; absent for local installs.
    #[serde(default)]
    pub update_url: Option<String>,
}

// ==================== 设置实体集合 ====================

/// 设置界面管理的实体集合。顶层 JSON 格式由 flatten 保持不变。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Entities {
    #[serde(default)]
    pub send_command_sets: Vec<SendCommandSetEntry>,
    #[serde(default)]
    pub highlight_rule_sets: Vec<HighlightRuleSetEntry>,
    #[serde(default)]
    pub protocol_templates: Vec<ProtocolTemplateEntry>,
    #[serde(default)]
    pub trigger_rules: Vec<TriggerRuleEntry>,
    #[serde(default)]
    pub port_presets: Vec<PortPresetEntry>,
    #[serde(default)]
    pub port_tool_configs: Vec<PortToolConfigEntry>,
    #[serde(default)]
    pub port_groups: Vec<PortGroupEntry>,
    #[serde(default)]
    pub port_meta: Vec<PortMetaEntry>,
    #[serde(default)]
    pub plugin_configs: Vec<PluginConfigEntry>,
}

// ==================== AppConfig ====================

/// 应用全局配置。
///
/// 容器级 `#[serde(default)]`：任何缺失字段都取 `impl Default` 的值。这既是「旧
/// config.json 缺新字段」的唯一迁移机制，也让默认值只有一个来源——字段级
/// `#[serde(default = "...")]` 与 `impl Default` 两份手抄曾出现不一致而无任何编译错误。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppConfig {
    /// Persisted monotonic revision used to reject stale whole-config saves.
    pub revision: u64,
    // --- 通用设置 ---
    /// "minimize"（最小化到托盘）| "exit"
    pub close_behavior: String,
    /// 终端缓冲区最大显示行数（超限时逐行覆盖最旧行）。
    /// 取代旧版内存预算字段（memoryLimitMb / memoryPerPortBudgetMb）。
    pub max_display_lines: u32,
    /// "zh-CN" | "en-US"
    pub language: String,
    /// "light" | "dark" | "system"
    pub theme: String,
    pub prevent_screen_off: bool,
    pub prevent_sleep: bool,

    // --- 自动重连设置 ---
    pub auto_reconnect: bool,
    pub max_retries: u8,

    // --- 字体设置 ---
    pub terminal_font: String,
    pub terminal_font_size: u32,
    pub ui_font: String,
    pub ui_font_size: u32,
    pub ui_scale_percent: u32,

    // --- 背景图设置（自定义背景图片，issue #13）---
    pub background_image: String,
    pub background_image_enabled: bool,
    pub background_image_opacity: u32,
    pub background_image_blur: u32,

    // --- 串口默认设置 ---
    pub default_baud_rates: Vec<u32>,
    /// "\\r\\n" | "\\r" | "\\n" | "None"
    pub default_line_ending: String,
    pub send_prefix: String,
    pub show_port_type: bool,
    pub send_on_enter: bool,
    /// 点击发送后是否清空发送输入框（issue #13，默认保留）。
    pub clear_send_input_after_send: bool,
    pub quick_send_inline_count: u32,
    pub ignore_empty_chars: bool,
    pub file_send_chunk_size: u32,
    pub file_send_delay_ms: u32,
    pub flow_pulse_ms: u32,
    pub tty_scrollback: u32,
    pub timestamp_format: String,

    // --- 时间戳设置 ---
    /// "perLine" | "perRound"
    pub timestamp_mode: String,

    // --- 日志设置 ---
    pub auto_save_log: bool,
    pub log_directory: String,
    pub log_filename_format: String,
    /// "string" | "hex" | "binary"
    pub log_format: String,
    /// "ASCII" | "UTF-8" | "GBK" | "ISO-8859-1"
    pub log_encoding: String,
    pub log_split_enabled: bool,
    pub log_split_size_mb: u32,
    /// 日志行前缀是否包含时间戳（issue #3-4）
    pub log_include_timestamp: bool,
    /// 日志行前缀是否包含 RX/TX 方向标记（issue #3-4）
    pub log_include_direction: bool,
    /// 日志子目录策略（issue #5-10）："none"（直接存入日志目录）| "date"（按日期分文件夹）| "port"（按串口号分文件夹）
    pub log_subdir_mode: String,
    /// 每次打开串口新建日志文件（不续写已有文件）：true 时每次连接都从空文件开始
    pub log_new_file_per_session: bool,


    // --- 会话恢复 ---
    pub restore_session: bool,

    // --- 诊断日志 ---
    /// 是否启用应用自身维测日志（前后端统一落盘到诊断日志文件）。
    pub diag_log_enabled: bool,

    // --- 自动更新（issue #12）---
    /// 自动检查更新模式：`"none"`（不检查）| `"stable"`（定期到正式版）| `"preview"`（定期到 preview）。
    /// 检查周期统一 7 天（前端 localStorage 记账 lastCheckAt/snoozeUntil）。
    pub update_check_mode: String,
    /// 插件 HTTP 出站代理；未显式启用时强制直连。
    pub plugin_proxy: String,
    pub plugin_proxy_enabled: bool,
    /// 插件市场索引地址；默认使用官方市场，用户可替换。
    #[serde(default = "default_plugin_marketplace_url")]
    pub plugin_marketplace_url: String,
    /// 当前激活的插件主题 ID（null = 使用宿主默认主题）。
    pub plugin_theme_id: Option<String>,
    #[serde(default)]
    pub plugin_theme_generation: Option<String>,
    /// 右侧停靠栏绑定的插件视图偏好。
    pub right_dock_view: Option<PluginViewPreference>,
    /// 快捷发送弹出窗接管插件视图偏好。
    pub quick_send_view: Option<PluginViewPreference>,

    // --- 设置实体（config.json 顶层 key，见 Entities）---
    #[serde(flatten)]
    pub entities: Entities,
}

/// 字体配置迁移常量。旧版默认值只有英文字体；新版在保留首选字体的同时，
/// 追加常见中文字体作为 fallback，确保中文字符不会落到平台不一致的默认字体。
const LEGACY_TERMINAL_FONT: &str = "Consolas, monospace";
const LEGACY_UI_FONT: &str = "Inter, sans-serif";
const DEFAULT_TERMINAL_FONT: &str =
    "Consolas, \"Noto Sans SC\", \"Microsoft YaHei\", \"PingFang SC\", \"Segoe UI\", monospace";
const DEFAULT_UI_FONT: &str =
    "Inter, \"Noto Sans SC\", \"Microsoft YaHei\", \"PingFang SC\", \"Segoe UI\", sans-serif";
const DEFAULT_PLUGIN_MARKETPLACE_URL: &str =
    "https://raw.githubusercontent.com/crafter-z/hypercom-plugin-marketplace/main/index.json";

fn default_plugin_marketplace_url() -> String {
    DEFAULT_PLUGIN_MARKETPLACE_URL.to_string()
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            revision: 0,
            close_behavior: "exit".to_string(),
            // 终端缓冲区最大显示行数默认 100000 行。
            max_display_lines: 100000,
            language: "zh-CN".to_string(),
            theme: "dark".to_string(),
            prevent_screen_off: false,
            prevent_sleep: false,
            auto_reconnect: false,
            max_retries: 3,
            terminal_font: DEFAULT_TERMINAL_FONT.to_string(),
            terminal_font_size: 14,
            ui_font: DEFAULT_UI_FONT.to_string(),
            ui_font_size: 14,
            ui_scale_percent: 100,
            background_image: String::new(),
            background_image_enabled: false,
            background_image_opacity: 50,
            background_image_blur: 0,
            default_baud_rates: vec![9600, 19200, 38400, 57600, 115200, 921600],
            default_line_ending: "\\r\\n".to_string(),
            // issue #7-3：终端已有 TX/RX 方向标识，发送提示前缀默认留空。
            send_prefix: String::new(),
            show_port_type: true,
            send_on_enter: true,
            // issue #13：默认发送后保留输入框内容。
            clear_send_input_after_send: false,
            quick_send_inline_count: 6,
            ignore_empty_chars: false,
            file_send_chunk_size: 1024,
            file_send_delay_ms: 10,
            flow_pulse_ms: 100,
            tty_scrollback: 5000,
            timestamp_format: "absolute".to_string(),
            timestamp_mode: "perLine".to_string(),
            auto_save_log: true,
            log_directory: String::new(),
            log_filename_format: "[com]-[datetime]".to_string(),
            log_format: "string".to_string(),
            log_encoding: "UTF-8".to_string(),
            log_split_enabled: true,
            log_split_size_mb: 100,
            log_include_timestamp: true,
            log_include_direction: true,
            // issue #5-10：日志子目录策略默认按日期分文件夹。
            log_subdir_mode: "date".to_string(),
            log_new_file_per_session: false,
            restore_session: true,
            diag_log_enabled: true,
            // issue #12：自动更新默认「定期检查到正式版」（用户决策，2026-08-15）。
            update_check_mode: "stable".to_string(),
            plugin_proxy: String::new(),
            plugin_proxy_enabled: false,
            plugin_marketplace_url: default_plugin_marketplace_url(),
            plugin_theme_id: None,
            plugin_theme_generation: None,
            right_dock_view: None,
            quick_send_view: None,
            entities: Entities::default(),
        }
    }
}

/// 升级剥离：旧 config.json 的 memoryLimitMb / memoryPerPortBudgetMb 已由
/// maxDisplayLines 取代。serde 对未知字段会静默丢弃，但为让下次 save 落盘
/// 即物理移除旧 key，这里在解析前于 Value 层显式删除。非合法 JSON 返回 None。
fn strip_legacy_memory_budget_keys(raw: &str) -> Option<serde_json::Value> {
    let mut value = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    if let Some(obj) = value.as_object_mut() {
        let removed = obj.remove("memoryLimitMb").is_some()
            || obj.remove("memoryPerPortBudgetMb").is_some();
        if removed {
            log::info!("Migrated config: removed legacy memoryLimitMb/memoryPerPortBudgetMb");
        }
    }
    Some(value)
}

/// 仅在两个字体字段都由旧配置显式提供且仍是旧版双英文字体栈时迁移。
///
/// 必须在 serde 反序列化后仍使用原始 `Value` 判断字段是否存在：`AppConfig` 的容器级
/// `#[serde(default)]` 会把缺失字段填成当前默认值，若只比较反序列化后的字符串，
/// 「缺字段」会被误认为是用户显式保存了旧值。迁移成功后由 `ConfigManager::new` 立即
/// 持久化到 config.json 及其安全备份，下一次加载不再重复迁移。
fn migrate_legacy_font_fallbacks(raw: &serde_json::Value, config: &mut AppConfig) -> bool {
    let Some(object) = raw.as_object() else {
        return false;
    };
    let Some(ui_font) = object.get("uiFont").and_then(serde_json::Value::as_str) else {
        return false;
    };
    let Some(terminal_font) = object
        .get("terminalFont")
        .and_then(serde_json::Value::as_str)
    else {
        return false;
    };

    if ui_font == LEGACY_UI_FONT && terminal_font == LEGACY_TERMINAL_FONT {
        config.ui_font = DEFAULT_UI_FONT.to_string();
        config.terminal_font = DEFAULT_TERMINAL_FONT.to_string();
        log::info!("Migrated legacy UI and terminal font stacks with Chinese fallbacks");
        return true;
    }
    false
}

/// 从已剥离旧 key 的 JSON Value 反序列化配置，并执行依赖原始字段存在性的迁移。
/// 返回值中的 bool 表示是否需要把迁移后的配置持久化。
fn parse_config_value(value: serde_json::Value) -> anyhow::Result<(AppConfig, bool)> {
    let mut config = serde_json::from_value::<AppConfig>(value.clone())?;
    let migrated = migrate_legacy_font_fallbacks(&value, &mut config);
    Ok((config, migrated))
}

/// 加载期归一化：把旧 config.json 里已收窄的串口帧格式自由字符串收敛到合法取值。
///
/// `PortPresetEntry` 的 parity / stop_bits / handshake 是自由字符串，旧版 UI 允许
/// serialport 无法表达的取值（校验位 Mark/Space、停止位 OnePointFive）。本轮把这些
/// 枚举收窄后 `serial::ports_real` 的 `parse_parity` / `parse_stop_bits` 对未知值返回
/// Err——旧预设会在开串口时报 "Unsupported parity"，而 UI select 也显示不出来。
/// 加载期一次性收敛，下次 save 落盘即已归一（与 `strip_legacy_memory_budget_keys`
/// 同款口径）。**只处理持久化实体**（会话快照由前端恢复，不经过这里）。
///
/// 规则（左 = 非法，右 = 归一值）：
/// - `parity`    不在 {None, Even, Odd} → None
/// - `stop_bits` 不在 {One, Two} → One
/// - `data_bits` 不在 {5, 6, 7, 8} → 8
/// - `handshake` 不在 {None, XonXoff, RequestToSend, RequestToSendXonXoff} → None
///
/// 下面的集合必须与 `serial/ports_real.rs` 的 `parse_*` 接受集合逐项相等：归一化集合
/// 比解析集合**窄**会把合法值误改成默认值（用户静默丢配置），比它**宽**则会放过非法值。
/// 新增帧格式取值时两处一起改（parse_* 旁边有对应提示）。
///
/// Normalize trigger fields at every config boundary. `match_type` is authoritative;
/// `is_regex` is a legacy mirror retained for old readers. Empty/whitespace port scopes
/// are equivalent to an omitted scope (all ports), including the frontend's null wire value.
fn normalize_trigger_rules(config: &mut AppConfig) {
    for rule in &mut config.entities.trigger_rules {
        restrict(
            &mut rule.match_type,
            &["contains", "exact", "regex", "hex"],
            "contains",
        );
        rule.is_regex = rule.match_type == "regex";
        restrict(&mut rule.action_type, &["alert", "respond"], "alert");
        if let Some(port_id) = &mut rule.port_id {
            *port_id = port_id.trim().to_string();
            if port_id.is_empty() {
                rule.port_id = None;
            }
        }
    }
}

/// 同一函数还折叠旧配置里已撤销的 `kind == "wait"` 命令行（等待时长统一改由每条步骤
/// 自带的 `delay` 表达）：见函数内 `send_command_sets` 循环处的规则说明。
fn normalize_legacy_serial_enums(config: &mut AppConfig) {
    // Normalize the loaded baseline, not only the frontend runtime, otherwise merely
    // opening an entity editor makes an untouched legacy rule appear dirty.
    normalize_trigger_rules(config);
    // 与 `parse_parity` 接受集合逐项相等。
    const PARITIES: &[&str] = &["None", "Even", "Odd"];
    // 与 `parse_stop_bits` 接受集合逐项相等。
    const STOP_BITS: &[&str] = &["One", "Two"];
    // 与 `parse_flow_control` 接受集合逐项相等。
    const HANDSHAKES: &[&str] = &["None", "XonXoff", "RequestToSend", "RequestToSendXonXoff"];

    for preset in &mut config.entities.port_presets {
        if !PARITIES.contains(&preset.parity.as_str()) {
            log::info!(
                "Migrated port preset {} parity '{}' -> None",
                preset.id,
                preset.parity
            );
            preset.parity = "None".to_string();
        }
        if !STOP_BITS.contains(&preset.stop_bits.as_str()) {
            log::info!(
                "Migrated port preset {} stop bits '{}' -> One",
                preset.id,
                preset.stop_bits
            );
            preset.stop_bits = "One".to_string();
        }
        if !matches!(preset.data_bits, 5..=8) {
            log::info!(
                "Migrated port preset {} data bits {} -> 8",
                preset.id,
                preset.data_bits
            );
            preset.data_bits = 8;
        }
        if !HANDSHAKES.contains(&preset.handshake.as_str()) {
            log::info!(
                "Migrated port preset {} handshake '{}' -> None",
                preset.id,
                preset.handshake
            );
            preset.handshake = "None".to_string();
        }
    }

    // 撤销独立的「等待步骤」（未发布）后，旧配置里残留的 `kind == "wait"` 行会在执行期
    // 被当成未知步骤拒绝。加载期按位置折叠成新模型的等待语义，下次 save 落盘即已归一：
    // - 非末条 → `durationMs`（缺省 0）累加到前一条命令的 `delay`（步骤间等待）；
    // - 末条   → 累加到该 set 的 `loop_delay`（轮末等待由 loopDelay 承担）；
    // - 没有前一条可挂（唯一/第一条）→ 前置等待在新模型里无法表达，直接丢弃并记录，
    //   宁可丢时长也不把它挪到错误的位置改坏时序。
    // 累加一律 saturating 且结果不小于 0（`duration_ms` 允许负数残留）。
    // 其它 kind（含未知值）一律不动：执行期显式拒绝，加载期不猜（既有契约）。
    // 删除行后按 set 内数组位置重排 `order` 为 0..n（与前端 `renumberCommands` 同义），
    // 保持剩余行的原相对顺序；没有删除的 set 不碰 `order`。
    for set in &mut config.entities.send_command_sets {
        let commands = std::mem::take(&mut set.commands);
        let original_len = commands.len();
        let last_index = original_len.checked_sub(1);
        let mut kept: Vec<SendCommandEntry> = Vec::with_capacity(original_len);
        for (index, command) in commands.into_iter().enumerate() {
            if command.kind.as_deref() != Some("wait") {
                kept.push(command);
                continue;
            }
            let duration = command.duration_ms.unwrap_or(0);
            if kept.is_empty() {
                log::info!(
                    "Migrated command set {} dropped leading wait step {} ({}ms): no previous command to carry the delay",
                    set.id,
                    command.id,
                    duration
                );
            } else if Some(index) == last_index {
                set.loop_delay = set.loop_delay.saturating_add(duration).max(0);
                log::info!(
                    "Migrated command set {} trailing wait step {} ({}ms) -> loopDelay {}",
                    set.id,
                    command.id,
                    duration,
                    set.loop_delay
                );
            } else if let Some(previous) = kept.last_mut() {
                previous.delay = previous.delay.saturating_add(duration).max(0);
                log::info!(
                    "Migrated command set {} wait step {} ({}ms) -> command {} delay {}",
                    set.id,
                    command.id,
                    duration,
                    previous.id,
                    previous.delay
                );
            }
        }
        if kept.len() < original_len {
            for (order, command) in kept.iter_mut().enumerate() {
                command.order = order as i32;
            }
        }
        set.commands = kept;
    }
}

// ==================== ConfigManager ====================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginRecoveryMarker {
    version: u8,
}

pub struct ConfigManager {
    config: AppConfig,
    config_path: PathBuf,
    /// A corrupt primary must not overwrite the recovery backup before its first successful repair.
    primary_valid: bool,
    /// 会话快照独立存储路径（config.json 同目录下 session.json）
    session_path: PathBuf,
    /// 插件根目录（与 config.json 同根：<config_dir>/plugins，issue #17 D6）。
    /// 跟随 config_path 的路径解析（custom/env/portable/default 全场景一致）。
    plugins_dir: PathBuf,
}

impl ConfigManager {
    fn plugin_recovery_marker_path(&self) -> PathBuf {
        self.config_path.with_file_name("plugin-trust-recovery.json")
    }

    /// Persist the fail-closed marker before changing any plugin trust state.
    pub(crate) fn begin_plugin_recovery_marker(&self) -> anyhow::Result<()> {
        let marker = self.plugin_recovery_marker_path();
        let temporary = marker.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        let result = (|| -> anyhow::Result<()> {
            serde_json::to_writer(&mut file, &PluginRecoveryMarker { version: 1 })?;
            file.flush()?;
            file.sync_all()?;
            crate::plugin::transaction::replace_file(&temporary, &marker)?;
            crate::plugin::transaction::sync_dir(self.config_path.parent().unwrap_or_else(|| Path::new(".")))?;
            Ok(())
        })();
        if result.is_err() { let _ = fs::remove_file(&temporary); }
        result
    }

    /// Move a damaged transaction journal aside so every later start does not
    /// retry (and fail) the same recovery before a window can be created.
    fn quarantine_plugin_transaction(&self) -> anyhow::Result<()> {
        let journal = self.config_path.with_file_name("plugin-transaction.json");
        match fs::symlink_metadata(&journal) {
            Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {}
            Ok(_) => return Err(anyhow::anyhow!("插件事务日志不是普通文件")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        let target = self.config_path.with_file_name(format!(
            "plugin-transaction.json.corrupt-{}",
            uuid::Uuid::new_v4()
        ));
        crate::plugin::transaction::replace_file(&journal, &target)?;
        crate::plugin::transaction::sync_dir(
            self.config_path.parent().unwrap_or_else(|| Path::new(".")),
        )?;
        log::warn!("Quarantined plugin transaction journal to {}", target.display());
        Ok(())
    }

    /// Remove the marker only after both primary and safe backup are durable.
    pub(crate) fn clear_plugin_recovery_marker(&self) -> anyhow::Result<()> {
        let marker = self.plugin_recovery_marker_path();
        match fs::symlink_metadata(&marker) {
            Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => fs::remove_file(&marker)?,
            Ok(_) => return Err(anyhow::anyhow!("插件信任恢复标记不是普通文件")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        crate::plugin::transaction::sync_dir(self.config_path.parent().unwrap_or_else(|| Path::new(".")))?;
        Ok(())
    }

    /// Recover any interrupted plugin trust mutation before config is exposed.
    fn recover_plugin_recovery_marker(&mut self) -> anyhow::Result<()> {
        let marker = self.plugin_recovery_marker_path();
        let metadata = match fs::symlink_metadata(&marker) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 1024 {
            return Err(anyhow::anyhow!("插件信任恢复标记不安全"));
        }
        let marker_value: PluginRecoveryMarker = serde_json::from_slice(&fs::read(&marker)?)?;
        if marker_value.version != 1 {
            return Err(anyhow::anyhow!("未知插件信任恢复标记版本"));
        }
        // The marker intentionally carries no identity: a crash during restore,
        // revoke, or generation replacement must fail closed for every plugin.
        for entry in &mut self.config.entities.plugin_configs {
            entry.enabled = false;
            entry.trusted_web_granted = false;
            entry.granted_permissions.clear();
        }
        self.save()?;
        self.save_safe_backup()?;
        self.clear_plugin_recovery_marker()?;
        Ok(())
    }

    /// 解析配置文件路径（只做纯路径选择和必要的父目录创建，不读写/恢复/落盘配置文件）。
    ///
    /// 配置文件路径按优先级解析：
    /// 1. `custom_path`（CLI `--config` 参数显式指定）
    /// 2. `HYPERCOM_CONFIG` 环境变量
    /// 3. 便携模式：可执行文件同目录下已存在的 `config.json`
    /// 4. 默认：%APPDATA%/hypercom/config.json（`dirs::config_dir`）
    pub fn resolve_config_path(custom_path: Option<PathBuf>) -> anyhow::Result<PathBuf> {
        if let Some(p) = custom_path {
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent)?;
            }
            Ok(p)
        } else if let Ok(env_path) = std::env::var("HYPERCOM_CONFIG") {
            let p = PathBuf::from(env_path);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent)?;
            }
            Ok(p)
        } else {
            let portable = std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(|dir| dir.join("config.json")));
            if let Some(ref p) = portable {
                if p.exists() {
                    Ok(p.clone())
                } else {
                    Self::default_config_path()
                }
            } else {
                Self::default_config_path()
            }
        }
    }

    /// 创建配置管理器。
    pub fn new(custom_path: Option<PathBuf>) -> anyhow::Result<Self> {
        let config_path = Self::resolve_config_path(custom_path)?;
        Self::load_at(config_path)
    }

    /// 在已获取实例独占锁的前提下加载、恢复并初始化指定路径的配置管理器。
    pub fn load_at(config_path: PathBuf) -> anyhow::Result<Self> {

        let session_path = config_path.with_file_name("session.json");
        let mut primary_valid = false;
        let mut fonts_migrated = false;

        let mut config = if config_path.exists() {
            let content = fs::read_to_string(&config_path)?;
            // 升级兼容：旧 config.json 的 memoryLimitMb / memoryPerPortBudgetMb 已由
            // maxDisplayLines 取代——解析前在 Value 层显式剥离，下次 save 落盘即无旧 key。
            let stripped = strip_legacy_memory_budget_keys(&content);
            let result = stripped
                .ok_or_else(|| anyhow::anyhow!("config.json is not valid JSON"))
                .and_then(parse_config_value);
            match result {
                Ok((cfg, migrated)) => {
                    primary_valid = true;
                    fonts_migrated = migrated;
                    cfg
                }
                Err(e) => {
                    log::warn!("Config file corrupt ({}), attempting .bak recovery", e);
                    let bak_path = config_path.with_extension("json.bak");
                    if bak_path.exists() {
                        let bak_content = fs::read_to_string(&bak_path)?;
                        strip_legacy_memory_budget_keys(&bak_content)
                            .and_then(|v| parse_config_value(v).ok())
                            .map(|(cfg, migrated)| {
                                fonts_migrated = migrated;
                                cfg
                            })
                            .unwrap_or_default()
                    } else {
                        log::warn!("No .bak available, using defaults");
                        AppConfig::default()
                    }
                }
            }
        } else {
            AppConfig::default()
        };

        // 升级归一化：旧预设里的自由字符串帧格式（Mark / OnePointFive 等）收敛到
        // 合法取值。放在 load 之后、任何返回之前，三条路径（正常解析 / .bak 恢复 /
        // 默认）都覆盖；幂等，无旧值时不改动任何字段。
        normalize_legacy_serial_enums(&mut config);

        // 空 log_directory 解析为默认路径，确保前端和 LogManager 拿到真实目录。
        if config.log_directory.is_empty() {
            if let Some(data_dir) = dirs::data_dir() {
                config.log_directory =
                    data_dir.join("hypercom").join("logs").display().to_string();
            }
        }

        // 插件根目录与 config.json 同根：<config_dir>/plugins。
        // 不在此 create_dir_all——PluginManager 首次扫描/安装时才建，
        // 避免未用插件功能的用户在配置目录留下空 plugins/。
        let plugins_dir = config_path
            .parent()
            .map(|p| p.join("plugins"))
            .unwrap_or_else(|| PathBuf::from("plugins"));

        let mut manager = Self {
            config,
            config_path,
            primary_valid,
            session_path,
            plugins_dir,
        };
        if fs::symlink_metadata(manager.config_path.with_file_name("plugin-transaction.json")).is_ok() {
            manager.save_safe_backup()?;
        }
        // A damaged plugin transaction must never keep the whole app from
        // starting (the window is created after this point). Stay fail-closed:
        // disable every plugin, persist when possible, and start normally. The
        // trust marker covers a second crash before the primary and safe backup
        // both carry the revocation.
        if let Err(error) = crate::plugin::transaction::recover(&manager.plugins_dir, &manager.config) {
            log::error!("Plugin transaction recovery failed, starting with plugins disabled: {error}");
            if let Err(failure) = manager.begin_plugin_recovery_marker() {
                log::error!("Failed to arm the plugin trust recovery marker: {failure}");
            }
            manager.fail_closed_plugin_trust();
            let persisted = if let Err(error) = manager.save() {
                log::error!(
                    "Failed to persist the fail-closed plugin state ({error}); keeping the transaction journal for the next start"
                );
                false
            } else if let Err(error) = manager.save_safe_backup() {
                log::error!("Failed to refresh the plugin safe backup ({error})");
                false
            } else {
                true
            };
            if persisted {
                // Best effort: a leftover marker only re-disables on next start.
                if let Err(failure) = manager.clear_plugin_recovery_marker() {
                    log::error!("Failed to clear the plugin trust recovery marker: {failure}");
                }
                if let Err(failure) = manager.quarantine_plugin_transaction() {
                    log::error!("Failed to quarantine the plugin transaction journal: {failure}");
                }
            }
        }
        // Font fallback and plugin install-generation migrations share one durable
        // write so a config carrying both legacy shapes advances revision only once.
        let mut migrated = fonts_migrated;
        for entry in &mut manager.config.entities.plugin_configs {
            if entry.install_generation.is_empty() {
                entry.install_generation = uuid::Uuid::new_v4().to_string();
                migrated = true;
            }
        }
        if migrated {
            manager.save()?;
            manager.save_safe_backup()?;
        }
        if let Err(error) = manager.recover_plugin_recovery_marker() {
            // Same contract as transaction recovery: never exit before a window
            // exists. The in-memory state is fail-closed for this session and a
            // retained marker retries the durable reset on the next start.
            log::error!("Plugin trust recovery marker failed, starting with plugins disabled: {error}");
            manager.fail_closed_plugin_trust();
            if let Err(save) = manager.save() {
                log::error!("Failed to persist the fail-closed plugin state: {save}");
            }
            if let Err(save) = manager.save_safe_backup() {
                log::error!("Failed to persist the plugin safe backup: {save}");
            }
        }
        Ok(manager)
    }

    /// Disable every plugin and drop its grants/consent. Shared by the startup
    /// fail-closed paths; callers persist afterwards when the disk allows it.
    fn fail_closed_plugin_trust(&mut self) {
        for entry in &mut self.config.entities.plugin_configs {
            entry.enabled = false;
            entry.trusted_web_granted = false;
            entry.granted_permissions.clear();
        }
    }

    /// 默认配置路径：%APPDATA%/hypercom/config.json
    fn default_config_path() -> anyhow::Result<PathBuf> {
        let config_dir = dirs::config_dir()
            .ok_or_else(|| anyhow::anyhow!("Failed to get config directory"))?
            .join("hypercom");
        fs::create_dir_all(&config_dir)?;
        Ok(config_dir.join("config.json"))
    }

    /// 当前配置文件路径
    pub fn config_path(&self) -> &std::path::Path {
        &self.config_path
    }

    /// 插件根目录（<config_dir>/plugins）。目录可能尚不存在（首次安装前）。
    pub fn plugins_dir(&self) -> &std::path::Path {
        &self.plugins_dir
    }

    /// 获取当前配置
    pub fn get_config(&self) -> &AppConfig {
        &self.config
    }

    /// 获取可变配置引用（供 CRUD 命令直接操作实体数组）
    pub fn get_config_mut(&mut self) -> &mut AppConfig {
        &mut self.config
    }

    /// 将配置值收敛到合法范围。每次 set_config 时调用。
    /// 数值边界来自 `CONFIG_BOUNDS`（与前端 bounds.ts 同一张表），此处不写字面量。
    pub(crate) fn validate_and_clamp(config: &mut AppConfig) {
        config.terminal_font_size =
            clamp_bound("terminalFontSize", config.terminal_font_size as i64) as u32;
        config.ui_font_size = clamp_bound("uiFontSize", config.ui_font_size as i64) as u32;
        config.ui_scale_percent =
            clamp_bound("uiScalePercent", config.ui_scale_percent as i64) as u32;
        config.max_display_lines =
            clamp_bound("maxDisplayLines", config.max_display_lines as i64) as u32;
        config.max_retries = clamp_bound("maxRetries", config.max_retries as i64) as u8;
        config.log_split_size_mb =
            clamp_bound("logSplitSizeMb", config.log_split_size_mb as i64) as u32;
        config.quick_send_inline_count =
            clamp_bound("quickSendInlineCount", config.quick_send_inline_count as i64) as u32;
        config.background_image_opacity =
            clamp_bound("backgroundImageOpacity", config.background_image_opacity as i64) as u32;
        config.background_image_blur =
            clamp_bound("backgroundImageBlur", config.background_image_blur as i64) as u32;
        config.file_send_chunk_size =
            clamp_bound("fileSendChunkSize", config.file_send_chunk_size as i64) as u32;
        config.file_send_delay_ms =
            clamp_bound("fileSendDelayMs", config.file_send_delay_ms as i64) as u32;
        config.flow_pulse_ms = clamp_bound("flowPulseMs", config.flow_pulse_ms as i64) as u32;
        config.tty_scrollback = clamp_bound("ttyScrollback", config.tty_scrollback as i64) as u32;

        // Trigger entities use free-string wire fields for forward compatibility,
        // but persisted values must remain executable by the current engine.
        normalize_trigger_rules(config);

        restrict(&mut config.close_behavior, &["minimize", "exit"], "exit");
        restrict(&mut config.theme, &["light", "dark", "system"], "dark");
        restrict(&mut config.language, &["zh-CN", "en-US"], "zh-CN");
        restrict(&mut config.log_format, &["string", "hex", "binary"], "string");
        restrict(
            &mut config.timestamp_mode,
            &["perLine", "perRound"],
            "perLine",
        );
        restrict(
            &mut config.timestamp_format,
            &["absolute", "relative", "uptime"],
            "absolute",
        );
        restrict(
            &mut config.log_encoding,
            &["ASCII", "UTF-8", "GBK", "ISO-8859-1"],
            "UTF-8",
        );
        restrict(&mut config.log_subdir_mode, &["none", "date", "port"], "date");
        // issue #12：自动更新模式钳制——非法值（含旧版残留）收敛回 stable。
        restrict(
            &mut config.update_check_mode,
            &["none", "stable", "preview"],
            "stable",
        );
        config.plugin_proxy = config.plugin_proxy.trim().to_string();
        config.plugin_marketplace_url = config.plugin_marketplace_url.trim().to_string();
        config.plugin_theme_id = config
            .plugin_theme_id
            .take()
            .map(|id| id.trim().chars().take(256).collect::<String>())
            .filter(|id| !id.is_empty());
        config.plugin_theme_generation = config
            .plugin_theme_generation
            .take()
            .map(|id| id.trim().chars().take(256).collect::<String>())
            .filter(|id| !id.is_empty());
        if config.plugin_proxy.is_empty() {
            config.plugin_proxy_enabled = false;
        }
        restrict(
            &mut config.default_line_ending,
            &["\\r\\n", "\\r", "\\n", "None"],
            "\\r\\n",
        );
        // issue #11：端口工作模式钳制——非法值（含旧版残留的任意字符串）收敛回 trx。
        for meta in &mut config.entities.port_meta {
            if let Some(mode) = &mut meta.mode {
                if mode != "trx" && mode != "tty" {
                    *mode = "trx".to_string();
                }
            }
        }
    }

    /// 更新配置并持久化（写入前校验 + 收敛）
    pub fn set_config(&mut self, mut new_config: AppConfig) -> anyhow::Result<()> {
        Self::validate_and_clamp(&mut new_config);
        // Even a backup restore cannot reset the revision and revive a pending save.
        new_config.revision = self.config.revision;
        let previous = std::mem::replace(&mut self.config, new_config);
        if let Err(error) = self.save() {
            self.config = previous;
            return Err(error);
        }
        Ok(())
    }

    /// A normal settings save may replace a snapshot only if no entity CRUD (or
    /// another settings save) committed since that snapshot was read.
    pub fn set_config_if_revision(
        &mut self,
        new_config: AppConfig,
        expected_revision: u64,
    ) -> anyhow::Result<bool> {
        if self.config.revision != expected_revision {
            return Ok(false);
        }
        self.set_config(new_config)?;
        Ok(true)
    }

    // ==================== 会话快照（独立 session.json）====================

    /// 读取会话快照。文件不存在或损坏时返回空字符串。
    pub fn load_session_snapshot(&self) -> String {
        if self.session_path.exists() {
            match fs::read_to_string(&self.session_path) {
                Ok(content) => {
                    // session.json 格式: {"snapshot": "..."}
                    serde_json::from_str::<serde_json::Value>(&content)
                        .ok()
                        .and_then(|v| v.get("snapshot").and_then(|s| s.as_str()).map(String::from))
                        .unwrap_or_default()
                }
                Err(_) => String::new(),
            }
        } else {
            String::new()
        }
    }

    /// 写入会话快照到独立 session.json（不触发 config .bak 备份）。
    pub fn save_session_snapshot(&self, snapshot: &str) -> anyhow::Result<()> {
        let wrapper = serde_json::json!({ "snapshot": snapshot });
        let content = serde_json::to_string(&wrapper)?;
        let tmp_path = self.session_path.with_extension("json.tmp");
        {
            let mut file = fs::File::create(&tmp_path)?;
            file.write_all(content.as_bytes())?;
            file.sync_all()?;
        }
        fs::rename(&tmp_path, &self.session_path)?;
        Ok(())
    }

    // ==================== 持久化 ====================

    /// Persist the current trust state as the corruption-recovery fallback.
    pub(crate) fn save_safe_backup(&self) -> anyhow::Result<()> {
        let backup = self.config_path.with_extension("json.bak");
        let temporary = self.config_path.with_extension(format!("{}.bak.tmp", uuid::Uuid::new_v4()));
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
        let result = (|| -> anyhow::Result<()> {
            serde_json::to_writer_pretty(&mut file, &self.config)?;
            file.flush()?;
            file.sync_all()?;
            crate::plugin::transaction::replace_file(&temporary, &backup)?;
            crate::plugin::transaction::sync_dir(self.config_path.parent().unwrap_or_else(|| Path::new(".")))?;
            Ok(())
        })();
        if result.is_err() { let _ = fs::remove_file(temporary); }
        result
    }

    /// 保存配置到文件（原子写入 + .bak 备份）。
    /// 失败时记录错误日志（诊断日志排查需要落盘根因，而非仅返回 Result）。
    pub fn save(&mut self) -> anyhow::Result<()> {
        // CRUD helpers call save() directly, so keep their trigger writes on the
        // same compatibility boundary as whole-config set_config saves.
        normalize_trigger_rules(&mut self.config);
        let next_revision = self.config.revision.checked_add(1)
            .ok_or_else(|| anyhow::anyhow!("Config revision overflow"))?;
        self.config.revision = next_revision;
        let result = (|| -> anyhow::Result<()> {
            let content = serde_json::to_string_pretty(&self.config)?;
            // Never replace a usable recovery backup with the corrupt primary we loaded around.
            // Copy through a unique temp + atomic replace: a failed/partial copy
            // must not destroy the only good backup.
            if self.primary_valid && self.config_path.exists() {
                let bak_path = self.config_path.with_extension("json.bak");
                let temp = self.config_path.with_extension(format!(
                    "{}.bak.tmp",
                    uuid::Uuid::new_v4()
                ));
                let backup = (|| -> anyhow::Result<()> {
                    fs::copy(&self.config_path, &temp)?;
                    fs::OpenOptions::new().write(true).open(&temp)?.sync_all()?;
                    crate::plugin::transaction::replace_file(&temp, &bak_path)?;
                    Ok(())
                })();
                if let Err(error) = backup {
                    let _ = fs::remove_file(&temp);
                    return Err(error);
                }
            }
            let tmp_path = self.config_path.with_extension("json.tmp");
            {
                let mut file = fs::File::create(&tmp_path)?;
                file.write_all(content.as_bytes())?;
                file.sync_all()?;
            }
            crate::plugin::transaction::replace_file(&tmp_path, &self.config_path)?;
            self.primary_valid = true;
            crate::plugin::transaction::sync_dir(self.config_path.parent().unwrap_or_else(|| Path::new(".")))?;
            log::info!("Config saved to {:?}", self.config_path);
            Ok(())
        })();
        if let Err(e) = &result {
            log::error!("Failed to save config to {:?}: {}", self.config_path, e);
        }
        if result.is_err() {
            self.config.revision -= 1;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn legacy_plugin_generation_migrates_durably_with_revision() {
        let root = std::env::temp_dir().join(format!("plugin_generation_migration_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("config.json");
        fs::write(&path, r#"{"revision":9,"pluginConfigs":[{"id":"com.example.old","enabled":true,"grantedPermissions":["storage"]}]}"#).unwrap();
        let manager = ConfigManager::new(Some(path.clone())).unwrap();
        let generation = manager.get_config().entities.plugin_configs[0].install_generation.clone();
        assert!(uuid::Uuid::parse_str(&generation).is_ok());
        assert_eq!(manager.get_config().revision, 10);
        drop(manager);
        let second = ConfigManager::new(Some(path.clone())).unwrap();
        assert_eq!(second.get_config().entities.plugin_configs[0].install_generation, generation);
        assert_eq!(second.get_config().revision, 10);
        drop(second);
        fs::write(&path, "corrupt").unwrap();
        let fallback = ConfigManager::new(Some(path)).unwrap();
        assert_eq!(fallback.get_config().entities.plugin_configs[0].install_generation, generation);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn first_save_after_recovery_preserves_the_valid_backup() {
        let root = std::env::temp_dir().join(format!("hypercom_recovery_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("config.json");
        let backup = path.with_extension("json.bak");
        let original = serde_json::json!({"theme": "light", "revision": 8});
        fs::write(&backup, serde_json::to_string(&original).unwrap()).unwrap();
        fs::write(&path, "corrupt primary").unwrap();
        let mut manager = ConfigManager::new(Some(path.clone())).unwrap();
        assert_eq!(manager.get_config().theme, "light");
        // Fail the first post-recovery write too: neither recovery nor failure may ruin .bak.
        fs::create_dir(path.with_extension("json.tmp")).unwrap();
        assert!(manager.save().is_err());
        assert_eq!(serde_json::from_str::<serde_json::Value>(&fs::read_to_string(&backup).unwrap()).unwrap(), original);
        fs::remove_dir(path.with_extension("json.tmp")).unwrap();
        manager.save().unwrap();
        fs::write(&path, "corrupt again").unwrap();
        let recovered = ConfigManager::new(Some(path)).unwrap();
        assert_eq!(recovered.get_config().theme, "light");
        assert_eq!(recovered.get_config().revision, 8);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn plugin_recovery_marker_clears_trust_and_self_cleans() {
        let root = std::env::temp_dir().join(format!("plugin_marker_recovery_{}", uuid::Uuid::new_v4()));
        let path = root.join("config.json");
        let mut manager = ConfigManager::new(Some(path.clone())).unwrap();
        manager.get_config_mut().entities.plugin_configs.push(PluginConfigEntry {
            id: "com.example.marker".into(),
            install_generation: uuid::Uuid::new_v4().to_string(),
            enabled: true,
            trusted_web_granted: true,
            granted_permissions: vec!["http:request".into()],
            installed_at: Some(1),
            source: Some("dir".into()),
            update_url: None,
        });
        manager.save().unwrap();
        manager.begin_plugin_recovery_marker().unwrap();
        drop(manager);

        let recovered = ConfigManager::new(Some(path.clone())).unwrap();
        let entry = &recovered.get_config().entities.plugin_configs[0];
        assert!(!entry.enabled);
        assert!(!entry.trusted_web_granted);
        assert!(entry.granted_permissions.is_empty());
        assert!(!path.with_file_name("plugin-trust-recovery.json").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn retained_marker_prevents_old_backup_authorization_after_primary_corruption() {
        let root = std::env::temp_dir().join(format!("plugin_marker_failclosed_{}", uuid::Uuid::new_v4()));
        let path = root.join("config.json");
        let mut manager = ConfigManager::new(Some(path.clone())).unwrap();
        manager.get_config_mut().entities.plugin_configs.push(PluginConfigEntry {
            id: "com.example.marker".into(),
            install_generation: uuid::Uuid::new_v4().to_string(),
            enabled: true,
            trusted_web_granted: true,
            granted_permissions: vec!["http:request".into()],
            installed_at: Some(1),
            source: Some("dir".into()),
            update_url: None,
        });
        manager.save().unwrap();
        manager.save_safe_backup().unwrap();
        // Simulate a committed primary revocation whose safe-backup refresh failed:
        // marker remains while the old .bak still contains authorization.
        manager.begin_plugin_recovery_marker().unwrap();
        manager.get_config_mut().entities.plugin_configs[0].enabled = false;
        manager.get_config_mut().entities.plugin_configs[0].trusted_web_granted = false;
        manager.get_config_mut().entities.plugin_configs[0].granted_permissions.clear();
        manager.save().unwrap();
        drop(manager);
        fs::write(&path, "corrupt primary").unwrap();

        let recovered = ConfigManager::new(Some(path.clone())).unwrap();
        let entry = &recovered.get_config().entities.plugin_configs[0];
        assert!(!entry.enabled);
        assert!(!entry.trusted_web_granted);
        assert!(entry.granted_permissions.is_empty());
        assert!(!path.with_file_name("plugin-trust-recovery.json").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn damaged_plugin_transaction_cannot_block_startup() {
        let root = std::env::temp_dir()
            .join(format!("plugin_journal_failopen_{}", uuid::Uuid::new_v4()));
        let path = root.join("config.json");
        let mut manager = ConfigManager::new(Some(path.clone())).unwrap();
        manager
            .get_config_mut()
            .entities
            .plugin_configs
            .push(PluginConfigEntry {
                id: "com.example.keep".into(),
                install_generation: uuid::Uuid::new_v4().to_string(),
                enabled: true,
                trusted_web_granted: true,
                granted_permissions: vec!["http:request".into()],
                installed_at: Some(1),
                source: Some("dir".into()),
            update_url: None,
            });
        manager.save().unwrap();
        drop(manager);
        fs::create_dir_all(root.join("plugins")).unwrap();
        fs::write(root.join("plugin-transaction.json"), "corrupt").unwrap();

        let recovered = ConfigManager::new(Some(path.clone())).unwrap();
        let entry = &recovered.get_config().entities.plugin_configs[0];
        assert!(!entry.enabled);
        assert!(!entry.trusted_web_granted);
        assert!(entry.granted_permissions.is_empty());
        assert!(!root.join("plugin-transaction.json").exists());
        assert!(fs::read_dir(&root).unwrap().filter_map(|item| item.ok()).any(|item| {
            item.file_name()
                .to_string_lossy()
                .starts_with("plugin-transaction.json.corrupt-")
        }));
        drop(recovered);
        // The next start must be clean: no journal retry and no repeated reset.
        let second = ConfigManager::new(Some(path)).unwrap();
        let entry = &second.get_config().entities.plugin_configs[0];
        assert!(!entry.enabled);
        assert!(entry.granted_permissions.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn unsafe_trust_marker_cannot_block_startup() {
        let root = std::env::temp_dir()
            .join(format!("plugin_marker_unsafe_{}", uuid::Uuid::new_v4()));
        let path = root.join("config.json");
        let mut manager = ConfigManager::new(Some(path.clone())).unwrap();
        manager
            .get_config_mut()
            .entities
            .plugin_configs
            .push(PluginConfigEntry {
                id: "com.example.keep".into(),
                install_generation: uuid::Uuid::new_v4().to_string(),
                enabled: true,
                trusted_web_granted: true,
                granted_permissions: vec!["ui:view".into()],
                installed_at: Some(1),
                source: Some("zip".into()),
            update_url: None,
            });
        manager.save().unwrap();
        drop(manager);
        // A directory (or link) is not a valid marker; it must not be followed.
        fs::create_dir_all(root.join("plugin-trust-recovery.json")).unwrap();
        let recovered = ConfigManager::new(Some(path)).unwrap();
        let entry = &recovered.get_config().entities.plugin_configs[0];
        assert!(!entry.enabled);
        assert!(!entry.trusted_web_granted);
        assert!(entry.granted_permissions.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn session_snapshot_replaces_an_existing_snapshot() {
        let root = std::env::temp_dir().join(format!("hypercom_session_replace_{}", uuid::Uuid::new_v4()));
        let manager = ConfigManager::new(Some(root.join("config.json"))).unwrap();
        manager.save_session_snapshot("first").unwrap();
        manager.save_session_snapshot("second").unwrap();
        assert_eq!(manager.load_session_snapshot(), "second");
        assert!(!root.join("session.json.tmp").exists());
        fs::remove_dir_all(root).unwrap();
    }

    /// 0.3.1 真实 schema 的 config.json 夹具（全仓唯一一份手抄）。
    ///
    /// 有意保留此后被删除/取代的遗留 key：`configVersion`、`memoryLimitMb`、
    /// `memoryPerPortBudgetMb`、`hasSeenTour`；有意不含此后新增的字段
    /// （logIncludeTimestamp / logIncludeDirection / logSubdirMode /
    /// logNewFilePerSession / diagLogEnabled / portMeta / maxDisplayLines …）。
    /// 因此每个「旧 JSON 仍能反序列化」用例都从它出发，只用自己的补丁表达差异。
    const LEGACY_V0_CONFIG: &str = r#"{
        "configVersion": 1, "closeBehavior": "exit", "memoryLimitMb": 1024,
        "memoryPerPortBudgetMb": 200,
        "language": "zh-CN", "theme": "dark", "preventScreenOff": false,
        "preventSleep": false, "autoReconnect": false, "maxRetries": 3,
        "terminalFont": "Consolas, monospace", "terminalFontSize": 14,
        "uiFont": "Inter, sans-serif", "uiFontSize": 14,
        "defaultBaudRates": [9600, 19200, 38400, 57600, 115200, 921600],
        "defaultLineEnding": "\\r\\n", "sendPrefix": "SEND", "showPortType": true,
        "sendOnEnter": true, "quickSendInlineCount": 6, "timestampFormat": "absolute",
        "timestampMode": "perLine", "autoSaveLog": true, "logDirectory": "",
        "logFilenameFormat": "[com]-[datetime]", "logFormat": "string",
        "logEncoding": "UTF-8", "logSplitEnabled": true, "logSplitSizeMb": 100,
        "hasSeenTour": false, "restoreSession": true,
        "sendCommandSets": [], "highlightRuleSets": [], "protocolTemplates": [],
        "triggerRules": [], "portPresets": [], "portToolConfigs": [], "portGroups": []
    }"#;

    /// 在 `LEGACY_V0_CONFIG` 上做顶层浅合并补丁（`serde_json::json!` 增量）。
    fn legacy_json(patch: serde_json::Value) -> serde_json::Value {
        let mut base: serde_json::Value = serde_json::from_str(LEGACY_V0_CONFIG).unwrap();
        let base_obj = base.as_object_mut().unwrap();
        for (key, value) in patch.as_object().unwrap() {
            base_obj.insert(key.clone(), value.clone());
        }
        base
    }

    /// 旧 JSON（+ 可选补丁）→ AppConfig。
    fn legacy_config(patch: serde_json::Value) -> AppConfig {
        serde_json::from_value(legacy_json(patch)).unwrap()
    }

    fn bound(name: &str) -> (i64, i64) {
        let (_, min, max) = CONFIG_BOUNDS
            .iter()
            .find(|(n, _, _)| *n == name)
            .unwrap_or_else(|| panic!("missing bound {name}"));
        (*min, *max)
    }

    #[test]
    fn test_default_values() {
        let cfg = AppConfig::default();
        assert_eq!(cfg.quick_send_inline_count, 6);
        assert_eq!(cfg.close_behavior, "exit");
        // 终端缓冲区最大显示行数默认 100000 行，取代旧内存预算字段。
        assert_eq!(cfg.max_display_lines, 100000);
        assert_eq!(cfg.language, "zh-CN");
        assert_eq!(cfg.theme, "dark");
        assert!(!cfg.prevent_screen_off);
        assert!(!cfg.prevent_sleep);
        assert!(!cfg.auto_reconnect);
        assert_eq!(cfg.max_retries, 3);
        assert_eq!(cfg.terminal_font, DEFAULT_TERMINAL_FONT);
        assert_eq!(cfg.ui_font, DEFAULT_UI_FONT);
        assert_eq!(cfg.terminal_font_size, 14);
        assert_eq!(cfg.ui_scale_percent, 100);
        assert_eq!(
            cfg.default_baud_rates,
            vec![9600, 19200, 38400, 57600, 115200, 921600]
        );
        // issue #7-3：发送提示前缀默认留空（终端已有 TX/RX 方向标识）
        assert_eq!(cfg.send_prefix, "");
        assert_eq!(cfg.timestamp_mode, "perLine");
        assert!(cfg.auto_save_log);
        assert_eq!(cfg.log_format, "string");
        assert_eq!(cfg.log_encoding, "UTF-8");
        assert!(cfg.log_split_enabled);
        assert_eq!(cfg.log_split_size_mb, 100);
        // issue #5-10：日志子目录策略默认按日期分文件夹
        assert_eq!(cfg.log_subdir_mode, "date");
        assert!(cfg.restore_session);
        assert!(cfg.diag_log_enabled);
        assert_eq!(cfg.plugin_theme_id, None);
        assert_eq!(cfg.right_dock_view, None);
        assert_eq!(cfg.quick_send_view, None);
        assert!(!cfg.ignore_empty_chars);
        assert_eq!(cfg.file_send_chunk_size, 1024);
        assert_eq!(cfg.file_send_delay_ms, 10);
        assert_eq!(cfg.flow_pulse_ms, 100);
        assert_eq!(cfg.tty_scrollback, 5000);
    }

    #[test]
    fn test_default_entities_are_empty() {
        let cfg = AppConfig::default();
        assert!(cfg.entities.send_command_sets.is_empty());
        assert!(cfg.entities.highlight_rule_sets.is_empty());
        assert!(cfg.entities.protocol_templates.is_empty());
        assert!(cfg.entities.trigger_rules.is_empty());
        assert!(cfg.entities.port_presets.is_empty());
        assert!(cfg.entities.port_tool_configs.is_empty());
        assert!(cfg.entities.port_groups.is_empty());
        assert!(cfg.entities.port_meta.is_empty());
        assert!(cfg.entities.plugin_configs.is_empty());
    }

    #[test]
    fn test_json_roundtrip() {
        let cfg = AppConfig::default();
        let json = serde_json::to_string(&cfg).unwrap();
        let parsed: AppConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.close_behavior, cfg.close_behavior);
        assert_eq!(parsed.max_display_lines, cfg.max_display_lines);
        assert_eq!(parsed.language, cfg.language);
        assert_eq!(parsed.auto_save_log, cfg.auto_save_log);
        assert_eq!(parsed.log_encoding, cfg.log_encoding);
    }

    #[test]
    fn test_json_camel_case_and_flat_entities() {
        let cfg = AppConfig::default();
        let json = serde_json::to_string(&cfg).unwrap();
        for key in [
            "closeBehavior",
            "maxDisplayLines",
            "autoSaveLog",
            "logFormat",
            "logEncoding",
            "terminalFontSize",
            "uiScalePercent",
            "autoReconnect",
            "maxRetries",
            "restoreSession",
            "quickSendInlineCount",
            "diagLogEnabled",
            "logIncludeTimestamp",
            "logIncludeDirection",
            "logSubdirMode",
            "ignoreEmptyChars",
            "fileSendChunkSize",
            "fileSendDelayMs",
            "flowPulseMs",
            "ttyScrollback",
        ] {
            assert!(json.contains(key), "missing {} in JSON", key);
        }
        // 实体数组必须仍是顶层 key（#[serde(flatten)]）——嵌套会破坏 config.json 线格式。
        for key in [
            "sendCommandSets",
            "highlightRuleSets",
            "protocolTemplates",
            "triggerRules",
            "portPresets",
            "portToolConfigs",
            "portGroups",
            "portMeta",
            "pluginConfigs",
        ] {
            assert!(json.contains(key), "missing flattened entity key {} in JSON", key);
        }
        assert!(!json.contains("\"entities\""), "entities must be flattened: {json}");
        // 实体数组形态（非嵌套对象）时值也是数组字面量。
        assert!(json.contains("\"portGroups\":[]"), "got: {json}");
        // session_snapshot 不应出现在 config JSON 中
        assert!(!json.contains("sessionSnapshot"), "sessionSnapshot must not be in config.json");
        // configVersion 已删除（迁移只靠 serde default + strip_legacy_*）
        assert!(!json.contains("configVersion"), "configVersion must be gone: {json}");
    }

    #[test]
    fn legacy_font_pair_migrates_only_when_both_explicit_old_values() {
        let (migrated, did_migrate) =
            parse_config_value(legacy_json(serde_json::json!({}))).unwrap();
        assert!(did_migrate);
        assert_eq!(migrated.ui_font, DEFAULT_UI_FONT);
        assert_eq!(migrated.terminal_font, DEFAULT_TERMINAL_FONT);

        // One old value alone must not trigger a pair migration, even when the
        // other field is explicitly present with a user-selected stack.
        let (only_one_old, did_migrate) = parse_config_value(legacy_json(serde_json::json!({
            "terminalFont": "Fira Code, monospace"
        })))
        .unwrap();
        assert!(!did_migrate);
        assert_eq!(only_one_old.ui_font, LEGACY_UI_FONT);
        assert_eq!(only_one_old.terminal_font, "Fira Code, monospace");
    }

    #[test]
    fn legacy_font_non_old_values_are_preserved() {
        let (config, did_migrate) = parse_config_value(legacy_json(serde_json::json!({
            "uiFont": "Arial, sans-serif",
            "terminalFont": "Cascadia Mono, monospace"
        })))
        .unwrap();
        assert!(!did_migrate);
        assert_eq!(config.ui_font, "Arial, sans-serif");
        assert_eq!(config.terminal_font, "Cascadia Mono, monospace");
    }

    #[test]
    fn legacy_font_missing_fields_use_new_defaults_without_migration() {
        let mut value = legacy_json(serde_json::json!({}));
        let object = value.as_object_mut().unwrap();
        object.remove("uiFont");
        object.remove("terminalFont");

        let (config, did_migrate) = parse_config_value(value).unwrap();
        assert!(!did_migrate);
        assert_eq!(config.ui_font, DEFAULT_UI_FONT);
        assert_eq!(config.terminal_font, DEFAULT_TERMINAL_FONT);
    }

    #[test]
    fn legacy_font_migration_persists_to_disk_and_bumps_revision() {
        let root = std::env::temp_dir().join(format!(
            "hypercom_font_migration_{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("config.json");
        let legacy = legacy_json(serde_json::json!({ "revision": 9 }));
        fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();

        let manager = ConfigManager::new(Some(path.clone())).unwrap();
        assert_eq!(manager.get_config().revision, 10);
        assert_eq!(manager.get_config().ui_font, DEFAULT_UI_FONT);
        assert_eq!(manager.get_config().terminal_font, DEFAULT_TERMINAL_FONT);

        let persisted: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(persisted["revision"], 10);
        assert_eq!(persisted["uiFont"], DEFAULT_UI_FONT);
        assert_eq!(persisted["terminalFont"], DEFAULT_TERMINAL_FONT);
        let backup = path.with_extension("json.bak");
        let persisted_backup: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(backup).unwrap()).unwrap();
        assert_eq!(persisted_backup["revision"], 10);
        assert_eq!(persisted_backup["uiFont"], DEFAULT_UI_FONT);
        assert_eq!(persisted_backup["terminalFont"], DEFAULT_TERMINAL_FONT);
        drop(manager);

        // The persisted pair is no longer legacy, so a second load is idempotent
        // and does not increment the revision again.
        let second = ConfigManager::new(Some(path.clone())).unwrap();
        assert_eq!(second.get_config().revision, 10);
        assert_eq!(second.get_config().ui_font, DEFAULT_UI_FONT);
        assert_eq!(second.get_config().terminal_font, DEFAULT_TERMINAL_FONT);
        drop(second);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn config_manager_preserves_partial_missing_and_custom_font_configs() {
        let mut missing_terminal = legacy_json(serde_json::json!({}));
        missing_terminal
            .as_object_mut()
            .unwrap()
            .remove("terminalFont");
        let mut missing_ui = legacy_json(serde_json::json!({}));
        missing_ui.as_object_mut().unwrap().remove("uiFont");

        let cases: Vec<(&str, serde_json::Value, &str, &str)> = vec![
            (
                "only_ui_old",
                legacy_json(serde_json::json!({
                    "terminalFont": "Fira Code, monospace"
                })),
                LEGACY_UI_FONT,
                "Fira Code, monospace",
            ),
            (
                "only_terminal_old",
                legacy_json(serde_json::json!({ "uiFont": "Arial, sans-serif" })),
                "Arial, sans-serif",
                LEGACY_TERMINAL_FONT,
            ),
            (
                "missing_terminal",
                missing_terminal,
                LEGACY_UI_FONT,
                DEFAULT_TERMINAL_FONT,
            ),
            (
                "missing_ui",
                missing_ui,
                DEFAULT_UI_FONT,
                LEGACY_TERMINAL_FONT,
            ),
            (
                "custom",
                legacy_json(serde_json::json!({
                    "uiFont": "Arial, sans-serif",
                    "terminalFont": "Cascadia Mono, monospace"
                })),
                "Arial, sans-serif",
                "Cascadia Mono, monospace",
            ),
        ];

        for (name, raw, expected_ui, expected_terminal) in cases {
            let root = std::env::temp_dir().join(format!(
                "hypercom_font_no_migration_{}_{}",
                name,
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&root).unwrap();
            let path = root.join("config.json");
            fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();

            let manager = ConfigManager::new(Some(path.clone())).unwrap();
            assert_eq!(manager.get_config().revision, 0, "case {name}");
            assert_eq!(manager.get_config().ui_font, expected_ui, "case {name}");
            assert_eq!(
                manager.get_config().terminal_font,
                expected_terminal,
                "case {name}"
            );
            drop(manager);

            // No migration means no startup write: the raw config (including any
            // missing field) remains byte-for-value unchanged and no backup exists.
            let persisted: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(persisted, raw, "case {name}");
            assert!(!path.with_extension("json.bak").exists(), "case {name}");
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn test_legacy_json_deserializes_with_defaults_for_new_fields() {
        // 0.3.1 的真实 config.json（无本轮之后新增的任何字段）必须能完整反序列化，
        // 且每个新字段回退到 impl Default 的值（容器级 #[serde(default)]）。
        let cfg = legacy_config(serde_json::json!({}));
        assert_eq!(cfg.revision, 0);
        assert_eq!(cfg.ui_scale_percent, 100);
        assert!(cfg.entities.plugin_configs.is_empty());
        assert!(cfg.log_include_timestamp);
        assert!(cfg.log_include_direction);
        assert_eq!(cfg.log_subdir_mode, "date");
        assert!(!cfg.log_new_file_per_session);
        assert!(cfg.diag_log_enabled);
        assert_eq!(cfg.update_check_mode, "stable");
        // 旧 memoryLimitMb 被 maxDisplayLines 取代 → 取默认 100000
        assert_eq!(cfg.max_display_lines, 100000);
        // issue #13 背景图字段
        assert!(!cfg.background_image_enabled);
        assert_eq!(cfg.background_image_opacity, 50);
        assert_eq!(cfg.background_image_blur, 0);
        assert!(!cfg.clear_send_input_after_send);
        // 旧 JSON 无 portMeta → 空列表
        assert!(cfg.entities.port_meta.is_empty());
        // 旧 JSON 的实体数组仍按顶层 key 反序列化（flatten 读路径）
        assert!(cfg.entities.send_command_sets.is_empty());
        assert!(cfg.entities.port_groups.is_empty());
    }

    #[test]
    fn test_legacy_json_with_patched_entities_roundtrips() {
        // 补丁式增量：旧 JSON + 新增字段/新增实体，反序列化后逐项可用并在序列化时回到顶层。
        let cfg = legacy_config(serde_json::json!({
            "logSubdirMode": "port",
            "logIncludeTimestamp": false,
            "portMeta": [{"portId": "COM3", "alias": "温度计", "isHidden": true, "mode": "tty"}],
            "portGroups": [{"id": "g1", "name": "开发板", "isExpanded": true,
                            "portIds": ["COM1", "COM12"], "order": 0}],
        }));
        assert_eq!(cfg.log_subdir_mode, "port");
        assert!(!cfg.log_include_timestamp);
        assert_eq!(cfg.entities.port_meta[0].alias.as_deref(), Some("温度计"));
        assert_eq!(cfg.entities.port_meta[0].mode.as_deref(), Some("tty"));
        assert_eq!(cfg.entities.port_groups[0].port_ids.len(), 2);
        let serialized = serde_json::to_value(&cfg).unwrap();
        assert!(serialized.get("portMeta").is_some(), "got: {serialized}");
        assert!(serialized.get("portGroups").is_some(), "got: {serialized}");
        assert!(serialized.get("entities").is_none(), "got: {serialized}");
    }

    #[test]
    fn test_legacy_memory_budget_keys_are_stripped() {
        // 升级兼容：含 memoryLimitMb / memoryPerPortBudgetMb 的旧 config.json
        // 走剥离逻辑后，AppConfig 不再携带这两个字段，maxDisplayLines 回退默认。
        let value = strip_legacy_memory_budget_keys(LEGACY_V0_CONFIG)
            .expect("legacy JSON must parse as Value");
        let parsed: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(parsed.max_display_lines, 100000);
        // 序列化结果不含旧 key（剥离后物理移除，下次 save 落盘即无）
        let serialized = serde_json::to_string(&parsed).unwrap();
        assert!(!serialized.contains("memoryLimitMb"), "got: {serialized}");
        assert!(!serialized.contains("memoryPerPortBudgetMb"), "got: {serialized}");
        // 剥离逻辑对非 JSON 输入返回 None（调用方据此走 .bak 恢复）
        assert!(strip_legacy_memory_budget_keys("not json").is_none());
    }

    #[test]
    fn test_legacy_serial_enums_are_normalized_on_load() {
        // 升级归一化：旧版 UI 允许 serialport 无法表达的帧格式（校验位 Mark/Space、
        // 停止位 OnePointFive），本轮收窄枚举后这些值会让开串口直接报
        // "Unsupported parity"。走真实加载路径（ConfigManager::new）断言：非法字段被
        // 收敛到合法集合，而**同一实体与同一配置的其它字段一个都不许被改**。
        let dir = std::env::temp_dir().join(format!(
            "hypercom_test_legacy_serial_enums_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let config_path = dir.join("config.json");
        let legacy = legacy_json(serde_json::json!({
            "closeBehavior": "minimize",
            "portPresets": [
                {"id": "p1", "name": "厂商默认", "baudRate": 9600, "dataBits": 9,
                 "parity": "Mark", "stopBits": "OnePointFive", "handshake": "RTS",
                 "dtr": true, "rts": false},
                {"id": "p2", "name": "合法值不动", "baudRate": 115200, "dataBits": 7,
                 "parity": "Even", "stopBits": "Two", "handshake": "XonXoff",
                 "dtr": false, "rts": true}
            ]
        }));
        fs::write(&config_path, serde_json::to_string(&legacy).unwrap()).unwrap();

        let mgr = ConfigManager::new(Some(config_path.clone())).unwrap();
        let cfg = mgr.get_config();

        let migrated = &cfg.entities.port_presets[0];
        assert_eq!(migrated.parity, "None");
        assert_eq!(migrated.stop_bits, "One");
        assert_eq!(migrated.data_bits, 8);
        assert_eq!(migrated.handshake, "None");
        // 归一化只碰非法字段，其余原样保留
        assert_eq!(migrated.id, "p1");
        assert_eq!(migrated.name, "厂商默认");
        assert_eq!(migrated.baud_rate, 9600);
        assert!(migrated.dtr);
        assert!(!migrated.rts);
        // 标量设置不受影响
        assert_eq!(cfg.close_behavior, "minimize");

        // 已合法的一条逐字段原样（归一化幂等、不误伤合法取值，含非 8 的合法数据位）
        let intact = &cfg.entities.port_presets[1];
        assert_eq!(intact.parity, "Even");
        assert_eq!(intact.stop_bits, "Two");
        assert_eq!(intact.data_bits, 7);
        assert_eq!(intact.handshake, "XonXoff");
        assert_eq!(intact.baud_rate, 115200);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_wait_steps_are_folded_on_load() {
        // 撤销独立的「等待步骤」后，旧的 `kind == "wait"` 行必须在加载期折叠成新模型：
        // 中间 wait 累加到前一条命令的 delay，末尾 wait 累加到 set 的 loopDelay，
        // 唯一/第一条没有前一条可挂 → 丢弃，未知 kind 原样保留；删除后 order 重排 0..n。
        let dir = std::env::temp_dir().join(format!(
            "hypercom_test_legacy_wait_steps_{}",
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let config_path = dir.join("config.json");
        let legacy = legacy_json(serde_json::json!({
            "sendCommandSets": [
                {
                    "id": "middle", "name": "中间 wait", "isLoop": false, "loopDelay": 1000,
                    "commands": [
                        {"id": "a", "name": "A", "order": 0, "delay": 100, "type": "string", "content": "A", "appendLineEnding": "None"},
                        {"id": "w1", "name": "Wait", "order": 1, "delay": 0, "type": "string", "content": "", "appendLineEnding": "None", "kind": "wait", "durationMs": 250},
                        {"id": "b", "name": "B", "order": 2, "delay": 50, "type": "string", "content": "B", "appendLineEnding": "None"}
                    ]
                },
                {
                    "id": "trailing", "name": "末尾 wait", "isLoop": true, "loopDelay": 300,
                    "commands": [
                        {"id": "c", "name": "C", "order": 5, "delay": 30, "type": "string", "content": "C", "appendLineEnding": "None"},
                        {"id": "w2", "name": "Wait", "order": 9, "delay": 0, "type": "string", "content": "", "appendLineEnding": "None", "kind": "wait", "durationMs": 400}
                    ]
                },
                {
                    "id": "only", "name": "唯一 wait", "isLoop": false, "loopDelay": 700,
                    "commands": [
                        {"id": "w3", "name": "Wait", "order": 0, "delay": 0, "type": "string", "content": "", "appendLineEnding": "None", "kind": "wait", "durationMs": 500}
                    ]
                },
                {
                    "id": "leading", "name": "首条 wait", "isLoop": false, "loopDelay": 40,
                    "commands": [
                        {"id": "w4", "name": "Wait", "order": 0, "delay": 0, "type": "string", "content": "", "appendLineEnding": "None", "kind": "wait", "durationMs": 60},
                        {"id": "d", "name": "D", "order": 1, "delay": 20, "type": "string", "content": "D", "appendLineEnding": "None"}
                    ]
                },
                {
                    "id": "unknown", "name": "未知 kind", "isLoop": false, "loopDelay": 80,
                    "commands": [
                        {"id": "e", "name": "E", "order": 0, "delay": 10, "type": "string", "content": "E", "appendLineEnding": "None"},
                        {"id": "f", "name": "F", "order": 1, "delay": 0, "type": "string", "content": "", "appendLineEnding": "None", "kind": "futureAction", "durationMs": 999}
                    ]
                }
            ]
        }));
        fs::write(&config_path, serde_json::to_string(&legacy).unwrap()).unwrap();

        let mut mgr = ConfigManager::new(Some(config_path.clone())).unwrap();
        let sets = &mgr.get_config().entities.send_command_sets;

        // 中间 wait：行消失，时长累加到前一条命令的 delay，order 重排为 0..n
        let middle = &sets[0];
        assert_eq!(middle.loop_delay, 1000, "中置 wait 不改 loopDelay");
        assert_eq!(middle.commands.len(), 2);
        assert_eq!(middle.commands[0].id, "a");
        assert_eq!(middle.commands[0].delay, 350);
        assert_eq!(middle.commands[1].id, "b");
        assert_eq!(middle.commands[1].delay, 50);
        assert_eq!(
            middle.commands.iter().map(|c| c.order).collect::<Vec<_>>(),
            vec![0, 1]
        );

        // 末尾 wait：行消失，时长累加到 set 的 loopDelay，剩余 order 重排
        let trailing = &sets[1];
        assert_eq!(trailing.loop_delay, 700);
        assert_eq!(trailing.commands.len(), 1);
        assert_eq!(trailing.commands[0].id, "c");
        assert_eq!(trailing.commands[0].delay, 30);
        assert_eq!(trailing.commands[0].order, 0);

        // 唯一 wait：没有前一条可挂 → 整条丢弃，loopDelay 不被改写
        let only = &sets[2];
        assert_eq!(only.loop_delay, 700);
        assert!(only.commands.is_empty());

        // 首条 wait 同样丢弃，且不把时长挪到后面的命令上（时序不变形）
        let leading = &sets[3];
        assert_eq!(leading.loop_delay, 40);
        assert_eq!(leading.commands.len(), 1);
        assert_eq!(leading.commands[0].id, "d");
        assert_eq!(leading.commands[0].delay, 20);
        assert_eq!(leading.commands[0].order, 0);

        // 未知 kind 原样保留（既有契约：执行期显式拒绝，加载期不动），行数不减
        let unknown = &sets[4];
        assert_eq!(unknown.commands.len(), 2);
        assert_eq!(unknown.commands[1].kind.as_deref(), Some("futureAction"));
        assert_eq!(unknown.commands[1].duration_ms, Some(999));
        assert_eq!(unknown.commands[1].delay, 0);
        assert_eq!(
            unknown.commands.iter().map(|c| c.order).collect::<Vec<_>>(),
            vec![0, 1]
        );

        // 幂等：落盘后的归一化结果再次加载不再变化（不会二次累加）
        mgr.save().unwrap();
        drop(mgr);
        let reloaded = ConfigManager::new(Some(config_path)).unwrap();
        let sets = &reloaded.get_config().entities.send_command_sets;
        assert_eq!(sets[0].commands.len(), 2);
        assert_eq!(sets[0].commands[0].delay, 350);
        assert_eq!(sets[1].loop_delay, 700);
        assert!(sets[2].commands.is_empty());

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn legacy_bookmark_action_is_normalized_in_the_loaded_baseline() {
        let dir = std::env::temp_dir().join(format!("hypercom_trigger_migration_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        let raw = legacy_json(serde_json::json!({
            "triggerRules": [
                {"id":"legacy", "name":"keep name", "pattern":"ready", "isRegex":false,
                 "matchType":"contains", "actionType":"bookmark", "actionContent":"keep content",
                 "actionIsHex":false, "isEnabled":true},
                {"id":"current", "name":"current", "pattern":"ok", "isRegex":false,
                 "matchType":"contains", "actionType":"alert", "actionContent":"unchanged",
                 "actionIsHex":false, "isEnabled":false}
            ]
        }));
        fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
        let mut manager = ConfigManager::new(Some(path.clone())).unwrap();
        let rules = &manager.get_config().entities.trigger_rules;
        assert_eq!(rules[0].action_type, "alert");
        assert_eq!(rules[0].name, "keep name");
        assert_eq!(rules[0].action_content, "keep content");
        assert_eq!(rules[1].action_type, "alert");
        assert!(!rules[1].is_enabled);
        manager.save().unwrap();
        let reloaded = ConfigManager::new(Some(path)).unwrap();
        assert_eq!(serde_json::to_value(&manager.get_config().entities.trigger_rules).unwrap(),
            serde_json::to_value(&reloaded.get_config().entities.trigger_rules).unwrap());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn test_trigger_rule_port_id_optional() {
        // issue #3-1：旧 config.json 的 trigger 规则没有 portId，反序列化回退 None；
        // 新规则带 portId 时 camelCase 序列化往返一致。
        let old_rule: TriggerRuleEntry = serde_json::from_str(
            r#"{"id":"r1","name":"n","pattern":"p","isRegex":false,
                "matchType":"contains","actionType":"alert",
                "actionContent":"","actionIsHex":false,"isEnabled":true}"#,
        )
        .unwrap();
        assert!(old_rule.port_id.is_none());

        let rule = TriggerRuleEntry {
            port_id: Some("COM3".to_string()),
            ..old_rule
        };
        let json = serde_json::to_string(&rule).unwrap();
        assert!(json.contains(r#""portId":"COM3""#), "got: {json}");
    }

    #[test]
    fn trigger_fields_normalize_to_match_type_and_port_scope() {
        let mut cfg = AppConfig::default();
        cfg.entities.trigger_rules.push(TriggerRuleEntry {
            id: "legacy".into(),
            name: "legacy".into(),
            pattern: "[literal".into(),
            is_regex: true,
            match_type: "contains".into(),
            action_type: "bookmark".into(),
            action_content: String::new(),
            action_is_hex: false,
            is_enabled: true,
            port_id: Some("  COM3  ".into()),
        });
        ConfigManager::validate_and_clamp(&mut cfg);
        let rule = &cfg.entities.trigger_rules[0];
        assert!(!rule.is_regex);
        assert_eq!(rule.match_type, "contains");
        assert_eq!(rule.action_type, "alert");
        assert_eq!(rule.port_id.as_deref(), Some("COM3"));

        cfg.entities.trigger_rules[0].match_type = "regex".into();
        cfg.entities.trigger_rules[0].is_regex = false;
        cfg.entities.trigger_rules[0].port_id = Some(" \t ".into());
        ConfigManager::validate_and_clamp(&mut cfg);
        let rule = &cfg.entities.trigger_rules[0];
        assert!(rule.is_regex);
        assert_eq!(rule.port_id, None);
    }

    #[test]
    fn test_validate_and_clamp_enums() {
        let mut cfg = AppConfig {
            log_encoding: "INVALID".to_string(),
            default_line_ending: "BAD".to_string(),
            log_format: "xml".to_string(),
            log_subdir_mode: "monthly".to_string(),
            close_behavior: "explode".to_string(),
            // issue #12：非法自动更新模式收敛回 stable
            update_check_mode: "beta".to_string(),
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut cfg);
        assert_eq!(cfg.log_encoding, "UTF-8");
        assert_eq!(cfg.default_line_ending, "\\r\\n");
        assert_eq!(cfg.log_format, "string");
        assert_eq!(cfg.log_subdir_mode, "date");
        assert_eq!(cfg.update_check_mode, "stable");
        assert_eq!(cfg.close_behavior, "exit");
    }

    #[test]
    fn test_validate_and_clamp_uses_config_bounds_table() {
        // 收敛结果必须等于 CONFIG_BOUNDS 里写的边界值本身——即边界只有一张表，
        // 散落的 clamp 字面量被删除。越界输入（含 i64::MAX 级别的溢出边界）全部收敛。
        let mut cfg = AppConfig {
            terminal_font_size: u32::MAX,
            ui_font_size: 0,
            ui_scale_percent: u32::MAX,
            max_display_lines: 1,
            max_retries: u8::MAX,
            log_split_size_mb: 0,
            quick_send_inline_count: u32::MAX,
            background_image_opacity: u32::MAX,
            background_image_blur: u32::MAX,
            file_send_chunk_size: 0,
            file_send_delay_ms: u32::MAX,
            flow_pulse_ms: 0,
            tty_scrollback: u32::MAX,
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut cfg);
        assert_eq!(cfg.terminal_font_size as i64, bound("terminalFontSize").1);
        assert_eq!(cfg.ui_font_size as i64, bound("uiFontSize").0);
        assert_eq!(cfg.ui_scale_percent as i64, bound("uiScalePercent").1);
        assert_eq!(cfg.max_display_lines as i64, bound("maxDisplayLines").0);
        assert_eq!(cfg.max_retries as i64, bound("maxRetries").1);
        assert_eq!(cfg.log_split_size_mb as i64, bound("logSplitSizeMb").0);
        assert_eq!(cfg.quick_send_inline_count as i64, bound("quickSendInlineCount").1);
        assert_eq!(cfg.background_image_opacity as i64, bound("backgroundImageOpacity").1);
        assert_eq!(cfg.background_image_blur as i64, bound("backgroundImageBlur").1);
        assert_eq!(cfg.file_send_chunk_size as i64, bound("fileSendChunkSize").0);
        assert_eq!(cfg.file_send_delay_ms as i64, bound("fileSendDelayMs").1);
        assert_eq!(cfg.flow_pulse_ms as i64, bound("flowPulseMs").0);
        assert_eq!(cfg.tty_scrollback as i64, bound("ttyScrollback").1);
    }

    #[test]
    fn test_config_bounds_shape() {
        // 表形状：13 项、名字唯一、min <= max。前端 bounds.test.ts 按同一顺序逐项断言数值。
        let names: Vec<&str> = CONFIG_BOUNDS.iter().map(|(n, _, _)| *n).collect();
        assert_eq!(
            names,
            vec![
                "terminalFontSize",
                "uiFontSize",
                "uiScalePercent",
                "maxDisplayLines",
                "maxRetries",
                "logSplitSizeMb",
                "quickSendInlineCount",
                "backgroundImageOpacity",
                "backgroundImageBlur",
                "fileSendChunkSize",
                "fileSendDelayMs",
                "flowPulseMs",
                "ttyScrollback",
            ]
        );
        let unique: BTreeSet<&str> = names.iter().copied().collect();
        assert_eq!(unique.len(), names.len(), "duplicate bound name");
        for (name, min, max) in CONFIG_BOUNDS {
            assert!(min <= max, "inverted bound for {name}");
        }
    }

    #[test]
    fn test_plugin_proxy_clamp() {
        // issue #17：trim 前后空白；开启但无有效 URL → 视为未设置（降级直连），
        // 避免 plugin_http 用空串拼出非法代理报错。
        let mut cfg = AppConfig {
            plugin_proxy_enabled: true,
            plugin_proxy: "   ".to_string(),
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut cfg);
        assert_eq!(cfg.plugin_proxy, "");
        assert!(!cfg.plugin_proxy_enabled);

        let mut cfg = AppConfig {
            plugin_proxy_enabled: true,
            plugin_proxy: "  http://user:pass@proxy:8080  ".to_string(),
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut cfg);
        assert_eq!(cfg.plugin_proxy, "http://user:pass@proxy:8080");
        assert!(cfg.plugin_proxy_enabled);

        // 关闭态保留 URL（无害），不强制清空。
        let mut cfg = AppConfig {
            plugin_proxy_enabled: false,
            plugin_proxy: "http://proxy:8080".to_string(),
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut cfg);
        assert_eq!(cfg.plugin_proxy, "http://proxy:8080");
    }

    #[test]
    fn test_validate_and_clamp_port_meta_mode() {
        // issue #11：合法模式保留，非法/残留值收敛回 trx。
        let mut cfg = AppConfig {
            entities: Entities {
                port_meta: vec![
                    PortMetaEntry {
                        port_id: "COM1".into(),
                        alias: None,
                        is_hidden: false,
                        mode: Some("tty".into()),
                        display_view: None,
                    },
                    PortMetaEntry {
                        port_id: "COM2".into(),
                        alias: None,
                        is_hidden: false,
                        mode: Some("bogus".into()),
                        display_view: None,
                    },
                    PortMetaEntry {
                        port_id: "COM3".into(),
                        alias: None,
                        is_hidden: false,
                        mode: None,
                        display_view: None,
                    },
                ],
                ..Entities::default()
            },
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut cfg);
        assert_eq!(cfg.entities.port_meta[0].mode.as_deref(), Some("tty"));
        assert_eq!(cfg.entities.port_meta[1].mode.as_deref(), Some("trx"));
        assert_eq!(cfg.entities.port_meta[2].mode, None);
    }

    #[test]
    fn test_entity_types_camel_case_serialization() {
        let cmd = SendCommandEntry {
            id: "c1".into(),
            name: "Ping".into(),
            order: 0,
            delay: 100,
            cmd_type: "string".into(),
            content: "AT".into(),
            append_line_ending: "\\r\\n".into(),
            kind: None,
            duration_ms: None,
            baud_rate: None,
        };
        let json = serde_json::to_string(&cmd).unwrap();
        assert!(json.contains("\"type\":\"string\""), "cmd_type should serialize as 'type': {}", json);
        assert!(json.contains("\"appendLineEnding\""), "should be camelCase: {}", json);
        assert!(!json.contains("cmd_type"), "should not contain snake_case key: {}", json);

        let preset = PortPresetEntry {
            id: "p1".into(),
            name: "Modbus".into(),
            baud_rate: 19200,
            data_bits: 8,
            parity: "Even".into(),
            stop_bits: "One".into(),
            handshake: "None".into(),
            dtr: true,
            rts: false,
        };
        let json = serde_json::to_string(&preset).unwrap();
        assert!(json.contains("\"baudRate\""), "should be camelCase: {}", json);
        assert!(json.contains("\"dtr\":true"), "dtr should be bool: {}", json);
    }

    #[test]
    fn test_legacy_send_command_roundtrip_keeps_wire_shape() {
        let original = serde_json::json!({
            "id": "legacy", "name": "Ping", "order": 3, "delay": 125,
            "type": "hex", "content": "AA 55", "appendLineEnding": "None"
        });
        let command: SendCommandEntry = serde_json::from_value(original.clone()).unwrap();
        assert_eq!(command.kind, None);
        assert_eq!(command.duration_ms, None);
        assert_eq!(command.baud_rate, None);
        assert_eq!(serde_json::to_value(command).unwrap(), original);

        let set: SendCommandSetEntry = serde_json::from_value(serde_json::json!({
            "id": "legacy-set", "name": "Legacy", "isLoop": true,
            "loopDelay": 750, "commands": [original]
        })).unwrap();
        assert_eq!(set.repeat_count, 0);
        assert_eq!(set.loop_delay, 750);
        assert_eq!(set.commands[0].delay, 125);
        assert_eq!(set.commands[0].order, 3);
    }

    #[test]
    fn test_flow_command_optional_fields_roundtrip() {
        for (kind, extra) in [
            ("send", serde_json::json!({})),
            ("wait", serde_json::json!({ "durationMs": 200 })),
            ("setParams", serde_json::json!({ "baudRate": 230400 })),
            ("futureAction", serde_json::json!({ "durationMs": 500, "baudRate": 460800 })),
        ] {
            let mut original = serde_json::json!({
                "id": "step", "name": "Step", "order": 0, "delay": 0,
                "type": "string", "content": "", "appendLineEnding": "None", "kind": kind
            });
            original.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            let command: SendCommandEntry = serde_json::from_value(original.clone()).unwrap();
            assert_eq!(command.kind.as_deref(), Some(kind));
            assert_eq!(serde_json::to_value(command).unwrap(), original);
        }
    }

    #[test]
    fn test_unknown_flow_kind_does_not_reset_app_config() {
        let mut config = legacy_config(serde_json::json!({
            "theme": "light",
            "sendCommandSets": [{
                "id": "future-set", "name": "Future", "isLoop": false,
                "loopDelay": 100, "repeatCount": 2,
                "commands": [{
                    "id": "future", "name": "Unsupported", "order": 0, "delay": 0,
                    "type": "string", "content": "", "appendLineEnding": "None",
                    "kind": "futureAction", "durationMs": -1, "baudRate": 0
                }]
            }]
        }));
        ConfigManager::validate_and_clamp(&mut config);
        assert_eq!(config.theme, "light");
        let command = &config.entities.send_command_sets[0].commands[0];
        assert_eq!(command.kind.as_deref(), Some("futureAction"));
        // Preserve invalid action values for explicit editor/run rejection rather than
        // silently changing the intended operation while loading unrelated settings.
        assert_eq!(command.duration_ms, Some(-1));
        assert_eq!(command.baud_rate, Some(0));
        let restored: AppConfig = serde_json::from_value(serde_json::to_value(&config).unwrap()).unwrap();
        assert_eq!(restored.entities.send_command_sets[0].commands[0].kind.as_deref(), Some("futureAction"));
        assert_eq!(restored.entities.send_command_sets[0].repeat_count, 2);
    }

    #[test]
    fn test_port_group_entry_camel_case_serialization() {
        let group = PortGroupEntry {
            id: "group-1".into(),
            name: "开发板".into(),
            is_expanded: true,
            port_ids: vec!["COM1".into(), "COM12".into()],
            order: 0,
        };
        let json = serde_json::to_string(&group).unwrap();
        assert!(json.contains("\"isExpanded\":true"), "should be camelCase: {}", json);
        assert!(json.contains("\"portIds\""), "should be camelCase: {}", json);
        assert!(!json.contains("port_ids"), "should not contain snake_case key: {}", json);
        // 完整往返
        let parsed: PortGroupEntry = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.port_ids, vec!["COM1".to_string(), "COM12".to_string()]);
    }

    #[test]
    fn test_port_meta_entry_roundtrip_and_defaults() {
        // 带备注名 + 隐藏 + 工作模式的完整往返（camelCase，issue #11 mode 字段）。
        let meta = PortMetaEntry {
            port_id: "COM3".into(),
            alias: Some("温度计".into()),
            is_hidden: true,
            mode: Some("tty".into()),
            display_view: Some(DisplayView { plugin_id: "com.example.view".into(), install_generation: "generation-1".into(), view_id: "table".into() }),
        };
        let json = serde_json::to_string(&meta).unwrap();
        assert!(json.contains("\"portId\":\"COM3\""), "got: {}", json);
        assert!(json.contains("\"alias\":\"温度计\""), "got: {}", json);
        assert!(json.contains("\"isHidden\":true"), "got: {}", json);
        assert!(json.contains("\"mode\":\"tty\""), "got: {}", json);
        let parsed: PortMetaEntry = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.port_id, "COM3");
        assert_eq!(parsed.alias.as_deref(), Some("温度计"));
        assert!(parsed.is_hidden);
        assert_eq!(parsed.mode.as_deref(), Some("tty"));
        assert_eq!(parsed.display_view, meta.display_view);
        assert!(json.contains("\"displayView\""));

        // 旧版 config.json 缺 mode 字段 → 反序列化回退 None（= trx）。
        let legacy_json = r#"{"portId":"COM3","alias":"温度计","isHidden":true}"#;
        let legacy: PortMetaEntry = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(legacy.mode, None);
        assert_eq!(legacy.display_view, None);

        // 前端发送的 mode 携带来回往返不丢（修复前 serde 静默丢弃未知字段）。
        let frontend_json = r#"{"portId":"GIT:BASH","isHidden":false,"mode":"tty"}"#;
        let from_frontend: PortMetaEntry = serde_json::from_str(frontend_json).unwrap();
        assert_eq!(from_frontend.mode.as_deref(), Some("tty"));
    }

    #[test]
    fn test_session_snapshot_roundtrip() {
        let dir = std::env::temp_dir().join("hypercom_test_session");
        let _ = fs::create_dir_all(&dir);
        let config_path = dir.join("config.json");
        let session_path = dir.join("session.json");
        let _ = fs::remove_file(&config_path);
        let _ = fs::remove_file(&session_path);

        let mgr = ConfigManager {
            config: AppConfig::default(),
            config_path: config_path.clone(),
            primary_valid: false,
            session_path: session_path.clone(),
            plugins_dir: dir.join("plugins"),
        };

        // 初始为空
        assert_eq!(mgr.load_session_snapshot(), "");

        // 写入后读回
        mgr.save_session_snapshot(r#"{"tabs":[]}"#).unwrap();
        assert_eq!(mgr.load_session_snapshot(), r#"{"tabs":[]}"#);

        // session.json 存在但 config.json 不受影响
        assert!(session_path.exists());
        assert!(!config_path.exists()); // save_session_snapshot 不写 config

        let _ = fs::remove_dir_all(&dir);
    }

    /// 从 `lib.rs` 的 `generate_handler![...]` 列表解析已注册的命令名。
    fn parse_registered_commands(lib_src: &str) -> BTreeSet<String> {
        let start = lib_src
            .find("generate_handler![")
            .expect("lib.rs must contain generate_handler![")
            + "generate_handler![".len();
        let end = lib_src[start..]
            .find("])")
            .expect("generate_handler![ must be closed with ])")
            + start;
        lib_src[start..end]
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with("//"))
            .filter_map(|line| line.trim_end_matches(',').rsplit("::").next())
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .collect()
    }

    /// 从 `commands/*.rs` 解析带 `#[tauri::command]` 的函数名。
    fn parse_declared_commands(commands_dir: &std::path::Path) -> BTreeSet<String> {
        let mut declared = BTreeSet::new();
        for entry in fs::read_dir(commands_dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let source = fs::read_to_string(&path).unwrap();
            let mut lines = source.lines().peekable();
            while let Some(line) = lines.next() {
                if line.trim() != "#[tauri::command]" {
                    continue;
                }
                // 属性与 fn 之间可能还有别的属性行，跳过空行与属性行。
                let fn_line = loop {
                    let Some(candidate) = lines.next() else { break "" };
                    let trimmed = candidate.trim();
                    if trimmed.is_empty() || trimmed.starts_with("#[") || trimmed.starts_with("///") {
                        continue;
                    }
                    break trimmed;
                };
                let after_fn = fn_line
                    .split_once("fn ")
                    .map(|(_, rest)| rest)
                    .unwrap_or_else(|| panic!("expected `fn` after #[tauri::command] in {:?}", path));
                declared.insert(
                    after_fn
                        .split('(')
                        .next()
                        .unwrap()
                        .trim()
                        .to_string(),
                );
            }
        }
        declared
    }

    #[test]
    fn test_generate_handler_matches_tauri_command_attribute() {
        // 注册漂移守卫：新增 #[tauri::command] 却忘了在 lib.rs 注册时，前端 invoke 会
        // 报 "command not found"，而编译器不会提醒。这里解析两侧源文本强制相等。
        let src_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let lib_src = fs::read_to_string(src_dir.join("lib.rs")).unwrap();
        let registered = parse_registered_commands(&lib_src);
        let declared = parse_declared_commands(&src_dir.join("commands"));

        let missing_registration: Vec<_> = declared.difference(&registered).cloned().collect();
        let dangling_registration: Vec<_> = registered.difference(&declared).cloned().collect();
        assert!(
            missing_registration.is_empty() && dangling_registration.is_empty(),
            "command registry drift:\n  declared but not registered: {missing_registration:?}\n  registered but not declared: {dangling_registration:?}"
        );
        assert!(!registered.is_empty(), "generate_handler! parsed to an empty set");
    }

    #[test]
    fn test_plugin_ui_customization_config_defaults_roundtrip_and_sanitization() {
        // Legacy configs missing the new fields deserialize cleanly to None.
        let legacy = legacy_config(serde_json::json!({}));
        assert_eq!(legacy.plugin_theme_id, None);
        assert_eq!(legacy.plugin_theme_generation, None);
        assert_eq!(legacy.right_dock_view, None);
        assert_eq!(legacy.quick_send_view, None);

        let mut cfg = AppConfig {
            plugin_theme_id: Some("  nord-dark  ".into()),
            plugin_theme_generation: Some("  gen-theme-1  ".into()),
            right_dock_view: Some(PluginViewPreference {
                plugin_id: "com.example.dock".into(),
                install_generation: "gen-1".into(),
                view_id: "inspector".into(),
            }),
            quick_send_view: Some(PluginViewPreference {
                plugin_id: "com.example.sender".into(),
                install_generation: "gen-2".into(),
                view_id: "pad".into(),
            }),
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut cfg);
        assert_eq!(cfg.plugin_theme_id.as_deref(), Some("nord-dark"));
        assert_eq!(cfg.plugin_theme_generation.as_deref(), Some("gen-theme-1"));

        let value = serde_json::to_value(&cfg).unwrap();
        assert_eq!(value["pluginThemeId"], "nord-dark");
        assert_eq!(value["pluginThemeGeneration"], "gen-theme-1");
        assert_eq!(
            value["rightDockView"],
            serde_json::json!({
                "pluginId": "com.example.dock",
                "installGeneration": "gen-1",
                "viewId": "inspector"
            })
        );
        assert_eq!(
            value["quickSendView"],
            serde_json::json!({
                "pluginId": "com.example.sender",
                "installGeneration": "gen-2",
                "viewId": "pad"
            })
        );

        let restored: AppConfig = serde_json::from_value(value).unwrap();
        assert_eq!(restored.plugin_theme_id, cfg.plugin_theme_id);
        assert_eq!(restored.plugin_theme_generation, cfg.plugin_theme_generation);
        assert_eq!(restored.right_dock_view, cfg.right_dock_view);
        assert_eq!(restored.quick_send_view, cfg.quick_send_view);

        // Blank pluginThemeId collapses to None and long values truncate to 256 chars.
        let mut blank = AppConfig {
            plugin_theme_id: Some("   ".into()),
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut blank);
        assert_eq!(blank.plugin_theme_id, None);

        let mut overlong = AppConfig {
            plugin_theme_id: Some("x".repeat(300)),
            ..AppConfig::default()
        };
        ConfigManager::validate_and_clamp(&mut overlong);
        assert_eq!(overlong.plugin_theme_id.as_deref().map(str::len), Some(256));
    }
}
