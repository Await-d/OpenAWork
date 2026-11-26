import type { ChatRenderDispatchGroup } from '../../chat/message/chat-message-group-list.js';

/**
 * 从**原始消息行**收集派工锚点群组。
 *
 * 为什么不复用 `ChatMessage`：前端的 `ChatMessage.role` 只有 `'user' | 'assistant'`
 * 且没有 `metadata`——synthetic 消息在归一化阶段就被分流了（子代理通知走
 * `collectSubagentNotices`）。锚点与通知是同一条通道上的兄弟，因此同样直接从
 * 原始行提取，并共用 `metadata.source` 判别。
 *
 * 锚点是网关建单成功后注入的 `role: 'synthetic'` 消息，`metadata` 形如
 * `{ source: 'dispatch', dispatchId, itemCount }`。它**不携带状态**——卡片显示的进度
 * 由 `DispatchAnchorCard` 按 `dispatchId` 轮询获取（同一 dispatch 恒有 1 条锚点）。
 *
 * 与子代理通知的分流靠 `source`：`'dispatch'` **刻意不在** `SyntheticNoticeSource`
 * （`'subagent' | 'cron'`）白名单内，因此 `parseSyntheticNotice` 不会认领这条消息，
 * 同一条消息不会被渲染两次。若将来有人把 `'dispatch'` 加进那个枚举，这里与通知
 * 收集器就会同时命中。
 */
export function collectDispatchAnchorGroups(rawMessages: unknown): ChatRenderDispatchGroup[] {
  if (!Array.isArray(rawMessages)) {
    return [];
  }

  const groups: ChatRenderDispatchGroup[] = [];
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    if (record['role'] !== 'synthetic') continue;

    const rawMetadata = record['metadata'];
    if (!rawMetadata || typeof rawMetadata !== 'object') continue;
    const metadata = rawMetadata as Record<string, unknown>;
    if (metadata['source'] !== 'dispatch') continue;

    const dispatchId = metadata['dispatchId'];
    if (typeof dispatchId !== 'string' || dispatchId.length === 0) continue;

    const rawCount = metadata['itemCount'];
    const itemCount = typeof rawCount === 'number' && Number.isFinite(rawCount) ? rawCount : 1;

    groups.push({
      kind: 'dispatch-card',
      createdAt: toMillis(record['createdAt']),
      // 与后端锚点消息 id 同源（`dispatch:<id>`），保证虚拟化的 group key 稳定。
      key: `dispatch:${dispatchId}`,
      dispatchId,
      itemCount,
    });
  }

  return groups;
}

/**
 * 时间戳归一：数字直通，字符串按服务端时间解析。
 *
 * 必须归一后再比较——数字与字符串直接比较会静默错序（`'1000' < 2000` 为真，
 * 但 `'2026-01-01' < 2000` 也是真，两者语义完全不同）。与
 * `subagent-notice-groups` 的 `toTimestamp`、`chat-message-group-list` 的
 * `readGroupTimestamp` 保持同一口径；畸形值回落 0（确定性优先，避免每次快照
 * 重算把锚点挪到列表末尾）。
 */
function toMillis(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  if (typeof raw !== 'string') return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}
