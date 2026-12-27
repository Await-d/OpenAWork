// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import { EMPTY_READ_IDENTITY, useUIStateStore } from '../../stores/ui/uiState.js';

const mocks = vi.hoisted(() => ({
  getFileStat: vi.fn(),
  subscriber: null as null | {
    onWorkspaceFilesChanged?: (event: {
      type: 'workspace.files.changed';
      reason: 'tool_write' | 'http_write' | 'git_write';
      workspaceRoot: string;
      sessionId: string | null;
      timestamp: number;
    }) => void;
  },
}));

vi.mock('@openAwork/web-client', () => {
  class HttpError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.name = 'HttpError';
      this.status = status;
    }
  }
  return {
    HttpError,
    createWorkspaceClient: () => ({ getFileStat: mocks.getFileStat }),
  };
});

vi.mock('../../stores/notification-events.js', () => ({
  subscribeNotificationEvents: (
    subscription: NonNullable<typeof mocks.subscriber>,
  ): (() => void) => {
    mocks.subscriber = subscription;
    return () => {
      if (mocks.subscriber === subscription) {
        mocks.subscriber = null;
      }
    };
  },
}));

import {
  useWorkspaceFileRevalidation,
  type WorkspaceFileRevalidationOutcome,
} from './use-workspace-file-revalidation.js';

const WORKSPACE_ROOT = '/workspace/demo';
const FILE_PATH = '/workspace/demo/src/app.ts';

function makeStat(etag: string, size = 10, mtimeMs = 1_700_000_000_000) {
  return {
    path: FILE_PATH,
    exists: true,
    isFile: true,
    size,
    mtimeMs,
    etag,
  };
}

