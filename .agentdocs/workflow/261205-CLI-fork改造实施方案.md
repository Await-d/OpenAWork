# CLI fork 改造实施方案（grok-build → 我们的 CLI）

> 基线：`temp/grok-build`，`SOURCE_REV 559751fdcec02d413e4c57c8832ab275e4f44980`
> 状态：**规划中，未开工**。本文件是实施方案，代码未改动。
> 关联：`.agentdocs/workflow/261202-grok-build借鉴盘点.md`（**方向不同，见 §6.1**）

---

## 1. Task Overview

把 `temp/grok-build`（xAI 的 Rust CLI/TUI，对外发行名 `grok`）改造为**我们自己的 CLI**：

- 后端：**两者都要** —— 默认走内置三协议（`chat_completions` / `responses` / `messages`）配置化接入，同时保留一层**自有网关适配**（新增 `ApiBackend` 第 4 变体）
- 品牌：**完整 rebrand**（二进制名、CLI 显示名、路径前缀、环境变量、端点 URL、遥测、安装脚本、27+9 篇文档、提示词自称、logo）
- 范围：**三形态全覆盖**（交互 TUI / headless `-p` / ACP `agent stdio`），契约一次定完，分期实施

不在范围内：把 grok 能力借鉴进 OpenAWork 的 TypeScript 代码（那是 261202 的任务）；改动 OpenAWork 自身 gateway / web / desktop。

---

## 2. Current Analysis

### 2.1 现状事实（已由两轮只读审计核实，非推测）

| 层 | 归属 | 关键事实 |
|---|---|---|
| 入口 | `crates/codegen/xai-grok-pager-bin/src/main.rs`（3793 行） | `fn main()` L2036、`async_main` L2133；承担 allocator / 子进程再入 / crash handler / update 收敛 / leader / workspace / jemalloc |
| 命令面 | `xai-grok-pager/src/app/cli.rs` | clap derive；`Command` L7（24 个顶层子命令）、`PagerArgs` L416、`AgentCmd` L330 |
| 模式分发 | `main.rs:2140-2143` | `is_interactive = command.is_none() && single.is_none() && prompt_json.is_none() && prompt_file.is_none()` |
| 配置 | `xai-grok-config/src/config_layers.rs` | `ConfigLayers` L20（8 层 TOML 深合并）、`effective_config_base` L118；overlay **fail-closed 白名单**（L26-29） |
| 路径 | `xai-dirs/src/lib.rs` | `grok_home()` L81 / `default_grok_home()` L75：`$GROK_HOME` 优先，否则 `~/.grok` |
| 认证 | `xai-grok-login/` | **无 keychain**；`auth.json` + `auth.json.lock` flock（`storage.rs:56`）；`AuthManager`（`manager.rs:135`）单飞刷新；loopback PKCE / RFC8628 device code / 企业 OIDC |
| 模型接入 | `xai-grok-sampling-types/src/types.rs:1104` + `sampler/src/stream/{chat_completions,responses,messages}.rs` | `ApiBackend{ChatCompletions(default),Responses,Messages}`；统一出口 `sampler/src/events.rs:39 SamplingEvent` |
| agent 循环 | `xai-grok-shell/src/session/acp_session_impl/turn.rs:1313` | `TurnOutcome{Completed,Cancelled,MaxTurnsReached,StationarityEnded}` |
| 工具 | `common/xai-tool-runtime/src/tool.rs:39` + `xai-grok-tools/src/registry/types.rs:699` | `Tool` trait（RPITIT `execute()`）+ 静态 builder 注册；MCP 走运行时 `register_tool` |
| 权限 | `xai-grok-permission-rules/src/{types,policy}.rs` + `xai-grok-workspace/src/permission/` | 规则层 `CompiledPolicy::evaluate` + 运行时 `PermissionManager::request`；always-allow 落 `permission.toml` **grant**，不写回 config 规则 |
| TUI | `xai-grok-pager`（ratatui + crossterm） | `AppView`（`app_view.rs:499`）、`ScreenMode{Fullscreen,Inline,Minimal}`（`app/mod.rs:386`）、inline 原语在 `xai-ratatui-inline` |
| 会话 | `shell/src/session/persistence.rs` | `~/.grok/sessions/<cwd>/<sid>/` + `chat_history.jsonl` + `summary.json`；`CHAT_FORMAT_VERSION = 1` |
| 构建 | `rust-toolchain.toml` / `.cargo/config.toml` / 根 `Cargo.toml` | Rust `1.94.0`；107 workspace members；`release-dist` 为分发 profile；musl 已加 RELRO/NX 硬化；`bin/protoc` 走 DotSlash |

