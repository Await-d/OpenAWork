//! 打印一批**真实**序列化的事件，供 TS 侧的跨语言契约测试对拍。
//!
//! ```bash
//! cargo run -p xai-grok-gateway-client --example dump_batch
//! ```
//!
//! # 为什么需要它
//!
//! 网关的 `eventBodySchema` 只校验 `type` 非空，25 个变体的其余字段一个都不校验。
//! 也就是说：Rust 侧字段名写错，服务端不会拒绝，只会落库后在 Web 上渲染不出来，
//! 且没有任何错误日志。唯一的防线是 Rust 自己的 `assert_eq!`，而那只证明
//! 「Rust 认为自己发的是这个形状」，不证明「TypeScript 那侧真的收得下」。
//!
//! 这个 example 的输出就是那座桥：把它的 stdout 粘进 TS 测试，或在 CI 里直接对拍。
//! 它刻意用真实的 `RunEvent` 构造，不用手写 JSON —— 手写的那份已经错过一次
//! （`text` 而不是 `delta`，且因为没人校验而一直通过）。

use xai_grok_gateway_client::{BatchItem, ExternalEventsBatch, RunEvent};

fn main() {
    let batch = ExternalEventsBatch::cli(
        "run-contract",
        vec![
            // 最高频的流式文本：字段是 `delta`，不是 `text`。
            BatchItem::run_event(1, &RunEvent::text_delta("hi")).expect("serializes"),
            // 带可选字段的事件：`agentId` 出现，未设的字段必须**缺席**而非 null。
            BatchItem::run_event(
                2,
                &RunEvent::TextDelta {
                    delta: "there".to_owned(),
                    agent_id: Some("agent-1".to_owned()),
                },
            )
            .expect("serializes"),
            // 一轮的收尾：判别字段是 `kind`，与事件体的 `type` 不同。
            BatchItem::bookend(3, "run_completed"),
        ],
    );

    println!(
        "{}",
        serde_json::to_string_pretty(&batch).expect("serializes")
    );
}
