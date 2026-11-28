// @vitest-environment jsdom

/**
 * 「整理报告」行里的数字必须自洽：
 *   - 「待确认」恒取 hook 的全量 `pendingCount`（与角标 / 页签「待确认（N）」同源），
 *     不随页签筛选变化——旧实现用当前列表的 `status === 'pending'` 计数，切到候选池
 *     页签时会变成「待确认 0 条」，与同屏页签自相矛盾；
 *   - 重复 / 冲突只统计「当前页签这份列表」，候选池页签下换措辞，不再复用「其中」。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryProposal } from '@openAwork/web-client';
import { MemoryProposalsPanel } from './memory-proposals-panel.js';
import type { MemoryProposalsPanelProps } from './memory-proposals-panel.js';

afterEach(cleanup);

function buildProposal(id: string, status: MemoryProposal['status']): MemoryProposal {
  return {
    id,
    userId: 'user-1',
    action: 'create',
    scope: { type: 'user', id: 'user-1' },
    targetMemoryId: null,
    expectedRevision: null,
    payload: { type: 'fact', key: `键-${id}`, value: `值-${id}` },
    payloadDigest: `digest-${id}`,
    reason: '整理建议',
    origin: 'maintenance',
    confidence: 0.8,
    status,
    createdAt: '2026-11-01T08:00:00.000Z',
    expiresAt: null,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
    resultMemoryId: null,
    revision: null,
    relations: [],
  };
}

function createProps(
  overrides: Partial<MemoryProposalsPanelProps> = {},
): MemoryProposalsPanelProps {
  return {
    proposals: [],
    pendingCount: 0,
    listStatus: 'loaded',
    listError: null,
    statusFilter: 'pending',
    onStatusFilterChange: vi.fn(),
    feedback: { status: 'idle', message: null },
    onClearFeedback: vi.fn(),
    onRefresh: vi.fn(async () => {}),
    decide: vi.fn(async () => ({ ok: true })),
    listRevisions: vi.fn(async () => []),
    rollback: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
}

describe('整理报告行的待确认计数', () => {
  it('切到候选池页签后「待确认」仍是全量待确认数，不再变成 0', () => {
    render(
      <MemoryProposalsPanel
        {...createProps({
          // 候选池列表里没有任何 pending 项——旧实现据此算出「待确认 0 条」。
          proposals: [buildProposal('d1', 'deferred')],
          pendingCount: 3,
          statusFilter: 'deferred',
        })}
      />,
    );

    expect(screen.getByText('待确认 3 条')).toBeTruthy();
    // 与页签上的计数同源，而不是与当前列表同源。
    expect(screen.getByText('待确认（3）')).toBeTruthy();
    expect(screen.queryByText('待确认 0 条')).toBeNull();
  });

  it('候选池页签下重复 / 冲突按页签换措辞，不再用「其中」', () => {
    render(
      <MemoryProposalsPanel
        {...createProps({
          proposals: [buildProposal('d1', 'deferred')],
          pendingCount: 3,
          statusFilter: 'deferred',
        })}
      />,
    );

    expect(screen.getByText('候选池重复 0')).toBeTruthy();
    expect(screen.getByText('候选池冲突 0')).toBeTruthy();
    expect(screen.queryByText(/其中重复/)).toBeNull();
  });

  it('待确认页签下仍是同一份全量计数，措辞保持「其中重复 / 冲突」', () => {
    render(
      <MemoryProposalsPanel
        {...createProps({
          proposals: [buildProposal('p1', 'pending')],
          // 全量待确认可能多于当前已加载的一页，两者不可互相替代。
          pendingCount: 5,
        })}
      />,
    );

    expect(screen.getByText('待确认 5 条')).toBeTruthy();
    expect(screen.getByText('待确认（5）')).toBeTruthy();
    expect(screen.getByText('其中重复 0')).toBeTruthy();
    expect(screen.getByText('冲突 0')).toBeTruthy();
  });
});
