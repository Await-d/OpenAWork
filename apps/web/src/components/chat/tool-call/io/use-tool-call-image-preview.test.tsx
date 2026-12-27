// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../../stores/auth/auth.js';
import { useUIStateStore } from '../../../../stores/ui/uiState.js';
import { useToolCallImagePreview } from './use-tool-call-image-preview.js';

const GATEWAY_URL = 'https://gw.test';
const SESSION_WORKSPACE = '/home/await/project/AILinkMarket';
const STALE_SELECTED_WORKSPACE = '/home/await/project/OpenAWork';
const SCREENSHOT_PATH =
  '/home/await/project/AILinkMarket/temp/showcase-shots/05-card-pinned-zh.png';

function resolveRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

async function flushAsyncWork(rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

beforeEach(() => {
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
    // 侧栏选中 / 文件树浏览根停在另一个项目：旧实现拿它当读取边界，
    // 会话工作区 temp/ 里的截图会被网关判越界 403。
    selectedWorkspacePath: STALE_SELECTED_WORKSPACE,
    fileTreeRootPath: STALE_SELECTED_WORKSPACE,
    activeSessionWorkspace: {
      sessionId: 'sess-1',
      path: SESSION_WORKSPACE,
      sshConnectionId: null,
      version: 1,
    },
    readIdentity: {
      sessionId: 'sess-1',
      sshConnectionId: null,
      workspaceRoot: SESSION_WORKSPACE,
      remote: false,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useUIStateStore.getState().clearReadIdentity();
  useUIStateStore.getState().clearActiveSessionWorkspace();
});

describe('useToolCallImagePreview', () => {
  it('workspace 源读取会话绑定的工作区根，而不是侧栏选中值', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview-image');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        requestedUrls.push(decodeURIComponent(resolveRequestUrl(input)));
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }),
    );

    const { result } = renderHook(() =>
      useToolCallImagePreview({ kind: 'workspace', path: SCREENSHOT_PATH, alt: '已查看的图片' }),
    );

    await flushAsyncWork();

    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.imageSrc).toBe('blob:preview-image');

    const binaryRequests = requestedUrls.filter((url) => url.includes('/workspace/file/binary'));
    expect(binaryRequests).toHaveLength(1);
    expect(binaryRequests[0]).toContain(`workspaceRoot=${SESSION_WORKSPACE}`);
    expect(binaryRequests[0]).toContain('allowOutsideWorkspace=1');
    expect(binaryRequests[0]).not.toContain(STALE_SELECTED_WORKSPACE);
  });

  it('路径不在会话工作区内时仍带 allowOutsideWorkspace=1 预览成功，不报越界错误', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:cross-workspace-image');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = decodeURIComponent(resolveRequestUrl(input));
        requestedUrls.push(url);
        // 模拟网关的默认边界判定：不带 allowOutsideWorkspace=1 时越界回 403。
        if (url.includes('/workspace/file/binary') && !url.includes('allowOutsideWorkspace=1')) {
          return new Response(JSON.stringify({ error: '目标路径超出当前工作区范围。' }), {
            status: 403,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }),
    );

    act(() => {
      useUIStateStore.setState({
        ...useUIStateStore.getState(),
        // 当前会话绑定的是另一个项目；工具转录里的图片仍指向 AILinkMarket。
        activeSessionWorkspace: {
          sessionId: 'sess-1',
          path: '/home/await/project/CurrentProject',
          sshConnectionId: null,
          version: 1,
        },
        readIdentity: {
          sessionId: 'sess-1',
          sshConnectionId: null,
          workspaceRoot: '/home/await/project/CurrentProject',
          remote: false,
        },
      });
    });

    const { result } = renderHook(() =>
      useToolCallImagePreview({ kind: 'workspace', path: SCREENSHOT_PATH, alt: '跨工作区图片' }),
    );

    await flushAsyncWork();

    expect(result.current.error).toBeNull();
    expect(result.current.loading).toBe(false);
    expect(result.current.imageSrc).toBe('blob:cross-workspace-image');
    const binaryRequests = requestedUrls.filter((url) => url.includes('/workspace/file/binary'));
    expect(binaryRequests).toHaveLength(1);
    expect(binaryRequests[0]).toContain('allowOutsideWorkspace=1');
    expect(binaryRequests[0]).toContain('workspaceRoot=/home/await/project/CurrentProject');
  });
});
