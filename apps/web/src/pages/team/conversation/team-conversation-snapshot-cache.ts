import type { RunEvent, SubagentNotice } from '@openAwork/shared';
import type {
  PendingPermissionRequest,
  PendingQuestionRequest,
  SessionActiveStream,
} from '@openAwork/web-client';
import type { ChatRenderDispatchGroup } from '../../../components/chat/message/chat-message-group-list.js';
import type { ChatMessage } from '../../../components/conversation-runtime/messages/support.js';
import type { SessionStateStatus } from '../../../components/conversation-runtime/session/session-runtime.js';

/**
 * team 对话视图的内存快照缓存（仅当前页面生命周期，不落 localStorage）。
 *
 * 用途：在团队会话 / 左侧活跃子会话之间来回切换时，先用上一次的恢复快照渲染，
 * 同时后台继续请求 `/sessions/:id/recovery` 刷新最新数据；避免每次切换都先出现
 * 骨架屏并等待网络往返。缓存只做显示优化，后台刷新失败时仍保留缓存内容。
 *
 * 预算与 chat 的 `useSessionViewCache` 同口径：条目数、消息数、字符体量、单条
 * 体量与空闲时间都设上限；超过单条上限的会话不缓存（避免一份大会话撑爆内存）。
 */
export interface TeamConversationChildSessionSnapshot {
  id: string;
  role_layer?: string | null;
  messages: ChatMessage[];
  displayName?: string | null;
  personaKey?: string | null;
}

export interface TeamConversationSnapshotCacheData {
  messages: ChatMessage[];
  subagentNotices: SubagentNotice[];
  dispatchAnchors: ChatRenderDispatchGroup[];
  childSessions: TeamConversationChildSessionSnapshot[];
  sessionStateStatus: SessionStateStatus | null;
  pendingPermissions: PendingPermissionRequest[];
  pendingQuestions: PendingQuestionRequest[];
  runEvents: RunEvent[];
  roleLayer: string | null;
  substate: string | null;
  sessionMetadata: Record<string, unknown> | null;
  resolvedParentSessionId: string | null;
  serverTotalTurnCount: number | null;
  recoveryActiveStream: SessionActiveStream | null;
  requestedTurnLimit: number;
}

export interface TeamConversationSnapshotCacheEntry extends TeamConversationSnapshotCacheData {
  timestamp: number;
  contentChars: number;
  messageCount: number;
}

const MAX_CACHE_ENTRIES = 3;
const MAX_CACHED_MESSAGE_COUNT = 4_000;
const MAX_CACHED_CONTENT_CHARS = 8_000_000;
const MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS = MAX_CACHED_CONTENT_CHARS / 2;
const MAX_CACHE_IDLE_MS = 5 * 60 * 1000;
const MAX_ESTIMATE_NODES = 100_000;

const snapshotCache = new Map<string, TeamConversationSnapshotCacheEntry>();

function makeCacheKey(scopeKey: string, sessionId: string): string {
  return `${scopeKey}\u0000${sessionId}`;
}

function pruneIdleEntries(now: number): void {
  for (const [key, entry] of snapshotCache) {
    if (now - entry.timestamp > MAX_CACHE_IDLE_MS) {
      snapshotCache.delete(key);
    }
  }
}

function estimateMessagesChars(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += message.content.length;
  }
  return total;
}

interface CharEstimate {
  chars: number;
  /** 遍历因节点上限中止时 chars 只是下界，调用方必须按超限处理。 */
  exhausted: boolean;
}

function estimateUnknownChars(roots: readonly unknown[], charBudget: number): CharEstimate {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [...roots];
  let total = 0;
  let visited = 0;
  while (stack.length > 0) {
    visited += 1;
    if (visited > MAX_ESTIMATE_NODES) return { chars: total, exhausted: true };
    const value = stack.pop();
    if (typeof value === 'string') {
      total += value.length;
      if (total > charBudget) return { chars: total, exhausted: false };
      continue;
    }
    if (value === null || typeof value !== 'object') continue;
    if (seen.has(value)) continue;
    seen.add(value);
    const children: unknown[] = Array.isArray(value)
      ? value
      : Object.values(value as Record<string, unknown>);
    for (const child of children) stack.push(child);
  }
  return { chars: total, exhausted: false };
}