### 2.2 必须承接的技术债

1. `main.rs` 3793 行职责过载，是最大重构候选。
2. 模式判定靠四个 `Option` 布尔组合，`is_interactive` 与 `HeadlessPrompt::from_args` 是**两处独立真相源**。
3. `-p` 语义漂移：实名 `--single`、alias `--print`，**不存在 `--prompt`**（`cli.rs:470-479`）。文档照抄会直接报错。
4. 退出码分散 6+ 处，无集中常量表。
5. 根 `Cargo.toml` 是**生成式**（README 明示 read-only），改依赖必须动 per-crate `Cargo.toml`。
6. 上游**不接受外部 PR**（`CONTRIBUTING.md:1-5`），fork 后自维护。

### 2.3 rebrand 成本结构（本方案最关键判断）

`grep -ril grok` 命中：`xai-grok-shell` 568 文件、`xai-grok-pager` 421、`xai-grok-tools` 189…… 全仓 **2000+ 文件**。

> **「完整 rebrand」的成本 90% 不在文案，而在 crate 命名空间。**
> 107 个 crate 全部 `xai-` / `xai-grok-` 前缀。改 crate 名 = 107 目录重命名 + 所有 `Cargo.toml` 依赖行 + 全仓 `use xai_grok_*` + lockfile 重建 + 每次上游同步全部冲突。

**决策 D-01（待用户确认）**：只改「用户可见层」，**内部 crate 命名空间一律不动**。这是 2 人月 vs 8 人月的分水岭。

---

## 3. Solution Design

### 3.1 三档改造路径（已选定中间档）

| 档 | 做法 | 工期 | 结论 |
|---|---|---|---|
| 配置级 | 不 fork，wrapper + `config.toml` + `requirements.toml` | 天级 | 已否决：品牌不可控 |
| **rebrand fork** | fork + 改可见层 + 内置三协议接自有端点 | 2 人月 | **选定** |
| 协议适配 | 再加自定义网关 crate | +4~6 周 | **选定（P3 独立阶段，feature flag 包裹）** |

### 3.2 目标命令面

保留现状 24 个子命令**不增不删**，只新增一组：

```
<cli> gateway login|status|models     # ★ 新增
```

理由：自定义后端需要比 `[model.*]` TOML 更轻的入口；`gateway status` 是排障第一落点。

### 3.3 配置优先级（语义不变，只换前缀）

```
system_managed → managed → user → env_overlay → requirements(user→system→mdm)
```

| 现状 | 目标 |
|---|---|
| `$GROK_HOME/config.toml` | `$<BRAND>_HOME/config.toml` |
| `/etc/grok/managed_config.toml` | `/etc/<cli>/managed_config.toml` |
| `GROK_CONFIG` / `GROK_CONFIG_PATH` | `<BRAND>_CONFIG` / `<BRAND>_CONFIG_PATH` |
| `XAI_API_KEY` | `<BRAND>_API_KEY`（保留 `XAI_API_KEY` 兼容别名） |

**不变量**：overlay 的 fail-closed 白名单**不得放宽**（它防的是环境变量覆盖 `toolset`/`permissions` 造成提权）。

### 3.4 后端适配（P3 核心）

```rust
pub enum ApiBackend {
    #[default] ChatCompletions,
    Responses,
    Messages,
    CustomGateway,   // 新增
}
```

- 协议实现落 `xai-grok-sampler/src/stream/gateway.rs`（与现有三个同签名）
- 帧解码独立成新 crate `xai-grok-gateway`（被 sampler 与 pager 双向依赖，放任一侧都会成环）
- **强约束**：`session_compact.rs:477/585/709` 等处对 `ApiBackend` 做 exhaustive match，编译器会强制补全 —— 这是安全保障，禁止用 `_ =>` 兜底绕过

