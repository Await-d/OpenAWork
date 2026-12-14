//! 一轮 run 的镜像状态机：`SessionUpdate` → `RunEvent` → `BatchItem` → 批次。
//!
//! 契约：`.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md`。
//!
//! # 这个类型不碰 HTTP
//!
//! 它只做**纯状态推进**：分配 `seq`、把事件塞进 [`EventBuffer`]、在收尾时排一条
//! bookend、把缓冲切成分片批次。真正的 `POST` 在调用方的后台任务里做
//! （[`GatewayMirror::client`] 只是把客户端借出去）。
//!
//! 这样切分的理由是**可测**：`seq` 连续性、缺口放弃、bookend 必须最后一条、分片上限
//! 这些规则都能用纯单元测试钉死，不需要起 HTTP 服务器。
//!
//! # 为什么 `seq` 每轮从 1 起，而不是会话级单调
//!
//! 网关的幂等账本（`services/agent-gateway/src/session/external-events-ingest.ts`
//! 的 `ExternalEventLedger::accept`）对每个**新的** `(sessionId, clientRequestId)`
//! 都以 `nextSeq: 1` 起算，收到 `seq > nextSeq` 一律 409 `cursor_gap`。
//!
//! 于是「`seq` 跨轮单调递增」与「`clientRequestId` 每轮一个」是**互斥**的：第二轮从
//! 501 起发，网关期望 1，直接 409，而 `cursor_gap` 在 [`crate::retry`] 里是「放弃本轮」
//! 的语义 —— 表现就是**第一轮之后镜像永久静默**，且日志里只有一条 cursor_gap。
//!
//! 所以线上 `seq` 每轮从 1 起；跨轮不重号的是 `clientRequestId`。会话级的累计条数另存
//! 在 [`GatewayMirror::total_events`]，只增不减，用于观测「这一轮到底镜像出去多少」。

use std::collections::VecDeque;

use agent_client_protocol as acp;

use crate::acp_mapping::to_run_events;
use crate::buffer::EventBuffer;
use crate::retry::DeliveryOutcome;
use crate::{BatchItem, ExternalEventsBatch, GatewayClient};

/// 网关单批上限，对齐 `external-events-ingest.ts` 的 `MAX_EVENTS_PER_BATCH`。
///
/// 超了不是 413 而是 400 `bad_request` —— 与其它构造错误同类，网关不会替我们分片。
pub const MAX_EVENTS_PER_BATCH: usize = 200;

/// 一轮 run 的生命周期。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunPhase {
    /// 还没开过轮，或上一轮已放弃。
    Idle,
    /// 正在收这一轮的事件。
    Open,
    /// bookend 已排队，不再接受新事件。
    Closed,
    /// 这一轮的 `seq` 已永久不连续，放弃镜像。
    Abandoned,
}

/// 一次投递结局对镜像的裁决。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryVerdict {
    /// 继续发下一片。
    Continue,
    /// 放弃**这一轮**（下一轮仍可正常镜像）。
    Abandon(&'static str),
}

/// 单轮镜像状态机。见模块文档。
#[derive(Debug)]
pub struct GatewayMirror {
    client: GatewayClient,
    session_id: String,
    /// 会话级累计事件数，只增不减。跨轮观测用，**不是**线上 `seq`。
    total_events: u64,
    /// 本轮 run 的下一条 `seq`。每轮从 1 起 —— 理由见模块文档。
    seq: u64,
    phase: RunPhase,
    client_request_id: Option<String>,
    /// 环形缓冲：网关不可达时暂存，超限丢最旧并留下缺口标记。
    buffer: EventBuffer,
    /// 已经出缓冲、尚未成批发走的条目。
    ///
    /// 分片需要它：[`EventBuffer::drain`] 一次取空，而网关单批最多 200 条。
    outbox: VecDeque<BatchItem>,
    /// 缓冲上限，`begin_turn` 重建缓冲时沿用（测试要靠它压低上限造缺口）。
    capacity: usize,
    max_bytes: usize,
}

impl GatewayMirror {
    pub fn new(client: GatewayClient, session_id: impl Into<String>) -> Self {
        Self {
            client,
            session_id: session_id.into(),
            total_events: 0,
            seq: 0,
            phase: RunPhase::Idle,
            client_request_id: None,
            buffer: EventBuffer::new(),
            outbox: VecDeque::new(),
            capacity: crate::buffer::DEFAULT_CAPACITY,
            max_bytes: crate::buffer::DEFAULT_MAX_BYTES,
        }
    }