function estimateSnapshotChars(data: TeamConversationSnapshotCacheData): CharEstimate {
  let messageChars = estimateMessagesChars(data.messages);
  if (messageChars > MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS) {
    return { chars: messageChars, exhausted: false };
  }
  for (const child of data.childSessions) {
    messageChars += estimateMessagesChars(child.messages);
    if (messageChars > MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS) {
      return { chars: messageChars, exhausted: false };
    }
  }
  const remainingBudget = MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS - messageChars;
  const extra = estimateUnknownChars(
    [
      data.subagentNotices,
      data.dispatchAnchors,
      data.sessionMetadata,
      data.runEvents,
      data.pendingPermissions,
      data.pendingQuestions,
      data.recoveryActiveStream,
    ],
    remainingBudget,
  );
  return { chars: messageChars + extra.chars, exhausted: extra.exhausted };
}

function countSnapshotMessages(data: TeamConversationSnapshotCacheData): number {
  let count = data.messages.length;
  for (const child of data.childSessions) {
    count += child.messages.length;
  }
  return count;
}

function exceedsCacheBudget(): boolean {
  if (snapshotCache.size > MAX_CACHE_ENTRIES) return true;
  let totalMessages = 0;
  let totalChars = 0;
  for (const entry of snapshotCache.values()) {
    totalMessages += entry.messageCount;
    totalChars += entry.contentChars;
    if (totalMessages > MAX_CACHED_MESSAGE_COUNT || totalChars > MAX_CACHED_CONTENT_CHARS) {
      return true;
    }
  }
  return false;
}

/**
 * 只读查看缓存（不消费、不改 LRU），用于在挂载首帧同步恢复 provider/model 等派生状态。
 */
export function peekTeamConversationSnapshotCache(
  scopeKey: string | null | undefined,
  sessionId: string | null | undefined,
): TeamConversationSnapshotCacheEntry | null {
  if (!scopeKey || !sessionId) return null;
  const entry = snapshotCache.get(makeCacheKey(scopeKey, sessionId));
  if (!entry) return null;
  if (Date.now() - entry.timestamp > MAX_CACHE_IDLE_MS) return null;
  return entry;
}

/**
 * 取出并消费缓存。
 *
 * 缓存是一次性快照：读出来即删除。否则恢复后的旧消息会与 `/recovery` 做并集
 * 对账，服务端已删除 / 回滚的轮次会被重新并回来，并在下次离开时再次写回缓存。
 */
export function readTeamConversationSnapshotCache(
  scopeKey: string | null | undefined,
  sessionId: string | null | undefined,
): TeamConversationSnapshotCacheEntry | null {
  if (!scopeKey || !sessionId) return null;
  const key = makeCacheKey(scopeKey, sessionId);
  const entry = snapshotCache.get(key);
  if (!entry) return null;
  snapshotCache.delete(key);
  if (Date.now() - entry.timestamp > MAX_CACHE_IDLE_MS) return null;
  return entry;
}

export function writeTeamConversationSnapshotCache(
  scopeKey: string | null | undefined,
  sessionId: string | null | undefined,
  data: TeamConversationSnapshotCacheData,
): void {
  if (!scopeKey || !sessionId) return;
  const now = Date.now();
  pruneIdleEntries(now);
  const key = makeCacheKey(scopeKey, sessionId);
  const messageCount = countSnapshotMessages(data);
  const estimate = estimateSnapshotChars(data);
  if (
    estimate.exhausted ||
    messageCount > MAX_CACHED_MESSAGE_COUNT ||
    estimate.chars > MAX_CACHED_SINGLE_ENTRY_CONTENT_CHARS
  ) {
    // 大会话不缓存：先把旧的（体量还小时存下的）条目删掉，避免继续占内存。
    snapshotCache.delete(key);
    return;
  }
  const entry: TeamConversationSnapshotCacheEntry = {
    ...data,
    timestamp: now,
    contentChars: estimate.chars,
    messageCount,
  };
  snapshotCache.delete(key);
  snapshotCache.set(key, entry);
  while (snapshotCache.size > 1 && exceedsCacheBudget()) {
    const firstKey = snapshotCache.keys().next().value;
    if (firstKey === undefined) break;
    snapshotCache.delete(firstKey);
  }
}

export function deleteTeamConversationSnapshotCache(
  scopeKey: string | null | undefined,
  sessionId: string | null | undefined,
): void {
  if (!scopeKey || !sessionId) return;
  snapshotCache.delete(makeCacheKey(scopeKey, sessionId));
}

export function __resetTeamConversationSnapshotCacheForTesting(): void {
  snapshotCache.clear();
}
