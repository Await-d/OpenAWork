mod desktop_control_bridge;
mod desktop_control_native;
mod updater_commands;
mod webview_media_permission;

use argon2::password_hash::{
    rand_core::OsRng as ArgonRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString,
};
use argon2::Argon2;
use desktop_control_bridge::DesktopControlBridgeProcess;
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, State, WindowEvent, Wry};
use tauri_plugin_autostart::ManagerExt as AutostartManagerExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, ShortcutState};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;
use updater_commands::{
    current_update_channel, current_updater_platform, download_and_install_proxy_update,
    open_update_panel,
};

/// 桌面端统一根目录（存放 desktop-settings.json 与默认 agent-gateway 数据）。
///
/// 用户已明确要求把所有持久化集中到 `~/.openAwork/`。该目录本身**始终在**
/// home dir，不随 `data_root` 设置迁移——它是 bootstrap 入口，先读它才能
/// 拿到自定义的 data_root；否则会出现先有蛋还是先有鸡的问题。
const DESKTOP_HOME_FOLDER: &str = ".openAwork";
const DESKTOP_SETTINGS_FILE: &str = "desktop-settings.json";
/// 一次性标记：历史版本把 VitePWA Service Worker 打进了桌面端 WebView，
/// 旧 SW 会拦截导航返回旧 precache。升级后在窗口可用时清理一次 WebView 浏览数据。
const WEBVIEW_SW_CACHE_CLEARED_MARKER: &str = ".webview-sw-cache-cleared-v1";
/// 与 `tauri.conf.json` 的 `identifier` 保持一致：Tauri 在 Windows / Linux 上会把
/// webview 的 data directory 强制为 `LocalData/{identifier}`，缓存清理需要在窗口
/// 创建前靠它定位 WebView 用户数据目录。
const DESKTOP_BUNDLE_IDENTIFIER: &str = "com.openAwork.desktop";
/// WebView 缓存清理标记：文件内容是"最后一次清理时的应用版本"。
const WEBVIEW_CACHE_PURGE_MARKER: &str = ".webview-cache-purge";
/// gateway 子目录名（在 effective data_root 下）。与 storage-paths.ts 中的
/// `DEFAULT_GATEWAY_DATA_SUBDIR` 对齐。
const GATEWAY_SUBDIR: &str = "agent-gateway";

/// 灵动岛浮窗窗口 label。
const ISLAND_WINDOW_LABEL: &str = "island";
/// 灵动岛折叠态尺寸(逻辑像素)。与 `island.css` 折叠态一致。
const ISLAND_COLLAPSED_WIDTH: f64 = 164.0;
const ISLAND_COLLAPSED_HEIGHT: f64 = 28.0;
/// 灵动岛展开态尺寸(逻辑像素)。与 `island.css` 展开态一致。
const ISLAND_EXPANDED_WIDTH: f64 = 380.0;
const ISLAND_EXPANDED_HEIGHT: f64 = 92.0;
/// 灵动岛距主显示器**可用区域**顶部的间距(逻辑像素)。0 = 完全贴顶。
const ISLAND_TOP_OFFSET: f64 = 0.0;
/// 展开补间总时长(毫秒)。与前端 CSS 的内容错峰延迟对齐(先横后纵)。
const ISLAND_EXPAND_MS: u64 = 460;
/// 折叠补间总时长(毫秒):收起比展开干脆。
const ISLAND_COLLAPSE_MS: u64 = 240;
/// 补间步长(毫秒),约 60fps。
const ISLAND_TWEEN_STEP_MS: u64 = 16;
/// 默认水平锚点比例(居中)。
const ISLAND_DEFAULT_ANCHOR_RATIO: f64 = 0.5;
/// Linux 下位置校正间隔(秒)。
///
/// 部分 Linux WM 会移动 / 忽略 `always_on_top` 浮窗的初始定位,按方案「关键风险
/// 与规避」每 10s 用 `setPosition()` 校正一次;Windows / macOS 实测稳定,不启用
/// (见 `start_island_reposition` 的平台判断)。
const ISLAND_REPOSITION_INTERVAL_SECS: u64 = 10;
/// 事件名:主窗口 → island 窗口的 Agent 状态推送。
const EVT_ISLAND_AGENT_STATE: &str = "island:agent-state";
/// 事件名:主窗口 → island 窗口的主题推送（风格 + 已解析的明暗模式）。
const EVT_ISLAND_THEME: &str = "island:theme-changed";
/// 事件名:island 窗口 → 主窗口的「打开会话」请求。
const EVT_ISLAND_NAVIGATE: &str = "island:navigate";

struct GatewayState {
    child: Option<CommandChild>,
    port: Option<u16>,
    /// 当前 sidecar 的 bind host（`127.0.0.1` / `0.0.0.0`）。
    ///
    /// 用途：让 `spawn_gateway_sidecar` 判断「已持有的 sidecar 是否就是本次请求想要的那一个」。
    /// 只有 port 与 host 都一致、且 `/health` 仍然健康时才可以短路复用；host 不一致
    /// （用户在「桌面端 → Web 端访问」里切换局域网共享）仍必须重启，否则 bind 模式切换失效。
    bind_host: Option<&'static str>,
    generation: u64,
    desktop_auth_token: String,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopTokenPair {
    access_token: String,
    refresh_token: String,
    expires_in: String,
}

struct GatewayProcess(Arc<Mutex<GatewayState>>);

fn shutdown_gateway_child_from_state(gateway_state: &Arc<Mutex<GatewayState>>) {
    if let Ok(mut guard) = gateway_state.lock() {
        guard.generation = guard.generation.wrapping_add(1);
        if let Some(child) = guard.child.take() {
            let _ = child.kill();
        }
        guard.port = None;
        guard.bind_host = None;
    }
}

impl Drop for GatewayProcess {
    fn drop(&mut self) {
        shutdown_gateway_child_from_state(&self.0);
    }
}

/// 生成一个 32 字节的随机十六进制 token（64 字符），用作桌面 sidecar ↔ 本地父进程
/// 之间的内网 IPC 共享密钥。
fn generate_desktop_auth_token() -> String {
    let mut bytes = [0_u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 读取或创建持久化的桌面 auth token。
///
/// 持久化的动机：sidecar 的 `/__internal/shutdown` 用 `X-OpenAWork-Desktop-Auth`
/// 鉴权。若 token 每次桌面启动都重新生成，上次桌面崩溃残留的孤儿 sidecar 拿的是
/// 旧 token，新桌面无法通过 HTTP 优雅杀死它，`stop_gateway` 也因没有 CommandChild
/// 句柄而无能为力，就会出现「关闭 Web 端访问后浏览器仍能访问」的现象。
///
/// 把 token 放在 `~/.openAwork/desktop-auth-token` 中（仅本机持久化），同一用户的
/// 多次桌面启动共享同一份 token，跨会话 HTTP shutdown 就能工作。
/// 权限（`0600`）在 UNIX 上额外设置，防止其他用户读取；Windows 上 NTFS ACL
/// 默认限制到当前用户，这里保留默认行为。
fn desktop_auth_token_path() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    Some(home.join(DESKTOP_HOME_FOLDER).join("desktop-auth-token"))
}

fn load_or_create_desktop_auth_token() -> String {
    let path = match desktop_auth_token_path() {
        Some(p) => p,
        None => return generate_desktop_auth_token(),
    };

    if let Ok(existing) = fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if trimmed.len() == 64 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
            return trimmed;
        }
    }

    let token = generate_desktop_auth_token();
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::write(&path, &token).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
        }
    }
    token
}

fn clear_gateway_child(gateway_state: &Arc<Mutex<GatewayState>>, generation: u64) {
    if let Ok(mut guard) = gateway_state.lock() {
        if guard.generation == generation {
            guard.child = None;
            guard.port = None;
            guard.bind_host = None;
        }
    }
}

/// 用户对关闭按钮的行为偏好（持久化到 `settings.json`）。
#[derive(Default, Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum CloseBehavior {
    Ask,
    Minimize,
    #[default]
    Exit,
}

/// Tauri 事件名：解锁状态变更时 emit，前端 UnlockOverlay 据此显示/隐藏。
///
/// payload = `LockStateView`。
const EVT_LOCK_STATE_CHANGED: &str = "lock-state-changed";

/// Tauri 事件名：用户点击主窗口关闭按钮且关闭行为为「每次询问」时 emit。
///
/// 前端 `CloseConfirmDialog` 监听此事件后弹出应用内自定义确认弹窗，用户做出
/// 选择后通过 `resolve_close_request` 命令回执。相比系统原生对话框，自定义
/// 弹窗可以跟随应用主题、承载更清晰的动作说明，并与整体视觉保持一致。
const EVT_CLOSE_REQUESTED: &str = "desktop:close-requested";

/// Tauri 事件名：托盘菜单「关于 OpenAWork」被点击时 emit。
///
/// 前端 `AboutDialog` 监听此事件后弹出应用内关于弹窗（原来的实现是系统原生
/// `MessageDialog`，不跟随主题、也无法承载构建信息）。
const EVT_ABOUT_REQUESTED: &str = "tray:about";

/// 「托盘 → 应用内弹窗」的通道。
///
/// 每个通道在前端独立注册监听，因此就绪状态必须**按通道分开记录**：若共用一个
/// 布尔量，只要挂了其中一个弹窗就会把另一个通道也判为就绪，而那个通道实际上没有
/// 监听者，emit 出去无人接收 —— 用户就会遇到「点了菜单没有任何反应」。
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum DialogChannel {
    /// 关闭确认弹窗（`EVT_CLOSE_REQUESTED`）。
    Close,
    /// 关于弹窗（`EVT_ABOUT_REQUESTED`）。
    About,
}

/// 应用内弹窗宿主的就绪状态（managed by Tauri）。
///
/// 前端各弹窗在**监听注册成功后**调用 `mark_dialog_host_ready` 置位对应通道；
/// Rust 端只在对应通道就绪时才把托盘动作交给应用内弹窗，否则回落到系统原生
/// 对话框，避免出现「点了没有任何反应」的死角。
#[derive(Default)]
struct DialogHostReady {
    close: AtomicBool,
    about: AtomicBool,
}

impl DialogHostReady {
    fn slot(&self, channel: DialogChannel) -> &AtomicBool {
        match channel {
            DialogChannel::Close => &self.close,
            DialogChannel::About => &self.about,
        }
    }

    fn ready(&self, channel: DialogChannel) -> bool {
        self.slot(channel).load(Ordering::Relaxed)
    }

    fn mark_ready(&self, channel: DialogChannel) {
        self.slot(channel).store(true, Ordering::Relaxed);
    }
}

/// 读取某个弹窗通道是否已就绪（未初始化时视为未就绪 → 走原生兜底）。
fn is_dialog_host_ready(app: &tauri::AppHandle, channel: DialogChannel) -> bool {
    app.try_state::<DialogHostReady>()
        .map(|state| state.ready(channel))
        .unwrap_or(false)
}

/// 灵动岛运行期状态(managed by Tauri,内存态,不持久化)。
struct IslandState {
    /// 当前是否展开(驱动窗口尺寸,供 `island_get_state` 回读)。
    expanded: AtomicBool,
    /// island WebView 是否已完成挂载 —— 未就绪时 emit 会丢失,必须先置位。
    host_ready: AtomicBool,
    /// 最近一次主窗口上报的 Agent 状态。
    ///
    /// island 未就绪(`host_ready == false`)时只更新这里、不 emit;等
    /// `mark_island_host_ready` 到达后补发一次,避免「先有状态、后挂载」时丢事件。
    last_agent_state: Mutex<Option<serde_json::Value>>,
    /// 最近一次主窗口上报的主题（风格 + 已解析的明暗模式）。
    ///
    /// 与 `last_agent_state` 同样的启动竞态处理：未就绪只缓存，
    /// `mark_island_host_ready` 时补发；`island_get_state` 也会回读它。
    last_theme: Mutex<Option<IslandThemeView>>,
    /// Linux 位置校正任务的停止信号(`None` = 当前没有任务在跑)。
    reposition_stop: Mutex<Option<Arc<AtomicBool>>>,
    /// 当前水平锚点比例(0 = 贴左、1 = 贴右),由拖动 / 双击复位更新。
    anchor_ratio: Mutex<f64>,
    /// 补间代次:每次展开 / 折叠 +1,让仍在跑的旧补间自行退出,
    /// 避免快速进出时两段补间互相拉扯。
    tween_generation: AtomicU64,
}

impl IslandState {
    /// 用持久化的锚点比例初始化(启动时从设置读出)。
    fn new(anchor_ratio: f64) -> Self {
        Self {
            expanded: AtomicBool::new(false),
            host_ready: AtomicBool::new(false),
            last_agent_state: Mutex::new(None),
            last_theme: Mutex::new(None),
            reposition_stop: Mutex::new(None),
            anchor_ratio: Mutex::new(anchor_ratio.clamp(0.0, 1.0)),
            tween_generation: AtomicU64::new(0),
        }
    }
}

/// 灵动岛主题视图（主窗口上报后缓存，供 island 回读与事件转发）。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IslandThemeView {
    /// 主题风格（前端 `ThemeStyle` 的小写标识符，如 `nebula` / `spring-festival`）。
    style: String,
    /// 已解析的明暗模式：`light` / `dark`。
    mode: String,
}

/// 前端读取灵动岛状态的视图。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IslandStateView {
    /// 配置层面是否启用。
    enabled: bool,
    /// 窗口当前是否可见。
    visible: bool,
    /// 当前是否展开。
    expanded: bool,
    /// 主窗口最近一次上报的主题；尚未上报时为 `None`。
    theme: Option<IslandThemeView>,
}

/// 前端读取灵动岛锚点的视图。
///
/// 前端拿这两个值就能把拖动位移本地换算成比例(不必每次移动都问 Rust),
/// 只在比例变化时回传 `island_set_anchor`。
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct IslandAnchorView {
    /// 当前锚点比例(0 = 贴左、1 = 贴右、0.5 = 居中)。
    ratio: f64,
    /// 浮窗可水平移动的行程(逻辑像素)。
    travel_px: f64,
}

/// gateway sidecar 健康状态——驱动托盘 tooltip emoji 与前端状态显示。
///
/// 状态机：Stopped → Starting → Healthy → Restarting → (Healthy | Failed)。
/// `Restarting` 暂保留供未来 Rust 侧自动重启使用；目前由前端在收到 `gateway:crashed`
/// 后处理重启流程。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
#[allow(dead_code)]
enum GatewayHealth {
    Stopped,
    Starting,
    Healthy,
    Restarting,
    Failed,
}

impl GatewayHealth {
    /// 托盘 tooltip 文案，`emoji + 中文描述`。
    fn tooltip(self) -> &'static str {
        match self {
            Self::Stopped => "⚪ OpenAWork · 网关已停止",
            Self::Starting => "🟡 OpenAWork · 网关启动中",
            Self::Healthy => "🟢 OpenAWork · 网关运行中",
            Self::Restarting => "🟡 OpenAWork · 网关重启中",
            Self::Failed => "🔴 OpenAWork · 网关异常，请检查",
        }
    }
}

/// 当前 gateway 健康状态（managed by Tauri，托盘 tooltip 与事件驱动方）。
struct GatewayHealthState(Arc<Mutex<GatewayHealth>>);

/// 桌面端持久化设置。以 JSON 形式保存到 `~/.openAwork/desktop-settings.json`。
///
/// 旧版本曾使用 `app_config_dir()/settings.json`（即 `%APPDATA%\com.openAwork.desktop\`），
/// 启动时 `load_settings` 会自动把旧文件迁移到新位置，用户无感。
#[derive(Default, Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct PersistedSettings {
    close_behavior: CloseBehavior,
    /// 用户是否见过"已最小化到托盘"的系统通知（避免反复打扰）。
    has_seen_tray_hint: bool,
    /// 用户自定义的「数据根目录」。`None` = 使用默认 `~/.openAwork/`。
    /// gateway sidecar 的 `OPENAWORK_DATA_DIR` 会被设置为 `<data_root>/agent-gateway`。
    #[serde(default)]
    data_root: Option<PathBuf>,
    /// 解锁 PIN 的 argon2id 哈希（PHC 字符串格式，含盐）。`None` = 未设 PIN。
    #[serde(default)]
    pin_hash: Option<String>,
    /// 空闲自动锁屏的间隔分钟。`None` 或 `Some(0)` = 禁用。
    /// 前端负责监听键鼠活动与计时，超过时调 `lock_desktop_now` 。
    #[serde(default)]
    idle_lock_minutes: Option<u32>,
    /// 更新渠道："preview" | "stable"。`None` = 默认 "preview"。
    #[serde(default)]
    update_channel: Option<String>,
    /// 灵动岛浮窗是否启用。`None` = 未显式设置(默认启用)。
    #[serde(default)]
    island_enabled: Option<bool>,
    /// 灵动岛浮窗的水平锚点比例(0 = 贴左、1 = 贴右、0.5 = 居中)。
    /// `None` = 未设置(默认居中),由拖动 / 双击复位写入。
    #[serde(default)]
    island_anchor_ratio: Option<f64>,
}

