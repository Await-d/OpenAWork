//! 为什么存在：`src/` 里的 29 个单元测试全是纯逻辑（分类函数、退避表、序列化形状），
//! 没有一条真正执行过 [`GatewayClient::deliver`] 的重试循环 —— 分类正确不等于
//! **循环会不会用它**正确。这里起一个可编排应答的真实 HTTP/1.1 服务器，让 reqwest
//! 的请求真的走一遍 `deliver`，并用**请求计数**而不是返回值来证明「重试了 / 没重试」。
//!
//! 两个最贵的失败模式都在这里钉死：
//! - `503 cli_key_absent` 被当 5xx 重试 → 运维配置错误伪装成网络抖动，白等一整套退避后照样失败；
//! - `409 cursor_gap` 被重试 → CLI 反复重发同一段事件，永远追不上网关游标。
//!
//! 刻意不做的：不起 TLS、不测网关真实实现。本文件只验证本 crate 的客户端契约。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pretty_assertions::assert_eq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use xai_grok_gateway_client::{BatchItem, DeliveryOutcome, ExternalEventsBatch, GatewayClient};

const SESSION_ID: &str = "sess-1";

/// 网关成功应答的形状（accepted / duplicates / cursor 三件套）。
const ACCEPTED_BODY: &str =
    r#"{"accepted":1,"duplicates":0,"cursor":{"clientRequestId":"r","seq":1}}"#;

/// 一次投递的完整请求体。
fn sample_batch() -> ExternalEventsBatch {
    ExternalEventsBatch::cli(
        "run-1",
        vec![
            BatchItem::event(1, serde_json::json!({ "type": "text_delta", "text": "hi" })),
            BatchItem::bookend(2, "run_completed"),
        ],
    )
}

/// 一条预先编排的应答。
struct Reply {
    status: u16,
    body: &'static str,
}

impl Reply {
    fn json(status: u16, body: &'static str) -> Self {
        Self { status, body }
    }

    /// 只收请求、永不回包。`status = 0` 是哨兵，不参与真实状态码比较。
    ///
    /// 这条路径存在的理由：单次超时封不住它。若只有 `REQUEST_TIMEOUT`，
    /// 5 次尝试 × 5 秒 = 25 秒，网关挂住就能把本地执行拖住半分钟。
    fn hang() -> Self {
        Self {
            status: 0,
            body: "",
        }
    }
}

/// 按脚本顺序应答的最小 HTTP 服务器，记录它收到的每一个请求。
struct CannedServer {
    base_url: String,
    hits: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<(String, String)>>>,
    task: tokio::task::JoinHandle<()>,
}

impl CannedServer {
    async fn start(script: Vec<Reply>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("绑定临时端口");
        let base_url = format!("http://{}", listener.local_addr().expect("读取本地地址"));

        let hits = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let script = Arc::new(Mutex::new(VecDeque::from(script)));

        let task = tokio::spawn({
            let hits = Arc::clone(&hits);
            let requests = Arc::clone(&requests);
            let script = Arc::clone(&script);
            async move {
                loop {
                    let Ok((mut stream, _peer)) = listener.accept().await else {
                        return;
                    };
                    let hits = Arc::clone(&hits);
                    let requests = Arc::clone(&requests);
                    let script = Arc::clone(&script);
                    tokio::spawn(async move {
                        let Some((path, body)) = read_request(&mut stream).await else {
                            return;
                        };
                        // 先记账再应答：客户端拿到响应时计数一定已经落地，测试无需 sleep 等竞态。
                        hits.fetch_add(1, Ordering::SeqCst);
                        requests.lock().expect("requests 互斥锁").push((path, body));

                        // 脚本耗尽后沿用成功应答：万一某条「不该重试」的路径真的重试了，
                        // 多出来的请求会被正常应答而不是把客户端吊到超时 ——
                        // 让失败断言在计数上先炸，而不是变成一个 5 秒的挂起。
                        let reply = script
                            .lock()
                            .expect("script 互斥锁")
                            .pop_front()
                            .unwrap_or_else(|| Reply::json(200, ACCEPTED_BODY));

                        if reply.status == 0 {
                            // 保持连接打开但永不回包。不能 drop(stream)：那会变成
                            // 「连接重置」，客户端立刻拿到一个可重试错误，测不到超时。
                            // pending 永不返回，stream 在整个等待期间保持存活。
                            std::future::pending::<()>().await;
                        } else {
                            write_response(&mut stream, &reply).await;
                        }
                    });
                }
            }
        });

        Self {
            base_url,
            hits,
            requests,
            task,
        }
    }

