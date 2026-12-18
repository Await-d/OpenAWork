# Bot / 数字同事产品层（BOT）

- **日期**: 2026-12-15
- **状态**: BOT-01…07 已实现（团队版 MVP）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)

---

## 1. 数据模型（BOT-01）

在 `infra/db.ts` 的 `migrate()` 中新增三张表（均随 `users` 删除级联）：

```sql
bots (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  avatar TEXT,
  purpose TEXT NOT NULL DEFAULT '',
  persona TEXT NOT NULL DEFAULT '',
  memory TEXT NOT NULL DEFAULT '', -- MEMORY.md 正文
  agent_id TEXT,
  provider_id TEXT,
  workspace_root TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','archived')),
  created_at TEXT, updated_at TEXT
)
bot_triggers (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK(type IN ('channel','schedule','github','webhook')),
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT, updated_at TEXT
)
bot_who_can_ask (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  subject_type TEXT NOT NULL CHECK(subject_type IN ('owner','anyone','user','role','team')),
  subject_id TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  UNIQUE(bot_id, subject_type, subject_id)
)
```

存储与运行时逻辑收口在 `services/agent-gateway/src/bot/bot-store.ts`；路由在
`services/agent-gateway/src/routes/bots.ts`。所有路由按 JWT 用户归属（非归属 404）。

---

## 2. API

| 方法       | 路径                               | 说明                                                                                                                                                                                            |
| ---------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET        | `/bots`                            | 当前用户 Bot 列表                                                                                                                                                                               |
| POST       | `/bots`                            | 创建 Bot（`name` 必填；`avatar/purpose/persona/memory/agentId/providerId/workspaceRoot/status/whoCanAsk` 可选；`workspaceRoot` 走 `validateWorkspacePath` 白名单）；默认 who-can-ask 为 `owner` |
| GET        | `/bots/:botId`                     | 详情 + triggers + whoCanAsk                                                                                                                                                                     |
| PATCH      | `/bots/:botId`                     | 更新配置                                                                                                                                                                                        |
| DELETE     | `/bots/:botId`                     | 删除 Bot，并 best-effort 移除其绑定的 cron 任务                                                                                                                                                 |
| GET / PUT  | `/bots/:botId/memory`              | 查看 / 编辑 `MEMORY.md`（≤100k 字符；写入审计 `bot_config`）                                                                                                                                    |
| GET        | `/bots/:botId/home`                | Home 四列（见 §5）                                                                                                                                                                              |
| GET        | `/bots/:botId/audit`               | 该 Bot 的审计日志（`team_audit_logs` 中 `entity_type='bot'`，limit ≤200）                                                                                                                       |
| GET / POST | `/bots/:botId/triggers`            | 列出 / 创建触发器                                                                                                                                                                               |
| DELETE     | `/bots/:botId/triggers/:triggerId` | 删除触发器（schedule 同时移除关联 cron 任务）                                                                                                                                                   |
| GET / PUT  | `/bots/:botId/who-can-ask`         | 读取 / 替换 who-can-ask 规则（最多 50 条；`user/role/team` 必须带 `subjectId`）                                                                                                                 |

---

## 3. 渠道入站路由（BOT-02）

`channels/router.ts` 的 `onAgentRun` 在 `resolveChannelMemberAcl` 之后：

1. `findBotForChannelInbound({ ownerUserId, channelId, chatId, message })` 查找该用户
   `status='active'` 的 Bot 中启用的 `channel` 触发器（配置 `{ channelId, chatId?, requireMention? }`：
   `chatId` 缺省匹配该渠道所有会话；`requireMention=true` 时要求消息包含 `@<bot.name>` 或
   `@<bot.id>`；不匹配任何 Bot 时保持原渠道会话行为不变）；
2. 命中后用 `authorizeBotAsk` 检查 who-can-ask（见 §4）；拒绝则写 `bot_denied` 审计并抛错
   （渠道 autoReply 把错误回给发送者，不创建会话、不调模型）；
3. 允许后 `upsertChannelSession` 建/复用渠道会话，`bindBotToSession` 写入：
   - `metadata.botId` / `metadata.botName`；
   - `metadata.channelPersona = { resourceId: 'bot:<id>', title: bot.name, content: composeBotSystemPrompt(bot) }`
     → 经既有 `resolveChannelPersonaSystemPrompt` 注入 stable system prompt（包含职责、人格、MEMORY.md）；
   - `workingDirectory`（若配置 workspaceRoot）与 `agentId` / `providerId`（若配置）；
     并写 `bot_ask` 审计；随后 `runSessionInBackground` 的请求级参数带上 `agentId` / `providerId`。
     正常回复仍由既有 autoReply 链路回发渠道。

---

## 4. Who can ask + 审计（BOT-04）

规则匹配在 `authorizeBotAsk`：

