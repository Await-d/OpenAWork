# 会话自动清理（session-auto-delete）

> 目标：长期运行的网关会把「没人再打开的会话」一直留在库里。本模块按保留期回收
> 整棵会话树，把空间还给磁盘。**它不动工作区里的任何文件。**

## 与 retention-janitor 的分工

两者常被混为一谈，但治理对象完全不同：

| 模块                               | 治理对象                                                                            | 触发                           | 会删会话吗 |
| ---------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------ | ---------- |
| `session-retention-janitor.ts`     | 单个会话**内部**的过程日志膨胀（`session_run_events` / `session_entry` 的旧 scope） | 启动 5min 后、每 6h            | 不会       |
| `session-auto-delete.ts`（本模块） | **整个会话**（消息、日志、附件、任务图）                                            | 启动 10min 后、每 6h，默认关闭 | 会         |

两者可以同时开：retention-janitor 让活着的会话不至于无限膨胀，本模块回收已经没人
看的会话。

## 清理范围

**数据库**：`deleteSessionTree` → `DELETE FROM sessions WHERE id = ?`，其余表全部靠
既有外键级联（`message_v2` / `part_v2` / `session_messages` / `session_run_events` /
`session_entry` / `session_file_diffs` / 通知 / 审批记录 / `session_runtime_threads` …）。
两张**没有外键**的表由 `deleteSessionTree` 显式清理：`event_log` / `event_sequences`；
渠道作用域记忆（`memories` / `memory_rule_entries` 的 `channel_chat` scope）同样显式
回收。

**磁盘**：交给 `session_deletion_cleanup` 队列（`session-deletion-cleanup.ts`）异步
执行 —— 工具输出 spill（`tool-outputs/<sessionId>/`）、磁盘型产物（附件 / 截图）、
文件备份副本、任务图。

**绝不触碰工作区**：本模块只调 `deleteSessionTree`，它不执行任何文件回滚。
`workspace_review_revert` 是唯一会写工作区的路径，与本模块无关。工作区里的代码改动、
未提交文件、`.git` 全部保持原样。

## 五条硬护栏

1. **只删静止会话**：`state_status = 'idle'`，且没有新鲜运行线程
   （`session_runtime_threads.heartbeat_at_ms` 落在 45s 内）、没有 `pending` /
   `deciding` 的权限或提问。根会话的这三项由候选 SQL 直接过滤（连扫描都不会发生），
   树内节点由 `findTreeRuntimeThread` / `findTreePendingInteraction` 二次判定。
2. **整树判定**：会话树（父 + 子代理 / team 成员）是一个整体。树内任一节点仍活跃、
   或仍未到期，整棵树本轮跳过 —— 否则会留下悬空的 `parentSessionId` 引用，前端点开
   子会话直接 404。
3. **只从「父已不存在」的会话开始**：候选根要么本来就是根，要么是父会话已被删的孤儿。
   判定用 `NOT EXISTS (SELECT 1 FROM sessions p WHERE p.id = <parent>)` 而不是
   `parent IS NULL` —— 外键不覆盖 `metadata.parentSessionId` 这条软引用，否则孤儿
   永远留在库里。`team_parent_session_id` 同理。
4. **三道上限**：单轮最多 N 棵树 / M 个会话节点 / 扫描 K 个候选根，超了就
   `exhausted: true` 收尾，剩下的下轮再处理。积压库首次清理会连续多轮才收敛，这是
   **有意设计**：sweep 走同步 SQLite，一次删几十万行会把事件循环钉死。批与批之间
   `await setImmediate()` 让出。**扫描上限不可省**：真实库上的候选根大多会被树级判定
   跳过（根很旧、子会话昨天还动过），只限「删」不限「扫」时，一轮会在删不动的情况下
   把整个候选集翻完——几十万条旧会话就是几分钟的长跑，而 `setImmediate` 只降低单次
   阻塞时长、拦不住总时长。
5. **默认关闭**：未显式配置 `OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS` 时完全不注册
   定时器（只打一行日志）。删除用户数据的能力不该靠「默认值猜对了」来保证安全。
   保留天数必须是 ≥1 的整数，`0` / 负数 / 非法值一律视为未启用，**不兜底默认天数**。

## 置顶（固定）会话豁免

用户在会话列表里「置顶（固定）」的会话不会被自动删除。置顶列表就是服务端显示偏好
`user_display_preferences_v1.pinnedSessions`（`user_settings` 表，与前端置顶同一份数据），
清理侧两处判定：

