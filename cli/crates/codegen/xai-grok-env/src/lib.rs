#![allow(
    unused_imports,
    unused_variables,
    unused_mut,
    unreachable_code,
    dead_code
)]
#![deny(clippy::indexing_slicing)]
mod registry;
pub use registry::{
    FIRST_PARTY_CREDENTIAL_ENV_VARS, brand_env_bool, brand_env_string, env_bool, env_string,
};
/// The endpoint set for one backend environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GrokBuildEndpoints {
    pub cli_chat_proxy_base_url: &'static str,
    pub asset_server_url: &'static str,
    pub relay_ws_url: &'static str,
    pub gateway_ws_url: &'static str,
    pub ws_origin: &'static str,
}
const PRODUCTION_ENDPOINTS: GrokBuildEndpoints = GrokBuildEndpoints {
    cli_chat_proxy_base_url: "https://cli-chat-proxy.grok.com/v1",
    asset_server_url: "https://assets.grok.com",
    relay_ws_url: "wss://code.grok.com/ws/code-agent",
    gateway_ws_url: "wss://grok.com/ws/gw/",
    ws_origin: "https://grok.com",
};
pub const PROD_CLI_CHAT_PROXY_BASE_URL: &str = PRODUCTION_ENDPOINTS.cli_chat_proxy_base_url;
pub const PROD_ASSET_SERVER_URL: &str = PRODUCTION_ENDPOINTS.asset_server_url;
pub const PROD_RELAY_WS_URL: &str = PRODUCTION_ENDPOINTS.relay_ws_url;
pub const PROD_GATEWAY_WS_URL: &str = PRODUCTION_ENDPOINTS.gateway_ws_url;
pub const PROD_WS_ORIGIN: &str = PRODUCTION_ENDPOINTS.ws_origin;
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GrokBuildEnvironment {
    #[default]
    Production,
}
impl GrokBuildEnvironment {
    pub fn from_flags(_dev: bool, _staging: bool) -> Self {
        GrokBuildEnvironment::Production
    }
    /// Indicator string for display; `None` for Production.
    pub fn indicator(&self) -> Option<&'static str> {
        match self {
            GrokBuildEnvironment::Production => None,
        }
    }
    pub fn is_production(&self) -> bool {
        matches!(self, GrokBuildEnvironment::Production)
    }
    /// 环境名后缀（`PRODUCTION`），**不带品牌前缀**。
    ///
    /// 品牌前缀由 [`crate::brand_env_string`] 决定（`OAW_` 优先、`GROK_` 回退），
    /// 这里只负责 `PRODUCTION` 这一段。原先这里返回的是拼好的
    /// `"GROK_PRODUCTION"`，`resolve` 再拿它去做 `std::env::var` —— 绕过了品牌回退，
    /// 于是运维脚本里 export 的 `OAW_PRODUCTION_WS_URL` 静默失效：leader/relay
    /// 模式照旧连 grok.com，而变量明明设了。这条路径只影响 relay/leader
    /// （普通会话走 `[endpoints]` 的 `proxy_url()`），所以症状很窄、更难发现。
    fn env_suffix(&self) -> &'static str {
        match self {
            GrokBuildEnvironment::Production => "PRODUCTION",
        }
    }
    /// Compiled endpoint set for this environment (production by default).
    pub fn endpoints(&self) -> GrokBuildEndpoints {
        match self {
            GrokBuildEnvironment::Production => PRODUCTION_ENDPOINTS,
        }
    }
    /// Env-var override when set, else the compiled endpoint.
    ///
    /// 两种拼写都认：`OAW_PRODUCTION<suffix>`（新，品牌一致）与
    /// `GROK_PRODUCTION<suffix>`（存量部署的过渡兼容）。
    ///
    /// `var_suffix` **自带前导下划线**（调用点传的是 `"_WS_URL"`），所以这里只拼
    /// 后缀、不再补 `_` —— 补了就变成 `OAW_PRODUCTION__WS_URL`（双下划线），
    /// 变量名对不上，覆盖静默失效。这个错抓得很晚：单元测试断言「只设新前缀必须
    /// 生效」时才会红，而没有任何一处读旧名会因此报错。
    fn resolve(&self, var_suffix: &str, compiled: &'static str) -> String {
        crate::brand_env_string(&format!("{}{var_suffix}", self.env_suffix()))
            .unwrap_or_else(|| compiled.to_string())
    }
    pub fn cli_chat_proxy_base_url(&self) -> String {
        self.resolve(
            "_CLI_CHAT_PROXY_BASE_URL",
            self.endpoints().cli_chat_proxy_base_url,
        )
    }
    pub fn ws_origin(&self) -> String {
        self.resolve("_WS_ORIGIN", self.endpoints().ws_origin)
    }
    pub fn asset_server_url(&self) -> String {
        self.resolve("_ASSET_SERVER_URL", self.endpoints().asset_server_url)
    }
    /// The relay WebSocket URL (Web Frontend at `grok.com/code` driving a local agent).
    /// Not the cloud-sandbox gateway ([`Self::gateway_ws_url`]); the two speak different protocols.
    pub fn relay_ws_url(&self) -> String {
        self.resolve("_WS_URL", self.endpoints().relay_ws_url)
    }
    /// The gateway WebSocket URL for `/cloud new` sandboxes. The shell's
    /// `GROK_GATEWAY_URL` opt-in takes precedence.
    pub fn gateway_ws_url(&self) -> String {
        self.resolve("_GATEWAY_WS_URL", self.endpoints().gateway_ws_url)
    }
}
impl std::fmt::Display for GrokBuildEnvironment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            GrokBuildEnvironment::Production => write!(f, "production"),
        }
    }
}
/// Serializes env-var mutation across tests; `std::env` is process-global.
#[cfg(any(test, feature = "test-support"))]
static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
#[cfg(any(test, feature = "test-support"))]
thread_local! {
    /// Set while this thread owns [`ENV_LOCK`].
    /// `ENV_LOCK` is not reentrant, so without this a second guard on one thread blocks forever on the first guard's lock.
    static ENV_LOCK_HELD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
#[cfg(any(test, feature = "test-support"))]
fn env_lock() -> std::sync::MutexGuard<'static, ()> {
    assert!(
        !ENV_LOCK_HELD.get(),
        "EnvVarGuard: this thread already holds a live guard. Stacking guards \
         self-deadlocks on the non-reentrant ENV_LOCK; chain the extra keys \
         onto the first guard with `and_set`/`and_remove` instead."
    );
    let lock = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    ENV_LOCK_HELD.set(true);
    lock
}
/// RAII env-var override for tests: constructors snapshot the prior value under [`ENV_LOCK`], `Drop` restores it, panics included.
/// A guard owns [`ENV_LOCK`] for its whole lifetime, so one thread can only ever hold one.
/// To override several keys at once, chain [`Self::and_set`] / [`Self::and_remove`] onto a single guard.
#[cfg(any(test, feature = "test-support"))]
pub struct EnvVarGuard {
    /// The constructor's key; [`Self::set_value`] targets it.
    key: &'static str,
    /// Every overridden key with its pre-guard value, restored in reverse.
    restore: Vec<(&'static str, Option<String>)>,
    _lock: std::sync::MutexGuard<'static, ()>,
}
#[cfg(any(test, feature = "test-support"))]
impl EnvVarGuard {
    pub fn set(key: &'static str, value: &str) -> Self {
        Self::acquire(key).override_var(key, Some(value))
    }
    pub fn remove(key: &'static str) -> Self {
        Self::acquire(key).override_var(key, None)
    }
    /// Override a further key under this guard's existing lock.
    #[must_use]
    pub fn and_set(self, key: &'static str, value: &str) -> Self {
        self.override_var(key, Some(value))
    }
    /// Unset a further key under this guard's existing lock.
    #[must_use]
    pub fn and_remove(self, key: &'static str) -> Self {
        self.override_var(key, None)
    }
    fn acquire(key: &'static str) -> Self {
        Self {
            key,
            restore: Vec::new(),
            _lock: env_lock(),
        }
    }
    fn override_var(mut self, key: &'static str, value: Option<&str>) -> Self {
        self.restore.push((key, std::env::var(key).ok()));
        match value {
            Some(value) => unsafe { std::env::set_var(key, value) },
            None => unsafe { std::env::remove_var(key) },
        }
        self
    }
    /// Update the value while still holding the env lock.
    pub fn set_value(&self, value: &str) {
        unsafe { std::env::set_var(self.key, value) };
    }
}
#[cfg(any(test, feature = "test-support"))]
impl Drop for EnvVarGuard {
    fn drop(&mut self) {
        for (key, prev) in self.restore.drain(..).rev() {
            match prev {
                Some(prev) => unsafe { std::env::set_var(key, prev) },
                None => unsafe { std::env::remove_var(key) },
            }
        }
        ENV_LOCK_HELD.set(false);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    /// 环境变量的两套拼写都是运维接口，必须都读得到。
    ///
    /// 这条测试原来断言的是 `env_prefix() == "GROK_PRODUCTION"` —— 用字面量锁住前缀。
    /// 那种写法能过，却测不出真正要保证的东西：`resolve` 当时走的是裸
    /// `std::env::var("GROK_PRODUCTION_...")`，`OAW_PRODUCTION_*` 完全不生效。
    /// 改成断言**行为**（新前缀生效、旧前缀仍兼容、都没设时回落编译期默认）。
    #[test]
    fn endpoint_overrides_accept_both_brand_spellings() {
        let env = GrokBuildEnvironment::Production;
        assert_eq!(env.env_suffix(), "PRODUCTION");

        // 都没设 → 编译期默认。
        let guard = EnvVarGuard::remove("OAW_PRODUCTION_WS_URL")
            .and_remove("GROK_PRODUCTION_WS_URL");
        assert_eq!(env.relay_ws_url(), PROD_RELAY_WS_URL);

        // 只设新前缀 → 必须生效。
        let guard = guard.and_set("OAW_PRODUCTION_WS_URL", "wss://oaw.example/ws");
        assert_eq!(env.relay_ws_url(), "wss://oaw.example/ws");

        // 两个都设 → 新前缀优先，不能被残留的旧值盖掉。
        let guard = guard.and_set("GROK_PRODUCTION_WS_URL", "wss://legacy.example/ws");
        assert_eq!(
            env.relay_ws_url(),
            "wss://oaw.example/ws",
            "OAW_* must win over GROK_*"
        );

        // 只留旧前缀 → 过渡期必须仍可读，否则存量部署全部失去覆盖能力。
        let guard = guard.and_remove("OAW_PRODUCTION_WS_URL");
        assert_eq!(env.relay_ws_url(), "wss://legacy.example/ws");
        drop(guard);

        // 每个端点各自独立解析，别把 ws_url 的覆盖串到 gateway 上。
        assert_eq!(env.gateway_ws_url(), PROD_GATEWAY_WS_URL);
        assert_eq!(env.ws_origin(), PROD_WS_ORIGIN);
    }
    #[test]
    fn env_var_guard_set_value_updates_then_restores_on_drop() {
        const KEY: &str = "XAI_GROK_ENV_VAR_GUARD_SET_VALUE_PROBE";
        let before = std::env::var(KEY).ok();
        {
            let guard = EnvVarGuard::set(KEY, "initial");
            assert_eq!(std::env::var(KEY).ok().as_deref(), Some("initial"));
            guard.set_value("updated");
            assert_eq!(
                std::env::var(KEY).ok().as_deref(),
                Some("updated"),
                "set_value must update the env var while the guard is live"
            );
        }
        assert_eq!(
            std::env::var(KEY).ok(),
            before,
            "Drop must restore the pre-guard snapshot (was {before:?})"
        );
    }
    #[test]
    fn env_var_guard_chains_keys_under_one_lock_and_restores_all() {
        const A: &str = "XAI_GROK_ENV_VAR_GUARD_CHAIN_A_PROBE";
        const B: &str = "XAI_GROK_ENV_VAR_GUARD_CHAIN_B_PROBE";
        {
            let _guard = EnvVarGuard::set(A, "first")
                .and_set(B, "b")
                .and_set(A, "second")
                .and_remove(B);
            assert_eq!(std::env::var(A).ok().as_deref(), Some("second"));
            assert!(std::env::var(B).is_err());
        }
        assert!(
            std::env::var(A).is_err(),
            "a re-overridden key must restore to its pre-guard value, not to `first`"
        );
        assert!(std::env::var(B).is_err());
    }
    /// Stacking two guards on one thread used to block forever on the non-reentrant `ENV_LOCK`, which surfaced only as a CI test timeout.
    #[test]
    #[should_panic(expected = "this thread already holds a live guard")]
    fn env_var_guard_rejects_a_second_guard_on_the_same_thread() {
        const KEY: &str = "XAI_GROK_ENV_VAR_GUARD_REENTRANCY_PROBE";
        let _first = EnvVarGuard::set(KEY, "first");
        let _second = EnvVarGuard::set(KEY, "second");
    }
    /// Guards against conflating the relay and gateway endpoints (a relay loop mistakenly connecting to `wss://grok.com/ws/gw/`).
    #[test]
    fn relay_and_gateway_urls_are_distinct() {
        assert_ne!(
            GrokBuildEnvironment::Production.relay_ws_url(),
            GrokBuildEnvironment::Production.gateway_ws_url(),
        );
    }
    #[test]
    fn test_from_flags() {
        assert_eq!(
            GrokBuildEnvironment::from_flags(false, false),
            GrokBuildEnvironment::Production
        );
    }
}
