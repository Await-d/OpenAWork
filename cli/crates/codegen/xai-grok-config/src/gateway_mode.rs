//! `[cli]` / `[gateway]` config tables: which backend the CLI talks to.
//!
//! Three modes, chosen by `[cli] mode`:
//!
//! - `gateway` — inference goes to the team gateway's `/v1/*`; sessions mirror to the gateway (L2)
//! - `byok` — the user supplies `base_url` + `api_key` and talks to a third party directly
//! - `local` — the compiled-in upstream endpoints (the default; existing behaviour is unchanged)
//!
//! # Fail-closed parsing
//!
//! A misspelled mode (`"gatewy"`) is an **error**, never a silent fallback to `local`.
//! Falling back would send the user's traffic to the upstream default endpoints while the user
//! believes they configured a gateway — a failure mode that is invisible until someone audits
//! the egress. The same rule applies to a missing `base_url` in `gateway` / `byok` mode.
//!
//! # Precedence
//!
//! Environment wins over the config file, matching the rest of the endpoint resolution
//! (`[endpoints]` is the exception — there the file wins). `[cli]` / `[gateway]` are new
//! top-level tables, so no existing schema changes and rolling back is deleting two lines.

use serde::{Deserialize, Serialize};
use xai_grok_env::brand_env_string;

use crate::endpoints::EndpointsConfig;
use crate::resolved::{ConfigSource, Resolved};

/// Which backend the CLI talks to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CliMode {
    /// Team gateway: inference via `/v1/*`, sessions mirrored to the gateway.
    Gateway,
    /// Bring your own key: a user-supplied `base_url` + credential, no gateway.
    Byok,
    /// Compiled-in upstream endpoints. The default.
    #[default]
    Local,
}

impl CliMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gateway => "gateway",
            Self::Byok => "byok",
            Self::Local => "local",
        }
    }

    /// Parse a config/env literal. Accepts the exact wire spellings only.
    pub fn parse(raw: &str) -> Result<Self, GatewayModeError> {
        match raw.trim() {
            "gateway" => Ok(Self::Gateway),
            "byok" => Ok(Self::Byok),
            "local" => Ok(Self::Local),
            other => Err(GatewayModeError::UnknownMode(other.to_owned())),
        }
    }

    /// Whether this mode requires a user-supplied gateway/base URL.
    pub fn requires_base_url(self) -> bool {
        matches!(self, Self::Gateway | Self::Byok)
    }
}

/// Why the `[cli]` / `[gateway]` tables could not be resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GatewayModeError {
    /// `[cli] mode` was not one of `gateway` / `byok` / `local`.
    UnknownMode(String),
    /// The mode needs a `base_url` and none was configured.
    MissingBaseUrl(CliMode),
    /// `base_url` was set but is not an `http://` / `https://` URL.
    InvalidBaseUrl(String),
    /// A table key had the wrong TOML type.
    BadType {
        key: &'static str,
        expected: &'static str,
    },
}

impl std::fmt::Display for GatewayModeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownMode(raw) => write!(
                f,
                "[cli] mode = {raw:?} is not recognised; expected \"gateway\", \"byok\", or \"local\""
            ),
            Self::MissingBaseUrl(mode) => write!(
                f,
                "[cli] mode = \"{}\" requires [gateway] base_url",
                mode.as_str()
            ),
            Self::InvalidBaseUrl(url) => write!(
                f,
                "[gateway] base_url = {url:?} must start with http:// or https://"
            ),
            Self::BadType { key, expected } => {
                write!(f, "{key} must be {expected}")
            }
        }
    }
}

impl std::error::Error for GatewayModeError {}

/// The resolved `[cli]` / `[gateway]` settings, each with its provenance.
#[derive(Debug, Clone)]
pub struct GatewaySettings {
    /// `gateway` / `byok` / `local`, plus where the value came from.
    pub mode: Resolved<CliMode>,
    /// The user-supplied base URL. `None` in `local` mode.
    pub base_url: Option<Resolved<String>>,
    /// The credential. Deliberately not wrapped in [`Resolved`] — its provenance is never
    /// printed, so a diagnostic command cannot leak where the secret lives.
    pub api_key: Option<String>,
    /// Whether finalized turns mirror to the gateway. `false` in `local` / `byok`.
    pub mirror_sessions: Resolved<bool>,
}

