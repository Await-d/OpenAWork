use std::time::Duration;

use anyhow::Result;
use serde::Deserialize;
use serde_json::Value;
use tokio::fs;
use tokio::process::Command;

use xai_grok_shell::env::GrokBuildEnvironment;
use xai_grok_shell::util::grok_home::grok_home;

const TTL_SECONDS_BEFORE_AUTO_UPDATE: Duration = Duration::from_secs(60 * 30);

/// npm 通道保留代码路径，但包名指向一个本仓库并不发布的包。
///
/// 上游值是 `@xai-official/grok`；留着它会让「曾经用 npm 装过上游 grok」的机器
/// 被 `get_installer()` 判成 npm 安装，于是 `oaw update` 从 npm 把上游二进制装回来。
/// OpenAWork 不走 npm 分发，这个通道对我们是死路，让它明确失败比悄悄装错好。
pub(crate) const NPM_PACKAGE: &str = "openawork-cli";

/// 自更新读取的 GitHub 仓库。必须是本仓库，否则 `oaw update` 会装回上游 grok。
pub const GH_RELEASE_REPO: &str = "Await-d/OpenAWork";

/// CLI release 资产根。
///
/// GitHub Release 的资产 URL 形如 `<base>/<tag>/<asset>`，tag 为 `v<version>`。
/// 这个值必须与 `cli/install.sh` 的 `OAW_RELEASE_BASE_URL` 默认值、以及
/// `.github/workflows/release-cli.yml` 里 `gh release upload` 的目标三处一致。
pub(crate) const CLI_RELEASE_BASE_URL: &str =
    "https://github.com/Await-d/OpenAWork/releases/download";

/// GitHub Releases API 根，用于解析 stable / alpha 版本指针。
///
/// GitHub Release 没有 GCS 那种 `<base>/<channel>` 纯文本指针文件，所以版本解析
/// 改走 API：stable 取 `/releases/latest` 的 `tag_name`，alpha 取 `/releases`
/// 列表里 semver 最大的一个（含 prerelease）。
const GH_RELEASE_API_BASE: &str = "https://api.github.com/repos/Await-d/OpenAWork/releases";

/// CLI base URLs in preference order.
///
/// 只有一个来源：本仓库的 GitHub Release。上游原有两条（Cloudflare 前置的
/// `x.ai/cli` + 直连 GCS 兜底）都已移除 —— 它们指向的是别人的发布通道。
pub(crate) const CLI_BASE_URLS: &[&str] = &[CLI_RELEASE_BASE_URL];

/// [`CLI_BASE_URLS`], unless tests set `GROK_CLI_BASE_URL` to point fetches and downloads at one base (as they set `GROK_INSTALLER`).
/// Loopback-only: downloads are verified by a smoke test, not a checksum, so redirecting to an arbitrary base could serve a hijacked install.
pub(crate) fn cli_base_urls() -> Vec<String> {
    if let Some(base) = loopback_base_override() {
        return vec![base];
    }
    CLI_BASE_URLS.iter().map(|s| (*s).to_owned()).collect()
}

/// `GROK_CLI_BASE_URL` when it names a loopback base.
pub(crate) fn loopback_base_override() -> Option<String> {
    let base = std::env::var("GROK_CLI_BASE_URL").ok()?;
    let base = base.trim();
    if is_loopback_base(base) {
        return Some(base.to_owned());
    }
    if !base.is_empty() {
        tracing::warn!("GROK_CLI_BASE_URL ignored: only loopback bases are honored");
    }
    None
}

/// Parsed, not prefix-matched: `http://127.0.0.1:9@evil.com` starts with a
/// loopback prefix but its host is `evil.com` (userinfo trick).
/// `https` loopback is allowed so merge CI can smoke rustls/aws-lc against a
/// local SHA-512 server (GB-6134); non-loopback https is still rejected.
pub(crate) fn is_loopback_base(base: &str) -> bool {
    let Ok(u) = url::Url::parse(base) else {
        return false;
    };
    if !matches!(u.scheme(), "http" | "https") || !u.username().is_empty() || u.password().is_some()
    {
        return false;
    }
    match u.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(d)) => d == "localhost",
        None => false,
    }
}

/// Minimal configuration the update system needs from the environment. Constructed once from `GrokBuildEnvironment` at
/// startup and threaded through the update call chain. `auto_update` and `version` never need to know about the
/// `GrokBuildEnvironment` enum directly.
#[derive(Debug, Clone)]
pub struct UpdateConfig {
    /// Chat API proxy base URL (versioned `https://cli-chat-proxy.grok.com/v1` endpoint).
    pub proxy_base_url: String,
    /// Auth scope key for `~/.grok/auth.json`.
    pub auth_scope: String,
    /// Enterprise deployment key (GROK_DEPLOYMENT_KEY).
    pub deployment_key: Option<String>,
    /// Optional extra auth material forwarded with requests when present.
    pub alpha_test_key: Option<String>,
    /// Release channel: "stable" or "alpha". Loaded from config.
    pub channel: String,
    /// Custom npm registry URL. When set, passed as `--registry=` to npm CLI.
    pub npm_registry: Option<String>,
}

