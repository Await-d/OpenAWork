// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { StorageOverview } from '@openAwork/web-client';

const client = {
  readOverview: vi.fn(),
  previewPrune: vi.fn(),
  runPrune: vi.fn(),
};

vi.mock('@openAwork/web-client', () => ({
  createStorageMaintenanceClient: () => client,
}));

vi.mock('../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (state: { gatewayUrl: string; accessToken: string }) => unknown) =>
    selector({ gatewayUrl: 'http://127.0.0.1:3000', accessToken: 'token' }),
}));

const { StorageCompactionSection } = await import('./storage-compaction-section.js');

const GIB = 1024 ** 3;

function overview(patch: Partial<StorageOverview> = {}): StorageOverview {
  return {
    databaseBytes: 10.2 * GIB,
    walBytes: 64 * 1024 ** 2,
    freeBytes: 0.35 * GIB,
    pageCount: 2_493_946,
    freelistCount: 84_711,
    tableUsage: null,
    tableUsageComputedAt: null,
    directories: [],
    ...patch,
  };
}

beforeEach(() => {
  client.readOverview.mockReset();
  client.readOverview.mockImplementation(async () => overview());
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
});

afterEach(() => {
  // vitest 未开 globals，@testing-library 的自动 cleanup 不会注册，必须显式调用。
  cleanup();
  vi.restoreAllMocks();
});

describe('存储与清理 · 空间回收', () => {
  it('把空闲页与压缩后预计体积摆出来，避免只给一个空洞的数字', async () => {
    render(<StorageCompactionSection />);

    expect(screen.getByText('空间回收（压缩数据库）')).toBeTruthy();
    expect(await screen.findByText('10.2 GB')).toBeTruthy();
    expect(screen.getByText('358 MB')).toBeTruthy();
    // 10.2 GiB − 0.35 GiB = 9.85 GiB，浮点下落到 9.8（formatBytes 保留一位小数）。
    expect(screen.getByText('约 9.8 GB')).toBeTruthy();
  });

  it('给出可直接复制的压缩命令，并在复制后回执', async () => {
    render(<StorageCompactionSection />);

    expect(await screen.findByText('bun scripts/compact-gateway-db.ts')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }));

    await waitFor(() =>
      expect(globalThis.navigator.clipboard.writeText).toHaveBeenCalledWith(
        'bun scripts/compact-gateway-db.ts',
      ),
    );
    expect(await screen.findByRole('button', { name: '已复制' })).toBeTruthy();
  });

  it('替换步骤写清楚「WAL / SHM 必须一起删」，这是替换后起不来的常见原因', async () => {
    render(<StorageCompactionSection />);

    expect(await screen.findByText('2. 停网关后替换')).toBeTruthy();
    expect(screen.getByText('rm -f openAwork.db-wal openAwork.db-shm')).toBeTruthy();
    expect(screen.getByText('mv openAwork.db openAwork.db.old')).toBeTruthy();
  });

  it('读取失败时给出错误提示，而不是显示 0 B', async () => {
    client.readOverview.mockImplementation(async () => {
      throw new Error('网络异常，读取存储占用失败。');
    });

    render(<StorageCompactionSection />);

    expect(await screen.findByText('网络异常，读取存储占用失败。')).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
  });
});
