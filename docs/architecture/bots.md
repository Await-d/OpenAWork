# Bot / 数字同事产品层（BOT）

- **日期**: 2026-12-21（初版 2026-12-15）
- **状态**: BOT-01…07 已实现（团队版 MVP）；P0–P4 能力加强已实现并集成验证
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md) / [`.agentdocs/workflow/261221-Bot能力加强实施方案.md`](../../.agentdocs/workflow/261221-Bot能力加强实施方案.md)

---

## 1. 数据模型（BOT-01 + P1–P4）

在 `infra/db.ts` 的 `migrate()` 中新增三张 MVP 表（均随 `users` 删除级联）：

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

P1–P4 扩展五张表：

```sql
bot_requests (
  id, owner_user_id, from_bot_id, to_bot_id, kind, subject, body,
  chain_depth, parent_request_id, dedupe_key, status, answer,
  answer_session_id, from_session_id, created_at, answered_at
)
bot_groups (
  id, owner_user_id, name, avatar, session_id, revision, created_at, updated_at
)
bot_group_members (
  group_id, bot_id, joined_at  -- 主键 (group_id, bot_id)
)
bot_memory_revisions (
  id, bot_id, owner_user_id, memory, reason, created_at
)
bot_autonomy_settings (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  memory_upkeep_enabled INTEGER NOT NULL DEFAULT 0,
  memory_upkeep_interval_ms INTEGER NOT NULL DEFAULT 86400000,
  look_around_enabled INTEGER NOT NULL DEFAULT 0,
  look_around_interval_ms INTEGER NOT NULL DEFAULT 14400000,
  last_memory_upkeep_at TEXT,
  last_look_around_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)
```

存储与运行时逻辑收口在 `services/agent-gateway/src/bot/`（`bot-store.ts`、`bot-session.ts`、
`bot-mention.ts`、`bot-request-store.ts`、`bot-group-store.ts`、`bot-trigger-dispatch.ts`、
`bot-memory-store.ts`、`bot-autonomy.ts`、`bot-autonomy-settings.ts`）；路由在
`services/agent-gateway/src/routes/`（`bots.ts`、`bot-requests.ts`、`bot-groups.ts`、
`bot-webhooks.ts`、`bot-autonomy.ts`）。所有 JWT 路由按 owner_user_id 隔离（非归属 404）。

---

## 2. API

### 2.1 基础端点

| 方法       | 路径                               | 说明                                                                                                                                                                                            |
| ---------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET        | `/bots`                            | 当前用户 Bot 列表                                                                                                                                                                               |
| POST       | `/bots`                            | 创建 Bot（`name` 必填；`avatar/purpose/persona/memory/agentId/providerId/workspaceRoot/status/whoCanAsk` 可选；`workspaceRoot` 走 `validateWorkspacePath` 白名单）；默认 who-can-ask 为 `owner` |
| GET        | `/bots/:botId`                     | 详情 + triggers + whoCanAsk                                                                                                                                                                     |
| PATCH      | `/bots/:botId`                     | 更新配置                                                                                                                                                                                        |
| DELETE     | `/bots/:botId`                     | 删除 Bot，并 best-effort 移除其绑定的 cron 任务                                                                                                                                                 |
| POST       | `/bots/:botId/chat`                | Home Chat（P0）：为 active Bot 新建绑定身份的会话，返回 `201 { ok, sessionId }`；非 active 返回 409 `bot_not_active`                                                                            |
| GET / PUT  | `/bots/:botId/memory`              | 查看 / 编辑 `MEMORY.md`（≤100k 字符；写入审计 `bot_config`；更新后同步重建该 Bot 的 schedule cron prompt）                                                                                      |
| GET        | `/bots/:botId/home`                | Home 四列（见 §5）                                                                                                                                                                              |
| GET        | `/bots/:botId/audit`               | 该 Bot 的审计日志（`team_audit_logs` 中 `entity_type='bot'`，limit ≤200）                                                                                                                       |
| GET / POST | `/bots/:botId/triggers`            | 列出 / 创建触发器（channel / schedule / github / webhook）                                                                                                                                      |
| DELETE     | `/bots/:botId/triggers/:triggerId` | 删除触发器（schedule 同时移除关联 cron 任务）                                                                                                                                                   |
| GET / PUT  | `/bots/:botId/who-can-ask`         | 读取 / 替换 who-can-ask 规则（最多 50 条；`user/role/team` 必须带 `subjectId`）                                                                                                                 |

