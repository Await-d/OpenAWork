/**
 * 记忆候选的「来源分层」判定（纯函数，无 IO / 无 DB）。
 *
 * 自动抽取的候选来自两类完全不同的上下文：
 *
 *   - **交互来源**：用户正在 chat / team 里打字，提议一产生就该出现在对话内联卡与
 *     「待确认」里——用户此刻就在看这个会话。
 *   - **非交互来源**：渠道群聊、定时任务、任务子会话 / 交接子会话。这些上下文里产出的
 *     候选**不是对用户当面说的**，若与交互来源同权，确认队列会被「我根本没让它记」的
 *     内容塞满。它们改落**候选池**（`status = 'deferred'`）：不进角标、不发通知、不出现在
 *     对话内联卡里，只在设置页「候选池」里等用户主动翻看。
 *
 * 判定刻意收在独立模块且保持纯函数：分层规则会随来源类型增加而变，但它不该被 DB 或
 * 会话生命周期牵着走，必须能单测覆盖（见 `__tests__/memory/memory-source-tier.test.ts`）。
 */
import type { MemoryScope } from '@openAwork/agent-core';

/**
 * 会话 metadata 里表示「非交互来源」的 `source` 取值。
 *
 * 目前实际写入的只有两个（`channels/channel-session-store.ts` 的 `'channel'` 与
 * `cron/agent-handler.ts` 的 `'cron'`），其余 `source: '...'` 是事件 / 生命周期日志，
 * 不进 `sessions.metadata_json`。
 */
const NON_INTERACTIVE_SOURCES: readonly string[] = ['channel', 'cron'];

/** 渠道式取值的公共前缀：将来若写出 `channel_run` 之类的变体也不必改这里。 */
const CHANNEL_SOURCE_PREFIX = 'channel';

function parseSessionMetadata(metadataJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    // malformed JSON：按「不确定」处理（下方返回 false），绝不让异常冒到抽取链路。
    return null;
  }
}

function readTrimmedString(metadata: Record<string, unknown>, key: string): string | null {
  const value = metadata[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function isNonInteractiveSourceValue(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    return false;
  }
  return (
    NON_INTERACTIVE_SOURCES.includes(normalized) || normalized.startsWith(CHANNEL_SOURCE_PREFIX)
  );
}

/**
 * 这次抽取是否来自**非交互来源**。任意一条成立即为真：
 *
 *  1. 解析出的提议作用域是 `channel_chat`（`memory-scope-resolver` 已经把渠道会话归到
 *     这个作用域，比 metadata 更接近事实）；
 *  2. 会话 metadata 的 `source` 是渠道式取值（`channel` / `channel*` / `cron`）；
 *  3. 会话 metadata 带 `parentSessionId`（task 子会话与交接子会话都由父会话驱动，产出不是
 *     用户当面说的）。
 *
 * **保守方向：不确定一律返回 `false`（保持 pending）**。metadata 解析失败、`source` 不是
 * 字符串、`parentSessionId` 是空串都按交互会话处理——错把用户期待的提议藏进候选池，用户
 * 会觉得「我明明看到它提到这件事，为什么没让我确认」，而多问一次只是多一次点击。
 */
export function isNonInteractiveMemorySource(input: {
  metadataJson: string;
  scope: Pick<MemoryScope, 'type'>;
}): boolean {
  if (input.scope.type === 'channel_chat') {
    return true;
  }

  const metadata = parseSessionMetadata(input.metadataJson);
  if (metadata === null) {
    return false;
  }

  if (isNonInteractiveSourceValue(metadata['source'])) {
    return true;
  }

  return readTrimmedString(metadata, 'parentSessionId') !== null;
}