    fn hits(&self) -> usize {
        self.hits.load(Ordering::SeqCst)
    }

    fn requests(&self) -> Vec<(String, String)> {
        self.requests.lock().expect("requests 互斥锁").clone()
    }
}

impl Drop for CannedServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// 读到 header 结束 + `Content-Length` 声明的 body 为止。
///
/// 只实现测试需要的子集：不解析 chunked、不处理 header 折叠、不跟随 keep-alive
/// （应答里固定 `Connection: close`，每个请求一条连接）。
async fn read_request(stream: &mut TcpStream) -> Option<(String, String)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 1024];

    let head_end = loop {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..read]);
        if let Some(position) = find_head_end(&buf) {
            break position;
        }
    };

    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let content_length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            if name.eq_ignore_ascii_case("content-length") {
                value.trim().parse::<usize>().ok()
            } else {
                None
            }
        })
        .unwrap_or(0);

    let body_start = head_end + 4;
    while buf.len() < body_start + content_length {
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..read]);
    }

    let path = head.lines().next()?.split_whitespace().nth(1)?.to_owned();
    let body = String::from_utf8_lossy(&buf[body_start..]).into_owned();
    Some((path, body))
}

fn find_head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|window| window == b"\r\n\r\n")
}

async fn write_response(stream: &mut TcpStream, reply: &Reply) {
    let head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        reply.status,
        reason_phrase(reply.status),
        reply.body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(reply.body.as_bytes()).await;
    let _ = stream.flush().await;
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        409 => "Conflict",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Unknown",
    }
}

#[tokio::test]
async fn accepted_200_sends_exactly_one_request() {
    let server = CannedServer::start(vec![Reply::json(200, ACCEPTED_BODY)]).await;
    let client = GatewayClient::new(&server.base_url, "test-key");

    let outcome = client.deliver(SESSION_ID, &sample_batch()).await;

    assert_eq!(outcome, DeliveryOutcome::Accepted);
    assert_eq!(server.hits(), 1, "一次成功投递只该发一个请求");

    // 顺带钉住线上形状：路径拼对了、body 真的是那个批次（而不是空壳或错误字段名）。
    let requests = server.requests();
    let (path, body) = requests.first().expect("服务器应当收到一个请求");
    assert_eq!(path, &format!("/sessions/{SESSION_ID}/external-events"));
    let sent: serde_json::Value = serde_json::from_str(body).expect("请求体是 JSON");
    assert_eq!(sent["clientRequestId"], "run-1");
    assert_eq!(sent["events"][1]["bookend"]["kind"], "run_completed");
}

#[tokio::test]
async fn transient_5xx_is_retried_once_then_succeeds() {
    let server = CannedServer::start(vec![
        Reply::json(
            500,
            r#"{"name":"InternalError","data":{"code":"boom","message":"transient"}}"#,
        ),
        Reply::json(200, ACCEPTED_BODY),
    ])
    .await;
    let client = GatewayClient::new(&server.base_url, "test-key");

    let outcome = client.deliver(SESSION_ID, &sample_batch()).await;

    assert_eq!(outcome, DeliveryOutcome::Accepted);
    assert_eq!(server.hits(), 2, "5xx 之后必须重试一次，且只重试一次");
}