impl UpdateConfig {
    pub fn from_environment(env: &GrokBuildEnvironment) -> Self {
        Self {
            proxy_base_url: env.cli_chat_proxy_base_url(),
            auth_scope: xai_grok_login::GrokComConfig::default().auth_scope(),
            deployment_key: None,
            alpha_test_key: None,
            channel: "stable".to_string(),
            npm_registry: None,
        }
    }
}

#[derive(Debug, serde::Serialize, Deserialize)]
struct GrokVersion {
    version: String,
    #[serde(default)]
    stable_version: Option<String>,
    checked_at: String,
}

impl GrokVersion {
    fn is_fresh(&self, now: time::OffsetDateTime, ttl: Duration) -> bool {
        if let Ok(dt) = time::OffsetDateTime::parse(
            &self.checked_at,
            &time::format_description::well_known::Rfc3339,
        ) {
            // Clock-skew guard: future timestamps are never fresh.
            if dt > now {
                return false;
            }
            now - dt < ttl
        } else {
            false
        }
    }

    fn new(version: String, stable_version: Option<String>, now: time::OffsetDateTime) -> Self {
        let checked_at = now
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap_or_else(|_| now.to_string());
        Self {
            version,
            stable_version,
            checked_at,
        }
    }
}

fn semver_max(a: &str, b: &str) -> Result<String> {
    let va = semver::Version::parse(a)?;
    let vb = semver::Version::parse(b)?;
    Ok(std::cmp::max(va, vb).to_string())
}

/// Fetch the latest version from npm registry using `npm view`.
/// For alpha channel, fetches both `@alpha` and `@latest` dist-tags and returns the semver-greater.
/// This keeps alpha users from getting stuck when a newer stable ships without updating the alpha dist-tag.
async fn fetch_npm_version(channel: &str, npm_registry: Option<&str>) -> Result<String> {
    if channel == "alpha" {
        let (alpha_v, stable_v) = tokio::try_join!(
            fetch_npm_tag("alpha", npm_registry),
            fetch_npm_tag("latest", npm_registry),
        )?;
        return semver_max(&alpha_v, &stable_v);
    }
    fetch_npm_tag("latest", npm_registry).await
}

/// Test-only entry point: invokes the private [`fetch_npm_tag`] for tests that swap in a fake `npm` via PATH.
#[doc(hidden)]
pub async fn fetch_npm_tag_for_test(tag: &str, npm_registry: Option<&str>) -> Result<String> {
    fetch_npm_tag(tag, npm_registry).await
}

/// Test-only entry point: invokes the private [`fetch_npm_version`] for tests that swap in a fake `npm` via PATH.
#[doc(hidden)]
pub async fn fetch_npm_version_for_test(
    channel: &str,
    npm_registry: Option<&str>,
) -> Result<String> {
    fetch_npm_version(channel, npm_registry).await
}

async fn fetch_npm_tag(tag: &str, npm_registry: Option<&str>) -> Result<String> {
    let pkg_spec = if tag == "latest" {
        NPM_PACKAGE.to_string()
    } else {
        format!("{}@{}", NPM_PACKAGE, tag)
    };
    let mut args = vec!["view", &pkg_spec, "version", "--json"];
    let registry_flag;
    if let Some(registry) = npm_registry {
        registry_flag = format!("--registry={}", registry);
        args.push(&registry_flag);
    }
    let mut cmd = Command::new("npm");
    cmd.args(&args).stdin(std::process::Stdio::null());
    xai_grok_tools::util::detach_command(&mut cmd);
    cmd.envs(xai_grok_tools::util::pager_env());
    let output = cmd.output().await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("npm view @{} failed: {}", tag, stderr.trim());
    }

    let stdout = String::from_utf8(output.stdout)?;
    let value: Value = serde_json::from_str(stdout.trim())?;
    match value {
        Value::String(version) => Ok(version),
        Value::Array(values) => values
            .iter()
            .rev()
            .find_map(|entry| entry.as_str().map(|item| item.to_string()))
            .ok_or_else(|| anyhow::anyhow!("npm view @{} returned empty version list", tag)),
        _ => anyhow::bail!("npm view @{} returned unexpected JSON", tag),
    }
}

/// Fetch the latest version from GitHub Releases using `gh release list`.
/// For alpha channel, fetches both pre-release and stable-only, returns the semver-greater.
/// `gh release list --limit 1` orders by publication date, not semver, so we need both.
#[doc(hidden)]
pub async fn fetch_gh_release_version(channel: &str) -> Result<String> {
    if channel == "alpha" {
        let (with_pre, stable_only) = tokio::try_join!(
            fetch_gh_release_latest(false),
            fetch_gh_release_latest(true),
        )?;
        return semver_max(&with_pre, &stable_only);
    }
    fetch_gh_release_latest(true).await
}

