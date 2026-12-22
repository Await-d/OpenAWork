// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionHostDialog } from './session-host-dialog.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    json: async () => payload,
    ok: status >= 200 && status < 300,
    status,
  } as unknown as Response;
}

const HOSTS = [
  {
    id: 'local',
    kind: 'local',
    label: '本机',
    status: 'online',
    workspaceRoots: ['/ws'],
    lastSeenAt: 100,
    capabilities: ['files.read', 'files.write', 'files.edit', 'run_code'],
  },
  {
    id: 'ssh:c-1',
    kind: 'ssh',
    label: 'dev-box',
    status: 'offline',
    workspaceRoots: ['/srv/app'],
    lastSeenAt: null,
    capabilities: ['files.read', 'files.write', 'files.edit'],
    sshConnectionId: 'c-1',
  },
];

describe('SessionHostDialog', () => {
  it('列出 host、置灰不支持能力，并能提交切换到 SSH host', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url, ...(init ? { init } : {}) });
      if (url.endsWith('/hosts')) {
        return Promise.resolve(jsonResponse({ ok: true, hosts: HOSTS }));
      }
      if (url.endsWith('/sessions/sess-1/host')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            changed: true,
            hostId: 'ssh:c-1',
            workingDirectory: '/srv/app',
            sshConnectionId: 'c-1',
          }),
        );
      }
      return Promise.resolve(jsonResponse({ data: { message: 'not found' } }, 404));
    }) as typeof fetch;

    const onComplete = vi.fn();
    const onClose = vi.fn();
    render(
      <SessionHostDialog
        isOpen
        onClose={onClose}
        sessionId="sess-1"
        currentWorkingDirectory="/ws"
        currentSshConnectionId={null}
        gatewayUrl="http://localhost:3000"
        token="token-1"
        onComplete={onComplete}
      />,
    );

    await waitFor(() => expect(screen.getByText('dev-box')).toBeTruthy());
    // SSH 不支持 run_code：该能力 chip 带删除线且 title 说明不会回退本机。
    const runCodeChip = screen.getByTitle(/当前 Host 不支持：run_code/);
    expect((runCodeChip as HTMLElement).style.textDecoration).toBe('line-through');

    fireEvent.click(screen.getByText('dev-box').closest('button') as HTMLButtonElement);
    const input = screen.getByLabelText('远端工作目录（绝对路径）') as HTMLInputElement;
    expect(input.value).toBe('/srv/app');

    fireEvent.click(screen.getByRole('button', { name: '应用 Host' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    const bindRequest = requests.find((item) => item.url.endsWith('/sessions/sess-1/host'));
    expect(bindRequest?.init?.method).toBe('POST');
    expect(JSON.parse(String(bindRequest?.init?.body))).toEqual({
      hostId: 'ssh:c-1',
      workingDirectory: '/srv/app',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('传入 remoteGatewayUrl 时把整客户端远端网关投影给 GET /hosts，并渲染禁用卡片', async () => {
    const requests: Array<{ url: string }> = [];
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      requests.push({ url });
      if (url.includes('/hosts')) {
        return Promise.resolve(
          jsonResponse({
            ok: true,
            hosts: [
              ...HOSTS,
              {
                id: 'remote-gateway:http://gw.example.test:3000',
                kind: 'remote-gateway',
                label: '远程网关 · gw.example.test:3000',
                status: 'configured',
                workspaceRoots: [],
                lastSeenAt: null,
                capabilities: ['files.read', 'files.write'],
                gatewayUrl: 'http://gw.example.test:3000',
              },
            ],
          }),
        );
      }
      return Promise.resolve(jsonResponse({ data: { message: 'not found' } }, 404));
    }) as typeof fetch;

    render(
      <SessionHostDialog
        isOpen
        onClose={vi.fn()}
        sessionId="sess-1"
        currentWorkingDirectory="/ws"
        currentSshConnectionId={null}
        gatewayUrl="http://localhost:3000"
        remoteGatewayUrl="http://gw.example.test:3000"
        token="token-1"
        onComplete={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('远程网关 · gw.example.test:3000')).toBeTruthy());
    const hostRequest = requests.find((request) => request.url.includes('/hosts'));
    expect(hostRequest?.url).toContain(
      `remoteGatewayUrl=${encodeURIComponent('http://gw.example.test:3000')}`,
    );
    const remoteCard = screen
      .getByText('远程网关 · gw.example.test:3000')
      .closest('button') as HTMLButtonElement | null;
    expect(remoteCard?.disabled).toBe(true);
  });
});
