# 会话进度检查点（Session Checkpoint）

- **日期**: 2026-12-15
- **状态**: 已实现（CHK-01…06）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **参考**: Orca「worktree checkpoint」（agent 主动写进展 / 阶段，人不用读完整聊天）

---

## 1. 解决什么问题

`state_status` 只回答「此刻在不在跑」，`last_turn_status` 只回答「上一轮成没成」。长任务、多端旁观、团队协作时，用户仍然不知道：

- 做到哪了？
- 下一步是什么？
- 是不是卡住了、卡在哪？

Checkpoint 是 agent 主动维护的一份**进度快照**，不替代正常回复，也不进入模型上下文。

---

## 2. 语义

三个状态字段**正交**，不得互相覆盖：

| 字段               | 回答                   | 来源         |
| ------------------ | ---------------------- | ------------ |
| `state_status`     | 此刻在不在跑           | 网关运行态   |
| `last_turn_status` | 上一轮成没成           | 网关收尾     |
| `checkpoint`       | 做到哪、下一步、卡在哪 | agent / 用户 |

`checkpoint` 存在 `sessions.metadata_json.checkpoint`，形状：

```ts
{
  phase: 'todo' | 'in-progress' | 'in-review' | 'completed' | 'blocked';
  note: string;          // ≤2000 字符，必填
  nextStep?: string;     // ≤500
  blockedReason?: string;// ≤500
  updatedAt: number;     // 服务端写入（epoch ms）
  updatedBy: 'agent' | 'user';
}
```

`updatedAt` / `updatedBy` 只由服务端写：PATCH 允许客户端携带这两个字段是为了复用同一份 zod schema，进入合并前会被强制覆盖。

---

## 3. 写入路径

### 3.1 Agent 工具 `session_checkpoint`

- 定义：`services/agent-gateway/src/tools/session-checkpoint-tools.ts`
- 参数：`phase` / `note` / `nextStep?` / `blockedReason?`
- handler：`tools/sandbox/handlers/session.ts` 的 `handleSessionCheckpointTool`
- 只写**当前会话**，不接受模型传 session id
- 权限：`session_checkpoint` 派生器为低风险 `scope=session:<id>:checkpoint`，但**不带** `approvalDefault: 'allow'`（走 `session` 类别默认 `ask`，避免绕过类别规则与用户 deny/ask 规则）
- 工具说明明确要求「只在阶段真的变化时更新」，避免每轮刷屏

### 3.2 用户手动修正

`PATCH /sessions/:sessionId` 的 `metadata.checkpoint` 接受同样字段；路由把 `updatedBy` 覆盖成 `user`、`updatedAt` 覆盖成服务端当前时间。

---

## 4. 存储与广播

- 存储：`services/agent-gateway/src/session/session-checkpoint-store.ts`
  - `writeSessionCheckpoint`：读 metadata → 合并 `checkpoint` → 写回并推进 `updated_at`
  - `readSessionCheckpointForSession`：按会话读取
- 事件：`session/session-checkpoint-events-bus.ts`
  - `session.checkpoint.changed`，带 `{ sessionId, userId, checkpoint, timestamp }`
  - **独立于** `session.state.changed`：混用会让客户端把「进度更新」误判成「会话起轮」
  - 复用 `/notification-events` 长连接下发；不持久化、不重放，重连由 `GET /sessions` 快照里的 `metadata_json` 对齐
- 客户端：`web-client/infra/notification-events.ts` 的 `onSessionCheckpointChanged`
- Web store：`apps/web/src/stores/session-checkpoints.ts` 的 `bySession` 覆盖表
  - `undefined` = 没收到实时更新，回退 `metadata_json`
  - `null` = 服务端明确清空

---

## 5. 通知（铃铛）

- 只有 `phase === 'blocked'` 进 **actionable** 铃铛；其它阶段是进度播报，不进红点。
- event type：`session_checkpoint_blocked`，`dedupeKey = session_checkpoint_blocked:<sessionId>`（每会话一条，重复触发只刷新）。
- 正文包含：当前进展、阻塞原因、回到会话处理。
- 收口：
  1. 离开 `blocked`（`expireSessionCheckpointBlockedNotificationsForSession`）；
  2. 会话终止（通用 `expireActionableNotificationsForSession`）；
  3. 24h TTL。
- `reconcileActionableNotifications` **不处理**该类型（它只覆盖 permission / question），所以离开 blocked 的显式收口不可省。

---

## 6. UI

| 位置           | 行为                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| 侧栏会话行     | `meta` 区显示「阶段 · note」；`blocked` 用 danger 色；tooltip 带阻塞原因 |
| 会话管理页卡片 | 卡片底部追加一行阶段 + note；`blocked` 用 danger 色                      |
| 会话顶栏       | 会话信息右侧显示阶段 + note（窄屏只显示阶段）；`useSessionCheckpoint`    |
| 实时更新       | `bySession` store 覆盖 `metadata_json`，无需重拉列表                     |

**`GET /sessions/:sessionId/checkpoint`**：只读轻量端点，不拉消息、不触发运行态对账；未拥有会话一律 404。顶栏的 `useSessionCheckpoint` 优先读实时 store，没有时用这个端点补一次初始值，避免为一条进度条请求 `GET /sessions/:id`。

---

## 7. 已知边界

- 只有「当前一版」checkpoint，不保留历史；历史进度由消息与运行事件承担。
- `note` / `nextStep` / `blockedReason` 是自由文本，不解析语义。
- 工具写 checkpoint 会推进 `sessions.updated_at`，因此会让会话在列表中前移；这是有意的「活动」语义。
- 不做自动阶段推断：阶段由 agent 显式声明，避免「系统猜错阶段」比不显示更糟。

---

## 8. 验收

- `services/agent-gateway/src/__tests__/session/session-checkpoint-store.test.ts`（8 例：读写 / 隔离 / 校验 / 事件 / 通知收口）
- `services/agent-gateway/src/__tests__/session/session-checkpoint-route.test.ts`（4 例：读取 / null / 跨用户 404 / 未认证 401）
- `services/agent-gateway/src/__tests__/tools/session-checkpoint-tool.test.ts`（4 例：handler / 校验 / 权限派生 / 参数登记）
- `apps/web/src/utils/session/session-checkpoint.test.ts`（解析 / 标签）
- `apps/web/src/stores/session-checkpoints.test.ts`（写入 / 清空）
- `apps/web/src/pages/chat-page/hooks/use-session-checkpoint.test.tsx`（初始读取 / 实时覆盖 / 缺上下文 / 失败降级）
- `apps/web/src/stores/notification-events.test.ts`（checkpoint 帧写入 store + 转发）
- 回归：`apps/web` sidebar / sessions 相关 65 例、gateway 工具定义 / dispatch / 分类 / 通知路由 42 例
