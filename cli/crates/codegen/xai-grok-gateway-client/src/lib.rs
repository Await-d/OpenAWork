//! 把本地 CLI 一轮 run 的事件镜像到 OpenAWork agent-gateway（L2 会话镜像）。
//!
//! 契约：`.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md`
//!
//! # 设计边界
//!
//! - **HTTP 与重试**在本 crate；**事件从哪来**（ACP → `RunEvent` 的映射）不在这里（L2-4）。
//! - **绝不阻塞本地执行**：投递失败只返回一个 `DeliveryOutcome`，调用方可以选择记日志、
//!   塞进 [`EventBuffer`] 稍后重发，或者干脆丢掉。本 crate 不会 panic、不会无限重试。
//! - **总预算 10 秒**，从进入 [`GatewayClient::deliver`] 开始算，退避时间计入。
//!   这个上限是刻意压低的：镜像比本地执行次要，它没资格让用户等。
//!
//!   注意单次超时和总预算不是一回事。`REQUEST_TIMEOUT` 只约束**一次**尝试；
//!   若只靠它，5 次尝试 × 5 秒 = 25 秒，网关挂住不回包时能把调用方堵到半分钟。
//!   真正的边界是 `total_budget`：预算耗尽后无论还剩几次尝试都不再发起。

pub mod acp_mapping;
pub mod buffer;
pub mod mirror;
pub mod retry;
pub mod rpc_mapping;
pub mod run_event;

pub use buffer::EventBuffer;
pub use mirror::{DeliveryVerdict, GatewayMirror, RunPhase};
pub use retry::{DeliveryOutcome, MAX_ATTEMPTS, backoff_delay, classify};
pub use acp_mapping::to_run_event;
pub use rpc_mapping::{question_asked, question_replied, terminal_exited, terminal_output};
pub use run_event::RunEvent;

use std::time::Duration;

/// 单次 HTTP 请求的超时。够慢网关响应，又不至于让一次尝试拖过 5 秒。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

/// 一次 [`GatewayClient::deliver`] 的**总**时间预算，退避时间计入。
///
/// 这是比单次超时更强的约束。没有它，5 次尝试 × 5 秒单次超时 = 25 秒，
/// 再加 1.5 秒退避 ≈ 26.5 秒 —— 网关接受连接却不回包时，镜像会把本地执行拖住半分钟，
/// 而这恰恰是「镜像比本地执行次要」要排除的情况。
const DEFAULT_TOTAL_BUDGET: Duration = Duration::from_secs(10);

/// 构造镜像用的 HTTP 客户端。
///
/// 必须走 [`xai_grok_extra_ca::build_reqwest_client`]，不能用裸
/// `reqwest::Client::builder().build()`。那个 helper 做三件这里缺不得的事：
/// `use_rustls_tls()` + `tls_built_in_native_certs(false)` 让 TLS 不依赖操作系统
/// 证书库（坏掉的 OS store 不会把镜像拖死），并挂上 `shared_reqwest_roots()`
/// 里用户配置的自定义 CA。
///
/// 自定义 CA 对本 crate 尤其重要：`[gateway] base_url` 指向的是**用户自建**网关，
/// 内网部署几乎都是自签证书。用裸 client 会得到一个 `certificate verify failed`，
/// 而镜像失败是静默的 —— 用户只会看到「Web 端一直没有我的会话」。
///
/// 失败返回 `None` 而不是退到 `reqwest::Client::new()`：后者在 TLS backend 装不上时
/// **会 panic**，而本 crate 的约定是不 panic。构建失败是进程级的永久事实，
/// 每轮投递明确报一次「镜像不可用」，比拿一个行为不可预期的 client 去试要好。
fn build_http_client() -> Option<reqwest::Client> {
    match xai_grok_extra_ca::build_reqwest_client(std::convert::identity) {
        Ok(client) => Some(client),
        Err(error) => {
            tracing::warn!(
                %error,
                "gateway mirror: could not build the project TLS client; \
                 session mirroring is disabled for this process"
            );
            None
        }
    }
}

/// 把用户填的 `[gateway] base_url` 归一成**站点根**。
///
/// 去掉结尾斜杠，再去掉结尾的 `/v1`。两件事都必须做，理由见 [`GatewayClient::new`]：
/// 推理端点约定填到 `/v1`，而镜像入口挂在站点根。多剥一层比多一个 404 便宜。
fn site_root(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    trimmed.strip_suffix("/v1").unwrap_or(trimmed).to_owned()
}

