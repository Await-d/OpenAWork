//! ACP `SessionUpdate` → 网关 [`RunEvent`] 的映射。
//!
//! 契约：`.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md` §6。
//!
//! # 为什么不是穷尽 `match`
//!
//! `acp::SessionUpdate` 是**外部 crate 的枚举**，它的变体会随依赖升级增减，本地无法在
//! 编译期穷尽。所以这里用 `if let` 链：新变体自动落到末尾的 `None`，并打一条 `trace`，
//! 让「没映射」从静默变成可观测。
//!
//! 这与「禁止 `_ =>` 兜底」不冲突 —— 那条规则针对的是**本地枚举**（新增变体必须编译报错），
//! 而外部枚举只能靠日志兜底。真正的防线是 §6.3 的 25 类型清单与映射测试。
//!
//! # 两个入口：1:1 与 1:N
//!
//! [`to_run_event`] 只能产出一条事件，覆盖所有 1:1 的 ACP 变体。
//! [`to_run_events`] 是扇出入口 —— 目前只有 `Plan` 需要（一份计划是 N 个条目，
//! 网关的 `task_update` 是**单个任务**的更新，无法压成一条）。
//!
//! 只调 `to_run_event` 会丢掉计划更新（它返回 `None` 并记 `trace`），
//! 所以接 ACP 时应当调 `to_run_events`。

use agent_client_protocol as acp;

use crate::run_event::{BatchSubToolProgress, BatchSubToolStatus, RunEvent, TaskUpdateStatus};

/// 把一条 ACP 会话更新映射成**单条**网关事件；不映射、或需要扇出的返回 `None`。
///
/// `Plan` 一律返回 `None`（一份计划对应 N 条 `task_update`），请走 [`to_run_events`]。
pub fn to_run_event(update: &acp::SessionUpdate) -> Option<RunEvent> {
    // 助手正文流。只取文本块：图片/音频/资源不是「正文增量」，
    // 附件走 tool_result，不走这里。
    if let acp::SessionUpdate::AgentMessageChunk(chunk) = update {
        return text_of(&chunk.content).map(RunEvent::text_delta);
    }

    // 思考流。ACP 只有一个 `AgentThoughtChunk`，**没有**开始/结束的边界信号，
    // 所以只映射 `thinking_delta`：
    //
    // - 要发 `thinking_start` / `thinking_end` 就得跨调用记状态（「这是本轮第一个
    //   思考块」「上一个块已经结束」），而本函数是纯函数、无状态；
    // - 靠猜边界（例如「消息块之后的第一个思考块就是 start」）等于**发明**协议里
    //   不存在的事实，一旦上游交错发正文与思考就会多出一堆空的 start/end；
    // - 消费侧对裸 `thinking_delta` 的处理是「没有 start 就隐式开块」，所以少发
    //   start/end 只是少了两条装饰事件，不会丢内容。
    //
    // 需要严格三段式时，应在**有状态**的 ACP 会话循环里按块边界派生，而不是在这里猜。
    if let acp::SessionUpdate::AgentThoughtChunk(chunk) = update {
        return text_of(&chunk.content).map(|delta| RunEvent::ThinkingDelta {
            delta,
            item_id: None,
            output_index: None,
            summary_index: None,
            event_id: None,
            run_id: None,
            occurred_at: None,
            merged_count: None,
            round: None,
        });
    }

    // 工具调用起始（公告）。ACP 的 `ToolCall` 自带完整 `raw_input`，没有增量语义；
    // 把它整段序列化成 `inputDelta` 后，消费侧 `previous + inputDelta` 的结果与直接
    // 用 `raw_input` 完全一致。
    if let acp::SessionUpdate::ToolCall(call) = update {
        return Some(tool_call_delta_of(call));
    }

    // 工具调用更新：终态 → `tool_result`，中间态 → `tool_progress`。
    if let acp::SessionUpdate::ToolCallUpdate(update) = update {
        return tool_call_update_of(update);
    }

    // 计划是 1:N，单条 API 表达不了。显式记一条 trace，避免调用方以为「计划没变化」。
    if let acp::SessionUpdate::Plan(plan) = update {
        tracing::trace!(
            entries = plan.entries.len(),
            "acp plan fans out into per-entry task_update events; use to_run_events"
        );
        return None;
    }

    // 其余变体显式不映射。逐条列在这里是为了让「为什么没发」有据可查：
    //
    // - `UserMessageChunk`：用户消息由网关自己落库并**自己**发一条 `user_message`
    //   run event（`services/agent-gateway/src/routes/stream.ts` 的
    //   `persistStreamUserMessage` + `queueSessionRunEvent`）。CLI 再发一条会让每一轮
    //   用户提问出现两条气泡（两个 id 不同，客户端的精确 id 去重挡不住）。
    // - `AvailableCommandsUpdate` / `CurrentModeUpdate` / `ConfigOptionUpdate` /
    //   `SessionInfoUpdate`：会话元数据，不是「这一轮 run 里发生了什么」。
    // - `UsageUpdate`：**语义不同**。ACP 给的是 `used` / `size`（当前上下文占用），
    //   网关 `usage` chunk 要的是 `inputTokens` / `outputTokens` / `totalTokens`
    //   （本次调用用量）。两者不能互相换算，硬映射会让 Web 端显示错误的成本。
    tracing::trace!(
        update = ?std::mem::discriminant(update),
        "acp session update is not mirrored"
    );
    None
}

