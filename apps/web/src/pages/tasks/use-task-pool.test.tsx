// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { TaskPoolItemView, TaskPoolPageView } from '@openAwork/web-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useTaskPool } from './use-task-pool.js';

const listMock = vi.fn();

vi.mock('@openAwork/web-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@openAwork/web-client')>();
  return {
    ...actual,
    createTaskPoolClient: () => ({ list: listMock }),
  };
});

function makeItem(overrides: Partial<TaskPoolItemView> = {}): TaskPoolItemView {
  return {
    dependsOn: [],
    id: 'h-1',
    kind: 'handoff',
    ownedPaths: [],
    parentSessionId: null,
    rawStatus: 'running',
    sessionId: null,
    status: 'running',
    title: '实现任务池',
    updatedAt: '2026-12-15T10:00:00.000Z',
    updatedAtMs: 1_797_000_000_000,
    ...overrides,
  };
}

function page(items: TaskPoolItemView[], nextCursor: string | null = null): TaskPoolPageView {
  return { counts: { dispatch: 0, handoff: items.length, subagent: 0 }, items, nextCursor };
}

beforeEach(() => {
  listMock.mockReset();
  useAuthStore.setState({
    accessToken: 'token-1',
    gatewayUrl: 'http://localhost:3000',
  });
});

afterEach(() => {
  cleanup();
});

describe('useTaskPool', () => {
  it('加载第一页并返回 items / counts / nextCursor', async () => {
    listMock.mockResolvedValue(page([makeItem()], 'cursor-2'));
    const { result } = renderHook(() => useTaskPool({}));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.items.map((item) => item.id)).toEqual(['h-1']);
    expect(result.current.nextCursor).toBe('cursor-2');
    expect(listMock).toHaveBeenCalledWith(
      'token-1',
      expect.objectContaining({ limit: 30, signal: expect.anything() }),
    );
  });

  it('筛选变化时带上 kind / status 重新请求', async () => {
    listMock.mockResolvedValue(page([makeItem()]));
    const { rerender } = renderHook(
      (filters: { kind?: 'handoff' | 'dispatch' | 'subagent'; status?: 'running' }) =>
        useTaskPool(filters),
      { initialProps: {} },
    );
    await waitFor(() => {
      expect(listMock).toHaveBeenCalledTimes(1);
    });

    listMock.mockResolvedValue(page([makeItem({ id: 'd-1', kind: 'dispatch' })]));
    rerender({ kind: 'dispatch', status: 'running' });

    await waitFor(() => {
      expect(listMock).toHaveBeenCalledWith(
        'token-1',
        expect.objectContaining({ kind: 'dispatch', status: 'running' }),
      );
    });
  });

  it('loadMore 追加去重后的下一页', async () => {
    listMock.mockResolvedValueOnce(page([makeItem()], 'cursor-2'));
    const { result } = renderHook(() => useTaskPool({}));
    await waitFor(() => {
      expect(result.current.nextCursor).toBe('cursor-2');
    });

    listMock.mockResolvedValueOnce(page([makeItem(), makeItem({ id: 'h-2' })], null));
    await act(async () => {
      result.current.loadMore();
    });

    await waitFor(() => {
      expect(result.current.items.map((item) => item.id)).toEqual(['h-1', 'h-2']);
    });
    expect(result.current.nextCursor).toBeNull();
    expect(listMock).toHaveBeenLastCalledWith(
      'token-1',
      expect.objectContaining({ cursor: 'cursor-2' }),
    );
  });

  it('请求失败展示错误文案', async () => {
    listMock.mockRejectedValue(new Error('读取任务池失败（HTTP 500）。'));
    const { result } = renderHook(() => useTaskPool({}));
    await waitFor(() => {
      expect(result.current.error).toBe('读取任务池失败（HTTP 500）。');
    });
  });
});