/// 暴露给前端的设置视图——把 effective 路径与 autostart/pin 状态一起返回，
/// 便于设置界面一次性渲染所有桌面端配置。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopSettingsView {
    close_behavior: CloseBehavior,
    has_seen_tray_hint: bool,
    /// 当前生效的数据根目录绝对路径（已展开 ~ / 默认值）。
    effective_data_root: String,
    /// 用户显式设置的 data_root；`None` 表示走默认值。
    custom_data_root: Option<String>,
    /// 默认数据根目录（即 `~/.openAwork/`）路径，便于前端展示「重置默认」按钮。
    default_data_root: String,
    /// 设置文件的绝对路径（`~/.openAwork/desktop-settings.json`），便于前端展示。
    settings_file_path: String,
    /// 当前 autostart 是否启用（来自系统 API，不是缓存）。
    autostart_enabled: bool,
    /// 是否已设置解锁 PIN。
    has_pin: bool,
    /// 空闲自动锁分钟。`None` / `0` 表示禁用。
    idle_lock_minutes: Option<u32>,
    /// PIN 长度（格子数），前后端统一，前端 PinInput 按此渲染。
    pin_digits: usize,
    /// 当前生效的更新渠道。
    update_channel: String,
    /// 灵动岛浮窗当前是否启用（未显式设置时默认启用）。
    island_enabled: bool,
}

/// 前端读解锁状态用的视图。
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LockStateView {
    /// 当前窗口是否处于锁定状态（需要输 PIN 才能继续使用）。
    locked: bool,
    /// 是否配置了 PIN。`false` 时 `locked` 用不上，前端直接显示主界面。
    has_pin: bool,
}

/// 前端可更新的字段（PATCH 风格）。任意字段为 `None` 表示不修改。
///
/// `idle_lock_minutes` 特殊语义：`Some(Some(n))` 设为分钟数（`n=0` 为禁用），
/// `Some(None)` 显式置为禁用，`None` 表示不修改该字段。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DesktopSettingsPatch {
    close_behavior: Option<CloseBehavior>,
    has_seen_tray_hint: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_opt_opt_u32")]
    idle_lock_minutes: Option<Option<u32>>,
    update_channel: Option<String>,
    /// 灵动岛浮窗开关。`Some(true/false)` 生效,`None` 表示不改动。
    island_enabled: Option<bool>,
}

/// 区分前端传 `null`（显式重置）与字段缺失（不修改）。serde 默认无法
/// 区分 `Some(None)` 与字段缺失，这里自定义反序列化 hook。
fn deserialize_opt_opt_u32<'de, D>(d: D) -> Result<Option<Option<u32>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<Option<u32>>::deserialize(d)
}

/// 全局设置状态（managed by Tauri）。
struct SettingsState(Arc<Mutex<PersistedSettings>>);

/// 锁屏状态与防暴力计数。内存态，不持久化。
///
/// 触发锁定的时机：
/// - 启动后：若 PersistedSettings.pin_hash.is_some() 则 `locked = true`；
/// - 隐藏到托盘：若有 pin 则 lock；
/// - 用户输对 PIN：`locked = false`。
#[derive(Debug)]
struct LockInner {
    /// 当前窗口是否锁定。
    locked: bool,
    /// 连续错误次数（达到阈值则触发锁死，解锁后清零）。
    failed_attempts: u32,
    /// 锁死截止时间。`Some(t)` 且当前时间 < t 时拒绝任何验证尝试。
    locked_until: Option<Instant>,
}

impl Default for LockInner {
    fn default() -> Self {
        Self {
            locked: false,
            failed_attempts: 0,
            locked_until: None,
        }
    }
}

struct LockState(Arc<Mutex<LockInner>>);

/// PIN 错误次数达到此阈值 → 锁死 `PIN_LOCKOUT_DURATION`。
const PIN_MAX_ATTEMPTS: u32 = 5;
/// 锁死时长（3 分钟）。
const PIN_LOCKOUT_DURATION: Duration = Duration::from_secs(3 * 60);

/// 解析桌面端根目录 `~/.openAwork/`。home_dir 拿不到时回退到 `app_config_dir()`，
/// 防止 CI / 容器等无 HOME 环境变量场景直接 panic。
fn desktop_home_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Some(home) = dirs::home_dir() {
        return home.join(DESKTOP_HOME_FOLDER);
    }
    app.path()
        .app_config_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(DESKTOP_HOME_FOLDER)
}

/// 默认数据根目录（即 `~/.openAwork/`，与 `desktop_home_dir` 一致）。
/// 用户未自定义 `data_root` 时使用此值。
fn default_data_root(app: &tauri::AppHandle) -> PathBuf {
    desktop_home_dir(app)
}

/// 当前生效的数据根目录：自定义优先，否则取默认。
fn effective_data_root(app: &tauri::AppHandle, settings: &PersistedSettings) -> PathBuf {
    settings
        .data_root
        .clone()
        .unwrap_or_else(|| default_data_root(app))
}

/// gateway sidecar 真正落盘的目录：`<effective_data_root>/agent-gateway`。
fn gateway_data_dir(app: &tauri::AppHandle, settings: &PersistedSettings) -> PathBuf {
    effective_data_root(app, settings).join(GATEWAY_SUBDIR)
}

/// Playwright 浏览器目录：受管浏览器（用户手动安装或后续引导下载）的每用户可写位置。
/// 外部已注入 `PLAYWRIGHT_BROWSERS_PATH` 时沿用外部值（开发机常见），否则落到
/// `<effective_data_root>/browsers`。
fn playwright_browsers_dir(app: &tauri::AppHandle, settings: &PersistedSettings) -> PathBuf {
    match std::env::var("PLAYWRIGHT_BROWSERS_PATH") {
        Ok(path) if !path.trim().is_empty() => PathBuf::from(path),
        _ => effective_data_root(app, settings).join("browsers"),
    }
}

/// 旧版本的 settings.json 位置（`app_config_dir()/settings.json`），仅用于一次性迁移。
fn legacy_settings_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("settings.json"))
}

struct TrayMenuHandles {
    autostart: CheckMenuItem<Wry>,
}

/// 当前的 settings.json 路径：`~/.openAwork/desktop-settings.json`。
fn settings_file(app: &tauri::AppHandle) -> PathBuf {
    desktop_home_dir(app).join(DESKTOP_SETTINGS_FILE)
}

/// WebView 用户数据目录（与 Tauri 的 data_directory 解析保持一致：`LocalData/{identifier}`）。
#[cfg(target_os = "windows")]
fn webview_user_data_dir() -> Option<PathBuf> {
    dirs::data_local_dir().map(|dir| dir.join(DESKTOP_BUNDLE_IDENTIFIER))
}

/// WebView2 档案目录（`EBWebView/Default`）里与「跨版本陈旧内容」相关的子目录。
#[cfg(target_os = "windows")]
const WEBVIEW_CACHE_SUBDIRS: &[&str] = &[
    // Service Worker：注册信息与 precache 都在这里，是「刷新页面永远是旧版」的元凶。
    "Service Worker",
    // HTTP / 代码缓存：Tauri 内嵌资源的响应没有 Cache-Control，入口 HTML 可能被缓存。
    "Cache",
    "Code Cache",
    "GPUCache",
    "DawnGraphiteCache",
    "DawnWebGPUCache",
    "ScriptCache",
    "Shared Dictionary",
];

/// 在创建 WebView 之前清理残留的 Service Worker 与 HTTP / 代码缓存。
///
/// 为什么必须在窗口创建前做：WebView 一旦创建，`EBWebView/...` 下的文件就会被
/// WebView2 进程占用，删除会失败甚至损坏档案，所以放在 `run()` 最开始执行。
///
/// 分层策略：
/// - `Service Worker` 每次启动都清（代价极小、收益最大）：历史版本把 VitePWA 的 SW
///   打进了 exe，SW 注册与 precache 跨版本存活在用户数据目录里，普通刷新会被旧 SW
///   拦截返回旧页面（「强刷是新版、普通刷新回到旧版」）；
/// - 其余 HTTP / 代码缓存按应用版本清一次（版本记在
///   `~/.openAwork/.webview-cache-purge` 里），避免每次启动都丢代码缓存拖慢冷启动。
///
/// 只删缓存目录，保留 `Local Storage` / `IndexedDB`，登录态与设置不丢；
/// 目录不存在（全新安装）或删除失败（例如另一个实例正在运行）都静默跳过，
/// 失败时不写标记，下次启动重试。
#[cfg(target_os = "windows")]
fn purge_stale_webview_caches_before_start() {
    let (Some(user_data_dir), Some(home)) = (webview_user_data_dir(), dirs::home_dir()) else {
        return;
    };

    let home_dir = home.join(DESKTOP_HOME_FOLDER);
    let marker = home_dir.join(WEBVIEW_CACHE_PURGE_MARKER);
    let last_purged_version = fs::read_to_string(&marker).ok();
    let purge_all_caches = last_purged_version.as_deref() != Some(env!("CARGO_PKG_VERSION"));

    let profile_dir = user_data_dir.join("EBWebView").join("Default");
    let mut removed_any = false;
    let mut failed = false;

    for sub_dir in WEBVIEW_CACHE_SUBDIRS {
        // 非版本变化时只清 Service Worker，避免每次启动都丢代码缓存。
        if !purge_all_caches && *sub_dir != "Service Worker" {
            continue;
        }

        let target = profile_dir.join(sub_dir);
        if !target.exists() {
            continue;
        }

        match fs::remove_dir_all(&target) {
            Ok(()) => removed_any = true,
            Err(err) => {
                failed = true;
                eprintln!("[desktop] 清理 WebView 缓存目录失败 {target:?}: {err}");
            }
        }
    }

    if removed_any {
        eprintln!(
            "[desktop] 已清理 WebView 陈旧缓存（Service Worker{}）",
            if purge_all_caches {
                " + HTTP/代码缓存"
            } else {
                ""
            }
        );
    }

    // 删除失败说明文件被占用（多数是另一个实例仍在运行），不写标记，下次启动重试。
    if purge_all_caches && !failed {
        let write_result = fs::create_dir_all(&home_dir)
            .and_then(|_| fs::write(&marker, env!("CARGO_PKG_VERSION")));
        if let Err(err) = write_result {
            eprintln!("[desktop] 写入 WebView 缓存清理标记失败: {err}");
        }
    }
}

/// 非 Windows：WebKit 的档案布局与 WebView2 不同，这里不做定向清理，
/// 由前端的 SW unregister + CacheStorage 清理兜底（见 apps/web/src/main.tsx）。
#[cfg(not(target_os = "windows"))]
fn purge_stale_webview_caches_before_start() {}

/// 清理历史 VitePWA Service Worker 在 Tauri WebView 中残留的浏览数据。
///
/// 仅执行一次（由 `~/.openAwork/.webview-sw-cache-cleared-v1` 标记）。
/// 必须从原生侧触发：旧 SW 的 NavigationRoute 会拦截导航，前端新代码可能
/// 根本加载不到，无法自行 unregister。
///
/// 副作用：会清掉该 WebView 的 localStorage / cookie / CacheStorage 等。
/// 这是一次性迁移代价，避免用户永久卡在旧 UI。
fn maybe_clear_stale_webview_service_worker_cache(app: &tauri::AppHandle) {
    let home = desktop_home_dir(app);
    let marker = home.join(WEBVIEW_SW_CACHE_CLEARED_MARKER);
    if marker.exists() {
        return;
    }

    let Some(window) = app.get_webview_window("main") else {
        // 窗口尚未就绪时不写标记，下次启动再试。
        return;
    };

    if let Err(err) = window.clear_all_browsing_data() {
        // 清理失败不写标记，下次启动重试。
        eprintln!("[desktop] clear_all_browsing_data failed: {err}");
        return;
    }

    // 标记与 reload 解耦：清成功后即使写标记失败，也要 navigate，
    // 否则用户仍停在已从旧 SW 加载的当前文档。
    if let Err(err) = fs::create_dir_all(&home).and_then(|_| fs::write(&marker, b"1")) {
        eprintln!("[desktop] failed to write SW cache cleared marker: {err}");
    } else {
        eprintln!(
            "[desktop] cleared webview browsing data once to drop stale service worker cache"
        );
    }

    // 当前文档可能已从旧 SW cache 加载；清完后强制 reload 一次。
    if let Ok(url) = window.url() {
        if let Err(err) = window.navigate(url) {
            eprintln!("[desktop] reload after SW cache clear failed: {err}");
        }
    }
}

/// 读取桌面端持久化设置。
///
/// 迁移逻辑（仅触发一次）：如果 `~/.openAwork/desktop-settings.json` 不存在，
/// 但旧位置 `app_config_dir()/settings.json` 存在，则把内容拷贝到新位置
/// 并删除旧文件。失败时静默回退到 default，避免阻塞应用启动。
fn load_settings(app: &tauri::AppHandle) -> PersistedSettings {
    let new_path = settings_file(app);

    // 先尝试新位置。
    if let Ok(content) = fs::read_to_string(&new_path) {
        if let Ok(parsed) = serde_json::from_str::<PersistedSettings>(&content) {
            return parsed;
        }
    }

    // 新位置缺失或损坏 —— 看旧位置能否抢救。
    if let Some(legacy) = legacy_settings_file(app) {
        if legacy.exists() {
            if let Ok(content) = fs::read_to_string(&legacy) {
                if let Ok(parsed) = serde_json::from_str::<PersistedSettings>(&content) {
                    if let Some(parent) = new_path.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    let _ = fs::write(&new_path, &content);
                    let _ = fs::remove_file(&legacy);
                    return parsed;
                }
            }
        }
    }

    PersistedSettings::default()
}

fn save_settings(app: &tauri::AppHandle, settings: &PersistedSettings) {
    let path = settings_file(app);
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(settings) {
        let _ = fs::write(&path, json);
    }
}

fn apply_close_behavior(app: &tauri::AppHandle, behavior: CloseBehavior) {
    if let Some(state) = app.try_state::<SettingsState>() {
        if let Ok(mut guard) = state.0.lock() {
            guard.close_behavior = behavior;
            save_settings(app, &guard);
        }
    }
}