async fn fetch_gh_release_latest(exclude_pre: bool) -> Result<String> {
    let mut args = vec![
        "release",
        "list",
        "--repo",
        GH_RELEASE_REPO,
        "--limit",
        "1",
        "--exclude-drafts",
        "--json",
        "tagName",
        "--jq",
        ".[0].tagName",
    ];
    if exclude_pre {
        args.push("--exclude-pre-releases");
    }
    let mut cmd = Command::new("gh");
    cmd.args(&args).stdin(std::process::Stdio::null());
    xai_grok_tools::util::detach_command(&mut cmd);
    cmd.envs(xai_grok_tools::util::pager_env());
    let output = cmd.output().await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("gh release list failed: {}", stderr.trim());
    }

    let tag = String::from_utf8(output.stdout)?.trim().to_string();
    // Tags are formatted as "v0.1.141", strip the leading "v"
    let version = tag.strip_prefix('v').unwrap_or(&tag).to_string();
    if version.is_empty() {
        anyhow::bail!("No releases found in {}", GH_RELEASE_REPO);
    }
    Ok(version)
}

/// 解析 stable / alpha 版本指针（生产路径）。
///
/// 历史名字保留为 `fetch_gcs_version`，语义已换成「解析本仓库的 GitHub Release」：
/// 上游用 GCS 桶里的 `<base>/<channel>` 纯文本指针，我们改用 GitHub Releases API。
/// 调用点（`fetch_latest_version`、`get_latest_version`）不需要跟着改名。
pub(crate) async fn fetch_gcs_version(channel: &str) -> Result<String> {
    fetch_release_version(channel).await
}

/// 从 GitHub Releases API 解析版本。
///
/// - `stable`：`/releases/latest` 的 `tag_name`（GitHub 保证它不含 prerelease/draft）
/// - `alpha`：`/releases` 列表里 semver 最大的一个（含 prerelease），与上游 alpha 语义对齐
///
/// 不需要认证：公开仓库未认证额度 60 次/小时，而 `oaw update` 有 30 分钟 TTL 缓存，
/// 正常使用远低于额度。
pub(crate) async fn fetch_release_version(channel: &str) -> Result<String> {
    if channel == "alpha" {
        let (with_pre, stable_only) = tokio::try_join!(
            fetch_release_tag(false),
            fetch_release_tag(true),
        )?;
        return semver_max(&with_pre, &stable_only);
    }
    fetch_release_tag(true).await
}

/// `stable_only = true` 走 `/releases/latest`；否则取列表里的 semver 最大值。
async fn fetch_release_tag(stable_only: bool) -> Result<String> {
    if stable_only {
        // 首选 `/releases/latest`：GitHub 保证它不含 prerelease / draft。
        let latest_url = format!("{}/latest", GH_RELEASE_API_BASE);
        if let Some(value) = fetch_release_json(&latest_url).await? {
            let tag = value
                .get("tag_name")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("no tag_name in {latest_url}"))?;
            return normalize_tag(tag);
        }
        // 404：仓库还没有正式 release（只发过 prerelease 时就是这个结果）。
        // 回退到「列表里最大的非 prerelease」；一个都没有时给出能照做的提示，
        // 而不是把一个裸 404 抛给用户。
        return fetch_max_release(false).await.map_err(|_| {
            anyhow::anyhow!(
                "{} has no stable release yet (only pre-releases).                  Publish a non-pre-release tag, or run `oaw update --alpha`.",
                GH_RELEASE_REPO
            )
        });
    }
    fetch_max_release(true).await
}

/// 列表里 semver 最大的 release tag。
///
/// `/releases` 按**发布时间**排序，不是 semver 排序，所以必须逐个解析后比较，
/// 不能取第一个。`include_prerelease = false` 时跳过 `prerelease: true` 的条目。
async fn fetch_max_release(include_prerelease: bool) -> Result<String> {
    let url = format!("{}?per_page=30", GH_RELEASE_API_BASE);
    let value = fetch_release_json(&url)
        .await?
        .ok_or_else(|| anyhow::anyhow!("{url} returned 404"))?;
    let releases = value
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("expected a release array from {url}"))?;

    let mut best: Option<semver::Version> = None;
    let mut best_raw: Option<String> = None;
    for release in releases {
        if !include_prerelease
            && release.get("prerelease").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let Some(tag) = release.get("tag_name").and_then(Value::as_str) else {
            continue;
        };
        let Ok(version) = semver::Version::parse(tag.trim_start_matches('v')) else {
            continue;
        };
        if best.as_ref().is_none_or(|b| version > *b) {
            // 先取字符串再 move：`version` 不实现 Copy，顺序反了就是借用已移动的值。
            best_raw = Some(version.to_string());
            best = Some(version);
        }
    }
    best_raw.ok_or_else(|| {
        anyhow::anyhow!("no release tag in {url} (include_prerelease={include_prerelease})")
    })
}

