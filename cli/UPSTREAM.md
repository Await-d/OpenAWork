# UPSTREAM：本目录的上游来源与同步策略

## 1. 来源

| 项 | 值 |
|---|---|
| 上游项目 | Grok Build（SpaceXAI 的终端 AI 编程 Agent，Rust） |
| 本地基线路径 | `../temp/grok-build`（**只读参考库**，见 `.agentdocs/workflow/261202-grok-build借鉴盘点.md`） |
| `SOURCE_REV` | `559751fdcec02d413e4c57c8832ab275e4f44980`（上游 monorepo 的完整 commit SHA） |
| 上游 git HEAD | `2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8`（"Synced from monorepo"） |
| 许可 | Apache-2.0（first-party） |

## 2. 为什么本目录没有 `.git`

复制时排除了 `.git`（67M）与 `target`，原因：

1. 本目录要纳入 OpenAWork 主仓版本管理，嵌套 git 仓库会让主仓把它当作 gitlink/submodule，状态混乱；
2. 主仓的历史应当是**我们的**改造历史，而不是上游历史的延伸。

代价：无法用 `git merge upstream` 做三方合并。同步策略见 §4。

## 3. 品牌常量的唯一真相源

改品牌时改这里，**不要**散落改字面量：

| 位置 | 内容 |
|---|---|
| `crates/codegen/xai-dirs/src/lib.rs` 的 `pub mod brand` | `CLI_NAME` / `DISPLAY_NAME` / `ENV_PREFIX` / `HOME_DIR_NAME` / `SYSTEM_DIR_NAME` / `LEGACY_ENV_PREFIX` |
| `crates/codegen/xai-grok-pager-bin/Cargo.toml` | `[[bin]] name`、`default-run` |
| `crates/codegen/xai-grok-pager/src/app/cli.rs` | `PagerArgs` 的 `#[command(name, about)]` 与 `parse_cli()` 的白名单 |

> `cli.rs` 的 `name` 用字面量而非 `brand::CLI_NAME`：clap derive 的 `name` 属性对表达式求值的支持随版本变化，字面量最稳。**改品牌时必须同步改这两处。**

## 4. 上游同步策略（vendor-style）

不追求自动合并，按「差异集重放」处理：

1. 在 `temp/grok-build` 拉取新版本，记录新的 `SOURCE_REV`；
2. 用 `diff -r --exclude target --exclude .git temp/grok-build cli/` 得到我们的全部改动；
3. 把改动按类归档（brand / gateway / exit-code / docs），逐类重放到新基线；
4. 更新本文件的 `SOURCE_REV` 与 §5 的改动清单。

**抗冲突设计**：内部 crate 命名空间（`xai-*`）**刻意不改**。它让我们的 diff 集中在少数文件，
而不是 2000+ 文件的改名，这是本方案能在上游更新时活下来的前提。

## 4.1 改提示词模板的正确流程（重要）

提示词模板**不以明文进二进制**：`xai-grok-agent/templates/*.md` 在构建前被 XOR 加密，
运行时读的是 `src/prompt/prompt_encrypted.rs` 里硬编码的字节数组。

```
templates/prompt.md ──(XOR, seed)──▶ prompt_encrypted.rs::BASE_PROMPT_ENC ──(decrypt)──▶ 运行时
```

因此**只改 `.md` 不会生效**，而且 `prompt::template::tests::test_encrypted_templates_not_stale`
会立即失败。改完模板必须跑：

```bash
python3 scripts/encrypt_templates.py
```

- 算法：`b ^ ((seed + i) & 0xFF)`，`PROMPT_SEEDS = [0x5A, 0x7B, 0x3D]`
- 该脚本**上游已删**（生成文件的头部注释与测试失败消息都还在引用它），本仓已补回
- 三个模板按 seed 顺序绑定：`prompt.md` / `apply_patch_prompt.md` / `subagent_prompt.md`

## 5. 相对上游的改动清单（随进度更新）