impl Default for GatewaySettings {
    fn default() -> Self {
        Self {
            mode: Resolved::new(CliMode::Local, ConfigSource::Default),
            base_url: None,
            api_key: None,
            mirror_sessions: Resolved::new(false, ConfigSource::Default),
        }
    }
}

impl GatewaySettings {
    /// Whether a mirror target is configured and enabled.
    pub fn mirrors_sessions(&self) -> bool {
        self.mode.value == CliMode::Gateway
            && self.mirror_sessions.value
            && self.base_url.is_some()
    }

    /// 事件入口的根地址 —— **不带** `/v1`。
    ///
    /// `base_url` 的约定是「填到 `/v1` 为止」：`gateway probe` 打 `{base_url}/models`，
    /// 推理出口打 `{base_url}/chat/completions`，两者都要求 `/v1` 已经在里面。
    /// 但 `POST /sessions/:sessionId/external-events` 注册在站点根上（`app.register`
    /// 无 prefix），所以事件这一侧必须把 `/v1` 剥掉。
    ///
    /// 不剥的后果不是报错，是 404 —— 而 404 在 [`xai_grok_gateway_client::retry`] 里
    /// 被归为 `Fatal`，表现为「镜像静默停摆」，排查时会先怀疑网络和密钥，最后才想到
    /// 路径。这个 bug 只在真连网关时才暴露，单测全绿也发现不了，所以在这里钉死。
    ///
    /// 只剥结尾的 `/v1`：`https://host/api/v1` → `https://host/api`，
    /// `https://host` → `https://host`（未按约定填写时保持原样，不做二次猜测）。
    pub fn events_base_url(&self) -> Option<String> {
        let base = self.base_url.as_ref()?.value.trim_end_matches('/');
        Some(match base.strip_suffix("/v1") {
            Some(root) => root.to_owned(),
            None => base.to_owned(),
        })
    }
}

/// Writes `[gateway] base_url` into `endpoints.models_base_url` when nothing more specific set it.
///
/// This is the only place where `[cli] mode` meets endpoint resolution, and it is deliberately a
/// free function rather than a method on [`EndpointsConfig`]: the struct stays a pure description
/// of endpoints, so `resolve_inference_base_url()` keeps working unchanged for every caller that
/// has no `[cli]` table at all.
///
/// Precedence, highest first:
///
/// 1. `[model.<id>].base_url` — applied later, per model, when the catalog is resolved
/// 2. `[endpoints] models_base_url` — the fine-grained control; also covers `OAW_MODELS_BASE_URL`,
///    which `EndpointsConfig::default` seeds the field from
/// 3. `[gateway] base_url` — this fallback
/// 4. the compiled-in default — untouched
///
/// `local` mode returns before touching anything, so an install that never wrote `[cli]` or
/// `[gateway]` resolves byte-for-byte what it resolved before.
pub fn apply_inference_base_url_fallback(
    endpoints: &mut EndpointsConfig,
    config: &toml::Value,
) {
    let settings = match resolve(config) {
        Ok(settings) => settings,
        Err(error) => {
            // A misspelled `[cli] mode` is already reported by `oaw gateway status` and by the
            // onboarding card. Failing here would turn one typo into "the CLI does not start",
            // a bigger blast radius than the misrouting this fallback fixes.
            tracing::warn!(%error, "ignoring [cli]/[gateway]: the tables did not resolve");
            return;
        }
    };
    if !settings.mode.value.requires_base_url() {
        return;
    }
    // Someone who set both meant the specific one to win. A blank `models_base_url` counts as
    // set, matching `has_custom_endpoint()` and the documented "delete the key, do not blank it"
    // rule — see `docs/gateway.md` §2.
    if endpoints.models_base_url.is_some() {
        tracing::debug!(
            mode = settings.mode.value.as_str(),
            "[endpoints] models_base_url is set; [gateway] base_url does not override it"
        );
        return;
    }
    let Some(base_url) = settings.base_url.as_ref().map(|r| r.value.clone()) else {
        // `resolve` already fails closed when the mode requires a URL.
        return;
    };
    tracing::debug!(
        mode = settings.mode.value.as_str(),
        %base_url,
        "[gateway] base_url becomes the inference endpoint"
    );
    endpoints.models_base_url = Some(base_url);
}

