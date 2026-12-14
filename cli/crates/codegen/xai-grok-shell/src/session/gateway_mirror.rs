//! 把本地 run 事件镜像到 OpenAWork agent-gateway 的后台驱动（L2 会话镜像）。
//!
//! 契约：`.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md`。
//!
//! # 唯一的不变量：镜像绝不阻塞、绝不失败本地执行
//!
//! 用户在网络抖动下必须拿到和没有网关时**完全一致**的 CLI 行为。所以：
//!
//! - turn 路径只做 `try_send`，**一次 HTTP 都不发**。所有 `await` 都在
//!   [`run_mirror`] 这个后台任务里，它跑在 `tokio::spawn` 出去的独立任务上。
//! - 通道有界（[`COMMAND_QUEUE`]）。满了就丢并计数，绝不反压 —— 反压才是真正的
//!   「镜像拖住本地执行」。
//! - 未配置时整条链路是一个 `None`：[`MirrorSlot::config`] 为 `None` 时
//!   [`MirrorSlot::begin_turn`] / [`MirrorSlot::feed`] / [`MirrorSlot::feed_usage`] /
//!   [`MirrorSlot::end_turn`]
//!   各只做一次分支判断就返回，连 `OnceLock` 都不碰。
//! - 这个模块里没有 `panic!` / `unwrap()` / `expect()`。`tokio::spawn` 在没有
//!   runtime 时会 panic，所以入口先查 [`tokio::runtime::Handle::try_current`]。
//!
//! # 懒创建
//!
//! 客户端与后台任务都在**第一轮开始时**才建（[`MirrorSlot::begin_turn`] 的
//! `get_or_init`）。一个从不跑 turn 的会话（只被 `session/list` 扫到、只做预取）
//! 不该碰网络，也不该多起一个任务。

use std::sync::OnceLock;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use agent_client_protocol as acp;
use tokio::sync::mpsc;

use xai_grok_config::GatewaySettings;
use xai_grok_gateway_client::mirror::{DeliveryVerdict, GatewayMirror};
use xai_grok_gateway_client::{
    CreateMirrorRequest, DeliveryOutcome, GatewayClient, MirrorCreateOutcome,
};

/// 命令通道容量。满了就丢（并计数）—— 镜像没资格反压本地执行。
///
/// 一条命令 = 一次 `SessionUpdate` 克隆或一次模型用量快照。1024 条足够吸收一次
/// 10 秒投递卡顿期间的正常流式输出；超出说明网关已经彻底不可用，此时丢事件比堆内存更合适。
const COMMAND_QUEUE: usize = 1024;

/// 镜像目标。只在 [`GatewaySettings::mirrors_sessions`] 为真且密钥齐备时构造。
struct MirrorConfig {
    /// **不带** `/v1` 的站点根 —— 见 [`GatewaySettings::events_base_url`]。
    base_url: String,
    api_key: String,
    session_id: String,
    cwd: Option<String>,
}

impl MirrorConfig {
    fn from_settings(
        settings: &GatewaySettings,
        session_id: String,
        cwd: Option<String>,
    ) -> Option<Self> {
        if !settings.mirrors_sessions() {
            return None;
        }
        // `events_base_url` 已经剥掉结尾 `/v1`。直接用 `base_url` 会得到
        // `/v1/sessions/...` → 404 → `Fatal` → 镜像静默停摆。
        let base_url = settings.events_base_url()?;
        // 没有 key 就没法投递：网关会回 401 或 503 `cli_key_absent`，两者都是
        // `Fatal`。与其每轮撞一次墙，不如一开始就不启用。
        let Some(api_key) = settings.api_key.clone().filter(|k| !k.trim().is_empty()) else {
            tracing::debug!(
                "[gateway] mirror_sessions is on but no api_key is configured; mirroring disabled"
            );
            return None;
        };
        Some(Self {
            base_url,
            api_key,
            session_id,
            cwd,
        })
    }
}

