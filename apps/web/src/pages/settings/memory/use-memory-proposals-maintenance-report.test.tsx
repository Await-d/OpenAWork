// @vitest-environment jsdom

/**
 * 整理报告（`GET /memories/maintenance-reports/latest`）在前端的取数约定：
 *   1. 报告取回后 `maintenanceReport` 有值，`kind` 收敛到已知三档；
 *   2. 报告请求失败**不影响**提议列表（列表仍 loaded），也不清空既有报告。
 */
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryMaintenanceReport as MemoryMaintenanceReportView } from '@openAwork/web-client';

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

import { useMemoryProposals } from './use-memory-proposals.js';

afterEach(cleanup);

const REPORT: MemoryMaintenanceReportView = {
  kind: 'daily_patrol',
  checked: 40,
  proposalsCreated: 5,
  expiredProposals: 1,
  autoApplied: 2,
  duplicates: 3,
  conflicts: 0,
  transient: 0,
  notes: ['已合并 2 条重复'],
};

beforeEach(() => {
  vi.clearAllMocks();
  client.listProposals.mockResolvedValue([]);
  client.countPendingProposals.mockResolvedValue(0);
  client.countProposals.mockResolvedValue(0);
  client.getLatestMaintenanceReport.mockResolvedValue(null);
});

function renderProposals() {
  return renderHook(() =>
    useMemoryProposals({ gatewayUrl: 'http://gateway', token: 't', active: true }),
  );
}

describe('整理报告取数', () => {
  it('报告取回后 maintenanceReport 有值且字段完整', async () => {
    client.getLatestMaintenanceReport.mockResolvedValue(REPORT);
    const { result } = renderProposals();

    await waitFor(() => expect(result.current.maintenanceReport).not.toBeNull());
    expect(result.current.maintenanceReport).toEqual({
      kind: 'daily_patrol',
      checked: 40,
      proposalsCreated: 5,
      expiredProposals: 1,
      autoApplied: 2,
      duplicates: 3,
      conflicts: 0,
      transient: 0,
      notes: ['已合并 2 条重复'],
    });
    // 列表与报告并行：两者都能落地，报告不阻塞列表。
    expect(result.current.listStatus).toBe('loaded');
  });

  it('未知 kind 被丢弃，不影响其余字段透传', async () => {
    client.getLatestMaintenanceReport.mockResolvedValue({ ...REPORT, kind: 'legacy_kind' });
    const { result } = renderProposals();

    await waitFor(() => expect(result.current.maintenanceReport).not.toBeNull());
    expect(result.current.maintenanceReport?.kind).toBeUndefined();
    expect(result.current.maintenanceReport?.autoApplied).toBe(2);
  });

  it('报告请求失败时列表仍 loaded，maintenanceReport 为 null', async () => {
    client.getLatestMaintenanceReport.mockRejectedValueOnce(new Error('report boom'));
    const { result } = renderProposals();

    await waitFor(() => expect(result.current.listStatus).toBe('loaded'));
    // 报告失败不能被算成列表错误（否则整页显示加载失败）。
    expect(result.current.listError).toBeNull();
    expect(result.current.countError).toBeNull();
    expect(result.current.maintenanceReport).toBeNull();
  });

  it('报告请求失败不清空上一次已取回的报告', async () => {
    client.getLatestMaintenanceReport.mockResolvedValueOnce(REPORT);
    const { result } = renderProposals();
    await waitFor(() => expect(result.current.maintenanceReport).not.toBeNull());

    client.getLatestMaintenanceReport.mockRejectedValueOnce(new Error('report boom'));
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.listStatus).toBe('loaded');
    expect(result.current.maintenanceReport?.autoApplied).toBe(2);
  });

  it('切换身份后旧报告不写回', async () => {
    let resolveReport: ((value: MemoryMaintenanceReportView | null) => void) | undefined;
    client.getLatestMaintenanceReport.mockImplementationOnce(
      () =>
        new Promise<MemoryMaintenanceReportView | null>((resolve) => {
          resolveReport = resolve;
        }),
    );
    const { result, rerender } = renderHook(
      ({ token }) => useMemoryProposals({ gatewayUrl: 'http://gateway', token, active: true }),
      { initialProps: { token: 'a' } },
    );
    await waitFor(() => expect(client.getLatestMaintenanceReport).toHaveBeenCalledWith('a'));

    rerender({ token: 'b' });
    await waitFor(() => expect(result.current.listStatus).toBe('loaded'));
    await act(async () => {
      resolveReport?.(REPORT);
    });

    expect(client.getLatestMaintenanceReport).toHaveBeenCalledWith('b');
    expect(result.current.maintenanceReport).toBeNull();
  });
});
