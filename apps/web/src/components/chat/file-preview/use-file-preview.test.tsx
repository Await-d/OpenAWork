// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../stores/auth/auth.js';
import { EMPTY_READ_IDENTITY, useUIStateStore } from '../../../stores/ui/uiState.js';

const notificationEventsMock = vi.hoisted(() => ({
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

vi.mock('../../../stores/notification-events.js', () => ({
  subscribeNotificationEvents: (
    subscription: NonNullable<typeof notificationEventsMock.subscriber>,
  ): (() => void) => {
    notificationEventsMock.subscriber = subscription;
    return () => {
      if (notificationEventsMock.subscriber === subscription) {
        notificationEventsMock.subscriber = null;
      }
    };
  },
}));

import { __clearBareFilenameResolutionCacheForTest } from './resolve-bare-filename.js';
import { invalidateFilePreviewCache } from './use-file-preview.js';
import { useFilePreview } from './use-file-preview.js';

const GATEWAY_URL = 'https://gw.test';
const FILE_PATH = '/workspace/demo/src/index.ts';

function resolveRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function setNavigatorOnline(value: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value,
  });
}

async function flushAsyncWork(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
  localStorage.clear();
  setNavigatorOnline(true);
  __clearBareFilenameResolutionCacheForTest();
  invalidateFilePreviewCache(FILE_PATH);
  useAuthStore.setState({
    accessToken: 'token-test',
    email: 'qa@example.com',
    gatewayUrl: GATEWAY_URL,
    refreshToken: null,
    tokenExpiresAt: null,
    webAccessEnabled: false,
    webExposeLan: false,
    webPort: 3000,
  });
  useUIStateStore.setState({
    ...useUIStateStore.getState(),
    selectedWorkspacePath: '/workspace/demo',
    fileTreeRootPath: '/workspace/demo',
    activeSessionWorkspace: null,
    readIdentity: EMPTY_READ_IDENTITY,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  setNavigatorOnline(true);
  useUIStateStore.getState().clearReadIdentity();
  __clearBareFilenameResolutionCacheForTest();
});

describe('useFilePreview', () => {
  it('失败时保留旧 snippet，并在联网恢复后自动补拉', async () => {
    vi.useFakeTimers();
    let requestCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = resolveRequestUrl(input);
        if (url.includes('/workspace/file?')) {
          requestCount += 1;
          if (requestCount === 2) {
            return new Response(JSON.stringify({ error: 'file unavailable' }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({ content: 'line1\nline2\nline3\nline4\nline5\nline6' }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
        if (url.includes('/workspace/find-by-name')) {
          return new Response(JSON.stringify({ results: [{ path: FILE_PATH }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const { result, rerender } = renderHook(
      ({ targetPath, line }: { targetPath: string; line: number | null }) =>
        useFilePreview(targetPath, line),
      {
        initialProps: { targetPath: FILE_PATH, line: 2 },
      },
    );

    await flushAsyncWork();
    expect(result.current.status).toBe('ready');

    invalidateFilePreviewCache(FILE_PATH);
    rerender({ targetPath: FILE_PATH, line: 4 });
    await flushAsyncWork();

    expect(result.current.status).toBe('error');
    if (result.current.status === 'error') {
      // 503 响应体携带 { error: 'file unavailable' }，会被 extractJsonErrorMessage
      // 提取为错误文案（优先于 HTTP 状态码兜底）。
      expect(result.current.error).toContain('file unavailable');
      expect(result.current.staleSnippet).toBeTruthy();
    }

    setNavigatorOnline(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await flushAsyncWork();

    expect(result.current.status).toBe('ready');
    if (result.current.status === 'ready') {
      expect(result.current.snippet.highlightLine).toBe(4);
    }
  });

  it('SSH 身份下读取 URL 携带 sessionId，且缓存不跨身份共享', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requestedUrls.push(resolveRequestUrl(input));
        return new Response(JSON.stringify({ content: 'line1\nline2\nline3' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    act(() => {
      useUIStateStore.getState().setReadIdentity({
        sessionId: 'sess-ssh-1',
        sshConnectionId: null,
        // 边界根未知 ⇒ 按保守判据仍下发会话身份（SSH 会话在 store 未水合
        // 窗口里丢掉身份会读到网关本机同名文件）。
        workspaceRoot: null,
        remote: true,
      });
    });

    const { result, rerender } = renderHook(
      ({ targetPath, line }: { targetPath: string; line: number | null }) =>
        useFilePreview(targetPath, line),
      {
        initialProps: { targetPath: FILE_PATH, line: 1 },
      },
    );

    await flushAsyncWork();
    expect(result.current.status).toBe('ready');
    const readUrls = (): string[] =>
      requestedUrls.filter((url) => url.includes('/workspace/file?'));
    expect(readUrls()).toHaveLength(1);
    expect(readUrls()[0]).toContain('sessionId=sess-ssh-1');

    // 同一身份下重复 hover 命中缓存，不再发请求。
    rerender({ targetPath: FILE_PATH, line: 3 });
    await flushAsyncWork();
    expect(readUrls()).toHaveLength(1);

    // 切换到另一个身份：同一路径必须重新读取（本地与远端路径可能同形）。
    act(() => {
      useUIStateStore.getState().setReadIdentity({
        sessionId: 'sess-ssh-2',
        sshConnectionId: null,
        workspaceRoot: null,
        remote: true,
      });
    });
    await flushAsyncWork();
    expect(readUrls()).toHaveLength(2);
    expect(readUrls()[1]).toContain('sessionId=sess-ssh-2');
  });

  it('会话绑定的工作区优先于全局选中值（否则本会话文件会被判越界 403）', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requestedUrls.push(decodeURIComponent(resolveRequestUrl(input)));
        return new Response(JSON.stringify({ content: 'line1\nline2\nline3' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    act(() => {
      useUIStateStore.setState({
        ...useUIStateStore.getState(),
        // 全局选中值停在另一个项目：用户在侧栏切过去后不会随会话切回，
        // 拿它收窄必然把本会话工作区内的文件判成越界。
        selectedWorkspacePath: '/workspace/other-project',
        fileTreeRootPath: '/workspace/other-project',
        activeSessionWorkspace: {
          sessionId: 'sess-bound-1',
          path: '/workspace/demo',
          sshConnectionId: null,
          version: 1,
        },
      });
      useUIStateStore.getState().setReadIdentity({
        sessionId: 'sess-bound-1',
        sshConnectionId: null,
        workspaceRoot: '/workspace/demo',
        remote: false,
      });
    });

    const { result } = renderHook(() => useFilePreview(FILE_PATH, 1));

    await flushAsyncWork();
    expect(result.current.status).toBe('ready');

    const readUrls = requestedUrls.filter((url) => url.includes('/workspace/file?'));
    expect(readUrls).toHaveLength(1);
    expect(readUrls[0]).toContain('workspaceRoot=/workspace/demo');
    expect(readUrls[0]).not.toContain('/workspace/other-project');
  });

  it('会话工作区尚未落定时回落全局选中值（不沿用上一个会话的根）', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requestedUrls.push(decodeURIComponent(resolveRequestUrl(input)));
        return new Response(JSON.stringify({ content: 'line1\nline2\nline3' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    act(() => {
      useUIStateStore.setState({
        ...useUIStateStore.getState(),
        selectedWorkspacePath: '/workspace/demo',
        fileTreeRootPath: '/workspace/demo',
        // 上一个会话的解析结果：sessionId 与当前身份不一致，必须忽略。
        activeSessionWorkspace: {
          sessionId: 'sess-previous',
          path: '/workspace/previous-project',
          sshConnectionId: null,
          version: 1,
        },
      });
      useUIStateStore.getState().setReadIdentity({
        sessionId: 'sess-bound-2',
        sshConnectionId: null,
        workspaceRoot: '/workspace/demo',
        remote: false,
      });
    });

    const { result } = renderHook(() => useFilePreview(FILE_PATH, 1));

    await flushAsyncWork();
    expect(result.current.status).toBe('ready');

    const readUrls = requestedUrls.filter((url) => url.includes('/workspace/file?'));
    expect(readUrls).toHaveLength(1);
    expect(readUrls[0]).toContain('workspaceRoot=/workspace/demo');
    expect(readUrls[0]).not.toContain('/workspace/previous-project');
  });

  it('workspace.files.changed 会失效缓存并让已打开的浮层重拉最新内容', async () => {
    let content = 'line1\nline2\nline3';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveRequestUrl(input);
      if (url.includes('/workspace/file?')) {
        return new Response(JSON.stringify({ content }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/workspace/find-by-name')) {
        return new Response(JSON.stringify({ results: [{ path: FILE_PATH }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useFilePreview(FILE_PATH, 1));
    await flushAsyncWork();
    expect(result.current.status).toBe('ready');
    if (result.current.status === 'ready') {
      expect(result.current.snippet.lines).toContain('line2');
    }

    content = 'fresh1\nfresh2\nfresh3';
    act(() => {
      notificationEventsMock.subscriber?.onWorkspaceFilesChanged?.({
        type: 'workspace.files.changed',
        reason: 'http_write',
        workspaceRoot: '/workspace/demo',
        sessionId: null,
        timestamp: Date.now(),
      });
    });
    await flushAsyncWork();

    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    if (result.current.status === 'ready') {
      expect(result.current.snippet.lines).toContain('fresh2');
    }
    const readCalls = fetchMock.mock.calls.filter(([input]) =>
      resolveRequestUrl(input).includes('/workspace/file?'),
    );
    expect(readCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('文件树浏览根不得当作读取边界（它可能停在另一个项目）', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requestedUrls.push(decodeURIComponent(resolveRequestUrl(input)));
        return new Response(JSON.stringify({ content: 'line1\nline2\nline3' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    act(() => {
      useUIStateStore.setState({
        ...useUIStateStore.getState(),
        // 会话工作区还没解析出来，全局选中也被清空——旧实现会回落到文件树根，
        // 而它正停在另一个项目上，于是本会话的文件全部被判越界（403）。
        selectedWorkspacePath: null,
        fileTreeRootPath: '/workspace/other-project',
        activeSessionWorkspace: null,
      });
      useUIStateStore.getState().setReadIdentity({
        sessionId: 'sess-bound-3',
        sshConnectionId: null,
        workspaceRoot: '/workspace/demo',
        remote: false,
      });
    });

    const { result } = renderHook(() => useFilePreview(FILE_PATH, 1));

    await flushAsyncWork();
    expect(result.current.status).toBe('ready');

    const readUrls = requestedUrls.filter((url) => url.includes('/workspace/file?'));
    expect(readUrls).toHaveLength(1);
    expect(readUrls[0]).toContain('workspaceRoot=/workspace/demo');
    expect(readUrls[0]).not.toContain('/workspace/other-project');
  });
});