/// 查询开机自启当前状态（失败时视为 false）。
fn autostart_enabled(app: &tauri::AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

/// 使用 argon2id 生成每次随机盐的 PHC 格式 hash 字符串。
fn hash_pin(pin: &str) -> Result<String, String> {
    let salt = SaltString::generate(&mut ArgonRng);
    Argon2::default()
        .hash_password(pin.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| format!("PIN hash failed: {e}"))
}

/// 验证用户输入 PIN 是否匹配已存储的 argon2 hash。
fn verify_pin(pin: &str, stored_hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(stored_hash) else {
        return false;
    };
    Argon2::default()
        .verify_password(pin.as_bytes(), &parsed)
        .is_ok()
}

/// PIN 位数。前后端统一 6 位，确保解锁 UI 格子数与设置 UI 一致。
const PIN_DIGITS: usize = 6;

/// 校验 PIN：必须恰好 6 位纯数字。
fn validate_pin_format(pin: &str) -> Result<(), String> {
    if pin.len() != PIN_DIGITS {
        return Err(format!("PIN 须为 {PIN_DIGITS} 位数字"));
    }
    if !pin.chars().all(|c| c.is_ascii_digit()) {
        return Err("PIN 仅支持数字 0-9".to_string());
    }
    Ok(())
}

/// 读当前 lock 状态（失败时回退 false）。
fn read_locked(app: &tauri::AppHandle) -> bool {
    app.try_state::<LockState>()
        .and_then(|state| state.0.lock().ok().map(|g| g.locked))
        .unwrap_or(false)
}

/// 当前锁死剩余秒数；`0` 表示未锁死或锁死已到期。
fn pin_lockout_remaining_secs(inner: &LockInner) -> u64 {
    inner
        .locked_until
        .and_then(|t| t.checked_duration_since(Instant::now()))
        .map(|d| d.as_secs() + 1) // 该向上取整让前端看到「刺有」不至于怎么上今就 0
        .unwrap_or(0)
}

/// 读当前是否已设 PIN。
fn has_pin(app: &tauri::AppHandle) -> bool {
    app.try_state::<SettingsState>()
        .and_then(|state| state.0.lock().ok().map(|g| g.pin_hash.is_some()))
        .unwrap_or(false)
}

/// 更新 gateway 健康状态：写 state、刷新托盘 tooltip、emit 事件供前端订阅。
fn update_gateway_health(app: &tauri::AppHandle, health: GatewayHealth) {
    if let Some(state) = app.try_state::<GatewayHealthState>() {
        if let Ok(mut guard) = state.0.lock() {
            if *guard == health {
                return;
            }
            *guard = health;
        }
    }
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(health.tooltip()));
    }
    let _ = app.emit("gateway:health", health);
}

/// 设置 lock 状态并 emit 事件通知前端。解锁时同步清零错误计数。
fn set_locked(app: &tauri::AppHandle, locked: bool) {
    if let Some(state) = app.try_state::<LockState>() {
        if let Ok(mut guard) = state.0.lock() {
            guard.locked = locked;
            if !locked {
                guard.failed_attempts = 0;
                guard.locked_until = None;
            }
        }
    }
    let view = LockStateView {
        locked,
        has_pin: has_pin(app),
    };
    let _ = app.emit(EVT_LOCK_STATE_CHANGED, view);
}

/// 切换开机自启并同步刷新托盘菜单 checked。
fn apply_autostart(app: &tauri::AppHandle, enable: bool) {
    let manager = app.autolaunch();
    let _ = if enable {
        manager.enable()
    } else {
        manager.disable()
    };
    if let Some(handles) = app.try_state::<TrayMenuHandles>() {
        let _ = handles.autostart.set_checked(autostart_enabled(app));
    }
}

/// sidecar 启动命令返回前的健康等待**固定总上限**。
///
/// 旧实现是「次数 × 间隔」(60 次、前 10 次 200ms、之后 500ms ≈ 27s),单次探测
/// 自身的耗时不计入预算,启动遮罩的实际停留时间会随之漂移。现在按 deadline
/// 计时,与前端 `waitForGatewayHealth` 的固定超时保持同一语义。
///
/// 注意:等待超时**不等于**启动失败——此处只决定是否立即标记 Healthy,
/// 最终成败由前端轮询(共用同一份预算)判定。
const STARTUP_HEALTH_WAIT_TIMEOUT: Duration = Duration::from_secs(15);
/// 启动等待期的探测间隔(未监听端口会立即 connection refused,探测本身很快)。
const STARTUP_HEALTH_PROBE_INTERVAL: Duration = Duration::from_millis(250);

/// 面向**本机回环**的 HTTP 客户端。
///
/// 必须 `no_proxy()`：`reqwest` 默认读取 `HTTP_PROXY` / `HTTPS_PROXY` /
/// `ALL_PROXY` 这类系统代理设置，且**不会**自动豁免 `127.0.0.1`。用户开了代理
/// 软件（Linux 桌面上常见的是环境变量式代理）时，健康检查会被转发到代理，再由
/// 代理去连本机回环，必然失败 → 判活恒为 `false`。
///
/// 症状即「Web 端能打开网关，桌面端却报健康检查未通过」：浏览器默认绕过
/// localhost，`reqwest` 不会。连带后果更隐蔽——`start_gateway` 里「端口已有健康
/// 网关则复用」与「先请孤儿退出」两条分支都依赖同一个判活函数，判活恒 false 时
/// 它会跳过两者直接 spawn 新 sidecar，撞上已被旧网关占用的端口而静默失败，旧网关
/// 仍在服务，于是「网关明明在跑，桌面端就是进不去」。
fn loopback_client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .build()
        // `build()` 只在 TLS backend 初始化失败时返回 Err，而那种情况下
        // `Client::new()` 同样会 panic；退化到它只为不新增一个 panic 面。
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// 判断 `/health` 响应体是否来自 OpenAWork 网关。
///
/// 网关的健康端点固定返回 `{"status":"ok"}`。只看 HTTP 2xx 会把恰好同端口、
/// 同路径返回 200 的其他服务（例如 `{"status":"healthy"}`）误判成健康网关，
/// 导致桌面端把它当成「已有 OpenAWork 网关」去复用 / 请求优雅退出。
fn health_response_is_openawork(body: &str) -> bool {
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(value) => value.get("status").and_then(|status| status.as_str()) == Some("ok"),
        Err(_) => false,
    }
}

/// 探测本机网关，成功返回 `Ok(())`，失败返回可读原因。
///
/// 之所以返回原因而不是 `bool`：`bool` 会把「连接被拒 / 被代理拦截 / 返回非 2xx /
/// 超时」全部塌缩成一个 `false`，前端只能显示「健康检查未通过」，排查全靠猜。
async fn probe_local_gateway(port: u16) -> Result<(), String> {
    let response = loopback_client()
        .get(format!("http://127.0.0.1:{port}/health"))
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .map_err(|error| format!("GET http://127.0.0.1:{port}/health 失败：{error}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!(
            "GET http://127.0.0.1:{port}/health 返回 HTTP {}",
            status.as_u16()
        ));
    }

    let body = response
        .text()
        .await
        .map_err(|error| format!("读取 http://127.0.0.1:{port}/health 响应失败：{error}"))?;
    if health_response_is_openawork(&body) {
        return Ok(());
    }

    Err(format!(
        "http://127.0.0.1:{port}/health 返回了非 OpenAWork 网关响应（端口可能被其他程序占用）"
    ))
}

async fn is_local_gateway_healthy(port: u16) -> bool {
    probe_local_gateway(port).await.is_ok()
}

/// 端口探测结果。
///
/// 不能把探测超时 / 其它错误当成「端口被占用」：Windows 上连接未监听的回环
/// 端口可能在 SYN 重试完成前超过 500ms 才返回 `ConnectionRefused`，旧实现把
/// 这类不确定结果保守判成「有监听」，导致端口实际空闲时也报
/// 「端口已被占用（该端口上不是健康的 OpenAWork 网关）」。
/// 无法确认时返回 `Unknown`，让后续 spawn 用 sidecar 的真实绑定结果判定
/// （绑定失败会立即退出，并带出 stderr）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PortProbe {
    Free,
    Occupied,
    Unknown,
}

fn classify_port_probe(result: Option<std::io::Result<()>>) -> PortProbe {
    match result {
        Some(Ok(())) => PortProbe::Occupied,
        Some(Err(error)) if error.kind() == std::io::ErrorKind::ConnectionRefused => {
            PortProbe::Free
        }
        Some(Err(_)) | None => PortProbe::Unknown,
    }
}

/// 探测 `127.0.0.1:port` 的监听状态（用于 spawn 前的端口占用预检）。
///
/// 不用 `TcpListener::bind` 探测：在 Windows 上对 `0.0.0.0` 做试探绑定可能
/// 触发防火墙弹窗（归属会记到桌面端而不是 sidecar），而且绑定后立即释放会与
/// 随后 sidecar 的真实绑定形成竞态。`connect` 只读探测、无副作用。
async fn probe_port(port: u16) -> PortProbe {
    let attempt = tokio::time::timeout(
        Duration::from_millis(500),
        tokio::net::TcpStream::connect(("127.0.0.1", port)),
    )
    .await;
    classify_port_probe(match attempt {
        Ok(result) => Some(result.map(|_| ())),
        Err(_) => None,
    })
}

/// 轮询等待端口上的监听消失（用于刚 kill 完旧 sidecar 后给它一点释放端口的时间）。
async fn wait_for_port_free(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if probe_port(port).await != PortProbe::Occupied {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// 请求 sidecar 通过 `/__internal/shutdown` 端点优雅退出。
///
/// 这条路径解决一个关键问题：`CommandChild::kill()` 只能杀我们**自己** spawn 的
/// sidecar；如果 `spawn_gateway_sidecar` 曾走过「端口已健康 → adopt」分支，
/// `guard.child` 始终是 `None`，用户再点「关闭 Web 端访问」时就什么都杀不掉，
/// 孤儿 sidecar 会继续监听 127.0.0.1 / 0.0.0.0，表现为「关了还能访问」。
///
/// 走 HTTP 通道 + desktop auth token 鉴权后，不论是不是我们自己的 child 都能杀，
/// 同时 LAN 上没有 token 的攻击者也无法远程关掉用户的 sidecar。
async fn request_sidecar_shutdown(port: u16, desktop_auth_token: &str) -> bool {
    let result = loopback_client()
        .post(format!("http://127.0.0.1:{port}/__internal/shutdown"))
        .header("X-OpenAWork-Desktop-Auth", desktop_auth_token)
        .timeout(Duration::from_secs(2))
        .send()
        .await;
    matches!(result, Ok(r) if r.status().is_success())
}

/// 轮询等待端口上的 HTTP 服务消失（`/health` 不再响应）。
/// 给 sidecar 一个最多 `timeout` 的优雅退出窗口；超时仍存活则返回 false，
/// 调用方应当 fallback 到 `CommandChild::kill()` 或报错。
async fn wait_for_port_released(port: u16, timeout: Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if !is_local_gateway_healthy(port).await {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

#[tauri::command]
async fn check_local_gateway_health(port: u16) -> Result<bool, String> {
    // 探测失败时把原因作为 `Err` 回传，让前端的失败文案能显示真实成因
    // （前端已做 HTTP 兜底，这条原因只用于诊断，不影响是否放行）。
    probe_local_gateway(port).await.map(|()| true)
}

/// 应用真正退出时清理本桌面端实例**自己启动**的 gateway sidecar 子进程。
///
/// 设计意图（"跨会话复用网关"）：
/// - 仅 kill `state.child` 是 Some 的子进程——即本进程通过 `start_gateway`
///   spawn 出来的 sidecar；
/// - 如果 `state.child` 是 None（即 `start_gateway` 时检测到端口已有健康网关
///   而**复用**了，没有接管所有权），则**不会**kill 那个网关，让它继续为
///   其他桌面端会话或独立工具提供服务。
///
/// 为什么必须保留 kill 自己 child 的逻辑：dev 模式下若不 kill，残留的网关
/// sidecar 进程会持有 `binaries/openawork-gateway-*` 与 `target/<profile>/sidecars/`
/// 下的文件，导致下次 `bun run dev` 时 bundle-sidecar 清理旧产物触发 EBUSY、
/// Tauri build 复制资源 PermissionDenied。
fn shutdown_gateway_child(app: &tauri::AppHandle) {
    let gateway_state = app.state::<GatewayProcess>().0.clone();
    shutdown_gateway_child_from_state(&gateway_state);
}

#[tauri::command]
async fn authenticate_desktop_gateway(
    state: State<'_, GatewayProcess>,
) -> Result<DesktopTokenPair, String> {
    let (port, desktop_auth_token) = {
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        let port = guard.port.ok_or("Gateway is not running".to_string())?;
        (port, guard.desktop_auth_token.clone())
    };

    let response = loopback_client()
        .post(format!("http://127.0.0.1:{port}/auth/desktop-default"))
        // §0.151: bound a connects-but-hangs sidecar — reqwest has NO default
        // timeout, so without this a wedged gateway leaves this await pending
        // forever (desktop login / settings panel freezes). Generous 30s (vs the
        // 2s liveness pings) to never falsely trip on server-side argon2 hashing.
        .timeout(Duration::from_secs(30))
        .header("X-OpenAWork-Desktop-Auth", desktop_auth_token)
        .json(&serde_json::json!({
            "deviceName": "OpenAWork Desktop",
            "platform": "desktop",
        }))
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        return Err(response.text().await.map_err(|e| e.to_string())?);
    }

    response
        .json::<DesktopTokenPair>()
        .await
        .map_err(|e| e.to_string())
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdminPasswordStatus {
    exists: bool,
    is_default: bool,
    email: String,
}

/// 通过 desktop-auth header 调网关 `/auth/admin-password-status`，告诉前端 admin
/// 是否还在用种子默认密码。前端用这个结果决定要不要拦截 LAN Web toggle。
#[tauri::command]
async fn admin_password_status(
    state: State<'_, GatewayProcess>,
) -> Result<AdminPasswordStatus, String> {
    let (port, desktop_auth_token) = {
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        let port = guard.port.ok_or("Gateway is not running".to_string())?;
        (port, guard.desktop_auth_token.clone())
    };

    let response = loopback_client()
        .get(format!(
            "http://127.0.0.1:{port}/auth/admin-password-status"
        ))
        // §0.151: bound a connects-but-hangs sidecar — reqwest has NO default
        // timeout, so without this a wedged gateway leaves this await pending
        // forever (desktop login / settings panel freezes). Generous 30s (vs the
        // 2s liveness pings) to never falsely trip on server-side argon2 hashing.
        .timeout(Duration::from_secs(30))
        .header("X-OpenAWork-Desktop-Auth", desktop_auth_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        return Err(response.text().await.map_err(|e| e.to_string())?);
    }

    response
        .json::<AdminPasswordStatus>()
        .await
        .map_err(|e| e.to_string())
}

/// 改 admin 密码：同样走 desktop-auth header，body 由前端传 `newPassword`。
/// 改完后端会失效所有 refresh_tokens，前端需要重新跑 desktop-default 拿新令牌。
#[tauri::command]
async fn admin_set_password(
    state: State<'_, GatewayProcess>,
    new_password: String,
) -> Result<(), String> {
    let (port, desktop_auth_token) = {
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        let port = guard.port.ok_or("Gateway is not running".to_string())?;
        (port, guard.desktop_auth_token.clone())
    };

    let response = loopback_client()
        .post(format!("http://127.0.0.1:{port}/auth/admin-set-password"))
        // §0.151: bound a connects-but-hangs sidecar — reqwest has NO default
        // timeout, so without this a wedged gateway leaves this await pending
        // forever (desktop login / settings panel freezes). Generous 30s (vs the
        // 2s liveness pings) to never falsely trip on server-side argon2 hashing.
        .timeout(Duration::from_secs(30))
        .header("X-OpenAWork-Desktop-Auth", desktop_auth_token)
        .json(&serde_json::json!({ "newPassword": new_password }))
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        return Err(response.text().await.map_err(|e| e.to_string())?);
    }

    Ok(())
}

/// 把外部传入的 host 字符串规范化为白名单中允许 sidecar bind 的值。
///
/// 仅允许 `127.0.0.1`（仅本机）与 `0.0.0.0`（局域网共享）两种。
/// 其它值或 `None` 一律降级到 `127.0.0.1`，避免误把公网 IP / 任意主机名传给 sidecar，
/// 也防止前端绕过 UI 直接 IPC 暴露非预期地址。
fn normalize_gateway_host(input: Option<&str>) -> &'static str {
    match input.map(|s| s.trim()) {
        Some("0.0.0.0") => "0.0.0.0",
        _ => "127.0.0.1",
    }
}

/// 解析 sidecar 启动时 `OPENAWORK_WEB_DIST` 应该指向的目录。
///
/// 生产构建中，前端 `apps/web/dist` 通过 `tauri.conf.json` 的
/// `bundle.resources` 复制到资源目录的 `web-dist/` 子目录。返回该绝对路径，
/// 让 agent-gateway 的 `web-static` 插件托管这些静态文件，使局域网设备
/// 通过浏览器访问网关 URL 时直接拿到 OpenAWork 界面而不是 404 / API JSON。
///
/// dev 模式或资源未打包时返回 `None`，gateway 会回退到源码相对路径或跳过托管。
fn resolve_web_dist_path(app: &tauri::AppHandle) -> Option<String> {
    let resource_dir = app.path().resource_dir().ok()?;
    let candidate = resource_dir.join("web-dist");
    if !candidate.is_dir() {
        return None;
    }
    Some(candidate.to_string_lossy().to_string())
}

fn resolve_gateway_resources_path(app: &tauri::AppHandle) -> Option<String> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let candidate = resource_dir.join("gateway-resources");
        if candidate.is_dir() {
            return Some(candidate.to_string_lossy().to_string());
        }
    }

    let source_candidate =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/resources/resources");
    if source_candidate.is_dir() {
        return Some(source_candidate.to_string_lossy().to_string());
    }

    None
}