/// 一条待投递项：`event` 与 `bookend` 恰好一个。
///
/// 互斥由构造器（[`BatchItem::event`] / [`BatchItem::bookend`]）保证，字段本身仍是
/// `Option` 以满足 serde 的「缺省不序列化」—— 网关的 zod schema 用
/// `(event === undefined) !== (bookend === undefined)` 校验，多序列化一个 `null` 会被判 400。
#[derive(Debug, Clone, serde::Serialize)]
pub struct BatchItem {
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bookend: Option<serde_json::Value>,
}

impl BatchItem {
    /// 一条运行事件。`body` 必须是带 `type` 的对象（如 `text_delta`）。
    ///
    /// **事件体用 `type`，bookend 用 `kind`** —— 两个字段名不同，混用会被网关判 400。
    pub fn event(seq: u64, body: serde_json::Value) -> Self {
        Self {
            seq,
            event: Some(body),
            bookend: None,
        }
    }

    /// 由强类型 [RunEvent] 构造，避免手拼 JSON 拼错字段名。
    ///
    /// 返回 `Result` 而不是内部 `unwrap`：本 crate 的约定是不 panic，哪怕失败概率极低。
    pub fn run_event(seq: u64, event: &RunEvent) -> Result<Self, serde_json::Error> {
        Ok(Self::event(seq, serde_json::to_value(event)?))
    }

    /// 一轮的收尾。`kind` 取网关 `RunEventBookend` 的 7 个变体之一。
    pub fn bookend(seq: u64, kind: &str) -> Self {
        Self {
            seq,
            event: None,
            bookend: Some(serde_json::json!({ "kind": kind })),
        }
    }
}

/// 一次投递的完整请求体。
#[derive(Debug, Clone, serde::Serialize)]
pub struct ExternalEventsBatch {
    /// 固定 `cli`。
    pub source: &'static str,
    #[serde(rename = "clientRequestId")]
    pub client_request_id: String,
    pub events: Vec<BatchItem>,
}

impl ExternalEventsBatch {
    /// 构造一个 CLI 来源的批次。
    pub fn cli(client_request_id: impl Into<String>, events: Vec<BatchItem>) -> Self {
        Self {
            source: "cli",
            client_request_id: client_request_id.into(),
            events,
        }
    }
}

/// 网关事件入口的 HTTP 客户端。
#[derive(Debug, Clone)]
pub struct GatewayClient {
    /// 已去掉尾部斜杠的 base URL。
    endpoint: String,
    api_key: String,
    /// `None` 表示本项目 TLS client 构造失败（见 [`build_http_client`]）。
    http: Option<reqwest::Client>,
    /// 一次投递的总时间预算。见 [`DEFAULT_TOTAL_BUDGET`]。
    total_budget: Duration,
}

impl GatewayClient {
    /// `base_url` 是**站点根**。带不带结尾 `/v1` 都行 —— 会被剥掉。
    ///
    /// # 为什么要剥
    ///
    /// 用户填 `[gateway] base_url` 时的约定是「填到 `/v1`」，因为推理端点就在那下面
    /// （`{base_url}/models`）。但镜像的两个入口 —— `POST /sessions/external-mirror`
    /// 和 `POST /sessions/:id/external-events` —— 挂在**站点根**，不在 `/v1` 下。
    ///
    /// 两者混用会拼出 `/v1/sessions/...` → 真实 Fastify 回 404 → 归为 `Fatal` →
    /// 镜像**静默**停摆（用户只会看到「Web 端一直没有我的会话」）。这个 footgun 已经
    /// 咬过一次：写探测脚本时手滑把 `http://host/v1` 传了进来，`MirrorConfig` 那侧的
    /// `events_base_url()` 是对的，但这个入口没有任何保护。剥在这里，错误就不可能发生。
    pub fn new(base_url: &str, api_key: impl Into<String>) -> Self {
        Self {
            endpoint: site_root(base_url),
            api_key: api_key.into(),
            // 不在 client 上设 timeout：超时要按「剩余预算」动态计算，
            // 固定的 client 级超时做不到，且会和总预算互相遮蔽。
            http: build_http_client(),
            total_budget: DEFAULT_TOTAL_BUDGET,
        }
    }

