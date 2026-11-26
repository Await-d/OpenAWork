# session_run_events / session_entry 体积治理方案

**状态：** ①②③ 已实施（见第 12/13 节）；④⑤ 待批准。`services/agent-gateway-dotnet` 已整体删除。
**背景：** 线上 `openAwork.db` 9.2 GB，`session_run_events` 约 468 万行，全部为逐 delta 细粒度事件；WAL 另 134 MB。
**实测参照：** 仓库内 `deploy/data/openAwork.db`（1.62 GB / 126 万行，结构同源），对象级统计见下表。

## 0. 为什么不能只靠「压缩 payload」

参照库 1.61 GB 的构成：

| 对象                                    | 大小     | 占比  |
| --------------------------------------- | -------- | ----- |
| `session_run_events` 表本体             | 717.5 MB | 43.4% |
| `idx_session_run_events_request_latest` | 232.5 MB | 14.1% |
| `session_entry` 表本体                  | 155.7 MB | 9.4%  |
| `idx_session_run_events_request_seq`    | 120.2 MB | 7.3%  |
| `event_log`                             | 76.9 MB  | 4.7%  |
| `idx_session_run_events_session_id`     | 63.5 MB  | 3.8%  |
| `idx_session_entry_session_request`     | 57.4 MB  | 3.5%  |
| `session_messages`                      | 49.0 MB  | 3.0%  |
| `idx_session_entry_session_seq`         | 33.0 MB  | 2.0%  |

其中 `payload_json` 合计仅 **365 MB**（平均 304 B/行）。

结论：**约 68% 的空间是索引键、行头与冗余列，不是正文。** 先做压缩属于把 20% 的问题当成主要矛盾。
另：`freelist_count` 占比 0.1%，说明该库没有「删了大量行但没归还」的问题；线上若同样偏低，VACUUM 也不是主要手段（但仍需用于 ② 的重写）。

## 1. 改动一览与预期收益（按参照库折算）

| 项                  | 手段                                       | 参照库收益             | 线上估算           | 是否需 DDL              | 是否需停机     |
| ------------------- | ------------------------------------------ | ---------------------- | ------------------ | ----------------------- | -------------- |
| ③ janitor           | 新增每日/每 6h 存量回收                    | 视存量分布，可达数量级 | 最大               | 否                      | 否             |
| ④ retention 降档    | 环境变量 50 → 10                           | 增量立刻降 80%         | 大                 | 否                      | 否             |
| ① 索引收敛          | 删 `request_latest`，`request_seq` 加 `id` | −222 MB（13.7%）       | −1.2~1.4 GB        | 是（CREATE/DROP INDEX） | 否（短暂阻塞） |
| ② 删 4 个只写不读列 | `DROP COLUMN` + 合并 VACUUM                | −163 MB（10%）         | −0.8~1.0 GB        | 是（重写表）            | 是             |
| ⑤ delta 合并落库    | flush 窗口内合并连续 delta                 | 行数 −5~20×            | 最大（但改动最大） | 否                      | 否             |

## 2. 执行顺序

```
阶段 0（只读）  跑诊断，确认线上事实
   ↓
阶段 1（零成本）④ retention 降档 —— 先把增量摁住
   ↓
阶段 2（纯代码）③ 存量 janitor —— 回收历史，收益最大且无 DDL
   ↓
阶段 3（轻 DDL）① 索引收敛
   ↓
阶段 4（维护窗口）② 删列 + VACUUM 一次完成
   ↓
阶段 5（需评审）⑤ delta 合并
```

顺序理由：③ 先删存量会让 ① 的收益同步缩小，所以「先降增量（④）→ 再删存量（③）→ 最后做结构（①②）」比反过来更省事。

## 3. 阶段 0 —— 先量化（只读）

```bash
# 网关运行中（readOnly 可正常打开）
node scripts/diagnose-db-bloat.mjs <openAwork.db>

# 网关已停（-shm 缺失时 readOnly 打不开）
node scripts/diagnose-db-bloat.mjs <openAwork.db> --allow-write-open
```

必须记录的四个判据：

1. `freelist_count` 占比 —— 决定 ② 是否连 VACUUM 一起做（若已 <5%，VACUUM 的唯一理由是配合删列重写）
2. `每会话 scope 数` 的 平均值 / 最大值 / 超过 50 的会话数 —— 决定 ③④ 的收益量级
3. `行数最多的 5 个会话` —— 少数大会话 vs 大量会话，处置侧重不同
4. `按 event_type 分布` —— 决定 ⑤ 该合并哪一类（参照库是 `tool_call_delta` 62% + `thinking_delta` 32%）

## 4. 阶段 1 —— retention 降档（零代码）

```bash
OPENAWORK_SESSION_RUN_EVENT_MAX_SCOPES_PER_SESSION=10
OPENAWORK_SESSION_ENTRY_MAX_SCOPES_PER_SESSION=10
```

- 落点：`.env.example` + `docs/` 运维说明，代码不动（`session-run-events.ts:95`、`session-entry-store.ts:81` 已读该变量）。
- **代价必须知情**：每个 scope = 一轮请求。超出保留范围的轮次，`/stream/attach` 的续播会从「逐 delta 事件回放」降级为「从 `session_messages` 重建」（`routes/stream-replay.ts` 的 fallback 分支）。**会话数据不丢**，只是老轮次的重连续播略慢。
- 取值建议：先 20 观察一周，再降到 10。**不要设 0** —— 0 在该实现里语义是「关闭 retention」（`resolveSessionRunEventRetention` 的非正数分支），等于反向放大。