### 2.2 P1–P4 扩展端点

| 方法             | 路径                                              | 说明                                                                                                                       |
| ---------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| GET              | `/bots/:botId/requests?direction=&status=&limit=` | Bot 间请求收件箱（`inbox` 默认）/ 发件箱（`outbox`）；`status` 可过滤 pending/answered/expired/denied；limit ≤100          |
| POST             | `/bots/:botId/requests`                           | 发送 Bot 间请求（`toBotId` 或 `toBotName` 二选一；`kind: question/handoff/status`；`subject`、`body`、`parentRequestId?`） |
| POST             | `/bots/:botId/requests/:requestId/reply`          | 回复发给当前 Bot 的请求（只有接收方可回复；`body` 必填）                                                                   |
| GET / POST       | `/bot-groups`                                     | 列出 / 创建群聊室（`name` + `botIds` 1..50）                                                                               |
| GET/PATCH/DELETE | `/bot-groups/:groupId`                            | 群聊室详情 / 改名改头像 / 删除                                                                                             |
| POST             | `/bot-groups/:groupId/members`                    | 添加成员（`{ botId }`）                                                                                                    |
| DELETE           | `/bot-groups/:groupId/members/:botId`             | 移除成员                                                                                                                   |
| POST             | `/bot-groups/:groupId/messages`                   | 发送群消息（`messageId`、`text`、`expectedRevision?`），返回 `audienceBotIds` 与各 Bot `replies`                           |
| POST             | `/webhooks/bot/:botId/:triggerId`                 | 通用 webhook 入站（无 JWT，触发器 `secret` 独立鉴权；见 §6.3）                                                             |
| POST             | `/bots/:botId/memory/upkeep`                      | 触发记忆整理（单飞后台会话；body `{ reason? }`）                                                                           |
| GET              | `/bots/:botId/memory/revisions?limit=`            | 记忆历史版本列表（limit 默认 20，≤100）                                                                                    |
| POST             | `/bots/:botId/memory/restore/:revisionId`         | 恢复到历史版本（写回前先留存当前版本）                                                                                     |
| POST             | `/bots/:botId/look-around`                        | 触发只读巡检（单飞后台会话，产出 informational 通知）                                                                      |
| POST             | `/bots/:botId/assign`                             | 把通知 / 任务池条目分配给 Bot 并唤醒（`{ kind: 'notification' \| 'task', id }`）                                           |
| GET / PUT        | `/bots/:botId/autonomy`                           | 读取 / 更新自治配置（`memoryUpkeepEnabled/IntervalMs`、`lookAroundEnabled/IntervalMs`，间隔 60s..30d）                     |

---

## 3. 会话绑定与 @bot（BOT-02 + P0）

统一会话创建 helper `bot/bot-session.ts` 的 `createBotChatSession` 把 Bot 身份写入 session metadata：
`botId` / `botName` / `botPersona`（`{ resourceId: 'bot:<id>', title, content: composeBotSystemPrompt(bot) }`），
并按 Bot 配置附带 `workingDirectory`、`agentId`、`providerId`；默认写一条 `bot_ask` 审计。

### 3.1 渠道入站

`channels/router.ts` 的 `onAgentRun` 在 `resolveChannelMemberAcl` 之后：

1. `findBotForChannelInbound({ ownerUserId, channelId, chatId, message })` 查找该用户
   `status='active'` 的 Bot 中启用的 `channel` 触发器（配置 `{ channelId, chatId?, requireMention? }`：
   `chatId` 缺省匹配该渠道所有会话；`requireMention=true` 时复用 `parseBotMentions`
   （忽略代码块 / URL / 邮箱，大小写不敏感，支持 `@id`）判断是否提及；不匹配任何 Bot 时保持原渠道会话行为不变）；
