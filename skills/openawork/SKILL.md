---
name: openawork
description: 通过已有 `oaw` CLI 的凭证链查询/操作 OpenAWork 会话、任务池与附件（只读优先；send / attach 写操作必须经用户显式确认）。适用于外部 agent（Claude Code / Codex 等）需要查看 OpenAWork 会话进度、统一任务池状态，或在获得确认后向指定会话发送消息 / 上传附件时。
compatibility: 需要 Node.js 20+；网关侧配置 `OPENAWORK_CLI_API_KEY`（只复用 CLI 凭据，不使用也不会索要管理员 JWT）；可设置 `OPENAWORK_GATEWAY_URL` 或已配置 `oaw gateway`（`[cli] mode = "gateway"` + `[gateway] base_url`）。
---

# OpenAWork 对外 Skill

这个 skill 让外部 agent **通过已有的 `oaw` 凭证链接入 OpenAWork**，而不是重做一套 CLI /
任务模型。所有命令都调本目录的薄客户端 `scripts/openawork.mjs`（经网关 `/skill/*` 接口，
复用 POOL 的统一任务池 DTO 与会话存储）。

## 安装到外部 agent

整个 `skills/openawork/` 目录（含 `SKILL.md` 与 `scripts/openawork.mjs`）需复制到外部 agent 的
skills 目录，例如 Claude Code 的 `~/.claude/skills/openawork`、Codex 的
`~/.codex/skills/openawork`，或项目级 skills 目录。复制后脚本位于
`<skills 根>/openawork/scripts/openawork.mjs`；下文示例的
`node skills/openawork/scripts/openawork.mjs` 假定在仓库根执行，安装到别处时请把该前缀
替换为实际路径（如 `node ~/.claude/skills/openawork/scripts/openawork.mjs`）。

## 准备

1. 确认网关已配置 `OPENAWORK_CLI_API_KEY`，且当前 shell 环境可读取同名变量（**不要**把 token
   写进命令行、日志或回答里）。
2. 网关地址解析顺序：
   - `OPENAWORK_GATEWAY_URL`（或 `OAW_GATEWAY_BASE_URL`）；
   - 否则自动执行 `oaw gateway status --json`，从 `endpoints.configured.models_base_url` /
     `endpoints.inference_base_url` / `mode.base_url` 取站点根（自动剥掉结尾 `/v1`）。
3. 先做能力探测：
   ```bash
   node skills/openawork/scripts/openawork.mjs status
   ```
   成功会返回 `capabilities`（`status` / `sessions` / `tasks` / `read` / `send` / `attach`）
   与 `limits`。若返回 404 `skill_routes_unavailable` 表示网关版本过旧：**只做只读降级**——
   使用 `oaw gateway status --json`、`oaw sessions list`、`oaw worktree list` 查询本机/CLI
   状态，不要尝试 `send` / `attach`。

## 只读命令（无需确认）

```bash
# 会话列表（游标分页）
node skills/openawork/scripts/openawork.mjs sessions --limit 20
node skills/openawork/scripts/openawork.mjs sessions --limit 20 --cursor <nextCursor>

# 读取会话详情 + 最近消息摘要（--no-messages 只看元数据）
node skills/openawork/scripts/openawork.mjs read <sessionId> --limit 20
node skills/openawork/scripts/openawork.mjs read <sessionId> --no-messages

# 统一任务池（与 Web「任务池」同 DTO：handoff / dispatch / subagent）
node skills/openawork/scripts/openawork.mjs tasks --kind handoff --status running --limit 20
```

输出统一是 JSON；`sessions` / `read` 会给出当前 `hostId`（`local` 或 `ssh:<id>`）、
`workingDirectory`、worktree 的 `branch` 等只读上下文，便于判断任务跑在哪。

## 写操作（必须先获得用户显式确认）

以下两个命令**默认拒绝**（退出码 2、`confirmation_required`）：

- `send <sessionId> <text...>`：向会话待发队列投递一条用户消息；空闲会话会自动启动一轮，
  运行中会话保持排队。幂等键可用 `--item-id`。
- `attach <sessionId> <file>`：把本地文件作为会话产物上传（单文件 ≤ 24MiB）；模型可经产物引用读取。

正确流程：

1. 先向用户展示目标会话 id、要发送的文本或要上传的文件路径，并取得明确同意；
2. 确认后追加 `--yes`（脚本据此向网关发送 `confirm: true`）：
   ```bash
   node skills/openawork/scripts/openawork.mjs send <sessionId> "请检查构建失败原因" --yes
   node skills/openawork/scripts/openawork.mjs attach <sessionId> ./report.md --yes
   ```
3. 收到回执（`accepted: true` + `itemId` 或 `artifact.id`）后，用 `read` 轮询会话查看结果；
   `send` 的回执只表示**已受理**，不代表模型已完成回答。

## 错误处理与安全

- 错误统一输出到 stderr，形状为 `{ ok:false, error:{ code, message, status, httpStatus? } }`
  （`cli_key_absent` / `unauthorized` / `cli_user_unresolved` / `confirmation_required` /
  `session_not_found` / `invalid_cursor` / `attachment_too_large` / `network_error` 等）；
  遇到 `confirmation_required` 必须回到用户确认，禁止自动追加 `--yes` 重试。
- 脚本只从环境变量 `OPENAWORK_CLI_API_KEY` 读取凭据，不打印、不回显、不接受 token 参数；
  不要指导用户把管理员密码 / JWT 交给外部 agent。
- 所有读写都按 CLI 归属账号隔离：非归属会话返回 404；不要尝试枚举或猜测其它会话 id。
- 外部 CLI 自己的本地会话镜像仍走既有协议（`oaw gateway status --json` 的
  `events_base_url`）：`POST /sessions/external-mirror` 建镜像记录，
  `POST /sessions/:id/external-events` 投递事件（单批 ≤ 200，`seq` 在
  `clientRequestId` 内从 1 连续递增，事件判别字段是 `type`，bookend 判别字段是 `kind`，
  409 `run_closed` 不重试 / `cursor_gap` 按 `expected` 重发）。