/// The inference credential a `gateway` / `byok` mode contributes, or `None` when it contributes
/// nothing.
///
/// Sibling of [`apply_inference_base_url_fallback`], and it answers the same question one layer
/// over: a mode that names a base URL also names the secret that base URL authenticates with.
/// `[gateway] api_key` is that secret — in `gateway` mode it is the shared token the gateway
/// compares against its own `OPENAWORK_CLI_API_KEY`, and in `byok` mode it is the third party's
/// key. Routing without it sends the request to the right host with no credential, which is a 401
/// that looks like a wrong key.
///
/// Two rules, identical to the base-URL fallback's, and both matter:
///
/// - `local` mode returns `None` **before reading the key**. A leftover `[gateway] api_key` on a
///   `local` install is inert, exactly like a leftover `base_url` — the credential chain of an
///   install that never wrote `[cli]` / `[gateway]` resolves byte-for-byte what it resolved
///   before.
/// - An unresolvable `[cli]` / `[gateway]` pair degrades to "no key" rather than failing the load.
///   `oaw gateway status` is where a misspelled mode gets reported; turning one typo into "the CLI
///   does not start" would be a bigger blast radius than the missing credential this fixes.
///
/// The value is deliberately not wrapped in [`Resolved`]: its provenance is never printed, so a
/// diagnostic command cannot leak where the secret lives. Same rule as
/// [`GatewaySettings::api_key`].
pub fn resolve_inference_api_key(config: &toml::Value) -> Option<String> {
    match resolve(config) {
        Ok(settings) => inference_api_key(&settings).map(str::to_owned),
        Err(error) => {
            tracing::warn!(
                %error,
                "ignoring [cli]/[gateway]: the tables did not resolve, so no gateway credential"
            );
            None
        }
    }
}

/// [`resolve_inference_api_key`] with the tables already resolved, so tests never touch the
/// process environment.
///
/// The `local` guard lives here rather than in the caller: `resolve` reads `[gateway] api_key`
/// whatever the mode says, so "the key is present" and "the key is in effect" are different
/// questions and only this one answers the second.
pub fn inference_api_key(settings: &GatewaySettings) -> Option<&str> {
    if !settings.mode.value.requires_base_url() {
        return None;
    }
    settings.api_key.as_deref()
}

/// [`EndpointsConfig::from_effective_config`] with the `[gateway] base_url` fallback applied.
///
/// The startup model-catalog fetch needs this: every row it returns carries
/// `resolve_inference_base_url()` as its `base_url`, so a prefetch that resolved the upstream
/// proxy would hand the session a catalogue pointing back at the upstream — the same routing bug,
/// one layer down.
pub fn startup_endpoints() -> EndpointsConfig {
    let Ok(config) = crate::effective_config::load_effective_config() else {
        return EndpointsConfig::default();
    };
    let mut endpoints = EndpointsConfig::from_config_value(&config);
    apply_inference_base_url_fallback(&mut endpoints, &config);
    endpoints
}

/// Resolve from the live environment and a merged config value.
pub fn resolve(config: &toml::Value) -> Result<GatewaySettings, GatewayModeError> {
    resolve_with(
        config,
        brand_env_string("CLI_MODE").as_deref(),
        brand_env_string("GATEWAY_BASE_URL").as_deref(),
        brand_env_string("GATEWAY_API_KEY"),
    )
}

