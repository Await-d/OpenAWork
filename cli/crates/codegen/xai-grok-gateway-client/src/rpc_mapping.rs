//! ACP **RPC 级**事件 → 网关 [`RunEvent`] 的映射。
//!
//! [`crate::acp_mapping`] 只看得见 `acp::SessionUpdate`，因此 25 个网关事件里有 6 类
//! **永远不可能**由它产出 —— 它们在 ACP 里根本不是 `SessionUpdate`，而是独立的
//! JSON-RPC 调用（agent→client 的反向请求 / client→agent 的工具面调用）。本模块补上
//! 这一层。
//!
//! # 逐类型结论（含证据）
//!
//! | 网关 `type` | ACP 来源 | 结论 |
//! |---|---|---|
//! | `question_asked` | `x.ai/ask_user_question` ext 请求（`acp::ExtRequest`） | **映射**（[`question_asked`]） |
//! | `question_replied` | 同一 ext 调用的应答（`acp::ExtResponse`） | **映射**（[`question_replied`]） |
//! | `terminal_output` | `terminal/output` 的应答（`acp::TerminalOutputResponse`） | **映射**（[`terminal_output`]） |
//! | `terminal_exited` | `terminal/wait_for_exit` 的应答（`acp::WaitForTerminalExitResponse`） | **映射**（[`terminal_exited`]） |
//! | `permission_asked` | `session/request_permission`（`acp::RequestPermissionRequest`） | **不映射**，见下 |
//! | `permission_replied` | 同一 RPC 的应答（`acp::RequestPermissionResponse`） | **不映射**，见下 |
//! | `terminal_started` | `terminal/create`（`acp::CreateTerminalRequest`） | **不映射**，见下 |
//!
//! ## 为什么 `permission_asked` 不映射
//!
//! 网关的 `PermissionRequestBase` 有五个**必填**字段
//! （`packages/shared/src/index.ts:1202-1207`）：`requestId` / `toolName` / `scope` /
//! `reason` / `riskLevel`。而 ACP 的 `RequestPermissionRequest`
//! （`agent-client-protocol-schema-0.11.4/src/client.rs:541-555`）只有
//! `sessionId` / `toolCall` / `options` / `_meta` 四个字段 —— 五个必填字段里**四个没有来源**：
//!
//! - `scope` 是**权限匹配键**（`bash:ls -la` / `run_code:<代码前缀>`），由网关的
//!   per-tool 派生器从 `rawInput` 现算（`services/agent-gateway/src/permission/tool-permission-derivers.ts:12,59-61`）。
//!   ACP 侧不传，`ToolCallUpdateFields`（`tool_call.rs:211-233`）里也没有等价字段。
//! - `reason`、`riskLevel` 同理：`riskLevel` 是逐工具的安全分级，编一个默认值会让
//!   高风险审批在 Web 上显示成低风险 —— 这是**安全相关**的错误信息，不是展示瑕疵。
//! - `requestId`：`RequestPermissionRequest` 没有请求 id 字段（JSON-RPC 的 `id` 在信封上，
//!   不在 params 里）。CLI 自己的待办登记表也因此改用 `tool_call_id` 当键
//!   （`xai-grok-shell/src/session/pending_interaction.rs:20-21`）。
//!
//! 能编的只有 `toolName`（拿 `toolCall.title`）和 `requestId`（拿 `tool_call_id`），
//! 剩下三个必填字段只能瞎填。这正是前两轮「`UsageUpdate` 硬映射成 `usage`」那类错误的
//! 形状：字段都在，语义对不上，错得很安静。所以不发。
//!
//! ## 为什么 `permission_replied` 不映射
//!
//! 三道坎，每一道单独就足够否决：
//!
//! 1. **没有关联 id**。`RequestPermissionResponse` 只有 `outcome` + `_meta`
//!    （`client.rs:667-678`），连 `tool_call_id` 都没有；要拿到 `requestId` 必须把
//!    请求与应答配对，纯函数做不到无状态。
//! 2. **`allow_always` 无法落到 `session` 还是 `permanent`**。ACP 的
//!    `PermissionOptionKind`（`client.rs:651-660`）只有 `allow_once` / `allow_always` /
//!    `reject_once` / `reject_always` 四种；网关的 `PermissionDecision` 却把「记住」拆成
//!    `session`（本会话）与 `permanent`（永久）两档。CLI 的 `allow-edits-session`
//!    与 `always-allow` 都是 `AllowAlways`（`xai-grok-workspace/src/permission/prompter.rs:20,335-345,381-395`），
//!    在 ACP 语义里长得一模一样 —— 猜一个就会把「仅本会话」显示成「永久允许」。
//! 3. **`cancelled` 没有对应词**。`RequestPermissionOutcome::Cancelled` 表示「用户没答就被取消」，
//!    网关的四值词表里没有这一档。
//!
//! 而且 `permission_asked` 既然发不出去，单独发 `permission_replied` 只会让时间线上出现
//! 一条没有对应提问的答复（网关按 `permission_asked:<requestId>` 登记待办，
//! `services/agent-gateway/src/session/notification-store.ts:372`）。
//!
//! ## 为什么 `terminal_started` 不映射
//!
//! 网关要求 `terminalId` / `sessionId` / `toolName` / `kind` / `command` / `cwd` /
//! `startedAtMs` 全部必填（`packages/shared/src/index.ts:1788-1799`）。CLI **确实**会发
//! `terminal/create`（`xai-grok-shell-terminal/src/acp_terminal.rs:26-41`），但那条 RPC 上：
//!
//! - `toolName`、`kind`（`foreground` / `background` / `tmux`）、`toolCallId` **完全没有字段**。
//!   它们只存在于 CLI 调用侧的 `TerminalRunRequest`（`xai-grok-shell-terminal/src/runner.rs:16-30`：
//!   `tool_call_id` / `stream`），而那个类型**不在线协议上**，本 crate 也依赖不到。
//! - `cwd` 在 ACP 里是 `Option<PathBuf>`（`client.rs:979`），网关侧却是必填 `string`。
//! - `terminalId` 不在请求里，而在应答 `CreateTerminalResponse.terminal_id`（`client.rs:1065`）。
//!
//! 也就是说：即便把请求与应答配对，仍有三个必填字段只能编。真要映射，调用方必须额外把
//! 「工具名 / 终端种类」作为参数传进来 —— 那是接线层（`xai-grok-shell`）的决定，
//! 不是本模块能替它拍的。本模块先不发，把结论留在这里。
//!
//! # 已映射项的假设
//!
//! 纯函数、无跨调用状态；每个 `Option` 的 `None` 分支都在下面各自的文档里写清了理由。
//! 与 [`crate::acp_mapping`] 一致：`event_id` / `run_id` / `occurred_at` 一律留空，
//! 由网关的 external-events 入口按 `meta.seq` 自行落库（`services/agent-gateway/src/routes/external-events.ts:235-262`）。