2. 命中后用 `authorizeBotAsk` 检查 who-can-ask（见 §4）；拒绝则写 `bot_denied` 审计并抛错
   （渠道 autoReply 把错误回给发送者，不创建会话、不调模型）；
3. 允许后 `upsertChannelSession` 建/复用渠道会话，`bindBotToSession` 写入：
   - `metadata.botId` / `metadata.botName`；
   - `metadata.channelPersona = { resourceId: 'bot:<id>', title: bot.name, content: composeBotSystemPrompt(bot) }`；
   - `workingDirectory`（若配置 workspaceRoot）与 `agentId` / `providerId`（若配置）；
     并写 `bot_ask` 审计；随后 `runSessionInBackground` 的请求级参数带上 `agentId` / `providerId`。
     正常回复仍由既有 autoReply 链路回发渠道。

### 3.2 Home Chat

`POST /bots/:botId/chat` 调用 `createBotChatSession({ source: 'web-home' })` 新建绑定 Bot 身份的普通会话，
标题默认 `与 <bot.name> 的对话`；前端拿到 `sessionId` 后跳转聊天页。

### 3.3 @bot 进会话

- 纯函数 `parseBotMentions(message, bots)` 从文本提取被 @ 的 Bot id（按出现顺序去重）：
  忽略围栏代码块、行内代码、URL 与邮箱；忽略反斜杠转义的 `\@`；`@name` 大小写不敏感，同时支持 `@id`；
  名称 / id 后必须是 token 边界。
- `POST /sessions/:id/stream` 的 `streamRequestSchema` 新增 `mentionBotIds?: string[]`（≤20）。
  普通会话中显式 `mentionBotIds` 或文本 `@` 命中 active Bot 时：
  1. 先对全部命中 Bot 调 `authorizeBotAsk`（任一拒绝即 403 `bot_denied` 流式错误，写 `bot_denied` 审计）；
  2. 全部通过后逐个 `bindBotToSession`（写 `botId` / `botName` / `botPersona` / `agentId` / `providerId` / `workingDirectory`）并写 `bot_ask` 审计（`source=web-mention`）；
  3. 刷新本轮 `metadataJson`，使 `resolveStreamModelRoute` 直接使用 Bot 的 `agentId` / `providerId`。
- 守卫与错误码（P0 补强）：
  - 渠道 / cron 来源托管会话（`isSourceManagedSessionMetadata`）忽略 @mention，不能通过 stream 改绑
    Bot 绕过渠道触发器与成员 ACL；
  - 一条消息同时 @ 多个 Bot → 400 `bot_mention_multiple`（不产生部分绑定）；
  - 会话已绑定其他 Bot 时 @ 新 Bot → 409 `bot_mention_conflict`（不覆盖原绑定）；
  - 显式 `mentionBotIds` 命中不到 active 自有 Bot → 404 `bot_unavailable`。
- 会话 metadata 同步：Bot 改名 / 人设 / 记忆 / 路由字段更新时 `refreshBotBoundSessions` 刷新已绑定会话
  （不触碰 `updated_at`）；`deleteBot` 前 `detachBotFromSessions` 移除 `botId` / `botName` / `botPersona` /
  `channelPersona` / 路由字段；`bindBotToSession` 切换 Bot 时清空上一个 Bot 残留字段，普通会话首次 @bot
  时保留其自有的 `workingDirectory` / `agentId` / `providerId`。
- 团队会话本轮忽略 @bot（方案决策 D-03）。无 `@` 且无 `mentionBotIds` 时跳过 Bot 查询。
- 人设注入：`resolveChannelPersonaSystemPrompt` 原先仅对 `metadata.source === 'channel'` 生效，
  已扩展为 `metadata.botId` 存在时读取 `botPersona`（兼容历史 `channelPersona`），注入
  `<bot-persona>` 块（包含职责、人格、MEMORY.md）。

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
  `logTeamAudit` 写入 `team_audit_logs`。P1–P4 扩展的 action / entity：
  - `bot_request_sent` / `bot_request_answered` / `bot_request_denied`（entity `bot_request`）；
  - `bot_group_config`（entity `bot_group`）；
  - `bot_assign`、`bot_memory_upkeep`（entity `bot`）。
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

---