    /// 压低缓冲上限。生产用默认值；测试用它造一个「必然溢出」的缓冲。
    #[must_use]
    pub fn with_buffer_limits(mut self, capacity: usize, max_bytes: usize) -> Self {
        self.capacity = capacity;
        self.max_bytes = max_bytes;
        self.buffer = EventBuffer::with_limits(capacity, max_bytes);
        self
    }

    pub fn client(&self) -> &GatewayClient {
        &self.client
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn phase(&self) -> RunPhase {
        self.phase
    }

    pub fn is_abandoned(&self) -> bool {
        self.phase == RunPhase::Abandoned
    }

    pub fn client_request_id(&self) -> Option<&str> {
        self.client_request_id.as_deref()
    }

    /// 会话级累计事件数（含 bookend）。只增不减。
    pub fn total_events(&self) -> u64 {
        self.total_events
    }

    /// 尚未发出的条数（缓冲 + 已出缓冲未成批）。
    pub fn pending(&self) -> usize {
        self.buffer.len() + self.outbox.len()
    }

    /// 开一轮 run。`client_request_id` 必须是这一轮独有的标识（CLI 侧就是 prompt id）。
    ///
    /// 调用方**必须先把上一轮 flush 完**再调用：上一轮残留的条目属于旧的
    /// `clientRequestId`，混进新 run 会让网关的游标错位。这里丢弃而不是继承，
    /// 并在丢弃时留一条 debug —— 静默丢数据是最难排查的那种 bug。
    pub fn begin_turn(&mut self, client_request_id: impl Into<String>) {
        let leftover = self.pending();
        if leftover > 0 {
            tracing::debug!(
                session_id = %self.session_id,
                leftover,
                "gateway mirror: opening a new run with unflushed items"
            );
        }
        self.outbox.clear();
        self.buffer = EventBuffer::with_limits(self.capacity, self.max_bytes);
        self.client_request_id = Some(client_request_id.into());
        // 每轮从 1 起：网关的游标按 `clientRequestId` 独立起算。见模块文档。
        self.seq = 1;
        self.phase = RunPhase::Open;
    }

    /// 收一条 ACP 会话更新。不映射的变体（用户消息、会话元数据等）静默跳过。
    ///
    /// 不推进 `seq` 的分支只有一处：序列化失败。推进了会在网关上留一个永远填不上的洞
    /// —— 下一条的 `seq` 会比期望值大，直接 `cursor_gap`。
    pub fn feed(&mut self, update: &acp::SessionUpdate) {
        if self.phase != RunPhase::Open {
            return;
        }
        for event in to_run_events(update) {
            let seq = self.seq;
            match BatchItem::run_event(seq, &event) {
                Ok(item) => {
                    self.buffer.push(item);
                    self.seq += 1;
                    self.total_events += 1;
                }
                Err(error) => {
                    tracing::warn!(
                        %error,
                        session_id = %self.session_id,
                        "gateway mirror: failed to serialize a run event, skipping it"
                    );
                }
            }
        }
    }

    /// 收一条模型响应的真实 token 用量。
    pub fn feed_usage(
        &mut self,
        input_tokens: u64,
        output_tokens: u64,
        total_tokens: u64,
        round: u32,
    ) {
        if self.phase != RunPhase::Open {
            return;
        }
        let event = crate::run_event::RunEvent::Usage {
            input_tokens,
            output_tokens,
            total_tokens,
            round,
        };
        let seq = self.seq;
        match BatchItem::run_event(seq, &event) {
            Ok(item) => {
                self.buffer.push(item);
                self.seq += 1;
                self.total_events += 1;
            }
            Err(error) => {
                tracing::warn!(
                    %error,
                    session_id = %self.session_id,
                    "gateway mirror: failed to serialize usage event, skipping it"
                );
            }
        }
    }

    /// 收尾。`kind` 取网关 `RunEventBookend` 的 7 个变体之一
    /// （`run_completed` / `run_cancelled` / `run_failed` / `interaction_wait` / …）。
    ///
    /// bookend 必须是该 `clientRequestId` 的最后一条，所以这里把状态推到 [`RunPhase::Closed`]，
    /// 后续 [`Self::feed`] 全部变成空操作。
    pub fn end_turn(&mut self, kind: &str) {
        if self.phase != RunPhase::Open {
            return;
        }
        let seq = self.seq;
        self.buffer.push(BatchItem::bookend(seq, kind));
        self.seq += 1;
        self.total_events += 1;
        self.phase = RunPhase::Closed;
    }

    /// 取下一片待投递批次；没有就返回 `None`。
    ///
    /// 缓冲出现缺口时**放弃本轮并返回 `None`** —— 剩下的 `seq` 已永久不连续，
    /// 重编号会被网关当成一批全新事件收下，时间线从「中间缺一段」错位成「尾部整体偏移」，
    /// 而且没有任何报错。见 [`EventBuffer`] 的模块文档。
    pub fn take_batch(&mut self) -> Option<ExternalEventsBatch> {
        if self.outbox.is_empty() {
            if self.buffer.has_gap() {
                let dropped_through = self.buffer.dropped_through();
                self.abandon("buffer overflow dropped events");
                tracing::warn!(
                    session_id = %self.session_id,
                    ?dropped_through,
                    "gateway mirror: buffer gap, abandoning this run"
                );
                return None;
            }
            self.outbox.extend(self.buffer.drain());
        }
        if self.outbox.is_empty() {
            return None;
        }
        let Some(client_request_id) = self.client_request_id.clone() else {
            // 没有 run 就不该有 outbox。防御性清空，绝不 panic。
            self.outbox.clear();
            return None;
        };
        let take = self.outbox.len().min(MAX_EVENTS_PER_BATCH);
        let events: Vec<BatchItem> = self.outbox.drain(..take).collect();
        Some(ExternalEventsBatch::cli(client_request_id, events))
    }

    /// 放弃当前这一轮。保留会话级的 `total_events`，清掉本轮残留。
    pub fn abandon(&mut self, reason: &'static str) {
        if self.phase == RunPhase::Abandoned {
            return;
        }
        tracing::warn!(
            session_id = %self.session_id,
            run = ?self.client_request_id,
            reason,
            "gateway mirror: abandoning this run"
        );
        self.phase = RunPhase::Abandoned;
        self.outbox.clear();
        self.buffer = EventBuffer::with_limits(self.capacity, self.max_bytes);
    }

    /// 把一次投递结局翻译成「继续 / 放弃本轮」。
    ///
    /// `404 session_not_found` **不在这里处理**：那条结局的正确动作是「补建镜像记录后
    /// 原样重投同一批」（404 的检查发生在幂等判定之前，不消耗游标），属于调用方的事。
    /// 走到这里说明重投也没成，那就按 `Fatal` 放弃。
    pub fn note_outcome(&mut self, outcome: &DeliveryOutcome) -> DeliveryVerdict {
        match outcome {
            DeliveryOutcome::Accepted => DeliveryVerdict::Continue,
            // 重试耗尽仍是 Retryable：这批已经出了缓冲、`seq` 又追不回来，
            // 继续发下一片只会让网关收到跳号。放弃本轮，下一轮重新起号。
            DeliveryOutcome::Retryable { .. } => {
                self.abandon("delivery retries exhausted");
                DeliveryVerdict::Abandon("retryable")
            }
            // 网关说「你跳号了，我期望 expected」。不回填、不重编号 —— 放弃本轮。
            DeliveryOutcome::CursorGap { .. } => {
                self.abandon("gateway reported a cursor gap");
                DeliveryVerdict::Abandon("cursor_gap")
            }
            // 该 `clientRequestId` 已收到 bookend。正常路径不会走到这里
            // （一轮一个 id），真到了说明状态机有 bug，放弃比硬发安全。
            DeliveryOutcome::RunClosed => {
                self.abandon("gateway reports the run already closed");
                DeliveryVerdict::Abandon("run_closed")
            }
            DeliveryOutcome::Fatal { .. } => {
                self.abandon("gateway rejected the batch fatally");
                DeliveryVerdict::Abandon("fatal")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    fn text_update(text: &str) -> acp::SessionUpdate {
        acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(acp::ContentBlock::Text(
            acp::TextContent::new(text),
        )))
    }

    fn mirror() -> GatewayMirror {
        GatewayMirror::new(GatewayClient::new("http://127.0.0.1:1", "k"), "sess-1")
    }

    /// 取出全部批次，摊平成 `(clientRequestId, seq, 是否 bookend)` 三元组。
    fn drain_all(mirror: &mut GatewayMirror) -> Vec<(String, u64, bool)> {
        let mut out = Vec::new();
        while let Some(batch) = mirror.take_batch() {
            for item in batch.events {
                out.push((batch.client_request_id.clone(), item.seq, item.bookend.is_some()));
            }
        }
        out
    }

    fn seqs(rows: &[(String, u64, bool)]) -> Vec<u64> {
        rows.iter().map(|(_, seq, _)| *seq).collect()
    }

    #[test]
    fn idle_mirror_accepts_nothing() {
        let mut mirror = mirror();
        mirror.feed(&text_update("ignored"));
        mirror.feed_usage(10, 5, 15, 1);
        mirror.end_turn("run_completed");
        assert_eq!(mirror.phase(), RunPhase::Idle);
        assert_eq!(mirror.total_events(), 0);
        assert!(mirror.take_batch().is_none(), "没有 run 就不该产生批次");
    }

    #[test]
    fn provider_usage_is_a_sequenced_run_event() {
        let mut mirror = mirror();
        mirror.begin_turn("run-usage");
        mirror.feed(&text_update("answer"));
        mirror.feed_usage(120, 30, 155, 2);
        mirror.end_turn("run_completed");

        let batch = mirror.take_batch().expect("all events fit in one batch");
        assert_eq!(
            batch.events.iter().map(|event| event.seq).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        let usage = batch.events[1].event.as_ref().expect("usage event");
        assert_eq!(usage["type"], "usage");
        assert_eq!(usage["inputTokens"], 120);
        assert_eq!(usage["outputTokens"], 30);
        assert_eq!(usage["totalTokens"], 155, "保留 provider 报告的 total_tokens");
        assert_eq!(usage["round"], 2);
        assert!(batch.events[2].bookend.is_some());
    }

    /// 网关的游标按 `clientRequestId` 独立起算，所以**每轮 seq 从 1 起**；
    /// 跨轮唯一且不重号的是 `clientRequestId`，累计条数只增不减。
    ///
    /// 这条测试钉死的是「两轮不会互相踩号」这个不变量：如果第二轮复用第一轮的
    /// `clientRequestId`，网关会判 `run_closed`；如果第二轮沿用第一轮的 `seq`
    /// 而不换 id，网关会判 `cursor_gap`。两者都表现为镜像静默停摆。
    #[test]
    fn seq_is_monotonic_across_turns() {
        let mut mirror = mirror();

        mirror.begin_turn("run-1");
        mirror.feed(&text_update("a"));
        mirror.feed(&text_update("b"));
        mirror.end_turn("run_completed");
        let first = drain_all(&mut mirror);

        let after_first = mirror.total_events();
        assert_eq!(after_first, 3, "两条正文 + 一条 bookend");
        assert_eq!(seqs(&first), vec![1, 2, 3], "本轮从 1 起、连续、bookend 最后");
        assert!(first[2].2, "bookend 必须是最后一条");

        mirror.begin_turn("run-2");
        mirror.feed(&text_update("c"));
        mirror.end_turn("run_completed");
        let second = drain_all(&mut mirror);

        assert_eq!(seqs(&second), vec![1, 2], "新一轮重新起号");
        assert_eq!(
            mirror.total_events(),
            after_first + 2,
            "累计条数跨轮只增不减"
        );
        assert!(
            mirror.total_events() > after_first,
            "跨轮必须严格递增，不重用"
        );

        // 真正的去重键是 `(clientRequestId, seq)`：两轮的 id 不同，所以 seq 重号无害。
        let mut keys: Vec<(String, u64)> = first
            .iter()
            .chain(second.iter())
            .map(|(run, seq, _)| (run.clone(), *seq))
            .collect();
        let before = keys.len();
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), before, "去重键在跨轮之间也不能重复");
        assert_eq!(first[0].0, "run-1");
        assert_eq!(second[0].0, "run-2");
    }

    /// 缓冲溢出 → `seq` 永久不连续 → 放弃该轮，**不重编号**。
    #[test]
    fn a_buffer_gap_abandons_the_run() {
        // 只留 2 条位置，第 3 条进来就淘汰 seq 1。
        let mut mirror = mirror().with_buffer_limits(2, usize::MAX);
        mirror.begin_turn("run-gap");
        for i in 0..5 {
            mirror.feed(&text_update(&format!("chunk-{i}")));
        }
        assert_eq!(mirror.pending(), 2, "上限生效，只留下最新的两条");

        assert!(
            mirror.take_batch().is_none(),
            "有缺口时不能把剩下的当连续事件发出去"
        );
        assert!(mirror.is_abandoned());
        assert_eq!(mirror.pending(), 0, "放弃时清空本轮残留");

        // 放弃后同一轮不再接受任何东西，也不会重新起号发出去。
        mirror.feed(&text_update("late"));
        mirror.end_turn("run_completed");
        assert!(mirror.take_batch().is_none());
        assert_eq!(mirror.phase(), RunPhase::Abandoned);
    }

    /// 放弃是**按轮**的：下一轮换新 id，重新从 1 起号，照常镜像。
    #[test]
    fn abandoning_one_run_does_not_kill_the_next() {
        let mut mirror = mirror().with_buffer_limits(1, usize::MAX);
        mirror.begin_turn("run-bad");
        mirror.feed(&text_update("a"));
        mirror.feed(&text_update("b")); // 淘汰 a → 缺口
        assert!(mirror.take_batch().is_none());
        assert!(mirror.is_abandoned());

        // 下一轮照常从 1 起号（缓冲上限仍是 1，所以这一轮只喂一条就取走）。
        mirror.begin_turn("run-good");
        assert_eq!(mirror.phase(), RunPhase::Open, "新一轮必须是干净的 Open");
        mirror.feed(&text_update("c"));
        let rows = drain_all(&mut mirror);
        assert_eq!(seqs(&rows), vec![1], "新一轮重新起号，不是接着上一轮往下发");
        assert!(!mirror.is_abandoned(), "上一轮的放弃不该传染到这一轮");
    }

    /// 网关单批最多 200 条，超了直接 400。分片必须由 CLI 做。
    #[test]
    fn batches_are_chunked_to_the_gateway_limit() {
        let mut mirror = mirror();
        mirror.begin_turn("run-big");
        for i in 0..(MAX_EVENTS_PER_BATCH + 5) {
            mirror.feed(&text_update(&format!("c{i}")));
        }
        mirror.end_turn("run_completed");

        let mut sizes = Vec::new();
        while let Some(batch) = mirror.take_batch() {
            sizes.push(batch.events.len());
        }
        assert_eq!(sizes, vec![MAX_EVENTS_PER_BATCH, 6]);
    }

    /// `cursor_gap` 意味着「网关期望的 seq 我没发过」。补发不了就放弃，绝不重编号。
    #[test]
    fn cursor_gap_abandons_instead_of_renumbering() {
        let mut mirror = mirror();
        mirror.begin_turn("run-gap-409");
        mirror.feed(&text_update("a"));
        let _ = mirror.take_batch().expect("一批");

        let verdict = mirror.note_outcome(&DeliveryOutcome::CursorGap {
            expected: 2,
            got: 7,
        });
        assert_eq!(verdict, DeliveryVerdict::Abandon("cursor_gap"));
        assert!(mirror.is_abandoned());

        // 关键：没有重新编号后的第二批。
        mirror.feed(&text_update("b"));
        assert!(mirror.take_batch().is_none());
    }

    #[test]
    fn accepted_keeps_the_run_alive() {
        let mut mirror = mirror();
        mirror.begin_turn("run-ok");
        mirror.feed(&text_update("a"));
        let _ = mirror.take_batch().expect("一批");
        assert_eq!(
            mirror.note_outcome(&DeliveryOutcome::Accepted),
            DeliveryVerdict::Continue
        );
        assert!(!mirror.is_abandoned());
        assert_eq!(mirror.phase(), RunPhase::Open);
    }

    #[test]
    fn exhausted_retries_abandon_the_run() {
        let mut mirror = mirror();
        mirror.begin_turn("run-flaky");
        mirror.feed(&text_update("a"));
        let _ = mirror.take_batch().expect("一批");
        let verdict = mirror.note_outcome(&DeliveryOutcome::Retryable {
            message: "connection reset".to_owned(),
        });
        assert_eq!(verdict, DeliveryVerdict::Abandon("retryable"));
        assert!(mirror.is_abandoned());
    }

    /// 收尾之后不再接受新事件 —— 网关会判 `run_closed`。
    #[test]
    fn bookend_closes_the_run() {
        let mut mirror = mirror();
        mirror.begin_turn("run-closed");
        mirror.feed(&text_update("a"));
        mirror.end_turn("run_cancelled");
        let before = mirror.total_events();
        mirror.feed(&text_update("after-the-end"));
        mirror.end_turn("run_completed");
        assert_eq!(mirror.total_events(), before, "收尾后的事件被丢弃");

        let rows = drain_all(&mut mirror);
        assert_eq!(rows.len(), 2);
        assert!(rows[1].2, "只有一条 bookend，且是最后一条");
        let batch_kind = serde_json::to_value(&rows).expect("serializes");
        assert!(batch_kind.is_array());
    }

    #[test]
    fn unmapped_updates_produce_no_events() {
        let mut mirror = mirror();
        mirror.begin_turn("run-meta");
        // 会话元数据不是「这一轮发生了什么」，映射表显式跳过。
        mirror.feed(&acp::SessionUpdate::CurrentModeUpdate(
            acp::CurrentModeUpdate::new(acp::SessionModeId::new("plan")),
        ));
        assert_eq!(mirror.total_events(), 0);
        assert_eq!(mirror.pending(), 0);
    }
}