适配层职责边界：
1. **只做协议翻译**（请求体 → 我方格式；SSE 帧 → `SamplingEvent`）
2. **不碰 agent 语义**（工具循环 / `TurnOutcome` / 权限审批留在 shell）
3. 必须实现的最小事件集：`StreamStarted` / `ChannelToken{Text,Reasoning}` / `ToolCallDelta` / `Completed` / `Failed`。**缺 `Completed` 会导致 turn 永不收尾**。

### 3.5 退出码集中化

新建 `crates/codegen/xai-grok-exit-code/`：

```rust
pub mod exit {
    pub const OK: i32 = 0;
    pub const FAILURE: i32 = 1;
    pub const USAGE: i32 = 2;
    pub const POLICY_DENIED: i32 = 3;   // 新增，区分于用法错误
    pub const SIGINT: i32 = 130;
    pub const SIGTERM: i32 = 143;
}
```

替换点（现状事实）：`main.rs:2128`、`main.rs:2050-2053`、`main.rs:2079-2080`、`version_policy.rs:97`、`instrumentation.rs:19`、`headless.rs:1360`。

> `validate_requirements()` 失败当前复用 2，与 clap 用法错误无法区分。改为 3 是**破坏性变更**，若有脚本依赖 `exit 2` 需先评估（见 R-07）。

### 3.6 目录组织

```
crates/codegen/
  xai-grok-pager-bin/     # 保持 composition root，只改 [[bin]] 名
  xai-grok-pager/         # TUI，只改可见层
  xai-grok-gateway/       # ★ 新增：自有网关 client（HTTP/SSE + 事件解码）
  xai-grok-exit-code/     # ★ 新增：退出码常量表
```

---

## 4. Complexity Assessment

- 原子步骤：50+ 可验证变更单元 → **+2**
- 并行流：P1/P2/P3/P4 可部分并行 → **+2**
- 模块/系统：6 组（入口·配置·认证·网关·TUI·文档） → **+1**
- 单步 >5 min：`cargo build --release`、PTY e2e → **+1**
- 结果需持久化 review：文件级清单 + 验收门禁 → **+1**
- OpenCode 可用（Mode A） → **−1**
- **总分：+6**
- **选定模式：Full orchestration**
- **理由**：跨 6 组子系统、50+ 单元，且 P0 有三个决策门（改造落点 / 品牌名 / 网关协议）必须先定，否则文件级清单方向会错。

---

## 5. Implementation Plan

### Phase 0：决策门与基线冻结（阻塞后续一切）

> 三个决策门未定，P1 之后的任务不得开工。

| ID | 任务 | 产出 | 验收 |
|---|---|---|---|
| T-01 | **决策门 D-01**：确认改造落点 —— 原地改 `temp/grok-build`，还是复制到 `cli/`（或独立仓库）后再改 | 落点路径写入本文档 §6.2 | 路径唯一、可写、`git` 状态干净 |
| T-02 | **决策门 D-02**：确认品牌名、二进制名、`<BRAND>_HOME` 前缀 | 命名表写入 §6.2 | 无歧义，可直接替换 `<cli>`/`<BRAND>` 占位符 |
| T-03 | **决策门 D-03**：确认自有网关协议（SSE？帧类型？工具调用形状？） | 协议摘要或 fixture 样本 | 足以写 T-27 的解码器 |
| T-04 | 冻结上游：`git tag upstream-559751f`，`SOURCE_REV` 改为「我方基线 + upstream rev」双指针 | tag + 改后的 `SOURCE_REV` | `git tag` 可列出该 tag |
| T-05 | 基线构建验证：`cargo check -p xai-grok-pager-bin` | 命令输出 | exit 0（**这是全案唯一未实证的前提**） |
| T-06 | 验证 `bin/protoc` 的 DotSlash 依赖可用 | `dotslash --help` 或设 `$PROTOC` | proto codegen 不阻塞 |
| T-07 | 新建 `crates/codegen/xai-grok-exit-code/`（常量表，见 §3.5） | 新 crate + `lib.rs` | `cargo check -p xai-grok-exit-code` 通过 |

### Phase 1：品牌可见层（可独立回滚）

