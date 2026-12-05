//! `oaw gateway` subcommand: show and probe the gateway this CLI actually talks to.
//!
//! 为什么需要这个命令：`[endpoints]` 那一排 base URL 决定 CLI 连哪个网关，但它们分散在
//! config 的 5 个键、13 个环境变量和 3 层合并里。用户问「我现在到底连哪儿」时，
//! `oaw models` 答不了（它只报模型），`oaw inspect` 只给原始配置、不给生效值与来源。
//! 本命令给的就是**生效值 + 来源**。
//!
//! `models` 子命令是**轻量直探**：`GET {resolve_models_list_url()}`，不 spawn 整个
//! agent（对比 `oaw models` 要走 ACP 起 shell）。自建网关返回的模型 ID 与本目录不一致时，
//! 这是最快的对齐手段。

use anyhow::Result;
use xai_grok_config::{Capability, Distribution};
use xai_grok_shell::agent::config::Config as AgentConfig;
use xai_grok_shell::cli_models::AuthStatus;

use crate::app::cli::{GatewayArgs, GatewayCommand};

/// Env suffix → 显示用变量名。`brand_env_string` 读的是**后缀**，这里只是为了打印
/// 「该设哪个变量」时把两套名字都告诉用户。
fn env_hint(suffix: &str) -> String {
    format!(
        "{}_{suffix} (fallback {}_{suffix})",
        xai_dirs::brand::ENV_PREFIX,
        xai_dirs::brand::LEGACY_ENV_PREFIX
    )
}

/// 一行 `label: value`，来源标注为 `config`（显式配置）/ `default`（编译期默认）。
fn show(label: &str, configured: Option<&String>, effective: &str) {
    match configured {
        Some(raw) => println!("  {label:<22} {effective}   [config: {raw}]"),
        None => println!("  {label:<22} {effective}   [default]"),
    }
}

pub async fn run(args: GatewayArgs, agent_config: &AgentConfig) -> Result<()> {
    match args.command {
        GatewayCommand::Status { json } => status(agent_config, json),
        GatewayCommand::Models { json } => models(agent_config, json).await,
    }
}

