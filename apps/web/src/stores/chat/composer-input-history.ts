import { create } from 'zustand';

export const MAX_COMPOSER_INPUT_HISTORY_ENTRIES = 50;

/**
 * 跨会话的 scope 数量上限。
 *
 * `MAX_COMPOSER_INPUT_HISTORY_ENTRIES` 只约束**单个会话**（50 条），管不住
 * 「访问过的会话越来越多」：每进一个新会话就多一个键，键与其中的文本一起常驻，
 * 而唯一删键的路径是 `moveEntries` 的 pending 迁移——因此历史上没有任何淘汰。
 * 实测（合成数据）500 个会话能留下 500 个键 / 25000 条记录。
 *
 * 20 个 scope × 50 条 = 最多 1000 条常驻文本。被淘汰的会话下次进入时会重新
 * 水合（网关 `session_composer_input_history` 是唯一真相源），因此淘汰只损失
 * 「本次浏览期间的内存缓存」，不丢数据。
 */
export const MAX_COMPOSER_INPUT_HISTORY_SCOPES = 20;

const EMPTY_HISTORY: readonly string[] = [];

interface ComposerInputHistoryStore {
  readonly historyByScope: Readonly<Record<string, readonly string[]>>;
  readonly recordEntry: (scope: string, text: string) => void;
  /**
   * 以服务端结果覆盖某个 scope 的全量历史。
   *
   * 服务端是唯一真相源（每会话最多 50 条、相邻去重），水合与写入响应都走这里，
   * 保证两端的裁剪结果不会因为本地版本差异而分叉。
   */
  readonly replaceEntries: (scope: string, entries: readonly string[]) => void;
  /**
   * 把 pending（尚未有 sessionId）期间的历史迁移到真实会话 scope。
   *
   * 返回被迁移的条目，调用方据此把它们写入网关——迁移只发生在内存里的话，
   * 刷新后依然会丢。
   */
  readonly moveEntries: (sourceScope: string, targetScope: string) => readonly string[];
}

/**
 * 规范化一份历史：丢弃空白、相邻去重、只保留最新 50 条。
 *
 * 与服务端 `appendComposerInputHistory` 同一语义；客户端保留它是为了在
 * 「网关没问成」的降级路径上仍能得到一致形状，而不是把脏数据渲染进历史导航。
 */
export function normalizeComposerInputHistoryEntries(
  entries: readonly string[],
): readonly string[] {
  const normalized: string[] = [];
  for (const text of entries) {
    if (text.trim().length === 0) {
      continue;
    }
    if (normalized.at(-1) === text) {
      continue;
    }
    normalized.push(text);
  }
  return normalized.slice(-MAX_COMPOSER_INPUT_HISTORY_ENTRIES);
}

export function appendComposerInputHistoryEntry(
  entries: readonly string[],
  text: string,
): readonly string[] {
  if (text.trim().length === 0) {
    return entries;
  }

  if (entries.at(-1) === text) {
    return entries;
  }

  return [...entries, text].slice(-MAX_COMPOSER_INPUT_HISTORY_ENTRIES);
}

/**
 * 写入某个 scope 并把它的位置更新为「最近使用」，总数超预算时淘汰最久未用的。
 *
 * 枚举顺序即 recency：对象的字符串键按插入顺序枚举，因此「先删再插」把这个
 * scope 移到末尾，淘汰时从头部取。
 */
function withScopeRecency(
  historyByScope: Readonly<Record<string, readonly string[]>>,
  scope: string,
  entries: readonly string[],
): Record<string, readonly string[]> {
  const next: Record<string, readonly string[]> = {};
  for (const [key, value] of Object.entries(historyByScope)) {
    if (key !== scope) {
      next[key] = value;
    }
  }
  next[scope] = entries;

  const keys = Object.keys(next);
  const overflow = keys.length - MAX_COMPOSER_INPUT_HISTORY_SCOPES;
  if (overflow <= 0) {
    return next;
  }
  for (const key of keys.slice(0, overflow)) {
    delete next[key];
  }
  return next;
}

export const useComposerInputHistoryStore = create<ComposerInputHistoryStore>()((set) => ({
  historyByScope: {},
  recordEntry: (scope, text) =>
    set((state) => {
      if (scope.trim().length === 0) {
        return state;
      }

      const nextEntries = appendComposerInputHistoryEntry(
        state.historyByScope[scope] ?? EMPTY_HISTORY,
        text,
      );

      if (nextEntries === state.historyByScope[scope]) {
        return state;
      }

      return {
        historyByScope: withScopeRecency(state.historyByScope, scope, nextEntries),
      };
    }),
  replaceEntries: (scope, entries) =>
    set((state) => {
      if (scope.trim().length === 0) {
        return state;
      }

      const nextEntries = normalizeComposerInputHistoryEntries(entries);
      const currentEntries = state.historyByScope[scope] ?? EMPTY_HISTORY;
      // 引用稳定：水合响应与本地缓存完全一致时不要触发订阅者重渲染，
      // 否则历史浏览的 effect 会因为「数组换了但内容没变」反复空转。
      if (
        currentEntries.length === nextEntries.length &&
        currentEntries.every((entry, index) => entry === nextEntries[index])
      ) {
        return state;
      }

      return {
        historyByScope: withScopeRecency(state.historyByScope, scope, nextEntries),
      };
    }),
  moveEntries: (sourceScope, targetScope) => {
    let movedEntries: readonly string[] = EMPTY_HISTORY;
    set((state) => {
      if (
        sourceScope.trim().length === 0 ||
        targetScope.trim().length === 0 ||
        sourceScope === targetScope
      ) {
        return state;
      }

      const sourceEntries = state.historyByScope[sourceScope];
      if (!sourceEntries || sourceEntries.length === 0) {
        return state;
      }

      let mergedEntries = state.historyByScope[targetScope] ?? EMPTY_HISTORY;
      for (const entry of sourceEntries) {
        mergedEntries = appendComposerInputHistoryEntry(mergedEntries, entry);
      }

      movedEntries = [...sourceEntries];
      // 先写入 target（同时把它移到「最近使用」），再删 source：顺序反过来时
      // 淘汰可能先把 target 剔掉，迁移就白做了。
      const nextHistoryByScope = withScopeRecency(state.historyByScope, targetScope, mergedEntries);
      delete nextHistoryByScope[sourceScope];
      return { historyByScope: nextHistoryByScope };
    });
    return movedEntries;
  },
}));
