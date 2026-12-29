// @vitest-environment jsdom
/**
 * 工作区索引版本轮询的刷新时机：**必须等版本静默（settle）再刷新**。
 *
 * Agent 运行期间几乎每轮工具调用（含只读 bash / edit / run_code 子调用）都会推进网关的
 * 索引版本。若按「变化即刷 + 固定间隔」，预览就会每 8s 整页 reload 一次、一闪一闪；
 * 这里锁住三条口径：首次读取只建基线、连续变化期间不刷新、静默后只做一次尾随刷新，
 * 外加最小间隔硬下限与卸载清理。
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WORKSPACE_INDEX_CHANGED_EVENT } from '../../../../../utils/file/file-preview.js';
import { useWorkspaceIndexRefresh } from './use-workspace-index-refresh.js';

const mocks = vi.hoisted(() => ({
  getFileIndexVersion: vi.fn(),
  createWorkspaceClient: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  HttpError: class HttpError extends Error {
    constructor(
      message: string,
      public readonly status: number,
    ) {
      super(message);
    }
  },
  createWorkspaceClient: mocks.createWorkspaceClient,
}));

vi.mock('../../../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (state: { accessToken: string; gatewayUrl: string }) => unknown) =>
    selector({ accessToken: 'token-1', gatewayUrl: 'http://gateway.test' }),
}));

/** 当前轮询应返回的版本；用例直接改它。 */
let currentVersion = 1;

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function renderRefreshHook(overrides?: {
  intervalMs?: number;
  settleMs?: number;
  minIntervalMs?: number;
  onChange?: () => void;
}) {
  const onChange = overrides?.onChange ?? vi.fn();
  const view = renderHook(() =>
    useWorkspaceIndexRefresh({
      enabled: true,
      workspacePath: '/workspace/demo',
      onChange,
      intervalMs: overrides?.intervalMs ?? 1_000,
      settleMs: overrides?.settleMs ?? 3_000,
      minIntervalMs: overrides?.minIntervalMs ?? 0,
    }),
  );
  return { onChange, view };
}

beforeEach(() => {
  vi.useFakeTimers();
  currentVersion = 1;
  mocks.getFileIndexVersion.mockReset();
  mocks.createWorkspaceClient.mockReset();
  mocks.getFileIndexVersion.mockImplementation(async () => ({
    root: '/workspace/demo',
    version: currentVersion,
  }));
  mocks.createWorkspaceClient.mockReturnValue({
    getFileIndexVersion: mocks.getFileIndexVersion,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useWorkspaceIndexRefresh', () => {
  it('首次读取只建立基线，不触发刷新', async () => {
    const { onChange } = renderRefreshHook();
    await advance(0);
    expect(mocks.getFileIndexVersion).toHaveBeenCalledTimes(1);

    currentVersion = 1;
    await advance(3_000);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('版本连续变化期间不刷新，静默期结束后只做一次尾随刷新', async () => {
    const { onChange } = renderRefreshHook();
    await advance(0);

    // t=1s / 2s / 3s 连续观测到新版本：每次都会重置静默期定时器。
    currentVersion = 2;
    await advance(1_000);
    expect(onChange).not.toHaveBeenCalled();

    currentVersion = 3;
    await advance(1_000);
    expect(onChange).not.toHaveBeenCalled();

    currentVersion = 4;
    await advance(1_000);
    expect(onChange).not.toHaveBeenCalled();

    // 最后一次变化在 t=3s，静默 3s 后（t=6s）才刷新一次。
    await advance(2_500);
    expect(onChange).not.toHaveBeenCalled();
    await advance(500);
    expect(onChange).toHaveBeenCalledTimes(1);

    // 此后版本不变：不再重复刷新。
    await advance(5_000);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('刷新时广播 WORKSPACE_INDEX_CHANGED_EVENT 且带最新版本号', async () => {
    const events: unknown[] = [];
    const listener = (event: Event): void => {
      events.push((event as CustomEvent<{ version?: number }>).detail?.version);
    };
    window.addEventListener(WORKSPACE_INDEX_CHANGED_EVENT, listener);
    try {
      const { onChange } = renderRefreshHook();
      await advance(0);
      currentVersion = 7;
      await advance(1_000);
      expect(events).toEqual([]);
      await advance(3_000);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(events).toEqual([7]);
    } finally {
      window.removeEventListener(WORKSPACE_INDEX_CHANGED_EVENT, listener);
    }
  });

  it('最小刷新间隔是硬下限：静默期到了但冷却未过仍会推迟', async () => {
    const { onChange } = renderRefreshHook({
      intervalMs: 1_000,
      settleMs: 1_000,
      minIntervalMs: 8_000,
    });
    await advance(0);

    currentVersion = 2;
    await advance(1_000); // t=1s 观测到变化
    await advance(1_000); // t=2s 静默期到 → 首次刷新
    expect(onChange).toHaveBeenCalledTimes(1);

    currentVersion = 3;
    await advance(1_000); // t=3s 观测到变化；距上次刷新（t=2s）只过 1s
    await advance(6_000); // 到 t=9s：距上次刷新 7s，仍不足 8s 下限，不得触发
    expect(onChange).toHaveBeenCalledTimes(1);
    await advance(1_000); // t=10s → 距上次刷新满 8s，触发
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('卸载会取消尚未触发的静默期刷新', async () => {
    const { onChange, view } = renderRefreshHook();
    await advance(0);

    currentVersion = 2;
    await advance(1_000);
    expect(onChange).not.toHaveBeenCalled();

    view.unmount();
    await advance(5_000);
    expect(onChange).not.toHaveBeenCalled();
  });
});