## 5. 阶段 2 —— 存量 janitor（收益最大，纯代码）

### 5.1 问题定义

retention 目前只有**一个触发点**：

```ts
// session-run-events.ts:535  persistRunEventRow() 末尾
maybePruneSessionRunEvents(sessionId); // 只处理「正在写的那个会话」
```

`session-entry-store.ts` 完全同构（`:150` 附近）。后果：**一个不再被发消息的会话永远不收缩**。
参照库里 86% 的行集中在单个会话（108 万行 / 149 个 scope，而上限是 50），正是这个缺口。

### 5.2 新增

`services/agent-gateway/src/session/session-retention-janitor.ts`

```
runSessionRetentionSweep(): Promise<SweepResult>
```

- 选候选：`sessions.updated_at < datetime('now', '-N day')`，且 `NOT EXISTS (SELECT 1 FROM session_runtime_threads t WHERE t.session_id = sessions.id)`（**绝不碰在飞会话**），按 `updated_at ASC` 分批 `LIMIT`（建议 50/批）。
- 逐会话调用现有 prune：`session-run-events.ts` 的 `pruneSessionRunEventScopes` 与 `session-entry-store.ts` 的 `pruneSessionEntryScopes` 目前是模块私有，需各加一个出口（建议 `pruneSessionRunEventsForJanitor(sessionId): number`，返回淘汰行数，便于日志与测试断言）。
- **必须复用 `planScopeEviction` 既有封顶**（`MAX_EVICTIONS_PER_PRUNE = 200`）。首次扫描老会话可能有上千个待淘汰 scope，不限次就是一次几十万行的同步 DELETE——正是 `scope-recency-index.ts` 里记录过的 2.2 s 事件循环阻塞事故。
- 每处理完一批 `await new Promise((r) => setImmediate(r))` 让出事件循环。
- 失败只 `logGatewayWarn`，不中断 sweep；`isSqliteMalformedError` 时停用 sweep（与现有 prune 一致）。
- 开关：`OPENAWORK_DISABLE_RETENTION_JANITOR=1`；静默阈值 `OPENAWORK_RETENTION_JANITOR_IDLE_DAYS`（默认 14）。

### 5.3 调度落点

`services/agent-gateway/src/index.ts`，在 `app.listen` 成功之后：

```ts
setTimeout(() => void runSessionRetentionSweep(), JANITOR_START_DELAY_MS).unref();
setInterval(() => void runSessionRetentionSweep(), JANITOR_INTERVAL_MS).unref();
```

- `unref()` 必须加，否则进程无法正常退出（桌面 sidecar 场景尤其明显）。
- 启动后延迟（建议 5 min）而不是立即跑：避开启动期迁移与首屏请求高峰。

### 5.4 测试

- `__tests__/session/session-retention-janitor.test.ts`（新建）
  - 构造「静默会话 + 60 个 scope」，断言 sweep 后收敛到配置上限
  - 构造「在飞会话」（`session_runtime_threads` 有行）→ 断言**不被触碰**
  - 构造 `updated_at` 在阈值内的活跃会话 → 断言不动
  - 断言单次 sweep 的删除行数不超过封顶（跨轮收敛）
- 复用现有 `session-run-events-retention.test.ts` 的夹具模式（`__setSessionRunEventRetentionForTesting` + `__resetScopeRecencyIndexForTesting`）。

### 5.5 验证（线上）

```sql
-- sweep 前后对比
SELECT COUNT(*), COUNT(DISTINCT client_request_id) FROM session_run_events WHERE session_id = ?;
-- 确认没有触碰在飞会话
SELECT COUNT(*) FROM session_runtime_threads;
```

## 6. 阶段 3 —— 索引收敛（省 13.7%）

### 6.1 现状与问题

```sql
-- db.ts:633
(session_id, client_request_id, seq)                                    -- A
-- db.ts:636
(session_id, id)                                                        -- B
-- db.ts:639  ← 232 MB，全部读路径中只有 1 条查询用到
(session_id, client_request_id, seq DESC, COALESCE(occurred_at_ms,0) DESC, id DESC)  -- C
```

C 与 A 前两列完全重叠；`seq` 在同一 scope 内由 `computeNextSeq`（`MAX(seq)+1`）保证基本唯一，后两个排序键几乎不产生选择作用。C 的全库唯一用处是 `getLatestRequestRunEvent`（`session-run-event-replay.ts:54`），调用点在 `routes/stream-routes-plugin.ts:771` 的 `/stream/attach` 判定上（**热路径，每次 attach 一次**），因此不能简单删掉了事，要让 A 能完全替代它。

### 6.2 目标形态（两个索引）

```sql
-- A' 在原 A 的末尾补 id
CREATE INDEX IF NOT EXISTS idx_session_run_events_request_seq
  ON session_run_events(session_id, client_request_id, seq, id);
-- B 不变
CREATE INDEX IF NOT EXISTS idx_session_run_events_session_id
  ON session_run_events(session_id, id);
-- C 删除
DROP INDEX IF EXISTS idx_session_run_events_request_latest;
```