/// `GITHUB_TOKEN` / `GH_TOKEN`，用于给 API 请求加认证。
///
/// 未认证额度只有 60 次/小时且按**出口 IP** 共享，CI、公司 NAT、共享代理下很容易
/// 打满（实测过 403 + `x-ratelimit-remaining: 0`）。带 token 后是 5000 次/小时。
fn github_token() -> Option<String> {
    ["GITHUB_TOKEN", "GH_TOKEN"]
        .iter()
        .find_map(|key| std::env::var(key).ok())
        .map(|token| token.trim().to_string())
        .filter(|token| !token.is_empty())
}

/// 请求 GitHub Releases API 并解析 JSON。
///
/// `404` 返回 `Ok(None)`，由调用方按语义决定回退（`/releases/latest` 在仓库只有
/// prerelease 时就是 404，这不是错误）。其它非 2xx 一律 `Err`，限流状态附带可执行提示。
async fn fetch_release_json(url: &str) -> Result<Option<Value>> {
    let client = xai_grok_extra_ca::build_reqwest_client(|builder| {
        builder.timeout(Duration::from_secs(15))
    })?;

    let mut request = client
        .get(url)
        // GitHub API 拒绝没有 User-Agent 的请求（403）。
        .header("User-Agent", "openawork-cli-updater")
        .header("Accept", "application/vnd.github+json");
    if let Some(token) = github_token() {
        request = request.header("Authorization", format!("Bearer {token}"));
    }

    let resp = request
        .send()
        .await
        .map_err(|e| anyhow::anyhow!("GitHub Releases API request failed for {url}: {e:#}"))?;

    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        let rate_limited = status == reqwest::StatusCode::FORBIDDEN
            || status == reqwest::StatusCode::TOO_MANY_REQUESTS;
        let body = resp.text().await.unwrap_or_default();
        let hint = if rate_limited {
            "\n\nGitHub API is rate-limiting this host. Unauthenticated requests are \
             capped at 60/hour per egress IP; set GITHUB_TOKEN or GH_TOKEN to raise \
             it to 5000/hour."
        } else {
            ""
        };
        anyhow::bail!(
            "GitHub Releases API returned HTTP {status} for {url}: {}{hint}",
            body.chars().take(200).collect::<String>().trim()
        );
    }

    let body = resp
        .text()
        .await
        .map_err(|e| anyhow::anyhow!("GitHub Releases API body read failed for {url}: {e:#}"))?;
    let value: Value = serde_json::from_str(&body)
        .map_err(|e| anyhow::anyhow!("GitHub Releases API returned non-JSON for {url}: {e}"))?;
    Ok(Some(value))
}

/// `v1.0.45` / `1.0.45` → `1.0.45`，并校验它是合法 semver。
fn normalize_tag(tag: &str) -> Result<String> {
    let version = tag.trim().trim_start_matches('v');
    semver::Version::parse(version)
        .map(|v| v.to_string())
        .map_err(|e| anyhow::anyhow!("release tag '{tag}' is not valid semver: {e}"))
}

/// 版本指针解析的统一入口，供下载阶段按 base 决定用哪种协议。
///
/// 测试与本地调试通过 `GROK_CLI_BASE_URL` 注入一个 loopback base（见
/// [`loopback_base_override`]），这条路径继续读 `<base>/<channel>` 纯文本指针 ——
/// 这是既有测试夹具（wiremock 挂 `/stable`、`/alpha`）的形状，也是唯一能离线验证
/// 下载/激活逻辑的注入点。生产环境没有注入时走 GitHub Releases API。
pub(crate) async fn resolve_version_for_base(channel: &str, base: &str) -> Result<String> {
    if is_loopback_base(base) {
        return fetch_gcs_version_from_base(channel, base).await;
    }
    fetch_release_version(channel).await
}

/// GitHub Release 的资产目录：`<base>/v<version>`。
///
/// 上游 GCS 是平铺的（`<base>/<object>`），GitHub Release 是分 tag 目录的
/// （`<base>/<tag>/<asset>`）。下载阶段必须走这个函数拼前缀，否则会 404。
pub(crate) fn release_artifact_base(release_base: &str, version: &str) -> String {
    format!("{}/v{}", release_base.trim_end_matches('/'), version)
}

/// Test-only entry point: same as [`fetch_gcs_version`] but reads from `base_url` instead of the hardcoded GCS bucket.
#[doc(hidden)]
pub async fn fetch_gcs_version_from_base(channel: &str, base_url: &str) -> Result<String> {
    if channel == "alpha" {
        let (alpha_v, stable_v) = tokio::try_join!(
            fetch_gcs_channel_pointer("alpha", base_url),
            fetch_gcs_channel_pointer("stable", base_url),
        )?;
        return semver_max(&alpha_v, &stable_v);
    }
    fetch_gcs_channel_pointer(channel, base_url).await
}