| ID | 任务 | 改动文件 | 验收 |
|---|---|---|---|
| T-08 | `[[bin]] name` + `default-run` 改我方名 | `xai-grok-pager-bin/Cargo.toml` | 产物名为 `<cli>` |
| T-09 | `PagerArgs` 的 `#[command(name/about)]` | `xai-grok-pager/src/app/cli.rs:394-410` | `--help` 头部为我方名 |
| T-10 | `grok_home()` / `default_grok_home()` 前缀 | `xai-dirs/src/lib.rs` | 全新 HOME 下生成 `~/.<cli>/` |
| T-11 | 配置文件名常量 + 系统目录 | `xai-grok-config/src/{loader,paths}.rs` | `/etc/<cli>/` 生效 |
| T-12 | `GROK_*` → `<BRAND>_*`，保留双读一个周期 | 全仓 env 读取点 | 旧 env 仍可用，新 env 优先 |
| T-13 | 遥测端点 + 默认 `enabled=false` | `xai-grok-telemetry/src/config.rs:132-201` | 抓包无外联 |
| T-14 | 自更新路径 + 默认 `auto_update=false` | `xai-grok-update/src/{auto_update,version_policy}.rs` | 启动不触发更新检查 |
| T-15 | 硬编码 URL 三类处置（端点→我方 / 法务→我方 / 促销→删） | 全仓 `https://*x.ai*` | `grep` 只剩白名单 |
| T-16 | UI 文案：状态栏、标题、`wrap` 帮助示例、`/grok-clone` | `xai-grok-pager/src/**` | 人工走查 |
| T-17 | 提示词自称（`prompt.md` / `subagent_prompt.md` / `goal_*.md` / `auto_mode_classifier_system_prompt.md`） | 5 个模板文件 | **行为对比**：改前后同 prompt 输出风格无异常漂移 |
| T-18 | logo 替换 | `xai-grok-pager/assets/logo` | 视觉确认 |
| T-19 | **P1 验收门**：`--version` / `doctor` / `-p "1+1" --output-format json` / 全新 HOME | — | 四项全过 |

### Phase 2：配置与认证

| ID | 任务 | 改动文件 | 验收 |
|---|---|---|---|
| T-20 | `auth.json` 路径 + `<BRAND>_AUTH_PATH` | `xai-grok-login/src/storage.rs:56` | 凭据落新目录，flock 仍生效 |
| T-21 | `AuthMode::External` 走我方 provider 命令 | `xai-grok-login/src/{model,manager}.rs` | `auth_provider.command` 产出 token 可用 |
| T-22 | device code 端点替换 | `xai-grok-login/src/device_code.rs:110/179` | 无浏览器环境可完成登录 |
| T-23 | `gateway login/status/models` 命令骨架 | `cli.rs` 新 `GatewayArgs` + `main.rs` 分发 | `--help` 可见，`status` 可跑 |
| T-24 | overlay fail-closed 白名单**复核不改** | `xai-grok-config/src/config_layers.rs:26-29` | 注入 `toolset.permissions` 被丢弃 |
| T-25 | **P2 验收门**：device-auth 登录 / logout 可重入 / 双进程并发刷新 / fail-closed | — | 四项全过 |

### Phase 3：自定义网关适配（最高风险）

| ID | 任务 | 改动文件 | 验收 |
|---|---|---|---|
| T-26 | 建 `crates/codegen/xai-grok-gateway/` 骨架（`client` / `decode` / `models` / `error`） | 新 crate | `cargo check` 通过 |
| T-27 | SSE 帧解码器 + **先写 fixture**（离线帧序列） | `xai-grok-gateway/src/decode.rs` | 单测用 fixture 驱动，不依赖网络 |
| T-28 | `ApiBackend::CustomGateway` + 能力方法 | `xai-grok-sampling-types/src/types.rs:1104` | 枚举可反序列化 `"gateway"` |
| T-29 | `stream/gateway.rs` 产出 `SamplingEvent` | `xai-grok-sampler/src/stream/gateway.rs` | 事件序列结构等价于 `chat_completions` |
| T-30 | 编译器驱动补全所有 exhaustive match | `session_compact.rs:477/585/709` 等 | **禁止 `_ =>` 兜底**，全部显式分支 |
| T-31 | 配置接受 `api_backend = "gateway"` | `xai-grok-config-types` / `xai-grok-models` | TOML 可解析 |
| T-32 | **P3 验收门**：4 种 output-format / 工具调用往返 / SIGINT 取消（exit 130，无连接泄漏） | — | 三项全过 |

### Phase 4：三形态收口与发行

