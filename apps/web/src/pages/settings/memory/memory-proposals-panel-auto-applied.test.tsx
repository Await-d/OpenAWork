// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryProposal } from '@openAwork/web-client';
import { MemoryProposalsPanel } from './memory-proposals-panel.js';
import type { MemoryProposalsPanelProps } from './memory-proposals-panel.js';
import type { MemoryMaintenanceReport } from './memory-types.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PROPOSAL: MemoryProposal = {
  id: 'proposal-1',
  userId: 'user-1',
  action: 'create',
  scope: { type: 'workspace', id: 'project-42' },
  targetMemoryId: null,
  expectedRevision: null,
  payload: { type: 'fact', key: '构建命令', value: 'bun run build' },
  payloadDigest: 'digest-1',
  reason: '对话中反复提到构建命令，建议沉淀',
  origin: 'maintenance',
  confidence: 0.82,
  status: 'pending',
  createdAt: '2026-11-01T08:00:00.000Z',
  expiresAt: '2026-12-01T08:00:00.000Z',
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  resultMemoryId: null,
  revision: null,
  relations: [],
};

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

describe('MemoryProposalsPanel 整理报告 · 自动应用条数', () => {
  it('autoApplied > 0 时渲染一行，并说明它是提案的子集', () => {
    const maintenanceReport: MemoryMaintenanceReport = {
      kind: 'daily_patrol',
      checked: 40,
      proposalsCreated: 5,
      autoApplied: 2,
    };

    render(<MemoryProposalsPanel {...createProps({ maintenanceReport })} />);

    const line = screen.getByText(/整理产出 5 条提议/);
    // 数字必须对得上报告字段：产出 5 条、其中 2 条自动生效。
    expect(line.textContent).toContain('整理产出 5 条提议');
    expect(line.textContent).toContain('其中 2 条已按「低风险整理自动应用」直接生效');
    expect(line.textContent).toContain('可在记忆历史中回滚');
    // 子集关系不能被读成「待确认 2 条」或「另外 2 条」。
    expect(line.textContent).not.toContain('另外');
    // 既有报告行仍在，未被重排。
    expect(screen.getByText('待确认 0 条')).toBeTruthy();
    expect(screen.getByText('其中重复 0')).toBeTruthy();
    expect(screen.getByText('冲突 0')).toBeTruthy();
  });

  it('autoApplied > 0 时改写「未修改任何正式记忆」的说明，避免自相矛盾', () => {
    render(
      <MemoryProposalsPanel
        {...createProps({ maintenanceReport: { proposalsCreated: 3, autoApplied: 1 } })}
      />,
    );

    expect(screen.queryByText(/未修改任何正式记忆/)).toBeNull();
    expect(screen.getByText(/除上面已自动生效的条目外/)).toBeTruthy();
  });

  it('autoApplied 为 0 时不渲染该行，也不改写说明文案', () => {
    render(
      <MemoryProposalsPanel
        {...createProps({ maintenanceReport: { proposalsCreated: 4, autoApplied: 0 } })}
      />,
    );

    expect(screen.queryByText(/自动应用」直接生效/)).toBeNull();
    expect(screen.queryByText(/整理产出/)).toBeNull();
    expect(screen.getByText(/未修改任何正式记忆/)).toBeTruthy();
  });

  it('历史报告缺少 autoApplied 字段时不渲染该行且不抛错', () => {
    // 旧报告：`autoApplied` 是后加字段，反序列化出来就是缺字段。
    const legacyReport: MemoryMaintenanceReport = { kind: 'daily_patrol', checked: 12 };

    expect(() =>
      render(
        <MemoryProposalsPanel
          {...createProps({
            proposals: [PROPOSAL],
            pendingCount: 1,
            maintenanceReport: legacyReport,
          })}
        />,
      ),
    ).not.toThrow();

    expect(screen.queryByText(/自动应用」直接生效/)).toBeNull();
    expect(screen.getByText('待确认 1 条')).toBeTruthy();
  });

  it('完全没有报告（未传 / null）时不渲染该行且不抛错', () => {
    expect(() => render(<MemoryProposalsPanel {...createProps()} />)).not.toThrow();
    expect(screen.queryByText(/自动应用」直接生效/)).toBeNull();

    cleanup();
    expect(() =>
      render(<MemoryProposalsPanel {...createProps({ maintenanceReport: null })} />),
    ).not.toThrow();
    expect(screen.queryByText(/自动应用」直接生效/)).toBeNull();
  });

  it('只有 autoApplied 而没有 proposalsCreated 时退化成自洽单句', () => {
    render(<MemoryProposalsPanel {...createProps({ maintenanceReport: { autoApplied: 3 } })} />);

    const line = screen.getByText(/本次整理有 3 条已按「低风险整理自动应用」直接生效/);
    // 没有前文（提案条数），不能留下悬空的「其中」。
    expect(line.textContent).not.toContain('其中');
  });
});