## 6. 触发器与自动化（BOT-03 + P3）

### 6.1 定时任务（schedule）

`POST /bots/:botId/triggers` 的 `type='schedule'` 配置：
`{ name?, prompt, scheduleKind: 'at'|'every'|'cron', scheduleAt?, scheduleEvery?, scheduleExpr?, scheduleTz?, enabled? }`。

- 复用 `cronScheduler.addJob` 与 `collectJobIssues`（从 `cron/router.ts` 导出校验）；校验失败 400
  `invalid_schedule_trigger`（列出 issues）；
- 生成 `cron_jobs` 记录：`agent_id = bot.agentId`、`working_folder = bot.workspaceRoot`、
  `prompt = composeBotCronPrompt(bot, prompt)`（带 bot 职责 / 人格 / 记忆）、`delivery_mode='none'`；
- `bot_triggers.config` 写 `{ cronJobId, prompt, scheduleKind, ... }` 供展示与删除联动；
- 删除触发器或删除 Bot 时同步调用 `cronScheduler.removeJob(cronJobId)` 并发布
  `publishCronJobsChanged`。

### 6.2 GitHub 触发器（P3）

配置 `{ repo: 'owner/name', events: string[]（支持基础事件名 / `pull_request._`/`_`）, promptTemplate? }`。
`github/router.ts` 在既有 GitHub App webhook 验签之后调用 `dispatchBotGithubTrigger`：

- 遍历该用户 `status='active'` 的 Bot 及其启用的 `github` 触发器，匹配 `repo` 与事件
  （精确 `pull_request.opened`、基础事件名 `pull_request`、前缀通配 `pull_request.*`、全局 `*`）；
- 传入 `x-github-delivery` 作为 `deliveryId`，命中后 10 分钟内重投幂等（返回首次结果并标记
  `duplicate: true`，不重复创建会话）；
- 渲染提示词（占位符 `{{event}}` / `{{repo}}` / `{{payload}}`，负载摘要截断 2000 字符）；
  负载包进 `<untrusted_payload>` 并附不可信数据声明（转义伪造的闭合标签），占位符单次替换；
  自定义模板未包含 `{{payload}}` 时不额外追加负载；`head?.sha` 兼容缺失 `head` 的负载；
- 为每个命中触发器创建 Bot 会话（标题 `GitHub <event> · <repo>`，`source=github`）并
  fire-and-forget 后台运行；写 `bot_ask` 审计。未命中任何 Bot 触发器时保持既有行为。

### 6.3 通用 Webhook 触发器（P3）

配置 `{ secret, promptTemplate? }`。`POST /webhooks/bot/:botId/:triggerId` 不依赖 JWT：

- 插件封装内替换 JSON / `text/plain` 解析器（`parseAs: 'buffer'` + `bodyLimit: 64KB`）保留原始报文字节，
  不影响其它路由；插件级 error handler 把 `FST_ERR_CTP_BODY_TOO_LARGE` 映射为 413
  `bot_webhook_payload_too_large`；
- 鉴权：优先 `x-openawork-signature: sha256=<hex>`（HMAC-SHA256 + `timingSafeEqual`；该头存在但无效时不回退）；
  缺失时才回退 `Authorization: Bearer <secret>`；
- 校验顺序：Bot / 触发器存在 → 签名（先于状态校验，未鉴权调用方不能探测启用 / active 状态）→
  触发器启用与 Bot active → 负载上限（64KB）→ delivery 幂等；
- 幂等：`x-openawork-delivery` 头或 body 的 `sha256:` 摘要作为 deliveryId，进程内缓存 10 分钟
  （硬上限 2000 条，超限清理过期项并淘汰最旧条目）；deliveryId 超过 40 字符时压缩为
  `sha256:<前24位hex>`，保证 `clientRequestId` ≤ 128；重复 delivery 不重新创建会话，返回首次
  `sessionId` 并带 `duplicate: true`；
- 提示词占位符 `{{payload}}` / `{{payload_summary}}` / `{{delivery}}` / `{{bot}}` 单次正则替换（payload 内
  的占位符不会被二次展开），负载包进 `<untrusted_payload>` 并附不可信数据声明；