/// gateway sidecar spawn 的核心实现。`start_gateway` 命令与 crash watchdog 共用此函数。
///
/// 幂等语义（重要）：本函数对「本实例已持有、且健康、且 bind host 未变」的 sidecar
/// **不做任何事**，直接返回 Ok。见下方 `already_owned` 短路分支。
///
/// 端口抢占语义：目标端口已有健康 sidecar 时 **不会** 静默 adopt（历史实现的 bug：
/// adopt 只登记 port 不登记 child，后续 stop_gateway 就没有 child 可以 kill，用户
/// 关闭「Web 端访问」后浏览器仍能访问）。改为先通过 `/__internal/shutdown` 请占用方
/// 优雅退出，再 spawn 自己持有的 child，保证 GatewayState.child 与真实运行的进程一一对应。
/// 注意这条「先关再起」路径只适用于**孤儿**（`guard.child` 为 None 的残留进程）；
/// 自己持有的健康 sidecar 由上面的短路分支保护，不会被重复重启。
///
/// `host` 参数由前端「桌面端 → Web 端访问」section 控制：
/// - `Some("0.0.0.0")` → 局域网共享模式，sidecar bind 全网卡；
/// - `Some("127.0.0.1")` 或 `None` → 仅本机模式（默认）。
async fn spawn_gateway_sidecar(
    app: tauri::AppHandle,
    port: u16,
    host: &'static str,
) -> Result<(), String> {
    // 幂等短路：本实例已经持有该端口上的存活 sidecar，且 bind host 与本次请求一致，
    // 且它仍然健康 —— 直接复用，绝不重启。
    //
    // 为什么必须有这条分支：桌面端前端在**每次页面加载**都会走 bootstrap
    // （`apps/web/src/App.tsx::useDesktopGatewayBootstrap`）→ `start_gateway`。
    // 若此时对「正在服务的健康网关」执行下面的「请对方退出 → 重新 spawn」流程，
    // 端口会关闭约 1-3s（sidecar 是 134MB 的 Bun 单文件二进制，冷启动不便宜），
    // 而本次页面加载立刻发出的请求（`useSessions` 的 `/sessions`）正好落在窗口里，
    // 收到 ECONNREFUSED → Chromium/WebView2 抛 `TypeError: Failed to fetch`
    // → 前端归一成「网络异常，读取会话列表失败。」。连续刷新会叠加多次重启窗口，
    // 因此必现；再刷一次（窗口之外）即恢复。
    //
    // host 必须参与比较：用户在「桌面端 → Web 端访问」里切换局域网共享时，
    // 同一个 port 需要重新 bind 到 0.0.0.0 / 127.0.0.1，不能短路。
    let already_owned = {
        let state = app.state::<GatewayProcess>();
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        guard.child.is_some() && guard.port == Some(port) && guard.bind_host == Some(host)
    };
    if already_owned {
        if is_local_gateway_healthy(port).await {
            update_gateway_health(&app, GatewayHealth::Healthy);
            return Ok(());
        }
        // 同一个 sidecar 仍在启动中（进程活着但尚未开始监听，例如大数据量首次迁移 /
        // 版本维护）：**绝不能**杀掉重来——每次页面加载 / 重试都会把启动进度重置，
        // 启动耗时超过一次等待预算时永远等不到健康。
        // 这里先共用一段启动等待预算；超时后若进程仍活着就返回 Ok，让前端
        // waitForGatewayHealth 继续轮询（前端本地预算 180s）。若进程在等待期间退出，
        // 才落到下面的 spawn 流程重新拉起。
        let deadline = std::time::Instant::now() + STARTUP_HEALTH_WAIT_TIMEOUT;
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(STARTUP_HEALTH_PROBE_INTERVAL).await;
            let alive = {
                let state = app.state::<GatewayProcess>();
                let guard = state.0.lock().map_err(|e| e.to_string())?;
                guard.child.is_some() && guard.port == Some(port)
            };
            if !alive {
                break;
            }
            if is_local_gateway_healthy(port).await {
                update_gateway_health(&app, GatewayHealth::Healthy);
                return Ok(());
            }
        }
        let still_alive = {
            let state = app.state::<GatewayProcess>();
            let guard = state.0.lock().map_err(|e| e.to_string())?;
            guard.child.is_some() && guard.port == Some(port)
        };
        if still_alive {
            return Ok(());
        }
    }

    update_gateway_health(&app, GatewayHealth::Starting);

    // 在拿 GatewayProcess 锁**之前**算数据目录，避免与 SettingsState 形成锁顺序耦合。
    let (data_dir, playwright_browsers_dir) = {
        let settings_state = app.state::<SettingsState>();
        let settings_guard = settings_state
            .0
            .lock()
            .map_err(|e| format!("settings lock poisoned: {e}"))?;
        (
            gateway_data_dir(&app, &settings_guard),
            playwright_browsers_dir(&app, &settings_guard),
        )
    };
    let _ = fs::create_dir_all(&data_dir);
    let _ = fs::create_dir_all(&playwright_browsers_dir);

    let state = app.state::<GatewayProcess>();
    let gateway_state = state.0.clone();

    // 提前从 guard 中提取所需数据，然后在 spawn 之后再短暂加锁写回，
    // 确保 MutexGuard 不会跨越任何 await 点（Tauri command 要求 future 为 Send）。
    let (previous_port, generation, desktop_auth_token) = {
        let mut guard = gateway_state.lock().map_err(|e| e.to_string())?;
        let previous_port = guard.port;
        if let Some(child) = guard.child.take() {
            let _ = child.kill();
            guard.port = None;
        }
        guard.generation = guard.generation.wrapping_add(1);
        let generation = guard.generation;
        let desktop_auth_token = guard.desktop_auth_token.clone();
        (previous_port, generation, desktop_auth_token)
    };

    if previous_port == Some(port) {
        std::thread::sleep(Duration::from_millis(250));
        // 旧 sidecar 刚被 kill，端口释放可能滞后于信号；给一点有界等待，
        // 避免下面的端口预检把它误判成「被其他程序占用」。
        let _ = wait_for_port_free(port, Duration::from_secs(2)).await;
    }

    // 端口预检 + 占用处理：
    // - 端口空闲：正常 spawn；
    // - 被健康 OpenAWork 网关占用：视为孤儿 sidecar，先请它优雅退出再 spawn；
    // - 被其他程序占用：立即失败并给出可操作提示，避免 spawn 后等待超时，
    //   最终只在前端看到误导性的「健康检查未通过」。
    if probe_port(port).await == PortProbe::Occupied {
        let was_healthy = is_local_gateway_healthy(port).await;

        // 端口已经被占用时，**不能**直接 adopt：adopt 只写 `guard.port`、不写 `guard.child`，
        // 之后 `stop_gateway` 就没有 child 句柄可以 kill，表现为「关了还能访问 Web」。
        // 正确做法：如果占用方是带我们 desktop auth token 的 sidecar（通常是上次崩溃残留
        // 的孤儿），先请它通过 `/__internal/shutdown` 优雅退出；等端口释放后再 spawn 一个
        // 由本次桌面持有 CommandChild 句柄的新 sidecar。
        //
        // 非健康占用方也要尝试 shutdown 一次：它可能是本机 OpenAWork sidecar 的异常 / 启动中
        // 残留（认我们的 token），只有退不掉时才判定为其他程序占用——否则会把「自己的
        // 残留进程」误报成「端口被其他程序占用」。
        let shutdown_accepted = request_sidecar_shutdown(port, &desktop_auth_token).await;
        if was_healthy || shutdown_accepted {
            if !wait_for_port_released(port, Duration::from_secs(3)).await
                || !wait_for_port_free(port, Duration::from_secs(2)).await
            {
                update_gateway_health(&app, GatewayHealth::Failed);
                return Err(format!(
                    "端口 {port} 已被占用，无法启动网关。\n\n\
                     可能原因：上一次 OpenAWork 未正常退出，残留进程仍在占用端口。\n\n\
                     解决方案：\n\
                     1. 关闭占用端口的程序\n\
                     2. 重启电脑释放残留端口\n\
                     3. 更换其他端口"
                ));
            }
        } else {
            update_gateway_health(&app, GatewayHealth::Failed);
            return Err(format!(
                "端口 {port} 已被占用（该端口上不是健康的 OpenAWork 网关），无法启动本地网关。\n\n\
                 请关闭占用该端口的程序，或在启动向导 / 桌面设置中改用其他端口（例如 3000）。"
            ));
        }
    }

    // gateway 已编译为独立 Bun 二进制（binaries/openawork-gateway-<triple>），
    // 无需传 entry 路径，也不依赖 node_modules，直接启动即可。
    //
    // OPENAWORK_APP_VERSION：必须显式从 Tauri `package_info` 注入，否则在
    // 「卸载但保留用户数据 → 安装新版本」场景下，gateway 会因为找不到磁盘
    // 上的 root package.json 而退化到兜底版本号 '0.0.1'，导致前端「设置 →
    // 工作区」展示的「当前版本」与实际安装包版本不一致。
    let app_version = app.package_info().version.to_string();
    let desktop_control_url = match std::env::var("OPENAWORK_DESKTOP_CONTROL_URL") {
        Ok(url) if !url.trim().is_empty() => url,
        _ => {
            let bridge = app.state::<DesktopControlBridgeProcess>();
            bridge.ensure_started(desktop_auth_token.clone()).await?
        }
    };
    // Windows GUI launches often inherit `C:\WINDOWS\system32` as cwd. The
    // gateway falls back to process.cwd() for WORKSPACE_ROOT when no env is
    // set; pin sidecar cwd to the data dir so bash tool-output truncation
    // never tries to mkdir under System32.
    let sidecar_cwd = data_dir.clone();
    let _ = fs::create_dir_all(&sidecar_cwd);

    let mut command = app
        .shell()
        .sidecar("openawork-gateway")
        .map_err(|e| e.to_string())?
        .current_dir(sidecar_cwd)
        .env("GATEWAY_PORT", port.to_string())
        .env("GATEWAY_HOST", host)
        .env("DESKTOP_AUTOMATION", "1")
        .env("OPENAWORK_DESKTOP_AUTH_TOKEN", desktop_auth_token.clone())
        .env("OPENAWORK_DESKTOP_CONTROL_TOKEN", desktop_auth_token)
        .env("OPENAWORK_DATA_DIR", data_dir.to_string_lossy().to_string())
        // 桌面端 sidecar 的端口 / 数据目录由桌面端（GATEWAY_PORT / OPENAWORK_DATA_DIR）
        // 决定，不能读取全局引导配置（%APPDATA%/OpenAWork/gateway-bootstrap.json）：
        // 那里若残留旧的 port / dataDir（例如以前连过远端网关时写过），会静默覆盖桌面
        // 端选择的端口，表现为「健康检查一直超时 / 连不上本地网关」。这里把引导配置
        // 隔离到数据目录内，保持桌面端环境变量为唯一权威来源。
        .env(
            "OPENAWORK_BOOTSTRAP_PATH",
            data_dir.join("gateway-bootstrap.json").to_string_lossy().to_string(),
        )
        .env("OPENAWORK_APP_VERSION", app_version)
        // 让 sidecar 监视 Tauri 主进程；主进程被强杀 / 系统崩溃 / 安装器卸载
        // 时未走 RunEvent::Exit 的场景下，sidecar 自我退出避免变孤儿。
        .env("OPENAWORK_PARENT_PID", std::process::id().to_string());

    // 桌面端 sidecar 也提供 Web 前端静态资源，让局域网设备通过浏览器
    // 访问网关 URL 时直接拿到 OpenAWork 界面，而不是 404。resource_dir
    // 解析失败（比如 dev 模式资源未打包）时不传该 env，gateway 的
    // web-static.ts 会回退到源码相对路径或直接跳过托管。
    if let Some(web_dist) = resolve_web_dist_path(&app) {
        command = command.env("OPENAWORK_WEB_DIST", web_dist);
    }
    if let Some(resources_dir) = resolve_gateway_resources_path(&app) {
        command = command.env("OPENAWORK_RESOURCES_DIR", resources_dir);
    }
    // Playwright 受管浏览器目录：live 浏览器预览与 `desktop_automation` 工具共用
    // 同一个 sidecar 进程，这里统一注入；外部已提供该 env 时沿用外部值
    // （开发机常见），否则落到数据目录下的 browsers/。
    command = command.env("PLAYWRIGHT_BROWSERS_PATH", &playwright_browsers_dir);
    command = command.env("OPENAWORK_DESKTOP_CONTROL_URL", desktop_control_url);

    let (mut rx, child) = command.spawn().map_err(|e| e.to_string())?;

    // spawn 成功后短暂加锁写回 child / port / bind_host。
    {
        let mut guard = gateway_state.lock().map_err(|e| e.to_string())?;
        guard.child = Some(child);
        guard.port = Some(port);
        guard.bind_host = Some(host);
    }

    // 等待网关变为健康后再返回，让前端的 waitForGatewayHealth 能快速通过。
    //
    // Linux sidecar 是 shell wrapper + gzip 解压，AppImage 场景下 FUSE 读取 +
    // 解压可能需要数秒；Windows/macOS 是直接可执行文件，通常 1-3s 内启动。
    // 使用自适应探测间隔：前 10 次 200ms（快速响应已缓存/非 Linux 场景），
    // 之后 500ms，总计最多约 27s。
    //
    // 同时通过 Arc<AtomicBool> 监听 sidecar 退出事件——若进程提前崩溃则
    // 立即跳出健康等待，避免白等 27s。
    let process_exited = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let process_exited_clone = process_exited.clone();

    // sidecar 最近 stderr 行数上限：只保留尾部，用于把「进程启动即退出」的真实
    // 原因回传给前端——否则用户只会看到一句与事实不符的「端口可能被占用」。
    const SIDECAR_STDERR_TAIL_LINES: usize = 40;
    let stderr_tail = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let stderr_tail_for_task = stderr_tail.clone();

    let app_for_task = app.clone();
    let gateway_state_for_task = gateway_state.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(data) => {
                    if let Ok(text) = String::from_utf8(data) {
                        eprintln!("[gateway stdout] {}", text.trim());
                    }
                }
                CommandEvent::Stderr(data) => {
                    if let Ok(text) = String::from_utf8(data) {
                        let line = text.trim().to_string();
                        eprintln!("[gateway stderr] {}", line);
                        if let Ok(mut lines) = stderr_tail_for_task.lock() {
                            lines.push(line);
                            let overflow = lines.len().saturating_sub(SIDECAR_STDERR_TAIL_LINES);
                            if overflow > 0 {
                                lines.drain(0..overflow);
                            }
                        }
                    }
                }
                CommandEvent::Terminated(status) => {
                    eprintln!("[gateway] terminated with status: {:?}", status);
                    break;
                }
                CommandEvent::Error(err) => {
                    eprintln!("[gateway] error: {}", err);
                    break;
                }
                _ => {}
            }
        }

        // 标记进程已退出，让健康等待循环能提前跳出。
        process_exited_clone.store(true, std::sync::atomic::Ordering::Release);

        // 区分「主动退出」与「崩溃」：主动退出时 stop_gateway / shutdown_gateway_child
        // 会把 generation +1；崩溃时 generation 保持与 spawn 时一致。
        let crashed = {
            match gateway_state_for_task.lock() {
                Ok(guard) => guard.generation == generation,
                Err(_) => false,
            }
        };

        clear_gateway_child(&gateway_state_for_task, generation);

        if !crashed {
            update_gateway_health(&app_for_task, GatewayHealth::Stopped);
            return;
        }

        update_gateway_health(&app_for_task, GatewayHealth::Failed);
        let _ = app_for_task.emit("gateway:crashed", serde_json::json!({ "port": port }));
    });

    // 健康等待循环:固定总上限(见 STARTUP_HEALTH_WAIT_TIMEOUT)。
    let startup_healthy = {
        let deadline = std::time::Instant::now() + STARTUP_HEALTH_WAIT_TIMEOUT;
        let mut healthy = false;
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(STARTUP_HEALTH_PROBE_INTERVAL).await;

            if process_exited.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }

            if is_local_gateway_healthy(port).await {
                healthy = true;
                break;
            }
        }
        healthy
    };

    if startup_healthy {
        update_gateway_health(&app, GatewayHealth::Healthy);
    } else if process_exited.load(std::sync::atomic::Ordering::Acquire) {
        // 进程在健康等待期间就退出了：这不是「启动慢」，而是启动失败。必须直接
        // 返回 Err 并带上 sidecar 的 stderr——否则前端只能看到「健康检查未通过」，
        // 而真实原因（端口被占用、二进制损坏、env 缺失）全留在终端日志里。
        update_gateway_health(&app, GatewayHealth::Failed);
        let detail = stderr_tail
            .lock()
            .map(|lines| lines.join("\n"))
            .unwrap_or_default();
        let detail = if detail.trim().is_empty() {
            "（sidecar 未输出 stderr）".to_string()
        } else {
            detail
        };
        return Err(format!(
            "本地网关启动后立即退出，端口 {port} 可能已被占用。\n\n\
             建议：\n\
             1. 关闭占用该端口的程序，或换一个端口重试；\n\
             2. 若开启了代理软件，请把 127.0.0.1 / localhost 加入排除列表；\n\
             3. 应用日志中的 [gateway stderr] 有完整输出。\n\n\
             sidecar 输出：\n{detail}"
        ));
    }

    spawn_health_probe(&app, port);

    Ok(())
}