配套改 `getLatestRequestRunEvent` 的 `seq IS NOT NULL` 分支排序：

```diff
- ORDER BY seq DESC, COALESCE(occurred_at_ms, 0) DESC, id DESC LIMIT ?
+ ORDER BY seq DESC, id DESC LIMIT ?
```

`seq` 为空的历史行（legacy）分支保留 `ORDER BY COALESCE(occurred_at_ms,0) DESC, id DESC`，这类行在参照库仅 273 条（占比 0.02%），范围扫描可接受。

顺带收益：`listSessionRunEventsByRequestTail` 现有 `ORDER BY seq DESC, id DESC` 也只被 A 部分满足，补了 `id` 后变成完全索引有序，**少一次临时排序**。

### 6.3 迁移写法（已实施）

`db.ts` 的 migrate 是幂等 `IF NOT EXISTS` 风格，但同名索引已存在时它是 **no-op**，所以老库会永远停在 3 列版。实际实现分两步：

1. 建索引语句直接写成 A'（新库一次建对）；
2. 新增 `migrateSessionRunEventRequestSeqIndex()`：用 `PRAGMA index_info` 判断列集合，若不含 `id` 则 `DROP` 后重建；
3. 同一段末尾 `DROP INDEX IF EXISTS idx_session_run_events_request_latest`。

**实现修正（相对早期构思）**：SQLite 没有 `ALTER INDEX ... RENAME TO`（只有 `ALTER TABLE ... RENAME`），因此「先建 `_v2` 再改名」不可行。而无论哪种写法都逃不掉一次 `CREATE INDEX` 的同步阻塞，所以选最简单、命名最干净的「DROP + CREATE 同名」。

成本：`CREATE INDEX` 在 468 万行级表上是一次性同步阻塞（与本仓其它索引迁移同性质），只在老库首次升级时发生。重建窗口内 `MAX(seq)` 退化为全表扫描，但该迁移跑在 `app.listen` 之前，此时没有活跃流。

注意 `computeNextSeq`（`session-run-events.ts:440`）的注释明确写了「不要在没有替代的情况下删掉该索引」——A' 保留 `(session_id, client_request_id, seq)` 前缀，`MAX(seq)` 仍走索引 seek，该约束继续满足。

### 6.4 验证

```sql
EXPLAIN QUERY PLAN
SELECT id FROM session_run_events
 WHERE session_id = ? AND client_request_id = ? AND seq IS NOT NULL
 ORDER BY seq DESC, id DESC LIMIT 128;
-- 已由单测锁定：SEARCH ... USING INDEX idx_session_run_events_request_seq (NO TEMP B-TREE)
```

必须看到 `NO TEMP B-TREE`。若仍出现临时排序，说明存在大量重复 `seq` 的历史行，此时保留 C 或改为按 `(session_id, client_request_id, seq, id)` 建覆盖索引。

### 6.5 测试

`__tests__/session/session-run-event-replay.test.ts` 已有 `getLatestRequestRunEvent` 的用例（`:61` / `:71` / `:188`）；补一条「同 scope 内存在 `occurred_at_ms` 逆序但 `seq` 正序的行」的用例，锁定新排序语义。

## 7. 阶段 4 —— 删列 + VACUUM（一个维护窗口）

### 7.1 依据

四条列在所有读路径中都不被 `SELECT`（已逐个核对 `session-run-events.ts` 6 处、`session-run-event-replay.ts` 3 处、`session-delete-recovery-statements.ts` 1 处），也不在任何索引/触发器/视图里（`db.ts` 无 `CREATE TRIGGER` / `CREATE VIEW`）。

| 列           | 每行约占 | 说明                                                                 |
| ------------ | -------- | -------------------------------------------------------------------- |
| `user_id`    | ~37 B    | 会话级已有归属，行级冗余                                             |
| `created_at` | ~19 B    | 与 `occurred_at_ms` 语义重叠                                         |
| `event_id`   | ~40 B    | 多为 `${sessionId}:evt:${seq}`，可推导；且仍保存在 `payload_json` 内 |
| `run_id`     | ~36 B    | 同上，`payload_json.event.runId` 已有                                |

参照库实测合计 **163 MB**（占 payload 的 45%）。

### 7.2 成本必须先说清楚

SQLite 3.35+ 的 `ALTER TABLE ... DROP COLUMN` 是**整表重写**（内部建新表→拷数据→改名），9.2 GB 表意味着约 9 GB 的额外磁盘 + 一次完整重写。因此：

- **必须停机**，且**必须与 VACUUM 合并成同一次重写**（VACUUM 本身也是重写；分两次做等于付两遍代价）。
- 需要准备 ≥ 1.2× 库体积的临时空间。
- 备份之后再做（`VACUUM INTO 'backup.db'` 是比 `cp` 更安全的在线快照方式）。

### 7.3 步骤

```sql
-- 0) 备份（可在网关运行中做，不阻塞）
VACUUM INTO '/path/openAwork-backup.db';

-- 1) 停机后
PRAGMA journal_mode=DELETE;        -- 关 WAL，避免重写期间双份日志
ALTER TABLE session_run_events DROP COLUMN user_id;
ALTER TABLE session_run_events DROP COLUMN created_at;
ALTER TABLE session_run_events DROP COLUMN event_id;
ALTER TABLE session_run_events DROP COLUMN run_id;
VACUUM;
PRAGMA journal_mode=WAL;

-- 2) 同窗口顺带处理 session_entry 的 created_at（它同样只写不读）
ALTER TABLE session_entry DROP COLUMN created_at;
```