- 错误码：`bot_not_found` 404、`bot_trigger_not_found` 404、`bot_not_active` 409、
  `bot_trigger_disabled` 409、`bot_webhook_invalid_signature` 401、`bot_webhook_payload_too_large` 413。

---

## 7. 记忆与自治（BOT-06 + P4）

### 7.1 记忆读写与历史

- `bots.memory` 即 MEMORY.md 正文；`GET/PUT /bots/:botId/memory` 查看/编辑并写审计。
- 执行时随 `botPersona` / `channelPersona` 注入 system prompt；cron 触发时拼在 cron prompt 前。
- 每次自动整理或工具覆盖前，旧内容写入 `bot_memory_revisions`（含 `reason`）；
  `GET /bots/:botId/memory/revisions` 列出历史，`POST /bots/:botId/memory/restore/:revisionId`
  恢复（恢复前先保存当前版本，可 Undo）。

### 7.2 自动记忆整理（memory upkeep）

- `POST /bots/:botId/memory/upkeep`（body `{ reason? }`）为 active Bot 创建后台会话并运行整理提示词；
  提示词要求模型必须调用 `bot_memory_replace` 写回（含 `reason`），只有工具调用成功才算完成；
  同一 Bot 的 upkeep 单飞（`already_running` 时返回 `{ ok: false, reason: 'already_running' }`）；
- 会话内通过 `bot_memory_replace` 工具（仅 Bot 会话可用）写回新 MEMORY.md：参数
  `{ memory, reason? }`（`memory` trim 后 1..100000 字符），走 `applyMemoryUpkeepResult`
  保存旧版本历史 + `bot_memory_upkeep` 审计；
- 工具注册齐全：`tools/bot-tools.ts`、`tools/sandbox/handlers/bot.ts`、`tools/tool-definitions.ts`、
  `tools/tool-parameters/agents.ts`、`tools/tool-sandbox.ts`、`tools/sandbox/whitelist.ts`、
  `permission/tool-permission-derivers.ts`（scope `bot:<sessionId>:memory`，risk `medium`，
  `always: ['*']`）、`handoff/capability/toolset-gate.ts`、
  `packages/agent-core/src/permission/tool-category-map.ts`（`session`），并登记进
  `code-run-tool-classification.test.ts` 的 `SIDE_EFFECT_TOOL_NAMES`。

### 7.3 只读巡检（look around）与分配唤醒（assign）

- `POST /bots/:botId/look-around`：单飞后台会话，只读巡检；runner 完成后读取会话最后一条
  assistant 文本，非空且不是「暂无需要关注的建议」时写入 informational 建议通知（`event_type=bot_look_around`）；
- `POST /bots/:botId/assign`（`{ kind: 'notification' | 'task', id }`）：把通知 / 任务池条目作为上下文
  分配给 Bot 并唤醒会话（按 `botId:kind:id` 单飞，重复点击返回 409 `bot_assign_already_running`）；
  写 `bot_assign` 审计；目标不存在返回 `bot_assign_target_not_found`。

### 7.4 自治配置与后台调度

- `GET / PUT /bots/:botId/autonomy` 读写 `bot_autonomy_settings`：
  `memoryUpkeepEnabled`（默认关）、`memoryUpkeepIntervalMs`（默认 24h）、
  `lookAroundEnabled`（默认关）、`lookAroundIntervalMs`（默认 4h）；间隔范围 60s..30d，
  非法返回 400 `bot_autonomy_invalid_interval`；更新写 `bot_config` 审计。
- `bot/bot-autonomy-settings.ts` 的 `startBotAutonomyScheduler()` 在网关启动时注册
  `backgroundScheduler`（`name: 'bot-autonomy'`，每 60s 检查，首次延迟 30s）：
  `listDueBotAutonomyRuns(now)` 只挑选 active Bot 且已启用的任务，按间隔与 `last_*_at` 判定到期，
  成功后 `markBotAutonomyRun` 回写；失败只记录告警，下个周期重试。启动失败不阻塞网关启动。

---

## 8. Bot 间对话（P1）

对齐 Orca `bot_requests` 语义，存储层 `bot/bot-request-store.ts`：

