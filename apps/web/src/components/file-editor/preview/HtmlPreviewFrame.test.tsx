// @vitest-environment jsdom

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  token: 'jwt-token' as string | null,
  readFileBinary: vi.fn(),
}));

vi.mock('../../../stores/auth/auth.js', () => ({
  useAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      accessToken: mocks.token,
      gatewayUrl: 'http://gateway.test:3000',
    }),
}));

vi.mock('../../../stores/ui/uiState.js', () => ({
  useWorkspaceReadIdentity: () => ({ sessionId: null, sshConnectionId: null, remote: false }),
}));

vi.mock('@openAwork/web-client', async (original) => ({
  ...(await original<typeof import('@openAwork/web-client')>()),
  createWorkspaceClient: () => ({ readFileBinary: mocks.readFileBinary }),
}));

import { HtmlPreviewFrame } from './HtmlPreviewFrame.js';

afterEach(() => {
  cleanup();
  mocks.token = 'jwt-token';
  mocks.readFileBinary.mockReset();
});

/** 把一段文本包成网关 binary 读取的返回形状。 */
function payloadFor(
  text: string,
  contentType = 'text/javascript',
): {
  buffer: ArrayBuffer;
  contentType: string;
} {
  return { buffer: new TextEncoder().encode(text).buffer as ArrayBuffer, contentType };
}

describe('HtmlPreviewFrame', () => {
  it('纯结构内容不触发网关读取，沙箱仍是「允许脚本、不给同源」', async () => {
    const { container } = render(
      <HtmlPreviewFrame path="/workspace/demo/index.html" content={'<div id="app"></div>'} />,
    );

    await waitFor(() => {
      expect(container.querySelector('iframe')).toBeTruthy();
    });

    const frame = container.querySelector('iframe');
    const srcdoc = frame?.getAttribute('srcdoc') ?? '';

    // 没有相对引用的内容没有可内联的资源，不该白跑一次网关请求。
    expect(mocks.readFileBinary).not.toHaveBeenCalled();
    expect(srcdoc).toContain('about:srcdoc');
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');
  });

  it('外链脚本经网关读取后内联进文档', async () => {
    mocks.readFileBinary.mockResolvedValue(payloadFor('window.runMe = 1;'));

    const { container } = render(
      <HtmlPreviewFrame
        path="/workspace/demo/index.html"
        content={'<script src="./app.js"></script><p>ok</p>'}
      />,
    );

    await waitFor(() => {
      const srcdoc = container.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
      expect(srcdoc).toContain('window.runMe = 1;');
    });

    const srcdoc = container.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
    expect(srcdoc).not.toContain('src="./app.js"');
  });

  it('资源读取失败时降级为原始内容，不会变成空白预览', async () => {
    mocks.readFileBinary.mockRejectedValue(new Error('404 not found'));

    const { container } = render(
      <HtmlPreviewFrame
        path="/workspace/demo/index.html"
        content={'<script src="./missing.js"></script><p>原文仍在</p>'}
      />,
    );

    await waitFor(() => {
      const srcdoc = container.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
      expect(srcdoc).toContain('原文仍在');
    });
  });

  it('未登录时不发起网关读取，直接渲染内容', async () => {
    mocks.token = null;

    const { container } = render(
      <HtmlPreviewFrame path="/workspace/demo/index.html" content={'<p>离线预览</p>'} />,
    );

    await waitFor(() => {
      const srcdoc = container.querySelector('iframe')?.getAttribute('srcdoc') ?? '';
      expect(srcdoc).toContain('离线预览');
    });

    expect(mocks.readFileBinary).not.toHaveBeenCalled();
  });
});