| ID | 任务 | 产出 | 验收 |
|---|---|---|---|
| T-33 | TUI：`ScreenMode` 三模式 + 审批模态 + 状态栏品牌 | `xai-grok-pager/src/app/**` | PTY e2e 现有用例全绿 |
| T-34 | ACP：`agent stdio` 跑通 | `xai-grok-shell/src/agent/**` | 至少一个 ACP 客户端完成一轮 |
| T-35 | 文档：`user-guide` 27 篇 + `tutorial` 9 篇 | 全量替换品牌与命令名 | `-p` 逐条核对为 `--single`（**不是 `--prompt`**） |
| T-36 | 安装脚本（现状**不在仓库内**，必须自建） | `install.sh` + `install.ps1` | 干净 macOS/Linux 一次成功 |
| T-37 | CI release 流水线（现状无 CI） | `.github/workflows/release.yml` | 产出 6 个 target 产物 |
| T-38 | 外联核验 | 抓包报告 | 除显式法务链接外无 x.ai 请求 |
| T-39 | **P4 总验收门** | — | T-33/34/36/38 全过 + `preflight` 等价门禁 |

---

## 6. Notes

### 6.1 与 `261202-grok-build借鉴盘点` 的关系（**必须区分**）

| | 261202 | 本文（261205） |
|---|---|---|
| grok-build 角色 | **只读参考库**，禁止编辑 | **改造基线**，要 fork 并修改 |
| 产出 | 把能力移植进 OpenAWork 的 TS 代码 | 产出一个独立的 Rust CLI 产品 |
| 冲突点 | 261202 明确写「只读，禁止编辑」 | T-01 若选「原地改」，将违反该约定 |

**处置**：T-01 优先选「复制到独立目录后再改」，保持 `temp/grok-build` 只读不变，261202 的约定继续成立。

### 6.2 决策门记录

| 决策 | 取值 | 状态 |
|---|---|---|
| **D-01 改造落点** | `cli/`（`rsync` 自 `temp/grok-build`，排除 `.git` 与 `target`；`temp/grok-build` 保持只读） | ✅ 已定 |
| **D-02 品牌命名** | 二进制 `oaw` / 显示名 `OpenAWork CLI` / env 前缀 `OAW_` / home `~/.oaw` / 系统配置 `/etc/oaw` | ✅ 已定（**可一键替换**：只改 `xai-dirs::brand` 与 `cli.rs` 两处） |
| **D-03 网关协议细节** | 假设 SSE + 自定义 JSON 帧，P3 用 fixture 驱动；真实协议待补 | 🟡 假设值（不阻塞 P1/P2） |

**落点选择的理由**：`261202` 已把 `temp/grok-build` 声明为「只读参考库」。原地改会破坏那个约定；
复制到 `cli/` 后两条工作流互不干扰。代价是没有 `.git` 历史，用 `cli/UPSTREAM.md` 记录上游来源与
vendor-style 同步策略。

### 6.6 执行记录（2026-12-04）

| 任务 | 结果 | 证据 |
|---|---|---|
| T-04 | ✅ | `cli/UPSTREAM.md` 记录 `SOURCE_REV 559751f` + 上游 HEAD `2bdd1d6` + 同步策略（无 `.git`，改为文档溯源） |
| T-05 | ✅ | `cargo check -p xai-grok-pager-bin` exit 0，`Finished dev profile in 3m 48s` |
| T-06 | ✅ | protoc 28.3 经 `$PROTOC` 生效；未装 dotslash（`find_protoc()` 三级软回退，仅 `build.rs:47` 是硬失败） |
| T-08 | ✅ | `[[bin]] name = "oaw"`、`default-run = "oaw"` |
| T-09 | ✅ | `#[command(name = "oaw", about = "OpenAWork CLI")]` |
| T-10 | ✅ | 新增 `xai_dirs::brand` 模块 + `brand_env_os()` 双读；`~/.grok` → `~/.oaw` |

**T-09 的隐藏坑（已修）**：`parse_cli()` 里另有一处硬编码白名单
`.filter(|n| *n == "grok" || *n == "agent").unwrap_or("grok")`。只改 `#[command(name)]` 而不改它，
`--help` 的 usage 行仍会显示 `grok`（因为 argv[0] 是 `oaw` 不匹配白名单 → fallback 到 `grok`）。

### 6.3 风险登记

