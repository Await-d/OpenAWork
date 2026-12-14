//! 投递结果的分类与重试节奏。
//!
//! 分类的每一条都对应契约（`.agentdocs/runtime/261208-CLI双模接入与首启引导方案/L2-protocol.md`）
//! 里的一个状态码。**分类错了比重试次数错了更贵**：把 `run_closed` 当可重试会让 CLI
//! 无限重发同一轮已收尾的事件，把 `cli_key_absent` 当可重试会让运维问题伪装成网络抖动。

use std::time::Duration;

/// 单次投递的最多尝试次数（含首次）。
pub const MAX_ATTEMPTS: u32 = 5;

const BASE_DELAY_MS: u64 = 100;
const MAX_DELAY_MS: u64 = 3_200;

/// 一次投递尝试的结局。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeliveryOutcome {
    /// 2xx：全部接受，或全部是重复（都算送达）。
    Accepted,
    /// 409 `cursor_gap`：CLI 要从 `expected` 起重发。
    CursorGap { expected: u64, got: u64 },
    /// 409 `run_closed`：这一轮已收到 bookend，**不能重试**（新一轮要用新 id）。
    RunClosed,
    /// 请求本身有问题（400 / 401 / 503 缺 key）：重试只会重复失败。
    Fatal { status: u16, message: String },
    /// 5xx / 网络错误：可重试。
    Retryable { message: String },
}

impl DeliveryOutcome {
    pub fn is_accepted(&self) -> bool {
        matches!(self, Self::Accepted)
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::Retryable { .. })
    }
}

/// 第 `attempt` 次失败后的等待时长（`attempt` 从 0 起）。
///
/// 100 → 200 → 400 → 800 → 1600，封顶 3200ms。指数退避的理由：网关重启时全量 CLI
/// 同时重连，固定间隔会让它们一直同步撞在一起。
pub fn backoff_delay(attempt: u32) -> Duration {
    // `min(5)` 防止移位溢出：1 << 5 = 32，已远超 MAX_DELAY_MS，再大没有意义。
    let factor = 1u64 << attempt.min(5);
    Duration::from_millis(BASE_DELAY_MS.saturating_mul(factor).min(MAX_DELAY_MS))
}

/// HTTP 状态码 + 响应体 → 结局。
///
/// 响应体沿用网关既有的 `ApiError` 形状：`{ name, data: { message, code, expected?, got? } }`。
/// 解析失败不 panic：拿不到 `data.code` 时按状态码归类，比整条投递失败要好。
pub fn classify(status: u16, body: &str) -> DeliveryOutcome {
    if (200..300).contains(&status) {
        return DeliveryOutcome::Accepted;
    }

    let parsed: serde_json::Value = serde_json::from_str(body).unwrap_or(serde_json::Value::Null);
    let code = parsed
        .pointer("/data/code")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    let message = parsed
        .pointer("/data/message")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(body)
        .to_owned();

    match (status, code) {
        (409, "cursor_gap") => DeliveryOutcome::CursorGap {
            expected: parsed
                .pointer("/data/expected")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
            got: parsed
                .pointer("/data/got")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0),
        },
        (409, "run_closed") => DeliveryOutcome::RunClosed,
        // 503 是 5xx，但「网关没配 CLI key」是运维问题，重试一万次也不会好。
        // 必须排在 5xx 兜底之前。
        (503, "cli_key_absent") => DeliveryOutcome::Fatal { status, message },
        (500..=599, _) => DeliveryOutcome::Retryable { message },
        _ => DeliveryOutcome::Fatal { status, message },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn two_xx_is_accepted() {
        assert_eq!(classify(200, "{}"), DeliveryOutcome::Accepted);
        assert_eq!(classify(204, ""), DeliveryOutcome::Accepted);
    }

    #[test]
    fn cursor_gap_carries_expected_and_got() {
        let body = r#"{"name":"Conflict","data":{"message":"expected seq 2, got 3","code":"cursor_gap","expected":2,"got":3}}"#;
        assert_eq!(
            classify(409, body),
            DeliveryOutcome::CursorGap {
                expected: 2,
                got: 3
            }
        );
    }

    #[test]
    fn run_closed_is_not_retryable() {
        let body = r#"{"name":"Conflict","data":{"message":"already closed","code":"run_closed"}}"#;
        let outcome = classify(409, body);
        assert_eq!(outcome, DeliveryOutcome::RunClosed);
        assert!(!outcome.is_retryable(), "重试会无限重发已收尾的一轮");
    }

    #[test]
    fn missing_cli_key_is_fatal_despite_being_5xx() {
        let body = r#"{"name":"InternalError","data":{"message":"set OPENAWORK_CLI_API_KEY","code":"cli_key_absent"}}"#;
        let outcome = classify(503, body);
        assert!(
            matches!(outcome, DeliveryOutcome::Fatal { status: 503, .. }),
            "运维问题不该被当成网络抖动反复重试: {outcome:?}"
        );
    }

    #[test]
    fn plain_5xx_is_retryable() {
        assert!(classify(500, "").is_retryable());
        assert!(classify(502, "bad gateway").is_retryable());
    }

    #[test]
    fn client_errors_are_fatal() {
        assert!(matches!(
            classify(400, r#"{"name":"BadRequest","data":{"message":"bad"}}"#),
            DeliveryOutcome::Fatal { status: 400, .. }
        ));
        assert!(matches!(
            classify(401, r#"{"name":"Unauthorized","data":{"message":"no"}}"#),
            DeliveryOutcome::Fatal { status: 401, .. }
        ));
    }

    #[test]
    fn unparseable_body_falls_back_to_status_code() {
        // 网关被反代挡住时可能返回 HTML 错误页 —— 不能因此 panic 或误判成成功。
        assert!(classify(502, "<html>bad gateway</html>").is_retryable());
        assert!(matches!(
            classify(400, "<html>bad request</html>"),
            DeliveryOutcome::Fatal { status: 400, .. }
        ));
    }

    #[test]
    fn backoff_doubles_and_caps() {
        assert_eq!(backoff_delay(0), Duration::from_millis(100));
        assert_eq!(backoff_delay(1), Duration::from_millis(200));
        assert_eq!(backoff_delay(2), Duration::from_millis(400));
        assert_eq!(backoff_delay(3), Duration::from_millis(800));
        assert_eq!(backoff_delay(4), Duration::from_millis(1_600));
        assert_eq!(backoff_delay(5), Duration::from_millis(3_200));
        // 封顶后不再增长，也不会因移位溢出而回绕。
        assert_eq!(backoff_delay(6), Duration::from_millis(3_200));
        assert_eq!(backoff_delay(u32::MAX), Duration::from_millis(3_200));
    }
}