- **候选 SQL**：根会话自身在置顶列表里时直接排除，不进入 `scannedRoots`（与「根会话
  有新鲜运行线程 / 待处理交互」同层）。
- **树级判定**：树内任一节点（如子代理 / team 成员）被置顶时整棵树跳过，记入
  `skipped.treePinned` —— 遵循「整树判定」护栏，不会留下没有父会话的子会话。

置顶记录缺失、JSON 损坏、`pinnedSessions` 不是数组时按「没有置顶」处理：不阻塞清理，
也不把脏值误当成豁免。豁免按用户隔离：只认会话所属 `user_id` 的置顶列表。
该豁免**只作用于自动清理**：用户手动删除置顶会话仍应照常执行。

## 配置

```bash
OPENAWORK_SESSION_AUTO_DELETE_IDLE_DAYS=30     # 启用；>0 的整数
OPENAWORK_SESSION_AUTO_DELETE_DRY_RUN=1        # 先跑一轮看名单，不删数据
OPENAWORK_SESSION_AUTO_DELETE_MAX_ROOTS=100    # 单轮最多删几棵树
OPENAWORK_SESSION_AUTO_DELETE_MAX_SESSIONS=500 # 单轮最多删几个节点
OPENAWORK_SESSION_AUTO_DELETE_MAX_SCANNED=2000 # 单轮最多扫描几个候选根（防长跑）
OPENAWORK_SESSION_AUTO_DELETE_BATCH_SIZE=20    # 每批取多少候选（也是让出粒度）
OPENAWORK_SESSION_AUTO_DELETE_START_DELAY_MS=600000
OPENAWORK_SESSION_AUTO_DELETE_INTERVAL_HOURS=6
OPENAWORK_DISABLE_SESSION_AUTO_DELETE=1        # 总开关，优先级最高
```

dry-run 的日志里会列出最多 20 个将被删除的根会话 id，以及
`scannedRoots / deletedRoots / deletedSessions / skipped` 计数。

## 已知边界

- **不会压缩数据库文件**：`DELETE` 释放的页进入 `freelist`，文件大小不缩。真要回收
  磁盘需停网关跑 `VACUUM`（见 `scripts/db/shrink-session-logs.ts` 的同款说明）。
- **单会话超大树**：`maxSessionsPerSweep` 小于某棵树的节点数时，这棵树**永远不会**
  被删（护栏选择「不删」而不是「删一半」）。真遇到时调大该上限。
- **共用的是「可删性语义」，不是同一个函数**：`session-delete-preparation.ts` 导出
  `resolveTaskGraphProjectRootForDelete` / `isCrossHostWorkspaceError`，两条入口都调；
  但 `findSessionDeletionBlocker` **只服务手动删除**（`routes/sessions.ts`），自动清理
  走的是批量 SQL 版判据（`findTreeRuntimeThread` / `findTreePendingInteraction` + 树内
  `state_status` / `updated_at` 循环），因为它要按整棵树一次判完而不是逐会话打枪。
  **改任一侧的判据都必须同步另一侧**——两边对「可删」的定义必须逐条对应。
- **判定与删除之间有毫秒级窗口**：sweep 先判静止、再删，中间可能刚好有人给这个
  30 天没动的会话发消息。窗口很短（同步 SQLite、无 await），与手动删除同源，
  但确实不是原子的；删除后那条新消息会因会话不存在而失败。要彻底关掉得把「静止」
  做成删除时的条件，代价是跨表条件无法进单个 `DELETE`。当前选择是记录而非假装不存在。
- **清理队列是「单例 + 引用计数」**：手动删除与自动清理共用
  `acquireSessionDeletionCleanupWorker()`（拿到的句柄负责 `release()`），两个 worker 会对
  同一行各做一遍磁盘删除（幂等但白费），所以必须共用一份。**不要改回「谁先 close 谁负责」**：
  路由把 `release()` 挂在 Fastify `onClose` 上，而一个进程里可能有多个宿主（测试里每条用例
  一个 app，真实场景是 sidecar 重启路径）——早期直接关单例的后果是第一个 app 关闭后 worker
  永久 `closed`，后续 `schedule()` 全成空操作，会话行删了、磁盘产物永远留着。
  没有 owner 的调用方（只跑 sweep 的脚本 / 测试）用 `scheduleSessionDeletionCleanup()`，
  它没有 owner 时是空操作，队列行保持原样等下一个 owner 消费（队列持久化，不会丢）。
