//! 网关 `RunEvent` 的 Rust 镜像。
//!
//! 契约：`packages/shared/src/index.ts`（25 个 chunk 类型），说明见
//! `.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md` §6。
//!
//! # 覆盖范围：25 / 25
//!
//! `RunEvent` 的 25 个 `type` 判别值全部有对应变体，每个变体都有一个
//! 「整对象 `assert_eq!`」的序列化契约测试 —— 那是唯一能抓到 Rust 字段名与 TS
//! 接口漂移的防线（字段名错了网关的消费端会静默拿不到值，比报错更难查）。
//!
//! 加新变体时枚举会变，所有 `match RunEvent` 都会编译失败 —— 这是想要的：宁可编译期
//! 报错，也不要运行时静默丢弃一类事件。
//!
//! # 字段名：camelCase
//!
//! 网关侧是 TypeScript，字段是 camelCase（`toolCallId` / `isError`）。Rust 用 snake_case
//! 定义，靠 serde 的 `rename_all_fields` 转 —— 序列化契约由本模块的测试逐字段锁住。
//!
//! # 可选字段绝不序列化成 `null`
//!
//! TS 的 `foo?: T` 在这里一律是 `Option<T>` + `skip_serializing_if = "Option::is_none"`。
//! 网关拒绝「期望缺席却收到 `null`」，所以新增可选字段时不要漏掉这条属性。
//!
//! # 判别字段是 `type`，不是 `kind`
//!
//! 事件体用 `type`；收尾（bookend）用 `kind`。两者不是同一个字段，写错会静默丢事件。

use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// 共享枚举与内联对象
//
// 这些类型是 TS 里被多个 chunk 复用的字面量联合 / 内联对象。用强类型枚举而不是
// `String`，是为了让「网关词表」在编译期可见：写错一个值就编译不过。
// ---------------------------------------------------------------------------

/// `StreamToolSearchChunk.status`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolSearchStatus {
    InProgress,
    Searching,
    Completed,
}

/// `StreamThinkingEndChunk.providerMetadata`（TS 侧是内联对象类型）。
///
/// 字段含义见 TS 注释：承载各 provider 的「思维链回传载荷」（OpenAI Responses 的
/// `encrypted_content`、Anthropic 的 `signature` 等）。这里只做形状镜像，不做语义解释。
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingProviderMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encrypted_content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    /// OpenAI Chat 兼容网关的思维链字段名（`reasoning_content` / `reasoning` / …）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_field: Option<String>,
    /// 结构化思维链条目，TS 侧是 `ReadonlyArray<unknown>`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_details: Option<Vec<serde_json::Value>>,
    /// 上述元数据的命名空间（路由 `providerMetadataKey`）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_metadata_key: Option<String>,
}

/// `StreamDoneChunk.stopReason`，也被 `UpstreamStreamSummary.stopReason` 复用。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    EndTurn,
    ToolUse,
    MaxTokens,
    Error,
    Cancelled,
    ToolPermission,
}

/// `StreamCancellationSummary.reason` —— 级联取消的触发来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CancellationReason {
    UserAborted,
    ParentAborted,
    AncestorAborted,
}

/// `StreamCancellationSummary`：`stopReason === 'cancelled'` 时的级联摘要。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancellationSummary {
    pub reason: CancellationReason,
    /// 收到级联信号的子会话数。
    pub descendant_sessions: u32,
    /// 被取消的在飞流槽位总数。
    pub cancelled_streams: u32,
    /// 级联的墙上耗时（毫秒）。
    pub cascade_duration_ms: u64,
    /// 级联是否在预算耗尽前没跑完。
    pub timed_out: bool,
}

/// `UpstreamStreamSummary`：`done` / `error` 上附带的「上游这一轮到底发生了什么」。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamStreamSummary {
    pub stop_reason: StopReason,
    pub text_delta_count: u64,
    pub reasoning_delta_count: u64,
    pub tool_call_delta_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    pub saw_done: bool,
    pub saw_error: bool,
    pub stalled: bool,
    /// OpenAI 的 service tier 原样回显（上游没给时缺席）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub openai_service_tier: Option<String>,
}

/// `BatchSubToolStatus`。
///
/// `pending`（撞审批、等用户点批准）与 `error` 必须分开：网关给这类结果的
/// `isError` 是 control-flow 信号，不是执行失败。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BatchSubToolStatus {
    Running,
    Completed,
    Error,
    Skipped,
    Pending,
}

/// `BatchSubToolProgress`：`tool_progress.subTools[]` 的单元素。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSubToolProgress {
    pub index: u32,
    pub tool: String,
    pub status: BatchSubToolStatus,
    /// 子工具最终输出；TS 侧是 `unknown`。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<serde_json::Value>,
    /// 仍在增长中的 stdout/stderr 快照，仅在 `status === 'running'` 时存在。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// `PermissionDecision`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    Once,
    Session,
    Permanent,
    Reject,
}

/// `PermissionRiskLevel`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionRiskLevel {
    Low,
    Medium,
    High,
}

/// `PermissionAlwaysGroup`：一条语句的放宽候选（`always` 的逐段分组）。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionAlwaysGroup {
    /// 该段原文。
    pub statement: String,
    /// 同子命令档：该段最具体的可用前缀。
    pub partial: String,
    /// 同类指令档：该段的首命令名通配。
    pub base: String,
}

/// `StreamQuestionRepliedChunk.status`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionReplyStatus {
    Answered,
    Dismissed,
}

/// `StreamTaskUpdateChunk.status`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskUpdateStatus {
    Pending,
    InProgress,
    Done,
    Failed,
    Cancelled,
}

/// `TaskTimeoutSource` —— 目前运行时只会自动产出 `first_response`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskTimeoutSource {
    FirstResponse,
}

/// `StreamCompactionChunk.trigger`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionTrigger {
    Manual,
    Automatic,
}