use agent_client_protocol as acp;

use crate::run_event::{QuestionReplyStatus, RunEvent, SessionTerminalStatus};

/// `ask_user_question` 的 ext 方法名。
///
/// 权威来源：`xai-grok-shell/src/session/acp_session_impl/spawn.rs:2331`（发送侧）与
/// `xai-grok-shell/src/leader/server.rs:513`（路由侧）。
pub const ASK_USER_QUESTION_METHOD: &str = "x.ai/ask_user_question";

/// `ask_user_question` 的工具名。
///
/// ACP 的 ext 请求里没有工具名字段，但这个 RPC 与工具是一一对应的：
/// `xai-grok-tools/src/tool_taxonomy.rs:141` 把 `ask_user_question` 登记为工具名，
/// 而 `spawn.rs:2331` 就是那个工具的阻塞通道。用它而不是编一个占位名 ——
/// Web 端按 `toolName` 分组渲染，占位名会让所有提问挤成一组。
pub const ASK_USER_QUESTION_TOOL_NAME: &str = "ask_user_question";

/// `x.ai/ask_user_question` 请求体的**最小**镜像。
///
/// 权威类型是 `xai-grok-tools/src/implementations/grok_build/ask_user_question/types.rs:51-58`
/// 的 `AskUserQuestionExtRequest`（`sessionId` / `toolCallId` / `questions` / `mode`，camelCase）。
/// 这里只反序列化本模块真正要用的两个字段 —— 其余字段 serde 默认忽略，
/// 因此上游增字段不会打断映射（漂移面被压到最小）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AskUserQuestionPayload {
    tool_call_id: String,
    #[serde(default)]
    questions: Vec<QuestionPayload>,
}