/// 周期性 ping `/health` 探测网关健康。每 5s 一次，连续 3 次失败标记 Failed；
/// 任意一次成功立即标记 Healthy。当 `port` 不再是 GatewayProcess 当前端口（用户切端口）
/// 或网关已被 stop_gateway 主动停掉，则该 task 自然退出。
fn spawn_health_probe(app: &tauri::AppHandle, port: u16) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut consecutive_fail = 0_u32;
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;

            let still_owned = {
                match app.try_state::<GatewayProcess>() {
                    Some(state) => match state.0.lock() {
                        Ok(guard) => guard.port == Some(port),
                        Err(_) => false,
                    },
                    None => false,
                }
            };
            if !still_owned {
                // 端口已变 / sidecar 主动停掉 → 退出当前 probe，新 sidecar 启动会另起一个。
                return;
            }

            if is_local_gateway_healthy(port).await {
                consecutive_fail = 0;
                update_gateway_health(&app, GatewayHealth::Healthy);
            } else {
                consecutive_fail += 1;
                if consecutive_fail >= 3 {
                    update_gateway_health(&app, GatewayHealth::Failed);
                }
            }
        }
    });
}

#[tauri::command]
async fn start_gateway(
    port: u16,
    host: Option<String>,
    app: tauri::AppHandle,
    _state: State<'_, GatewayProcess>,
) -> Result<(), String> {
    let bind_host = normalize_gateway_host(host.as_deref());
    spawn_gateway_sidecar(app, port, bind_host).await
}

/// 列出本机所有非回环、非链路本地、且属于私有网段（RFC1918）的 IPv4 地址。
///
/// 用于「桌面端 → Web 端访问」section 在 LAN 共享模式下展示「同局域网设备可用的 URL」。
/// 公网 IP / CGNAT 段被刻意过滤，避免在 UI 上引导用户把 sidecar 暴露到公网。
#[tauri::command]
async fn list_lan_addresses() -> Result<Vec<String>, String> {
    use local_ip_address::list_afinet_netifas;
    use std::net::IpAddr;

    let ifaces = list_afinet_netifas().map_err(|e| e.to_string())?;
    let mut out: Vec<String> = ifaces
        .into_iter()
        .filter_map(|(_name, ip)| match ip {
            IpAddr::V4(v4)
                if !v4.is_loopback()
                    && !v4.is_link_local()
                    && !v4.is_unspecified()
                    && !v4.is_multicast()
                    && !v4.is_broadcast()
                    && v4.is_private() =>
            {
                Some(v4.to_string())
            }
            _ => None,
        })
        .collect();
    out.sort();
    out.dedup();
    Ok(out)
}

#[tauri::command]
async fn stop_gateway(
    app: tauri::AppHandle,
    state: State<'_, GatewayProcess>,
) -> Result<(), String> {
    // 取出 child / port / token 的快照后立即释放锁；HTTP shutdown 和 child.kill() 都
    // 不需要再持有 GatewayState。同时把 generation +1，保证 sidecar 退出触发的
    // CommandEvent::Terminated 被识别成「主动退出」而非「崩溃」，避免前端的
    // gateway:crashed 监听器触发自动重启。
    let (child, port, token) = {
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        guard.generation = guard.generation.wrapping_add(1);
        let child = guard.child.take();
        let port = guard.port.take();
        // bind_host 必须一起清掉，否则下次 start_gateway 会误判「已持有同一 port+host
        // 的健康 sidecar」而短路复用，实际进程已经被停掉。
        guard.bind_host = None;
        let token = guard.desktop_auth_token.clone();
        (child, port, token)
    };

    // 先请 sidecar 通过 `/__internal/shutdown` 优雅退出。这条路径对**孤儿 sidecar**
    // 尤其重要：如果先前 spawn 走了 adopt 分支（虽然当前代码不再 adopt，但为了未来
    // 兼容性和多实例场景仍保留此兜底），`child` 可能是 None，HTTP shutdown 能
    // 兜住「关了还能访问 Web」的问题。token 跨会话持久化，所以上次残留的 sidecar
    // 也认得我们的鉴权头。
    if let Some(p) = port {
        let _ = request_sidecar_shutdown(p, &token).await;
        // 等最多 2s 让对方 process.exit 完成；释放端口。
        let _ = wait_for_port_released(p, Duration::from_secs(2)).await;
    }

    // 即使 HTTP shutdown 成功了，也把 child.kill() 再走一次兜底——防止
    // `/__internal/shutdown` 的 `setTimeout(... , 100)` 由于事件循环堵塞被延后。
    if let Some(c) = child {
        let _ = c.kill();
    }

    update_gateway_health(&app, GatewayHealth::Stopped);
    Ok(())
}

/// 读取灵动岛当前状态(供前端挂载 / 设置页回读)。
#[tauri::command]
fn island_get_state(app: tauri::AppHandle) -> Result<IslandStateView, String> {
    let enabled = app
        .try_state::<SettingsState>()
        .and_then(|state| state.0.lock().ok().map(|guard| island_is_enabled(&guard)))
        .unwrap_or(true);
    let expanded = app
        .try_state::<IslandState>()
        .map(|state| state.expanded.load(Ordering::Relaxed))
        .unwrap_or(false);
    let theme = app.try_state::<IslandState>().and_then(|state| {
        state
            .last_theme
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
    });
    Ok(IslandStateView {
        enabled,
        visible: island_is_visible(&app),
        expanded,
        theme,
    })
}

/// 读取灵动岛锚点(当前比例 + 可移动行程),供前端做拖动换算。
#[tauri::command]
fn island_get_anchor(app: tauri::AppHandle) -> Result<IslandAnchorView, String> {
    Ok(IslandAnchorView {
        ratio: island_anchor_ratio(&app),
        travel_px: island_travel(&app, ISLAND_COLLAPSED_WIDTH),
    })
}

/// 设置灵动岛水平锚点。
///
/// `persist = false` 用于拖动过程中的高频更新(只移动窗口、不写盘);
/// `persist = true` 用于松手落位与双击复位(写入 desktop-settings.json)。
#[tauri::command]
fn island_set_anchor(app: tauri::AppHandle, ratio: f64, persist: bool) -> Result<(), String> {
    if !ratio.is_finite() {
        return Err("锚点比例必须是有限数值".to_string());
    }
    let clamped = ratio.clamp(0.0, 1.0);
    if let Some(state) = app.try_state::<IslandState>() {
        if let Ok(mut guard) = state.anchor_ratio.lock() {
            *guard = clamped;
        }
    }
    if persist {
        if let Some(state) = app.try_state::<SettingsState>() {
            if let Ok(mut guard) = state.0.lock() {
                guard.island_anchor_ratio = Some(clamped);
                save_settings(&app, &guard);
            }
        }
    }
    // 尺寸保持当前值,避免把正在跑的展开 / 折叠补间打断。
    if let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) {
        let width = island_window_logical_size(&window)
            .map(|(current_width, _)| current_width)
            .unwrap_or(ISLAND_COLLAPSED_WIDTH);
        let (x, y) = island_position_for(&app, width, clamped);
        let _ = window.set_position(tauri::LogicalPosition::new(x, y));
    }
    Ok(())
}

/// 展开 / 折叠灵动岛窗口。
#[tauri::command]
fn island_set_expanded(app: tauri::AppHandle, expanded: bool) -> Result<(), String> {
    apply_island_expanded(&app, expanded);
    Ok(())
}

/// 切换灵动岛显示 / 隐藏。返回切换后是否可见。
#[tauri::command]
fn island_toggle_visible(app: tauri::AppHandle) -> Result<bool, String> {
    Ok(toggle_island_visible(&app))
}

/// island WebView 挂载完成后调用,置位就绪标记(未就绪前 Rust 不转发状态)。
///
/// 就绪时补发一次挂载前缓存的最后一个状态:island 窗口刚创建时主窗口可能已经
/// 上报过(启动竞态),不补发浮窗会一直停在默认的「待机」。
#[tauri::command]
fn mark_island_host_ready(app: tauri::AppHandle) -> Result<(), String> {
    let Some(state) = app.try_state::<IslandState>() else {
        return Err("灵动岛状态未初始化".to_string());
    };
    state.host_ready.store(true, Ordering::Relaxed);
    // 先取出再 emit:不持锁做跨窗口发送。
    let pending = match state.last_agent_state.lock() {
        Ok(cached) => (*cached).clone(),
        Err(_) => None,
    };
    if let Some(payload) = pending {
        let _ = app.emit_to(ISLAND_WINDOW_LABEL, EVT_ISLAND_AGENT_STATE, payload);
    }
    let pending_theme = match state.last_theme.lock() {
        Ok(cached) => cached.clone(),
        Err(_) => None,
    };
    if let Some(theme) = pending_theme {
        let _ = app.emit_to(ISLAND_WINDOW_LABEL, EVT_ISLAND_THEME, theme);
    }
    Ok(())
}

/// 主窗口上报 Agent 运行状态 → 由 Rust 转发给 island 窗口。
///
/// 走 Rust 转发而非前端直发:主窗口 capability 显式 `deny-emit`,且跨窗口
/// emit 由原生侧统一出口更易排查。island 未就绪时只缓存状态、不 emit(host-ready
/// 前 WebView 还没有监听方,发了必丢)。
#[tauri::command]
fn island_report_agent_state(
    app: tauri::AppHandle,
    state: String,
    session_id: Option<String>,
    title: Option<String>,
    preview: Option<String>,
) -> Result<(), String> {
    let payload = serde_json::json!({
        "state": state,
        "sessionId": session_id,
        "title": title,
        "preview": preview,
    });
    let Some(island) = app.try_state::<IslandState>() else {
        return Ok(());
    };
    if let Ok(mut cached) = island.last_agent_state.lock() {
        *cached = Some(payload.clone());
    }
    if !island.host_ready.load(Ordering::Relaxed) {
        return Ok(());
    }
    let _ = app.emit_to(ISLAND_WINDOW_LABEL, EVT_ISLAND_AGENT_STATE, payload);
    Ok(())
}

/// 主窗口上报当前主题（风格 + 已解析的明暗模式）→ 由 Rust 转发给 island 窗口。
///
/// 与 `island_report_agent_state` 同一套竞态处理：island 未就绪时只缓存，
/// `mark_island_host_ready` 时补发；同时写入 `IslandState` 供 `island_get_state` 回读。
#[tauri::command]
fn island_report_theme(app: tauri::AppHandle, style: String, mode: String) -> Result<(), String> {
    if !is_valid_island_theme(&style, &mode) {
        return Err(format!("非法主题参数: {style}/{mode}"));
    }
    let payload = IslandThemeView { style, mode };
    let Some(island) = app.try_state::<IslandState>() else {
        return Ok(());
    };
    if let Ok(mut cached) = island.last_theme.lock() {
        *cached = Some(payload.clone());
    }
    if !island.host_ready.load(Ordering::Relaxed) {
        return Ok(());
    }
    let _ = app.emit_to(ISLAND_WINDOW_LABEL, EVT_ISLAND_THEME, payload);
    Ok(())
}

/// island 窗口请求打开某个会话:唤回主窗口并转发导航事件。
#[tauri::command]
fn island_navigate(app: tauri::AppHandle, session_id: String) -> Result<(), String> {
    restore_main_window(&app);
    let _ = app.emit_to(
        "main",
        EVT_ISLAND_NAVIGATE,
        serde_json::json!({ "sessionId": session_id }),
    );
    Ok(())
}

#[tauri::command]
async fn restart_app(
    app: tauri::AppHandle,
    state: State<'_, GatewayProcess>,
) -> Result<(), String> {
    let _ = stop_gateway(app.clone(), state).await;
    let current_exe = std::env::current_exe().map_err(|error| error.to_string())?;
    Command::new(current_exe)
        .spawn()
        .map_err(|error| error.to_string())?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
async fn gateway_status(state: State<'_, GatewayProcess>) -> Result<bool, String> {
    let guard = state.0.lock().map_err(|e| e.to_string())?;
    Ok(guard.child.is_some())
}

#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let folder = app.dialog().file().blocking_pick_folder();
    Ok(folder.map(|p| p.to_string()))
}

#[tauri::command]
async fn open_artifact_path(app: tauri::AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| e.to_string())
}

fn sanitize_export_filename(filename: &str) -> String {
    let fallback = "openawork-export.txt";
    let base = Path::new(filename)
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or(fallback);
    let sanitized: String = base
        .chars()
        .map(|value| {
            if value.is_control() || value == '/' || value == '\\' {
                '_'
            } else {
                value
            }
        })
        .collect();
    if sanitized.trim().is_empty() {
        fallback.to_string()
    } else {
        sanitized
    }
}

fn save_export_bytes_with_dialog(
    app: &tauri::AppHandle,
    filename: &str,
    bytes: &[u8],
) -> Result<Option<String>, String> {
    let filename = sanitize_export_filename(filename);
    let Some(path) = app
        .dialog()
        .file()
        .set_file_name(&filename)
        .blocking_save_file()
    else {
        return Ok(None);
    };
    let path = path.to_string();
    fs::write(&path, bytes).map_err(|error| error.to_string())?;
    Ok(Some(path))
}

#[tauri::command]
async fn save_export_file(
    app: tauri::AppHandle,
    filename: String,
    content: String,
) -> Result<Option<String>, String> {
    save_export_bytes_with_dialog(&app, &filename, content.as_bytes())
}

#[tauri::command]
async fn save_export_file_bytes(
    app: tauri::AppHandle,
    filename: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    save_export_bytes_with_dialog(&app, &filename, &bytes)
}

/// 把 PathBuf 转为前端友好的字符串（lossy 处理非 UTF-8 字节，避免 panic）。
fn path_to_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// 读取桌面端配置（含 effective 路径与 autostart 状态），供设置页一次性渲染。
#[tauri::command]
async fn get_desktop_settings(
    app: tauri::AppHandle,
    state: State<'_, SettingsState>,
) -> Result<DesktopSettingsView, String> {
    let snapshot = state.0.lock().map_err(|e| e.to_string())?.clone();
    let custom = snapshot.data_root.as_ref().map(|p| path_to_string(p));
    let effective = effective_data_root(&app, &snapshot);
    let default_root = default_data_root(&app);
    let settings_path = settings_file(&app);
    Ok(DesktopSettingsView {
        close_behavior: snapshot.close_behavior,
        has_seen_tray_hint: snapshot.has_seen_tray_hint,
        effective_data_root: path_to_string(&effective),
        custom_data_root: custom,
        default_data_root: path_to_string(&default_root),
        settings_file_path: path_to_string(&settings_path),
        autostart_enabled: autostart_enabled(&app),
        has_pin: snapshot.pin_hash.is_some(),
        idle_lock_minutes: snapshot.idle_lock_minutes,
        pin_digits: PIN_DIGITS,
        update_channel: snapshot
            .update_channel
            .clone()
            .unwrap_or_else(|| "preview".to_string()),
        island_enabled: island_is_enabled(&snapshot),
    })
}