| ID | 风险 | 触发 | 缓解 |
|---|---|---|---|
| R-01 | `main.rs` 3793 行改动引发启动回归 | P1 必碰 | 先补 `run_and_shutdown_is_fast_without_blocking_work` 类用例；改动限制在 `async_main` 分发 + 常量替换 |
| R-02 | 品牌改动击穿 insta 快照 | P1/P4 | 分两次提交：先机械替换生成新快照，再人工 review diff；**禁止 `--accept` 盲收** |
| R-03 | 提示词改自称影响模型行为 | P1 | 单独提交 + 固定 prompt 改前后对比 |
| R-04 | 网关缺 `Completed` 事件导致 turn 悬挂 | P3 | `gateway.rs` 强制收尾断言 + 超时兜底 |
| R-05 | 上游同步冲突 | 长期 | **不改 crate 命名空间**（D-01）是核心抗冲突设计 |
| R-06 | 全 workspace 编译极慢 | 全程 | 始终 `cargo check -p <crate>`（README 明示） |
| R-07 | `POLICY_DENIED=3` 破坏依赖 `exit 2` 的脚本 | P0/P1 | 保守方案：保持 2，另设 3 表示其他；改动前搜我方脚本 |
| R-08 | **法务**：Apache-2.0 保留义务 + 第三方移植变更声明 | 分发时 | 保留 `LICENSE` / `THIRD-PARTY-NOTICES` / `third_party/NOTICE` / `xai-grok-tools/THIRD_PARTY_NOTICES.md`（含 **openai/codex 与 sst/opencode 源码移植**，Apache §4(b) 要求声明修改） |
| R-09 | 商标：仓库含 SpaceXAI logo 与 `x.ai` 品牌 | P1 | 全部替换，不得保留任何原商标 |
| R-10 | `prod/mc/cli-chat-proxy-types` 可能绑定内部服务契约 | P1 | **待确认 Q-07**；若不可用需整 crate 摘除并评估影响面 |

### 6.4 待确认问题（均有不阻塞假设）

| ID | 问题 | 假设值 |
|---|---|---|
| Q-01 | 品牌名 / 二进制名 / 前缀 | `<cli>` / `<BRAND>` 占位 |
| Q-02 | 网关是否 SSE、是否兼容 ACP、工具调用帧形状 | SSE + 自定义 JSON 帧；先写 fixture |
| Q-03 | 网关是否承载会话存储 | 否，仍本地 `chat_history.jsonl` |
| Q-04 | 是否保留 `GROK_*` / `XAI_API_KEY` 兼容别名 | 保留一个版本周期，双读 |
| Q-05 | 发行渠道 | 自建 `install.sh` + Release 产物 |
| Q-06 | 是否需要 Windows | 需要（`windows-msvc`），CI 只编译不跑 PTY |
| Q-07 | `prod/mc/cli-chat-proxy-types` 可否依赖 | 不可依赖，P1 摘除 |
| Q-08 | 是否接受「不改 crate 命名空间」 | **建议接受**，否则工期 ×4 |

### 6.5 门禁总表（每阶段结束必跑）

```
cargo check -p <改动 crate>          # 逐 crate，不做全 workspace
cargo test  -p <改动 crate>
cargo clippy -p <改动 crate>
cargo fmt --all --check
# 阶段专属：
P1: ./<cli> --version | doctor | -p "1+1" --output-format json
P3: 四种 output-format 冒烟 + SIGINT 取消
P4: PTY e2e + ACP 客户端 + 干净机安装 + 抓包
```

---

## 7. 实施顺序与并行建议

```
T-01..T-03（决策门，串行）
   ↓
T-04..T-07（基线，串行）
   ↓
   ├── P1 品牌（T-08..T-19）──┐
   ├── P2 认证（T-20..T-25）──┤ 可并行（改动文件不重叠）
   └── P3 网关（T-26..T-32）──┤ 可与 P1/P2 并行，但依赖 T-03
                              ↓
                        P4 收口（T-33..T-39，串行）
```

**并行纪律**（来自本仓历史教训）：
1. 同一文件的多处编辑**必须串行** —— 并行「加 import」+「改函数体」会基于旧快照互相覆盖，症状是「测试失败但不报错」。
2. `index.md` 等共享文件会被并行工作流用旧快照覆盖 —— 改完必须复核。
3. 每个任务完成后**立即**更新本文档 TODO 标记与 `master_plan.md` 状态行，不得批量补记。