fn status(agent_config: &AgentConfig, json: bool) -> Result<()> {
    let ep = &agent_config.endpoints;
    let distribution = Distribution::current();

    // 推理实际去的地方。`models_base_url` 优先，回落到 `cli_chat_proxy_base_url`。
    let inference = ep.resolve_inference_base_url();
    let proxy = ep.proxy_url();
    let models_list = ep.resolve_models_list_url();

    let auth = AuthStatus::resolve(agent_config);
    let (auth_kind, auth_detail) = match &auth {
        AuthStatus::ApiKey => ("api_key", "XAI_API_KEY".to_owned()),
        AuthStatus::LoggedIn(host) => ("session", host.clone()),
        AuthStatus::ModelCredentials(model) => ("byok", model.clone()),
        AuthStatus::DeploymentKey => ("deployment_key", "endpoints.deployment_key".to_owned()),
        AuthStatus::NotAuthenticated => ("none", "—".to_owned()),
    };

    let issuer = agent_config
        .grok_com_config
        .oauth2
        .as_ref()
        .map(|o| o.issuer.clone())
        .or_else(|| agent_config.grok_com_config.oidc.as_ref().map(|o| o.issuer.clone()));

    let withheld: Vec<&str> = [
        Capability::Telemetry,
        Capability::ErrorReporting,
        Capability::Voice,
        Capability::AccountLogin,
        Capability::RemoteControl,
        Capability::RemoteFetch,
    ]
    .into_iter()
    .filter(|c| !distribution.allows(*c))
    .map(|c| match c {
        Capability::Telemetry => "telemetry",
        Capability::ErrorReporting => "error_reporting",
        Capability::Voice => "voice",
        Capability::AccountLogin => "account_login",
        Capability::RemoteControl => "remote_control",
        Capability::RemoteFetch => "remote_fetch",
    })
    .collect();

    // 每个 model 实际会打哪条路径。多协议网关下这是最容易错配的一项：
    // `api_backend` 不写时走默认 `chat_completions`，而网关可能只提供 `messages`，
    // 症状是 404 或「格式对不上」，很容易被误判成网关坏了。
    let per_model = xai_grok_shell::agent::config::effective_model_backends(agent_config);
    // 与 `remote_config::resolution::CatalogSource::for_config` 同一判据（它返回
    // `ModelsEndpoint` 当且仅当下面两件同时成立）。那个类型是 `pub(crate)`，所以这里复述
    // 一次；一旦上游改判据，这里必须同步。不同步的后果很具体：在这个部署模式下
    // `drop_model_tables_under_external_auth` 会把 `[model.*]` 整表丢掉，而本命令会
    // 把一批**不生效**的声明当成生效值展示给用户。
    let catalog_from_endpoint = agent_config.grok_com_config.auth_provider_command.is_some()
        && agent_config.endpoints.has_custom_endpoint();

    if json {
        let payload = serde_json::json!({
            "home": xai_grok_config::grok_home().display().to_string(),
            "endpoints": {
                "inference_base_url": inference,
                "cli_chat_proxy_base_url": proxy,
                "models_list_url": models_list,
                "xai_api_base_url": ep.xai_api_base_url,
                "configured": {
                    "cli_chat_proxy_base_url": ep.cli_chat_proxy_base_url,
                    "models_base_url": ep.models_base_url,
                    "models_list_url": ep.models_list_url,
                },
            },
            "auth": { "kind": auth_kind, "detail": auth_detail, "issuer": issuer },
            "models": per_model
                .iter()
                .map(|(name, backend)| {
                    serde_json::json!({ "name": name, "api_backend": backend })
                })
                .collect::<Vec<_>>(),
            // true 表示 `models` 里那份列表**不生效**（目录来自网关）。
            "catalog_from_endpoint": catalog_from_endpoint,
            "distribution": { "withheld": withheld },
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }

    println!("home");
    println!("  {}", xai_grok_config::grok_home().display());
    println!();
    println!("gateway (inference)");
    // `models_base_url` 是推理实际用的键；未设时回落 proxy，所以两者可能相同。
    show("inference_base_url", ep.models_base_url.as_ref(), &inference);
    show("cli_chat_proxy_base_url", ep.cli_chat_proxy_base_url.as_ref(), &proxy);
    // `models_list_url` 可能是显式设的，也可能是从 base 派生的 `{base}/models`。
    // 派生值标成 `[default]` 会让人以为「没配」，所以单列一档。
    match ep.models_list_url.as_ref() {
        Some(raw) => println!("  {:<22} {}   [config: {raw}]", "models_list_url", models_list),
        None if ep.models_base_url.is_some() => println!(
            "  {:<22} {}   [derived: {{models_base_url}}/models]",
            "models_list_url", models_list
        ),
        None => println!("  {:<22} {}   [default]", "models_list_url", models_list),
    }
    println!("  {:<22} {}   [api-key auth only]", "xai_api_base_url", ep.xai_api_base_url);
    println!();
    println!("models (api_backend 决定打哪条路径)");
    if catalog_from_endpoint {
        // 不列 `per_model`：那种部署下 `[model.*]` 确实不生效。
        // 但 per-model 协议**并没有消失** —— `ModelEntryConfig` 带 `api_backend`
        // 且是 serde 可读的（同一个 snake_case 字面量），所以网关可以在 `/models`
        // 的每一行里声明协议。声明位置从 config.toml 换到了网关。
        println!("  ⚠ catalog 来自网关 /models —— [model.*] 整表被丢弃（auth_provider_command 已配）");
        println!("    per-model 协议改由网关声明；带方括号的就是它声明的 backend：");
    } else if per_model.is_empty() {
        // 配了自建网关（`has_custom_endpoint()`）且没写任何 `[model.*]` 时会走到这里 ——
        // 上游会跳过内建模型表，所以确实一个都没有。这是配置缺失，不是探测失败。
        println!("  (none — 未声明任何 [model.<id>]；自建网关下必须自己声明模型)");
    } else {
        for (name, backend) in &per_model {
            println!("  {name:<22} {backend}");
        }
    }
    println!();
    println!("auth");
    println!("  {:<22} {auth_kind} ({auth_detail})", "status");
    println!("  {:<22} {}", "issuer", issuer.as_deref().unwrap_or("(none)"));
    println!();
    println!("distribution");
    if withheld.is_empty() {
        println!("  (nothing withheld)");
    } else {
        println!("  withheld: {}", withheld.join(", "));
    }
    println!();
    println!("To point at a different gateway, set one of:");
    println!("  {}", env_hint("CLI_CHAT_PROXY_BASE_URL"));
    println!("  {}", env_hint("MODELS_BASE_URL"));
    println!("or the matching keys under [endpoints] in config.toml.");
    Ok(())
}

async fn models(agent_config: &AgentConfig, json: bool) -> Result<()> {
    let url = agent_config.endpoints.resolve_models_list_url();

    // 凭据解析顺序**刻意不用 `AuthStatus::resolve`**：那个函数是给 `oaw models` 的 banner
    // 用的，语义是「用户现在算不算登录状态」，所以 `current()` 一旦看到 token 过期就报
    // `NotAuthenticated`。而本命令要答的是「现在能不能探测」—— 一个过期但带
    // `refresh_token` 的凭据仍然可用，`AuthManager::auth()` 会先刷新再返回。
    // 用 banner 的判定会让「刚过期、一刷新就好」的用户看到假的「无凭据」。
    //
    // `AuthManager::auth` 的接收者是 `&Arc<Self>`（它要做单飞刷新），所以必须包一层 Arc。
    let manager = std::sync::Arc::new(agent_config.create_auth_manager());
    // `AuthManager::new_with_proxy_base_url` 只装配字段，**不会**接上刷新器
    // （`assemble()` 里是 `refresher: RwLock::new(None)`）。而 `AuthManager::auth()` 在凭据
    // 过期时走 `refresh_chain`，那条链在 `manager/refresh_chain.rs` 的 `AcquireLock` 分支里
    // 遇到 `refresher == None` 就直接 `Failed("no refresher configured")` —— 于是
    // 「过期但带 refresh_token」的凭据永远拿不到新 AT，探针会把「能刷新」误报成「无凭据」。
    // shell 侧由 `acp::spawn::boot_auth_manager` 显式 `configure_refresher()` 接线，
    // 这里必须照做，否则本命令与 `oaw models` 答的不是同一个问题。
    // 刷新本身是安全的：`refresh_chain` 走 `auth.json.lock` 单飞并落盘新 token，
    // 与 shell 并发运行也不会撕裂凭据。
    manager.configure_refresher(
        agent_config.grok_com_config.auth_provider_command.clone(),
        None,
    );

    let mut refresh_error: Option<String> = None;
    let bearer = match manager.auth().await {
        Ok(auth) => Some(auth.key),
        Err(e) => {
            // 会话凭据不可用（未登录、刷新失败、损坏）时再退回环境变量与部署密钥。
            refresh_error = Some(e.to_string());
            std::env::var("XAI_API_KEY")
                .ok()
                .or_else(|| agent_config.endpoints.deployment_key.clone())
        }
    };

    let Some(token) = bearer.filter(|t| !t.trim().is_empty()) else {
        // 诊断命令不该以非零退出惩罚「还没登录」。
        match (refresh_error, manager.read_disk_auth().is_some()) {
            // 磁盘上这个 scope 的凭据是存在的，只是拿不到可用 token。
            // 此时报「无凭据」会把用户引向错误的排查方向（去查网关，而不是重新登录）。
            (Some(err), true) => {
                eprintln!("Credential for this deployment exists but is not usable: {err}");
                eprintln!("Run `oaw login` to sign in again, or set XAI_API_KEY.");
            }
            _ => {
                eprintln!("No credential available to probe {url}.");
                eprintln!("Run `oaw login`, set XAI_API_KEY, or configure an auth provider first.");
            }
        }
        return Ok(());
    };

    let client = xai_grok_http::shared_client();
    let resp = client
        .get(&url)
        .bearer_auth(&token)
        .header("x-grok-client-version", xai_grok_version::VERSION)
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("GET {url} failed: {e}"))?;

    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        anyhow::bail!(
            "GET {url} → HTTP {status}\n{body}\n\
             If this gateway serves a different path, set {} or [endpoints].models_list_url.",
            env_hint("MODELS_LIST_URL")
        );
    }

    // OpenAI 风格的 `{"data":[{"id":...}]}` 与裸数组 `[{...}]` 都接受：
    // 自建网关未必严格照抄上游 envelope，而这条命令的用处正是探测这种差异。
    let parsed: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| anyhow::anyhow!("GET {url} returned non-JSON: {e}\n{body}"))?;
    let items = parsed
        .get("data")
        .and_then(|d| d.as_array())
        .or_else(|| parsed.as_array());

    let Some(items) = items else {
        anyhow::bail!(
            "GET {url} returned JSON without a `data` array or top-level array:\n{body}"
        );
    };

    // 一行可能是 `{"id": ...}` 对象，也可能直接是字符串（自建网关的裸数组）。
    // `api_backend` 顺手读出来：在 `ModelsEndpoint` 模式下 `[model.*]` 会被整表丢弃，
    // per-model 协议只能由网关在 `/models` 里声明 —— 这时本命令是唯一能看见它的地方。
    // 读不到就是 `None`，不当错误：那是「网关没声明」，按 `chat_completions` 走。
    let rows: Vec<(String, Option<String>)> = items
        .iter()
        .filter_map(|m| {
            let id = m
                .get("id")
                .and_then(|v| v.as_str())
                .or_else(|| m.as_str())?
                .to_owned();
            let backend = m
                .get("api_backend")
                .and_then(|v| v.as_str())
                .map(str::to_owned);
            Some((id, backend))
        })
        .collect();

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "url": url,
                "models": rows
                    .iter()
                    .map(|(id, backend)| serde_json::json!({
                        "id": id,
                        "api_backend": backend,
                    }))
                    .collect::<Vec<_>>(),
            }))?
        );
        return Ok(());
    }

    println!("{url}");
    println!();
    if rows.is_empty() {
        println!("(gateway returned no model ids)");
    } else {
        println!("Available models ({}):", rows.len());
        for (id, backend) in &rows {
            match backend {
                Some(b) => println!("  - {id}  [{b}]"),
                None => println!("  - {id}"),
            }
        }
        if rows.iter().all(|(_, b)| b.is_none()) {
            println!();
            println!("  (no `api_backend` declared — all route to chat_completions)");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::env_hint;

    /// 两个前缀都必须出现在提示里 —— 用户可能只认得其中一个。
    #[test]
    fn env_hint_names_both_prefixes() {
        let hint = env_hint("MODELS_BASE_URL");
        assert!(hint.contains("OAW_MODELS_BASE_URL"), "{hint}");
        assert!(hint.contains("GROK_MODELS_BASE_URL"), "{hint}");
    }
}
