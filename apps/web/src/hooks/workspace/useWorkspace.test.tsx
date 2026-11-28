// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth/auth.js';
import { useUIStateStore } from '../../stores/ui/uiState.js';
import { useWorkspace } from './useWorkspace.js';

const SESSION_ID = 'session-1';

function resetUIStateStore(): void {
  useUIStateStore.setState({
    ...useUIStateStore.getState(),
    activeSessionWorkspace: null,
  });
}

beforeEach(() => {
  localStorage.clear();
  resetUIStateStore();
  useAuthStore.setState({
    accessToken: 'token-test',
    email: 'qa@example.com',
    gatewayUrl: 'https://gw-a.test',
    refreshToken: null,
    tokenExpiresAt: null,
    webAccessEnabled: false,
    webExposeLan: false,
    webPort: 3000,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetUIStateStore();
});

describe('useWorkspace', () => {
  it('没有激活会话时 setWorkspace 抛中文错误', async () => {
    const { result } = renderHook(() => useWorkspace(null));

    await expect(result.current.setWorkspace('/workspace/demo')).rejects.toThrow(
      '当前没有激活的会话，无法绑定工作区。',
    );
  });

  it('没有激活会话时 clearWorkspace 抛中文错误', async () => {
    const { result } = renderHook(() => useWorkspace(null));

    await expect(result.current.clearWorkspace()).rejects.toThrow(
      '当前没有激活的会话，无法清空工作区。',
    );
  });

  it('reload 失败时保留已知 workingDirectory', async () => {
    let requestCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/sessions/session-1')) {
          requestCount += 1;
          if (requestCount === 1) {
            return new Response(
              JSON.stringify({
                session: {
                  id: SESSION_ID,
                  metadata_json: JSON.stringify({ workingDirectory: '/workspace/one' }),
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ error: 'session unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const { result } = renderHook(() => useWorkspace(SESSION_ID));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/one');
    });

    act(() => {
      useAuthStore.setState((state) => ({ ...state, gatewayUrl: 'https://gw-b.test' }));
    });

    await waitFor(() => {
      expect(result.current.error).toContain('session unavailable');
    });

    expect(result.current.workingDirectory).toBe('/workspace/one');
  });

  it('切换到其他 session 时不会继续显示上一个 session 的工作区', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/sessions/session-1')) {
          return new Response(
            JSON.stringify({
              session: {
                id: 'session-1',
                metadata_json: JSON.stringify({ workingDirectory: '/workspace/one' }),
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/sessions/session-2')) {
          return new Response(JSON.stringify({ error: 'session-2 unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const { result, rerender } = renderHook(
      ({ currentSessionId }: { currentSessionId: string | null }) => useWorkspace(currentSessionId),
      {
        initialProps: {
          currentSessionId: 'session-1',
        },
      },
    );

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/one');
    });

    rerender({ currentSessionId: 'session-2' });

    await waitFor(() => {
      expect(result.current.error).toContain('session-2 unavailable');
    });

    expect(result.current.workingDirectory).toBeNull();
  });

  it('子会话会沿父链继承 workingDirectory', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-child')) {
        return new Response(
          JSON.stringify({
            session: {
              id: 'session-child',
              parentSessionId: 'session-parent',
              metadata_json: JSON.stringify({ parentSessionId: 'session-parent' }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/sessions/session-parent')) {
        return new Response(
          JSON.stringify({
            session: {
              id: 'session-parent',
              metadata_json: JSON.stringify({
                workingDirectory: '/workspace/inherited',
                sshConnectionId: 'conn-inherited',
              }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-child'));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/inherited');
    });

    expect(result.current.sshConnectionId).toBe('conn-inherited');
    expect(useUIStateStore.getState().activeSessionWorkspace).toMatchObject({
      sessionId: 'session-child',
      path: '/workspace/inherited',
    });
  });

  it('从 session metadata 解析 SSH 连接 id，本地会话回落 null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/sessions/session-remote')) {
          return new Response(
            JSON.stringify({
              session: {
                id: 'session-remote',
                metadata_json: JSON.stringify({
                  workingDirectory: '/home/await/projects/demo',
                  sshConnectionId: 'conn-1',
                }),
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/sessions/session-local')) {
          return new Response(
            JSON.stringify({
              session: {
                id: 'session-local',
                metadata_json: JSON.stringify({ workingDirectory: '/workspace/demo' }),
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const { result, rerender } = renderHook(
      ({ currentSessionId }: { currentSessionId: string | null }) => useWorkspace(currentSessionId),
      {
        initialProps: {
          currentSessionId: 'session-remote',
        },
      },
    );

    await waitFor(() => {
      expect(result.current.sshConnectionId).toBe('conn-1');
    });
    expect(result.current.workingDirectory).toBe('/home/await/projects/demo');

    rerender({ currentSessionId: 'session-local' });

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/demo');
    });
    expect(result.current.sshConnectionId).toBeNull();
  });

  it('SSH 会话切到本地工作区后 sshConnectionId 立即回落 null', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-remote/workspace')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sessions/session-remote')) {
        return new Response(
          JSON.stringify({
            session: {
              id: 'session-remote',
              metadata_json: JSON.stringify({
                workingDirectory: '/remote/repo',
                sshConnectionId: 'conn-1',
              }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-remote'));

    await waitFor(() => {
      expect(result.current.sshConnectionId).toBe('conn-1');
    });

    await act(async () => {
      await result.current.setWorkspace('/workspace/local');
    });

    // 网关 warp 到本地目录会解绑 SSH；hook 返回的身份必须与路径同源，
    // 否则「新建会话」会把远端连接 id 带到本地草稿上。
    expect(result.current.workingDirectory).toBe('/workspace/local');
    expect(result.current.sshConnectionId).toBeNull();
  });

  it('fetchFile 会读取结构化结果并带上当前 workspaceRoot', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-1')) {
        return new Response(
          JSON.stringify({
            session: {
              id: SESSION_ID,
              metadata_json: JSON.stringify({ workingDirectory: '/workspace/demo' }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/workspace/file')) {
        return new Response(
          JSON.stringify({
            content: 'export const demo = 1;',
            truncated: true,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace(SESSION_ID));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/demo');
    });

    let fileResult: Awaited<ReturnType<typeof result.current.fetchFile>> | null = null;
    await act(async () => {
      fileResult = await result.current.fetchFile('/workspace/demo/src/index.ts');
    });

    expect(fileResult).toEqual({
      content: 'export const demo = 1;',
      truncated: true,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(
        '/workspace/file?path=%2Fworkspace%2Fdemo%2Fsrc%2Findex.ts&workspaceRoot=%2Fworkspace%2Fdemo',
      ),
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer token-test',
        }),
      }),
    );
  });

  it('fetchFile 会转发当前会话的 SSH 身份（远端会话带 sessionId）', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-remote')) {
        return new Response(
          JSON.stringify({
            session: {
              id: 'session-remote',
              metadata_json: JSON.stringify({
                workingDirectory: '/home/await/projects/demo',
                sshConnectionId: 'conn-1',
              }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/workspace/file')) {
        return new Response(JSON.stringify({ content: 'remote', truncated: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-remote'));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/home/await/projects/demo');
    });

    await act(async () => {
      await result.current.fetchFile('src/app.ts');
    });

    const fileCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/workspace/file'),
    );
    expect(String(fileCall?.[0])).toContain('sessionId=session-remote');
    expect(String(fileCall?.[0])).toContain('workspaceRoot=%2Fhome%2Fawait%2Fprojects%2Fdemo');
  });

  it('fetchTree 在 SSH 会话下透传 sessionId 与 workspaceRoot', async () => {
    // 回归锁：fetchTree 曾只声明 (path, depth) 两个形参，把调用方传入的第三参
    // readOptions 静默丢弃 → 网关收到空身份、判为 local，于是用**网关本机** fs
    // 读同名路径。SSH 远端工作区下表现为「文件树显示的是网关本机目录」，且在
    // 网关为 Linux 且路径恰好存在时不报错，只是数据是错的。
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-remote')) {
        return new Response(
          JSON.stringify({
            session: {
              id: 'session-remote',
              metadata_json: JSON.stringify({
                workingDirectory: '/home/await/projects/demo',
                sshConnectionId: 'conn-1',
              }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/workspace/root')) {
        return new Response(JSON.stringify({ roots: ['/workspace/demo'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/workspace/tree')) {
        return new Response(JSON.stringify({ nodes: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-remote'));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/home/await/projects/demo');
    });

    await act(async () => {
      await result.current.fetchTree('/home/await/projects/demo', 1);
    });

    const treeCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/workspace/tree'),
    );
    const url = String(treeCall?.[0]);
    expect(url).toContain('sessionId=session-remote');
    expect(url).toContain('workspaceRoot=%2Fhome%2Fawait%2Fprojects%2Fdemo');
  });

  it('SSH 会话 warp 到本地工作区后 fetchFile 不再下发 sessionId', async () => {
    // 回归（2026-11-27 排障 #8-#50）：会话绑了 SSH、但当前浏览根已被 warp 到本地
    // 工作区（sshConnectionId 回落 null）时，旧实现仍无条件带 sessionId → 网关按
    // 远端解析 → 把本地绝对路径当远端路径去开 SFTP（远端 baseDir==='/' 时还能通过
    // 根校验），于是同一个连接上 40+ 次 /workspace/file 500。
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-remote/workspace')) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/sessions/session-remote')) {
        return new Response(
          JSON.stringify({
            session: {
              id: 'session-remote',
              metadata_json: JSON.stringify({
                workingDirectory: '/remote/repo',
                sshConnectionId: 'conn-1',
              }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/workspace/file')) {
        return new Response(JSON.stringify({ content: 'local', truncated: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-remote'));

    await waitFor(() => {
      expect(result.current.sshConnectionId).toBe('conn-1');
    });

    await act(async () => {
      await result.current.setWorkspace('/workspace/local');
    });
    expect(result.current.sshConnectionId).toBeNull();

    await act(async () => {
      await result.current.fetchFile('/workspace/local/a.ts');
    });

    const fileCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/workspace/file'),
    );
    const url = String(fileCall?.[0]);
    expect(url).toContain('workspaceRoot=%2Fworkspace%2Flocal');
    expect(url).not.toContain('sessionId=');
  });

  it('SSH 会话尚未水合（无工作区根）时仍下发 sessionId', async () => {
    // 反方向锁：判据不得收紧成「按会话一刀切」。工作区根为空时（会话刚打开、
    // store 还没水合）丢掉身份会让 SSH 会话读到**网关本机**的同名文件 ——
    // 那是静默的数据错误，比多一次明确报错严重得多。
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-remote')) {
        return new Response(
          JSON.stringify({
            session: {
              id: 'session-remote',
              metadata_json: JSON.stringify({ sshConnectionId: 'conn-1' }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/files/index-version')) {
        return new Response(JSON.stringify({ root: '' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/workspace/file')) {
        return new Response(JSON.stringify({ content: 'remote', truncated: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-remote'));

    await act(async () => {
      await result.current.fetchFile('src/app.ts');
    });

    const fileCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/workspace/file'),
    );
    expect(String(fileCall?.[0])).toContain('sessionId=session-remote');
  });

  it('fetchTree 显式传入的 readOptions 优先于会话默认值', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-1')) {
        return new Response(
          JSON.stringify({
            session: {
              id: SESSION_ID,
              metadata_json: JSON.stringify({ workingDirectory: '/workspace/demo' }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/workspace/root')) {
        return new Response(JSON.stringify({ roots: ['/workspace/demo'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/workspace/tree')) {
        return new Response(JSON.stringify({ nodes: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace(SESSION_ID));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/demo');
    });

    await act(async () => {
      await result.current.fetchTree('/tmp/explicit', 1, {
        sessionId: 'other-session',
        workspaceRoot: '/tmp/explicit',
      });
    });

    const treeCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes('/workspace/tree'),
    );
    const url = String(treeCall?.[0]);
    expect(url).toContain('sessionId=other-session');
    expect(url).toContain('workspaceRoot=%2Ftmp%2Fexplicit');
    expect(url).not.toContain('sessionId=session-1');
  });

  it('fetchWorkspaceRoots 在无可用根目录时抛中文错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/sessions/session-1')) {
          return new Response(
            JSON.stringify({
              session: {
                id: SESSION_ID,
                metadata_json: JSON.stringify({ workingDirectory: '/workspace/demo' }),
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/workspace/root')) {
          return new Response(JSON.stringify({ roots: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const { result } = renderHook(() => useWorkspace(SESSION_ID));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/demo');
    });

    await expect(result.current.fetchWorkspaceRoots()).rejects.toThrow(
      '当前账号下没有可用工作区根目录。',
    );
  });

  it('createDirectory 会调用工作区目录创建接口', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-1')) {
        return new Response(
          JSON.stringify({
            session: {
              id: SESSION_ID,
              metadata_json: JSON.stringify({ workingDirectory: '/workspace/demo' }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/workspace/directory')) {
        expect(init?.method).toBe('POST');
        expect(init?.body).toBe(JSON.stringify({ path: '/workspace/demo/feature' }));
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace(SESSION_ID));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/demo');
    });

    await act(async () => {
      await result.current.createDirectory('/workspace/demo/feature');
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gw-a.test/workspace/directory',
      expect.objectContaining({
        body: JSON.stringify({ path: '/workspace/demo/feature' }),
        headers: expect.objectContaining({
          Authorization: 'Bearer token-test',
        }),
        method: 'POST',
      }),
    );
  });

  it('未绑定的普通会话解析默认工作区根（fallbackWorkspacePath），workingDirectory 保持 null', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-unbound')) {
        return new Response(
          JSON.stringify({ session: { id: 'session-unbound', metadata_json: '{}' } }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      if (url.includes('/workspace/files/index-version')) {
        // 省略 path：网关回退到未绑定会话默认工作区并回传 root。
        expect(url).not.toContain('path=');
        expect(url).toContain('sessionId=session-unbound');
        return new Response(
          JSON.stringify({ root: '/home/user/Documents/OpenAWork', version: 3 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-unbound'));

    await waitFor(() => {
      expect(result.current.fallbackWorkspacePath).toBe('/home/user/Documents/OpenAWork');
    });

    // 未绑定语义不变：文件浏览根只是附加信息，不能改写 workingDirectory。
    expect(result.current.workingDirectory).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('未绑定的 team 会话（role_layer）不回退默认工作区', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-team')) {
        return new Response(
          JSON.stringify({
            session: { id: 'session-team', metadata_json: '{}', role_layer: 'executor' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace('session-team'));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBeNull();
    });

    expect(result.current.fallbackWorkspacePath).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('index-version'))).toBe(
      false,
    );
  });

  it('默认工作区解析失败时静默降级为 null，不写入 error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/sessions/session-unbound')) {
          return new Response(
            JSON.stringify({ session: { id: 'session-unbound', metadata_json: '{}' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/workspace/files/index-version')) {
          return new Response(JSON.stringify({ error: 'gateway unavailable' }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );

    const { result } = renderHook(() => useWorkspace('session-unbound'));

    await waitFor(() => {
      expect(useUIStateStore.getState().activeSessionWorkspace?.sessionId).toBe('session-unbound');
    });

    expect(result.current.fallbackWorkspacePath).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it('已绑定会话不请求默认工作区', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/sessions/session-1')) {
        return new Response(
          JSON.stringify({
            session: {
              id: SESSION_ID,
              metadata_json: JSON.stringify({ workingDirectory: '/workspace/demo' }),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useWorkspace(SESSION_ID));

    await waitFor(() => {
      expect(result.current.workingDirectory).toBe('/workspace/demo');
    });

    expect(result.current.fallbackWorkspacePath).toBeNull();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('index-version'))).toBe(
      false,
    );
  });
});