    /// 覆盖总预算。生产代码用默认值；测试用它把 10 秒压到几百毫秒。
    #[must_use]
    pub fn with_total_budget(mut self, budget: Duration) -> Self {
        self.total_budget = budget;
        self
    }

    /// 该 session 的事件入口 URL。
    pub fn events_url(&self, session_id: &str) -> String {
        format!("{}/sessions/{session_id}/external-events", self.endpoint)
    }

    /// 镜像记录的创建入口 URL。
    ///
    /// 与 [`Self::events_url`] 同在站点根上，所以两处都必须用
    /// `GatewaySettings::events_base_url()`（已剥掉结尾 `/v1`）。
    pub fn mirror_url(&self) -> String {
        format!("{}/sessions/external-mirror", self.endpoint)
    }

    /// 为 CLI 会话建网关侧的镜像记录（L2-5）。
    ///
    /// 幂等：同一 `sessionId` 重复调用返回 200 `{ created: false }`。**归属不一致时
    /// 返回 403** —— 没有它，任何持有 CLI key 的调用方都能抢注别人的 session id。
    ///
    /// 单次尝试、不重试、受 [`REQUEST_TIMEOUT`] 与总预算中较小的那个约束。理由和
    /// [`Self::deliver`] 一样：这是一次后台任务里的调用，多等一轮没有价值，而它的
    /// 失败分类比「重试几次」有用得多。
    pub async fn create_mirror(&self, request: &CreateMirrorRequest) -> MirrorCreateOutcome {
        let Some(http) = self.http.as_ref() else {
            return MirrorCreateOutcome::Fatal {
                status: 0,
                message: "no TLS client: session mirroring is disabled for this process"
                    .to_owned(),
            };
        };
        let body = match serde_json::to_string(request) {
            Ok(body) => body,
            Err(error) => {
                return MirrorCreateOutcome::Fatal {
                    status: 0,
                    message: format!("failed to serialize mirror request: {error}"),
                };
            }
        };
        let url = self.mirror_url();
        let budget = self.total_budget.min(REQUEST_TIMEOUT);

        let request_future = http
            .post(&url)
            .bearer_auth(&self.api_key)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send();
        let response = match tokio::time::timeout(budget, request_future).await {
            Ok(Ok(response)) => response,
            // `status: 0` 表示没拿到响应（连不上 / DNS / 超时）。调用方据此判断
            // 「下次还能再试」，而不是把一次网络抖动当成永久失败。
            Ok(Err(error)) => {
                return MirrorCreateOutcome::Fatal {
                    status: 0,
                    message: error.to_string(),
                };
            }
            Err(_elapsed) => {
                return MirrorCreateOutcome::Fatal {
                    status: 0,
                    message: format!("request timed out after {}ms", budget.as_millis()),
                };
            }
        };

        let status = response.status().as_u16();
        let text = match tokio::time::timeout(budget, response.text()).await {
            Ok(Ok(text)) => text,
            _ => String::new(),
        };
        classify_mirror(status, &text)
    }

    /// 投递一批事件，内部按 [`retry::backoff_delay`] 重试。
    ///
    /// 返回最终结局。**只有 `Retryable` 会被重试** —— `cursor_gap` / `run_closed` /
    /// 4xx 都是调用方要处理的语义，不是抖动。
    pub async fn deliver(
        &self,
        session_id: &str,
        batch: &ExternalEventsBatch,
    ) -> DeliveryOutcome {
        let url = self.events_url(session_id);
        let body = match serde_json::to_string(batch) {
            Ok(body) => body,
            Err(error) => {
                // 序列化失败是编程错误，重试没有意义。
                return DeliveryOutcome::Fatal {
                    status: 0,
                    message: format!("failed to serialize batch: {error}"),
                };
            }
        };

        let deadline = tokio::time::Instant::now() + self.total_budget;
        let mut attempt = 0;
        loop {
            let outcome = self.attempt(&url, &body, deadline).await;
            if !outcome.is_retryable() {
                return outcome;
            }
            if attempt + 1 >= MAX_ATTEMPTS {
                return outcome;
            }
            let delay = backoff_delay(attempt);
            // 睡完已经超出预算，就不要再发一次 —— 否则总预算只是「大致有效」。
            // 返回当前结局而不是新造一个错误：调用方拿到的仍是最后一次尝试的真实原因。
            if tokio::time::Instant::now() + delay >= deadline {
                tracing::debug!(
                    %url,
                    "gateway event delivery budget exhausted, giving up"
                );
                return outcome;
            }
            tracing::debug!(
                attempt = attempt + 1,
                delay_ms = delay.as_millis() as u64,
                %url,
                "gateway event delivery failed, retrying"
            );
            tokio::time::sleep(delay).await;
            attempt += 1;
        }
    }

