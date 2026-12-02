// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  appendComposerInputHistoryEntry,
  MAX_COMPOSER_INPUT_HISTORY_ENTRIES,
  MAX_COMPOSER_INPUT_HISTORY_SCOPES,
  normalizeComposerInputHistoryEntries,
  useComposerInputHistoryStore,
} from './composer-input-history.js';

beforeEach(() => {
  useComposerInputHistoryStore.setState((state) => ({ ...state, historyByScope: {} }));
});

describe('appendComposerInputHistoryEntry', () => {
  it('只保留最新五十条输入历史', () => {
    let entries: readonly string[] = [];

    for (let index = 1; index <= MAX_COMPOSER_INPUT_HISTORY_ENTRIES + 5; index += 1) {
      entries = appendComposerInputHistoryEntry(entries, `prompt-${index}`);
    }

    expect(entries).toHaveLength(MAX_COMPOSER_INPUT_HISTORY_ENTRIES);
    expect(entries[0]).toBe('prompt-6');
    expect(entries.at(-1)).toBe('prompt-55');
  });

  it('忽略空白输入与相邻重复输入', () => {
    let entries: readonly string[] = [];

    entries = appendComposerInputHistoryEntry(entries, '   ');
    entries = appendComposerInputHistoryEntry(entries, 'first prompt');
    entries = appendComposerInputHistoryEntry(entries, 'first prompt');

    expect(entries).toEqual(['first prompt']);
  });
});

describe('normalizeComposerInputHistoryEntries', () => {
  it('丢弃空白、相邻去重并只保留最新五十条', () => {
    const entries = normalizeComposerInputHistoryEntries(['   ', 'a', 'a', 'b', '', 'c']);

    expect(entries).toEqual(['a', 'b', 'c']);

    const many = Array.from(
      { length: MAX_COMPOSER_INPUT_HISTORY_ENTRIES + 3 },
      (_, index) => `prompt-${index + 1}`,
    );
    const trimmed = normalizeComposerInputHistoryEntries(many);
    expect(trimmed).toHaveLength(MAX_COMPOSER_INPUT_HISTORY_ENTRIES);
    expect(trimmed[0]).toBe('prompt-4');
    expect(trimmed.at(-1)).toBe(`prompt-${MAX_COMPOSER_INPUT_HISTORY_ENTRIES + 3}`);
  });
});