- 请求类型 `kind: question | handoff | status`；状态 `pending | answered | expired | denied`；
- 链深上限 `BOT_REQUEST_MAX_DEPTH = 4`，超限拒绝 `bot_request_depth_exceeded`（400）；
- 同 `[fromBotId, toBotId, kind, subject, body, fromSessionId]` 的 pending 请求去重；
- `question` / `handoff` 唤醒接收方 Bot（创建 Bot 会话并后台运行），`status` 只落库；
- 回复只记录首次 outcome（answered），后续回复不覆盖；pending 超过 24h 惰性过期；
- 安全约束（P1 补强）：发件 / 目标 Bot 都必须是 `active`；拒绝 Bot 向自己发请求；父请求的接收方必须等于
  当前发件 Bot（`parent.to_bot_id === fromBotId`），且被请求唤醒的 Bot 会话会以 `metadata.botRequestId`
  自动作为子请求的 `parentRequestId`（模型无法通过省略或伪造父请求绕过 4 层链深）；唤醒失败（runner 抛错 /
  `stopReason=error`）会把请求标记为 `expired`，不长期悬停 pending；
- 所有请求按 `owner_user_id` 隔离，并写 `team_audit_logs`。

工具面（仅 Bot 会话可用）：`bot_ask`（发请求）、`bot_reply`（回复发给当前 Bot 的请求）、
`bot_inbox`（查看当前 Bot 收到的请求）。

---

## 9. Bot Group 群聊室（P2）

对齐 Orca `orca-agent-dialogue.md` §4.2，存储层 `bot/bot-group-store.ts`：

- 复用 `sessions` + `message_v2` 作为消息流：群会话 metadata 标注
  `botGroupId` / `botGroupName` / `botIds`，不另建消息表；
- 按 `groupId` 串行队列：同一群的消息发送串行处理，不同群互不阻塞；
- `messageId` 幂等：群会话里已存在同一 `clientRequestId`（`bot-group:<groupId>:<messageId>`）即拒绝
  `group_message_id_reused`（409）；
- revision 乐观并发：成员 / 配置变更时 revision + 1，发送可带 `expectedRevision`，不匹配返回
  `group_changed_before_send`（409）；
- 受众解析 `parseBotGroupAudience`：`@all` → 全部成员；`@<botName>` 大小写不敏感 → 指定成员
  （负向 lookbehind 排除邮箱 / URL 中的 `@`）；无命中 mention → 默认全部成员（D-05）；
  Bot 名称 `all` 为保留广播词，禁止加入群聊室；paused / archived 成员跳过回复并返回错误；
- 每个受众 Bot 各自创建 Bot 会话（`extraMetadata: { botGroupId }`，`source=bot-group`）后台运行，
  提示词附带最近群历史（放在 `<quoted_room_history>` 中并声明不作为指令，发送者 label 与正文一起转义）；
  回复写回群会话（assistant 消息 `clientRequestId` 用短标记 `:r:`，长 messageId 下仍 ≤ 128），
  发送者标注在 text part 的 metadata（`senderBotId` / `botName`）；
- 群会话被普通删除后，发送前 `ensureBotGroupSession` 自动重建会话并回写 `session_id`（revision + 1）；
- 删除群聊室时清理群会话与所有 `metadata.botGroupId` 关联的 per-bot 会话；删除 Bot 时
  `removeBotFromBotGroups` 从所有群移除该成员（非空群 revision + 1 并同步群会话，空群整群删除）；
- 返回 `{ groupId, messageId, revision, audienceBotIds, replies }`；配置变更写 `bot_group_config` 审计。
- 错误码：`bot_group_not_found` 404、`bot_group_name_invalid` / `bot_group_name_conflict` /
  `bot_group_member_invalid` / `bot_group_message_invalid` 400、`group_message_id_reused` /
  `group_changed_before_send` 409、`bot_group_session_missing` 500。

---

## 10. 前端

`apps/web/src/pages/bots/`（路由 `/bots`，导航 rail / 顶部导航「数字同事」）：

