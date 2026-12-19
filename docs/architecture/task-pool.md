# 任务池（只读聚合视图）

- **日期**: 2026-12-15
- **状态**: 已实现（POOL-01…05）
- **计划**: [`.agentdocs/workflow/done/261214-Orca借鉴实施计划.md`](../../.agentdocs/workflow/done/261214-Orca借鉴实施计划.md)
- **参考**: Orca「Run / Task / Dispatch」任务面板

---

## 1. 目标

用户在不同页面才能看到不同类型的后台任务：`handoff` 在团队页、派工单在 `/dispatches`、子代理在会话侧栏。任务池把它们投影成一张统一的只读列表，回答「现在有哪些任务在跑 / 卡住 / 完成」。

**只读**：不新建表、不双写、不改变底层状态机与写入路径。详情里的跳转仍回到原页面/会话处理。

---

## 2. 数据来源

| kind       | 表                                                    | 归属过滤           | 标题来源                                                                                                         | 会话                                                  |
| ---------- | ----------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `handoff`  | `handoff_records`                                     | `user_id`          | payload 的 `goal` / `taskTitle` / `title` / `sourceIntent` / `rewrittenIntent` / `description`，否则 `from → to` | `to_session_id ?? from_session_id`                    |
| `dispatch` | `dispatches` + `dispatch_items` / `dispatch_attempts` | `owner_user_id`    | `dispatches.title`                                                                                               | `origin_session_id`                                   |
| `subagent` | `task_jobs` join `sessions`                           | `sessions.user_id` | `recovery_json.description` / 会话标题 / `子代理 <id>`                                                           | `recovery.childSessionId`，`parentSessionId` 为父会话 |

状态归一（`mapHandoffStatus` / `mapDispatchStatus` / `mapSubagentStatus`）：

- `pending`：handoff pending、dispatch draft/queued、未识别状态
- `running`：handoff claimed/running、dispatch running/partial、subagent running
- `blocked`：handoff `paused=1` 且未终结
- `completed`：handoff completed、dispatch succeeded、subagent completed
- `failed`：handoff failed、dispatch failed/interrupted、subagent error
- `cancelled`：对应终态

`rawStatus` 保留源状态（handoff 暂停时为 `paused`），详情面板会同时展示。

---

## 3. DTO

`TaskPoolItem`（`services/agent-gateway/src/task/task-pool.ts`，web-client 侧同构）：

```ts
{
  id: string;
  kind: 'handoff' | 'dispatch' | 'subagent';
  title: string;
  status: 'pending'|'running'|'blocked'|'completed'|'failed'|'cancelled';
  rawStatus: string;
  sessionId: string | null;       // 跳转目标
  parentSessionId: string | null; // 上级/来源
  dependsOn: string[];            // handoff payload 的 dependsOn + dependencyHandoffIds
  ownedPaths: string[];           // handoff payload 的 ownedPaths
  updatedAt: string;              // ISO UTC
  updatedAtMs: number;
  resultPreview?: string;         // 失败原因 / 子代理输出 / 派工摘要，240 字符截断
}
```

---

## 4. API

`GET /tasks/pool?limit=20&cursor=<base64url>&kind=&status=`

- 需要登录；三个来源全部按当前用户过滤。
- `limit` 1–100，默认 20。
- `kind` / `status` 可选；`kind` 在来源选择处生效，`status` 下推到各来源 SQL（每个来源取 `limit + 1` 条匹配记录后合并），避免较新的非匹配记录把较旧的匹配记录挤出窗口。
- 响应：`{ ok: true, items, nextCursor, counts: { handoff, dispatch, subagent } }`。
- 游标为 `(updatedAtMs, kind, id)` 的 base64url JSON；非法游标返回 **400**，不静默退回第一页。
- 排序：`updatedAtMs DESC, kind DESC, id DESC`（跨表 id 不保证唯一，必须带 kind）。

实现：`services/agent-gateway/src/task/task-pool.ts` + `routes/task-pool.ts`，在 `index.ts` 注册。

---

## 5. 前端

- 路由：`/tasks`（`pages/tasks/TaskPoolPage.tsx`，懒加载模块 `preloadable-route-modules.ts` 的 `tasks`）。
- 入口：自动化导航组 / 顶部导航加入「任务池」（不删 `/dispatches` 与 `/team`）。
- 页面：
  - 来源计数（来自 `counts`，不受筛选影响）；
  - 来源筛选（全部 / 交接 / 子代理 / 派工单）、状态筛选、客户端搜索（标题 / ID / rawStatus / ownedPaths）；
  - 列表 + 「加载更多」（游标分页，追加时按 `kind:id` 去重）；
  - 详情面板：原始状态、结果摘要、依赖、负责路径；
  - 跳转：打开会话（`/chat/:sessionId`）、打开父会话、打开派工单（`/dispatches/:id`）。
- Hook：`useTaskPool`（`pages/tasks/use-task-pool.ts`）；筛选变化重拉，旧请求与在途 `loadMore` 用 AbortController + 请求世代取消/丢弃，迟到响应不会追加条目或覆盖 `nextCursor`；失败展示错误 + 重试。
- 详情面板按 `kind:id` 选中并从最新 `items` 派生当前条目，条目被刷新移除后关闭详情。

---

## 6. 已知边界

- **不包含** 落盘的任务图（`.agentdocs/tasks/*.json`）：它按工作区分散在磁盘、不在 SQLite，跨用户聚合需要遍历工作区根，v1 先不纳入。handoff 的 `dispatch_package` 任务已覆盖主要执行项。
- `status` 过滤已下推到各来源 SQL：每个来源按游标取 `limit + 1` 条匹配记录后合并，`nextCursor` 仅在确实还有匹配记录时返回；过滤后空页返回 `nextCursor: null`。
- 只读：不支持在此页面重试 / 取消 / 删除；这些动作仍在 `/team`。`/dispatches` 或会话里操作。
- 不实时推送：进入页面 / 点刷新时拉取；任务变化不自动追加（后续可接 `notification-events` 脏标记）。

---

## 7. 验收

- gateway：`__tests__/task/task-pool.test.ts`（状态归一 / 合并排序 / 游标分页 / 过滤 / 计数）、`__tests__/routes/task-pool-routes.test.ts`（200 / 过滤 / 非法游标 400 / 未认证 401）
- web-client：`infra/task-pool.test.ts`（请求参数 / 归一化 / 错误 / 形状错误 / 网络错误）
- web：`pages/tasks/task-pool-model.test.ts`、`use-task-pool.test.tsx`
- 回归：gateway typecheck、web typecheck/lint、mobile tests（web-client 类型变更不影响运行）
