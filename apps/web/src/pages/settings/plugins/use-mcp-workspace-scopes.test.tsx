// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clientMocks = vi.hoisted(() => ({
  getMcpWorkspaceScopes: vi.fn(),
  putMcpWorkspaceScopes: vi.fn(),
}));

vi.mock('@openAwork/web-client', () => ({
  createSettingsClient: () => ({
    getMcpWorkspaceScopes: clientMocks.getMcpWorkspaceScopes,
    putMcpWorkspaceScopes: clientMocks.putMcpWorkspaceScopes,
  }),
}));

import { useMcpWorkspaceScopes } from './use-mcp-workspace-scopes.js';

beforeEach(() => {
  clientMocks.getMcpWorkspaceScopes.mockReset();
  clientMocks.putMcpWorkspaceScopes.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('useMcpWorkspaceScopes', () => {
  it('加载 scopes 与工作区根列表', async () => {
    clientMocks.getMcpWorkspaceScopes.mockResolvedValueOnce({
      scopes: { github: ['/workspace/alpha'] },
      workspaceRoots: ['/workspace/alpha', '/workspace/beta'],
    });

    const { result } = renderHook(() =>
      useMcpWorkspaceScopes({
        active: true,
        gatewayUrl: 'http://gateway.test',
        token: 'token-1',
      }),
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    expect(result.current.loaded).toBe(true);
    expect(result.current.scopes).toEqual({ github: ['/workspace/alpha'] });
    expect(result.current.roots).toEqual(['/workspace/alpha', '/workspace/beta']);
  });

  it('加载失败时记录错误并结束加载态', async () => {
    clientMocks.getMcpWorkspaceScopes.mockRejectedValueOnce(new Error('load boom'));

    const { result } = renderHook(() =>
      useMcpWorkspaceScopes({
        active: true,
        gatewayUrl: 'http://gateway.test',
        token: 'token-1',
      }),
    );

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBe('load boom');
    expect(result.current.scopes).toEqual({});
  });

  it('保存指定工作区时合并其它 server 的既有范围', async () => {
    clientMocks.getMcpWorkspaceScopes.mockResolvedValueOnce({
      scopes: { github: ['/workspace/alpha'] },
      workspaceRoots: ['/workspace/alpha', '/workspace/beta'],
    });
    clientMocks.putMcpWorkspaceScopes.mockImplementationOnce(
      async (_token: string, payload: { scopes: Record<string, string[]> }) => ({
        ok: true,
        scopes: payload.scopes,
        workspaceRoots: ['/workspace/alpha', '/workspace/beta'],
      }),
    );

    const { result } = renderHook(() =>
      useMcpWorkspaceScopes({
        active: true,
        gatewayUrl: 'http://gateway.test',
        token: 'token-1',
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.saveScope('lsp', ['/workspace/beta']);
    });

    expect(clientMocks.putMcpWorkspaceScopes).toHaveBeenCalledWith('token-1', {
      scopes: {
        github: ['/workspace/alpha'],
        lsp: ['/workspace/beta'],
      },
    });
    expect(result.current.scopes).toEqual({
      github: ['/workspace/alpha'],
      lsp: ['/workspace/beta'],
    });
  });

  it('保存 null 时删除该 server 的限制（恢复全局可用）', async () => {
    clientMocks.getMcpWorkspaceScopes.mockResolvedValueOnce({
      scopes: { github: ['/workspace/alpha'] },
      workspaceRoots: ['/workspace/alpha'],
    });
    clientMocks.putMcpWorkspaceScopes.mockImplementationOnce(
      async (_token: string, payload: { scopes: Record<string, string[]> }) => ({
        ok: true,
        scopes: payload.scopes,
        workspaceRoots: ['/workspace/alpha'],
      }),
    );

    const { result } = renderHook(() =>
      useMcpWorkspaceScopes({
        active: true,
        gatewayUrl: 'http://gateway.test',
        token: 'token-1',
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.saveScope('github', null);
    });

    expect(clientMocks.putMcpWorkspaceScopes).toHaveBeenCalledWith('token-1', { scopes: {} });
    expect(result.current.scopes).toEqual({});
  });

  it('保存失败时抛错给行内编辑器，不清空已有 scopes 也不点亮顶层加载错误', async () => {
    clientMocks.getMcpWorkspaceScopes.mockResolvedValueOnce({
      scopes: { github: ['/workspace/alpha'] },
      workspaceRoots: ['/workspace/alpha'],
    });
    clientMocks.putMcpWorkspaceScopes.mockRejectedValueOnce(new Error('network down'));

    const { result } = renderHook(() =>
      useMcpWorkspaceScopes({
        active: true,
        gatewayUrl: 'http://gateway.test',
        token: 'token-1',
      }),
    );
    await waitFor(() => expect(result.current.loading).toBe(false));

    let caught: unknown;
    await act(async () => {
      try {
        await result.current.saveScope('github', ['/workspace/alpha']);
      } catch (error) {
        caught = error;
      }
    });

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('network down');
    expect(result.current.error).toBeNull();
    expect(result.current.scopes).toEqual({ github: ['/workspace/alpha'] });
  });
});