/// 把一条 ACP 会话更新映射成**零到多条**网关事件。
///
/// 与 [`to_run_event`] 的唯一区别是 `Plan`：ACP 每次下发**完整**的计划条目列表，
/// 这里逐条转成 `task_update`。接 ACP 时应当用这个入口。
pub fn to_run_events(update: &acp::SessionUpdate) -> Vec<RunEvent> {
    if let acp::SessionUpdate::Plan(plan) = update {
        return plan
            .entries
            .iter()
            .enumerate()
            .filter_map(|(index, entry)| task_update_of(index, entry))
            .collect();
    }

    to_run_event(update).into_iter().collect()
}

/// 内容块 → 文本；非文本块返回 `None`。
fn text_of(block: &acp::ContentBlock) -> Option<String> {
    match block {
        acp::ContentBlock::Text(text) => Some(text.text.clone()),
        other => {
            tracing::trace!(
                block = ?std::mem::discriminant(other),
                "acp content block is not mirrored as a text delta"
            );
            None
        }
    }
}

/// 工具调用公告 → `tool_call_delta`。
///
/// `raw_input` 缺失时 `inputDelta` 给空串：空增量不改变消费侧的累积结果，
/// 但这条事件本身有意义 —— 它告诉界面「模型要调这个工具了」。
fn tool_call_delta_of(call: &acp::ToolCall) -> RunEvent {
    RunEvent::ToolCallDelta {
        // `ToolCallId` 内部是 `Arc<str>`，网关要的是 `String`。
        tool_call_id: call.tool_call_id.0.to_string(),
        tool_name: tool_name_of(&call.title),
        input_delta: call
            .raw_input
            .as_ref()
            .map(|value| value.to_string())
            .unwrap_or_default(),
        request_id: None,
        event_id: None,
        run_id: None,
        occurred_at: None,
        merged_count: None,
        // ACP 没有 provider metadata 的概念；这里留空，不伪造。
        provider_metadata: None,
    }
}

/// 工具调用更新 → 终态 `tool_result` / 中间态 `tool_progress`。
///
/// 缺 `status` 时返回 `None`：ACP 的更新是**增量**的，一条不带 status 的更新
/// （例如只改了 title）无法判断该发哪种事件，猜错会把「正在跑」显示成「已出结果」。
fn tool_call_update_of(update: &acp::ToolCallUpdate) -> Option<RunEvent> {
    match update.fields.status? {
        acp::ToolCallStatus::Completed | acp::ToolCallStatus::Failed => tool_result_of(update),
        acp::ToolCallStatus::Pending => Some(tool_progress_of(update, BatchSubToolStatus::Pending)),
        acp::ToolCallStatus::InProgress => {
            Some(tool_progress_of(update, BatchSubToolStatus::Running))
        }
        // `ToolCallStatus` 是 `#[non_exhaustive]`：ACP 未来可能加状态（如 Cancelled）。
        // 未知状态一律不发 —— 宁可少发一条，也不要把「不知道什么状态」显示成
        // 「已完成」或「正在跑」。这是保守方向的兜底，不是漏判。
        _ => None,
    }
}

