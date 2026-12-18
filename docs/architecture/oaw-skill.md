# `oaw` skill 对外接口（SKILL）

- **日期**: 2026-12-15
- **状态**: SKL-01…05 已实现
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **Skill 包**: [`skills/openawork/`](../../skills/openawork/SKILL.md)

---

## 1. 目标与边界（SKL-01）

让 Claude Code / Codex 等外部 agent 通过 skill **复用已有 `oaw` CLI 的凭证链**查询 / 操作
OpenAWork，不重做 CLI：

- 网关地址：`OPENAWORK_GATEWAY_URL` / `OAW_GATEWAY_BASE_URL`，否则执行
  `oaw gateway status --json` 读取 `endpoints.configured.models_base_url` /
  `endpoints.inference_base_url` / `mode.base_url` 并剥掉结尾 `/v1`；
- 凭据：只读环境变量 `OPENAWORK_CLI_API_KEY`（网关侧 `external-events` / `openai-compat`
  使用的同一个 CLI key）；**不暴露也不会索要管理员 JWT / 密码**；脚本不打印、不回显 token，
  不接受 token 命令行参数；
- `oaw` CLI 现有盘点：`gateway status [--json] [--probe]`、`gateway models`、`sessions list/search/delete`、
  `models`、`worktree create/list/show/rm/gc`、`export`、`usage`、`agent`（TUI / headless / ACP）。
  CLI 本身没有直接操作网关会话/任务池/发送消息的命令，因此 skill 提供一个薄脚本
  `skills/openawork/scripts/openawork.mjs`，只负责调用网关 `/skill/*` 接口；
- 不新建任务模型：任务查询直接复用 POOL 的 `listTaskPool`（统一 DTO，handoff / dispatch / subagent
  三来源），外部 agent 只面对一套 `TaskPoolItem`。

---

## 2. 网关接口（`routes/skill.ts`）

全部用 CLI key 鉴权（`Authorization: Bearer <OPENAWORK_CLI_API_KEY>` 或 `x-api-key`）；
未配置 key → 503 `cli_key_absent`，错误 → 401 `unauthorized`，多账号未指定
`OPENAWORK_CLI_USER_EMAIL` → 409 `cli_user_unresolved`。归属账号由 `resolveCliUserId()` 解析，
非归属会话一律 404（不泄露存在性）。

| 方法 | 路径                                              | 说明                                                                                                                                                               |
| ---- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GET  | `/skill/status`                                   | `{ gateway: { version, ownerUserId }, auth:'cli_api_key', capabilities:[status,sessions,tasks,read,send,attach], limits }`                                         |
| GET  | `/skill/sessions?limit=&cursor=`                  | 归属用户会话列表（游标分页，`(updated_at,id)` 复用 `session-list-cursor`）；含 `stateStatus / lastTurnStatus / hostId / workingDirectory / workspaceKind / branch` |
| GET  | `/skill/sessions/:sessionId?limit=&messages=0\|1` | 会话详情 + 最近消息摘要（text / toolCalls / toolErrors；默认含消息）                                                                                               |
| GET  | `/skill/tasks?limit=&cursor=&kind=&status=`       | 统一任务池（复用 `listTaskPool` + `countTaskPoolSources`），游标复用 `decodeTaskPoolCursor`                                                                        |
| POST | `/skill/sessions/:sessionId/messages`             | 发送消息（入服务端 composer queue + 触发 `scheduleComposerQueueAutoRun`）；必须 `confirm:true`；按 `itemId` 幂等；202 新受理 / 200 幂等重放                        |
| POST | `/skill/sessions/:sessionId/attach`               | 上传附件（base64 → 会话磁盘产物，≤24MiB）；必须 `confirm:true`；返回 `artifact.id/name/mimeType/sizeBytes`                                                         |

写操作 **fail closed**：缺 `confirm:true` 返回 400 `confirmation_required`。会话消息进入
composer queue 后，空闲会话自动起一轮、运行中会话保持排队，与 Web 端队列语义一致。

---

## 3. Skill 包与命令（SKL-02、SKL-03）

```text
skills/openawork/
├── SKILL.md
└── scripts/openawork.mjs
```

| 命令                                                     | 类型 | 说明                                                                                                      |
| -------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------- |
| `status`                                                 | 只读 | 能力探测；404 `skill_routes_unavailable` 时按 skill 指引降级到 `oaw gateway status` / `oaw sessions list` |
| `sessions [--limit N] [--cursor C]`                      | 只读 | 会话列表                                                                                                  |
| `read <sessionId> [--limit N] [--no-messages]`           | 只读 | 会话详情与消息摘要                                                                                        |
| `tasks [--kind K] [--status S] [--limit N] [--cursor C]` | 只读 | 统一任务池                                                                                                |
| `send <sessionId> <text...> --yes [--item-id ID]`        | 写   | 需要确认；不带 `--yes` 本地直接退出码 2（不发请求）                                                       |
| `attach <sessionId> <file> --yes [--mime MIME]`          | 写   | 需要确认；本地读取文件并 base64 上传                                                                      |

错误统一输出到 stderr：`{ ok:false, error:{ code, message, status, httpStatus? } }`，覆盖
`gateway_url_unresolved` / `cli_key_missing` / `unauthorized` / `network_error` /
`confirmation_required` / `invalid_cursor` 等服务端 `data.code`。SKILL.md 明确要求：
写操作先向用户展示目标与内容并取得明确同意，再追加 `--yes`，禁止自动重试确认。

安装到外部 agent：把整个 `skills/openawork/` 复制到 Claude Code 的 `~/.claude/skills/openawork`
或 Codex 的 `~/.codex/skills/openawork`（或项目级 skills 目录）。

---

## 4. 与 external events 契约的关系

外部 CLI 自身会话镜像仍走既有 L2 协议（`POST /sessions/external-mirror` +
`POST /sessions/:id/external-events`，与 `/skill/*` 共用同一个 CLI key）：

- 批量 ≤ 200 条；`seq` 在同一 `clientRequestId` 内连续递增（每轮从 1 开始，不必跨轮全局单调）；
- 事件体判别字段 `type`（25 个 chunk），bookend 判别字段 `kind`（7 个变体：`run_completed` /
  `run_cancelled` / `run_failed` / `interaction_wait` / `interaction_resumed` / `tool_handoff` /
  `permission_paused`）；
- 409 `cursor_gap` 按 `expected` 重发，409 `run_closed` 不重试；403 `session_owned_by_other_user`
  不重试；503 `cli_key_absent` 是部署问题。

---

## 5. 测试与文档（SKL-04、SKL-05）

- `services/agent-gateway/src/__tests__/routes/skill-routes.test.ts`（6 例）：
  - auth/status；会话分页与 read 摘要；跨用户 404；
  - tasks 复用 POOL DTO 并过滤归属；
  - send 未确认 400、确认后入队与幂等重放、跨用户 404；
  - attach 未确认 400、确认后落盘可读回；
  - **真实调用**：启动真实 Fastify 端口，用 `node skills/openawork/scripts/openawork.mjs`
    依次执行 `status → sessions → tasks → read → send(无 --yes 退出码 2 且不入队) →
send --yes → attach --yes`，验证外部 agent 路径可用。
- 本文件与 `skills/openawork/SKILL.md`。