/// 单个问题：只取人类可读的那句问句（`types.rs` 里 `Question.question`）。
#[derive(Debug, serde::Deserialize)]
struct QuestionPayload {
    question: String,
}

/// 解析 `x.ai/ask_user_question` 的请求体；方法名不匹配或解析失败都返回 `None`。
fn ask_user_question_payload(request: &acp::ExtRequest) -> Option<AskUserQuestionPayload> {
    if request.method.as_ref() != ASK_USER_QUESTION_METHOD {
        tracing::trace!(
            method = %request.method,
            "acp ext request is not a user question; not mirrored"
        );
        return None;
    }

    match serde_json::from_str(request.params.get()) {
        Ok(payload) => Some(payload),
        Err(error) => {
            // 解析失败是**协议漂移**的信号（上游改了字段名），不是正常分支。
            // 记 debug 而不是 trace：这种静默丢事件必须能在日志里查到。
            tracing::debug!(
                %error,
                "failed to parse x.ai/ask_user_question payload; not mirrored"
            );
            None
        }
    }
}

/// `x.ai/ask_user_question` 请求 → `question_asked`。
///
/// **假设 1（`requestId`）**：ACP 的 ext 请求没有请求 id，这里用 `toolCallId` 当
/// `requestId`。依据是 CLI 自己的待办登记表就用它当键
/// （`xai-grok-shell/src/session/pending_interaction.rs:20-21`：「keyed by `tool_call_id`
/// (stable, lives in the transcript, so it survives reconnect)」），并且 `question_replied`
/// 用的也是同一个值 —— 两条事件因此天然配对。
///
/// **假设 2（`title`）**：网关只要一个标题字符串，而 ACP 的请求带的是问题数组。
/// 这里取**第一条**问句的原文。多问题时后几条不会出现在标题里（它们由 `tool_result`
/// 承载完整问答，见 `types.rs` 的 `into_response`），所以这不是信息丢失，只是标题取首条。
///
/// `questions` 为空时返回 `None`：没有任何可展示的标题，发一条空标题的提问只会让
/// 时间线上多一个点不开的卡片。
pub fn question_asked(request: &acp::ExtRequest) -> Option<RunEvent> {
    let payload = ask_user_question_payload(request)?;
    let title = payload.questions.first()?.question.clone();

    Some(RunEvent::QuestionAsked {
        request_id: payload.tool_call_id,
        tool_name: ASK_USER_QUESTION_TOOL_NAME.to_owned(),
        title,
        event_id: None,
        run_id: None,
        occurred_at: None,
    })
}