async function flushAsyncWork(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function emitWorkspaceChanged(workspaceRoot: string): void {
  mocks.subscriber?.onWorkspaceFilesChanged?.({
    type: 'workspace.files.changed',
    reason: 'http_write',
    workspaceRoot,
    sessionId: null,
    timestamp: Date.now(),
  });
}

beforeEach(() => {
  mocks.getFileStat.mockReset();
  mocks.subscriber = null;
  useAuthStore.setState({
    accessToken: 'token-test',
    email: 'qa@example.com',
    gatewayUrl: 'https://gw.test',
    refreshToken: null,
    tokenExpiresAt: null,
    webAccessEnabled: false,
    webExposeLan: false,
    webPort: 3000,
  });
  useUIStateStore.setState((state) => ({
    ...state,
    readIdentity: EMPTY_READ_IDENTITY,
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('useWorkspaceFileRevalidation', () => {
  it('首次建立基线，之后只有 etag 变化才触发 changed', async () => {
    vi.useFakeTimers();
    mocks.getFileStat.mockResolvedValue(makeStat('W/"f-10-1"'));
    const onOutcome = vi.fn<(outcome: WorkspaceFileRevalidationOutcome) => void>();

    const { rerender } = renderHook(
      ({ etag }: { etag?: string }) =>
        useWorkspaceFileRevalidation({
          enabled: true,
          path: FILE_PATH,
          ...(etag !== undefined ? { etag } : {}),
          workspaceRoot: WORKSPACE_ROOT,
          onOutcome,
        }),
      { initialProps: { etag: undefined as string | undefined } },
    );

    await flushAsyncWork();
    expect(onOutcome).toHaveBeenCalledTimes(1);
    expect(onOutcome).toHaveBeenLastCalledWith({
      kind: 'baseline',
      path: FILE_PATH,
      stat: expect.objectContaining({ etag: 'W/"f-10-1"' }),
    });

    rerender({ etag: 'W/"f-10-1"' });
    await flushAsyncWork();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(2);
    expect(onOutcome).toHaveBeenCalledTimes(1);

    mocks.getFileStat.mockResolvedValue(makeStat('W/"f-12-2"', 12, 1_700_000_002_000));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await flushAsyncWork();

    expect(onOutcome).toHaveBeenCalledTimes(2);
    expect(onOutcome).toHaveBeenLastCalledWith({
      kind: 'changed',
      path: FILE_PATH,
      stat: expect.objectContaining({ etag: 'W/"f-12-2"' }),
    });
  });

  it('workspace.files.changed 300ms 合并、忽略其它工作区并触发 onWorkspaceChanged', async () => {
    vi.useFakeTimers();
    mocks.getFileStat.mockResolvedValue(makeStat('W/"f-10-1"'));
    const onOutcome = vi.fn();
    const onWorkspaceChanged = vi.fn();

    renderHook(() =>
      useWorkspaceFileRevalidation({
        enabled: true,
        path: FILE_PATH,
        etag: 'W/"f-10-1"',
        workspaceRoot: WORKSPACE_ROOT,
        onOutcome,
        onWorkspaceChanged,
      }),
    );

    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(1);
    mocks.getFileStat.mockClear();
    onOutcome.mockClear();
    onWorkspaceChanged.mockClear();

    act(() => {
      emitWorkspaceChanged('/workspace/other');
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).not.toHaveBeenCalled();
    expect(onWorkspaceChanged).not.toHaveBeenCalled();

    mocks.getFileStat.mockResolvedValue(makeStat('W/"f-20-3"', 20, 1_700_000_005_000));
    act(() => {
      emitWorkspaceChanged(WORKSPACE_ROOT);
      emitWorkspaceChanged(WORKSPACE_ROOT);
      emitWorkspaceChanged(WORKSPACE_ROOT);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(299);
    });
    expect(onWorkspaceChanged).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await flushAsyncWork();

    expect(onWorkspaceChanged).toHaveBeenCalledTimes(1);
    expect(mocks.getFileStat).toHaveBeenCalledTimes(1);
    expect(onOutcome).toHaveBeenCalledWith({
      kind: 'changed',
      path: FILE_PATH,
      stat: expect.objectContaining({ etag: 'W/"f-20-3"' }),
    });
  });

  it('页面隐藏时暂停轮询，恢复可见 / 聚焦 / 联网时立即校验', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    mocks.getFileStat.mockResolvedValue(makeStat('W/"f-10-1"'));

    renderHook(() =>
      useWorkspaceFileRevalidation({
        enabled: true,
        path: FILE_PATH,
        etag: 'W/"f-10-1"',
        workspaceRoot: WORKSPACE_ROOT,
        onOutcome: vi.fn(),
      }),
    );
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(1);
    mocks.getFileStat.mockClear();

    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(mocks.getFileStat).not.toHaveBeenCalled();

    visibility = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(1);

    mocks.getFileStat.mockClear();
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(1);

    mocks.getFileStat.mockClear();
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(1);
  });

  it('404 判定为 missing，网络错误按指数退避且不超过上限', async () => {
    vi.useFakeTimers();
    const onOutcome = vi.fn();
    mocks.getFileStat.mockRejectedValueOnce(Object.assign(new Error('not found'), { status: 404 }));

    const { rerender } = renderHook(
      ({ etag }: { etag?: string }) =>
        useWorkspaceFileRevalidation({
          enabled: true,
          path: FILE_PATH,
          ...(etag !== undefined ? { etag } : {}),
          workspaceRoot: WORKSPACE_ROOT,
          onOutcome,
        }),
      { initialProps: { etag: 'W/"f-10-1"' as string | undefined } },
    );

    await flushAsyncWork();
    expect(onOutcome).toHaveBeenCalledWith({ kind: 'missing', path: FILE_PATH });

    // 缺失后仍按正常间隔轮询；文件重现时由调用方按基线处理。
    mocks.getFileStat.mockResolvedValueOnce(makeStat('W/"f-10-1"'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(2);

    // 连续失败：第一次失败后退避到 4s，第二次到 8s。
    onOutcome.mockClear();
    mocks.getFileStat.mockRejectedValue(new Error('network down'));
    rerender({ etag: 'W/"f-10-2"' });
    await flushAsyncWork();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushAsyncWork();
    const callsAfterFailure = mocks.getFileStat.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_999);
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(callsAfterFailure);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(callsAfterFailure + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_999);
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(callsAfterFailure + 1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    await flushAsyncWork();
    expect(mocks.getFileStat).toHaveBeenCalledTimes(callsAfterFailure + 2);
    expect(onOutcome).not.toHaveBeenCalled();
  });
});
