// @vitest-environment jsdom

/**
 * 记忆列表的「服务端搜索 + 分页」回归：
 *   1. 搜索防抖：连续输入只发一次请求，且带 `search`；
 *   2. 任何筛选变化都从 `offset: 0` 重新拉第一页；
 *   3. 「加载更多」按已加载条数累加 offset，追加而不是替换；
 *   4. 「加载更多」失败不得清空已加载条目；
 *   5. `total` 取服务端值（页脚「已显示 N / 共 M 条」与 `stats.total` 不是一回事）。
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const client = vi.hoisted(() => ({
  listPage: vi.fn(),
  getStats: vi.fn(),
  getSettings: vi.fn(),
  putSettings: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
  extract: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({ createMemoriesClient: () => client }));

import {
  MEMORY_PAGE_SIZE,
  MEMORY_SEARCH_DEBOUNCE_MS,
  useMemoryManagement,
} from './use-memory-management.js';

afterEach(cleanup);

function buildEntry(id: string) {
  return {
    id,
    type: 'fact',
    key: `key-${id}`,
    value: `value-${id}`,
    source: 'manual',
    confidence: 1,
    priority: 50,
    workspaceRoot: null,
    enabled: true,
    createdAt: '',
    updatedAt: '',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  client.listPage.mockResolvedValue({ memories: [], total: 0 });
  client.getStats.mockResolvedValue({
    stats: {
      total: 0,
      enabled: 0,
      disabled: 0,
      byType: {},
      bySource: { manual: 0, auto_extracted: 0, api: 0 },
    },
  });
  client.getSettings.mockResolvedValue({ settings: {} });
});

function renderMemoryManagement() {
  return renderHook(() =>
    useMemoryManagement({ gatewayUrl: 'http://gateway', token: 't', active: true }),
  );
}

describe('记忆列表 · 服务端搜索', () => {
  it('连续输入只发一次请求，且带防抖后的 search 与 offset 0', async () => {
    const { result } = renderMemoryManagement();
    await waitFor(() => expect(result.current.loadStatus).toBe('loaded'));
    expect(client.listPage).toHaveBeenCalledTimes(1);
    expect(client.listPage.mock.calls[0]?.[1]).toMatchObject({
      limit: MEMORY_PAGE_SIZE,
      offset: 0,
    });
    // 无搜索时不应带空串参数。
    expect(client.listPage.mock.calls[0]?.[1]).not.toHaveProperty('search');

    act(() => {
      result.current.setSearchQuery('构');
    });
    act(() => {
      result.current.setSearchQuery('构建');
    });
    act(() => {
      result.current.setSearchQuery('构建命令');
    });

    // 防抖窗口内一次请求都不该发。
    expect(client.listPage).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(client.listPage).toHaveBeenCalledTimes(2), {
      timeout: MEMORY_SEARCH_DEBOUNCE_MS * 4,
    });
    expect(client.listPage.mock.calls[1]?.[1]).toMatchObject({
      search: '构建命令',
      offset: 0,
      limit: MEMORY_PAGE_SIZE,
    });
  });

  it('切换类型 / 启用状态筛选都从 offset 0 重新拉第一页', async () => {
    client.listPage.mockResolvedValue({ memories: [buildEntry('a')], total: 5 });
    const { result } = renderMemoryManagement();
    await waitFor(() => expect(result.current.loadStatus).toBe('loaded'));

    // 先「加载更多」，让已加载条数 > 0，才能验证筛选变化没有沿用旧 offset。
    client.listPage.mockResolvedValueOnce({ memories: [buildEntry('b')], total: 5 });
    await act(async () => {
      await result.current.loadMore();
    });
    expect(result.current.memories).toHaveLength(2);

    client.listPage.mockResolvedValue({ memories: [buildEntry('a')], total: 1 });
    act(() => {
      result.current.setTypeFilter('preference');
    });
    await waitFor(() => expect(client.listPage).toHaveBeenCalledTimes(3));
    expect(client.listPage.mock.calls[2]?.[1]).toMatchObject({ type: 'preference', offset: 0 });

    act(() => {
      result.current.setEnabledFilter('disabled');
    });
    await waitFor(() => expect(client.listPage).toHaveBeenCalledTimes(4));
    expect(client.listPage.mock.calls[3]?.[1]).toMatchObject({
      enabled: false,
      offset: 0,
    });
  });
});

describe('记忆列表 · 分页', () => {
  it('加载更多按已加载条数累加 offset 并追加', async () => {
    client.listPage.mockResolvedValue({ memories: [buildEntry('a'), buildEntry('b')], total: 3 });
    const { result } = renderMemoryManagement();
    await waitFor(() => expect(result.current.loadStatus).toBe('loaded'));
    expect(result.current.total).toBe(3);
    expect(result.current.hasMore).toBe(true);

    client.listPage.mockResolvedValueOnce({ memories: [buildEntry('c')], total: 3 });
    await act(async () => {
      await result.current.loadMore();
    });

    expect(client.listPage.mock.calls[1]?.[1]).toMatchObject({ offset: 2 });
    expect(result.current.memories.map((entry) => entry.id)).toEqual(['a', 'b', 'c']);
    // 已加载 >= total → 不再显示「加载更多」。
    expect(result.current.hasMore).toBe(false);
  });

  it('加载更多失败时保留已加载条目，只给出就地提示', async () => {
    client.listPage.mockResolvedValue({ memories: [buildEntry('a')], total: 2 });
    const { result } = renderMemoryManagement();
    await waitFor(() => expect(result.current.loadStatus).toBe('loaded'));

    client.listPage.mockRejectedValueOnce(new Error('网络异常'));
    await act(async () => {
      await result.current.loadMore();
    });

    expect(result.current.memories.map((entry) => entry.id)).toEqual(['a']);
    expect(result.current.loadMoreError).toBe('网络异常');
    expect(result.current.loadMoreStatus).toBe('idle');
    // 列表本身仍是「已加载」：失败不能把整块降级成错误态。
    expect(result.current.loadStatus).toBe('loaded');
  });

  it('total 取服务端值，与 stats.total 相互独立', async () => {
    client.listPage.mockResolvedValue({ memories: [buildEntry('a')], total: 1 });
    client.getStats.mockResolvedValue({
      stats: {
        total: 99,
        enabled: 90,
        disabled: 9,
        byType: {},
        bySource: { manual: 99, auto_extracted: 0, api: 0 },
      },
    });

    const { result } = renderMemoryManagement();
    await waitFor(() => expect(result.current.loadStatus).toBe('loaded'));

    // 概览卡用 stats.total（全库），页脚用列表 total（带当前筛选）。
    expect(result.current.stats?.total).toBe(99);
    expect(result.current.total).toBe(1);
  });
});
