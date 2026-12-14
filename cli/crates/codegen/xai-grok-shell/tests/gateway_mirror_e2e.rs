//! 真实 turn 里，CLI 把事件镜像到网关。
//!
//! # 这个测试填的洞
//!
//! `gateway_mirror.rs` 的 5 个单测覆盖了 `MirrorSlot` 的**状态**：gateway 模式才有
//! slot、没有 key 就不镜像、死端口不传染、`/v1` 被剥掉、无 runtime 时退化。
//! `mirror.rs` 的 10 个单测覆盖了 `GatewayMirror` 的**状态机**。
//! `deliver_integration.rs` 的 6 个测覆盖了**真 TCP**。
//!
//! 但没有任何一个证明 `feed()` 在**真实 turn 循环里**被调到。接线点有 file:line
//! 证据（`acp_session_impl/updates.rs:425` / `turn.rs:503` / `turn_end.rs:387`），
//! 而证据不是执行 —— 一次字段改名、一次条件写反，测试全绿而线上一个事件都不发。
//!
//! 这里用 harness 的假 ACP agent 跑一轮真实 prompt，事件走真实的
//! `GatewayMirror` → 真实 HTTP → 落到本文件里的假网关。
//!
//! # 为什么只有一个测试
//!
//! `MirrorSlot` 用 `OnceLock` 持有 client 与后台任务（不可重置）。同一进程里
//! 第二个测试会拿到第一个的 slot，配置再改也没用。所以整个二进制只跑一个用例。

mod acp_harness;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use acp_harness::{AutoApproveClient, connect_and_auth, new_session, prompt_turn, run_agent_test};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// 假网关：收下每个请求、记下 body、一律回 200。
///
/// 不区分路径 —— `classify_mirror` 把任何 2xx 都当成「记录已就位」
/// （`lib.rs` 的 `classify_mirror`：`s if (200..300).contains(&s)`），
/// 所以 mirror 路由拿到 200 也会继续发事件，测试不需要模拟 201。
struct FakeGateway {
    addr: String,
    requests: AtomicUsize,
    bodies: Mutex<Vec<String>>,
}

impl FakeGateway {
    fn url(&self) -> &str {
        &self.addr
    }

    fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }

    fn bodies(&self) -> Vec<String> {
        self.bodies.lock().expect("bodies lock").clone()
    }

    /// 等到至少 `want` 个请求到达，或超时。事件是后台异步投递的，不能立刻断言。
    async fn wait_for_requests(&self, want: usize, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.requests() >= want {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        self.requests() >= want
    }
}

async fn start_gateway() -> Arc<FakeGateway> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake gateway");
    let addr = listener.local_addr().expect("local addr");
    let gateway = Arc::new(FakeGateway {
        addr: format!("http://{addr}"),
        requests: AtomicUsize::new(0),
        bodies: Mutex::new(Vec::new()),
    });

    let server = Arc::clone(&gateway);
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let gateway = Arc::clone(&server);
            tokio::spawn(async move {
                let mut buf = vec![0u8; 64 * 1024];
                let read = match socket.read(&mut buf).await {
                    Ok(read) => read,
                    Err(_) => return,
                };
                let request = String::from_utf8_lossy(&buf[..read]).to_string();

                // 计数在写响应**之前**自增：客户端拿到响应时计数必然已落地，
                // 测试不需要 sleep 去等一个竞态。
                gateway.requests.fetch_add(1, Ordering::SeqCst);
                gateway
                    .bodies
                    .lock()
                    .expect("bodies lock")
                    .push(request);

                let body = r#"{"accepted":1,"duplicates":0,"cursor":{"clientRequestId":"x","seq":1}}"#;
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    gateway
}

/// 真实 turn → 真实 `GatewayMirror` → 真实 HTTP → 假网关。
#[test]
fn a_real_turn_mirrors_events_to_the_gateway() {
    run_agent_test(|cwd, _mock| async move {
        let gateway = start_gateway().await;

        // `run_agent_test` 已持有全局 env 锁，且此二进制只有一个测试，
        // 所以这几个 set_var 不会与其他测试竞争。
        //
        // SAFETY: 见上；mock server 的 worker 线程不读这些变量。
        unsafe {
            std::env::set_var("GROK_CLI_MODE", "gateway");
            std::env::set_var("GROK_GATEWAY_BASE_URL", gateway.url());
            std::env::set_var("GROK_GATEWAY_API_KEY", "test-cli-key");
        }

        let (conn, _init) = connect_and_auth(AutoApproveClient, "test").await;
        let session = new_session(&conn, &cwd).await;
        prompt_turn(&conn, &session, "hello").await;

        // 事件在后台任务里投递，给足时间。
        let arrived = gateway
            .wait_for_requests(1, Duration::from_secs(10))
            .await;

        assert!(
            arrived,
            "gateway 模式下一轮真实 turn 必须至少投递一次事件，实际收到 {} 次。\
             若为 0：检查 `spawn.rs` 是否真的构建了 MirrorSlot，\
             以及 `updates.rs` 的 feed 是否被调到。",
            gateway.requests()
        );

        let bodies = gateway.bodies();
        let payloads: Vec<&str> = bodies
            .iter()
            .filter(|body| body.contains("source"))
            .map(String::as_str)
            .collect();

        assert!(
            !payloads.is_empty(),
            "请求里必须带事件批次（含 source 字段），实际 bodies: {bodies:?}"
        );
        assert!(
            payloads.iter().any(|body| body.contains("\"source\":\"cli\"")),
            "事件批次的 source 必须是 cli，实际: {payloads:?}"
        );

        // 镜像记录必须先于事件存在（契约 §4）。这里只断言「建记录也被打到过」，
        // 不断言顺序 —— 两者是并发的，且顺序不影响正确性（404 会触发补建重投）。
        let touched_mirror = bodies
            .iter()
            .any(|body| body.contains("/sessions/external-mirror"));
        assert!(
            touched_mirror,
            "应当请求过 /sessions/external-mirror 建镜像记录，实际请求: {bodies:?}"
        );
    });
}