| subjectType | 匹配                                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| `owner`     | 渠道成员 ACL 映射的 `actor.userId === bot.owner_user_id`                                             |
| `anyone`    | 任何发送者                                                                                           |
| `user`      | `subject_id` 等于 `actor.userId` 或 `actor.platformUserId`                                           |
| `role`      | `team_members` 中存在 `user_id=bot.owner_user_id`、`role=subject_id` 且 `id/email` 匹配 actor 的成员 |
| `team`      | 渠道成员 ACL 的 `actor.workspaceId === subject_id`                                                   |

- 无规则时默认**拒绝**（fail closed）；创建时默认写入一条 `owner`。
- 每次允许（`bot_ask`）、拒绝（`bot_denied`）、配置变更（`bot_config`）都经
  `logTeamAudit` 写入 `team_audit_logs`（`team-audit-store.ts` 扩展了 bot 的 action / entity 类型），
  保留期与既有审计一致。

---

## 5. Bot Home（BOT-05）

`GET /bots/:botId/home` 的 `home` 返回四个桶（每项统一 `BotHomeItem`：`kind: notification|task|session`、
`id`、`title`、`status`、`updatedAt`、`sessionId`、`detail?`）：

- **Needs you**：`notifications` 中该 Bot 关联会话的 `kind='actionable' view='pending'` 待办
  - `state_status='paused'` 的 bot 会话 + 任务池 `status='blocked'` 的任务；
- **In progress**：`state_status='running'` 的 bot 会话 + 任务池 `running` 任务；
- **Planned**：任务池 `pending` 任务；
- **Closed**：`idle`（及其它非活跃）bot 会话 + 任务池 `completed/failed/cancelled` 任务。

任务列复用 POOL 的 `listTaskPool` 统一 DTO；Bot 关联会话由
`json_extract(metadata_json, '$.botId') = bot.id` 识别（无新表/无冗余双写）。

前端：`apps/web/src/pages/bots/BotsPage.tsx`（路由 `/bots`，导航 rail / 顶部导航「数字同事」）：
左侧 Bot 列表与新建表单；右侧四列 Home、MEMORY.md 查看 / 编辑、触发器管理
（channel / schedule）、who-can-ask 规则增删；`bots-page-model.ts` 负责标签与格式化。

---

## 6. 定时任务绑定（BOT-03）

`POST /bots/:botId/triggers` 的 `type='schedule'` 配置：
`{ name?, prompt, scheduleKind: 'at'|'every'|'cron', scheduleAt?, scheduleEvery?, scheduleExpr?, scheduleTz?, enabled? }`。

- 复用 `cronScheduler.addJob` 与 `collectJobIssues`（从 `cron/router.ts` 导出校验）；校验失败 400
  `invalid_schedule_trigger`（列出 issues）；
- 生成 `cron_jobs` 记录：`agent_id = bot.agentId`、`working_folder = bot.workspaceRoot`、
  `prompt = composeBotCronPrompt(bot, prompt)`（带 bot 职责 / 人格 / 记忆）、`delivery_mode='none'`；
- `bot_triggers.config` 写 `{ cronJobId, prompt, scheduleKind, ... }` 供展示与删除联动；
- 删除触发器或删除 Bot 时同步调用 `cronScheduler.removeJob(cronJobId)` 并发布
  `publishCronJobsChanged`。

`github` / `webhook` 触发器类型已落库（配置原样存 `config_json`），MVP 暂未接入 webhook 分发运行时
（不在本轮验收范围，后续复用既有 GitHub App webhook 与通用 inbound 路由）。

---

## 7. 记忆（BOT-06）

`bots.memory` 即 MEMORY.md 正文；`GET/PUT /bots/:botId/memory` 查看/编辑并写审计。
渠道执行时随 `channelPersona` 注入 system prompt；cron 触发时拼在 cron prompt 前。
自动整理记忆属于 P3，不在 MVP。

---

## 8. 测试（BOT-07）

- `services/agent-gateway/src/__tests__/routes/bots.test.ts`（5 例）：
  - Bot CRUD、默认 owner 规则、MEMORY 读写、非归属 404；
  - who-can-ask 五种规则匹配 + 非法规则 400；
  - 渠道触发匹配（含 `requireMention`）、绑定会话后 metadata / bot 人设与记忆注入、审计记录；
  - schedule 触发器创建真实 cron 任务（agent/workspace/prompt）且删除同步移除；
  - Bot Home 四列（actionable 通知 → needsYou、running 会话 → inProgress、idle 会话 → closed）。
- `packages/web-client/src/infra/bots.test.ts`（2 例）：客户端端点与错误归一。
- `apps/web/src/pages/bots/bots-page-model.test.ts`（2 例）：触发器文案、Home 徽标与计数。

---

## 9. MVP 边界

- 不做人格市场 / 导入 / 群聊编排；
- Bot 以归属用户的既有权限执行（创建者审计），没有独立 bot token/权限体系；
- `github` / `webhook` 触发器仅存储配置，未接分发；
- 记忆自动整理（P3）不做，仅手工查看/编辑。