    async fn attempt(
        &self,
        url: &str,
        body: &str,
        deadline: tokio::time::Instant,
    ) -> DeliveryOutcome {
        let Some(http) = self.http.as_ref() else {
            return DeliveryOutcome::Fatal {
                status: 0,
                message: "no TLS client: session mirroring is disabled for this process"
                    .to_owned(),
            };
        };
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return DeliveryOutcome::Retryable {
                message: "delivery budget exhausted before attempt".to_owned(),
            };
        }
        // 单次超时是上限，剩余预算是硬约束，取小的那个。
        let budget = remaining.min(REQUEST_TIMEOUT);

        let request = http
            .post(url)
            .bearer_auth(&self.api_key)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.to_owned())
            .send();

        let response = match tokio::time::timeout(budget, request).await {
            Ok(Ok(response)) => response,
            // 连接失败 / DNS：都可重试。
            Ok(Err(error)) => {
                return DeliveryOutcome::Retryable {
                    message: error.to_string(),
                };
            }
            Err(_elapsed) => {
                return DeliveryOutcome::Retryable {
                    message: format!("request timed out after {}ms", budget.as_millis()),
                };
            }
        };

        let status = response.status().as_u16();
        // 读 body 也受同一个预算约束：只回 header 不回 body 的网关同样能挂住调用方。
        // 读不到 body 不该把一次明确的 4xx 变成「可重试」—— 状态码已经足够分类。
        let text = match tokio::time::timeout(budget, response.text()).await {
            Ok(Ok(text)) => text,
            _ => String::new(),
        };
        classify(status, &text)
    }
}

/// `POST /sessions/external-mirror` 的请求体。
///
/// 只有 `sessionId` 必填；其余「能拿到就带」。网关的 zod schema 是 `.strict()` 的，
/// 所以字段名必须逐字对齐（驼峰、可选字段缺省不序列化）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct CreateMirrorRequest {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

impl CreateMirrorRequest {
    /// 只带 `sessionId`（CLI 侧唯一确定可得的字段）。
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            title: None,
            cwd: None,
            model: None,
        }
    }

    #[must_use]
    pub fn with_cwd(mut self, cwd: impl Into<String>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }
}

/// 建镜像记录的结局。分类而不是向上抛：调用方是后台任务，它要决定的是
/// 「下次还能不能试」，而不是把错误还给谁。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MirrorCreateOutcome {
    /// 201：新建成功。
    Created,
    /// 200：已存在（幂等命中）。同样可以开始发事件。
    AlreadyExists,
    /// 403 `session_owned_by_other_user`：这个 session id 属于别人。
    /// 重试一万次也不会变 —— 必须永久停手，否则等于每轮都在抢注。
    Forbidden { message: String },
    /// 其它失败。`status == 0` 表示没拿到响应（网络 / 超时），下一轮可以再试；
    /// `status > 0` 是网关明确拒绝，重试无意义。
    Fatal { status: u16, message: String },
}

impl MirrorCreateOutcome {
    /// 镜像记录已就位，可以发事件。
    pub fn is_usable(&self) -> bool {
        matches!(self, Self::Created | Self::AlreadyExists)
    }

    /// 值得在下一轮再试一次（网络抖动 / 网关 5xx），而不是永久停手。
    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Fatal { status, .. } => *status == 0 || (500..=599).contains(status),
            _ => false,
        }
    }
}

