//! 环形缓冲：网关不可达时暂存待投递项，**绝不阻塞 CLI 主流程**。
//!
//! 这是不变量 1（CLI 本地是权威）的直接体现：镜像失败不能让用户的一轮对话卡住或丢失。
//! 因此缓冲满了就丢**最旧**的一条并计数 —— 宁可镜像缺开头，也不能让本地执行停摆。
//!
//! # 为什么存 `BatchItem` 而不是序列化后的字符串
//!
//! 初版存的是裸 `String`。那看起来更省内存，实际丢掉了唯一不能丢的东西：`seq`。
//!
//! 网关的去重键是 `(session_id, client_request_id, seq)`，且**不回填空洞** ——
//! 收到跳号一律 409 `cursor_gap`。于是缓冲一旦溢出：
//!
//! ```text
//! seq 1..100 投递失败 → 进缓冲 → 缓冲满 → 丢最旧 100 条（seq 1..100）
//! 网络恢复，发出 seq 101..1000 → 网关期望 1，实际收到 101 → 409 cursor_gap
//! ```
//!
//! 此时 seq 1..100 的数据**真的没了**。若把剩下的重新编号成 1..900 再发，网关会当成
//! 一批全新事件收下 —— 时间线从「中间缺一段」错位成「尾部整体偏移」，比直接丢掉更糟，
//! 而且没有任何报错。
//!
//! 所以存 `BatchItem` 保住 `seq`，并额外暴露 [`EventBuffer::has_gap`]：调用方据此
//! 判断「这一轮已经不可能连续了」，放弃镜像并记日志，而不是把错误的数据发出去。

use std::collections::VecDeque;

use crate::BatchItem;

/// 默认条数上限。
pub const DEFAULT_CAPACITY: usize = 1_000;
/// 默认字节上限（2 MiB）。
pub const DEFAULT_MAX_BYTES: usize = 2 * 1024 * 1024;

/// 一条入队项：原始 item 加上它的序列化字节数（只用于淘汰判定）。
#[derive(Debug)]
struct Entry {
    item: BatchItem,
    bytes: usize,
}

/// 双限环形缓冲：条数与字节任一超限都从队首淘汰。
#[derive(Debug)]
pub struct EventBuffer {
    capacity: usize,
    max_bytes: usize,
    items: VecDeque<Entry>,
    bytes: usize,
    dropped: u64,
    /// 被丢弃项中最大的 `seq`。`None` 表示从未丢过。
    dropped_through: Option<u64>,
}

impl Default for EventBuffer {
    fn default() -> Self {
        Self::new()
    }
}

impl EventBuffer {
    pub fn new() -> Self {
        Self::with_limits(DEFAULT_CAPACITY, DEFAULT_MAX_BYTES)
    }

    pub fn with_limits(capacity: usize, max_bytes: usize) -> Self {
        Self {
            capacity,
            max_bytes,
            items: VecDeque::new(),
            bytes: 0,
            dropped: 0,
            dropped_through: None,
        }
    }

    /// 入队一条待投递项。超限时淘汰最旧的，并把淘汰数记进 [`Self::dropped`]。
    ///
    /// 字节数只用于淘汰时机。序列化失败按 0 计 —— 一个统计值不该把事件挡在缓冲外。
    pub fn push(&mut self, item: BatchItem) {
        let bytes = serde_json::to_string(&item)
            .map(|payload| payload.len())
            .unwrap_or(0);

        self.bytes = self.bytes.saturating_add(bytes);
        self.items.push_back(Entry { item, bytes });

        while self.items.len() > self.capacity {
            self.evict_oldest();
        }
        // 单条就超过字节上限时，这条也会被淘汰 —— 缓冲变空是正确结果：
        // 一条塞不进上限的事件，留着它只会让后面所有事件都进不来。
        while self.bytes > self.max_bytes && !self.items.is_empty() {
            self.evict_oldest();
        }
    }

    fn evict_oldest(&mut self) {
        if let Some(oldest) = self.items.pop_front() {
            self.bytes = self.bytes.saturating_sub(oldest.bytes);
            self.dropped = self.dropped.saturating_add(1);
            // 取 max 而非「最后一条」：防御乱序入队，代价是一个比较。
            self.dropped_through = Some(match self.dropped_through {
                Some(previous) => previous.max(oldest.item.seq),
                None => oldest.item.seq,
            });
        }
    }

