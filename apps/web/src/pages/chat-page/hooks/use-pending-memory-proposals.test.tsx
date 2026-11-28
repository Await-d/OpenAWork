// @vitest-environment jsdom
/**
 * 会话内联记忆提议 hook 的取数 / 裁决语义回归。
 *
 * 三条护栏（对应实现里的三条不变量）：
 * 1. 切会话后上一会话迟到的响应必须丢弃——否则用户点「记住」时打的是别人的提议；
 * 2. 确认成功即本地移除（乐观），失败要按原位放回并给出错误；
 * 3. 缺 token / 无会话时一个请求都不发。
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryProposal } from '@openAwork/web-client';

const client = vi.hoisted(() => ({
  listProposals: vi.fn(),
  decideProposal: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({ createMemoriesClient: () => client }));

import {
  PENDING_MEMORY_PROPOSAL_LIMIT,
  usePendingMemoryProposals,
} from './use-pending-memory-proposals.js';

afterEach(cleanup);

beforeEach(() => {
  vi.clearAllMocks();
  client.listProposals.mockResolvedValue([]);
  client.decideProposal.mockResolvedValue({ ok: true });
});

function makeProposal(id: string, sourceSessionId = 'sess-a'): MemoryProposal {
  return {
    id,
    userId: 'user-1',
    action: 'create',
    scope: { type: 'user', id: 'user-1' },
    targetMemoryId: null,
    expectedRevision: null,
    payload: { type: 'preference', key: `key-${id}`, value: `value-${id}` },
    payloadDigest: `digest-${id}`,
    reason: '',
    origin: 'auto_extract',
    confidence: 0.8,
    sourceSessionId,
    status: 'pending',
    createdAt: '2026-05-31T00:00:00.000Z',
    expiresAt: null,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    resultMemoryId: null,
    revision: 1,
  };
}

describe('usePendingMemoryProposals', () => {
  it('按当前会话拉取 pending 提议', async () => {
    client.listProposals.mockResolvedValue([makeProposal('a')]);
    const { result } = renderHook(() =>
      usePendingMemoryProposals({
        gatewayUrl: 'http://gateway',
        token: 'token-a',
        sessionId: 'sess-a',
        active: true,
      }),
    );

    await act(async () => {
      await result.current.refresh();
    });

    expect(client.listProposals).toHaveBeenCalledWith('token-a', {
      status: 'pending',
      sessionId: 'sess-a',
      limit: PENDING_MEMORY_PROPOSAL_LIMIT,
    });
    expect(result.current.proposals.map((proposal) => proposal.id)).toEqual(['a']);
    expect(result.current.status).toBe('loaded');
  });

  it('切换会话后丢弃上一会话迟到的响应', async () => {
    let resolveFirst: ((value: MemoryProposal[]) => void) | undefined;
    client.listProposals.mockImplementationOnce(
      () =>
        new Promise<MemoryProposal[]>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        usePendingMemoryProposals({
          gatewayUrl: 'http://gateway',
          token: 'token-a',
          sessionId,
          active: true,
        }),
      { initialProps: { sessionId: 'sess-a' } },
    );

    await act(async () => {
      void result.current.refresh();
    });
    expect(client.listProposals).toHaveBeenCalledTimes(1);

    client.listProposals.mockResolvedValueOnce([makeProposal('b', 'sess-b')]);
    rerender({ sessionId: 'sess-b' });
    await act(async () => {
      await result.current.refresh();
    });
    // 上一会话的响应在切换之后才回来：必须整段丢弃。
    await act(async () => {
      resolveFirst?.([makeProposal('a', 'sess-a')]);
    });

    expect(result.current.proposals.map((proposal) => proposal.id)).toEqual(['b']);
  });

  it('确认成功后从本地列表移除', async () => {
    client.listProposals.mockResolvedValue([makeProposal('a'), makeProposal('b')]);
    const { result } = renderHook(() =>
      usePendingMemoryProposals({
        gatewayUrl: 'http://gateway',
        token: 'token-a',
        sessionId: 'sess-a',
        active: true,
      }),
    );
    await act(async () => {
      await result.current.refresh();
    });

    await act(async () => {
      await result.current.decide('a', 'approve');
    });

    expect(client.decideProposal).toHaveBeenCalledWith('token-a', 'a', { decision: 'approve' });
    expect(result.current.proposals.map((proposal) => proposal.id)).toEqual(['b']);
    expect(result.current.error).toBeNull();
    expect(result.current.decidingProposalId).toBeNull();
  });

  it('确认失败时按原位放回并给出错误', async () => {
    client.listProposals.mockResolvedValue([makeProposal('a'), makeProposal('b')]);
    client.decideProposal.mockRejectedValueOnce(new Error('网络不可用'));
    const { result } = renderHook(() =>
      usePendingMemoryProposals({
        gatewayUrl: 'http://gateway',
        token: 'token-a',
        sessionId: 'sess-a',
        active: true,
      }),
    );
    await act(async () => {
      await result.current.refresh();
    });

    await act(async () => {
      await result.current.decide('a', 'reject');
    });

    expect(result.current.proposals.map((proposal) => proposal.id)).toEqual(['a', 'b']);
    expect(result.current.error).toBe('网络不可用');
    expect(result.current.errorProposalId).toBe('a');
    expect(result.current.decidingProposalId).toBeNull();
  });

  it('网关返回 ok:false 也算失败（卡片回到原位）', async () => {
    client.listProposals.mockResolvedValue([makeProposal('a')]);
    client.decideProposal.mockResolvedValueOnce({ ok: false });
    const { result } = renderHook(() =>
      usePendingMemoryProposals({
        gatewayUrl: 'http://gateway',
        token: 'token-a',
        sessionId: 'sess-a',
        active: true,
      }),
    );
    await act(async () => {
      await result.current.refresh();
    });

    await act(async () => {
      await result.current.decide('a', 'approve');
    });

    expect(result.current.proposals.map((proposal) => proposal.id)).toEqual(['a']);
    expect(result.current.error).not.toBeNull();
    expect(result.current.errorProposalId).toBe('a');
  });

  it('只本地隐藏的条目不会在下次刷新时复活，也不发决策请求', async () => {
    client.listProposals.mockResolvedValue([makeProposal('a'), makeProposal('b')]);
    const { result } = renderHook(() =>
      usePendingMemoryProposals({
        gatewayUrl: 'http://gateway',
        token: 'token-a',
        sessionId: 'sess-a',
        active: true,
      }),
    );
    await act(async () => {
      await result.current.refresh();
    });

    act(() => {
      result.current.dismiss('a');
    });
    expect(result.current.proposals.map((proposal) => proposal.id)).toEqual(['b']);
    expect(client.decideProposal).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.proposals.map((proposal) => proposal.id)).toEqual(['b']);
  });

  it('缺 token 或缺会话时一个请求都不发', async () => {
    const { result } = renderHook(() =>
      usePendingMemoryProposals({
        gatewayUrl: 'http://gateway',
        token: null,
        sessionId: 'sess-a',
        active: true,
      }),
    );

    await act(async () => {
      await result.current.refresh();
    });

    expect(client.listProposals).not.toHaveBeenCalled();
    expect(result.current.proposals).toEqual([]);
  });
});