describe('useComposerInputHistoryStore', () => {
  it('replaceEntries 覆盖全量，且内容相同时保持引用稳定', () => {
    const store = useComposerInputHistoryStore.getState();
    store.replaceEntries('scope-a', ['旧一', '旧二']);

    expect(useComposerInputHistoryStore.getState().historyByScope['scope-a']).toEqual([
      '旧一',
      '旧二',
    ]);

    const snapshot = useComposerInputHistoryStore.getState().historyByScope;
    useComposerInputHistoryStore.getState().replaceEntries('scope-a', ['旧一', '旧二']);
    expect(useComposerInputHistoryStore.getState().historyByScope).toBe(snapshot);

    useComposerInputHistoryStore.getState().replaceEntries('scope-a', ['新一']);
    expect(useComposerInputHistoryStore.getState().historyByScope['scope-a']).toEqual(['新一']);
  });

  it('moveEntries 迁移条目并返回被迁移的文本', () => {
    useComposerInputHistoryStore.getState().replaceEntries('pending', ['首条', '次条']);

    const moved = useComposerInputHistoryStore.getState().moveEntries('pending', 'scope-session-1');

    expect(moved).toEqual(['首条', '次条']);
    expect(useComposerInputHistoryStore.getState().historyByScope).toEqual({
      'scope-session-1': ['首条', '次条'],
    });
  });

  it('moveEntries 在源 scope 为空时返回空数组且不创建目标 scope', () => {
    const moved = useComposerInputHistoryStore.getState().moveEntries('pending-missing', 'target');

    expect(moved).toEqual([]);
    expect(useComposerInputHistoryStore.getState().historyByScope).toEqual({});
  });

  /**
   * 单会话 50 条的上限管不住跨会话增长：每进一个新会话就多一个键，而唯一删键
   * 的路径是 pending 迁移。实测（合成数据）500 个会话能留下 500 个键 / 25000 条。
   */
  it('scope 总数超上限时淘汰最久未用的会话', () => {
    const store = useComposerInputHistoryStore.getState();
    const total = MAX_COMPOSER_INPUT_HISTORY_SCOPES + 3;

    for (let index = 0; index < total; index += 1) {
      store.replaceEntries(`scope-${index}`, [`prompt-${index}`]);
    }

    const scopes = Object.keys(useComposerInputHistoryStore.getState().historyByScope);
    expect(scopes).toHaveLength(MAX_COMPOSER_INPUT_HISTORY_SCOPES);
    // 最早写入的三个被淘汰，最新的保留。
    expect(scopes).not.toContain('scope-0');
    expect(scopes).not.toContain('scope-2');
    expect(scopes).toContain(`scope-${total - 1}`);
  });

  it('重新写入已有 scope 会把它移到最近使用，不会先被淘汰', () => {
    const store = useComposerInputHistoryStore.getState();

    // 填满预算，scope-0 此时是最久未用的。
    for (let index = 0; index < MAX_COMPOSER_INPUT_HISTORY_SCOPES; index += 1) {
      store.replaceEntries(`scope-${index}`, [`prompt-${index}`]);
    }

    // 重新使用 scope-0：它应当被移到末尾，随后新增的 scope 淘汰的是 scope-1。
    store.replaceEntries('scope-0', ['refreshed']);
    store.replaceEntries('scope-new', ['prompt-new']);

    const scopes = Object.keys(useComposerInputHistoryStore.getState().historyByScope);
    expect(scopes).toHaveLength(MAX_COMPOSER_INPUT_HISTORY_SCOPES);
    expect(scopes).toContain('scope-0');
    expect(scopes).toContain('scope-new');
    expect(scopes).not.toContain('scope-1');
  });

  it('recordEntry 同样参与 scope 上限', () => {
    const store = useComposerInputHistoryStore.getState();
    const total = MAX_COMPOSER_INPUT_HISTORY_SCOPES + 2;

    for (let index = 0; index < total; index += 1) {
      store.recordEntry(`typed-${index}`, `text-${index}`);
    }

    const scopes = Object.keys(useComposerInputHistoryStore.getState().historyByScope);
    expect(scopes).toHaveLength(MAX_COMPOSER_INPUT_HISTORY_SCOPES);
    expect(scopes).not.toContain('typed-0');
    expect(scopes).toContain(`typed-${total - 1}`);
  });

  it('moveEntries 的目标 scope 不会被同一次淘汰挤掉', () => {
    const store = useComposerInputHistoryStore.getState();

    // 先填满预算，pending 不在其中。
    for (let index = 0; index < MAX_COMPOSER_INPUT_HISTORY_SCOPES; index += 1) {
      store.replaceEntries(`scope-${index}`, [`prompt-${index}`]);
    }
    store.replaceEntries('pending', ['待迁移']);

    const moved = store.moveEntries('pending', 'scope-target');

    expect(moved).toEqual(['待迁移']);
    const history = useComposerInputHistoryStore.getState().historyByScope;
    // 目标必须存在：先写 target 再删 source 的顺序保证它不会被本次淘汰剔掉。
    expect(history['scope-target']).toEqual(['待迁移']);
    expect(history['pending']).toBeUndefined();
    // 迁移是「pending 消失 + target 出现」，总数因此减一；核心不变量是「不超上限」。
    expect(Object.keys(history).length).toBeLessThanOrEqual(MAX_COMPOSER_INPUT_HISTORY_SCOPES);
  });
});