/// `x.ai/ask_user_question` 的应答 → `question_replied`。
///
/// 应答体是 `AskUserQuestionExtResponse`（`types.rs:107-135`），内部 tag 是 `outcome`：
///
/// | `outcome` | 网关 `status` | 理由 |
/// |---|---|---|
/// | `accepted` | `answered` | 用户填完并提交 |
/// | `cancelled` | `dismissed` | 用户 Esc 关掉，明确「不是错误」 |
/// | `chat_about_this` | `dismissed` | 用户选择聊一聊而不是填表 —— 表单**没被回答** |
/// | `skip_interview` | `dismissed` | 跳过访谈，同上 |
///
/// **假设**：网关只有 `answered` / `dismissed` 两档，后三条都属于「没回答」，
/// 因此统一落 `dismissed`，不额外发明第三档。
///
/// 未知 `outcome` 返回 `None` 并记 trace：ACP 侧将来加路径时宁可少发一条，
/// 也不要把一个不认识的结局猜成「已回答」。
///
/// 需要**请求与应答一起**传入：应答体里没有 `toolCallId`（见 `types.rs:107-135`），
/// 关联 id 只能从请求侧取 —— 与 [`question_asked`] 取的是同一个字段，所以两条事件配得上。
pub fn question_replied(
    request: &acp::ExtRequest,
    response: &acp::ExtResponse,
) -> Option<RunEvent> {
    let payload = ask_user_question_payload(request)?;
    let status = question_reply_status_of(response)?;

    Some(RunEvent::QuestionReplied {
        request_id: payload.tool_call_id,
        status,
        event_id: None,
        run_id: None,
        occurred_at: None,
    })
}

/// 只读应答体里的 `outcome` 判别值，不建模 `answers` / `annotations`。
fn question_reply_status_of(response: &acp::ExtResponse) -> Option<QuestionReplyStatus> {
    let value: serde_json::Value = match serde_json::from_str(response.0.get()) {
        Ok(value) => value,
        Err(error) => {
            tracing::debug!(
                %error,
                "failed to parse ask_user_question response; not mirrored"
            );
            return None;
        }
    };

    match value.get("outcome").and_then(|outcome| outcome.as_str()) {
        Some("accepted") => Some(QuestionReplyStatus::Answered),
        Some("cancelled") | Some("chat_about_this") | Some("skip_interview") => {
            Some(QuestionReplyStatus::Dismissed)
        }
        other => {
            tracing::trace!(
                outcome = ?other,
                "unknown ask_user_question outcome; not mirrored"
            );
            None
        }
    }
}

/// `terminal/output` 的应答 → `terminal_output`。
///
/// **假设 1（`outputTail`）**：ACP 的 `output` 是「客户端保留的输出」，超限时**从头截断**
/// （`client.rs:1146` 的 `output` 字段 + `output_byte_limit` 契约
/// `client.rs:980-989`），语义上就是网关要的 tail。原样透传，不二次裁剪。
///
/// **假设 2（`outputBytesTotal`）**：ACP **没有**累计字节数，只有 `output` 与
/// `truncated`（`client.rs:1144-1148`）。未截断时「保留的字节数」等于「累计字节数」，
/// 所以取 `output.len()`（Rust 的 `String::len` 就是字节数）；**一旦 `truncated == true`
/// 这两个数就不相等**，此时返回 `None` —— 报一个偏小的累计值会让终端的字节计数永久错位，
/// 而这正是「宁可少发一条」要防的错。
///
/// **不发 `data` / `seq`**：ACP 给的是**累积快照**，不是增量。`data` 是可选字段，
/// 而把累积值塞进 `data` 会让消费侧 `previous + data` 变成重复拼接；要算真增量必须跨调用
/// 记状态，纯函数做不到，所以留空（消费侧按 `outputTail` 覆盖即可）。
pub fn terminal_output(
    request: &acp::TerminalOutputRequest,
    response: &acp::TerminalOutputResponse,
) -> Option<RunEvent> {
    if response.truncated {
        tracing::trace!(
            terminal_id = %request.terminal_id.0,
            "acp terminal output is truncated; the cumulative byte count is unknowable, not mirrored"
        );
        return None;
    }

    Some(RunEvent::TerminalOutput {
        terminal_id: request.terminal_id.0.to_string(),
        seq: None,
        data: None,
        output_tail: response.output.clone(),
        output_bytes_total: response.output.len() as u64,
        occurred_at: None,
        event_id: None,
        run_id: None,
    })
}