/// turn 路径与后台任务之间的一条命令。
enum MirrorCommand {
    /// 一轮开始，带上这一轮独有的 `clientRequestId`（CLI 侧就是 prompt id）。
    BeginTurn(String),
    /// 一条 ACP 会话更新。
    Feed(Box<acp::SessionUpdate>),
    /// 一条模型响应的真实 token 用量。
    FeedUsage {
        input_tokens: u64,
        output_tokens: u64,
        total_tokens: u64,
        round: u32,
    },
    /// 一轮结束，带上网关 `RunEventBookend` 的 kind。
    EndTurn(&'static str),
}

/// 后台任务句柄。turn 路径只碰它。
struct MirrorHandle {
    tx: mpsc::Sender<MirrorCommand>,
    enqueued: Arc<AtomicU64>,
    dropped: Arc<AtomicU64>,
}

impl MirrorHandle {
    /// 非阻塞投递。通道满 / 任务已退出都只计数，绝不等待。
    fn send(&self, command: MirrorCommand) {
        match self.tx.try_send(command) {
            Ok(()) => {
                self.enqueued.fetch_add(1, Ordering::Relaxed);
            }
            Err(_) => {
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}

/// 会话级的镜像插槽，挂在 [`crate::session::notifications::NotificationSender`] 上。
///
/// 未配置时是「空槽」：热路径方法各一次分支判断就返回。
pub(crate) struct MirrorSlot {
    config: Option<MirrorConfig>,
    /// 懒创建：第一次 [`Self::begin_turn`] 才填。
    handle: OnceLock<Option<MirrorHandle>>,
    /// 成功入队的命令数。测试用它证明「local 模式下什么都没发生」。
    enqueued: Arc<AtomicU64>,
    /// 因通道满 / 任务退出而丢弃的命令数。
    dropped: Arc<AtomicU64>,
}

impl Default for MirrorSlot {
    /// 未配置的插槽。`[cli] mode` 不是 `gateway` 时的全部成本就是这个。
    fn default() -> Self {
        Self {
            config: None,
            handle: OnceLock::new(),
            enqueued: Arc::new(AtomicU64::new(0)),
            dropped: Arc::new(AtomicU64::new(0)),
        }
    }
}

impl MirrorSlot {
    /// 从 spawn 时已读到的 effective config 解析一次。
    ///
    /// 解析失败（`[cli] mode` 拼错、`[gateway] base_url` 缺失）**不能**让会话起不来：
    /// 镜像比本地执行次要，配置错误在这里降级成「不镜像」并留一条 debug。
    pub(crate) fn from_raw_config(
        raw: Option<&toml::Value>,
        session_id: String,
        cwd: Option<String>,
    ) -> Self {
        let Some(raw) = raw else {
            return Self::default();
        };
        match xai_grok_config::gateway_mode::resolve(raw) {
            Ok(settings) => Self::from_settings(&settings, session_id, cwd),
            Err(error) => {
                tracing::debug!(%error, "gateway mirror: [cli]/[gateway] config unusable, disabled");
                Self::default()
            }
        }
    }

    pub(crate) fn from_settings(
        settings: &GatewaySettings,
        session_id: String,
        cwd: Option<String>,
    ) -> Self {
        Self::with_config(MirrorConfig::from_settings(settings, session_id, cwd))
    }

    fn with_config(config: Option<MirrorConfig>) -> Self {
        Self {
            config,
            ..Self::default()
        }
    }

    /// 是否配置了镜像目标。`false` 时下面三个方法全是空操作。
    pub(crate) fn is_configured(&self) -> bool {
        self.config.is_some()
    }

    /// 一轮开始。**首次调用**才建客户端 + 起后台任务。
    pub(crate) fn begin_turn(&self, client_request_id: &str) {
        if self.config.is_none() {
            return;
        }
        let Some(handle) = self.handle() else {
            return;
        };
        handle.send(MirrorCommand::BeginTurn(client_request_id.to_owned()));
    }

    /// 一条会话更新。
    ///
    /// 用 `handle.get()`（而不是 `get_or_init`）：还没开过轮就收到更新时不该顺手
    /// 起任务 —— 那会让「懒创建」退化成「随便什么事件都创建」。
    pub(crate) fn feed(&self, update: &acp::SessionUpdate) {
        let Some(handle) = self.handle.get().and_then(Option::as_ref) else {
            return;
        };
        handle.send(MirrorCommand::Feed(Box::new(update.clone())));
    }

    /// 一次模型响应的真实 token 用量。仅做非阻塞入队。
    pub(crate) fn feed_usage(
        &self,
        input_tokens: u64,
        output_tokens: u64,
        total_tokens: u64,
        round: u32,
    ) {
        let Some(handle) = self.handle.get().and_then(Option::as_ref) else {
            return;
        };
        handle.send(MirrorCommand::FeedUsage {
            input_tokens,
            output_tokens,
            total_tokens,
            round,
        });
    }

    /// 一轮结束。bookend 由后台任务在发完本轮残留后投递。
    pub(crate) fn end_turn(&self, kind: &'static str) {
        let Some(handle) = self.handle.get().and_then(Option::as_ref) else {
            return;
        };
        handle.send(MirrorCommand::EndTurn(kind));
    }

    fn handle(&self) -> Option<&MirrorHandle> {
        if self.config.is_none() {
            return None;
        }
        // 先确认有 runtime 再落 `OnceLock`：它不能重置，如果在没有 runtime 的上下文里
        // 先 init 成 `None`，这个会话就**永久**失去镜像能力。宁可这次不建。
        if tokio::runtime::Handle::try_current().is_err() {
            tracing::debug!("gateway mirror: no tokio runtime, mirroring stays off");
            return None;
        }
        self.handle.get_or_init(|| self.spawn()).as_ref()
    }

    /// 建客户端 + 起后台任务。所有 HTTP 都从这里之后才发生。
    fn spawn(&self) -> Option<MirrorHandle> {
        let config = self.config.as_ref()?;
        // `tokio::spawn` 在没有 runtime 时会 panic，所以这里再守一道（`handle` 已经
        // 先查过）。会话跑在 LocalSet 里，但 spawn 出去的 future 只持有 Send 数据，
        // 所以用普通的 `spawn` 而不是 `spawn_local`。
        let runtime = match tokio::runtime::Handle::try_current() {
            Ok(runtime) => runtime,
            Err(_) => {
                tracing::debug!("gateway mirror: no tokio runtime, mirroring stays off");
                return None;
            }
        };

        let client = GatewayClient::new(&config.base_url, &config.api_key);
        let mirror = GatewayMirror::new(client, config.session_id.clone());
        let request = match config.cwd.as_deref() {
            Some(cwd) => CreateMirrorRequest::new(config.session_id.clone()).with_cwd(cwd),
            None => CreateMirrorRequest::new(config.session_id.clone()),
        };
        let (tx, rx) = mpsc::channel(COMMAND_QUEUE);
        runtime.spawn(run_mirror(rx, mirror, request));
        tracing::debug!(
            session_id = %config.session_id,
            base_url = %config.base_url,
            "gateway mirror enabled"
        );
        Some(MirrorHandle {
            tx,
            enqueued: self.enqueued.clone(),
            dropped: self.dropped.clone(),
        })
    }

    #[cfg(test)]
    fn enqueued(&self) -> u64 {
        self.enqueued.load(Ordering::Relaxed)
    }

    #[cfg(test)]
    fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// 后台任务是否已经起来。`false` = 一次网络调用都没发生过。
    #[cfg(test)]
    fn spawned(&self) -> bool {
        self.handle.get().is_some_and(Option::is_some)
    }
}

/// 镜像记录的建/不建。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnsureState {
    /// 还没建过（或上次是网络错误，值得再试）。
    Unknown,
    /// 已就位。
    Ready,
    /// 永久失败（403 归属冲突 / 4xx 配置错误）。本会话不再镜像。
    Dead,
}

/// 后台任务：**唯一**碰 HTTP 的地方。
async fn run_mirror(
    mut rx: mpsc::Receiver<MirrorCommand>,
    mut mirror: GatewayMirror,
    request: CreateMirrorRequest,
) {
    let mut state = EnsureState::Unknown;
    while let Some(command) = rx.recv().await {
        match command {
            MirrorCommand::BeginTurn(client_request_id) => {
                // 上一轮的尾巴必须先发完：它属于旧的 `clientRequestId`，混进新 run
                // 会让网关的游标错位（`cursor_gap`）。
                flush(&mut mirror, &request, &mut state).await;
                if state == EnsureState::Dead {
                    continue;
                }
                if state == EnsureState::Unknown {
                    state = ensure_mirror_record(&mirror, &request).await;
                    if state == EnsureState::Dead {
                        continue;
                    }
                }
                mirror.begin_turn(client_request_id);
            }
            MirrorCommand::Feed(update) => mirror.feed(&update),
            MirrorCommand::FeedUsage {
                input_tokens,
                output_tokens,
                total_tokens,
                round,
            } => {
                mirror.feed_usage(input_tokens, output_tokens, total_tokens, round);
            }
            MirrorCommand::EndTurn(kind) => {
                mirror.end_turn(kind);
                flush(&mut mirror, &request, &mut state).await;
            }
        }
    }
}

/// 把缓冲里的东西发干净。
async fn flush(mirror: &mut GatewayMirror, request: &CreateMirrorRequest, state: &mut EnsureState) {
    while let Some(batch) = mirror.take_batch() {
        let mut outcome = mirror.client().deliver(mirror.session_id(), &batch).await;
        if matches!(outcome, DeliveryOutcome::Fatal { status: 404, .. }) {
            // 网关侧没有这条 session 的镜像记录。404 的检查发生在幂等判定**之前**，
            // 不消耗游标 —— 补建记录后同一批可以原样重投。
            tracing::debug!(
                session_id = %mirror.session_id(),
                "gateway mirror: session record missing, creating it and resending"
            );
            *state = ensure_mirror_record(mirror, request).await;
            if *state == EnsureState::Dead {
                mirror.abandon("gateway refused to create the mirror record");
                return;
            }
            outcome = mirror.client().deliver(mirror.session_id(), &batch).await;
        }
        if let DeliveryVerdict::Abandon(reason) = mirror.note_outcome(&outcome) {
            tracing::debug!(
                session_id = %mirror.session_id(),
                reason,
                "gateway mirror: giving up on this run"
            );
            return;
        }
    }
}

/// `POST /sessions/external-mirror`，并把结局压成三态。
async fn ensure_mirror_record(mirror: &GatewayMirror, request: &CreateMirrorRequest) -> EnsureState {
    match mirror.client().create_mirror(request).await {
        MirrorCreateOutcome::Created | MirrorCreateOutcome::AlreadyExists => EnsureState::Ready,
        // 403：这个 session id 属于别的账号。重试一万次也不会变，而且每轮重试都
        // 等于再抢注一次。永久停手。
        MirrorCreateOutcome::Forbidden { message } => {
            tracing::warn!(
                session_id = %mirror.session_id(),
                %message,
                "gateway mirror: session belongs to another account, mirroring disabled"
            );
            EnsureState::Dead
        }
        // status 0 / 5xx：网络抖动或网关重启，下一轮再试。
        MirrorCreateOutcome::Fatal { status, message }
            if status == 0 || (500..=599).contains(&status) =>
        {
            tracing::debug!(
                session_id = %mirror.session_id(),
                status,
                %message,
                "gateway mirror: mirror record unavailable, will retry on the next turn"
            );
            EnsureState::Unknown
        }
        MirrorCreateOutcome::Fatal { status, message } => {
            tracing::warn!(
                session_id = %mirror.session_id(),
                status,
                %message,
                "gateway mirror: gateway rejected the mirror record, mirroring disabled"
            );
            EnsureState::Dead
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn text_update(text: &str) -> acp::SessionUpdate {
        acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(acp::ContentBlock::Text(
            acp::TextContent::new(text),
        )))
    }

    fn dead_port_config() -> MirrorConfig {
        MirrorConfig {
            // 127.0.0.1:1 上没有任何东西监听，connect 立刻被拒 —— 不依赖外网，
            // 也不会因为防火墙变成「挂住」。
            base_url: "http://127.0.0.1:1".to_owned(),
            api_key: "test-key".to_owned(),
            session_id: "sess-dead".to_owned(),
            cwd: None,
        }
    }

    /// 未配置时整条链路必须**完全不存在**：不建客户端、不起任务、不入队。
    ///
    /// 断言在可观测状态（入队计数 / 任务是否起来）上，而不是「日志里没有 warn」。
    #[test]
    fn mirror_is_none_in_local_mode() {
        let settings = GatewaySettings::default();
        assert_eq!(settings.mode.value, xai_grok_config::CliMode::Local);
        assert!(!settings.mirrors_sessions());

        let slot = MirrorSlot::from_settings(&settings, "sess-local".to_owned(), None);
        assert!(!slot.is_configured(), "local 模式不该配置镜像");
        assert!(!slot.spawned(), "local 模式不该起后台任务");

        // 三个热路径方法都必须是空操作。
        slot.begin_turn("prompt-1");
        slot.feed(&text_update("hello"));
        slot.feed_usage(10, 5, 15, 1);
        slot.end_turn("run_completed");

        assert_eq!(slot.enqueued(), 0, "local 模式不该入队任何命令");
        assert_eq!(slot.dropped(), 0);
        assert!(!slot.spawned(), "调过 begin_turn 也不该顺手创建");
    }

    /// 没有 api_key 时即使 `mirror_sessions` 打开也不启用 —— 否则每轮都撞 401。
    #[test]
    fn a_gateway_without_a_key_is_not_mirrored() {
        let mut settings = GatewaySettings::default();
        settings.mode.value = xai_grok_config::CliMode::Gateway;
        settings.base_url = Some(xai_grok_config::Resolved::new(
            "https://gw.example/v1".to_owned(),
            xai_grok_config::ConfigSource::Config,
        ));
        settings.mirror_sessions =
            xai_grok_config::Resolved::new(true, xai_grok_config::ConfigSource::Config);
        assert!(settings.mirrors_sessions(), "前提：模式与 base_url 都齐");

        let slot = MirrorSlot::from_settings(&settings, "sess-nokey".to_owned(), None);
        assert!(!slot.is_configured());
        assert_eq!(slot.enqueued(), 0);
    }

    /// `events_base_url()` 剥掉 `/v1`：事件入口挂在站点根上，直接用 `base_url`
    /// 会得到 404，而 404 在 `retry::classify` 里是 `Fatal` —— 表现为镜像静默停摆。
    #[test]
    fn the_mirror_target_drops_the_v1_suffix() {
        let mut settings = GatewaySettings::default();
        settings.mode.value = xai_grok_config::CliMode::Gateway;
        settings.base_url = Some(xai_grok_config::Resolved::new(
            "https://gw.example/v1/".to_owned(),
            xai_grok_config::ConfigSource::Config,
        ));
        settings.api_key = Some("k".to_owned());
        settings.mirror_sessions =
            xai_grok_config::Resolved::new(true, xai_grok_config::ConfigSource::Config);

        let slot = MirrorSlot::from_settings(&settings, "sess-url".to_owned(), None);
        assert!(slot.is_configured());
        assert_eq!(
            slot.config.as_ref().map(|c| c.base_url.as_str()),
            Some("https://gw.example")
        );
    }

    /// 网关不可达时，整条热路径必须立刻返回 —— 本地执行拿到的行为与没有网关时一致。
    ///
    /// 断言的是**耗时**与**不 panic**，而不是日志：一次 `await` 漏到 turn 路径上，
    /// 这条测试就会超时。
    #[tokio::test]
    async fn delivery_failure_does_not_propagate() {
        let slot = MirrorSlot::with_config(Some(dead_port_config()));
        assert!(slot.is_configured());

        let started = std::time::Instant::now();
        let hot_path = async {
            slot.begin_turn("prompt-1");
            for _ in 0..32 {
                slot.feed(&text_update("hello"));
            }
            slot.feed_usage(10, 5, 15, 1);
            slot.end_turn("run_completed");
        };
        tokio::time::timeout(Duration::from_secs(2), hot_path)
            .await
            .expect("镜像热路径不得等待网关");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(500),
            "热路径耗时 {elapsed:?}，说明有 HTTP 落到了 turn 路径上"
        );

        // 第二轮照样能进（网关仍然不可达），且从未因通道满丢过命令 ——
        // 证明投递失败不会污染状态机，也不会堵住后续轮次。
        slot.begin_turn("prompt-2");
        slot.feed(&text_update("again"));
        slot.feed_usage(20, 4, 24, 1);
        slot.end_turn("run_completed");
        assert_eq!(slot.dropped(), 0, "通道远未填满，不该有丢弃");
        assert!(
            slot.enqueued() >= 8,
            "两轮的命令都应入队，实际 {}",
            slot.enqueued()
        );
    }

    /// 后台任务在没有 runtime 的上下文里不该 panic。
    #[test]
    fn spawning_without_a_runtime_degrades_instead_of_panicking() {
        let slot = MirrorSlot::with_config(Some(dead_port_config()));
        assert!(!slot.spawned());
        // 没有 runtime：`begin_turn` 必须安静返回，而不是 `tokio::spawn` panic。
        slot.begin_turn("prompt-1");
        assert!(!slot.spawned());
        assert_eq!(slot.enqueued(), 0);
    }
}
