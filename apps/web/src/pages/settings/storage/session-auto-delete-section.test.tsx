import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  getConfirmActionCallCount,
  resetConfirmActionResult,
  setConfirmActionResult,
} from '../../../test/mocks/shared-ui-dialogs.js';
import type {
  SessionAutoDeleteBounds,
  SessionAutoDeleteSettings,
  SessionAutoDeleteSnapshot,
  SessionAutoDeleteSweepOutcome,
} from '@openAwork/web-client';

const BOUNDS: SessionAutoDeleteBounds = {
  idleDays: { min: 1, max: 3650, default: 30 },
  maxRootsPerSweep: { min: 1, max: 10_000, default: 100 },
  maxSessionsPerSweep: { min: 1, max: 50_000, default: 500 },
  maxScannedRootsPerSweep: { min: 1, max: 50_000, default: 2000 },
  batchSize: { min: 1, max: 500, default: 20 },
  intervalHours: { min: 1, max: 720, default: 6 },
  startDelayMs: { min: 1_000, max: 86_400_000, default: 600_000 },
};

const SETTINGS: SessionAutoDeleteSettings = {
  enabled: true,
  idleDays: 30,
  dryRun: false,
  maxRootsPerSweep: 100,
  maxSessionsPerSweep: 500,
  maxScannedRootsPerSweep: 2000,
  batchSize: 20,
  intervalHours: 6,
  startDelayMs: 600_000,
};

function snapshot(patch: Partial<SessionAutoDeleteSnapshot> = {}): SessionAutoDeleteSnapshot {
  return {
    settings: SETTINGS,
    active: true,
    source: 'db',
    hardDisabled: false,
    canEdit: true,
    bounds: BOUNDS,
    ...patch,
  };
}

function outcome(
  patch: Partial<SessionAutoDeleteSweepOutcome> = {},
): SessionAutoDeleteSweepOutcome {
  return {
    running: false,
    trigger: 'manual',
    idleDays: 30,
    finishedAt: '2026-03-21T10:00:00Z',
    result: {
      dryRun: true,
      scannedRoots: 4,
      deletedRoots: 2,
      deletedSessions: 5,
      skipped: { treeNotIdle: 2 },
      exhausted: false,
      previewSessionIds: ['sess-a', 'sess-b'],
    },
    ...patch,
  };
}

const store = {
  snapshot: null as SessionAutoDeleteSnapshot | null,
  loading: false,
  error: null as string | null,
  reload: vi.fn(),
  save: vi.fn(),
  preview: vi.fn(),
  run: vi.fn(),
};

vi.mock('../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (state: { gatewayUrl: string; accessToken: string }) => unknown) =>
    selector({ gatewayUrl: 'http://127.0.0.1:3000', accessToken: 'token' }),
}));

vi.mock('../../../hooks/use-session-auto-delete.js', () => ({
  useSessionAutoDelete: () => store,
}));

const { SessionAutoDeleteSection } = await import('./session-auto-delete-section.js');

beforeEach(() => {
  store.snapshot = snapshot();
  store.loading = false;
  store.error = null;
  store.reload.mockReset();
  store.save.mockReset();
  store.preview.mockReset();
  store.run.mockReset();
  store.save.mockImplementation(async () => snapshot());
  store.preview.mockImplementation(async () => outcome());
  store.run.mockImplementation(async () =>
    outcome({ result: { ...outcome().result, dryRun: false } }),
  );
});

afterEach(() => {
  // vitest 未开 globals，@testing-library 的自动 cleanup 不会注册，必须显式调用，
  // 否则上一个用例的 DOM 会留在 document 里，查询会命中多个元素。
  cleanup();
  vi.restoreAllMocks();
});

// 本项目未接 @testing-library/jest-dom，`toBeDisabled` 既无类型也无运行时，用原生属性断言。
function buttonDisabled(name: string): boolean {
  return (screen.getByRole('button', { name }) as HTMLButtonElement).disabled;
}

describe('存储与清理 · 会话自动清理', () => {
  it('部署级硬禁用时说明页面设置不会生效', () => {
    store.snapshot = snapshot({ hardDisabled: true, active: false, source: 'none' });
    render(<SessionAutoDeleteSection />);
    expect(screen.getByText('已被部署禁用')).toBeTruthy();
    expect(screen.getByText(/OPENAWORK_DISABLE_SESSION_AUTO_DELETE/)).toBeTruthy();
    // 硬禁用下仍能预览（不删数据），但不能立即执行。
    expect(buttonDisabled('预览（不删除）')).toBe(false);
    expect(buttonDisabled('立即执行一次')).toBe(true);
  });

  it('未启用时「立即执行一次」不可点，避免用未保存草稿真删', () => {
    store.snapshot = snapshot({ active: false, source: 'none' });
    render(<SessionAutoDeleteSection />);
    expect(screen.getByText('未启用')).toBeTruthy();
    expect(buttonDisabled('立即执行一次')).toBe(true);
  });

  it('预览使用当前草稿的保留天数，而不是已保存值', async () => {
    render(<SessionAutoDeleteSection />);
    const input = screen.getByLabelText(/保留天数/) as HTMLInputElement;
    fireEvent.change(input, { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: '预览（不删除）' }));
    await waitFor(() => expect(store.preview).toHaveBeenCalledTimes(1));
    expect(store.preview.mock.calls[0]?.[0]).toMatchObject({ idleDays: 7 });
    expect(await screen.findByText(/将会删除 2 个会话树/)).toBeTruthy();
  });

  it('保存提交的是改后的草稿值', async () => {
    render(<SessionAutoDeleteSection />);
    fireEvent.change(screen.getByLabelText(/保留天数/), { target: { value: '14' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => expect(store.save).toHaveBeenCalledTimes(1));
    expect(store.save.mock.calls[0]?.[0]).toMatchObject({ idleDays: 14 });
  });

  it('未修改时保存按钮不可点（避免无意义请求）', () => {
    render(<SessionAutoDeleteSection />);
    expect(buttonDisabled('已保存')).toBe(true);
  });

  it('越界输入即时提示且禁用保存', () => {
    render(<SessionAutoDeleteSection />);
    fireEvent.change(screen.getByLabelText(/保留天数/), { target: { value: '0' } });
    expect(screen.getByText(/请输入 1–3650 之间的整数/)).toBeTruthy();
    expect(buttonDisabled('保存配置')).toBe(true);
  });

  it('仅可查看的账号没有保存与执行入口', () => {
    store.snapshot = snapshot({ canEdit: false });
    render(<SessionAutoDeleteSection />);
    expect(screen.queryByRole('button', { name: '保存配置' })).toBeNull();
    expect(screen.queryByRole('button', { name: '立即执行一次' })).toBeNull();
    expect(screen.getByText('当前账号仅可查看，请联系管理员修改。')).toBeTruthy();
  });

  it('立即执行前二次确认，取消则不调用', async () => {
    // 确认走 `confirmAction`（应用内弹窗），不再是 `window.confirm`。
    setConfirmActionResult(false);
    render(<SessionAutoDeleteSection />);
    fireEvent.click(screen.getByRole('button', { name: '立即执行一次' }));
    await waitFor(() => expect(getConfirmActionCallCount()).toBe(1));
    expect(store.run).not.toHaveBeenCalled();
    resetConfirmActionResult();
  });
});