#[tokio::test]
async fn cli_key_absent_is_fatal_and_never_retried() {
    let server = CannedServer::start(vec![Reply::json(
        503,
        r#"{"name":"InternalError","data":{"code":"cli_key_absent","message":"set OPENAWORK_CLI_API_KEY"}}"#,
    )])
    .await;
    let client = GatewayClient::new(&server.base_url, "test-key");

    let outcome = client.deliver(SESSION_ID, &sample_batch()).await;

    // 503 是 5xx，但这是运维配置错误：重试只会把问题伪装成网络抖动。
    assert!(
        matches!(outcome, DeliveryOutcome::Fatal { status: 503, .. }),
        "缺 CLI key 必须是 Fatal: {outcome:?}"
    );
    assert_eq!(server.hits(), 1, "Fatal 不该重试");
}

#[tokio::test]
async fn cursor_gap_is_not_retried() {
    let server = CannedServer::start(vec![Reply::json(
        409,
        r#"{"name":"Conflict","data":{"code":"cursor_gap","expected":2,"got":5}}"#,
    )])
    .await;
    let client = GatewayClient::new(&server.base_url, "test-key");

    let outcome = client.deliver(SESSION_ID, &sample_batch()).await;

    // 重发是调用方按 expected 重排事件后的事，客户端自己重试只会重复同一个 gap。
    assert_eq!(
        outcome,
        DeliveryOutcome::CursorGap {
            expected: 2,
            got: 5
        }
    );
    assert_eq!(server.hits(), 1, "CursorGap 不该重试");
}

#[tokio::test]
async fn connection_refused_exhausts_retries_and_reports_retryable() {
    // 先占一个端口再立刻释放：既保证该端口上没人监听，也不会撞上别的测试的临时端口。
    let port = {
        let probe = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("绑定探测端口");
        probe.local_addr().expect("读取探测地址").port()
    };
    let client = GatewayClient::new(&format!("http://127.0.0.1:{port}"), "test-key");

    let started = Instant::now();
    let outcome = client.deliver(SESSION_ID, &sample_batch()).await;
    let elapsed = started.elapsed();

    assert!(
        matches!(outcome, DeliveryOutcome::Retryable { .. }),
        "连接失败应耗尽重试后返回 Retryable: {outcome:?}"
    );
    // 5 次尝试 = 4 次退避 100 + 200 + 400 + 800 = 1500ms。这条断言证明它真的等完了
    // 整个退避表，而不是第一次失败就放弃（连接本身是 0ms 的 ECONNREFUSED）。
    assert!(
        elapsed >= Duration::from_millis(1400),
        "退避没有被执行完，只等了 {elapsed:?}"
    );
}

/// 网关接受连接却永不回包时，`deliver` 必须被**总预算**封住，而不是 5 次 × 5 秒单次超时。
///
/// 这条是 `REQUEST_TIMEOUT` 单独存在时的漏洞：它只约束一次尝试，5 次就是 25 秒。
/// 预算压到 300ms 后，断言两件事 —— 结局是可重试（不是 panic、不是 Fatal），
/// 且墙钟远低于任何一次单次超时。
#[tokio::test]
async fn a_hanging_gateway_is_bounded_by_the_total_budget() {
    let server = CannedServer::start(vec![Reply::hang(), Reply::hang(), Reply::hang()]).await;
    let client = GatewayClient::new(&server.base_url, "k")
        .with_total_budget(Duration::from_millis(300));

    let started = Instant::now();
    let outcome = client.deliver(SESSION_ID, &sample_batch()).await;
    let elapsed = started.elapsed();

    assert!(
        matches!(outcome, DeliveryOutcome::Retryable { .. }),
        "挂住的网关必须归为可重试（调用方可以塞回缓冲），实际 {outcome:?}"
    );
    assert!(
        elapsed < Duration::from_secs(2),
        "300ms 预算必须封住等待，实际 {elapsed:?} —— 若接近 5s 说明单次超时没接上预算"
    );
    assert!(
        server.hits() >= 1,
        "预算内至少应发出一次请求，实际 {} 次",
        server.hits()
    );
}
