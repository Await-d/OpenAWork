// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ToolCallDisplay } from './tool-call-display.js';

/**
 * 路由守卫：搜索类工具必须落到**专属结果卡**，而抓取类仍留在通用 block 卡。
 *
 * 这条边界很容易被后续改动冲掉——`BlockToolCall` 里那套 `.tool-call-block-search-*`
 * 渲染分支仍然存在（`webfetch` 之外的防御性兜底），一旦路由判断写错，界面上不会
 * 报错，只会静默退化回「链接点不动的搜索结果列表」。
 */

const PLAIN_TEXT_RESULTS = [
  '1. OpenAWork 发布 v2',
  '   本地优先的 AI 工作台。',
  '   https://www.example.com/openawork',
].join('\n');

afterEach(cleanup);

describe('ToolCallDisplay · 搜索类工具的路由', () => {
  it('原生 websearch 走专属结果卡', () => {
    const { container } = render(
      <ToolCallDisplay
        toolName="websearch"
        input={{ query: 'openawork' }}
        output={PLAIN_TEXT_RESULTS}
        status="completed"
      />,
    );

    expect(container.querySelector('.web-search-card')).not.toBeNull();
    expect(container.querySelector('.tool-call-block')).toBeNull();
  });

  it('web_search 与 google_search 别名同样命中', () => {
    for (const toolName of ['web_search', 'google_search']) {
      const { container } = render(
        <ToolCallDisplay
          toolName={toolName}
          input={{ query: 'alias' }}
          output={PLAIN_TEXT_RESULTS}
          status="completed"
        />,
      );
      expect(container.querySelector('.web-search-card'), toolName).not.toBeNull();
      cleanup();
    }
  });

  it('MCP 通道 mcp__open_websearch__search 归一成同一张卡并剥掉信封', () => {
    const payload = {
      query: 'openawork',
      totalResults: 42,
      results: [{ title: 'OpenAWork 发布', url: 'https://example.com/a', snippet: '摘要' }],
    };
    const { container } = render(
      <ToolCallDisplay
        toolName="mcp__open_websearch__search"
        input={{ query: 'openawork' }}
        output={{
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        }}
        status="completed"
      />,
    );

    expect(container.querySelector('.web-search-card')).not.toBeNull();
    // 折叠标题仍用查询词，不把内部 server / tool 名摊给用户
    expect(container.querySelector('.web-search-headline')?.textContent).toBe('搜索「openawork」');
    expect(container.querySelector('.web-search-count')?.textContent).toBe('共 42 条 · 显示 1 条');
  });

  it('Exa 的 MCP 搜索同样命中', () => {
    const { container } = render(
      <ToolCallDisplay
        toolName="mcp__websearch__web_search_exa"
        input={{ query: 'exa' }}
        output={'1. Exa 结果\n   摘要\n   https://exa.example.com/a'}
        status="completed"
      />,
    );

    expect(container.querySelector('.web-search-card')).not.toBeNull();
  });

  it('抓取类（webfetch / fetch_web）仍走通用 block 卡', () => {
    const { container } = render(
      <ToolCallDisplay
        toolName="webfetch"
        input={{ url: 'https://example.com/a' }}
        output={{ url: 'https://example.com/a', status: 200, content: '页面正文' }}
        status="completed"
      />,
    );
    expect(container.querySelector('.web-search-card')).toBeNull();
    expect(container.querySelector('.tool-call-block')).not.toBeNull();

    cleanup();

    const mcp = render(
      <ToolCallDisplay
        toolName="mcp__open_websearch__fetch_web"
        input={{ url: 'https://example.com/a' }}
        output={{
          content: [{ type: 'text', text: '页面正文' }],
          structuredContent: { url: 'https://example.com/a', status: 200, content: '页面正文' },
        }}
        status="completed"
      />,
    );
    expect(mcp.container.querySelector('.web-search-card')).toBeNull();
    expect(mcp.container.querySelector('.tool-call-block')).not.toBeNull();
  });
});
