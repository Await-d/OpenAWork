// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useUIStateStore } from '../../../stores/ui/uiState.js';
import {
  useTeamWorkspaceSuggestions,
  type UseTeamWorkspaceSuggestionsOptions,
} from './use-team-workspace-suggestions.js';

const mocks = vi.hoisted(() => ({
  createWorkspaceClient: vi.fn(),
  fetchTreeResult: vi.fn(),
  readFileResult: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  createWorkspaceClient: mocks.createWorkspaceClient,
}));

const BASE_OPTIONS: UseTeamWorkspaceSuggestionsOptions = {
  enabled: true,
  workspacePath: '/repo/demo',
  workspaceLabel: '演示工作区',
  gatewayUrl: 'https://gw.test',
  token: 'token-1',
  sessionId: 'sess-1',
};

beforeEach(() => {
  mocks.createWorkspaceClient.mockReset();
  mocks.fetchTreeResult.mockReset();
  mocks.readFileResult.mockReset();
  mocks.createWorkspaceClient.mockReturnValue({
    fetchTreeResult: mocks.fetchTreeResult,
    readFileResult: mocks.readFileResult,
  });
  useUIStateStore.setState({
    readIdentity: {
      sessionId: null,
      sshConnectionId: 'ssh-1',
      workspaceRoot: null,
      remote: true,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useTeamWorkspaceSuggestions', () => {
  it('未启用时不创建工作区客户端也不发请求', () => {
    const { result } = renderHook(() =>
      useTeamWorkspaceSuggestions({ ...BASE_OPTIONS, enabled: false }),
    );
    expect(mocks.createWorkspaceClient).not.toHaveBeenCalled();
    expect(result.current.suggestions).toEqual([]);
    expect(result.current.grounded).toBe(false);
  });

  it('读取工作区浅层树与 package.json，并携带会话 / SSH 身份', async () => {
    mocks.fetchTreeResult.mockResolvedValue({
      ok: true,
      retryable: false,
      nodes: [
        { path: '/repo/demo/package.json', name: 'package.json', type: 'file' },
        { path: '/repo/demo/src', name: 'src', type: 'directory' },
        { path: '/repo/demo/README.md', name: 'README.md', type: 'file' },
        { path: '/repo/demo/bun.lock', name: 'bun.lock', type: 'file' },
      ],
    });
    mocks.readFileResult.mockResolvedValue({
      ok: true,
      retryable: false,
      file: {
        content: JSON.stringify({
          name: 'acme-web',
          scripts: { test: 'vitest run' },
          dependencies: { react: '^19.0.0' },
          devDependencies: { vitest: '^4.0.0' },
        }),
      },
    });

    const { result } = renderHook(() => useTeamWorkspaceSuggestions(BASE_OPTIONS));

    expect(result.current.loading).toBe(true);
    expect(result.current.suggestions).toEqual([]);
    await waitFor(() => expect(result.current.grounded).toBe(true));
    expect(result.current.loading).toBe(false);
    expect(result.current.suggestions.map((item) => item.label)).toEqual([
      '补充测试',
      '梳理结构',
      '完善文档',
    ]);
    expect(result.current.suggestions[0]?.text).toContain('Vitest');
    expect(result.current.suggestions[0]?.text).toContain('bun run test');

    expect(mocks.fetchTreeResult).toHaveBeenCalledWith(
      'token-1',
      '/repo/demo',
      expect.objectContaining({
        depth: 1,
        sessionId: 'sess-1',
        sshConnectionId: 'ssh-1',
        workspaceRoot: '/repo/demo',
      }),
    );
    expect(mocks.readFileResult).toHaveBeenCalledWith(
      'token-1',
      '/repo/demo/package.json',
      expect.objectContaining({
        sessionId: 'sess-1',
        sshConnectionId: 'ssh-1',
        workspaceRoot: '/repo/demo',
      }),
    );
  });

  it('文件树读取失败时回退为空建议（由 UI 使用内置示例）', async () => {
    mocks.fetchTreeResult.mockResolvedValue({
      ok: false,
      retryable: true,
      errorMessage: '读取失败',
      status: 500,
      nodes: [],
    });

    const { result } = renderHook(() => useTeamWorkspaceSuggestions(BASE_OPTIONS));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.grounded).toBe(false);
    expect(result.current.suggestions).toEqual([]);
    expect(mocks.readFileResult).not.toHaveBeenCalled();
  });

  it('关闭后清空已有建议并中止在途请求', async () => {
    mocks.fetchTreeResult.mockResolvedValue({
      ok: true,
      retryable: false,
      nodes: [{ path: '/repo/demo/README.md', name: 'README.md', type: 'file' }],
    });
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useTeamWorkspaceSuggestions>[0]) =>
        useTeamWorkspaceSuggestions(props),
      { initialProps: BASE_OPTIONS },
    );
    await waitFor(() => expect(result.current.grounded).toBe(true));
    const signal = mocks.fetchTreeResult.mock.calls[0]?.[2]?.signal as AbortSignal | undefined;

    await act(async () => {
      rerender({ ...BASE_OPTIONS, enabled: false });
    });
    expect(result.current.suggestions).toEqual([]);
    expect(result.current.grounded).toBe(false);
    expect(signal?.aborted).toBe(true);
  });
});