/// `StreamCompactionChunk.phase`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionPhase {
    Started,
    Completed,
    Failed,
}

/// `StreamCompactionChunk.cause`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionCause {
    Manual,
    UsageOverflow,
    ProviderOverflow,
    ProactiveNearOverflow,
}

/// `StreamCompactionChunk.strategy`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionStrategy {
    RuntimeReplace,
    SummaryOnly,
    Replay,
    SyntheticContinue,
}

/// `StreamCompactionChunk.failureReason`。
///
/// 与网关 `compaction/compaction-failure-reason.ts` 的 `CompactionFailureReason` 同口径；
/// shared 不依赖网关包，所以 TS 侧是必须同步的副本，这里再镜像一层。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompactionFailureReason {
    UpstreamUnavailable,
    PromptTooLong,
    EmptySummary,
    Unknown,
}

/// `CompactionTokenEstimate`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionTokenEstimate {
    /// 压缩前估算的、面向模型的会话历史（不含系统提示词与工具 schema）。
    pub before: u64,
    pub after: u64,
}

/// `SessionTerminalStatus`。
///
/// 注意最后两个：TS 词表是 `tmux-spawned` / `tmux-killed`（**连字符**），
/// `rename_all = "snake_case"` 会产出 `tmux_spawned`，因此必须逐条显式改名。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionTerminalStatus {
    Running,
    Idle,
    Exited,
    Aborted,
    Timeout,
    SpawnError,
    Killed,
    Stale,
    #[serde(rename = "tmux-spawned")]
    TmuxSpawned,
    #[serde(rename = "tmux-killed")]
    TmuxKilled,
}

/// `SessionTerminalKind`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionTerminalKind {
    Foreground,
    Background,
    Tmux,
}

/// 终端的归属者：`agent`（工具调用产生）或 `user`（用户在终端面板手建）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminalSource {
    Agent,
    User,
}