async fn fetch_gcs_channel_pointer(channel: &str, base_url: &str) -> Result<String> {
    let url = format!("{}/{}", base_url, channel);
    let client = xai_grok_extra_ca::build_reqwest_client(|builder| {
        builder.timeout(Duration::from_secs(15))
    })?;

    let max_retries: u32 = 3;
    let mut last_err = None;
    for attempt in 0..=max_retries {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(1 << (attempt - 1))).await;
        }
        let resp = match client.get(&url).send().await {
            Ok(r) => r,
            Err(e) => {
                last_err = Some(anyhow::anyhow!(
                    "GCS channel pointer fetch failed for {}: {:#}",
                    url,
                    e
                ));
                continue;
            }
        };
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            last_err = Some(anyhow::anyhow!(
                "GCS channel pointer fetch failed: HTTP {} for {}: {}",
                status,
                url,
                body.chars().take(200).collect::<String>().trim()
            ));
            continue;
        }
        match resp.text().await {
            Ok(body) => {
                let version = body.trim().to_string();
                if version.is_empty() {
                    last_err = Some(anyhow::anyhow!(
                        "empty {} channel pointer at {}",
                        channel,
                        url
                    ));
                    continue;
                }
                if semver::Version::parse(&version).is_err() {
                    anyhow::bail!(
                        "invalid semver in {} channel pointer: '{}'",
                        channel,
                        version
                    );
                }
                return Ok(version);
            }
            Err(e) => {
                last_err = Some(anyhow::anyhow!(
                    "GCS channel pointer body read failed for {}: {:#}",
                    url,
                    e
                ));
                continue;
            }
        }
    }
    Err(last_err.unwrap())
}

/// Fetch the latest version for the given installer type without writing the version cache.
/// Use this when the caller needs to control when the cache is written.
/// Auto-update, for example, should only cache after a successful install or when no update is needed.
pub async fn fetch_latest_version(installer: &str, config: &UpdateConfig) -> Result<String> {
    match installer {
        "npm" => fetch_npm_version(&config.channel, config.npm_registry.as_deref()).await,
        "gh-release" => fetch_gh_release_version(&config.channel).await,
        // The WinGet package ships only stable releases, whatever channel is configured.
        crate::winget::WINGET => fetch_gcs_version("stable").await,
        _ => fetch_gcs_version(&config.channel).await,
    }
}

/// Write the version cache to disk, recording that `version` was seen at the current time. Call after confirming the
/// version is current (no update needed) or after a successful install. `stable_version` records the current stable
/// channel pointer so that `channel_label()` can derive `[alpha]` vs `[stable]` without network I/O.
pub async fn write_version_cache(version: &str, stable_version: Option<&str>) {
    let version_path = grok_home().join("version.json");
    let now = time::OffsetDateTime::now_utc();
    let json = GrokVersion::new(
        version.to_string(),
        stable_version.map(|s| s.to_string()),
        now,
    );
    if let Some(dir) = version_path.parent()
        && let Err(e) = fs::create_dir_all(dir).await
    {
        tracing::warn!("failed to create version cache directory: {}", e);
        return;
    }
    let tmp = version_path.with_extension("json.tmp");
    let data = match serde_json::to_vec_pretty(&json) {
        Ok(d) => d,
        Err(e) => {
            tracing::warn!("failed to serialize version cache: {}", e);
            return;
        }
    };
    if let Err(e) = fs::write(&tmp, data).await {
        tracing::warn!("failed to write version cache tmp file: {}", e);
        return;
    }
    if let Err(e) = fs::rename(&tmp, &version_path).await {
        tracing::warn!("failed to rename version cache file: {}", e);
    }
}

/// Fetch the latest version for the given installer type and cache it. Each installer is fully independent: there is no
/// cross-installer fallback. `"npm"`: uses `npm view` against the public registry; `"internal"`: reads the channel
/// pointer from the public GCS bucket; `"gh-release"`: uses `gh release list` against GitHub Releases.
pub async fn get_latest_version(installer: &str, config: &UpdateConfig) -> Result<String> {
    let version = fetch_latest_version(installer, config).await?;
    let stable_ptr = try_fetch_stable_pointer().await;
    write_version_cache(&version, stable_ptr.as_deref()).await;
    Ok(version)
}

/// True if `version.json` exists and is within TTL.
pub async fn is_version_cache_fresh() -> bool {
    let version_path = grok_home().join("version.json");
    let now = time::OffsetDateTime::now_utc();
    if let Ok(version_str) = fs::read_to_string(&version_path).await
        && let Ok(version) = serde_json::from_str::<GrokVersion>(&version_str)
        && version.is_fresh(now, TTL_SECONDS_BEFORE_AUTO_UPDATE)
    {
        return true;
    }
    false
}

pub use xai_grok_version::installed as get_installed_grok_version;