/// 设置解锁 PIN。若已有 PIN，需要在 `current_pin` 传入旧 PIN 验证。首次设置则留空。
#[tauri::command]
async fn set_desktop_pin(
    app: tauri::AppHandle,
    pin: String,
    current_pin: Option<String>,
) -> Result<DesktopSettingsView, String> {
    validate_pin_format(&pin)?;

    {
        let settings_state = app.state::<SettingsState>();
        let mut guard = settings_state.0.lock().map_err(|e| e.to_string())?;

        // 已设 PIN：必须先校验旧 PIN 才能改。
        if let Some(existing) = guard.pin_hash.as_ref() {
            let current = current_pin.unwrap_or_default();
            if current.is_empty() || !verify_pin(&current, existing) {
                return Err("当前 PIN 校验失败".to_string());
            }
        }

        guard.pin_hash = Some(hash_pin(&pin)?);
        save_settings(&app, &guard);
    }

    // 新设 PIN 成功 —— 设定已解锁状态，前端不会立刻被锁出去。
    set_locked(&app, false);
    let state = app.state::<SettingsState>();
    get_desktop_settings(app.clone(), state).await
}

/// 移除 PIN（关闭锁屏功能）。必须传入当前正确的 PIN。
#[tauri::command]
async fn remove_desktop_pin(
    app: tauri::AppHandle,
    current_pin: String,
) -> Result<DesktopSettingsView, String> {
    {
        let settings_state = app.state::<SettingsState>();
        let mut guard = settings_state.0.lock().map_err(|e| e.to_string())?;
        let Some(existing) = guard.pin_hash.clone() else {
            return Err("当前未设置 PIN".to_string());
        };
        if !verify_pin(&current_pin, &existing) {
            return Err("PIN 不正确".to_string());
        }
        guard.pin_hash = None;
        save_settings(&app, &guard);
    }

    set_locked(&app, false);
    let state = app.state::<SettingsState>();
    get_desktop_settings(app.clone(), state).await
}

/// PIN 验证结果。`ok=true` 表示解锁成功；否则结合 `lockout_seconds` 和
/// `attempts_remaining` 告知前端该显示「错误」还是「已锁死」。
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifyPinResult {
    ok: bool,
    /// `Some(secs)` 表示当前或刚触发锁死；前端应禁用输入框 + 倒计时。
    lockout_seconds: u64,
    /// 尚未锁死时——剩余尝试次数（已锁死时 = 0）。
    attempts_remaining: u32,
}

/// 验证 PIN：
/// - 如果当前锁死中 → 直接返回 `ok=false, lockout_seconds>0`，不消耗尝试次数；
/// - 成功 → 解锁 + 清零计数；
/// - 失败 → `failed_attempts+1`，到 `PIN_MAX_ATTEMPTS` 上锁 `PIN_LOCKOUT_DURATION` 并清零计数。
#[tauri::command]
async fn verify_desktop_pin(app: tauri::AppHandle, pin: String) -> Result<VerifyPinResult, String> {
    // 先检查当前是否处于锁死期。
    {
        let lock_state = app.state::<LockState>();
        let guard = lock_state.0.lock().map_err(|e| e.to_string())?;
        let remaining = pin_lockout_remaining_secs(&guard);
        if remaining > 0 {
            return Ok(VerifyPinResult {
                ok: false,
                lockout_seconds: remaining,
                attempts_remaining: 0,
            });
        }
    }

    let hash = {
        let state = app.state::<SettingsState>();
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        match guard.pin_hash.clone() {
            Some(h) => h,
            None => {
                set_locked(&app, false);
                return Ok(VerifyPinResult {
                    ok: true,
                    lockout_seconds: 0,
                    attempts_remaining: PIN_MAX_ATTEMPTS,
                });
            }
        }
    };

    if verify_pin(&pin, &hash) {
        set_locked(&app, false);
        return Ok(VerifyPinResult {
            ok: true,
            lockout_seconds: 0,
            attempts_remaining: PIN_MAX_ATTEMPTS,
        });
    }

    // 验证失败——叠加错误计数，到阈值则触发锁死。
    let (lockout_seconds, attempts_remaining) = {
        let lock_state = app.state::<LockState>();
        let mut guard = lock_state.0.lock().map_err(|e| e.to_string())?;
        guard.failed_attempts = guard.failed_attempts.saturating_add(1);
        if guard.failed_attempts >= PIN_MAX_ATTEMPTS {
            guard.locked_until = Some(Instant::now() + PIN_LOCKOUT_DURATION);
            guard.failed_attempts = 0;
            (PIN_LOCKOUT_DURATION.as_secs(), 0)
        } else {
            (0_u64, PIN_MAX_ATTEMPTS - guard.failed_attempts)
        }
    };

    Ok(VerifyPinResult {
        ok: false,
        lockout_seconds,
        attempts_remaining,
    })
}

/// 查询当前锁定状态（供前端挂载时决定是否立刻展示 UnlockOverlay）。
#[tauri::command]
async fn get_lock_state(app: tauri::AppHandle) -> Result<LockStateView, String> {
    Ok(LockStateView {
        locked: read_locked(&app),
        has_pin: has_pin(&app),
    })
}

#[tauri::command]
async fn update_desktop_settings(
    app: tauri::AppHandle,
    patch: DesktopSettingsPatch,
) -> Result<DesktopSettingsView, String> {
    if let Some(behavior) = patch.close_behavior {
        apply_close_behavior(&app, behavior);
    }
    if let Some(seen) = patch.has_seen_tray_hint {
        if let Some(state) = app.try_state::<SettingsState>() {
            if let Ok(mut guard) = state.0.lock() {
                guard.has_seen_tray_hint = seen;
                save_settings(&app, &guard);
            }
        }
    }
    if let Some(idle) = patch.idle_lock_minutes {
        if let Some(state) = app.try_state::<SettingsState>() {
            if let Ok(mut guard) = state.0.lock() {
                // `Some(0)` 也视为禁用（与 `None` 等效），统一存为 `None` 防止歧义。
                guard.idle_lock_minutes = match idle {
                    Some(n) if n > 0 => Some(n),
                    _ => None,
                };
                save_settings(&app, &guard);
            }
        }
    }
    if let Some(channel) = patch.update_channel {
        if channel == "preview" || channel == "stable" {
            if let Some(state) = app.try_state::<SettingsState>() {
                if let Ok(mut guard) = state.0.lock() {
                    guard.update_channel = Some(channel);
                    save_settings(&app, &guard);
                }
            }
        }
    }
    if let Some(enabled) = patch.island_enabled {
        if let Some(state) = app.try_state::<SettingsState>() {
            if let Ok(mut guard) = state.0.lock() {
                guard.island_enabled = Some(enabled);
                save_settings(&app, &guard);
            }
        }
        // 开关即时生效:开启则创建/显示,关闭则隐藏(不销毁窗口,便于再次开启)。
        if enabled {
            if ensure_island_window(&app) {
                if let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) {
                    let _ = window.show();
                }
                start_island_reposition(&app);
            }
        } else if let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) {
            let _ = window.hide();
            stop_island_reposition(&app);
        }
    }
    let state = app.state::<SettingsState>();
    get_desktop_settings(app.clone(), state).await
}

/// 前端检测到用户空闲超时时调用：如已设 PIN 则锁定窗口。未设 PIN 时为 no-op。
#[tauri::command]
async fn lock_desktop_now(app: tauri::AppHandle) -> Result<LockStateView, String> {
    if has_pin(&app) {
        set_locked(&app, true);
    }
    Ok(LockStateView {
        locked: read_locked(&app),
        has_pin: has_pin(&app),
    })
}

/// 切换开机自启，返回最新视图。
#[tauri::command]
async fn set_autostart_enabled(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<DesktopSettingsView, String> {
    apply_autostart(&app, enabled);
    let state = app.state::<SettingsState>();
    get_desktop_settings(app.clone(), state).await
}

/// 递归拷贝目录 `src` 到 `dst`。`dst` 不存在会被创建。
///
/// 失败时把错误以 String 返回；不会自动回滚已拷贝的部分（调用方负责）。
fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("create {} failed: {e}", dst.display()))?;
    let entries =
        fs::read_dir(src).map_err(|e| format!("read_dir {} failed: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to)?;
        } else if file_type.is_symlink() {
            // 直接跳过 symlink，避免在 Windows 上无权限链接造成失败。
            continue;
        } else {
            fs::copy(&from, &to)
                .map_err(|e| format!("copy {} -> {} failed: {e}", from.display(), to.display()))?;
        }
    }
    Ok(())
}

/// 校验拷贝结果：递归比较目标目录的文件计数应 ≥ 源（symlink 已跳过故允许相等或大于）。
fn count_files(dir: &Path) -> usize {
    let mut count = 0_usize;
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            count += count_files(&entry.path());
        } else if file_type.is_file() {
            count += 1;
        }
    }
    count
}

/// 把数据根目录从当前位置迁移到 `new_root`：
///
/// 1. 校验 `new_root` 可创建（或已存在且可写）；
/// 2. 停掉本进程启动的 sidecar（释放 SQLite 文件锁）；
/// 3. 把 `<old_effective_root>/agent-gateway` 拷贝到 `<new_root>/agent-gateway`；
/// 4. 校验文件数量 ≥ 源；
/// 5. 写新 `data_root` 到 settings 并删除旧 agent-gateway 目录。
///
/// 注意：迁移完成后**不会自动重启 sidecar**——前端在收到成功响应后，
/// 应主动调用 `start_gateway(port)`，沿用之前的端口即可（参见
/// `use-settings-environment.ts` 的 `saveGatewayUrl` 流程）。
#[tauri::command]
async fn migrate_data_root(
    app: tauri::AppHandle,
    new_root: String,
) -> Result<DesktopSettingsView, String> {
    let new_root_path = PathBuf::from(new_root.trim());
    if new_root_path.as_os_str().is_empty() {
        return Err("new_root 不能为空".to_string());
    }

    let old_root = {
        let state = app.state::<SettingsState>();
        let guard = state.0.lock().map_err(|e| e.to_string())?;
        effective_data_root(&app, &guard)
    };

    let old_root_canonical = fs::canonicalize(&old_root).unwrap_or_else(|_| old_root.clone());
    let new_root_canonical = if new_root_path.exists() {
        fs::canonicalize(&new_root_path).unwrap_or_else(|_| new_root_path.clone())
    } else {
        new_root_path.clone()
    };
    if old_root_canonical == new_root_canonical {
        return Err("新目录与当前数据目录相同".to_string());
    }

    fs::create_dir_all(&new_root_path)
        .map_err(|e| format!("无法创建目标目录 {}: {e}", new_root_path.display()))?;

    let old_gw = old_root.join(GATEWAY_SUBDIR);
    let new_gw = new_root_path.join(GATEWAY_SUBDIR);

    if new_gw.exists() {
        let entries = fs::read_dir(&new_gw).map(|it| it.count()).unwrap_or(0);
        if entries > 0 {
            return Err(format!(
                "目标目录已存在且非空: {}。请清空或选择其它目录。",
                new_gw.display()
            ));
        }
    }

    // 先停掉自己启动的 sidecar，释放 sqlite 文件锁，再开始拷贝。
    shutdown_gateway_child(&app);

    if old_gw.exists() {
        let src_count = count_files(&old_gw);
        copy_dir_recursive(&old_gw, &new_gw)?;
        let dst_count = count_files(&new_gw);
        if dst_count < src_count {
            return Err(format!(
                "拷贝校验失败：源 {} 个文件，目标只有 {} 个；旧目录已保留",
                src_count, dst_count
            ));
        }

        // 校验通过 -> 删除旧 agent-gateway 目录。其它顶层文件（如 desktop-settings.json）
        // 不在 agent-gateway 子目录下，不会被波及。
        let _ = fs::remove_dir_all(&old_gw);
    }

    // 写新 data_root 到 settings。
    {
        let state = app.state::<SettingsState>();
        let mut guard = state.0.lock().map_err(|e| e.to_string())?;
        // 默认根目录 = None；若用户选回默认值则清空 data_root。
        let default_root = default_data_root(&app);
        guard.data_root = if new_root_canonical == default_root {
            None
        } else {
            Some(new_root_path.clone())
        };
        save_settings(&app, &guard);
    }

    let state = app.state::<SettingsState>();
    get_desktop_settings(app.clone(), state).await
}

/// 灵动岛是否启用(未显式设置时默认启用)。
fn island_is_enabled(settings: &PersistedSettings) -> bool {
    settings.island_enabled.unwrap_or(true)
}

/// 校验主窗口上报的主题参数：风格为小写标识符，明暗模式必须已解析。
///
/// 风格不做固定白名单：主题清单由前端 `theme-storage.ts` 维护，新增主题时不应再同步
/// 一处 Rust 常量；这里只挡空值 / 非法字符，防止脏值写进 island 的 `data-theme`。
fn is_valid_island_theme(style: &str, mode: &str) -> bool {
    !style.is_empty()
        && style.len() <= 64
        && style
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && matches!(mode, "light" | "dark")
}

/// 主显示器**可用区域**(逻辑像素):`(origin_x, origin_y, width, height)`。
///
/// 用 `primary_monitor` 的 `work_area`(已排除 macOS 菜单栏、Windows 任务栏、
/// Linux 面板)的物理坐标 ÷ 缩放因子换算成逻辑像素,保证跨 DPI 一致且不被系统
/// 栏遮挡;拿不到显示器信息时返回 `None`,由调用方各自兜底。
fn island_work_area(app: &tauri::AppHandle) -> Option<(f64, f64, f64, f64)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let raw_scale = monitor.scale_factor();
    let scale = if raw_scale > 0.0 { raw_scale } else { 1.0 };
    let area = monitor.work_area();
    Some((
        area.position.x as f64 / scale,
        area.position.y as f64 / scale,
        area.size.width as f64 / scale,
        area.size.height as f64 / scale,
    ))
}

/// 浮窗可水平移动的行程(逻辑像素)= 可用区域宽 − 窗口宽(不小于 0)。
fn island_travel(app: &tauri::AppHandle, width: f64) -> f64 {
    island_work_area(app)
        .map(|(_, _, area_width, _)| (area_width - width).max(0.0))
        .unwrap_or(0.0)
}

/// 依据锚点比例算浮窗左上角的逻辑坐标。
///
/// 比例作用在「可移动行程」上:0 = 贴可用区域左侧、1 = 贴右侧、0.5 = 居中,
/// 因此比值天然收敛在可用区域内,展开变宽也不会溢出屏外。
fn island_position_for(app: &tauri::AppHandle, width: f64, ratio: f64) -> (f64, f64) {
    let ratio = ratio.clamp(0.0, 1.0);
    match island_work_area(app) {
        Some((origin_x, origin_y, area_width, _)) => {
            let travel = (area_width - width).max(0.0);
            (origin_x + travel * ratio, origin_y + ISLAND_TOP_OFFSET)
        }
        None => (0.0, ISLAND_TOP_OFFSET),
    }
}

/// 读取当前浮窗的逻辑尺寸(物理尺寸 ÷ 缩放因子)。
fn island_window_logical_size(window: &tauri::WebviewWindow) -> Option<(f64, f64)> {
    let size = window.inner_size().ok()?;
    let scale = match window.scale_factor().ok() {
        Some(value) if value > 0.0 => value,
        _ => 1.0,
    };
    Some((size.width as f64 / scale, size.height as f64 / scale))
}

/// 当前锚点比例(未初始化时回落到居中)。
fn island_anchor_ratio(app: &tauri::AppHandle) -> f64 {
    app.try_state::<IslandState>()
        .and_then(|state| state.anchor_ratio.lock().ok().map(|guard| *guard))
        .unwrap_or(ISLAND_DEFAULT_ANCHOR_RATIO)
        .clamp(0.0, 1.0)
}

