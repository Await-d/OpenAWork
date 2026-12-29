// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { BrowserLiveClientMessage, BrowserLiveEnvelope } from '@openAwork/shared';
import {
  capBrowserReferenceText,
  formatBrowserContentReference,
  formatBrowserTabReference,
  readIframeReferenceText,
  requestLivePageExtract,
} from './browser-reference.js';

describe('browser-reference', () => {
  it('标签页引用生成 markdown 链接并转义标题中的方括号；起始页不生成引用', () => {
    expect(formatBrowserTabReference({ url: 'https://example.test/a', title: 'A [app]' })).toBe(
      '[A \\[app\\]](https://example.test/a)',
    );
    expect(formatBrowserTabReference({ url: 'about:blank', title: '新标签页' })).toBe('');
    expect(formatBrowserTabReference({ url: '   ' })).toBe('');
  });

  it('页面内容按头部保留、限制行数与字符数并标记截断', () => {
    expect(
      capBrowserReferenceText('\n第一行\n第二行\n第三行\n', { maxChars: 100, maxLines: 2 }),
    ).toEqual({ text: '第一行\n第二行', truncated: true });
    expect(capBrowserReferenceText('abcdefgh', { maxChars: 4, maxLines: 10 })).toEqual({
      text: 'abcd',
      truncated: true,
    });
    expect(capBrowserReferenceText('   \n')).toBeNull();
    expect(capBrowserReferenceText('text', { maxChars: 0, maxLines: 1 })).toBeNull();
  });

  it('页面 / 选区引用块包含标题、页面地址与自动加长的代码围栏', () => {
    const text = formatBrowserContentReference({
      tab: { url: 'https://example.test/a', title: '示例页面\n副标题' },
      scope: 'page',
      content: '```ts\nconst answer = 42;\n```',
      truncated: true,
    });

    expect(text).toContain('浏览器引用（示例页面 副标题 · 页面内容 · 已截断）');
    expect(text).toContain('页面：https://example.test/a');
    expect(text).toContain('````text\n```ts\nconst answer = 42;\n```\n````');
  });

  it('实时通道 page.extract 只接受匹配 scope 的回包，并清理订阅', async () => {
    let emit: (envelope: BrowserLiveEnvelope) => void = () => undefined;
    const unsubscribe = vi.fn();
    const send = vi.fn<(message: BrowserLiveClientMessage) => void>();
    const session = {
      send,
      subscribe: (handler: (envelope: BrowserLiveEnvelope) => void) => {
        emit = handler;
        return unsubscribe;
      },
    };

    const pending = requestLivePageExtract(session, 'selection', 1_000);
    expect(send).toHaveBeenCalledWith({
      ch: 'control',
      action: 'page.extract',
      scope: 'selection',
    });

    emit({
      ch: 'pageExtract',
      seq: 1,
      ts: 1,
      payload: { scope: 'page', text: '不是这个 scope' },
    });
    emit({
      ch: 'pageExtract',
      seq: 2,
      ts: 2,
      payload: { scope: 'selection', text: '选中的文本' },
    });

    await expect(pending).resolves.toBe('选中的文本');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('同源 iframe 可读页面文本；不存在 iframe 时返回 null', () => {
    expect(readIframeReferenceText(null, 'page')).toBeNull();

    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    try {
      iframe.contentDocument?.body && (iframe.contentDocument.body.textContent = 'iframe 正文');
      expect(readIframeReferenceText(iframe, 'page')).toContain('iframe 正文');
    } finally {
      iframe.remove();
    }
  });
});