/// 一条运行事件。序列化后的 `type` 是网关的判别字段。
///
/// **注意**：`type` 是事件体的判别字段；收尾（bookend）用的是 `kind`。两者不可互换。
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RunEvent {
    /// 助手正文增量。
    #[serde(rename = "text_delta")]
    TextDelta {
        delta: String,
        /// 产出这段文本的 agent；多 agent 会话里用于按 agent 上色。
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
    },
    /// 一次工具调用的结果。
    #[serde(rename = "tool_result")]
    ToolResult {
        tool_call_id: String,
        tool_name: String,
        /// 工具原始输出。网关侧是 `unknown`，这里保持 JSON 原样。
        output: serde_json::Value,
        is_error: bool,
        /// 失败原因（仅 `is_error` 时有意义）。
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    /// 一次模型调用的用量。
    #[serde(rename = "usage")]
    Usage {
        input_tokens: u64,
        output_tokens: u64,
        total_tokens: u64,
        /// 第几轮（网关按轮持久化，1 起）。
        round: u32,
    },

    // -- 思考（reasoning）三段式 -------------------------------------------------
    /// 思考块开始。ACP 只有一个 `AgentThoughtChunk`，起始/结束要由 ACP 层派生。
    #[serde(rename = "thinking_start")]
    ThinkingStart {
        /// 上游 reasoning item 的稳定 id（Responses API 的 `rs_xxx`）。
        #[serde(skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output_index: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary_index: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 思考正文增量。消费侧按 `previous + delta` 累加。
    #[serde(rename = "thinking_delta")]
    ThinkingDelta {
        delta: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output_index: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary_index: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
        /// 落库前合并了多少条原始 delta（缺省 / 1 = 未合并）。仅审计用，**不要**拿它做渲染判断。
        #[serde(skip_serializing_if = "Option::is_none")]
        merged_count: Option<u32>,
        /// 这段思考属于第几轮；语义与 `text_delta.round` 一致。
        #[serde(skip_serializing_if = "Option::is_none")]
        round: Option<u32>,
    },
    /// 思考块结束，可携带 provider 侧的回传载荷。
    #[serde(rename = "thinking_end")]
    ThinkingEnd {
        #[serde(skip_serializing_if = "Option::is_none")]
        item_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output_index: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary_index: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<ThinkingProviderMetadata>,
    },

    // -- 工具调用 --------------------------------------------------------------
    /// 工具调用入参增量。消费侧按 `previous + inputDelta` 累加。
    #[serde(rename = "tool_call_delta")]
    ToolCallDelta {
        tool_call_id: String,
        tool_name: String,
        input_delta: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
        /// 落库前合并了多少条原始 delta；语义同 `thinking_delta.merged_count`。
        #[serde(skip_serializing_if = "Option::is_none")]
        merged_count: Option<u32>,
        /// `Record<string, Record<string, unknown>>`：provider → 键值对。
        ///
        /// 内层用 `serde_json::Value` 而不是再套一层 map：TS 侧内层就是「任意键的
        /// 对象」，强类型化只会制造维护负担（字段随 provider 变化）。外层保留
        /// `BTreeMap` 是为了序列化顺序稳定，便于契约测试逐字节比对。
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_metadata: Option<BTreeMap<String, serde_json::Value>>,
    },
    /// 工具检索（上游 tool search）的状态通知。
    #[serde(rename = "tool_search")]
    ToolSearch {
        status: ToolSearchStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 批量 / 单条工具的实时进度。
    #[serde(rename = "tool_progress")]
    ToolProgress {
        tool_call_id: String,
        tool_name: String,
        sub_tools: Vec<BatchSubToolProgress>,
        completed_count: u32,
        total_count: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        client_request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },

    // -- 传输层 / 收尾 ---------------------------------------------------------
    /// 本次运行的路由结果（哪个模型、哪个 provider 在承载这一轮）。
    #[serde(rename = "upstream_route")]
    UpstreamRoute {
        model_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 网关已受理本次运行、开始准备（构建系统提示词 / 拉起 MCP）。
    ///
    /// **只走传输层**（writeChunk）：不落 session_run_events、不参与 attach 回放 ——
    /// 重连时回放一个若干秒前的受理确认会让客户端误判成新的一轮刚刚开始。
    #[serde(rename = "run_accepted")]
    RunAccepted {
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 一轮的正常收尾。
    #[serde(rename = "done")]
    Done {
        stop_reason: StopReason,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        /// 产出这一轮的 agent；多 agent 会话里用于按 agent 上色。
        #[serde(skip_serializing_if = "Option::is_none")]
        agent_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
        /// 级联摘要；**仅** stopReason == cancelled 时存在。
        #[serde(skip_serializing_if = "Option::is_none")]
        cancellation: Option<CancellationSummary>,
        #[serde(skip_serializing_if = "Option::is_none")]
        upstream_summary: Option<UpstreamStreamSummary>,
    },
    /// 流内错误。
    ///
    /// code 命中 NON_TERMINAL_STREAM_ERROR_CODES（目前只有 TOOL_ERROR）时只表示
    /// 「单次操作被放弃」，整条流仍在继续 —— 不要据此断连或结算。
    #[serde(rename = "error")]
    Error {
        code: String,
        message: String,
        /// 原始错误的技术上下文；message 保持可读的用户提示。
        #[serde(skip_serializing_if = "Option::is_none")]
        technical_detail: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        upstream_summary: Option<UpstreamStreamSummary>,
    },

    // -- 交互（审批 / 提问） ---------------------------------------------------
    /// 需要用户批准的权限请求。字段来自 `PermissionRequestBase`。
    #[serde(rename = "permission_asked")]
    PermissionAsked {
        request_id: String,
        tool_name: String,
        /// 权限匹配键（如 `run_code:<代码前缀>`），不是展示文本。
        scope: String,
        reason: String,
        risk_level: PermissionRiskLevel,
        #[serde(skip_serializing_if = "Option::is_none")]
        preview_action: Option<String>,
        /// 待执行内容原文预览（目前只有 `run_code` / PTC 会填）。
        #[serde(skip_serializing_if = "Option::is_none")]
        code_preview: Option<String>,
        /// 扁平聚合的放宽模式（供匹配层与旧消费方使用）。
        #[serde(skip_serializing_if = "Option::is_none")]
        always: Option<Vec<String>>,
        /// `always` 的逐段分组（仅 bash 类工具有）。
        #[serde(skip_serializing_if = "Option::is_none")]
        always_groups: Option<Vec<PermissionAlwaysGroup>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 权限请求已被答复。
    #[serde(rename = "permission_replied")]
    PermissionReplied {
        request_id: String,
        decision: PermissionDecision,
        #[serde(skip_serializing_if = "Option::is_none")]
        feedback: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 工具向用户提出了一个问题。
    #[serde(rename = "question_asked")]
    QuestionAsked {
        request_id: String,
        tool_name: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 问题已被答复或忽略。
    #[serde(rename = "question_replied")]
    QuestionReplied {
        request_id: String,
        status: QuestionReplyStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },

    // -- 任务 / 会话拓扑 -------------------------------------------------------
    /// 流内任务（todo / 计划项）的状态更新。
    #[serde(rename = "task_update")]
    TaskUpdate {
        task_id: String,
        label: String,
        status: TaskUpdateStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        assigned_agent: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        category: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        requested_skills: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error_message: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timeout_source: Option<TaskTimeoutSource>,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_task_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        parent_session_id: Option<String>,
        /// 任务记录的 metadata（如 `parentToolCallId`），供客户端关联 tool call。
        #[serde(skip_serializing_if = "Option::is_none")]
        metadata: Option<BTreeMap<String, serde_json::Value>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 新建了子会话（子代理 / 派生会话）。
    #[serde(rename = "session_child")]
    SessionChild {
        session_id: String,
        parent_session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },

    // -- 上下文压缩 ------------------------------------------------------------
    /// 一次上下文压缩的进展 / 结果。
    #[serde(rename = "compaction")]
    Compaction {
        summary: String,
        trigger: CompactionTrigger,
        #[serde(skip_serializing_if = "Option::is_none")]
        phase: Option<CompactionPhase>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cause: Option<CompactionCause>,
        #[serde(skip_serializing_if = "Option::is_none")]
        strategy: Option<CompactionStrategy>,
        #[serde(skip_serializing_if = "Option::is_none")]
        compacted_messages: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        represented_messages: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        history_token_estimate: Option<CompactionTokenEstimate>,
        /// 同一模型轮里发生多次压缩时区分是哪一次。
        #[serde(skip_serializing_if = "Option::is_none")]
        attempt_id: Option<String>,
        /// 失败原因分类（仅 `phase === 'failed'` 时存在）。
        #[serde(skip_serializing_if = "Option::is_none")]
        failure_reason: Option<CompactionFailureReason>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },

    // -- 审计 / 终端 -----------------------------------------------------------
    /// 一条审计日志已落库，客户端可据此跳转查看。
    #[serde(rename = "audit_ref")]
    AuditRef {
        audit_log_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 一个被跟踪的终端启动了。
    #[serde(rename = "terminal_started")]
    TerminalStarted {
        terminal_id: String,
        session_id: String,
        tool_name: String,
        kind: SessionTerminalKind,
        command: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        cwd: String,
        started_at_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        client_request_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
        /// 归属标记：缺失按 `agent` 处理（旧网关不下发该字段）。
        #[serde(skip_serializing_if = "Option::is_none")]
        source: Option<TerminalSource>,
        #[serde(skip_serializing_if = "Option::is_none")]
        persistent: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
    /// 终端输出的增量。
    #[serde(rename = "terminal_output")]
    TerminalOutput {
        terminal_id: String,
        /// 本块最后一个字节的单调序号（每终端独立，从 1 起）。
        #[serde(skip_serializing_if = "Option::is_none")]
        seq: Option<u64>,
        /// **增量**文本（不是累积值）。
        #[serde(skip_serializing_if = "Option::is_none")]
        data: Option<String>,
        output_tail: String,
        output_bytes_total: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
    },
    /// 终端退出了。
    #[serde(rename = "terminal_exited")]
    TerminalExited {
        terminal_id: String,
        status: SessionTerminalStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        ended_at_ms: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
    },

    // -- 运行途中插入的用户消息 --------------------------------------------------
    /// 一条用户消息在**运行途中**被插入会话历史（待发队列的「立刻发送」）。
    ///
    /// 它不开启新的一轮：只是在当前回合的下一个工具调用边界插进 `message_v2`。
    /// `messageId` 等于 `message_v2` 主键，客户端按它去重（与 snapshot 水合不重复）；
    /// `queueItemId` 用于把对应待发条目从队列里摘掉。
    #[serde(rename = "user_message")]
    UserMessage {
        message_id: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        queue_item_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        event_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        occurred_at: Option<u64>,
    },
}

impl RunEvent {
    /// 网关的判别字段值，与序列化出的 `type` 必须逐字相同。
    pub fn type_name(&self) -> &'static str {
        match self {
            Self::TextDelta { .. } => "text_delta",
            Self::ToolResult { .. } => "tool_result",
            Self::Usage { .. } => "usage",
            Self::ThinkingStart { .. } => "thinking_start",
            Self::ThinkingDelta { .. } => "thinking_delta",
            Self::ThinkingEnd { .. } => "thinking_end",
            Self::ToolCallDelta { .. } => "tool_call_delta",
            Self::ToolSearch { .. } => "tool_search",
            Self::ToolProgress { .. } => "tool_progress",
            Self::UpstreamRoute { .. } => "upstream_route",
            Self::RunAccepted { .. } => "run_accepted",
            Self::Done { .. } => "done",
            Self::Error { .. } => "error",
            Self::PermissionAsked { .. } => "permission_asked",
            Self::PermissionReplied { .. } => "permission_replied",
            Self::QuestionAsked { .. } => "question_asked",
            Self::QuestionReplied { .. } => "question_replied",
            Self::TaskUpdate { .. } => "task_update",
            Self::SessionChild { .. } => "session_child",
            Self::Compaction { .. } => "compaction",
            Self::AuditRef { .. } => "audit_ref",
            Self::TerminalStarted { .. } => "terminal_started",
            Self::TerminalOutput { .. } => "terminal_output",
            Self::TerminalExited { .. } => "terminal_exited",
            Self::UserMessage { .. } => "user_message",
        }
    }

    /// 便捷构造：正文增量，不带 agent 归属。
    pub fn text_delta(delta: impl Into<String>) -> Self {
        Self::TextDelta {
            delta: delta.into(),
            agent_id: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    /// 契约测试：序列化结果必须与 `packages/shared` 的 TS 接口逐字段一致。
    /// 字段名错了网关的 zod/消费端都会静默拿不到值，比报错更难查。
    #[test]
    fn text_delta_serializes_with_type_and_camel_case_fields() {
        let event = RunEvent::TextDelta {
            delta: "hello".to_owned(),
            agent_id: Some("agent-1".to_owned()),
        };
        let json = serde_json::to_value(&event).expect("serializes");
        assert_eq!(
            json,
            serde_json::json!({
                "type": "text_delta",
                "delta": "hello",
                "agentId": "agent-1",
            })
        );
    }

    #[test]
    fn absent_optional_fields_are_omitted_not_null() {
        let json = serde_json::to_value(RunEvent::text_delta("hi")).expect("serializes");
        assert_eq!(json, serde_json::json!({ "type": "text_delta", "delta": "hi" }));
        assert!(
            json.get("agentId").is_none(),
            "可选字段缺失时不能序列化成 null: {json}"
        );
    }

    #[test]
    fn tool_result_uses_camel_case_required_fields() {
        let event = RunEvent::ToolResult {
            tool_call_id: "call-1".to_owned(),
            tool_name: "read_file".to_owned(),
            output: serde_json::json!({ "ok": true }),
            is_error: false,
            reason: None,
        };
        let json = serde_json::to_value(&event).expect("serializes");
        assert_eq!(json["type"], "tool_result");
        assert_eq!(json["toolCallId"], "call-1", "TS 侧是 toolCallId");
        assert_eq!(json["toolName"], "read_file");
        assert_eq!(json["isError"], false, "TS 侧是 isError");
        assert!(json.get("reason").is_none());
    }

    #[test]
    fn usage_keeps_token_fields_in_camel_case() {
        let event = RunEvent::Usage {
            input_tokens: 10,
            output_tokens: 20,
            total_tokens: 30,
            round: 2,
        };
        let json = serde_json::to_value(&event).expect("serializes");
        assert_eq!(json["type"], "usage");
        assert_eq!(json["inputTokens"], 10);
        assert_eq!(json["outputTokens"], 20);
        assert_eq!(json["totalTokens"], 30);
        assert_eq!(json["round"], 2);
    }

    // -- 思考三段式 ------------------------------------------------------------

    #[test]
    fn thinking_start_serializes_all_optional_indices() {
        let event = RunEvent::ThinkingStart {
            item_id: Some("rs_1".to_owned()),
            output_index: Some(0),
            summary_index: Some(1),
            event_id: Some("evt-1".to_owned()),
            run_id: Some("run-1".to_owned()),
            occurred_at: Some(1_700_000_000_000),
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "thinking_start",
                "itemId": "rs_1",
                "outputIndex": 0,
                "summaryIndex": 1,
                "eventId": "evt-1",
                "runId": "run-1",
                "occurredAt": 1_700_000_000_000_u64,
            })
        );
    }

    #[test]
    fn thinking_start_without_indices_omits_them() {
        let event = RunEvent::ThinkingStart {
            item_id: None,
            output_index: None,
            summary_index: None,
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({ "type": "thinking_start" })
        );
    }

    #[test]
    fn thinking_delta_serializes_delta_and_merge_metadata() {
        let event = RunEvent::ThinkingDelta {
            delta: "pondering".to_owned(),
            item_id: Some("rs_1".to_owned()),
            output_index: None,
            summary_index: None,
            event_id: Some("evt-2".to_owned()),
            run_id: None,
            occurred_at: None,
            merged_count: Some(3),
            round: Some(2),
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "thinking_delta",
                "delta": "pondering",
                "itemId": "rs_1",
                "eventId": "evt-2",
                "mergedCount": 3,
                "round": 2,
            })
        );
    }

    #[test]
    fn thinking_end_serializes_provider_metadata_in_camel_case() {
        let event = RunEvent::ThinkingEnd {
            item_id: Some("rs_1".to_owned()),
            output_index: None,
            summary_index: None,
            event_id: None,
            run_id: None,
            occurred_at: None,
            provider_metadata: Some(ThinkingProviderMetadata {
                encrypted_content: Some("cipher".to_owned()),
                summary: None,
                response_id: Some("resp-1".to_owned()),
                signature: Some("sig".to_owned()),
                reasoning_field: Some("reasoning_content".to_owned()),
                reasoning_details: Some(vec![serde_json::json!({ "type": "reasoning.text" })]),
                provider_metadata_key: Some("openai".to_owned()),
            }),
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "thinking_end",
                "itemId": "rs_1",
                "providerMetadata": {
                    "encryptedContent": "cipher",
                    "responseId": "resp-1",
                    "signature": "sig",
                    "reasoningField": "reasoning_content",
                    "reasoningDetails": [{ "type": "reasoning.text" }],
                    "providerMetadataKey": "openai",
                },
            })
        );
    }

    // -- 工具调用 --------------------------------------------------------------

    #[test]
    fn tool_call_delta_serializes_input_delta_and_provider_metadata() {
        let mut provider_metadata = BTreeMap::new();
        provider_metadata.insert("openai".to_owned(), serde_json::json!({ "itemId": "fc_1" }));
        let event = RunEvent::ToolCallDelta {
            tool_call_id: "call-1".to_owned(),
            tool_name: "read_file".to_owned(),
            input_delta: "{\"path\":".to_owned(),
            request_id: Some("req-1".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
            merged_count: Some(2),
            provider_metadata: Some(provider_metadata),
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "tool_call_delta",
                "toolCallId": "call-1",
                "toolName": "read_file",
                "inputDelta": "{\"path\":",
                "requestId": "req-1",
                "mergedCount": 2,
                "providerMetadata": { "openai": { "itemId": "fc_1" } },
            })
        );
    }

    #[test]
    fn tool_search_serializes_status_as_snake_case() {
        let event = RunEvent::ToolSearch {
            status: ToolSearchStatus::InProgress,
            event_id: None,
            run_id: Some("run-1".to_owned()),
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "tool_search",
                "status": "in_progress",
                "runId": "run-1",
            })
        );
    }

    #[test]
    fn tool_progress_serializes_sub_tools_with_camel_case_is_error() {
        let event = RunEvent::ToolProgress {
            tool_call_id: "call-1".to_owned(),
            tool_name: "run_code".to_owned(),
            sub_tools: vec![
                BatchSubToolProgress {
                    index: 0,
                    tool: "bash".to_owned(),
                    status: BatchSubToolStatus::Running,
                    output: None,
                    partial_output: Some("build...".to_owned()),
                    is_error: None,
                    duration_ms: None,
                },
                BatchSubToolProgress {
                    index: 1,
                    tool: "read_file".to_owned(),
                    status: BatchSubToolStatus::Error,
                    output: Some(serde_json::json!({ "message": "nope" })),
                    partial_output: None,
                    is_error: Some(true),
                    duration_ms: Some(12),
                },
            ],
            completed_count: 1,
            total_count: 2,
            client_request_id: Some("req-1".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "tool_progress",
                "toolCallId": "call-1",
                "toolName": "run_code",
                "subTools": [
                    {
                        "index": 0,
                        "tool": "bash",
                        "status": "running",
                        "partialOutput": "build...",
                    },
                    {
                        "index": 1,
                        "tool": "read_file",
                        "status": "error",
                        "output": { "message": "nope" },
                        "isError": true,
                        "durationMs": 12,
                    },
                ],
                "completedCount": 1,
                "totalCount": 2,
                "clientRequestId": "req-1",
            })
        );
    }

    // -- 传输层 / 收尾 ---------------------------------------------------------

    #[test]
    fn upstream_route_serializes_model_and_provider() {
        let event = RunEvent::UpstreamRoute {
            model_id: "gpt-5".to_owned(),
            provider_id: Some("openai".to_owned()),
            request_id: Some("req-1".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "upstream_route",
                "modelId": "gpt-5",
                "providerId": "openai",
                "requestId": "req-1",
            })
        );
    }

    #[test]
    fn run_accepted_serializes_only_the_discriminator_when_bare() {
        let event = RunEvent::RunAccepted {
            request_id: None,
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({ "type": "run_accepted" })
        );
    }

    #[test]
    fn done_serializes_stop_reason_and_nested_cancellation() {
        let event = RunEvent::Done {
            stop_reason: StopReason::Cancelled,
            request_id: Some("req-1".to_owned()),
            event_id: None,
            run_id: Some("run-1".to_owned()),
            agent_id: Some("agent-1".to_owned()),
            occurred_at: Some(1_700_000_000_001),
            cancellation: Some(CancellationSummary {
                reason: CancellationReason::UserAborted,
                descendant_sessions: 2,
                cancelled_streams: 3,
                cascade_duration_ms: 45,
                timed_out: false,
            }),
            upstream_summary: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "done",
                "stopReason": "cancelled",
                "requestId": "req-1",
                "runId": "run-1",
                "agentId": "agent-1",
                "occurredAt": 1_700_000_000_001_u64,
                "cancellation": {
                    "reason": "user_aborted",
                    "descendantSessions": 2,
                    "cancelledStreams": 3,
                    "cascadeDurationMs": 45,
                    "timedOut": false,
                },
            })
        );
    }

    #[test]
    fn done_serializes_upstream_summary_when_present() {
        let event = RunEvent::Done {
            stop_reason: StopReason::ToolUse,
            request_id: None,
            event_id: None,
            run_id: None,
            agent_id: None,
            occurred_at: None,
            cancellation: None,
            upstream_summary: Some(UpstreamStreamSummary {
                stop_reason: StopReason::ToolUse,
                text_delta_count: 4,
                reasoning_delta_count: 0,
                tool_call_delta_count: 2,
                model_id: Some("gpt-5".to_owned()),
                provider_id: None,
                saw_done: true,
                saw_error: false,
                stalled: false,
                openai_service_tier: Some("flex".to_owned()),
            }),
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "done",
                "stopReason": "tool_use",
                "upstreamSummary": {
                    "stopReason": "tool_use",
                    "textDeltaCount": 4,
                    "reasoningDeltaCount": 0,
                    "toolCallDeltaCount": 2,
                    "modelId": "gpt-5",
                    "sawDone": true,
                    "sawError": false,
                    "stalled": false,
                    "openaiServiceTier": "flex",
                },
            })
        );
    }

    #[test]
    fn error_serializes_code_message_and_technical_detail() {
        let event = RunEvent::Error {
            code: "TOOL_ERROR".to_owned(),
            message: "tool failed".to_owned(),
            technical_detail: Some("ECONNRESET".to_owned()),
            request_id: Some("req-1".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
            upstream_summary: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "error",
                "code": "TOOL_ERROR",
                "message": "tool failed",
                "technicalDetail": "ECONNRESET",
                "requestId": "req-1",
            })
        );
    }

    // -- 交互（审批 / 提问） ---------------------------------------------------

    #[test]
    fn permission_asked_serializes_permission_request_base_fields() {
        let event = RunEvent::PermissionAsked {
            request_id: "perm-1".to_owned(),
            tool_name: "bash".to_owned(),
            scope: "bash:ls -la".to_owned(),
            reason: "list files".to_owned(),
            risk_level: PermissionRiskLevel::Medium,
            preview_action: Some("run ls".to_owned()),
            code_preview: None,
            always: Some(vec!["ls *".to_owned()]),
            always_groups: Some(vec![PermissionAlwaysGroup {
                statement: "ls -la".to_owned(),
                partial: "ls -la".to_owned(),
                base: "ls *".to_owned(),
            }]),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "permission_asked",
                "requestId": "perm-1",
                "toolName": "bash",
                "scope": "bash:ls -la",
                "reason": "list files",
                "riskLevel": "medium",
                "previewAction": "run ls",
                "always": ["ls *"],
                "alwaysGroups": [
                    { "statement": "ls -la", "partial": "ls -la", "base": "ls *" },
                ],
            })
        );
    }

    #[test]
    fn permission_replied_serializes_decision_as_snake_case() {
        let event = RunEvent::PermissionReplied {
            request_id: "perm-1".to_owned(),
            decision: PermissionDecision::Session,
            feedback: Some("ok".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "permission_replied",
                "requestId": "perm-1",
                "decision": "session",
                "feedback": "ok",
            })
        );
    }

    #[test]
    fn question_asked_serializes_request_id_tool_and_title() {
        let event = RunEvent::QuestionAsked {
            request_id: "q-1".to_owned(),
            tool_name: "ask_user".to_owned(),
            title: "which env?".to_owned(),
            event_id: Some("evt-1".to_owned()),
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "question_asked",
                "requestId": "q-1",
                "toolName": "ask_user",
                "title": "which env?",
                "eventId": "evt-1",
            })
        );
    }

    #[test]
    fn question_replied_serializes_status() {
        let event = RunEvent::QuestionReplied {
            request_id: "q-1".to_owned(),
            status: QuestionReplyStatus::Dismissed,
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "question_replied",
                "requestId": "q-1",
                "status": "dismissed",
            })
        );
    }

    // -- 任务 / 会话拓扑 -------------------------------------------------------

    #[test]
    fn task_update_serializes_full_shape() {
        let mut metadata = BTreeMap::new();
        metadata.insert(
            "parentToolCallId".to_owned(),
            serde_json::json!("call-9"),
        );
        let event = RunEvent::TaskUpdate {
            task_id: "task-1".to_owned(),
            label: "write tests".to_owned(),
            status: TaskUpdateStatus::InProgress,
            assigned_agent: Some("hephaestus".to_owned()),
            category: Some("testing".to_owned()),
            requested_skills: Some(vec!["tdd".to_owned()]),
            result: None,
            error_message: None,
            reason: Some("delegated".to_owned()),
            timeout_source: Some(TaskTimeoutSource::FirstResponse),
            session_id: Some("sess-1".to_owned()),
            parent_task_id: Some("task-0".to_owned()),
            parent_session_id: Some("sess-0".to_owned()),
            metadata: Some(metadata),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "task_update",
                "taskId": "task-1",
                "label": "write tests",
                "status": "in_progress",
                "assignedAgent": "hephaestus",
                "category": "testing",
                "requestedSkills": ["tdd"],
                "reason": "delegated",
                "timeoutSource": "first_response",
                "sessionId": "sess-1",
                "parentTaskId": "task-0",
                "parentSessionId": "sess-0",
                "metadata": { "parentToolCallId": "call-9" },
            })
        );
    }

    #[test]
    fn session_child_serializes_parent_linkage() {
        let event = RunEvent::SessionChild {
            session_id: "sess-2".to_owned(),
            parent_session_id: "sess-1".to_owned(),
            title: Some("child".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "session_child",
                "sessionId": "sess-2",
                "parentSessionId": "sess-1",
                "title": "child",
            })
        );
    }

    // -- 上下文压缩 ------------------------------------------------------------

    #[test]
    fn compaction_serializes_phase_cause_and_token_estimate() {
        let event = RunEvent::Compaction {
            summary: "folded 12 messages".to_owned(),
            trigger: CompactionTrigger::Automatic,
            phase: Some(CompactionPhase::Completed),
            cause: Some(CompactionCause::ProactiveNearOverflow),
            strategy: Some(CompactionStrategy::RuntimeReplace),
            compacted_messages: Some(12),
            represented_messages: Some(30),
            history_token_estimate: Some(CompactionTokenEstimate {
                before: 100_000,
                after: 40_000,
            }),
            attempt_id: Some("attempt-1".to_owned()),
            failure_reason: None,
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "compaction",
                "summary": "folded 12 messages",
                "trigger": "automatic",
                "phase": "completed",
                "cause": "proactive_near_overflow",
                "strategy": "runtime_replace",
                "compactedMessages": 12,
                "representedMessages": 30,
                "historyTokenEstimate": { "before": 100_000, "after": 40_000 },
                "attemptId": "attempt-1",
            })
        );
    }

    #[test]
    fn compaction_failure_reason_uses_the_gateway_vocabulary() {
        let event = RunEvent::Compaction {
            summary: String::new(),
            trigger: CompactionTrigger::Manual,
            phase: Some(CompactionPhase::Failed),
            cause: None,
            strategy: None,
            compacted_messages: None,
            represented_messages: None,
            history_token_estimate: None,
            attempt_id: None,
            failure_reason: Some(CompactionFailureReason::PromptTooLong),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "compaction",
                "summary": "",
                "trigger": "manual",
                "phase": "failed",
                "failureReason": "prompt_too_long",
            })
        );
    }

    // -- 审计 / 终端 -----------------------------------------------------------

    #[test]
    fn audit_ref_serializes_audit_log_id() {
        let event = RunEvent::AuditRef {
            audit_log_id: "audit-1".to_owned(),
            tool_name: Some("bash".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "audit_ref",
                "auditLogId": "audit-1",
                "toolName": "bash",
            })
        );
    }

    #[test]
    fn terminal_started_serializes_full_shape() {
        let event = RunEvent::TerminalStarted {
            terminal_id: "term-1".to_owned(),
            session_id: "sess-1".to_owned(),
            tool_name: "bash".to_owned(),
            kind: SessionTerminalKind::Background,
            command: "cargo test".to_owned(),
            description: Some("run tests".to_owned()),
            cwd: "/repo".to_owned(),
            started_at_ms: 1_700_000_000_000,
            client_request_id: Some("req-1".to_owned()),
            tool_call_id: Some("call-1".to_owned()),
            source: Some(TerminalSource::User),
            persistent: Some(true),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "terminal_started",
                "terminalId": "term-1",
                "sessionId": "sess-1",
                "toolName": "bash",
                "kind": "background",
                "command": "cargo test",
                "description": "run tests",
                "cwd": "/repo",
                "startedAtMs": 1_700_000_000_000_u64,
                "clientRequestId": "req-1",
                "toolCallId": "call-1",
                "source": "user",
                "persistent": true,
            })
        );
    }

    #[test]
    fn terminal_output_serializes_incremental_data_and_tail() {
        let event = RunEvent::TerminalOutput {
            terminal_id: "term-1".to_owned(),
            seq: Some(42),
            data: Some("line\n".to_owned()),
            output_tail: "line\n".to_owned(),
            output_bytes_total: 5,
            occurred_at: None,
            event_id: None,
            run_id: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "terminal_output",
                "terminalId": "term-1",
                "seq": 42,
                "data": "line\n",
                "outputTail": "line\n",
                "outputBytesTotal": 5,
            })
        );
    }

    #[test]
    fn terminal_exited_serializes_status_and_exit_code() {
        let event = RunEvent::TerminalExited {
            terminal_id: "term-1".to_owned(),
            status: SessionTerminalStatus::TmuxKilled,
            exit_code: Some(0),
            ended_at_ms: 1_700_000_000_500,
            occurred_at: None,
            event_id: None,
            run_id: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "terminal_exited",
                "terminalId": "term-1",
                "status": "tmux-killed",
                "exitCode": 0,
                "endedAtMs": 1_700_000_000_500_u64,
            })
        );
    }

    /// `tmux-spawned` / `tmux-killed` 用的是**连字符**，不是 snake_case。
    #[test]
    fn tmux_terminal_statuses_use_hyphenated_wire_values() {
        for (status, wire) in [
            (SessionTerminalStatus::TmuxSpawned, "tmux-spawned"),
            (SessionTerminalStatus::TmuxKilled, "tmux-killed"),
            (SessionTerminalStatus::SpawnError, "spawn_error"),
            (SessionTerminalStatus::Stale, "stale"),
        ] {
            let event = RunEvent::TerminalExited {
                terminal_id: "t".to_owned(),
                status,
                exit_code: None,
                ended_at_ms: 0,
                occurred_at: None,
                event_id: None,
                run_id: None,
            };
            let json = serde_json::to_value(&event).expect("serializes");
            assert_eq!(json["status"], wire, "status={status:?}");
        }
    }

    // -- 运行途中插入的用户消息 --------------------------------------------------

    #[test]
    fn user_message_serializes_message_id_text_and_queue_item() {
        let event = RunEvent::UserMessage {
            message_id: "msg-1".to_owned(),
            text: "also do X".to_owned(),
            queue_item_id: Some("queue-1".to_owned()),
            event_id: None,
            run_id: None,
            occurred_at: None,
        };
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "user_message",
                "messageId": "msg-1",
                "text": "also do X",
                "queueItemId": "queue-1",
            })
        );
    }

    /// `type_name` 必须与序列化出的 `type` 一致 —— 两处漂移会让日志与实际发出的不符。
    ///
    /// 这个测试同时是「25 个变体都有 type_name 分支」的编译期证明：漏一个分支
    /// `type_name` 的 `match` 就编译不过。
    #[test]
    fn type_name_matches_the_serialized_discriminator() {
        let events = [
            RunEvent::text_delta("x"),
            RunEvent::ToolResult {
                tool_call_id: "c".to_owned(),
                tool_name: "t".to_owned(),
                output: serde_json::Value::Null,
                is_error: true,
                reason: Some("boom".to_owned()),
            },
            RunEvent::Usage {
                input_tokens: 1,
                output_tokens: 2,
                total_tokens: 3,
                round: 1,
            },
            RunEvent::ThinkingStart {
                item_id: None,
                output_index: None,
                summary_index: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::ThinkingDelta {
                delta: "d".to_owned(),
                item_id: None,
                output_index: None,
                summary_index: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
                merged_count: None,
                round: None,
            },
            RunEvent::ThinkingEnd {
                item_id: None,
                output_index: None,
                summary_index: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
                provider_metadata: None,
            },
            RunEvent::ToolCallDelta {
                tool_call_id: "c".to_owned(),
                tool_name: "t".to_owned(),
                input_delta: "{}".to_owned(),
                request_id: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
                merged_count: None,
                provider_metadata: None,
            },
            RunEvent::ToolSearch {
                status: ToolSearchStatus::Completed,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::ToolProgress {
                tool_call_id: "c".to_owned(),
                tool_name: "t".to_owned(),
                sub_tools: Vec::new(),
                completed_count: 0,
                total_count: 0,
                client_request_id: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::UpstreamRoute {
                model_id: "m".to_owned(),
                provider_id: None,
                request_id: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::RunAccepted {
                request_id: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::Done {
                stop_reason: StopReason::EndTurn,
                request_id: None,
                event_id: None,
                run_id: None,
                agent_id: None,
                occurred_at: None,
                cancellation: None,
                upstream_summary: None,
            },
            RunEvent::Error {
                code: "E".to_owned(),
                message: "m".to_owned(),
                technical_detail: None,
                request_id: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
                upstream_summary: None,
            },
            RunEvent::PermissionAsked {
                request_id: "p".to_owned(),
                tool_name: "t".to_owned(),
                scope: "s".to_owned(),
                reason: "r".to_owned(),
                risk_level: PermissionRiskLevel::Low,
                preview_action: None,
                code_preview: None,
                always: None,
                always_groups: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::PermissionReplied {
                request_id: "p".to_owned(),
                decision: PermissionDecision::Once,
                feedback: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::QuestionAsked {
                request_id: "q".to_owned(),
                tool_name: "t".to_owned(),
                title: "t".to_owned(),
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::QuestionReplied {
                request_id: "q".to_owned(),
                status: QuestionReplyStatus::Answered,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::TaskUpdate {
                task_id: "t".to_owned(),
                label: "l".to_owned(),
                status: TaskUpdateStatus::Pending,
                assigned_agent: None,
                category: None,
                requested_skills: None,
                result: None,
                error_message: None,
                reason: None,
                timeout_source: None,
                session_id: None,
                parent_task_id: None,
                parent_session_id: None,
                metadata: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::SessionChild {
                session_id: "s".to_owned(),
                parent_session_id: "p".to_owned(),
                title: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::Compaction {
                summary: String::new(),
                trigger: CompactionTrigger::Manual,
                phase: None,
                cause: None,
                strategy: None,
                compacted_messages: None,
                represented_messages: None,
                history_token_estimate: None,
                attempt_id: None,
                failure_reason: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::AuditRef {
                audit_log_id: "a".to_owned(),
                tool_name: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::TerminalStarted {
                terminal_id: "t".to_owned(),
                session_id: "s".to_owned(),
                tool_name: "t".to_owned(),
                kind: SessionTerminalKind::Foreground,
                command: "c".to_owned(),
                description: None,
                cwd: "/".to_owned(),
                started_at_ms: 0,
                client_request_id: None,
                tool_call_id: None,
                source: None,
                persistent: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
            RunEvent::TerminalOutput {
                terminal_id: "t".to_owned(),
                seq: None,
                data: None,
                output_tail: String::new(),
                output_bytes_total: 0,
                occurred_at: None,
                event_id: None,
                run_id: None,
            },
            RunEvent::TerminalExited {
                terminal_id: "t".to_owned(),
                status: SessionTerminalStatus::Exited,
                exit_code: None,
                ended_at_ms: 0,
                occurred_at: None,
                event_id: None,
                run_id: None,
            },
            RunEvent::UserMessage {
                message_id: "m".to_owned(),
                text: "t".to_owned(),
                queue_item_id: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
            },
        ];

        // 25 个变体一个不多一个不少 —— 少写一个就说明有新类型没被覆盖。
        assert_eq!(events.len(), 25, "25 个 type 判别值必须全部出现");

        let mut seen = Vec::new();
        for event in &events {
            let json = serde_json::to_value(event).expect("serializes");
            assert_eq!(json["type"], event.type_name(), "event={event:?}");
            seen.push(event.type_name());
        }
        seen.sort_unstable();
        seen.dedup();
        assert_eq!(seen.len(), 25, "25 个 type_name 必须互不相同: {seen:?}");
    }
}