代码侧同步改 `persistRunEventRow` 的 `INSERT` 列清单（删 4 列）、`getRunEventRunId` 的调用（若仅用于该列则一并删除）、`session-entry-store.ts` 的 INSERT。

### 7.4 注意

- `DROP COLUMN` 不能用于主键、有 UNIQUE 约束、或被索引引用的列 —— 这四列都不满足任一条件，已核对。
- `session_entry` 的 `user_id` **不要删**：虽然 `decodeRow` 没用它，但 `SELECT` 列表里带着（`session-entry-store.ts:442`），属于「读了但没消费」，清理它需要同步改接口，收益（约 20 MB/百万行）不值得放进同一个窗口。
- 重写会改变 `page_count`，`PRAGMA incremental_vacuum` / `auto_vacuum` 的设置保持现状即可，不必为此切换 auto_vacuum。

### 7.5 验证

```sql
PRAGMA page_count;       -- 应显著下降
PRAGMA freelist_count;   -- 应接近 0
PRAGMA integrity_check;  -- 必须 ok
```

## 8. 阶段 5 —— delta 合并落库（需协议评审，单独立项）

参照库行数构成：`tool_call_delta` 62%、`thinking_delta` 32%、`text_delta` 4.7%。也就是说「逐 delta」的主力是**工具入参流式**和**思考流**，不是回答正文。

可选形态（按风险从低到高）：

1. **`thinking_delta` 不落库**：思考过程不是回放必需项，`thinking_start`/`thinking_end` 保留即可表达结构。预期砍掉约 1/3 行数，协议影响最小。
2. **同一 `toolCallId` 的连续 `inputDelta` 在 flush 窗口内合并**成一条（`payload` 里记 `seqRange`）。需要同步调整 `/recovery?runEventAfterSeq=` 的游标语义与客户端幂等。
3. 完整形态：按 flush 窗口整批合并为「帧」，`seq` 语义改为帧号。

三项都触及 `seq` 契约，**建议在 ①②③④ 落地、收益重新量化之后再做**，避免同时动存储与协议。

## 9. 关于 WAL 134 MB

`wal_autocheckpoint` 当前是 4096 页（16 MB，`db.ts:125`），实际 134 MB 说明 checkpoint 未能 reset（有长读者，或写入速率反复打断 checkpoint）。它不影响正确性（空间会复用），但会拉长崩溃恢复时间、放大单次 checkpoint 的同步 IO。

- 定位：低峰执行 `PRAGMA wal_checkpoint(TRUNCATE)`，看返回的 `busy` 字段是否非 0。
- 根因是写入速率，④⑤ 落地后自然回落；不必单独为它引入定时 checkpoint（`db.ts:113` 的注释解释了为什么调大阈值而不是频繁 checkpoint）。

## 10. 不建议的做法

| 做法                                    | 原因                                                                                                |
| --------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 只做 payload 压缩（zstd）               | 参照库 payload 仅占 23%，压到极致也只省约 20%；需改 6 处读函数 + `octet_length` 预算判断            |
| 立刻 VACUUM                             | `freelist_count` 仅 0.1%（参照库），无页可回收；只在阶段 4 配合删列时才有意义                       |
| 把 retention 设为 0                     | 该实现的 0 语义是「关闭 retention」，会反向放大                                                     |
| 用 `NOT IN (SELECT ...)` 形态做全局清理 | 会把整表物化进临时 B-tree，`infra/sqlite-retention.ts` 与 `scope-recency-index.ts` 都记录过这类事故 |
| 给 janitor 加定时器式「每 N 行触发」    | 队列/写入是事件驱动的，janitor 必须是低频批量扫描，不能挂在写路径上                                 |

## 11. 待补充（需要线上数据）

以下数值必须由阶段 0 的诊断输出决定，本文档暂以参照库折算：

- ② 的真实收益（取决于 `user_id`/`created_at`/`event_id`/`run_id` 的实际平均长度）
- ③ 的收敛轮数（取决于超限会话的数量与 scope 超额幅度）
- ① 是否能拿到 `NO TEMP B-TREE`（取决于历史行里重复 `seq` 的比例）
- 维护窗口的时长估算（取决于库体积与磁盘写带宽）

---

## 11bis. 线上实测（2026-11-24，9.47 GB / 409 万行）

阶段 0 的诊断终于跑通了（`scripts/diagnose-db-bloat.mjs`，只读）。**结论与此前基于参照库的估算有明显偏差，以本节为准。**

### 11bis.1 空间构成

| 对象                                    | 大小     | 占比      |
| --------------------------------------- | -------- | --------- |
| `session_run_events` 表本体             | 4.23 GB  | **45.4%** |
| `session_entry` 表本体                  | 1.02 GB  | 11.0%     |
| `idx_session_run_events_request_latest` | 835.55 M | 8.8%      |
| `part_v2`                               | 701.0 MB | 7.3%      |
| `session_messages`                      | 520.9 MB | 5.5%      |
| `idx_session_run_events_request_seq`    | 429.3 MB | 4.5%      |
| `event_log`                             | 396.3 MB | 4.2%      |
| `idx_session_entry_session_request`     | 349.2 MB | 3.7%      |
| `idx_session_run_events_session_id`     | 211.9 MB | 2.2%      |
| `idx_session_entry_session_seq`         | 189.0 MB | 2.0%      |
| `audit_logs`                            | 174.4 MB | 1.8%      |
| `sqlite_autoindex_session_entry_1`      | 145.2 MB | 1.5%      |