/// [`resolve`] with its inputs passed in, so tests never touch the process environment.
pub fn resolve_with(
    config: &toml::Value,
    env_mode: Option<&str>,
    env_base_url: Option<&str>,
    env_api_key: Option<String>,
) -> Result<GatewaySettings, GatewayModeError> {
    let cli = table(config, "cli")?;
    let gateway = table(config, "gateway")?;

    // Mode: env > config > default.
    let (mode, mode_source) = match env_mode.filter(|s| !s.trim().is_empty()) {
        Some(raw) => (CliMode::parse(raw)?, ConfigSource::Env),
        None => match string_key(cli, "mode", "[cli] mode")? {
            Some(raw) => (CliMode::parse(&raw)?, ConfigSource::Config),
            None => (CliMode::Local, ConfigSource::Default),
        },
    };

    // Base URL: env > config. Absent in `local` mode by design.
    let (base_url, base_url_source) = match env_base_url.filter(|s| !s.trim().is_empty()) {
        Some(raw) => (Some(raw.to_owned()), ConfigSource::Env),
        None => (
            string_key(gateway, "base_url", "[gateway] base_url")?,
            ConfigSource::Config,
        ),
    };
    let base_url = base_url.map(|url| {
        if is_http_url(&url) {
            Ok(Resolved::new(url, base_url_source))
        } else {
            Err(GatewayModeError::InvalidBaseUrl(url))
        }
    });
    let base_url = match base_url {
        Some(result) => Some(result?),
        None => None,
    };

    if mode.requires_base_url() && base_url.is_none() {
        return Err(GatewayModeError::MissingBaseUrl(mode));
    }

    // Credential: env > config. Never printed, so no source tracking.
    let api_key = env_api_key
        .filter(|s| !s.trim().is_empty())
        .or(string_key(gateway, "api_key", "[gateway] api_key")?);

    // Mirroring only makes sense against a gateway.
    let mirror_sessions = match mode {
        CliMode::Gateway => {
            let configured = bool_key(gateway, "mirror_sessions", "[gateway] mirror_sessions")?;
            match configured {
                Some(value) => Resolved::new(value, ConfigSource::Config),
                // Default on: a gateway user almost always wants the Web/Desktop to see the session.
                None => Resolved::new(true, ConfigSource::Default),
            }
        }
        CliMode::Byok | CliMode::Local => Resolved::new(false, ConfigSource::Default),
    };

    Ok(GatewaySettings {
        mode: Resolved::new(mode, mode_source),
        base_url,
        api_key,
        mirror_sessions,
    })
}

/// Whether the first-run onboarding should appear.
///
/// Both must hold: the user never chose a mode, and has no custom model/endpoint config.
///
/// `has_auth` is deliberately **not** part of this. A user who just signed in still has to pick
/// a backend, and gating on "already authenticated" would make the card unreachable for exactly
/// the people it is meant for — the fresh install that completes login first. Skipping the card
/// (Esc) records `local`, so "never chose" stays a truthful signal.
pub fn needs_onboarding(settings: &GatewaySettings, has_custom_models: bool) -> bool {
    settings.mode.source == ConfigSource::Default && !has_custom_models
}

fn table<'a>(
    config: &'a toml::Value,
    name: &'static str,
) -> Result<Option<&'a toml::Value>, GatewayModeError> {
    match config.get(name) {
        None => Ok(None),
        Some(value) if value.is_table() => Ok(Some(value)),
        Some(_) => Err(GatewayModeError::BadType {
            key: match name {
                "cli" => "[cli]",
                _ => "[gateway]",
            },
            expected: "a table",
        }),
    }
}

fn string_key(
    table: Option<&toml::Value>,
    key: &'static str,
    label: &'static str,
) -> Result<Option<String>, GatewayModeError> {
    let Some(table) = table else {
        return Ok(None);
    };
    match table.get(key) {
        None => Ok(None),
        Some(value) => match value.as_str() {
            Some(raw) if !raw.trim().is_empty() => Ok(Some(raw.trim().to_owned())),
            Some(_) => Ok(None),
            None => Err(GatewayModeError::BadType {
                key: label,
                expected: "a string",
            }),
        },
    }
}

