// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ToolSearchPreview } from './tool-search-preview.js';

afterEach(cleanup);

describe('ToolSearchPreview — 命中', () => {
  it('逐个工具展示名称、描述与参数签名', () => {
    const { container } = render(
      <ToolSearchPreview
        view={{
          kind: 'matches',
          tools: [
            {
              name: 'session_read',
              description: '读取指定会话的转录内容。',
              parameters: [
                { name: 'sessionId', type: 'string', required: true },
                { name: 'limit', type: 'number', required: false },
              ],
            },
            {
              name: 'session_search',
              description: '在会话历史里检索关键词。',
              parameters: [{ name: 'query', type: 'string', required: true }],
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain('匹配 2 个折叠工具');
    expect(container.querySelectorAll('[data-tool-search-hit]')).toHaveLength(2);
    expect(container.textContent).toContain('session_read');
    expect(container.textContent).toContain('读取指定会话的转录内容。');
    expect(container.textContent).toContain('(sessionId: string, limit?: number)');
    expect(container.textContent).toContain('session_search');
    expect(container.textContent).toContain('(query: string)');
  });

  it('结果数达到 limit 时提示可能被截断', () => {
    const { container } = render(
      <ToolSearchPreview
        limit={1}
        view={{
          kind: 'matches',
          tools: [{ name: 'session_read', parameters: [] }],
        }}
      />,
    );

    expect(container.textContent).toContain('已达上限 1');
  });

  it('结果数未达 limit 时不提上限', () => {
    const { container } = render(
      <ToolSearchPreview
        limit={8}
        view={{ kind: 'matches', tools: [{ name: 'session_read', parameters: [] }] }}
      />,
    );

    expect(container.textContent).not.toContain('已达上限');
  });

  it('「必填其一」的替代组单独标出（否则模型会空参调用）', () => {
    const { container } = render(
      <ToolSearchPreview
        view={{
          kind: 'matches',
          tools: [
            {
              name: 'codegraph_node',
              parameters: [
                { name: 'symbol', type: 'string', required: false },
                { name: 'file', type: 'string', required: false },
              ],
              requiredAlternatives: 'symbol | file',
            },
          ],
        }}
      />,
    );

    expect(container.textContent).toContain('必填其一 symbol | file');
  });
});

describe('ToolSearchPreview — 未命中', () => {
  it('中文结论 + 搜索词 + 建议关键词，不出现网关的英文原文', () => {
    const { container } = render(
      <ToolSearchPreview
        view={{ kind: 'empty', query: '+session_read', suggestions: ['lsp', 'session', 'mcp'] }}
      />,
    );

    expect(container.textContent).toContain('未匹配到折叠工具');
    expect(container.textContent).toContain('+session_read');
    expect(container.textContent).toContain('换个更宽泛的关键词试试');
    expect(container.textContent).toContain('lsp');
    expect(container.textContent).not.toContain('No folded tool matched');
  });

  it('没有搜索词与建议时只给结论，不留空壳', () => {
    const { container } = render(<ToolSearchPreview view={{ kind: 'empty', suggestions: [] }} />);

    expect(container.textContent).toContain('未匹配到折叠工具');
    expect(container.textContent).not.toContain('换个更宽泛的关键词试试');
    expect(container.querySelectorAll('.tool-search-chip')).toHaveLength(0);
  });
});