- `BotsPage.tsx`：左侧 Bot 列表与新建表单；右侧四列 Home（notification / task 卡片提供「交给此 Bot 处理」
  → `client.assignToBot` 并跳转新会话）、Home Chat 入口（`client.startChat` →
  `buildBotChatRoute(sessionId)` 跳转聊天页）、MEMORY.md 查看 / 编辑、who-can-ask 规则增删；
- `BotTriggerPanel.tsx`：channel / schedule / github / webhook 触发器管理（webhook 列表展示完整回调路径；
  GitHub 事件 placeholder 说明基础事件 / 动作 / `*`）；
- `BotMemoryPanel.tsx`：记忆整理、Look around、历史版本列表 / 恢复 / 刷新历史，以及自治配置（定时整理与
  定时巡检开关、间隔分钟、上次运行时间，读写 `GET/PUT /bots/:botId/autonomy`）；触发整理 / 巡检后展示
  「查看实时输出」按钮跳转后台会话（token 级流式输出在 `/chat/:sessionId` 看，Bots 页只做快照级实时）；
- `BotRequestsPanel.tsx`：Bot 间请求收件箱 / 发件箱（带手动刷新按钮）；
- `BotGroupsPanel.tsx`：群聊室创建 / 成员管理 / 发消息与回复展示（带手动刷新按钮；
  `sendGroupMessage` 使用 `BOT_GROUP_SEND_TIMEOUT_MS` 10 分钟超时，因为网关侧会同步等待各 Bot 回合结束）；
- `use-bots-live-refresh.ts`：Bots 页实时刷新 hook——页面激活且文档可见时，订阅 `/notification-events`
  WS 与 `session.state.changed`（经 `session-list-events`），事件去抖 800ms 后递增 `liveVersion`，
  静默重拉 Home / 请求 / 群聊 / 自治配置与记忆历史；同时保留 10s 可见期兜底轮询。实时刷新不覆盖
  正在编辑的 `memoryDraft`；
- `bots-page-model.ts` 负责标签与格式化（`canStartBotChat`、`buildBotChatRoute`、
  `formatBotChatErrorMessage`、`BOT_REQUEST_*_LABELS`、`toggleBotGroupSelection` 等）；
- 聊天输入框 @ 候选：`apps/web/src/pages/chat-page/conversation/composer/bot-mention-items.ts`
  与 `use-composer-menu-items.ts`，把 active Bot 作为 @ 候选项注入 composer；
- 工具调用可视化：4 个 Bot 工具已登记进 `shared/gateway-tool-catalog.ts` 与
  `natural-language-summary-coverage.test.ts`；`shared/bot-result-view.ts` 把 `bot_ask` / `bot_reply` /
  `bot_inbox` 渲染为请求行卡，`bot_memory_replace` 用 `MarkdownTextPreview` 展示更新后的记忆。

---

## 11. 测试

- `services/agent-gateway/src/__tests__/routes/bots.test.ts`（13 例）：Bot CRUD、默认 owner 规则、
  MEMORY 读写、非归属 404、who-can-ask 五种规则匹配 + 非法规则 400（含 POST /bots 校验）、渠道触发匹配
  （含 `requireMention`）、会话绑定后 metadata / bot 人设与记忆注入、审计、schedule 触发器创建真实 cron
  任务且删除同步移除、Home 四列、Home Chat（`POST /bots/:botId/chat`）、github / webhook 配置校验、
  webhook secret 响应脱敏、paused 期创建 schedule 停用、删除 Bot 同步清理群聊室成员。
- `services/agent-gateway/src/__tests__/routes/stream-bot-mention.test.ts`（7 例）：真实
  `handleStreamRequest` + 本地 SSE 桩：@BotName 绑定并注入人设、渠道来源会话忽略 @mention、多 Bot 400、
  已绑定冲突 409、mentionBotIds 不可用 404 / 无权限 403、Bot 更新 / 删除同步会话 metadata、
  `bindBotToSession` 切换清理与首次绑定保留会话自有配置。