`page_count` = 2,483,550（9.47 GB），`freelist` = 42,551 页（166 MB，**1.7%**）。

### 11bis.2 `session_run_events` 的真实行数分布——推翻了「delta 是主要矛盾」

| event_type            | 行数       | payload     |
| --------------------- | ---------- | ----------- |
| `tool_call_delta`     | 2,243,083  | 701.16 MB   |
| `thinking_delta`      | 1,264,662  | 323.63 MB   |
| `text_delta`          | 484,702    | 122.08 MB   |
| **`terminal_output`** | **33,158** | **1.35 GB** |
| `tool_progress`       | 17,764     | 301.90 MB   |
| `tool_result`         | 16,710     | 225.17 MB   |

**这张表是本轮最重要的发现**：`terminal_output` 只有 3.3 万行，却占 **1.35 GB（总 payload 的 45%，平均每行 40 KB，单行最大 912 KB）**。

此前第 0 节「payload 只占 23%，压缩性价比低」的结论，是拿**参照库**推的；在真实库上 payload 结构完全不同——`terminal_output` 是「滚动快照」语义（每行都是当时的全量屏幕内容），行数极少但体积极大。

**这使 ⑤（delta 合并）的适用边界变窄**：合并只能治 `tool_call_delta` + `thinking_delta`（3.5M 行），治不了那 1.35 GB。要压 `terminal_output` 需要的是「每 scope 只保留最新 N 条快照」，属于**独立的保留策略**，不是合并。

### 11bis.3 janitor 的存量缺口（实测确认）

`session_run_events` 共 4,092,308 行 / 276 会话 / 1,000 个 scope，其中：

| 会话             | 行数          | scope 数 |
| ---------------- | ------------- | -------- |
| 5d856efb-…26df2c | **1,105,847** | **168**  |
| 8905c1f5-…1bf30c | 298,123       | 61       |
| 09fe8943-…f36cf5 | 226,817       | 39       |

**3 个会话的 scope 数超过 50 上限**，最大 168 = 上限的 3.4 倍。这直接证实了第 5.1 节判断的缺口：prune 只在「该会话被再次写入」时触发，静默会话永不收缩。

`session_entry` 同构：3,203,304 行 / 873 scope，1 个会话达 55 个 scope。

### 11bis.4 冗余索引确实还在存量库里

`idx_session_run_events_request_latest`（835 MB）**仍存在于生产库**。`infra/db.ts` 的 `DROP INDEX IF EXISTS` 只在网关下次启动迁移时执行，而诊断跑的是库快照——所以：

- 若网关自本次改动后**已重启过**，该索引应已被回收；
- 若**未重启**，它还在，需要靠迁移脚本的 `DROP INDEX` 显式回收（已在本轮补进脚本）。

诊断输出里「现有索引: request_seq, session_id, request_latest」说明**该快照取于改动生效之前**。

### 11bis.5 修正后的收益预期

| 项目                                   | 实测/修正                                     |
| -------------------------------------- | --------------------------------------------- |
| ② 删 4 列                              | 527.50 MB（payload 口径）+ 页开销             |
| ① 删 `request_latest`                  | 835.55 MB                                     |
| ① `request_seq` 重建（补 id）          | 部分收益                                      |
| ③ janitor（168 → 50 scope）            | 该会话约 70% 的行，**含大量 terminal_output** |
| ⑤ delta 合并                           | 3.5M 行 → 约 15~25 万行                       |
| **未覆盖的 1.35 GB `terminal_output`** | **需单独立项**                                |

## 12. 实施记录（①③ 已落地）

### 12.1 改动清单