fn bool_key(
    table: Option<&toml::Value>,
    key: &'static str,
    label: &'static str,
) -> Result<Option<bool>, GatewayModeError> {
    let Some(table) = table else {
        return Ok(None);
    };
    match table.get(key) {
        None => Ok(None),
        Some(value) => match value.as_bool() {
            Some(flag) => Ok(Some(flag)),
            None => Err(GatewayModeError::BadType {
                key: label,
                expected: "a boolean",
            }),
        },
    }
}

fn is_http_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    // Reject a bare scheme: `https://` with nothing after it is not a host.
    if let Some(rest) = lower.strip_prefix("https://") {
        !rest.is_empty()
    } else if let Some(rest) = lower.strip_prefix("http://") {
        !rest.is_empty()
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(raw: &str) -> toml::Value {
        // `Value::from_str` parses a single value, not a document; `from_str` does.
        toml::from_str(raw).expect("test config must parse")
    }

    #[test]
    fn empty_config_defaults_to_local() {
        let settings = resolve_with(&config(""), None, None, None).expect("defaults resolve");
        assert_eq!(settings.mode.value, CliMode::Local);
        assert_eq!(settings.mode.source, ConfigSource::Default);
        assert!(settings.base_url.is_none());
        assert!(settings.api_key.is_none());
        assert!(!settings.mirror_sessions.value);
        assert!(!settings.mirrors_sessions());
    }

    #[test]
    fn gateway_mode_requires_base_url() {
        let err = resolve_with(&config("[cli]\nmode = \"gateway\"\n"), None, None, None)
            .expect_err("gateway without base_url must fail closed");
        assert_eq!(err, GatewayModeError::MissingBaseUrl(CliMode::Gateway));
    }

    #[test]
    fn byok_mode_requires_base_url() {
        let err = resolve_with(&config("[cli]\nmode = \"byok\"\n"), None, None, None)
            .expect_err("byok without base_url must fail closed");
        assert_eq!(err, GatewayModeError::MissingBaseUrl(CliMode::Byok));
    }

    #[test]
    fn misspelled_mode_is_an_error_not_a_fallback() {
        let err = resolve_with(&config("[cli]\nmode = \"gatewy\"\n"), None, None, None)
            .expect_err("misspelled mode must not silently fall back to local");
        assert_eq!(err, GatewayModeError::UnknownMode("gatewy".to_owned()));
    }

    #[test]
    fn gateway_mode_resolves_base_url_and_api_key() {
        let settings = resolve_with(
            &config(
                "[cli]\nmode = \"gateway\"\n\n[gateway]\nbase_url = \"https://gw.example/v1\"\napi_key = \"sk-test\"\n",
            ),
            None,
            None,
            None,
        )
        .expect("gateway config resolves");
        assert_eq!(settings.mode.value, CliMode::Gateway);
        assert_eq!(settings.mode.source, ConfigSource::Config);
        assert_eq!(
            settings.base_url.as_ref().map(|r| r.value.as_str()),
            Some("https://gw.example/v1")
        );
        assert_eq!(settings.api_key.as_deref(), Some("sk-test"));
        // Mirroring defaults on for gateway mode.
        assert!(settings.mirror_sessions.value);
        assert!(settings.mirrors_sessions());
    }

    #[test]
    fn mirror_sessions_can_be_disabled() {
        let settings = resolve_with(
            &config(
                "[cli]\nmode = \"gateway\"\n\n[gateway]\nbase_url = \"https://gw.example/v1\"\nmirror_sessions = false\n",
            ),
            None,
            None,
            None,
        )
        .expect("config resolves");
        assert!(!settings.mirror_sessions.value);
        assert!(!settings.mirrors_sessions());
    }

    #[test]
    fn byok_mode_never_mirrors() {
        let settings = resolve_with(
            &config(
                "[cli]\nmode = \"byok\"\n\n[gateway]\nbase_url = \"https://api.example/v1\"\nmirror_sessions = true\n",
            ),
            None,
            None,
            None,
        )
        .expect("byok config resolves");
        assert_eq!(settings.mode.value, CliMode::Byok);
        assert!(!settings.mirror_sessions.value, "byok has no gateway to mirror to");
        assert!(!settings.mirrors_sessions());
    }

    #[test]
    fn env_wins_over_config() {
        let settings = resolve_with(
            &config("[cli]\nmode = \"local\"\n\n[gateway]\nbase_url = \"https://from-config/v1\"\n"),
            Some("gateway"),
            Some("https://from-env/v1"),
            Some("sk-env".to_owned()),
        )
        .expect("env overrides resolve");
        assert_eq!(settings.mode.value, CliMode::Gateway);
        assert_eq!(settings.mode.source, ConfigSource::Env);
        assert_eq!(
            settings.base_url.as_ref().map(|r| r.value.as_str()),
            Some("https://from-env/v1")
        );
        assert_eq!(
            settings.base_url.as_ref().map(|r| r.source),
            Some(ConfigSource::Env)
        );
        assert_eq!(settings.api_key.as_deref(), Some("sk-env"));
    }

    #[test]
    fn blank_env_values_fall_through_to_config() {
        let settings = resolve_with(
            &config(
                "[cli]\nmode = \"gateway\"\n\n[gateway]\nbase_url = \"https://from-config/v1\"\n",
            ),
            Some("   "),
            Some(""),
            None,
        )
        .expect("blank env falls through");
        assert_eq!(settings.mode.source, ConfigSource::Config);
        assert_eq!(
            settings.base_url.as_ref().map(|r| r.value.as_str()),
            Some("https://from-config/v1")
        );
    }

    #[test]
    fn non_http_base_url_is_rejected() {
        let err = resolve_with(
            &config("[cli]\nmode = \"gateway\"\n\n[gateway]\nbase_url = \"gw.example/v1\"\n"),
            None,
            None,
            None,
        )
        .expect_err("scheme-less URL must fail closed");
        assert_eq!(
            err,
            GatewayModeError::InvalidBaseUrl("gw.example/v1".to_owned())
        );
    }

    #[test]
    fn wrong_toml_types_are_reported() {
        let err = resolve_with(&config("[cli]\nmode = 3\n"), None, None, None)
            .expect_err("non-string mode must be reported");
        assert!(matches!(
            err,
            GatewayModeError::BadType {
                key: "[cli] mode",
                ..
            }
        ));
    }

    #[test]
    fn onboarding_only_when_nothing_is_configured() {
        let fresh = resolve_with(&config(""), None, None, None).expect("defaults");

        // Nothing configured anywhere: guide the user.
        assert!(needs_onboarding(&fresh, false));
        // Has custom model/endpoint config: already deliberate, do not interrupt.
        assert!(!needs_onboarding(&fresh, true));

        // Explicit mode choice: never ask again.
        let chosen = resolve_with(&config("[cli]\nmode = \"local\"\n"), None, None, None)
            .expect("explicit local resolves");
        assert!(!needs_onboarding(&chosen, false));
    }

    #[test]
    fn signing_in_does_not_suppress_onboarding() {
        // The card is gated on "never chose a mode", not on "has no credential": a fresh
        // install finishes login before the welcome screen appears, so gating on auth would
        // hide the card from every first-run user.
        let fresh = resolve_with(&config(""), None, None, None).expect("defaults");
        assert_eq!(fresh.mode.source, ConfigSource::Default);
        assert!(needs_onboarding(&fresh, false));
    }

    #[test]
    fn mode_round_trips_through_serde() {
        for (raw, expected) in [
            ("gateway", CliMode::Gateway),
            ("byok", CliMode::Byok),
            ("local", CliMode::Local),
        ] {
            let parsed: CliMode = toml::from_str::<toml::Value>(&format!("m = \"{raw}\""))
                .ok()
                .and_then(|v| v.get("m").cloned())
                .and_then(|v| v.try_into().ok())
                .expect("mode deserializes");
            assert_eq!(parsed, expected);
            assert_eq!(expected.as_str(), raw);
        }
    }

    /// 事件入口挂在站点根上，而 `base_url` 按约定带 `/v1`。不剥就是一个 404，
    /// 且只在真连网关时出现 —— 所以这里逐个形状钉死。
    #[test]
    fn events_base_url_strips_the_v1_suffix() {
        let cases = [
            ("https://gw.example/v1", "https://gw.example"),
            // 尾斜杠是用户从浏览器复制粘贴时的常态。
            ("https://gw.example/v1/", "https://gw.example"),
            // 自定义子路径：只剥 `/v1`，保留 `/api`。
            ("https://gw.example/api/v1", "https://gw.example/api"),
            // 没按约定填：保持原样，不做二次猜测。
            ("https://gw.example", "https://gw.example"),
            ("https://gw.example/", "https://gw.example"),
            // `/v1` 只在结尾才算版本段；出现在中间时不是版本段。
            ("https://gw.example/v1/proxy", "https://gw.example/v1/proxy"),
        ];
        for (base_url, expected) in cases {
            let settings = resolve_with(
                &config(&format!(
                    "[cli]\nmode = \"gateway\"\n\n[gateway]\nbase_url = \"{base_url}\"\n"
                )),
                None,
                None,
                None,
            )
            .expect("gateway config resolves");
            assert_eq!(
                settings.events_base_url().as_deref(),
                Some(expected),
                "base_url = {base_url}"
            );
        }
    }

    #[test]
    fn events_base_url_is_none_without_a_base_url() {
        let local = resolve_with(&config(""), None, None, None).expect("defaults");
        assert_eq!(local.events_base_url(), None);
    }

    /// The credential a mode contributes to inference. `gateway` and `byok` both contribute it;
    /// `local` must not, even when a leftover key is sitting in the file.
    #[test]
    fn inference_api_key_follows_the_mode() {
        let with_key = |mode: &str| {
            resolve_with(
                &config(&format!(
                    "[cli]\nmode = \"{mode}\"\n\n[gateway]\nbase_url = \"https://gw.example/v1\"\napi_key = \"sk-shared\"\n"
                )),
                None,
                None,
                None,
            )
            .expect("config resolves")
        };

        let byok = with_key("byok");
        assert_eq!(inference_api_key(&byok), Some("sk-shared"));

        let gateway = with_key("gateway");
        assert_eq!(inference_api_key(&gateway), Some("sk-shared"));

        // A `local` install that still carries a `[gateway]` table from an earlier experiment:
        // `resolve` reads the key regardless of mode, so the guard has to be here, not in the
        // reader. This is the same rule `[gateway] base_url` follows.
        let local = with_key("local");
        assert_eq!(
            local.api_key.as_deref(),
            Some("sk-shared"),
            "precondition: the key is still resolved, it is just not in effect"
        );
        assert_eq!(
            inference_api_key(&local),
            None,
            "local mode must ignore a leftover [gateway] api_key"
        );
    }

    #[test]
    fn inference_api_key_is_none_without_a_configured_key() {
        let settings = resolve_with(
            &config(
                "[cli]\nmode = \"byok\"\n\n[gateway]\nbase_url = \"https://gw.example/v1\"\n"
            ),
            None,
            None,
            None,
        )
        .expect("config resolves");
        assert_eq!(inference_api_key(&settings), None);
    }

    /// A misspelled mode already costs the user a warning from `oaw gateway status`; it must not
    /// also invent a credential for a mode nobody named.
    #[test]
    fn unresolvable_tables_contribute_no_key() {
        let err = resolve_with(
            &config("[cli]\nmode = \"gatewy\"\n\n[gateway]\napi_key = \"sk-shared\"\n"),
            None,
            None,
            None,
        )
        .expect_err("a misspelled mode stays an error");
        assert_eq!(err, GatewayModeError::UnknownMode("gatewy".to_owned()));
    }
}
