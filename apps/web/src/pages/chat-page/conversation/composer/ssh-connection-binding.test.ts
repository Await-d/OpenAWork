// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SSHConnectionEntry } from '@openAwork/web-client';
import { useUIStateStore } from '../../../../stores/ui/uiState.js';
import { bindSshReferenceToSession } from './ssh-connection-binding.js';

const originalFetch = globalThis.fetch;

function makeConnection(overrides: Partial<SSHConnectionEntry> = {}): SSHConnectionEntry {
  return {
    id: 'conn-1',
    name: '生产服务器',
    host: 'prod.example.com',
    port: 22,
    username: 'deploy',
    status: 'connected',
    ...overrides,
  };
}

function mockFetch() {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    requests.push({ url, ...(init ? { init } : {}) });
    return Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({}),
    } as unknown as Response);
  }) as typeof fetch;
  return requests;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  useUIStateStore.setState({
    selectedWorkspacePath: null,
    selectedSshConnectionId: null,
    fileTreeRootPath: null,
    activeSessionWorkspace: null,
  });
  vi.restoreAllMocks();
});

describe('bindSshReferenceToSession', () => {
  it('已有会话：调用 bind 并显式清空 workingDirectory，同时更新本地工作区状态', async () => {
    const requests = mockFetch();

    const result = await bindSshReferenceToSession({
      gatewayUrl: 'http://gateway.test',
      token: 'token-1',
      sessionId: 'session-1',
      connection: makeConnection(),
    });

    expect(result).toEqual({ kind: 'bound', label: '生产服务器', connected: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('http://gateway.test/ssh/connections/conn-1/bind');
    expect(requests[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      sessionId: 'session-1',
      workingDirectory: null,
    });
    expect(useUIStateStore.getState().activeSessionWorkspace).toMatchObject({
      sessionId: 'session-1',
      path: null,
      sshConnectionId: 'conn-1',
    });
    expect(useUIStateStore.getState().selectedSshConnectionId).toBe('conn-1');
  });

  it('已绑定同一连接时保留既有远端工作目录，不再传 workingDirectory: null', async () => {
    const requests = mockFetch();
    useUIStateStore.setState({
      activeSessionWorkspace: {
        sessionId: 'session-1',
        path: '/srv/app',
        sshConnectionId: 'conn-1',
        version: 1,
      },
    });

    await bindSshReferenceToSession({
      gatewayUrl: 'http://gateway.test',
      token: 'token-1',
      sessionId: 'session-1',
      connection: makeConnection(),
    });

    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ sessionId: 'session-1' });
    expect(useUIStateStore.getState().activeSessionWorkspace).toMatchObject({
      sessionId: 'session-1',
      path: '/srv/app',
      sshConnectionId: 'conn-1',
    });
  });

  it('草稿态：不发请求，记录选中连接并清空本地工作区路径', async () => {
    const requests = mockFetch();
    useUIStateStore.setState({
      selectedWorkspacePath: '/home/me/project',
      fileTreeRootPath: '/home/me/project',
      selectedSshConnectionId: 'old-conn',
    });

    const result = await bindSshReferenceToSession({
      gatewayUrl: 'http://gateway.test',
      token: 'token-1',
      sessionId: null,
      connection: makeConnection({ status: 'disconnected' }),
    });

    expect(result).toEqual({ kind: 'draft', label: '生产服务器', connected: false });
    expect(requests).toHaveLength(0);
    expect(useUIStateStore.getState().selectedSshConnectionId).toBe('conn-1');
    expect(useUIStateStore.getState().selectedWorkspacePath).toBeNull();
    expect(useUIStateStore.getState().fileTreeRootPath).toBeNull();
  });
});