/// 折叠 / 展开对应的目标窗口尺寸。
fn island_target_size(expanded: bool) -> (f64, f64) {
    if expanded {
        (ISLAND_EXPANDED_WIDTH, ISLAND_EXPANDED_HEIGHT)
    } else {
        (ISLAND_COLLAPSED_WIDTH, ISLAND_COLLAPSED_HEIGHT)
    }
}

fn island_lerp(from: f64, to: f64, t: f64) -> f64 {
    from + (to - from) * t
}

fn island_ease_out_cubic(t: f64) -> f64 {
    1.0 - (1.0 - t).powi(3)
}

fn island_ease_in_out_cubic(t: f64) -> f64 {
    if t < 0.5 {
        4.0 * t * t * t
    } else {
        1.0 - (-2.0 * t + 2.0).powi(3) / 2.0
    }
}

/// 补间插值:由归一化进度算出当前窗口尺寸。
///
/// 展开是「先横后纵」两段式:宽度在进度 0–56% 内完成,高度在 33%–100% 内完成;
/// 折叠反转为「先收高度、再收宽度」,与前端 CSS 的节奏一致。
fn island_tween_size(
    from_width: f64,
    from_height: f64,
    to_width: f64,
    to_height: f64,
    expanded: bool,
    progress: f64,
) -> (f64, f64) {
    let p = progress.clamp(0.0, 1.0);
    if expanded {
        let width_t = island_ease_out_cubic((p / 0.56).clamp(0.0, 1.0));
        let height_t = island_ease_out_cubic(((p - 0.33) / 0.67).clamp(0.0, 1.0));
        (
            island_lerp(from_width, to_width, width_t),
            island_lerp(from_height, to_height, height_t),
        )
    } else {
        let height_t = island_ease_in_out_cubic((p / 0.85).clamp(0.0, 1.0));
        let width_t = island_ease_in_out_cubic(((p - 0.4) / 0.6).clamp(0.0, 1.0));
        (
            island_lerp(from_width, to_width, width_t),
            island_lerp(from_height, to_height, height_t),
        )
    }
}

/// 该代次是否仍是最新补间(不是则说明已被新的展开 / 折叠取代)。
fn island_tween_is_current(app: &tauri::AppHandle, generation: u64) -> bool {
    app.try_state::<IslandState>()
        .map(|state| state.tween_generation.load(Ordering::Relaxed) == generation)
        .unwrap_or(false)
}

/// 逐帧补间窗口尺寸与位置。
///
/// 原生窗口的 `set_size` 是瞬时的,直接切尺寸会「窗口先跳、内容后动」,折叠时还会
/// 把仍在动画的内容裁掉。这里按约 60fps 把窗口本身当作盒子推进尺寸,并同步跟随
/// 锚点位置,前端只负责内容层的错峰浮现。
async fn run_island_tween(
    app: tauri::AppHandle,
    from_width: f64,
    from_height: f64,
    expanded: bool,
    generation: u64,
) {
    let duration_ms = if expanded {
        ISLAND_EXPAND_MS
    } else {
        ISLAND_COLLAPSE_MS
    };
    let (to_width, to_height) = island_target_size(expanded);
    let started = Instant::now();
    loop {
        if !island_tween_is_current(&app, generation) {
            return;
        }
        let elapsed = started.elapsed().as_millis() as f64;
        let progress = (elapsed / duration_ms as f64).clamp(0.0, 1.0);
        let (width, height) =
            island_tween_size(from_width, from_height, to_width, to_height, expanded, progress);

        let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) else {
            return;
        };
        let (x, y) = island_position_for(&app, width, island_anchor_ratio(&app));
        if window.set_size(tauri::LogicalSize::new(width, height)).is_err() {
            return;
        }
        let _ = window.set_position(tauri::LogicalPosition::new(x, y));

        if progress >= 1.0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(ISLAND_TWEEN_STEP_MS)).await;
    }
}

/// 折叠态窗口尺寸(逻辑像素)。创建浮窗与补间起点兜底都用它。
fn island_collapsed_size() -> (f64, f64) {
    (ISLAND_COLLAPSED_WIDTH, ISLAND_COLLAPSED_HEIGHT)
}

/// 创建灵动岛浮窗(置顶 / 无边框 / 透明 / 不抢焦点 / 不占任务栏)。
///
/// 通过 `initialization_script` 注入 `window.__OPENAWORK_WINDOW_MODE__ = 'island'`,
/// 让前端复用同一份 bundle 区分 island 与主窗口 —— 避免多入口构建与 URL query
/// (`WebviewUrl::App` 下 query 在 Windows 上不可靠)两条更脆弱的路径。
fn create_island_window(app: &tauri::AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let (width, height) = island_collapsed_size();
    let (x, y) = island_position_for(app, width, island_anchor_ratio(app));

    tauri::WebviewWindowBuilder::new(
        app,
        ISLAND_WINDOW_LABEL,
        // island 专属入口(island.html):只加载 island 组件 + island.css。
        // 不能复用主窗口 index.html —— 全局 CSS(Monaco / loaders 等)里的
        // filter / backdrop 声明在 WebKitGTK 透明窗口上会让浮窗合成输出
        // 整帧丢失,表现为浮窗「完全透明」(详见 island.css 头注释)。
        tauri::WebviewUrl::App("island.html".into()),
    )
    .title("OpenAWork")
    .inner_size(width, height)
    .position(x, y)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .initialization_script("window.__OPENAWORK_WINDOW_MODE__ = 'island';")
    .build()
}

/// 确保灵动岛窗口存在(不存在则创建并显示)。返回是否最终存在。
fn ensure_island_window(app: &tauri::AppHandle) -> bool {
    if app.get_webview_window(ISLAND_WINDOW_LABEL).is_some() {
        // 窗口可能刚从隐藏态被 show 回来:确保位置校正任务在跑(幂等)。
        start_island_reposition(app);
        return true;
    }
    match create_island_window(app) {
        Ok(window) => {
            let _ = window.show();
            start_island_reposition(app);
            true
        }
        Err(err) => {
            eprintln!("[desktop] 创建灵动岛窗口失败: {err}");
            false
        }
    }
}

/// 启动灵动岛位置校正任务(仅 Linux 生效,其它平台直接返回)。
///
/// 背景:方案「关键风险与规避」要求规避「Linux 下 WM 可能移动 always_on_top
/// 浮窗」——每 10s 用 `setPosition()` 校正一次。实现要点:
/// - 平台判断:`cfg!` 运行时守卫,非 Linux 不创建任何任务;
/// - 线程安全:任务跑在 tauri 异步运行时(不阻塞主线程),停止信号是
///   `Arc<AtomicBool>`,运行态经 `Mutex` 保护;
/// - 幂等:同一时间最多一个任务,重复 `ensure` / `show` 不会叠加;
/// - 坐标换算:复用 `island_position_for`(物理 → 逻辑像素,按持久化的锚点比例
///   定位),避免 DPI 缩放导致漂移;只校正位置、不改尺寸,以免打断补间;
/// - 清理:窗口隐藏 / 应用退出时由 `stop_island_reposition` 置位停止信号。
fn start_island_reposition(app: &tauri::AppHandle) {
    if !cfg!(target_os = "linux") {
        return;
    }
    let Some(state) = app.try_state::<IslandState>() else {
        return;
    };
    let Ok(mut slot) = state.reposition_stop.lock() else {
        return;
    };
    if slot.is_some() {
        return;
    }
    let stop = Arc::new(AtomicBool::new(false));
    *slot = Some(stop.clone());
    // 先释放锁再起任务,避免任务首轮与本函数争锁。
    drop(slot);

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(ISLAND_REPOSITION_INTERVAL_SECS)).await;
            if stop.load(Ordering::Relaxed) {
                return; // 窗口已隐藏 / 应用正在退出。
            }
            let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) else {
                return; // 窗口已销毁,任务自然结束。
            };
            if !window.is_visible().unwrap_or(false) {
                continue; // 隐藏期间不做无谓的 setPosition。
            }
            // 只校正位置、不改尺寸:尺寸可能正处在展开 / 折叠补间中途,
            // 强行写目标尺寸会把动画打断。宽度取当前实际值算行程即可。
            let width = island_window_logical_size(&window)
                .map(|(current_width, _)| current_width)
                .unwrap_or(ISLAND_COLLAPSED_WIDTH);
            let (x, y) = island_position_for(&app, width, island_anchor_ratio(&app));
            let _ = window.set_position(tauri::LogicalPosition::new(x, y));
        }
    });
}

/// 停止灵动岛位置校正任务(窗口隐藏 / 应用退出时调用)。
///
/// 只置位停止信号:任务最多再等一个间隔就自然退出,不做线程级强杀。
fn stop_island_reposition(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<IslandState>() else {
        return;
    };
    let Ok(mut slot) = state.reposition_stop.lock() else {
        return;
    };
    if let Some(stop) = slot.take() {
        stop.store(true, Ordering::Relaxed);
    }
}

/// island 窗口当前是否可见。
fn island_is_visible(app: &tauri::AppHandle) -> bool {
    app.get_webview_window(ISLAND_WINDOW_LABEL)
        .and_then(|window| window.is_visible().ok())
        .unwrap_or(false)
}

/// 折叠 / 展开灵动岛:启动一段原生窗口补间(先横后纵 / 先收高度再收宽度)。
///
/// 起点取窗口**当前**尺寸:快速 hover 进出时上一段补间可能还没跑完,从当前值接着
/// 插值才不会跳变;同时把 `tween_generation` +1,让旧补间在下一帧自行退出。
fn apply_island_expanded(app: &tauri::AppHandle, expanded: bool) {
    let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) else {
        return;
    };
    let generation = match app.try_state::<IslandState>() {
        Some(state) => {
            state.expanded.store(expanded, Ordering::Relaxed);
            state.tween_generation.fetch_add(1, Ordering::Relaxed) + 1
        }
        None => 0,
    };
    let (from_width, from_height) = island_window_logical_size(&window).unwrap_or_else(|| {
        if expanded {
            island_collapsed_size()
        } else {
            island_target_size(true)
        }
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        run_island_tween(app, from_width, from_height, expanded, generation).await;
    });
}

/// 切换灵动岛可见性;关闭态下调用会重新启用并显示。返回切换后是否可见。
fn toggle_island_visible(app: &tauri::AppHandle) -> bool {
    let enabled_now = app
        .try_state::<SettingsState>()
        .and_then(|state| state.0.lock().ok().map(|guard| island_is_enabled(&guard)))
        .unwrap_or(true);

    if !enabled_now {
        // 关闭态下快捷键 / 命令仍应能重新打开:开启并持久化。
        if let Some(state) = app.try_state::<SettingsState>() {
            if let Ok(mut guard) = state.0.lock() {
                guard.island_enabled = Some(true);
                save_settings(app, &guard);
            }
        }
        let created = ensure_island_window(app);
        if let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) {
            let _ = window.show();
        }
        return created;
    }

    if let Some(window) = app.get_webview_window(ISLAND_WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
            stop_island_reposition(app);
            return false;
        }
        let _ = window.show();
        start_island_reposition(app);
        return true;
    }

    ensure_island_window(app)
}

