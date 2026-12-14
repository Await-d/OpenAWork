//! 拿**真实的** `GatewayClient` 打一个**真实的**网关，验完「建记录 → 投事件」全链路。
//!
//! ```bash
//! cargo run -p xai-grok-gateway-client --example probe_live_gateway -- \
//!     http://127.0.0.1:8787/v1 l2-test-cli-key l2-e2e-session
//! ```
//!
//! # 它补的是哪个洞
//!
//! `tests/deliver_integration.rs` 用 `CannedServer` 验传输语义（重试 / 预算 / 不重试分类），
//! `services/agent-gateway` 那 45 条 TS 测试验服务端语义（幂等 / 落库 / 广播）。两边各自
//! 都绿，但**中间那根线没人拉过**：Rust 序列化出来的字节，真实 Fastify + zod 到底收不收。
//!
//! 这个 example 就是那根线。它必须用真实 `RunEvent` 构造批次 —— 手写 JSON 曾经错过一次
//! （`text` 而不是 `delta`），而且因为服务端只校验 `type` 非空，那个错误一直没被发现。

use xai_grok_gateway_client::{
    BatchItem, CreateMirrorRequest, ExternalEventsBatch, GatewayClient, RunEvent,
};

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let base_url = args
        .next()
        .unwrap_or_else(|| "http://127.0.0.1:8787/v1".to_owned());
    let api_key = args.next().unwrap_or_else(|| "l2-test-cli-key".to_owned());
    let session_id = args
        .next()
        .unwrap_or_else(|| "l2-e2e-session".to_owned());

    println!("base_url   = {base_url}");
    println!("session_id = {session_id}");

    let client = GatewayClient::new(&base_url, api_key);

    // ① 建镜像记录。真网关会走鉴权 → 用户解析 → 幂等插入。
    let created = client
        .create_mirror(&CreateMirrorRequest::new(&session_id))
        .await;
    println!("create_mirror -> {created:?}");

    // ② 投一轮完整事件：两条文本增量 + 收尾 bookend。
    //    刻意走 `BatchItem::run_event`，让序列化由真实类型负责。
    let batch = ExternalEventsBatch::cli(
        "run-l2-e2e",
        vec![
            BatchItem::run_event(1, &RunEvent::text_delta("L2 门第一段")).expect("serializes"),
            BatchItem::run_event(
                2,
                &RunEvent::TextDelta {
                    delta: "L2 门第二段".to_owned(),
                    agent_id: Some("l2-agent".to_owned()),
                },
            )
            .expect("serializes"),
            BatchItem::bookend(3, "run_completed"),
        ],
    );

    let delivered = client.deliver(&session_id, &batch).await;
    println!("deliver       -> {delivered:?}");

    // ③ 同批重投：网关应按 `(session_id, seq)` 判重而不是重复落库。
    let replayed = client.deliver(&session_id, &batch).await;
    println!("replay        -> {replayed:?}");
}