/// 中间态工具调用 → `tool_progress`。
///
/// 形状与网关既有的「单条工具实时输出」一致（`routes/single-tool-live-output.ts`）：
/// `subTools` 只有一个元素、`index: 0`、`totalCount: 1`。这样前端的
/// `applyStreamToolProgress` 对单条工具与 batch 走同一份渲染逻辑。
///
/// **假设（已对照 TS 注释）**：`subTools[].partialOutput` 的语义是「仍在增长中的
/// stdout/stderr 快照，仅 running 时存在」。ACP 把工具的中间产出放在
/// `ToolCallUpdateFields.content` 里，这里只取其中的**文本块**拼成快照；
/// diff / terminal 块不是输出文本，跳过而不是序列化成 JSON（否则界面会把一段
/// JSON 当成命令输出显示）。
fn tool_progress_of(update: &acp::ToolCallUpdate, status: BatchSubToolStatus) -> RunEvent {
    let tool_name = tool_name_of(update.fields.title.as_deref().unwrap_or_default());
    let partial_output = update
        .fields
        .content
        .as_ref()
        .and_then(|contents| joined_text(contents));

    RunEvent::ToolProgress {
        tool_call_id: update.tool_call_id.0.to_string(),
        tool_name: tool_name.clone(),
        sub_tools: vec![BatchSubToolProgress {
            index: 0,
            tool: tool_name,
            status,
            output: None,
            partial_output,
            is_error: None,
            duration_ms: None,
        }],
        completed_count: 0,
        total_count: 1,
        client_request_id: None,
        event_id: None,
        run_id: None,
        occurred_at: None,
    }
}

/// 终态工具调用 → `tool_result`；缺字段返回 `None`。
fn tool_result_of(update: &acp::ToolCallUpdate) -> Option<RunEvent> {
    let is_error = match update.fields.status? {
        acp::ToolCallStatus::Completed => false,
        acp::ToolCallStatus::Failed => true,
        // 调用方（`tool_call_update_of`）已经分过流；这里再判一次是为了让本函数
        // 单独看也是正确的，而不是依赖调用顺序。
        _ => return None,
    };

    Some(RunEvent::ToolResult {
        tool_call_id: update.tool_call_id.0.to_string(),
        tool_name: tool_name_of(update.fields.title.as_deref().unwrap_or_default()),
        // 原始输出保持 JSON 原样：网关侧是 `unknown`，不做结构假设。
        output: update
            .fields
            .raw_output
            .clone()
            .unwrap_or(serde_json::Value::Null),
        is_error,
        // ACP 没有独立的错误文案字段；失败原因通常嵌在 raw_output 里，
        // 提取它属于渲染层的事，这里不猜。
        reason: None,
    })
}

/// 计划条目 → `task_update`。
///
/// **假设**：ACP 的 `PlanEntry` 没有 id，而网关的 `task_update` 必须有 `taskId`。
/// 计划每次下发的是**完整**条目列表（协议明确要求「a complete list of all entries」），
/// 因此列表下标是唯一稳定且可复现的身份；用 `plan-<index>` 而不是内容哈希，
/// 因为内容会随状态文案变化（「跑测试」→「跑测试（3/5）」）而导致 id 漂移。
/// 已知边界：若上游重排条目，同一个任务会被当成新任务。
///
/// 状态词表差异：ACP 只有 pending / in_progress / completed，网关还有 failed /
/// cancelled —— 那两个在 ACP 里没有来源，所以这里不会产出，也不伪造。
fn task_update_of(index: usize, entry: &acp::PlanEntry) -> Option<RunEvent> {
    let status = match entry.status {
        acp::PlanEntryStatus::Pending => TaskUpdateStatus::Pending,
        acp::PlanEntryStatus::InProgress => TaskUpdateStatus::InProgress,
        acp::PlanEntryStatus::Completed => TaskUpdateStatus::Done,
        // `PlanEntryStatus` 是 `#[non_exhaustive]`：未知状态跳过这一条，
        // 而不是把它当成 pending（那会让已完成的任务重新亮起来）。
        _ => {
            tracing::trace!(index, "acp plan entry has an unknown status; skipped");
            return None;
        }
    };

    Some(RunEvent::TaskUpdate {
        task_id: format!("plan-{index}"),
        label: entry.content.clone(),
        status,
        // 以下字段 ACP 没有对应来源，全部留空而不是编造：
        // assignedAgent / category / requestedSkills / result / errorMessage /
        // reason / timeoutSource / sessionId / parentTaskId / parentSessionId /
        // metadata。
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
    })
}

