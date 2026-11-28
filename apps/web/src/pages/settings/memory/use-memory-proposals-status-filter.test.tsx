// @vitest-environment jsdom

/**
 * 提议列表筛选（待确认 ↔ 候选池）的 hook 回归：
 *   1. 切换筛选会以新状态重新请求；
 *   2. 切换前发出的请求迟到返回时**不得**覆盖新列表（stale response 丢弃）。
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryProposal } from '@openAwork/web-client';

const client = vi.hoisted(() => ({
  listProposals: vi.fn(),
  countPendingProposals: vi.fn(),
  countProposals: vi.fn(),
  decideProposal: vi.fn(),
  rollbackRevision: vi.fn(),
  listRevisions: vi.fn(),
  getLatestMaintenanceReport: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({ createMemoriesClient: () => client }));

import { PROPOSAL_PAGE_SIZE, useMemoryProposals } from './use-memory-proposals.js';

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  client.listProposals.mockResolvedValue([]);
  client.countPendingProposals.mockResolvedValue(0);
  client.countProposals.mockResolvedValue(0);
  client.getLatestMaintenanceReport.mockResolvedValue(null);
});

function buildProposal(id: string, status: MemoryProposal['status']): MemoryProposal {
  return {
    id,
    userId: 'u',
    action: 'create',
    scope: { type: 'user', id: 'u' },
    targetMemoryId: null,
    expectedRevision: null,
    payload: { key: `key-${id}`, value: `value-${id}` },
    payloadDigest: `digest-${id}`,
    reason: '',
    origin: 'auto_extract',
    confidence: 0.8,
    status,
    createdAt: '',
    expiresAt: null,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    resultMemoryId: null,
    revision: null,
  };
}

describe('提议列表筛选', () => {
  it('默认按 pending 拉取，切到 deferred 后以新状态重新请求', async () => {
    const { result } = renderHook(() =>
      useMemoryProposals({ gatewayUrl: 'http://gateway', token: 't', active: true }),
    );

    await waitFor(() => expect(result.current.listStatus).toBe('loaded'));
    expect(result.current.statusFilter).toBe('pending');
    expect(client.listProposals).toHaveBeenNthCalledWith(1, 't', {
      status: 'pending',
      limit: 50,
      offset: 0,
    });

    act(() => {
      result.current.setStatusFilter('deferred');
    });

    await waitFor(() => {
      expect(client.listProposals).toHaveBeenCalledWith('t', {
        status: 'deferred',
        limit: 50,
        offset: 0,
      });
    });
    expect(result.current.statusFilter).toBe('deferred');
  });

  it('切换前发出的 pending 请求迟到返回时被丢弃，不覆盖候选池列表', async () => {
    let resolvePending: ((value: MemoryProposal[]) => void) | undefined;
    client.listProposals.mockImplementationOnce(
      () =>
        new Promise<MemoryProposal[]>((resolve) => {
          resolvePending = resolve;
        }),
    );

    const { result } = renderHook(() =>
      useMemoryProposals({ gatewayUrl: 'http://gateway', token: 't', active: true }),
    );
    await waitFor(() => expect(client.listProposals).toHaveBeenCalledTimes(1));

    const deferredProposal = buildProposal('deferred-1', 'deferred');
    client.listProposals.mockResolvedValueOnce([deferredProposal]);
    act(() => {
      result.current.setStatusFilter('deferred');
    });
    await waitFor(() => expect(result.current.listStatus).toBe('loaded'));
    expect(result.current.proposals.map((p) => p.id)).toEqual(['deferred-1']);

    // 迟到的 pending 响应：即使晚于候选池请求返回，也不得改写列表。
    await act(async () => {
      resolvePending?.([buildProposal('pending-1', 'pending')]);
    });

    expect(result.current.proposals.map((p) => p.id)).toEqual(['deferred-1']);
  });

  it('加载更多按已加载条数累加 offset 并追加（不替换）', async () => {
    client.listProposals.mockResolvedValueOnce([buildProposal('p1', 'pending')]);
    // 待确认全量 2 条：已加载 1 条，故 hasMore 为真。
    client.countProposals.mockImplementation(async (_token: string, status: string) =>
      status === 'pending' ? 2 : 0,
    );

    const { result } = renderHook(() =>
      useMemoryProposals({ gatewayUrl: 'http://gateway', token: 't', active: true }),
    );
    await waitFor(() => expect(result.current.pendingCount).toBe(2));
    expect(result.current.hasMore).toBe(true);

    client.listProposals.mockResolvedValueOnce([buildProposal('p2', 'pending')]);
    await act(async () => {
      await result.current.loadMore();
    });

    expect(client.listProposals).toHaveBeenNthCalledWith(2, 't', {
      status: 'pending',
      limit: PROPOSAL_PAGE_SIZE,
      offset: 1,
    });
    expect(result.current.proposals.map((p) => p.id)).toEqual(['p1', 'p2']);
  });

  it('加载更多失败时保留已加载条目并给出就地提示', async () => {
    client.listProposals.mockResolvedValueOnce([buildProposal('p1', 'pending')]);
    client.countProposals.mockImplementation(async (_token: string, status: string) =>
      status === 'pending' ? 3 : 0,
    );

    const { result } = renderHook(() =>
      useMemoryProposals({ gatewayUrl: 'http://gateway', token: 't', active: true }),
    );
    await waitFor(() => expect(result.current.pendingCount).toBe(3));

    client.listProposals.mockRejectedValueOnce(new Error('网络异常'));
    await act(async () => {
      await result.current.loadMore();
    });

    expect(result.current.proposals.map((p) => p.id)).toEqual(['p1']);
    expect(result.current.loadMoreError).toBe('网络异常');
    expect(result.current.loadMoreStatus).toBe('idle');
  });
});