| 文件                                                            | 改动                                                                                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infra/db.ts`                                                   | `idx_session_run_events_request_seq` 补 `id` 列；删除 `idx_session_run_events_request_latest`；新增 `migrateSessionRunEventRequestSeqIndex()` 收敛老库 3 列版 |
| `session/session-run-event-replay.ts`                           | `getLatestRequestRunEvent` 的 `seq IS NOT NULL` 分支改为 `ORDER BY seq DESC, id DESC`（`seq IS NULL` 分支保持不变）                                           |
| `session/session-run-events.ts`                                 | `pruneSessionRunEventScopes` 改为返回删除行数（`sqliteRunWithChanges`）；新增 `pruneSessionRunEventsForJanitor`                                               |
| `session/session-entry-store.ts`                                | 同上；新增 `pruneSessionEntriesForJanitor`；三处 scope 索引调用改传 `'session-entry'` namespace                                                               |
| `session/scope-recency-index.ts`                                | 新增 `ScopeRecencyNamespace`，桶键改为 `namespace + '\\u0000' + sessionId`                                                                                    |
| `session/session-delete-recovery.ts` / `session-tree-delete.ts` | 删会话时同时清两个 namespace 的次序桶                                                                                                                         |
| `session/session-retention-janitor.ts`                          | **新增**：`runSessionRetentionSweep()` + `startSessionRetentionJanitor()`                                                                                     |
| `index.ts`                                                      | `gateway.retention-janitor` boot step（`listen` 之后，延迟 5 min、每 6h）                                                                                     |
| `__tests__/session/session-retention-janitor.test.ts`           | **新增**：6 个用例（收缩、在飞、活跃、entry 侧、单轮上限、开关）                                                                                              |
| `__tests__/session/session-run-event-replay.test.ts`            | EXPLAIN 断言改为只验 `seq IS NOT NULL` 分支；新增「索引已删除」「重复 migrate 幂等」「排序只看 (seq,id)」三例                                                 |
| `scripts/diagnose-db-bloat.mjs`                                 | **新增**：只读体积体检脚本                                                                                                                                    |

### 12.2 实施中发现的真实缺陷（已修）

`scope-recency-index` 原本按 `sessionId` 单个键存「scope 新旧次序」，但 `session_run_events` 与 `session_entry` 是**两套独立的 scope 集合**（失败 run 会清 run-events 行；`translateRunEventToSessionEvent` 对多数事件返回 null，不写 session_entry）。

后果：先被查询的那一侧会用自己的 scope 集「播种」次序，另一侧随后拿着它算溢出量。当 A 侧为空（播种成空集且 `seeded=true`）时，B 侧被永久误判为「0 个 scope」，**再也不淘汰**。

写路径因为会持续 `noteScopeWrite` 补充而掩盖了这一点；周期性 janitor 这种「只读一遍」的调用直接命中——正是单元测试第一版失败的原因（期望删 7 段、实际删 0）。

修法：给三个函数加 `namespace` 参数（默认 `'run-events'`），桶键改成 `namespace + sessionId`，`session-entry-store` 全部传 `'session-entry'`。

### 12.3 验证结果

| 检查                                                                     | 结果                                                                         |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `bun run --filter @openAwork/agent-gateway typecheck`                    | 通过                                                                         |
| `test:unit src/__tests__/session/`（91 文件 / 747 用例）                 | 全部通过                                                                     |
| `test:unit src/__tests__/infra/session-performance-indexes.test.ts`      | 通过                                                                         |
| `eslint`（11 个改动文件）                                                | 无告警                                                                       |
| `EXPLAIN QUERY PLAN`（`seq IS NOT NULL` + `ORDER BY seq DESC, id DESC`） | 走 `idx_session_run_events_request_seq` 且**无 TEMP B-TREE**（已由单测锁定） |
| `prettier --check`                                                       | 通过                                                                         |

### 12.4 已知遗留

- `seq IS NULL` 的 legacy 分支失去专属索引支撑（`request_latest` 已删），会走范围扫描 + 临时排序。参照库该分支仅 273 行（0.02%），且通常**首个 scope 查询即返回 0 行**（`computeNextSeq` 总给 seq），实际成本可忽略。
- janitor 在大库上首轮会命中 `MAX_EVICTIONS_PER_PRUNE`（200 段）封顶，需要多轮（每 6h）才收敛到目标上限。这是有意设计（见第 5.2 节），不是缺陷。
- janitor 大量播种会挤占 `scope-recency-index` 的 512 条 LRU，活跃会话下次 prune 需重新播种（多一次分组查询）。可接受；若观测到写路径抖动，可考虑把 janitor 的桶与写路径分离或调大 LRU。
- ②④⑤ 未实施。

## 13. 阶段 4（②）实施记录：删 4 个只写不读列

### 13.1 前置决策

- **`services/agent-gateway-dotnet` 已整体删除**（用户确认：不再更新使用）。它曾是同一张表的
  第二实现，其 `SessionRunEventStore.Map` 会读这四列。删除后 TS 网关是唯一实现，删列不再
  影响其它消费方。
- **发布策略：代码 + DDL 一次性发布**（需严格停机序列）。代码侧仍做了两态兼容作为安全网
  （见 13.2），使部署顺序不再敏感。

### 13.2 代码变革

新增 `session/session-run-event-columns.ts`：

- `resolveSessionRunEventColumnPresence()` —— 用 `PRAGMA table_info` 探测四列是否存在，
  结果按 `db` 实例缓存在 `WeakMap` 里（首次写入探测一次，不占热路径）。
- `buildSessionRunEventInsertStatement(presence)` —— 按探测结果拼 INSERT 列清单与占位符。
- `invalidateSessionRunEventColumnPresence()` —— 显式失效缓存。**必需**：同一个连接上
  做 `DROP COLUMN` 不会让 `WeakMap` 缓存自然失效，不失效就继续拿旧列清单写出
  `no column named user_id`（单测第一版就是这么挂的）。

`session-run-events.ts` 的 `persistRunEventRow` 改用上述构造函数，占位符参数按同一顺序展开。

**语义边界**：四列从不被读取，省略写入不丢任何被使用的数据；`eventId` / `runId` 本就在
`payload_json` 里（已由测试锁定）。

### 13.3 迁移脚本

`scripts/migrate-drop-session-run-event-columns.mjs`：

```bash
# 1) 备份（可在线）
node scripts/migrate-drop-session-run-event-columns.mjs <db> --backup-only
# 2) 演练
node scripts/migrate-drop-session-run-event-columns.mjs <db> --dry-run
# 3) 停网关后执行
node scripts/migrate-drop-session-run-event-columns.mjs <db> --apply
```

脚本内序：`quick_check` 前置校验 → `journal_mode=DELETE` → 回收冗余索引 → 逐列 `DROP COLUMN`
→ `VACUUM` → 恢复原 `journal_mode` → `integrity_check`（不 ok 则退出码 3）。
删列与 VACUUM 必须在同一窗口，两者成本都是整表重写。

**前置 `quick_check`（2026-11-24 补）**：`DROP COLUMN` 与 `VACUUM` 都是整表/整库重写，
会把库里已有的结构错误**原样固化**进新文件——一个「同一页被两个 B-tree 引用」的库，
重写后原本还能读的数据会彻底不可恢复。因此 `--apply` 在任何写操作之前必须先校验：
不 ok 直接以退出码 4 拒绝执行。`--backup-only` 也会对**刚生成的备份**做同样校验——
一个不一致的备份等于没有备份，而「以为有备份」比「知道没备份」更危险。

用 `quick_check` 而非 `integrity_check`：前者跳过最贵的索引逐项比对，9 GB 库上是
「秒级 vs 分钟级」的差别，而页引用错乱 / freelist 损坏 / rowid 乱序这些真正致命的
错误类型它都能抓到。

**回收冗余索引（2026-11-24 补）**：`idx_session_run_events_request_latest` 是带
`COALESCE(seq, ...)` 表达式的历史索引，全仓只有「建它」与「删它」两行代码，无任何
查询使用。`infra/db.ts` 已不再创建它，但那只影响新库；存量库必须由脚本显式
`DROP INDEX`。`DROP INDEX` 不重写表，排在 `DROP COLUMN` 之前做能把后续重写的体积
基数一并降下来。

### 13.4 实测收益（参照库 1.62 GB / 126 万行）

对 `deploy/data/openAwork.db` 的副本实际执行：

| 指标              | 执行前  | 执行后                              |
| ----------------- | ------- | ----------------------------------- |
| 文件体积          | 1.62 GB | **1.29 GB（−20.4%）**               |
| 列数              | 11      | 7                                   |
| `page_count`      | 423,623 | 337,099                             |
| `freelist`        | 423     | 0                                   |
| `integrity_check` | —       | `ok`                                |
| 耗时              | —       | 删列 18 s + VACUUM 9 s（共约 27 s） |

按线上 9.2 GB 同比例折算：**约 −1.8 GB**（比早先估的 −0.8~1.0 GB 更大，因为
`created_at` 这类文本列的实际页开销比字节数估算高）。

### 13.5 验证

| 检查                                                              | 结果                                                           |
| ----------------------------------------------------------------- | -------------------------------------------------------------- |
| `session-run-event-columns.test.ts`（新）                         | 4/4 通过                                                       |
| `test:unit src/__tests__/session/`                                | 92 文件 / **752 用例全过**                                     |
| 端到端（对已删列的副本跑真实 `persistSessionRunEventForRequest`） | 列探测正确、写入成功、payload 保留 `eventId`/`runId`、读回正常 |
| `eslint`                                                          | 无告警                                                         |
| `prettier --check`                                                | 通过                                                           |

### 13.6 已知遗留

- `ALTER TABLE ... DROP COLUMN` 需 SQLite ≥ 3.35；本仓用 `node:sqlite` / `bun:sqlite`
  携带的版本已满足。若某个部署环境的 SQLite 过旧，脚本会在 `DROP COLUMN` 处报错——
  此时请先升级运行时，**不要**改用「建新表 + INSERT SELECT」手写迁移（容易漏索引与 FK）。
- 每次 `DROP COLUMN` 都是一次独立整表重写（本例四列共 18 s）；若未来再删更多列，
  应考虑一次性重建表而非逐列 DROP。
- `services/agent-gateway-dotnet` 删除后，`.agentdocs/workflow/done/` 里仍有提及它的历史归档文档
  ——这些是历史记录，未改动。

### 13.7 真实 9.2 GB 库上的实测（2026-11-24）

在 `VACUUM INTO` 出来的干净快照（8.59 GB）上完整跑了一遍 `--apply`。**这次实测推翻了
按参照库折算出的两个关键估算**，比 13.4 的参照库数据更值得作为上线依据。

#### 耗时：每次 `DROP COLUMN` 约 17~18 秒，不是「四列共 18 秒」

| 列           | 实测耗时    |
| ------------ | ----------- |
| `user_id`    | 17,320 ms   |
| `created_at` | 17,548 ms   |
| `event_id`   | 18,201 ms   |
| `run_id`     | 18,338 ms   |
| **合计**     | **约 71 s** |

13.4 里「四列共 18 s」是 1.62 GB 参照库的数字，**不能线性外推到 9.2 GB**。整表重写
耗时与表体积成正比，9.2 GB 上是 4 × 17.5 s。停机窗口必须按这个量级预留。

#### 失败点：VACUUM 报 `SQLITE_FULL`——磁盘空间是硬门槛

`DROP COLUMN` 四列全部成功提交后，`VACUUM` 直接失败：

```
Error: database or disk is full   (errcode 13)
```

根因是磁盘只剩 **7.6 GB**，而 VACUUM 需要约一整个库大小的临时空间（先写新文件、再删旧的）。
期间还观测到一个 **约 2 GB 的 `-journal` 回滚日志**（`journal_mode=DELETE` 下整表重写的产物）。

**峰值空间需求 ≈ 1.1 × 库体积**，不是文档早先写的「1.2×」那么宽松，但必须真实预留。

#### 失败后的状态是安全的（已实测确认）

这一点很重要——它决定了「失败要不要人工介入」：

| 检查项        | 失败后的值                           |
| ------------- | ------------------------------------ |
| 列数          | **11 → 7**（四列已删）               |
| `quick_check` | `ok`                                 |
| `page_count`  | 2,483,550 → **2,252,103**（−906 MB） |
| `freelist`    | 226 页（几乎没空闲页）               |

`DROP COLUMN` 本身是原子提交的，VACUUM 只是后续的「压缩空闲页」。所以**失败只意味着
「没缩容」，不意味着「数据坏了」**，库可以正常启动使用。

#### 但这也说明：对 9.2 GB 库，VACUUM 的性价比远低于预期

`DROP COLUMN` 已经顺带回收了 906 MB（重写时没复制冗余列数据），残留 freelist 只有 226 页
（约 900 KB）。也就是说 VACUUM 需要 9 GB 临时空间，却只能再回收不到 1 MB。

**结论：在这个库上，把 VACUUM 从迁移脚本里拆成可选步骤是合理的**——删列的收益（906 MB +
后续不再写冗余列）已经拿到，VACUUM 只在「确认有大量 freelist」时才值得付那 9 GB 空间成本。
上线前先用 `--dry-run` 看 `freelist` 占比：若 `< 2%`，可以跳过 VACUUM。

#### 脚本已补的两道防护

1. **前置 `quick_check`**（见 13.3）：库本身损坏时拒绝执行，避免把结构错误固化。
2. **磁盘空间预检**：`--dry-run` / `--backup-only` 与 `--apply` 都检查「可用空间 vs 1.1 × 库体积」，
   不足时 `--apply` 以退出码 5 拒绝。检查放在演练分支之前，**让人在还有时间腾空间的时候
   就知道**，而不是在停机窗口里跑到最后一步才炸。

---

## 14. 复查记录（2026-11-24 第二轮）

### 14.1 janitor 的 14 天阈值会让积压会话「今天处理不到」——必须知情的取舍

用生产库实测：`session_run_events` 行数 Top3 的会话是

| 会话             | 行数      | scope | `updated_at` | 在飞线程 |
| ---------------- | --------- | ----- | ------------ | -------- |
| 5d856efb-…26df2c | 1,105,847 | 168   | 2026-11-24   | 0        |
| 8905c1f5-…1bf30c | 298,123   | 61    | 2026-11-19   | 0        |
| 09fe8943-…f36cf5 | 279,705   | 48    | 2026-11-25   | 0        |

**三个都不满 14 天**，因此 `OPENAWORK_RETENTION_JANITOR_IDLE_DAYS=14`（默认）下
janitor 不会碰它们——那个 110 万行 / 168 scope 的会话要等静默满 14 天才回收。

这不是 bug，是「不打扰近期活跃会话」的有意设计；但它与「尽快把 468 万行压下来」的
初始目标有落差。各阈值下的候选会话数（实测）：

| 静默阈值 | 候选会话数 |
| -------- | ---------- |
| 14 天    | 23         |
| 7 天     | **219**    |
| 3 天     | 327        |
| 1 天     | 330        |

**上线建议**：若希望积压尽快收敛，把 `OPENAWORK_RETENTION_JANITOR_IDLE_DAYS` 设为 `7`
（覆盖 219 个会话，含上述积压）；保持 `14` 则收益要等约两周才体现。

### 14.2 一处实现修正：时间测量回到单调时钟

前一轮为了让脚本通过 ESLint 的 `no-undef`，把 `performance.now()` 改成了 `Date.now()`。
**这个方向是错的**——`services/agent-gateway/AGENTS.md` 明确写着「凡『测量耗时』都别用
`Date.now()`」（墙上时钟会被系统时间调整影响，且会消耗测试里 `vi.spyOn(Date,'now')` 的
mock 队列）。

正确修法是把 `performance` 补进 `eslint.config.js` 的 `**/*.mjs` globals 白名单（它是
Node 全局，不是浏览器专有），然后把脚本改回 `performance.now()`。两处都已生效，
`eslint` 与脚本运行均验证通过。

### 14.3 复查验证

| 检查                                                    | 结果                        |
| ------------------------------------------------------- | --------------------------- |
| `bun run --filter @openAwork/agent-gateway typecheck`   | 通过                        |
| `test:unit src/__tests__/session/ src/__tests__/infra/` | 123 文件 / **933 用例全过** |
| `eslint`（脚本 + eslint.config.js + session/）          | 无告警                      |
| `prettier --check`                                      | 通过                        |
| `--dry-run`（真实库）                                   | 输出正确，空间预检生效      |

### 14.4 仍未解决

- **`terminal_output` 占 1.35 GB（总 payload 45%）**：33,158 行，单行最大 912 KB，
  滚动快照语义。⑤ 的 delta 合并治不了它，需要「每 scope 只保留最新 N 条快照」的
  独立保留策略。这是当前**最大的一块未覆盖空间**。
- **`persistent-terminals.ts` / `session-terminal-registry.ts` 的大改动不属于本次工作**，
  是工作区里其他未完成的改动，未触碰。