/// Returns `None` when there is no parseable managed symlink (Windows copy-based installs, dev builds) or when the
/// symlink is DANGLING — a link whose target binary was deleted (e.g. manual `~/.grok/downloads` cleanup) must not report
/// an installed version, or every updater would claim "already up to date" forever while no runnable binary exists.
pub fn installed_on_disk_version() -> Option<String> {
    #[cfg(unix)]
    {
        let app = xai_grok_shell::util::grok_home::grok_application();
        let target = std::fs::read_link(&app).ok()?;
        // metadata() follows the symlink: Err means the target is gone (dangling link) and the version it names is not actually on disk
        std::fs::metadata(&app).ok()?;
        version_from_versioned_binary_name(
            target.file_name()?.to_str()?,
            xai_dirs::brand::CLI_NAME,
        )
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// Handles the internal layout (`grok-0.1.150-macos-aarch64`) and the npm layout without a platform suffix
/// (`grok-0.1.150`). Pre-releases parse whole: `grok-0.1.150-alpha.1-linux-x86_64` gives `0.1.150-alpha.1`. Unknown
/// layouts (`grok-latest`, `grok-pager-*` when `bin_prefix` is `grok`) return `None` instead of garbage.
pub(crate) fn version_from_versioned_binary_name(name: &str, bin_prefix: &str) -> Option<String> {
    const PLATFORM_OS: &[&str] = &["macos", "linux", "darwin", "windows"];
    let suffix = name.strip_prefix(bin_prefix)?.strip_prefix('-')?;
    let parts: Vec<&str> = suffix.split('-').collect();
    let platform_start = parts
        .iter()
        .position(|p| PLATFORM_OS.contains(p))
        .unwrap_or(parts.len());
    let ver_str = parts.get(..platform_start).unwrap_or(&[]).join("-");
    semver::Version::parse(&ver_str).ok()?;
    Some(ver_str)
}

/// Best-effort: returns `None` on any failure, and `channel_label()` returns `""` until the next successful fetch. The
/// entire operation is capped at 500 ms to keep startup and post-install paths fast. The stable pointer is only used to
/// derive the `[alpha]`/`[stable]` channel label; it is never required for correctness.
pub(crate) async fn try_fetch_stable_pointer() -> Option<String> {
    tokio::time::timeout(Duration::from_millis(500), async {
        // 测试注入的 loopback base 仍读 `<base>/stable` 指针（夹具形状不变）。
        for base in cli_base_urls() {
            if is_loopback_base(&base)
                && let Ok(v) = fetch_gcs_channel_pointer("stable", &base).await
            {
                return Some(v);
            }
        }
        // 生产：GitHub Releases API。500ms 预算下经常拿不到，`channel_label()`
        // 会退回空标签 —— 它只影响 `--version` 的 `[alpha]`/`[stable]` 后缀，
        // 不参与任何正确性判断。
        fetch_release_tag(true).await.ok()
    })
    .await
    .unwrap_or(None)
}

/// Read the cached stable version from `~/.grok/version.json` (sync, for display).
///
/// Returns `None` if the file doesn't exist, can't be parsed, or has no `stable_version` field (e.g. written by an older binary).
pub fn cached_stable_version() -> Option<String> {
    let version_path = grok_home().join("version.json");
    let content = std::fs::read_to_string(&version_path).ok()?;
    let gv: GrokVersion = serde_json::from_str(&content).ok()?;
    gv.stable_version
}

/// An empty or `"stable"` channel means stable, the installers' default (`CHANNEL="${GROK_CHANNEL:-stable}"` in install.sh).
pub(crate) fn is_stable_channel(channel: &str) -> bool {
    channel.is_empty() || channel == "stable"
}

/// Returns `Some("alpha")` when `current > stable`, `Some("stable")` when `current <= stable`, or `None` when either version fails to parse.
fn derive_channel<'a>(current: &str, stable: &str) -> Option<&'a str> {
    let current_v = semver::Version::parse(current).ok()?;
    let stable_v = semver::Version::parse(stable).ok()?;
    if current_v > stable_v {
        Some("alpha")
    } else {
        Some("stable")
    }
}

/// Machine-readable channel name derived from the cached stable pointer. Returns `Some("alpha")` when the current version
/// is ahead of the cached stable pointer, `Some("stable")` when at or behind. Returns `None` when no cached pointer is
/// available (first launch, old cache format, parse error).
pub fn channel_name() -> Option<&'static str> {
    use std::sync::OnceLock;
    static NAME: OnceLock<Option<&'static str>> = OnceLock::new();
    *NAME.get_or_init(|| {
        let stable = cached_stable_version()?;
        derive_channel(xai_grok_version::VERSION, &stable)
    })
}

/// Compares the compiled-in `VERSION` against the stable pointer stored in `~/.grok/version.json` (written by the
/// auto-updater): `" [alpha]"` when the current version is ahead of stable,; `" [stable]"` when at or behind stable,;
/// `""` when no cached pointer is available (first launch, old cache format).
pub fn channel_label() -> &'static str {
    use std::sync::OnceLock;
    static LABEL: OnceLock<&'static str> = OnceLock::new();
    LABEL.get_or_init(|| {
        let stable = match cached_stable_version() {
            Some(s) => s,
            None => return "",
        };
        match derive_channel(xai_grok_version::VERSION, &stable) {
            Some("alpha") => " [alpha]",
            Some(_) => " [stable]",
            None => "",
        }
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn loopback_base_rejects_userinfo_and_non_loopback() {
        use super::is_loopback_base;
        assert!(is_loopback_base("http://127.0.0.1:8971"));
        assert!(is_loopback_base("http://localhost:8971"));
        assert!(is_loopback_base("http://[::1]:8971"));
        assert!(is_loopback_base("https://127.0.0.1:8971"));
        assert!(is_loopback_base("https://localhost:8971"));
        // Prefix-check bypass vectors.
        assert!(!is_loopback_base("http://127.0.0.1:9@evil.com"));
        assert!(!is_loopback_base("http://localhost.evil.com:80"));
        assert!(!is_loopback_base("https://x.ai/cli"));
        assert!(!is_loopback_base("http://192.168.1.1:80"));
        assert!(!is_loopback_base(""));
    }

    use super::*;

    /// Verifies that a future `checked_at` timestamp (e.g. from clock skew or NTP time-warp) is never considered fresh.
    /// Without the clock-skew guard this would return true indefinitely, silently disabling auto-update.
    #[test]
    fn test_is_fresh_rejects_future_timestamp() {
        let now = time::OffsetDateTime::now_utc();
        let future = now + Duration::from_secs(600);
        let v = GrokVersion::new("0.1.200".to_string(), None, future);
        assert!(
            !v.is_fresh(now, Duration::from_secs(30)),
            "Future timestamp must not be considered fresh (clock-skew guard)."
        );
    }

    /// Disk-version probe: parsing the version out of the managed install's symlink-target file name (`grok-<version>-<platform>`).
    #[test]
    fn test_version_from_versioned_binary_name() {
        let cases: &[(&str, Option<&str>)] = &[
            ("grok-0.2.46-darwin-arm64", Some("0.2.46")),
            ("grok-0.1.220-linux-x86_64", Some("0.1.220")),
            ("grok-0.2.5-windows-x86_64.exe", Some("0.2.5")),
            // Pre-releases must round-trip whole
            // Truncating to "0.1.220" would make an alpha install masquerade as the release and mask updates from alpha to stable
            ("grok-0.1.220-alpha.4-linux-x86_64", Some("0.1.220-alpha.4")),
            ("grok-0.1.220-alpha.4", Some("0.1.220-alpha.4")), // npm layout
            ("grok-pager-0.1.5-darwin-arm64", None),           // "pager" is not a version
            ("grok-garbage-darwin-arm64", None),               // unparseable version
            ("grok-0.2.46", Some("0.2.46")),                   // no platform suffix
            ("other-0.2.46-darwin-arm64", None),               // wrong prefix
            ("grok-latest", None),                             // symlink alias, not a version
            ("grok", None),                                    // bare name
            ("", None),
        ];
        for (name, expected) in cases {
            assert_eq!(
                version_from_versioned_binary_name(name, "grok").as_deref(),
                *expected,
                "version_from_versioned_binary_name({name:?})"
            );
        }

        // bin_prefix discrimination: the pager binary parses under its own prefix but not under "grok"
        assert_eq!(
            version_from_versioned_binary_name("grok-pager-0.1.5-darwin-arm64", "grok-pager")
                .as_deref(),
            Some("0.1.5")
        );
    }

    // ────────────────────────────────────────────────────────────────────── derive_channel — invariant matrix. Tests the
    // pure comparison logic that determines [alpha] vs [stable]. Covers current 0.1.X-alpha.N, future 0.2.X, edge cases, and
    // errors. ──────────────────────────────────────────────────────────────────────

    #[test]
    fn test_derive_channel_matrix() {
        // (current, stable_pointer, expected_channel)
        let cases: &[(&str, &str, Option<&str>)] = &[
            // ── Current 0.1.X workflow ──
            ("0.1.220-alpha.2", "0.1.219", Some("alpha")), // alpha ahead of stable
            ("0.1.219", "0.1.219", Some("stable")),        // stable user on latest
            ("0.1.218", "0.1.219", Some("stable")),        // stable user behind latest
            ("0.1.220-alpha.2", "0.1.220-alpha.2", Some("stable")), // pointer matches exactly
            ("0.1.220-alpha.2", "0.1.220", Some("stable")), // semver: release > pre-release
            // ── Future 0.2.X workflow ──
            ("0.2.5", "0.2.3", Some("alpha")), // alpha ahead of stable
            ("0.2.5", "0.2.5", Some("stable")), // promoted to stable
            ("0.2.3", "0.2.5", Some("stable")), // behind stable
            ("0.2.0", "0.2.0", Some("stable")), // first release, both 0.2.0
            // ── Cross-regime upgrade ──
            ("0.2.0", "0.1.219", Some("alpha")), // new regime ahead of old stable
            ("0.1.220-alpha.2", "0.2.0", Some("stable")), // old pre-release < new stable
            // ── Error cases ──
            ("garbage", "0.1.219", None), // unparseable current
            ("0.1.219", "garbage", None), // unparseable stable
            ("", "0.1.219", None),        // empty current
            ("0.1.219", "", None),        // empty stable
        ];

        for (current, stable, expected) in cases {
            let result = derive_channel(current, stable);
            assert_eq!(
                result, *expected,
                "derive_channel({:?}, {:?}) = {:?}, expected {:?}",
                current, stable, result, expected,
            );
        }
    }

    // ──────────────────────────────────────────────────────────────────────
    // semver_max — invariant matrix
    // ──────────────────────────────────────────────────────────────────────

    #[test]
    fn test_semver_max_matrix() {
        // (a, b, expected)
        let cases: &[(&str, &str, &str)] = &[
            ("0.1.140", "0.1.140", "0.1.140"),                         // equal
            ("0.1.140", "0.1.141", "0.1.141"),                         // b higher
            ("0.1.141", "0.1.140", "0.1.141"),                         // a higher
            ("0.1.148-alpha.3", "0.1.148", "0.1.148"),                 // release > pre-release
            ("0.1.148", "0.1.148-alpha.3", "0.1.148"),                 // commutative
            ("0.1.148-alpha.1", "0.1.148-alpha.3", "0.1.148-alpha.3"), // pre-release ordering
            ("0.1.149-alpha.1", "0.1.148", "0.1.149-alpha.1"),         // higher base wins
            ("0.0.0", "0.0.1", "0.0.1"),                               // zero versions
            ("0.99.99", "1.0.0", "1.0.0"),                             // major jump
        ];

        for (a, b, expected) in cases {
            assert_eq!(
                semver_max(a, b).unwrap(),
                *expected,
                "semver_max({:?}, {:?})",
                a,
                b,
            );
        }
    }

    #[test]
    fn test_semver_max_invalid_input_returns_err() {
        assert!(semver_max("garbage", "0.1.141").is_err());
        assert!(semver_max("0.1.141", "garbage").is_err());
        assert!(semver_max("foo", "bar").is_err());
    }

    // ──────────────────────────────────────────────────────────────────────
    // GrokVersion JSON shape — backward compatibility invariants
    // ──────────────────────────────────────────────────────────────────────

    #[test]
    fn test_version_json_backward_compat() {
        // Old format (no stable_version) must parse; serde(default) fills None
        let old = r#"{"version":"0.1.180","checked_at":"2026-04-22T10:30:00Z"}"#;
        let v: GrokVersion = serde_json::from_str(old).unwrap();
        assert_eq!(v.version, "0.1.180");
        assert!(v.stable_version.is_none());

        // New format with stable_version round-trips correctly.
        let now = time::OffsetDateTime::now_utc();
        let new = GrokVersion::new("0.2.5".to_string(), Some("0.2.3".to_string()), now);
        let json = serde_json::to_string(&new).unwrap();
        let parsed: GrokVersion = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.version, "0.2.5");
        assert_eq!(parsed.stable_version.as_deref(), Some("0.2.3"));

        assert!(
            time::OffsetDateTime::parse(
                &parsed.checked_at,
                &time::format_description::well_known::Rfc3339,
            )
            .is_ok()
        );

        // Unknown fields are ignored (forward-compat).
        let future = r#"{"version":"0.1.180","checked_at":"2026-04-22T10:30:00Z","future":"ok"}"#;
        assert!(serde_json::from_str::<GrokVersion>(future).is_ok());

        // Missing required field (checked_at) is rejected.
        let missing = r#"{"version":"0.1.180"}"#;
        assert!(serde_json::from_str::<GrokVersion>(missing).is_err());
    }

    // ──────────────────────────────────────────────────────────────────────
    // is_fresh — TTL boundary invariants
    // ──────────────────────────────────────────────────────────────────────

    #[test]
    fn test_is_fresh_ttl_boundaries() {
        let now = time::OffsetDateTime::now_utc();
        let v = GrokVersion::new("0.1.200".to_string(), None, now);

        // Within the TTL the timestamp is fresh
        assert!(v.is_fresh(now, Duration::from_secs(60)));
        assert!(v.is_fresh(now + Duration::from_secs(29), Duration::from_secs(30)));

        // At the TTL boundary it is not fresh (strict <)
        assert!(!v.is_fresh(now + Duration::from_secs(30), Duration::from_secs(30)));

        // Past the TTL it is not fresh
        assert!(!v.is_fresh(now + Duration::from_secs(31), Duration::from_secs(30)));

        // A zero TTL is never fresh
        assert!(!v.is_fresh(now, Duration::ZERO));

        // A malformed timestamp is not fresh
        let bad = GrokVersion {
            version: "0.1.200".to_string(),
            stable_version: None,
            checked_at: "not-rfc3339".to_string(),
        };
        assert!(!bad.is_fresh(now, Duration::from_secs(60)));
    }
}