/// `terminal/wait_for_exit` 的应答 → `terminal_exited`。
///
/// **能映射的只有「有退出码」这一种**：`TerminalExitStatus`
/// （`client.rs:1422-1433`）只有 `exit_code` 与 `signal` 两个字段。有 `exit_code` ⇒ 进程正常
/// 退出 ⇒ `status = exited`，两者都在 ACP 上，是干净映射。
///
/// **没有退出码（只被信号杀掉）时返回 `None`**：网关的 `SessionTerminalStatus` 把「被杀」
/// 拆成 `killed` / `aborted` / `timeout` 三档，而 ACP 只说「被某个信号终止」
/// （`signal: Option<String>`）—— 无法区分是用户杀、父级中止还是 CLI 自己超时后 `kill`
/// （`acp_terminal.rs:63-77` 的超时路径就会 `KillTerminalRequest`）。猜一个会重演
/// 「把还在跑的显示成已结束」那类错误。要补上这一档，调用方需要把它自己的 `timed_out`
/// （`TerminalRunResult.timed_out`，`runner.rs:37`）一起传进来。
///
/// **`ended_at_ms` 由调用方给**：ACP 没有时间戳字段，而本函数保持纯函数（测试要能断言
/// 整个 JSON 对象）。语义是「观察到退出的时刻」，由调用方在收到应答时取当前时间传入。
pub fn terminal_exited(
    request: &acp::WaitForTerminalExitRequest,
    response: &acp::WaitForTerminalExitResponse,
    ended_at_ms: u64,
) -> Option<RunEvent> {
    let Some(exit_code) = response.exit_status.exit_code else {
        tracing::trace!(
            terminal_id = %request.terminal_id.0,
            signal = ?response.exit_status.signal,
            "acp terminal exited without an exit code; killed/aborted/timeout are indistinguishable, not mirrored"
        );
        return None;
    };

    Some(RunEvent::TerminalExited {
        terminal_id: request.terminal_id.0.to_string(),
        status: SessionTerminalStatus::Exited,
        // ACP 的退出码是 `u32`，网关是 `i32`。真实退出码在 0..=255，
        // 越界时宁可不给这个字段，也不做会回绕的 `as` 转换。
        exit_code: i32::try_from(exit_code).ok(),
        ended_at_ms,
        occurred_at: None,
        event_id: None,
        run_id: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    fn ext_request(method: &str, params: serde_json::Value) -> acp::ExtRequest {
        acp::ExtRequest::new(
            method,
            serde_json::value::to_raw_value(&params)
                .expect("params serialize")
                .into(),
        )
    }

    fn ext_response(value: serde_json::Value) -> acp::ExtResponse {
        acp::ExtResponse::new(
            serde_json::value::to_raw_value(&value)
                .expect("response serialize")
                .into(),
        )
    }

    /// 真实线上形状（`spawn.rs:2324-2339` 序列化 `AskUserQuestionExtRequest` 的结果）。
    fn question_request(tool_call_id: &str, questions: serde_json::Value) -> acp::ExtRequest {
        ext_request(
            ASK_USER_QUESTION_METHOD,
            serde_json::json!({
                "sessionId": "sess-1",
                "toolCallId": tool_call_id,
                "questions": questions,
                "mode": "default",
            }),
        )
    }

    // -- question_asked --------------------------------------------------------

    #[test]
    fn question_asked_maps_the_whole_wire_object() {
        let request = question_request(
            "tc-1",
            serde_json::json!([
                {
                    "question": "Which database?",
                    "options": [
                        { "label": "Redis", "description": "In-memory store" },
                        { "label": "Postgres", "description": "Relational" },
                    ],
                    "multi_select": false,
                }
            ]),
        );

        let event = question_asked(&request).expect("mapped");
        assert_eq!(event.type_name(), "question_asked");
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "question_asked",
                "requestId": "tc-1",
                "toolName": "ask_user_question",
                "title": "Which database?",
            })
        );
    }

    #[test]
    fn question_asked_takes_the_first_question_as_the_title() {
        let request = question_request(
            "tc-2",
            serde_json::json!([
                { "question": "first", "options": [] },
                { "question": "second", "options": [] },
            ]),
        );
        let json = serde_json::to_value(question_asked(&request).expect("mapped")).expect("json");
        assert_eq!(json["title"], "first");
    }

    #[test]
    fn question_asked_without_questions_is_not_mirrored() {
        // 没有问句就没有标题；发一条空标题的提问卡片没有意义。
        let request = question_request("tc-3", serde_json::json!([]));
        assert_eq!(question_asked(&request), None);
    }

    #[test]
    fn a_different_ext_method_is_not_a_user_question() {
        // 同一个 `acp::ExtRequest` 类型还承载 `x.ai/exit_plan_mode` 等 ext 方法；
        // 方法名不匹配时必须原样放行，不能把别的 ext 当成提问。
        let request = ext_request(
            "x.ai/exit_plan_mode",
            serde_json::json!({ "sessionId": "s", "toolCallId": "tc-9" }),
        );
        assert_eq!(question_asked(&request), None);
    }

    #[test]
    fn a_malformed_question_payload_is_not_mirrored() {
        // 少了 `toolCallId` 就凑不出 requestId；宁可丢一条，也不要发一条无主的提问。
        let request = ext_request(
            ASK_USER_QUESTION_METHOD,
            serde_json::json!({ "sessionId": "s", "questions": [{ "question": "q" }] }),
        );
        assert_eq!(question_asked(&request), None);
    }

    // -- question_replied ------------------------------------------------------

    #[test]
    fn accepted_answer_maps_to_question_replied_answered() {
        let request = question_request(
            "tc-1",
            serde_json::json!([{ "question": "Which database?", "options": [] }]),
        );
        let response = ext_response(serde_json::json!({
            "outcome": "accepted",
            "answers": { "Which database?": ["Redis"] },
            "annotations": { "Which database?": { "notes": "because" } },
        }));

        let event = question_replied(&request, &response).expect("mapped");
        assert_eq!(event.type_name(), "question_replied");
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "question_replied",
                "requestId": "tc-1",
                "status": "answered",
            })
        );
    }

    #[test]
    fn the_three_non_answer_outcomes_all_map_to_dismissed() {
        let request = question_request(
            "tc-4",
            serde_json::json!([{ "question": "q", "options": [] }]),
        );

        for outcome in ["cancelled", "chat_about_this", "skip_interview"] {
            let response = ext_response(serde_json::json!({ "outcome": outcome }));
            let event = question_replied(&request, &response)
                .unwrap_or_else(|| panic!("{outcome} should be mapped as dismissed"));
            assert_eq!(
                serde_json::to_value(&event).expect("serializes"),
                serde_json::json!({
                    "type": "question_replied",
                    "requestId": "tc-4",
                    "status": "dismissed",
                }),
                "outcome={outcome}"
            );
        }
    }

    #[test]
    fn an_unknown_question_outcome_is_not_mirrored() {
        // 上游加了新的用户路径时，不能猜成「已回答」。
        let request = question_request(
            "tc-5",
            serde_json::json!([{ "question": "q", "options": [] }]),
        );
        let response = ext_response(serde_json::json!({ "outcome": "deferred_to_next_turn" }));
        assert_eq!(question_replied(&request, &response), None);
    }

    #[test]
    fn question_asked_and_replied_share_the_same_request_id() {
        // 两条事件必须配对：网关按 `question_asked:<requestId>` 登记待办，
        // 答复对不上 id 就收不了口。
        let request = question_request(
            "tc-6",
            serde_json::json!([{ "question": "q", "options": [] }]),
        );
        let response = ext_response(serde_json::json!({ "outcome": "cancelled" }));

        let asked = serde_json::to_value(question_asked(&request).expect("asked")).expect("json");
        let replied =
            serde_json::to_value(question_replied(&request, &response).expect("replied"))
                .expect("json");
        assert_eq!(asked["requestId"], replied["requestId"]);
    }

    // -- terminal_output -------------------------------------------------------

    #[test]
    fn terminal_output_maps_the_whole_wire_object() {
        let request = acp::TerminalOutputRequest::new("sess-1", "term-1");
        let response = acp::TerminalOutputResponse::new("hello\n", false);

        let event = terminal_output(&request, &response).expect("mapped");
        assert_eq!(event.type_name(), "terminal_output");
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "terminal_output",
                "terminalId": "term-1",
                "outputTail": "hello\n",
                "outputBytesTotal": 6,
            })
        );
    }

    #[test]
    fn truncated_terminal_output_is_not_mirrored() {
        // 截断后 `output` 只是保留窗口，累计字节数无从得知；
        // 报一个偏小的 outputBytesTotal 会让终端的字节计数永久错位。
        let request = acp::TerminalOutputRequest::new("sess-1", "term-1");
        let response = acp::TerminalOutputResponse::new("tail only", true);
        assert_eq!(terminal_output(&request, &response), None);
    }

    #[test]
    fn terminal_output_byte_total_counts_bytes_not_chars() {
        let request = acp::TerminalOutputRequest::new("sess-1", "term-1");
        // 3 个汉字 = 9 字节；按 chars 计数会算成 3。
        let response = acp::TerminalOutputResponse::new("构建完", false);
        let json = serde_json::to_value(terminal_output(&request, &response).expect("mapped"))
            .expect("json");
        assert_eq!(json["outputBytesTotal"], 9);
    }

    // -- terminal_exited -------------------------------------------------------

    #[test]
    fn terminal_exited_maps_the_whole_wire_object() {
        let request = acp::WaitForTerminalExitRequest::new("sess-1", "term-1");
        let response =
            acp::WaitForTerminalExitResponse::new(acp::TerminalExitStatus::new().exit_code(0u32));

        let event = terminal_exited(&request, &response, 1_700_000_000_000).expect("mapped");
        assert_eq!(event.type_name(), "terminal_exited");
        assert_eq!(
            serde_json::to_value(&event).expect("serializes"),
            serde_json::json!({
                "type": "terminal_exited",
                "terminalId": "term-1",
                "status": "exited",
                "exitCode": 0,
                "endedAtMs": 1_700_000_000_000_u64,
            })
        );
    }

    #[test]
    fn a_non_zero_exit_code_is_carried_through() {
        let request = acp::WaitForTerminalExitRequest::new("sess-1", "term-1");
        let response =
            acp::WaitForTerminalExitResponse::new(acp::TerminalExitStatus::new().exit_code(2u32));
        let json = serde_json::to_value(terminal_exited(&request, &response, 1).expect("mapped"))
            .expect("json");
        assert_eq!(json["exitCode"], 2);
        assert_eq!(json["status"], "exited");
    }

    #[test]
    fn signal_only_exit_is_not_mirrored() {
        // 只被信号杀掉时，ACP 分不清 killed / aborted / timeout —— 三档词表缺证据。
        let request = acp::WaitForTerminalExitRequest::new("sess-1", "term-1");
        let response = acp::WaitForTerminalExitResponse::new(
            acp::TerminalExitStatus::new().signal("SIGKILL"),
        );
        assert_eq!(terminal_exited(&request, &response, 1), None);
    }

    // -- 明确不映射：用「ACP 线协议里确实没有这些字段」当断言 ------------------
    //
    // 这些不是「假装测一下」：它们把「为什么不映射」钉在**可执行的事实**上。
    // 上游哪天补了字段，这些用例会红，提醒重新评估映射 —— 而不是让一条
    // 早已过时的注释继续骗人。

    fn object_keys(value: &serde_json::Value) -> Vec<String> {
        let mut keys: Vec<String> = value
            .as_object()
            .expect("serialized as a JSON object")
            .keys()
            .cloned()
            .collect();
        keys.sort();
        keys
    }

    #[test]
    fn request_permission_carries_none_of_the_fields_permission_asked_requires() {
        let mut fields = acp::ToolCallUpdateFields::new();
        fields.title = Some("Run ls -la".to_owned());
        fields.raw_input = Some(serde_json::json!({ "command": "ls -la" }));
        let request = acp::RequestPermissionRequest::new(
            "sess-1",
            acp::ToolCallUpdate::new("call-1", fields),
            vec![acp::PermissionOption::new(
                "allow-once",
                "Yes",
                acp::PermissionOptionKind::AllowOnce,
            )],
        );

        let keys = object_keys(&serde_json::to_value(&request).expect("serializes"));
        assert_eq!(
            keys,
            vec![
                "options".to_owned(),
                "sessionId".to_owned(),
                "toolCall".to_owned()
            ],
            "permission_asked 需要 requestId/scope/reason/riskLevel，\
             而 session/request_permission 的线协议里一个都没有"
        );
    }

    #[test]
    fn permission_option_kinds_cannot_split_session_from_permanent() {
        // 网关把「记住」拆成 session / permanent 两档，ACP 只有 allow_always 一档。
        let kinds = [
            acp::PermissionOptionKind::AllowOnce,
            acp::PermissionOptionKind::AllowAlways,
            acp::PermissionOptionKind::RejectOnce,
            acp::PermissionOptionKind::RejectAlways,
        ]
        .map(|kind| serde_json::to_value(kind).expect("serializes"));

        assert_eq!(
            kinds,
            [
                serde_json::json!("allow_once"),
                serde_json::json!("allow_always"),
                serde_json::json!("reject_once"),
                serde_json::json!("reject_always"),
            ],
            "ACP 的词表里没有 session / permanent 之分，\
             `allow-edits-session` 与 `always-allow` 都是 allow_always"
        );
    }

    #[test]
    fn a_permission_response_carries_no_correlation_id() {
        // 应答里只有 outcome；要拿到 requestId 必须把请求与应答配对，
        // 纯函数做不到无状态 —— 这是 permission_replied 不映射的第一道坎。
        let response = acp::RequestPermissionResponse::new(
            acp::RequestPermissionOutcome::Selected(acp::SelectedPermissionOutcome::new(
                "allow-edits-session",
            )),
        );

        let json = serde_json::to_value(&response).expect("serializes");
        assert_eq!(
            json,
            serde_json::json!({
                "outcome": { "outcome": "selected", "optionId": "allow-edits-session" },
            }),
            "应答体里没有 toolCallId / requestId，也没有 session 与 permanent 的区分"
        );
    }

    #[test]
    fn create_terminal_carries_none_of_the_fields_terminal_started_requires() {
        let request = acp::CreateTerminalRequest::new("sess-1", "/bin/bash -lc 'cargo test'")
            .args(vec!["--lib".to_owned()])
            .cwd(Some(std::path::PathBuf::from("/workspace")));

        let keys = object_keys(&serde_json::to_value(&request).expect("serializes"));
        assert_eq!(
            keys,
            vec![
                "args".to_owned(),
                "command".to_owned(),
                "cwd".to_owned(),
                "sessionId".to_owned(),
            ],
            "terminal_started 需要 toolName/kind/toolCallId，\
             terminal/create 的线协议里一个都没有"
        );

        // terminalId 只在应答里 —— 映射必须把请求与应答配对。
        let response = acp::CreateTerminalResponse::new("term-1");
        assert_eq!(
            object_keys(&serde_json::to_value(&response).expect("serializes")),
            vec!["terminalId".to_owned()]
        );
    }

    #[test]
    fn create_terminal_cwd_is_optional_on_the_wire_but_required_by_the_gateway() {
        // 网关要求 `cwd: string`（必填），ACP 是 Option —— 缺省时没有可报的值。
        let request = acp::CreateTerminalRequest::new("sess-1", "ls");
        let json = serde_json::to_value(&request).expect("serializes");
        assert!(
            json.get("cwd").is_none(),
            "cwd 缺席时线协议里就没有这个键: {json}"
        );
    }
}
