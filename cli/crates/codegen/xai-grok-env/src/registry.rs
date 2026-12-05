pub const FIRST_PARTY_CREDENTIAL_ENV_VARS: &[&str] = &[
    // 我们的品牌前缀。`brand_env_os` 优先读 `OAW_*` 并回退 `GROK_*`，所以两套都要列：
    // 漏掉 `OAW_*` 会让用户设的凭据逃过这里的脱敏与隔离。
    "OAW_AUTH",
    "OAW_AUTH_PATH",
    "GROK_AUTH",
    "GROK_AUTH_PATH",
    "XAI_API_KEY",
    "GROK_DEPLOYMENT_KEY",
    "GROK_CODE_XAI_API_KEY",
    "GROK_EXTRA_AUTH_KEY",
    "GROK_TRACE_UPLOAD_CREDENTIALS_FILE",
    "OTEL_EXPORTER_OTLP_HEADERS",
    "GROK_INTERNAL_OTLP_HEADERS",
];

fn parse_bool(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" | "enabled" => Some(true),
        "0" | "false" | "no" | "off" | "disabled" => Some(false),
        _ => None,
    }
}

pub fn env_bool(name: &str) -> Option<bool> {
    parse_bool(&std::env::var(name).ok()?)
}

pub fn env_string(name: &str) -> Option<String> {
    let value = std::env::var(name).ok()?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// [`env_string`] over a **brand** variable: `OAW_<suffix>` first, `GROK_<suffix>` as the
/// transition fallback.
///
/// 用来读那些「名字里带品牌、值又是运维真正要设的」变量 —— 尤其是 `[endpoints]` 的
/// 一整排 base URL。它们的值决定 CLI 连哪个网关，`OAW_*` 若不生效，自建网关就只能靠
/// 改 `config.toml`，运维脚本里 export 的变量全部静默失效。
///
/// 传的是**后缀**（`"MODELS_BASE_URL"`），不是完整变量名：前缀只由
/// [`xai_dirs::brand`] 决定，这里不再拼一份。
///
/// 逐个前缀试，而不是先让 `brand_env_os` 挑一个再 trim：`brand_env_os` 只把**空串**
/// 当未设置，`OAW_FOO="   "` 会让它返回 `Some("   ")`。如果这里只在拿到值之后 trim，
/// 纯空白的 `OAW_*` 就会把有值的 `GROK_*` 遮掉 —— 症状是「我明明 export 了，却没生效」。
pub fn brand_env_string(suffix: &str) -> Option<String> {
    for prefix in [
        xai_dirs::brand::ENV_PREFIX,
        xai_dirs::brand::LEGACY_ENV_PREFIX,
    ] {
        let Some(value) = std::env::var_os(format!("{prefix}_{suffix}")) else {
            continue;
        };
        let value = value.to_string_lossy();
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    None
}

/// [`env_bool`] over a brand variable; same `OAW_*` → `GROK_*` fallback as
/// [`brand_env_string`].
pub fn brand_env_bool(suffix: &str) -> Option<bool> {
    brand_env_string(suffix).and_then(|v| parse_bool(&v))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EnvVarGuard;

    #[test]
    fn parse_bool_reads_known_spellings() {
        for on in ["1", "true", "YES", "On", "enabled"] {
            assert_eq!(parse_bool(on), Some(true), "{on}");
        }
        for off in ["0", "false", "NO", "Off", "disabled"] {
            assert_eq!(parse_bool(off), Some(false), "{off}");
        }
        for none in ["", "  ", "maybe", "2"] {
            assert_eq!(parse_bool(none), None, "{none:?}");
        }
    }

    #[test]
    fn env_string_trims_and_treats_blank_as_unset() {
        let guard = EnvVarGuard::set("GROK_TEST_ENV_STRING", "  hi  ");
        assert_eq!(env_string("GROK_TEST_ENV_STRING"), Some("hi".to_string()));
        guard.set_value("   ");
        assert_eq!(env_string("GROK_TEST_ENV_STRING"), None);
    }

    /// 品牌变量必须是「`OAW_*` 优先、`GROK_*` 回退」，而不是反过来。
    ///
    /// 顺序反了不会报错，只会让运维在 `OAW_MODELS_BASE_URL` 里设的值被一个残留的
    /// `GROK_MODELS_BASE_URL` 静默盖掉 —— 正是这类「看起来生效了」的错最难查。
    #[test]
    fn brand_env_string_prefers_the_new_prefix_and_falls_back() {
        let guard = EnvVarGuard::set("OAW_TEST_BRAND_ENV", "from-oaw")
            .and_set("GROK_TEST_BRAND_ENV", "from-grok");
        assert_eq!(
            brand_env_string("TEST_BRAND_ENV"),
            Some("from-oaw".to_string()),
            "OAW_* must win over GROK_*"
        );
        // 只留旧名时必须回退，否则过渡期所有存量部署都会读不到自己的配置。
        let guard = guard.and_remove("OAW_TEST_BRAND_ENV");
        assert_eq!(
            brand_env_string("TEST_BRAND_ENV"),
            Some("from-grok".to_string()),
            "GROK_* must still be read when OAW_* is unset"
        );
        drop(guard);
        assert_eq!(brand_env_string("TEST_BRAND_ENV"), None);
    }

    /// 空值等同未设置 —— 与 `brand_env_os` 的语义一致，且不能让空 `OAW_*` 遮住有值的 `GROK_*`。
    #[test]
    fn brand_env_string_treats_blank_as_unset_and_keeps_the_fallback() {
        let guard = EnvVarGuard::set("OAW_TEST_BRAND_BLANK", "   ")
            .and_set("GROK_TEST_BRAND_BLANK", "from-grok");
        assert_eq!(
            brand_env_string("TEST_BRAND_BLANK"),
            Some("from-grok".to_string()),
            "a blank OAW_* must not shadow a set GROK_*"
        );
        drop(guard);
    }

    #[test]
    fn brand_env_bool_reads_the_brand_prefix() {
        let guard = EnvVarGuard::set("OAW_TEST_BRAND_BOOL", "yes");
        assert_eq!(brand_env_bool("TEST_BRAND_BOOL"), Some(true));
        guard.set_value("off");
        assert_eq!(brand_env_bool("TEST_BRAND_BOOL"), Some(false));
        guard.set_value("maybe");
        assert_eq!(brand_env_bool("TEST_BRAND_BOOL"), None);
    }
}