    /// 取走全部待发项，保留 `dropped` 与 `dropped_through`。
    pub fn drain(&mut self) -> Vec<BatchItem> {
        self.bytes = 0;
        self.items.drain(..).map(|entry| entry.item).collect()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// 因超限被丢弃的条数（累计）。镜像缺口的唯一可观测量。
    pub fn dropped(&self) -> u64 {
        self.dropped
    }

    /// 是否发生过丢弃。
    ///
    /// 为 `true` 时这一轮的 `seq` 已经永久不连续，**不要**把 [`Self::drain`] 的结果
    /// 重新编号后发出去 —— 网关会把它们当成新事件。应当放弃该轮的镜像并记日志。
    pub fn has_gap(&self) -> bool {
        self.dropped > 0
    }

    /// 被丢弃项中最大的 `seq`。用于日志里说清「丢到哪一条」。
    pub fn dropped_through(&self) -> Option<u64> {
        self.dropped_through
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    /// 每条 10 字节 payload，便于按字节数推算。
    fn item(seq: u64) -> BatchItem {
        BatchItem::event(seq, serde_json::json!({ "type": "text_delta", "text": format!("{seq:0>8}") }))
    }

    fn seqs(items: &[BatchItem]) -> Vec<u64> {
        items.iter().map(|item| item.seq).collect()
    }

    #[test]
    fn push_and_drain_round_trip() {
        let mut buf = EventBuffer::new();
        buf.push(item(1));
        buf.push(item(2));
        assert_eq!(buf.len(), 2);
        assert!(buf.bytes() > 0);

        assert_eq!(seqs(&buf.drain()), vec![1, 2]);
        assert_eq!(buf.len(), 0);
        assert_eq!(buf.bytes(), 0);
        assert_eq!(buf.dropped(), 0);
        assert!(!buf.has_gap());
    }

    #[test]
    fn count_limit_drops_oldest() {
        let mut buf = EventBuffer::with_limits(3, usize::MAX);
        for seq in 1..=5 {
            buf.push(item(seq));
        }
        assert_eq!(buf.len(), 3, "条数上限生效");
        assert_eq!(buf.dropped(), 2, "丢的是最旧的两条");
        // 留下的是最新的三条，且 seq 原样保留 —— 这是本类型的核心承诺。
        assert_eq!(seqs(&buf.drain()), vec![3, 4, 5]);
    }

    #[test]
    fn byte_limit_drops_oldest() {
        let one = serde_json::to_string(&item(1)).expect("serializes").len();
        let mut buf = EventBuffer::with_limits(usize::MAX, one * 2 + one / 2);
        for seq in 1..=4 {
            buf.push(item(seq));
        }
        // 上限约容纳 2 条。
        assert_eq!(buf.len(), 2);
        assert_eq!(buf.dropped(), 2);
    }

    #[test]
    fn oversized_single_item_empties_the_buffer() {
        let mut buf = EventBuffer::with_limits(10, 5);
        buf.push(item(1));
        assert!(buf.is_empty(), "塞不进上限的单条不能留在缓冲里");
        assert_eq!(buf.bytes(), 0);
        assert_eq!(buf.dropped(), 1);
    }

    #[test]
    fn dropped_survives_drain() {
        let mut buf = EventBuffer::with_limits(1, usize::MAX);
        buf.push(item(1));
        buf.push(item(2));
        assert_eq!(buf.dropped(), 1);
        let _ = buf.drain();
        assert_eq!(buf.dropped(), 1, "drain 不该清掉缺口计数");
    }

    #[test]
    fn zero_limits_do_not_panic() {
        let mut buf = EventBuffer::with_limits(0, 0);
        buf.push(item(1));
        assert!(buf.is_empty());
        assert_eq!(buf.dropped(), 1);
    }

    /// 缺口必须能被调用方看见，否则它会以为剩下的 seq 还是连续的。
    #[test]
    fn a_drop_is_reported_as_a_gap() {
        let mut buf = EventBuffer::with_limits(2, usize::MAX);
        buf.push(item(1));
        assert!(!buf.has_gap(), "还没丢过");
        assert_eq!(buf.dropped_through(), None);

        buf.push(item(2));
        buf.push(item(3)); // 淘汰 seq 1
        assert!(buf.has_gap());
        assert_eq!(buf.dropped_through(), Some(1));

        buf.push(item(4)); // 淘汰 seq 2
        assert_eq!(buf.dropped_through(), Some(2), "缺口上界要跟着推进");

        // 剩下的 seq 仍是 3、4 —— 不是 1、2。
        assert_eq!(seqs(&buf.drain()), vec![3, 4]);
    }

    /// 乱序入队时缺口上界取最大 seq，不能只记「最后淘汰的那条」。
    #[test]
    fn dropped_through_takes_the_maximum() {
        let mut buf = EventBuffer::with_limits(1, usize::MAX);
        buf.push(item(9));
        buf.push(item(3)); // 淘汰 9
        buf.push(item(7)); // 淘汰 3
        assert_eq!(buf.dropped_through(), Some(9));
    }
}