/// `title` 是 ACP 里唯一的人类可读工具名；缺失时给占位而不是空串 ——
/// Web 端按 toolName 分组渲染，空串会让所有无名工具挤成一组。
fn tool_name_of(title: &str) -> String {
    if title.is_empty() {
        "unknown_tool".to_owned()
    } else {
        title.to_owned()
    }
}

/// 把一组工具内容里的文本块拼成一段快照；没有任何文本块时返回 `None`。
fn joined_text(contents: &[acp::ToolCallContent]) -> Option<String> {
    let texts: Vec<&str> = contents
        .iter()
        .filter_map(|content| match content {
            acp::ToolCallContent::Content(inner) => match &inner.content {
                acp::ContentBlock::Text(text) => Some(text.text.as_str()),
                _ => None,
            },
            // diff / terminal 块不是「输出文本」，不塞进 partialOutput。
            _ => None,
        })
        .collect();

    if texts.is_empty() {
        None
    } else {
        Some(texts.join("\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_update(text: &str) -> acp::SessionUpdate {
        acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(acp::ContentBlock::Text(
            acp::TextContent::new(text),
        )))
    }

    fn thought_update(text: &str) -> acp::SessionUpdate {
        acp::SessionUpdate::AgentThoughtChunk(acp::ContentChunk::new(acp::ContentBlock::Text(
            acp::TextContent::new(text),
        )))
    }

    fn tool_update(status: acp::ToolCallStatus) -> acp::SessionUpdate {
        let mut fields = acp::ToolCallUpdateFields::new().status(status);
        fields.title = Some("read_file".to_owned());
        fields.raw_output = Some(serde_json::json!({ "bytes": 12 }));
        acp::SessionUpdate::ToolCallUpdate(acp::ToolCallUpdate::new("call-1", fields))
    }

    fn progress_update(status: acp::ToolCallStatus, text: Option<&str>) -> acp::SessionUpdate {
        let mut fields = acp::ToolCallUpdateFields::new().status(status);
        fields.title = Some("read_file".to_owned());
        fields.content = text.map(|text| {
            vec![acp::ToolCallContent::Content(acp::Content::new(
                acp::ContentBlock::Text(acp::TextContent::new(text)),
            ))]
        });
        acp::SessionUpdate::ToolCallUpdate(acp::ToolCallUpdate::new("call-1", fields))
    }

    fn tool_call_announcement(raw_input: Option<serde_json::Value>) -> acp::SessionUpdate {
        let mut call = acp::ToolCall::new("call-1", "read_file");
        call.raw_input = raw_input;
        acp::SessionUpdate::ToolCall(call)
    }

    fn plan_update() -> acp::SessionUpdate {
        acp::SessionUpdate::Plan(acp::Plan::new(vec![
            acp::PlanEntry::new(
                "read the contract",
                acp::PlanEntryPriority::High,
                acp::PlanEntryStatus::Completed,
            ),
            acp::PlanEntry::new(
                "write variants",
                acp::PlanEntryPriority::High,
                acp::PlanEntryStatus::InProgress,
            ),
            acp::PlanEntry::new(
                "run tests",
                acp::PlanEntryPriority::Low,
                acp::PlanEntryStatus::Pending,
            ),
        ]))
    }

    // -- 正文 / 思考 -----------------------------------------------------------

    #[test]
    fn agent_message_chunk_becomes_text_delta() {
        let event = to_run_event(&text_update("hello")).expect("mapped");
        assert_eq!(event, RunEvent::text_delta("hello"));
        assert_eq!(event.type_name(), "text_delta");
    }

    #[test]
    fn non_text_content_is_not_mirrored_as_text() {
        // 图片不是正文增量；把它当文本发会让 Web 时间线出现一条空消息。
        let update = acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(
            acp::ContentBlock::Image(acp::ImageContent::new("", "image/png")),
        ));
        assert_eq!(to_run_event(&update), None);
    }

    #[test]
    fn agent_thought_chunk_becomes_thinking_delta() {
        let event = to_run_event(&thought_update("pondering")).expect("mapped");
        assert_eq!(
            event,
            RunEvent::ThinkingDelta {
                delta: "pondering".to_owned(),
                item_id: None,
                output_index: None,
                summary_index: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
                merged_count: None,
                round: None,
            }
        );
        assert_eq!(event.type_name(), "thinking_delta");
    }

    #[test]
    fn thinking_start_and_end_are_never_emitted_from_a_bare_thought_chunk() {
        // ACP 没有块边界信号；只发 delta，不发明 start/end。
        let events = to_run_events(&thought_update("x"));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].type_name(), "thinking_delta");
    }

    #[test]
    fn non_text_thought_chunk_is_not_mirrored() {
        let update = acp::SessionUpdate::AgentThoughtChunk(acp::ContentChunk::new(
            acp::ContentBlock::Image(acp::ImageContent::new("", "image/png")),
        ));
        assert_eq!(to_run_event(&update), None);
    }

    // -- 工具调用 --------------------------------------------------------------

    #[test]
    fn tool_call_announcement_becomes_tool_call_delta() {
        let event = to_run_event(&tool_call_announcement(Some(
            serde_json::json!({ "path": "a.rs" }),
        )))
        .expect("mapped");
        assert_eq!(
            event,
            RunEvent::ToolCallDelta {
                tool_call_id: "call-1".to_owned(),
                tool_name: "read_file".to_owned(),
                // ACP 一次性给出完整入参，序列化后即「一整帧增量」。
                input_delta: "{\"path\":\"a.rs\"}".to_owned(),
                request_id: None,
                event_id: None,
                run_id: None,
                occurred_at: None,
                merged_count: None,
                provider_metadata: None,
            }
        );
    }

    #[test]
    fn tool_call_without_raw_input_emits_an_empty_delta() {
        // 空增量不改变累积结果，但这条事件本身要发 —— 界面据此知道「要调工具了」。
        let event = to_run_event(&tool_call_announcement(None)).expect("mapped");
        assert!(matches!(
            event,
            RunEvent::ToolCallDelta { ref input_delta, .. } if input_delta.is_empty()
        ));
    }

    #[test]
    fn completed_tool_call_becomes_success_result() {
        let event = to_run_event(&tool_update(acp::ToolCallStatus::Completed)).expect("mapped");
        match event {
            RunEvent::ToolResult {
                tool_call_id,
                tool_name,
                is_error,
                output,
                reason,
            } => {
                assert_eq!(tool_call_id, "call-1");
                assert_eq!(tool_name, "read_file");
                assert!(!is_error);
                assert_eq!(output, serde_json::json!({ "bytes": 12 }));
                assert_eq!(reason, None);
            }
            other => panic!("expected ToolResult, got {other:?}"),
        }
    }

    #[test]
    fn failed_tool_call_becomes_error_result() {
        let event = to_run_event(&tool_update(acp::ToolCallStatus::Failed)).expect("mapped");
        assert!(matches!(event, RunEvent::ToolResult { is_error: true, .. }));
    }

    #[test]
    fn in_flight_tool_call_becomes_tool_progress() {
        // 中间态**不是**结果：硬映射成 tool_result 会让 Web 端把「正在跑」显示成
        // 「已出结果」。它们现在有归宿了 —— tool_progress 的单元素 subTools 通道。
        for (status, expected) in [
            (acp::ToolCallStatus::Pending, BatchSubToolStatus::Pending),
            (acp::ToolCallStatus::InProgress, BatchSubToolStatus::Running),
        ] {
            let event = to_run_event(&progress_update(status, None)).expect("mapped");
            match event {
                RunEvent::ToolProgress {
                    tool_call_id,
                    tool_name,
                    sub_tools,
                    completed_count,
                    total_count,
                    ..
                } => {
                    assert_eq!(tool_call_id, "call-1");
                    assert_eq!(tool_name, "read_file");
                    assert_eq!(completed_count, 0);
                    assert_eq!(total_count, 1);
                    assert_eq!(sub_tools.len(), 1, "单条工具也要走单元素 subTools 通道");
                    assert_eq!(sub_tools[0].index, 0);
                    assert_eq!(sub_tools[0].tool, "read_file");
                    assert_eq!(sub_tools[0].status, expected);
                    assert_eq!(sub_tools[0].partial_output, None);
                }
                other => panic!("expected ToolProgress for {status:?}, got {other:?}"),
            }
        }
    }

    #[test]
    fn in_progress_tool_call_carries_text_content_as_partial_output() {
        let event =
            to_run_event(&progress_update(acp::ToolCallStatus::InProgress, Some("compiling")))
                .expect("mapped");
        match event {
            RunEvent::ToolProgress { sub_tools, .. } => {
                assert_eq!(sub_tools[0].partial_output.as_deref(), Some("compiling"));
            }
            other => panic!("expected ToolProgress, got {other:?}"),
        }
    }

    #[test]
    fn tool_call_without_status_is_skipped() {
        let fields = acp::ToolCallUpdateFields::new();
        let update = acp::SessionUpdate::ToolCallUpdate(acp::ToolCallUpdate::new("c", fields));
        assert_eq!(to_run_event(&update), None);
    }

    // -- 计划（1:N 扇出） -------------------------------------------------------

    #[test]
    fn plan_fans_out_into_one_task_update_per_entry() {
        let events = to_run_events(&plan_update());
        assert_eq!(events.len(), 3, "三条计划条目 → 三条 task_update");
        assert!(
            events.iter().all(|e| e.type_name() == "task_update"),
            "events={events:?}"
        );

        let statuses: Vec<TaskUpdateStatus> = events
            .iter()
            .map(|event| match event {
                RunEvent::TaskUpdate { status, .. } => *status,
                other => panic!("expected TaskUpdate, got {other:?}"),
            })
            .collect();
        assert_eq!(
            statuses,
            vec![
                TaskUpdateStatus::Done,
                TaskUpdateStatus::InProgress,
                TaskUpdateStatus::Pending,
            ]
        );
    }

    #[test]
    fn plan_entries_get_index_based_ids_and_their_label() {
        let events = to_run_events(&plan_update());
        let json = serde_json::to_value(&events[1]).expect("serializes");
        assert_eq!(json["type"], "task_update");
        assert_eq!(json["taskId"], "plan-1");
        assert_eq!(json["label"], "write variants");
        assert_eq!(json["status"], "in_progress");
        // ACP 没有来源的字段必须缺席，而不是 null。
        assert!(json.get("assignedAgent").is_none());
        assert!(json.get("metadata").is_none());
    }

    #[test]
    fn plan_is_not_mapped_by_the_single_event_api() {
        // 单条 API 表达不了 1:N；它返回 None 并记 trace，调用方应当走 to_run_events。
        assert_eq!(to_run_event(&plan_update()), None);
    }

    // -- 明确不映射 ------------------------------------------------------------

    #[test]
    fn user_message_chunk_is_not_mirrored_because_the_gateway_persists_it() {
        // 网关自己落库并自己发 user_message run event；CLI 再发一条会让每轮提问
        // 出现两条气泡（两个 id 不同，客户端的精确 id 去重挡不住）。
        let update = acp::SessionUpdate::UserMessageChunk(acp::ContentChunk::new(
            acp::ContentBlock::Text(acp::TextContent::new("hi")),
        ));
        assert_eq!(to_run_event(&update), None);
        assert!(to_run_events(&update).is_empty());
    }

    #[test]
    fn metadata_updates_are_not_run_events() {
        // 会话元数据不是「这一轮 run 里发生了什么」，一条都不该镜像。
        let update = acp::SessionUpdate::CurrentModeUpdate(acp::CurrentModeUpdate::new("plan"));
        assert_eq!(to_run_event(&update), None);
        assert!(to_run_events(&update).is_empty());
    }

    #[test]
    fn to_run_events_is_equivalent_to_the_single_event_api_for_1_to_1_updates() {
        let update = text_update("hello");
        assert_eq!(to_run_events(&update), vec![to_run_event(&update).unwrap()]);
    }
}