- `services/agent-gateway/src/__tests__/bot/`：
  - `bot-mention.test.ts`（1 例）：@bot 解析（代码块 / URL / 邮箱 / 转义 / 大小写 / `@id`）；
  - `bot-request-store.test.ts`（8 例）：Bot 间请求创建、去重、链深、唤醒、回复与过期；
    非 active / 自请求 / 伪造父请求拒绝、唤醒失败标记 expired；
  - `bot-group-store.test.ts`（10 例）：群聊室 CRUD、受众解析、串行、幂等、revision、回复写回；
    邮箱 mention / 保留词 `all`、paused 成员跳过与 clientRequestId 长度、会话自愈 / per-bot 会话清理 /
    Bot 删除同步成员；
  - `bot-trigger-dispatch.test.ts`（18 例）：GitHub 匹配分发、webhook 验签 / 幂等 / 上限 / 错误码；
    基础事件 / 通配与 delivery 幂等、不可信负载边界与占位符单次替换、超长 delivery 摘要、text/plain 原始字节；
  - `bot-memory-store.test.ts`（5 例）：记忆历史版本保存、列表与恢复（含恢复前快照可 Undo）；
  - `bot-autonomy-settings.test.ts`（4 例）：自治配置默认值、局部更新 + 审计、非法间隔、到期判定。
- `services/agent-gateway/src/__tests__/routes/`：
  - `bot-requests.test.ts`（4 例）、`bot-groups.test.ts`（4 例）、`bot-autonomy.test.ts`（10 例）：
    对应路由的鉴权 / 404 / 校验 / 端到端行为（含 `GET/PUT /bots/:botId/autonomy`、upkeep 提示词要求
    `bot_memory_replace`、look-around 自动写 informational 通知）。
- `services/agent-gateway/src/__tests__/tools/bot-memory-replace-tool.test.ts`（5 例）：`bot_memory_replace`
  写回与历史、非 Bot 会话拒绝、空 memory 校验、权限分类与 scope、参数 schema。
- `packages/web-client/src/infra/bots.test.ts`（9 例）：客户端端点与错误归一（含 `startChat`、
  `getAutonomy/updateAutonomy` 及新面板 API）。
- `apps/web/src/pages/bots/bots-page-model.test.ts`（7 例）：触发器文案、Home 徽标与计数、Chat 路由、
  请求标签、群聊选择。
- `apps/web/src/pages/bots/bots-panels.test.tsx`（6 例）：四个新面板交互（含自治配置加载 / 保存与刷新历史、
  refreshSignal 静默重拉、触发后跳转后台会话）；
- `apps/web/src/pages/bots/use-bots-live-refresh.test.tsx`（3 例）：可见期轮询、会话运行态事件去抖、
  `enabled=false` 不工作；
- `apps/web/src/components/chat/tool-call/shared/bot-result-view.test.ts`（2 例）：Bot 工具结果视图构造。
- 工具注册守卫：`tools/code-run-tool-classification.test.ts`、`tool-contract-parity`、
  `tool-definitions`、`tool-parameters-registry`、`tool-permission-derivers`、
  `tool-sandbox-allow-by-default-guard`、`tool-sandbox-dispatch-coverage` 等。

---

## 12. 当前边界与后续

已实现（P0–P4）：Home Chat、@bot 进会话、Bot 间对话、Bot Group 群聊室、GitHub / 通用 webhook
触发器分发、记忆历史与恢复、记忆整理、只读巡检、分配唤醒、自治配置与后台调度。

当前边界：

- 团队会话本轮忽略 @bot（方案决策 D-03）；
- Bot 以归属用户的既有权限执行（创建者审计），没有独立 bot token / 权限体系；
- 通用 webhook 与 GitHub 触发器的 delivery 去重为进程内缓存（10 分钟窗口、上限 2000 条），
  多实例部署不共享；
- 群聊室成员上限 50，发送消息为同步等待各受众 Bot 依次回复（前端超时预算 10 分钟）；
- Bots 页实时性是「快照级」：后台活动完成后靠 WS 事件 + 10s 兜底轮询刷新列表 / 状态；token 级流式
  输出需点「查看实时输出」/「打开会话」到 `/chat/:sessionId` 查看。

P5 未启动（后续可选）：Bot 模板 / 导入导出、跨机配对 Bot、团队会话接入 Bot、Linear 等事件连接器、
前端 Bot Home Suggestions 独立面板。