| 类别 | 文件 | 状态 |
|---|---|---|
| brand | `crates/codegen/xai-dirs/src/lib.rs`（新增 `brand` 模块 + `brand_env_os`；`.grok`→`brand::HOME_DIR_NAME`；`GROK_HOME`→双读） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-pager-bin/Cargo.toml`（`[[bin]] name` / `default-run` → `oaw`） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-pager/src/app/cli.rs`（`#[command(name, about)]`、`parse_cli()` 白名单） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-config/src/paths.rs`（`/etc/grok`→`/etc/oaw`；`bin/grok`→`bin/oaw`） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-shell/src/leader/mod.rs`（`managed_grok_bin_name()` → `brand::CLI_NAME`） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-agent/src/prompt/context.rs`（`DEFAULT_SYSTEM_PROMPT_LABEL` → `OpenAWork`） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-agent/templates/*.md`（去 `released by xAI`；`~/.grok/docs` → `~/.oaw/docs`） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-shell/src/session/templates/goal_*.md`（`xAI Grok Build harness` → `OpenAWork harness`） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-pager/src/views/welcome/{hero_box,mod}.rs`（首屏副标题、版本徽章、ZDR/信任文案） | ✅ 已改 |
| privacy | `crates/codegen/xai-grok-config/src/distribution.rs`（`current()` 扣留 `Telemetry` + `ErrorReporting`） | ✅ 已改 |
| privacy | `crates/codegen/xai-grok-update/src/auto_update.rs`（自更新默认关闭，删首次运行持久化） | ✅ 已改 |
| tooling | `scripts/encrypt_templates.py`（补回上游删除的生成脚本） | ✅ 新增 |
| brand | `crates/codegen/xai-grok-env/src/registry.rs`（新增 `brand_env_string` / `brand_env_bool`；`FIRST_PARTY_CREDENTIAL_ENV_VARS` 加 `OAW_AUTH` / `OAW_AUTH_PATH`） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-config/src/endpoints.rs`（`EndpointsConfig::default()` 的 **13 个** `GROK_*` 直读改双读；`OTEL_*` 保持原样，它不是品牌变量） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-config/src/env_overlay.rs`（`GROK_CONFIG` / `GROK_CONFIG_PATH` 改 `brand_env_os` 双读） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-login/src/{device_code,flow,config}.rs`（`referrer` 透传，`OAW_OAUTH2_REFERRER` 对 device flow 也生效；`grok login` → `oaw login` 文案） | ✅ 已改 |
| feature | `crates/codegen/xai-grok-pager/src/gateway_cmd.rs` + `app/cli.rs` + `pager-bin/src/main.rs`（新增 `oaw gateway status\|models`；status 另展示每个 model 的 `api_backend` 与 `catalog_from_endpoint`） | ✅ 新增 |
| feature | `crates/codegen/xai-grok-shell/src/agent/config.rs`（新增 `pub fn effective_model_backends(cfg)` + 2 条不变量测试；不把 `resolve_model_list`/`ModelEntry` 提为 `pub`） | ✅ 已改 |
| test-fix | `crates/codegen/xai-grok-shell/src/session/acp_session_tests/tool_layer_images_bridge_tests.rs`（缺 `use base64::Engine;`，导致 **整个 shell lib-test 目标编译不过、7063 个测试一个都跑不了**）**上游同样有此问题** | ✅ 已改 |
| dep-fix | `Cargo.toml`（`gcloud-storage` 的 `jwt-aws-lc-rs` → `jwt-rust-crypto`）**注意：这是上游 bug** —— 两个 crypto 后端同时开启会让 `jsonwebtoken` 10.x 的 `get_default()` 退化成 panic stub，任何在 `oidc/login.rs` 装好 provider 之前碰到 JWT 的路径都会 panic。**vendor 同步时不要回退成 `jwt-aws-lc-rs`** | ✅ 已改 |
| test-fix | `crates/codegen/xai-grok-login/src/{jwt.rs,auth_provider_tests.rs}`（新增 once 守卫的 `ensure_crypto_provider()`；`EXPECTED` 脱敏清单补两个 `OAW_*`） | ✅ 已改 |
| test-fix | `crates/codegen/xai-grok-config/src/fs_atomic_tests.rs`（`unix_file_id_ignores_mode_and_ctime` 硬编码 `chmod 0o600`，在 `umask 0077` 下是空操作 → 必挂；改为按种子文件实际模式翻转）**上游同样有此 bug** | ✅ 已改 |
| removal | `crates/codegen/xai-grok-pager/tests/registered_features_are_documented.rs`（`include_str!` 引用上游开源版已剔除的 `docs/internal/*.md`，编译期即失败；保留会让整个 pager test target 无法构建，连带 2000+ 测试跑不了） | 已删 |

| brand | `crates/codegen/xai-grok-env/src/lib.rs`（`resolve()` 从裸 `std::env::var("GROK_PRODUCTION…")` 改为走 `brand_env_string`；`env_prefix()` → `env_suffix()`；原 `test_env_prefix` 改成**行为**断言 `endpoint_overrides_accept_both_brand_spellings`）**踩过的坑**：`var_suffix` 自带前导下划线（`"_WS_URL"`），拼接时不能再补 `_`，否则得到 `OAW_PRODUCTION__WS_URL` 双下划线 | ✅ 已改 |
| brand | `crates/codegen/xai-grok-shell/src/agent/auth_method.rs`（`AUTH_ERROR_SESSION_EXPIRED` / `AUTH_ERROR_API_KEY` / `PREFERRED_OIDC_UNAVAILABLE` 改 `oaw` + `~/.oaw`；ACP `authMethods` 展示名 `label.unwrap_or(brand::DISPLAY_NAME)`，**`id=\"grok.com\"` 保留**因 ACP 客户端按它匹配） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-shell/src/agent/mvp_agent/acp_agent.rs`（`has_cached_token = remedy.is_self_healing()` → `= true`：前者语义是「下次再试可能成功」，后者是「磁盘上有凭据」，混淆后会把「刷新失败但可自愈」报成「没有缓存 token」） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-pager/src/headless.rs`（`auth_required_message` 用 `xai_dirs::brand::CLI_NAME` 拼文案 —— **`-p` 无凭据时走的是这里**，不是 `auth_method.rs` 那几个常量） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-pager/src/app/cli.rs`（clap doc string / `long_about` 的 21 处旧品牌字面量；`--secret` 的 `env` 改 `OAW_AGENT_SECRET` 并在 `get_secret` 里保留 `GROK_AGENT_SECRET` 回退；`--sandbox` 的 `GROK_SANDBOX` **刻意不改**，见下） | ✅ 已改 |
| brand | `crates/codegen/xai-grok-shell/src/agent/config.rs`（`ConfigModelOverride` 补 `auth_scheme: Option<AuthScheme>` 并在 `apply()` 里搬进 `ModelInfo` —— 否则 `config.toml` 写 `auth_scheme` 被静默丢弃、永远回落 `Bearer`）**注意**：改这个 struct 时 `oldString` 必须带它独有字段（如 `mtls_cert_dir`）作锚点，只用 `api_backend` 那串会跨 struct 命中 `ModelEntryConfig` | ✅ 已改 |
| **保留** | `GROK_SANDBOX`（clap `--sandbox` 的 `env`）**不改名**。三处硬耦合：`xai-grok-tools` 给 agent 子 shell 清洗环境时按该前缀过滤、`GROK_SANDBOX_MODE` 同族变量、上游 user-guide 与 `sandbox.auto_allow_bash` 文档。只改这一个 `env` 属性会得到「一半新一半旧」的变量族 —— 比留旧名更糟，因为它看起来改完了。vendor 同步时**不要**顺手改 | ⛔ 刻意保留 |
| **保留** | 59 处 `BoolFlag::env("GROK_…")` / `env_bool("GROK_…")` 特性开关**不做品牌双读**：它们不是 `cli/docs/` 承诺过的运维接口，改名要连同每组开关语义一起审，属独立议题 | ⛔ 刻意保留 |

| **保留** | `crates/codegen/xai-grok-permission-rules/src/folder_trust.rs` 的 `folder_trust_inert()`（`option_env!("GROK_VERSION").is_none()` → feature 关闭）**不要改**。这是上游有意的设计：自建二进制若也弹信任屏，开发者每次运行都要回答一次。代价是**自建二进制会静默信任任意目录**，所以 release 流水线必须注入 `GROK_VERSION`（`release-cli.yml` 已如此）。运行时可用 `GROK_TEST_VERSION` 模拟 release 来验证这道门 —— 注意 `is_local_build` 的早退在 env 层之前，只设 `GROK_FOLDER_TRUST=1` 对自建二进制无效。验证记录：`temp/folder-trust-conclusion.md` | ⛔ 刻意保留 |
| brand | `crates/codegen/xai-grok-pager/assets/logo/logo07.txt` / `logo05.txt`（把上游的抽象标记换成 `oaw` 字标；**行数与最大宽度必须保持 7/14 与 5/10**，否则 `full_logo_line_count()` / `full_logo_visual_width()` 与 `hero_box.rs` 的列宽计算要跟着改） | ✅ 已改 |

## 6. 法务（不可删）

- `LICENSE`（Apache-2.0）
- `THIRD-PARTY-NOTICES`（含 **openai/codex 与 sst/opencode 的源码移植**，Apache §4(b) 要求声明修改）
- `crates/codegen/xai-grok-tools/THIRD_PARTY_NOTICES.md`
- `third_party/NOTICE`

本目录对其做了修改，**分发时必须保留上述文件并在其中声明"本项目对其进行了修改"**。
