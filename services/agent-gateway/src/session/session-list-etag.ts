/**
 * 会话列表的条件请求（ETag / `If-None-Match`）。
 *
 * 目标：侧栏以 `limit=100` 每 30s 轮询 `GET /sessions`，而该端点的成本几乎全在
 * 「读 100 行 + 逐会话运行时对账 + 文件变更摘要 + 序列化」。绝大多数轮询的结果与上一次
 * 完全一致，却每次都要重跑一遍。给它一个 ETag，让未变化时能直接 304。
 *
 * 版本号来源是 `gateway_revisions`（由 `infra/db.ts` 的 `sessions` 触发器维护），
 * 不是 `MAX(updated_at)`：后者是秒级精度，同一秒内对同一条会话的两次修改会让它保持不变
 * ——那会让 ETag 永久漏掉第二次修改（典型：一轮里 `running → paused` 连续切换）。
 * 触发器维护的是单调递增计数，`INSERT` / `UPDATE` / `DELETE` 都精确加一。
 *
 * ETag 里带用户维度哈希，避免「A 用户的 ETag 恰好等于 B 用户的」这类跨用户误命中。
 * 这里只哈希 `userId`（不外泄 id 原文）。
 */

import { createHash } from 'node:crypto';
import { sqliteGet } from '../infra/db.js';

/** `gateway_revisions` 中会话列表对应的行名。 */
const SESSION_LIST_REVISION_KEY = 'sessions';

/**
 * 读取当前会话列表版本号。
 *
 * 单行主键点查，成本与一次普通点查同级；未迁移过的老库（或触发器尚未建成）返回 0，
 * 此时 ETag 恒为 `r0`，304 是否命中只取决于「从未发生过任何写入」——安全退化。
 */
export function readSessionListRevision(): number {
  const row = sqliteGet<{ revision: number }>(
    'SELECT revision FROM gateway_revisions WHERE name = ?',
    [SESSION_LIST_REVISION_KEY],
  );
  const revision = row?.revision;
  return typeof revision === 'number' && Number.isFinite(revision) ? revision : 0;
}

/** 构造会话列表 ETag（强校验，形如 `"sessions-<userScope>-r<revision>"`）。 */
export function buildSessionListEtag(input: { revision: number; userId: string }): string {
  const userScope = createHash('sha256').update(input.userId).digest('hex').slice(0, 16);
  return `"sessions-${userScope}-r${input.revision}"`;
}

/**
 * 判定 `If-None-Match` 是否命中给定 ETag。
 *
 * 实现已下沉到 `infra/http-etag.ts`（工作区文件预览共用同一份比较规则）。这里保留
 * re-export 是为了不动既有调用方与测试：`routes/sessions.ts` 与
 * `__tests__/session/session-list-etag.test.ts` 都从这里导入。
 *
 * 语义上有一处**行为修正**（对会话列表无影响）：旧实现靠拼 `W/${expected}` 兼容
 * 客户端降级的弱标签，遇到本身就是弱标签的 ETag 会拼成 `W/W/"..."` 而永不命中。
 * 新实现两侧都归一化，强 / 弱标签都能正确匹配。
 */
export { matchesIfNoneMatch } from '../infra/http-etag.js';
