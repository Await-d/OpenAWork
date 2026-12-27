/**
 * team composer 草稿缓存（按会话，进程内）
 *
 * **为什么需要它**：composer 的输入文本原本只活在本 hook 实例的 React state 里，
 * 而 `ConversationArea` / `LayerConversationDrawer` 都用 `key={sessionId}` 挂载
 * 对话视图 —— 切会话即整树重挂，`useState('')` 重新初始化，用户打了一半的需求
 * 静默消失（现场就是「点一下『回到接待』，再点回去，输入框空了」）。
 *
 * **为什么是进程内而不是 localStorage**：
 * 1. 草稿常含密钥 / 内网地址 / 未公开的方案片段，落盘会留一份没人清理的副本；
 * 2. team 会话是短生命周期实体，跨次会话恢复草稿的价值远低于「同一页面内导航往返」；
 * 3. 本项验收判据也只要求页面内往返不丢。
 * 因此**刷新即丢是有意设计**，不要当成缺陷「修」成持久化。
 *
 * **不做长度截断**：截断会静默吞掉用户输入，比省那点内存糟得多。
 * 缓存体积由 `TEAM_COMPOSER_DRAFT_MAX_SESSIONS` 兜住（按会话数，不按字符数）。
 */

/** 最多缓存多少个会话的草稿；超出后淘汰最久未写入的那个。 */
export const TEAM_COMPOSER_DRAFT_MAX_SESSIONS = 24;

/** key = 归一化后的会话 id，value = 原始输入文本（保留换行与首尾空格）。 */
const drafts = new Map<string, string>();

/** 按会话订阅草稿变化，供同一会话的多个编辑实例实时同步（TB-004）。 */
const draftListeners = new Map<string, Set<() => void>>();

function notifyDraftListeners(sessionId: string): void {
  const listeners = draftListeners.get(sessionId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    listener();
  }
}

/** 会话 id 归一化：空白 / 缺失一律视为「没有会话身份」。 */
function normalizeSessionId(sessionId: string | null | undefined): string | null {
  if (typeof sessionId !== 'string') return null;
  const trimmed = sessionId.trim();
  return trimmed ? trimmed : null;
}

/**
 * 读取某个会话的草稿。没有草稿、或会话 id 不可用时返回空串。
 */
export function readTeamComposerDraft(sessionId: string | null | undefined): string {
  const key = normalizeSessionId(sessionId);
  if (!key) return '';
  return drafts.get(key) ?? '';
}

/**
 * 写入某个会话的草稿。
 *
 * - 内容 `trim()` 后为空 ⇒ 直接删除条目：提交成功后调用方会把输入清成 `''`，
 *   借此自动回收，不需要在每条提交路径上补一次 `clearTeamComposerDraft`。
 * - 会话 id 不可用 ⇒ 什么都不做。**不能**回落到某个公共桶，否则「未指定会话」
 *   会变成所有会话共用的草稿箱。
 * - 先删后插是为了让 Map 的迭代顺序充当 LRU：重新写入的会话会被移到末尾，
 *   淘汰时从头开始，所以「刚写过的会话」不会被误删。
 */
export function writeTeamComposerDraft(sessionId: string | null | undefined, text: string): void {
  const key = normalizeSessionId(sessionId);
  if (!key) return;
  const previous = drafts.get(key) ?? '';
  const next = text.trim() ? text : '';
  if (!next) {
    drafts.delete(key);
  } else {
    drafts.delete(key);
    drafts.set(key, next);
    // 只可能在一次写入后超出 1 个，但仍用 while 兜住「上限被调小」的改动。
    while (drafts.size > TEAM_COMPOSER_DRAFT_MAX_SESSIONS) {
      const oldest = drafts.keys().next();
      if (oldest.done) break;
      const evictedKey = oldest.value;
      drafts.delete(evictedKey);
      notifyDraftListeners(evictedKey);
    }
  }
  if (previous !== next) {
    notifyDraftListeners(key);
  }
}

/** 主动丢弃某个会话的草稿（会话被删除 / 用户显式清空时可用）。 */
export function clearTeamComposerDraft(sessionId: string | null | undefined): void {
  const key = normalizeSessionId(sessionId);
  if (!key) return;
  const existed = drafts.delete(key);
  if (existed) {
    notifyDraftListeners(key);
  }
}

/**
 * 订阅某个会话的草稿变化。返回取消订阅函数。
 *
 * 不存在的会话 / 空会话 id 返回 noop；订阅者只会在内容真实变化时被通知。
 */
export function subscribeTeamComposerDraft(
  sessionId: string | null | undefined,
  listener: () => void,
): () => void {
  const key = normalizeSessionId(sessionId);
  if (!key) return () => undefined;
  let listeners = draftListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    draftListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = draftListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      draftListeners.delete(key);
    }
  };
}

/**
 * 仅供测试：清空整个缓存。
 *
 * 模块级 Map 会跨用例存活，用例之间不清就会互相污染（上一条的草稿变成下一条的初值）。
 */
export function resetTeamComposerDraftsForTest(): void {
  drafts.clear();
  draftListeners.clear();
}
