//! For a token that is not a JWT, `parse_jwt_expiration` returns `None` and `is_jwt_expired_or_near` returns `false`.

use chrono::{DateTime, Duration, Utc};
use serde::Deserialize;

#[derive(Deserialize)]
struct Claims {
    exp: Option<i64>,
    sub: Option<String>,
}

/// Install the process-level `jsonwebtoken` CryptoProvider exactly once.
///
/// 为什么需要它：本 crate 同时启用了 `jsonwebtoken` 的 `rust_crypto`（自己的声明）与
/// `aws_lc_rs`（`xai-file-utils → gcloud-storage → gcloud-auth` 的 `jwt-aws-lc-rs`
/// 拉进来的）。`jsonwebtoken` 10.x 的 `get_default()` 只在**恰好一个** crypto 特性
/// 开启时才自动选 provider；两个都开时它退化成 panic stub，除非有人显式
/// `install_default()`。症状是「单独跑某个测试模块能过、全量跑必挂」—— 谁先碰到 JWT
/// 谁决定命运。
///
/// 放在这里而不是各调用点：`install_default` 全进程只能成功一次（重复调用返回 `Err`，
/// 无害），用一个 `Once` 统一兜住，比在每个调用点各写一遍可靠。
pub fn ensure_crypto_provider() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let _ = jsonwebtoken::crypto::rust_crypto::DEFAULT_PROVIDER.install_default();
    });
}

pub fn parse_jwt_expiration(token: &str) -> Option<DateTime<Utc>> {
    ensure_crypto_provider();
    jsonwebtoken::dangerous::insecure_decode::<Claims>(token)
        .ok()
        .and_then(|data| data.claims.exp)
        .and_then(|ts| DateTime::from_timestamp(ts, 0))
}

/// The `sub` claim, the account id the issuer knows the user by. `None` for a token that is not a JWT or has no subject
pub fn parse_jwt_subject(token: &str) -> Option<String> {
    ensure_crypto_provider();
    jsonwebtoken::dangerous::insecure_decode::<Claims>(token)
        .ok()
        .and_then(|data| data.claims.sub)
        .filter(|sub| !sub.is_empty())
}

pub fn is_jwt_expired_or_near(token: &str, threshold: Duration) -> bool {
    parse_jwt_expiration(token)
        .map(|exp| exp <= Utc::now() + threshold)
        .unwrap_or(false)
}

/// An unsigned JWT carrying `payload_json`; claims are read without checking the signature.
#[cfg(test)]
pub(crate) fn build_test_jwt(payload_json: &str) -> String {
    use base64::Engine;
    let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let header = enc.encode(r#"{"alg":"RS256","typ":"JWT"}"#);
    let payload = enc.encode(payload_json);
    format!("{header}.{payload}.fake-signature")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_jwt_subject_reads_the_sub_claim() {
        let token = build_test_jwt(r#"{"sub":"auth0|user_1","exp":1772575524}"#);
        assert_eq!(Some("auth0|user_1".to_owned()), parse_jwt_subject(&token));
        assert_eq!(None, parse_jwt_subject(&build_test_jwt(r#"{"exp":1}"#)));
    }

    /// Tokens with an `aud` claim must parse successfully.
    /// `jsonwebtoken::Validation::default()` enables audience validation which silently rejects these tokens unless `validate_aud = false` is set.
    #[test]
    fn parses_jwt_with_aud_claim() {
        let token = build_test_jwt(r#"{"aud":["some-audience"],"exp":1772575524}"#);
        let exp = parse_jwt_expiration(&token);
        assert_eq!(exp.unwrap().timestamp(), 1772575524);
    }
}