/// 把主窗口从隐藏/最小化状态恢复并聚焦。
fn restore_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 切换主窗口可见性：可见且聚焦则隐藏到托盘，否则恢复显示。
///
/// 与微信 / Slack / Discord 等桌面应用的左键点击托盘交互一致。
fn toggle_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);
    if visible && !minimized && focused {
        hide_to_tray(app, &window);
    } else {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 隐藏主窗口到托盘；首次隐藏时推送系统通知。
///
/// 场景 2：若已设置 PIN，隐藏后进入锁定状态——下次用户从托盘唤醒时需输 PIN。
fn hide_to_tray(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    let _ = window.hide();

    let should_notify = {
        if let Some(state) = app.try_state::<SettingsState>() {
            if let Ok(mut guard) = state.0.lock() {
                if !guard.has_seen_tray_hint {
                    guard.has_seen_tray_hint = true;
                    save_settings(app, &guard);
                    true
                } else {
                    false
                }
            } else {
                false
            }
        } else {
            false
        }
    };

    if should_notify {
        let _ = app
            .notification()
            .builder()
            .title("OpenAWork 仍在后台运行")
            .body("窗口已最小化到系统托盘。点击托盘图标或菜单即可重新打开。")
            .show();
    }

    // 有 PIN 才触发锁定——没设时隐藏纯纯是隐藏，不引入多余确认步骤。
    if has_pin(app) {
        set_locked(app, true);
    }
}

/// 创建系统托盘图标和菜单。
///
/// 菜单结构：
/// ```text
/// 显示主窗口
/// ─────────
/// 关闭行为 ▸  ● 每次询问 / ○ 直接最小化 / ○ 直接退出
/// 开机自启   [check]
/// ─────────
/// 打开配置目录
/// 关于 OpenAWork
/// ─────────
/// 退出 OpenAWork
/// ```
///
/// 左键点击图标：toggle 主窗口显示 / 隐藏；右键点击：弹出菜单。
fn setup_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let initial_autostart = autostart_enabled(app);

    let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;

    let autostart_item = CheckMenuItem::with_id(
        app,
        "autostart",
        "开机自启",
        true,
        initial_autostart,
        None::<&str>,
    )?;

    let show_pairing =
        MenuItem::with_id(app, "show_pairing_qr", "显示配对二维码", true, None::<&str>)?;
    let check_updates = MenuItem::with_id(app, "check_updates", "检查更新", true, None::<&str>)?;
    // C-10 查看日志——打开 gateway 数据目录，log 文件在此目录下。
    let view_logs = MenuItem::with_id(app, "view_logs", "查看日志", true, None::<&str>)?;
    let open_config = MenuItem::with_id(app, "open_config", "打开配置目录", true, None::<&str>)?;
    let about = MenuItem::with_id(app, "about", "关于 OpenAWork", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 OpenAWork", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;

    let menu = Menu::with_items(
        app,
        &[
            &show_item,
            &sep1,
            &autostart_item,
            &sep2,
            &show_pairing,
            &view_logs,
            &open_config,
            &check_updates,
            &about,
            &sep3,
            &quit_item,
        ],
    )?;

    // 把需要动态更新 checked 状态的菜单项存到 managed state。
    app.manage(TrayMenuHandles {
        autostart: autostart_item,
    });

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("OpenAWork")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => restore_main_window(app),
            "autostart" => apply_autostart(app, !autostart_enabled(app)),
            "show_pairing_qr" => {
                // 先 restore 窗口，再 emit 事件。前端 App 监听到后会
                // navigate 到 /settings/desktop?show=pairing，DesktopTabContent 自动展开 QR。
                restore_main_window(app);
                let _ = app.emit("tray:show-pairing-qr", ());
            }
            "check_updates" => trigger_update_check(app),
            "view_logs" => open_gateway_logs_directory(app),
            "open_config" => open_config_directory(app),
            "about" => request_about_dialog(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    builder.build(app)?;
    Ok(())
}

/// 用系统默认文件管理器打开桌面端配置目录（`settings.json` 所在）。
fn open_config_directory(app: &tauri::AppHandle) {
    let dir = desktop_home_dir(app);
    let _ = fs::create_dir_all(&dir);
    let _ = app
        .opener()
        .open_path(dir.to_string_lossy().to_string(), None::<&str>);
}

/// C-10 查看日志：打开 gateway 数据目录（SQLite / log 文件均在此目录）。
/// 若目录不存在则先创建，避免「找不到路径」错误。
fn open_gateway_logs_directory(app: &tauri::AppHandle) {
    let data_dir = {
        match app.try_state::<SettingsState>() {
            Some(state) => match state.0.lock() {
                Ok(guard) => gateway_data_dir(app, &guard),
                Err(_) => return,
            },
            None => return,
        }
    };
    let _ = fs::create_dir_all(&data_dir);
    let _ = app
        .opener()
        .open_path(data_dir.to_string_lossy().to_string(), None::<&str>);
}

/// 托盘菜单「检查更新」：把主窗口拉回前台，并通知前端跳到「设置 → 关于」页
/// 自动开始检查更新。
///
/// payload = `{ autoStart: boolean }`，与 `open_update_panel` 命令保持一致，
/// 前端 `App.tsx` 监听后按 `autoStart` 决定是否立即触发一次检查。
///
/// 这里不做「宿主未就绪」判断：桌面端历史上这个事件根本没有前端监听者，
/// 所以 emit 失败/无人接收并不构成回归，`restore_main_window` 已保证窗口可见。
fn trigger_update_check(app: &tauri::AppHandle) {
    restore_main_window(app);
    let _ = app.emit("tray:check-updates", serde_json::json!({ "autoStart": true }));
}

/// 「关于 OpenAWork」的系统原生兜底对话框（含版本号）。
fn show_native_about_dialog(app: &tauri::AppHandle) {
    let info = app.package_info();
    let body = format!(
        "{name} v{version}\n\n跨平台 AI Agent 工作台",
        name = info.name,
        version = info.version,
    );
    app.dialog()
        .message(body)
        .title("关于 OpenAWork")
        .kind(MessageDialogKind::Info)
        .show(|_| {});
}

/// 托盘菜单「关于 OpenAWork」：优先走应用内关于弹窗，未就绪时回落原生对话框。
///
/// 应用内弹窗跟随主题、还能承载构建信息，是用户可见面的主路径；原生对话框只是
/// 保证「WebView 首帧加载中 / 前端异常」时仍然点了有反馈。
fn request_about_dialog(app: &tauri::AppHandle) {
    restore_main_window(app);
    if is_dialog_host_ready(app, DialogChannel::About)
        && app.emit(EVT_ABOUT_REQUESTED, ()).is_ok()
    {
        return;
    }
    show_native_about_dialog(app);
}

/// `CloseBehavior::Ask` 的系统原生兜底对话框。
///
/// 仅在自定义弹窗宿主未就绪（首帧加载中 / 前端异常）时使用，保证点击 X
/// 永远有确定结果，不会卡在「问了但没人回答」。
fn show_native_close_dialog(app: &tauri::AppHandle) {
    let app_handle = app.clone();
    app.dialog()
        .message("选择「确定」将退出程序并停止本地 gateway；选择「取消」将最小化到托盘继续运行。")
        .title("关闭 OpenAWork")
        .kind(MessageDialogKind::Info)
        .show(move |yes| {
            if yes {
                app_handle.exit(0);
            } else if let Some(win) = app_handle.get_webview_window("main") {
                hide_to_tray(&app_handle, &win);
            }
        });
}

/// 关闭确认弹窗的回执：前端弹窗收集到用户选择后调用。
///
/// - `action = "exit"`：退出程序并停止本地 gateway；
/// - `action = "minimize"`：最小化到托盘，gateway 继续运行；
/// - `remember = true`：把本次选择写回 `close_behavior`，下次点击 X 直接执行
///   不再询问（用户可在「设置 → 桌面端 → 关闭行为」随时改回「每次询问」）。
#[tauri::command]
async fn resolve_close_request(
    app: tauri::AppHandle,
    action: String,
    remember: Option<bool>,
) -> Result<(), String> {
    let behavior = match action.as_str() {
        "exit" => CloseBehavior::Exit,
        "minimize" => CloseBehavior::Minimize,
        other => return Err(format!("未知的关闭动作：{other}")),
    };

    if remember.unwrap_or(false) {
        apply_close_behavior(&app, behavior);
    }

    if behavior == CloseBehavior::Minimize {
        if let Some(window) = app.get_webview_window("main") {
            hide_to_tray(&app, &window);
        }
    } else {
        app.exit(0);
    }
    Ok(())
}

/// 前端某个应用内弹窗在**监听注册成功后**调用，置位对应通道。
///
/// 之所以要求「注册成功后再置位」：Rust 端一旦看到就绪就把托盘动作交给应用内
/// 弹窗，若此时监听还没挂上，emit 出去无人接收，用户会认为功能坏了。
#[tauri::command]
fn mark_dialog_host_ready(
    app: tauri::AppHandle,
    channel: DialogChannel,
) -> Result<(), String> {
    let Some(state) = app.try_state::<DialogHostReady>() else {
        return Err("弹窗宿主状态未初始化".to_string());
    };
    state.mark_ready(channel);
    Ok(())
}

/// 按 label 关闭内置浏览器创建的原生子 webview（兜底回收）。
///
/// 预览浏览器由前端 `new Webview(...)` 创建，label 前缀固定为 `browser-`。若前端在
/// webview 创建完成前卸载，JS 侧 `close()` 可能失败并丢掉句柄，原生表面会一直盖在
/// HTML 之上（HTML 的 z-index 盖不住原生层），只能重启应用。此命令让前端即便只剩
/// label 也能把它收掉。非 `browser-` 前缀一律拒绝，避免误伤主窗口或插件 webview。
#[tauri::command]
fn close_browser_webview(app: tauri::AppHandle, label: String) -> Result<bool, String> {
    if !label.starts_with("browser-") {
        return Err(format!("拒绝关闭非浏览器 webview：{label}"));
    }
    match app.get_webview(&label) {
        Some(webview) => {
            webview.close().map_err(|err| err.to_string())?;
            Ok(true)
        }
        None => Ok(false),
    }
}

/// 回收所有遗留的内置浏览器原生子 webview（label 前缀 `browser-`），返回关闭数量。
///
/// 作为最后的兜底：应用退出前统一清一次，避免任何漏关的原生表面跨越生命周期残留。
/// 只按前缀筛选，绝不触碰主窗口与插件 webview。
#[tauri::command]
fn close_stale_browser_webviews(app: tauri::AppHandle) -> Result<usize, String> {
    let mut closed = 0usize;
    for (label, webview) in app.webviews() {
        if label.starts_with("browser-") && webview.close().is_ok() {
            closed += 1;
        }
    }
    Ok(closed)
}

fn handle_window_close_request(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    let app = window.app_handle();
    let behavior = app
        .try_state::<SettingsState>()
        .and_then(|state| state.0.lock().ok().map(|g| g.close_behavior))
        .unwrap_or(CloseBehavior::Exit);

    match behavior {
        CloseBehavior::Exit => {
            api.prevent_close();
            app.exit(0);
        }
        CloseBehavior::Minimize => {
            api.prevent_close();
            if let Some(w) = app.get_webview_window("main") {
                hide_to_tray(app, &w);
            }
        }
        CloseBehavior::Ask => {
            api.prevent_close();
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            // 弹窗由前端渲染，主窗口可能正被收在托盘里，先拉回前台再发事件，
            // 否则用户看到的现象是「点了 X 没有任何反应」。
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();

            if is_dialog_host_ready(app, DialogChannel::Close)
                && app.emit(EVT_CLOSE_REQUESTED, ()).is_ok()
            {
                return;
            }
            show_native_close_dialog(app);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 必须在窗口创建前执行：窗口创建后 WebView2 会占用这些文件，删不掉的旧
    // Service Worker 与旧入口 HTML 就会把页面一直拦截在旧版本。
    purge_stale_webview_caches_before_start();

    let gateway_process_for_updater = Arc::new(Mutex::new(GatewayState {
        child: None,
        port: None,
        bind_host: None,
        generation: 0,
        desktop_auth_token: load_or_create_desktop_auth_token(),
    }));
    let updater_plugin = tauri_plugin_updater::Builder::new().build();

    let app = tauri::Builder::default()
        // single-instance 必须最先注册：第二个实例启动时直接回调 → 激活已有窗口然后退出。
        // 防止用户开多个 OpenAWork 桌面端，避免端口冲突 / sidecar 抢占等问题。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            restore_main_window(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(updater_plugin)
        // C-8 窗口状态记忆：自动持久化窗口大小/位置，下次启动恢复。
        // 灵动岛不参与记忆：它的位置每次启动由 `island_position_for` 按主
        // 显示器可用区域实时计算（跨 DPI / 换显示器都正确），尺寸由展开态驱动；
        // 若被记忆值覆盖，会出现「上次退出时是展开态 → 下次启动窗口仍 420×140、
        // 但状态是折叠」这类尺寸与状态不一致。
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[ISLAND_WINDOW_LABEL])
                .build(),
        )
        // C-7 全局快捷键：Alt+Shift+O 唤醒主窗口，Alt+Shift+P 显示配对 QR，
        // Alt+Shift+I 切换灵动岛显隐（关闭态下按一次即重新开启并持久化）。
        // Windows 用 Alt+Shift 避免与第三方应用 Ctrl+Shift 冲突。
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Released {
                        return;
                    }
                    let matches_wake =
                        shortcut.matches(Modifiers::ALT | Modifiers::SHIFT, Code::KeyO);
                    let matches_pair =
                        shortcut.matches(Modifiers::ALT | Modifiers::SHIFT, Code::KeyP);
                    let matches_island =
                        shortcut.matches(Modifiers::ALT | Modifiers::SHIFT, Code::KeyI);
                    if matches_wake {
                        restore_main_window(app);
                    }
                    if matches_pair {
                        restore_main_window(app);
                        let _ = app.emit("tray:show-pairing-qr", ());
                    }
                    if matches_island {
                        toggle_island_visible(app);
                    }
                })
                .build(),
        )
        .manage(GatewayProcess(gateway_process_for_updater))
        .manage(DesktopControlBridgeProcess::default())
        .manage(DialogHostReady::default())
        .manage(GatewayHealthState(Arc::new(Mutex::new(
            GatewayHealth::Stopped,
        ))))
        .invoke_handler(tauri::generate_handler![
            start_gateway,
            stop_gateway,
            restart_app,
            open_update_panel,
            download_and_install_proxy_update,
            current_updater_platform,
            current_update_channel,
            list_lan_addresses,
            check_local_gateway_health,
            gateway_status,
            authenticate_desktop_gateway,
            admin_password_status,
            admin_set_password,
            pick_folder,
            open_artifact_path,
            save_export_file,
            save_export_file_bytes,
            get_desktop_settings,
            update_desktop_settings,
            set_autostart_enabled,
            migrate_data_root,
            set_desktop_pin,
            remove_desktop_pin,
            verify_desktop_pin,
            get_lock_state,
            lock_desktop_now,
            resolve_close_request,
            mark_dialog_host_ready,
            close_browser_webview,
            close_stale_browser_webviews,
            island_get_state,
            island_get_anchor,
            island_set_anchor,
            island_set_expanded,
            island_toggle_visible,
            island_report_agent_state,
            island_report_theme,
            island_navigate,
            mark_island_host_ready,
        ])
        .setup(|app| {
            // 先加载持久化设置并 manage 全局 state，setup_tray 会读取它来初始化菜单
            // checked 状态。
            let handle = app.handle().clone();
            let persisted = load_settings(&handle);
            let initial_locked = persisted.pin_hash.is_some();
            let initial_island_enabled = island_is_enabled(&persisted);
            let initial_anchor_ratio = persisted
                .island_anchor_ratio
                .unwrap_or(ISLAND_DEFAULT_ANCHOR_RATIO)
                .clamp(0.0, 1.0);
            handle.manage(SettingsState(Arc::new(Mutex::new(persisted))));
            handle.manage(IslandState::new(initial_anchor_ratio));
            // 启动时有 PIN 则默认锁定（场景 1：每次应用启动）。
            handle.manage(LockState(Arc::new(Mutex::new(LockInner {
                locked: initial_locked,
                ..Default::default()
            }))));
            setup_tray(&handle)?;

            // 灵动岛:默认启用时随主窗口一并创建(关闭态下可由设置 / 快捷键再打开)。
            if initial_island_enabled {
                let _ = ensure_island_window(&handle);
            }

            // identifier 漂移会让 WebView 缓存清理定位不到数据目录，直接提示出来。
            if app.config().identifier != DESKTOP_BUNDLE_IDENTIFIER {
                eprintln!(
                    "[desktop] identifier 与 DESKTOP_BUNDLE_IDENTIFIER 不一致，WebView 缓存清理定位不到目录"
                );
            }

            // 一次性清掉历史 VitePWA 残留在 WebView 的 SW/缓存，避免升级后仍显示旧 UI。
            // 必须在窗口已创建后调用；tauri.conf 默认 main 窗口在 setup 时已存在。
            maybe_clear_stale_webview_service_worker_cache(&handle);

            // C-7 注册全局快捷键。
            let _ = handle
                .global_shortcut()
                .register_multiple(["Alt+Shift+O", "Alt+Shift+P", "Alt+Shift+I"]);

            // 语音输入依赖的 WebView 麦克风权限：主窗口由宿主自动放行
            // （WebKitGTK 默认拒绝 / WebView2 默认弹框），详见模块文档。
            if let Some(main_window) = handle.get_webview_window("main") {
                webview_media_permission::allow_microphone_for_window(&main_window);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                // C-9 系统主题变更 → emit 事件让前端跟随切换 dark/light。
                WindowEvent::ThemeChanged(theme) => {
                    let name = if *theme == tauri::Theme::Dark {
                        "dark"
                    } else {
                        "light"
                    };
                    let _ = window.app_handle().emit("theme-changed", name);
                }
                WindowEvent::CloseRequested { api, .. } => {
                    // 灵动岛是常驻浮窗:系统关闭请求一律拦截为隐藏,避免误关后再也回不来。
                    if window.label() == ISLAND_WINDOW_LABEL {
                        api.prevent_close();
                        let _ = window.hide();
                        stop_island_reposition(window.app_handle());
                    } else {
                        handle_window_close_request(window, api);
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // 用 RunEvent::Exit 做清理：
    // - 单个窗口关闭被应用内确认弹窗拦截，不会触发清理；
    // - "退出 OpenAWork"（弹窗选择退出 / 托盘菜单 / app.exit）才触发 Exit；
    // - shutdown_gateway_child 只 kill 本桌面端实例自己 spawn 的 child，
    //   复用别的网关时不会误杀，符合"跨会话复用"语义。
    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            // 退出前兜底回收漏关的浏览器子 webview，避免原生表面残留。
            let _ = close_stale_browser_webviews(app_handle.clone());
            // 停掉 Linux 位置校正任务（进程即将结束，避免留下悬空定时任务）。
            stop_island_reposition(app_handle);
            shutdown_gateway_child(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{
        classify_port_probe, health_response_is_openawork, is_valid_island_theme, PortProbe,
    };

    #[test]
    fn port_probe_only_treats_confirmed_connect_as_occupied() {
        assert_eq!(classify_port_probe(Some(Ok(()))), PortProbe::Occupied);
        assert_eq!(
            classify_port_probe(Some(Err(std::io::Error::from(
                std::io::ErrorKind::ConnectionRefused
            )))),
            PortProbe::Free
        );
        // 超时（None）与其它 IO 错误都不能当成端口被占用，否则 Windows 上
        // 空闲端口会误报「端口已被占用（该端口上不是健康的 OpenAWork 网关）」。
        assert_eq!(classify_port_probe(None), PortProbe::Unknown);
        assert_eq!(
            classify_port_probe(Some(Err(std::io::Error::from(
                std::io::ErrorKind::TimedOut
            )))),
            PortProbe::Unknown
        );
        assert_eq!(
            classify_port_probe(Some(Err(std::io::Error::from(
                std::io::ErrorKind::PermissionDenied
            )))),
            PortProbe::Unknown
        );
    }

    #[test]
    fn island_theme_requires_valid_style_and_resolved_mode() {
        assert!(is_valid_island_theme("nebula", "dark"));
        assert!(is_valid_island_theme("christmas", "light"));
        assert!(is_valid_island_theme("future-theme", "light"));
        assert!(!is_valid_island_theme("", "dark"));
        assert!(!is_valid_island_theme("Nebula", "dark"));
        assert!(!is_valid_island_theme("nebula theme", "dark"));
        assert!(!is_valid_island_theme("nebula", "system"));
        assert!(!is_valid_island_theme("nebula", ""));
    }

    #[test]
    fn health_response_requires_openawork_ok_payload() {
        assert!(health_response_is_openawork(r#"{"status":"ok"}"#));
        // 同端口的其他服务（如 `{"status":"healthy"}`）不能算健康网关。
        assert!(!health_response_is_openawork(r#"{"status":"healthy"}"#));
        assert!(!health_response_is_openawork(r#"{"status":"OK"}"#));
        assert!(!health_response_is_openawork("ok"));
        assert!(!health_response_is_openawork(""));
    }
}