/// HTTP 状态码 + 响应体 → [`MirrorCreateOutcome`]。
///
/// 解析失败不 panic：拿不到 `data.message` 时退回原始 body，比丢掉诊断信息好。
fn classify_mirror(status: u16, body: &str) -> MirrorCreateOutcome {
    let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    let message = parsed
        .pointer("/data/message")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(body)
        .to_owned();

    match status {
        201 => MirrorCreateOutcome::Created,
        // 200 `{ created: false }` 是幂等命中；其它 2xx 也按「已就位」处理 ——
        // 记录存在与否比 `created` 这个布尔更关键。
        s if (200..300).contains(&s) => MirrorCreateOutcome::AlreadyExists,
        403 => MirrorCreateOutcome::Forbidden { message },
        s => MirrorCreateOutcome::Fatal { status: s, message },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    /// 契约测试：CLI 发出的 JSON 必须正好是网关 zod schema 接受的形状。
    /// 字段名（`clientRequestId` 驼峰）、互斥字段的「缺省而非 null」都在这里钉死。
    #[test]
    fn batch_serializes_to_the_gateway_shape() {
        // 事件体用**真实**的 `RunEvent`，不是手写 JSON。
        //
        // 初版这里写的是 `json!({ "type": "text_delta", "text": "hi" })` —— 字段名
        // `text` 是假的，真实的 `TextDelta` 发的是 `delta`。它一直能通过，因为网关的
        // `eventBodySchema` 只校验 `type` 非空，事件体的其余字段**一个都不校验**。
        // 也就是说：事件体字段名写错，没有任何一层会拦住它，只会在 Web 上渲染不出来。
        // 用真实类型构造，这个测试才真的在验「CLI 发的东西网关收得下」。
        let batch = ExternalEventsBatch::cli(
            "run-1",
            vec![
                BatchItem::run_event(1, &RunEvent::text_delta("hi")).expect("serializes"),
                BatchItem::bookend(2, "run_completed"),
            ],
        );
        let json = serde_json::to_value(&batch).expect("serializes");

        assert_eq!(json["source"], "cli");
        assert_eq!(json["clientRequestId"], "run-1");
        assert_eq!(json["events"][0]["seq"], 1);
        assert_eq!(
            json["events"][0]["event"]["type"], "text_delta",
            "事件体用 type，不是 kind"
        );
        assert_eq!(
            json["events"][0]["event"]["delta"], "hi",
            "字段名必须是 delta（TS 的 StreamTextChunk），不是 text"
        );
        assert_eq!(json["events"][1]["bookend"]["kind"], "run_completed");

        // 关键：缺省的那一侧不能出现 `null`，否则网关的互斥校验会判 400。
        assert!(
            json["events"][0].get("bookend").is_none(),
            "event 项不该带 bookend 键: {json}"
        );
        assert!(
            json["events"][1].get("event").is_none(),
            "bookend 项不该带 event 键: {json}"
        );
    }

    #[test]
    fn base_url_is_normalized_to_the_site_root() {
        // 用户按推理端点的约定填到 `/v1`（`{base_url}/models`），但镜像的两个入口
        // 挂在站点根。四种写法必须归一到同一个 endpoint，否则就是 404 → Fatal →
        // 镜像静默停摆。旧版这里断言的是 `https://gw.example/v1/sessions/...` ——
        // 那正是错的那个。
        let clients = [
            GatewayClient::new("https://gw.example/v1/", "k"),
            GatewayClient::new("https://gw.example/v1", "k"),
            GatewayClient::new("https://gw.example/", "k"),
            GatewayClient::new("https://gw.example", "k"),
        ];
        for client in &clients {
            assert_eq!(
                client.events_url("s1"),
                "https://gw.example/sessions/s1/external-events"
            );
            assert_eq!(
                client.mirror_url(),
                "https://gw.example/sessions/external-mirror"
            );
        }
    }

    #[test]
    fn only_a_trailing_v1_is_stripped() {
        // 只剥结尾的 `/v1`。路径里出现的 `v1`（如 `/api/v1x`）必须原样保留 ——
        // 无脑 replace 会把反向代理下的合法前缀改坏。
        let client = GatewayClient::new("https://gw.example/api/v1x", "k");
        assert_eq!(
            client.events_url("s1"),
            "https://gw.example/api/v1x/sessions/s1/external-events"
        );
    }

    #[test]
    fn session_id_is_used_verbatim() {
        // session id 由 CLI 生成，双端必须一致；这里不做任何转义或改写。
        let client = GatewayClient::new("https://gw.example", "k");
        assert_eq!(
            client.events_url("01J8X-abc"),
            "https://gw.example/sessions/01J8X-abc/external-events"
        );
    }
}
