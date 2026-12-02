// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useDisplayPreferencesStore } from '../../../../stores/settings/display-preferences.js';
import { WebSearchToolCallCard } from './web-search-tool-call-card.js';

const RESULTS_TEXT = [
  '1. OpenAWork 发布 v2',
  '   本地优先的 AI 工作台。',
  '   https://www.example.com/openawork',
  '',
  '2. 第二个结果',
  '   另一段摘要',
  '   https://news.example.org/post',
].join('\n');

/** 默认是折叠态（偏好默认 `collapse-after-answer`），展开体需要真的点一下标题行。 */
function expand(container: HTMLElement): void {
  const header = container.querySelector('.web-search-header');
  if (!header) throw new Error('未渲染标题行');
  fireEvent.click(header);
}

beforeEach(() => {
  useDisplayPreferencesStore.setState({
    executionTraceMode: 'collapse-after-answer',
    toolCallsExpandedByDefault: false,
  });
});

afterEach(cleanup);

describe('WebSearchToolCallCard · 折叠行结论', () => {
  it('显示搜索词与结果量，不展开也能看出搜了什么', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'openawork 发布' }}
        output={RESULTS_TEXT}
        status="completed"
        durationMs={820}
      />,
    );

    expect(container.querySelector('.web-search-headline')?.textContent).toBe(
      '搜索「openawork 发布」',
    );
    expect(container.querySelector('.web-search-count')?.textContent).toBe('2 条结果');
    expect(container.querySelector('.web-search-elapsed')?.textContent).toBeTruthy();
    // 折叠态不渲染结果卡
    expect(container.querySelector('.web-search-item')).toBeNull();
  });

  it('没有 query 入参时退回中性文案', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{}}
        output={RESULTS_TEXT}
        status="completed"
      />,
    );

    expect(container.querySelector('.web-search-headline')?.textContent).toBe('搜索了网络');
  });

  it('运行中不报结果量（还没有结果可报）', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'openawork' }}
        output={undefined}
        status="running"
      />,
    );

    expect(container.querySelector('.web-search-headline')?.textContent).toBe('搜索「openawork」');
    expect(container.querySelector('.web-search-count')).toBeNull();
    expand(container);
    expect(container.querySelector('.web-search-item')).toBeNull();
  });
});

describe('WebSearchToolCallCard · 结果卡', () => {
  it('每条结果都是可点击的链接，整卡跳转新窗口', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'openawork' }}
        output={RESULTS_TEXT}
        status="completed"
      />,
    );
    expand(container);

    const links = container.querySelectorAll<HTMLAnchorElement>('a.web-search-item');
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe('https://www.example.com/openawork');
    expect(links[0]?.getAttribute('target')).toBe('_blank');
    expect(links[0]?.getAttribute('rel')).toBe('noreferrer noopener');

    // 标题 / 摘要 / 域名三行都在
    expect(container.querySelector('.web-search-item-title')?.textContent).toBe(
      'OpenAWork 发布 v2',
    );
    expect(container.querySelector('.web-search-item-desc')?.textContent).toBe(
      '本地优先的 AI 工作台。',
    );
    expect(container.querySelector('.web-search-item-host')?.textContent).toBe('example.com');
  });

  it('没有链接的条目不渲染成 <a>（不给假的可点击感）', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'no-url' }}
        output={'1. 只有标题的结果\n   一段摘要'}
        status="completed"
      />,
    );
    expand(container);

    expect(container.querySelector('a.web-search-item')).toBeNull();
    expect(container.querySelector('div.web-search-item')).not.toBeNull();
  });

  it('原始输出可展开，模型看到的那份正文不丢', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'openawork' }}
        output={RESULTS_TEXT}
        status="completed"
      />,
    );
    expand(container);

    const raw = container.querySelector('.web-search-raw');
    expect(raw).not.toBeNull();
    expect(raw?.querySelector('.web-search-raw-body')?.textContent).toBe(RESULTS_TEXT);
  });
});

describe('WebSearchToolCallCard · 空结果与失败', () => {
  it('上游明确没搜到时不假装成功', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: '不存在的查询' }}
        output="No results found for: 不存在的查询"
        status="completed"
      />,
    );

    expect(container.querySelector('.web-search-count')?.textContent).toBe('没有结果');
    expand(container);
    expect(container.querySelector('.web-search-empty-title')?.textContent).toBe(
      '没有找到相关结果',
    );
    expect(container.querySelector('.web-search-empty')?.getAttribute('data-reason')).toBe(
      'no-results',
    );
  });

  it('认不出的输出走 no-content 并指向原始输出', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'weird' }}
        output="unexpected payload"
        status="completed"
      />,
    );
    expand(container);

    expect(container.querySelector('.web-search-empty')?.getAttribute('data-reason')).toBe(
      'no-content',
    );
    // 空态文案把用户指向「原始输出」，而那个折叠区必须真的存在。
    expect(container.querySelector('.web-search-raw > summary')?.textContent).toBe('原始输出');
  });

  it('失败原因落在折叠行，完整错误在展开体', () => {
    const failure = 'All web search providers failed: [duckduckgo] network unreachable';
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'boom' }}
        output={failure}
        status="failed"
        isError
      />,
    );

    expect(container.querySelector('.web-search-failure')?.textContent).toBe(failure);

    expand(container);
    expect(container.querySelector('.web-search-error-title')?.textContent).toBe(failure);
    expect(container.querySelector('.web-search-raw-body')?.textContent).toBe(failure);
  });
});

describe('WebSearchToolCallCard · embedded', () => {
  it('嵌在 batch 子行时不渲染标题行，内容直接摊开', () => {
    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'openawork' }}
        output={RESULTS_TEXT}
        status="completed"
        embedded
      />,
    );

    expect(container.querySelector('.web-search-header')).toBeNull();
    expect(container.querySelectorAll('a.web-search-item')).toHaveLength(2);
  });
});

describe('WebSearchToolCallCard · 偏好联动', () => {
  it('「完全不折叠」档下默认展开', () => {
    useDisplayPreferencesStore.setState({ executionTraceMode: 'never-collapse' });

    const { container } = render(
      <WebSearchToolCallCard
        toolName="websearch"
        input={{ query: 'openawork' }}
        output={RESULTS_TEXT}
        status="completed"
      />,
    );

    expect(container.querySelectorAll('a.web-search-item')).toHaveLength(2);
  });
});
