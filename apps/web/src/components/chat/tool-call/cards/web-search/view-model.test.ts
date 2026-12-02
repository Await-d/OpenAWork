import { describe, expect, it } from 'vitest';
import { buildWebSearchView, formatResultLabel, resolveHost } from './view-model.js';

/**
 * 网关 `formatResults` 的真实输出形态：`${i}. ${title}\n   ${snippet}\n   ${url}`，
 * 每条之间一个空行。缩进必须保留——它是「摘要」与「链接」各自成行的唯一线索。
 */
const PLAIN_TEXT_RESULTS = [
  '1. OpenAWork 发布 v2',
  '   本地优先的 AI 工作台，支持 Web / 桌面 / 移动端。',
  '   https://www.example.com/openawork',
  '',
  '2. 另一个结果',
  '   第二段摘要',
  '   https://news.example.org/post',
].join('\n');

describe('buildWebSearchView · 纯文本结果（原生 websearch 的 outputSchema 是 string）', () => {
  it('把编号列表解析成条目，并分离摘要与链接', () => {
    const view = buildWebSearchView({
      input: { query: 'openawork' },
      output: PLAIN_TEXT_RESULTS,
      failed: false,
      running: false,
    });

    expect(view.state.kind).toBe('results');
    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items).toHaveLength(2);
    expect(view.state.items[0]).toMatchObject({
      title: 'OpenAWork 发布 v2',
      url: 'https://www.example.com/openawork',
      // host 去掉 `www.`：两条结果同站时不该看起来是两个来源。
      host: 'example.com',
      snippet: '本地优先的 AI 工作台，支持 Web / 桌面 / 移动端。',
    });
    expect(view.state.items[1]?.title).toBe('另一个结果');
    expect(view.query).toBe('openawork');
  });

  it('单条结果也解析（旧实现要求 >= 2 条，只有一条时会掉回纯文本）', () => {
    const view = buildWebSearchView({
      input: { query: 'only' },
      output: '1. 唯一结果\n   摘要\n   https://example.com/only',
      failed: false,
      running: false,
    });

    expect(view.state.kind).toBe('results');
    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items).toHaveLength(1);
    expect(view.resultLabel).toBe('1 条结果');
  });

  it('摘要多行时合并成一段，不产生额外条目', () => {
    const view = buildWebSearchView({
      input: { query: 'multi' },
      output: ['1. 标题', '   摘要第一行', '   摘要第二行', '   https://example.com/a'].join('\n'),
      failed: false,
      running: false,
    });

    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items).toHaveLength(1);
    expect(view.state.items[0]?.snippet).toBe('摘要第一行 摘要第二行');
  });

  it('`URL: …` 前缀形态也能取到链接', () => {
    const view = buildWebSearchView({
      input: { query: 'prefixed' },
      output: '1. 标题\n   URL: https://example.com/prefixed',
      failed: false,
      running: false,
    });

    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items[0]?.url).toBe('https://example.com/prefixed');
    expect(view.state.items[0]?.snippet).toBeUndefined();
  });

  it('非 http/https 链接被丢弃，但条目标题仍保留（不在 href 里留注入点）', () => {
    const view = buildWebSearchView({
      input: { query: 'evil' },
      output: '1. 恶意链接\n   javascript:alert(1)',
      failed: false,
      running: false,
    });

    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items[0]?.title).toBe('恶意链接');
    expect(view.state.items[0]?.url).toBeUndefined();
    // `javascript:` 不是独立成行的链接，会被当成摘要文本。
    expect(view.state.items[0]?.snippet).toBe('javascript:alert(1)');
  });

  it('超过渲染上限时截断并给出省略数', () => {
    const lines = Array.from({ length: 15 }, (_, index) => `${index + 1}. 结果 ${index + 1}`);
    const view = buildWebSearchView({
      input: { query: 'many' },
      output: lines.join('\n'),
      failed: false,
      running: false,
    });

    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items).toHaveLength(12);
    expect(view.hiddenCount).toBe(3);
  });
});

describe('buildWebSearchView · 空结果与输入异常', () => {
  it('上游明确说没搜到时给 no-results', () => {
    const view = buildWebSearchView({
      input: { query: 'notfound' },
      output: 'No results found for: notfound',
      failed: false,
      running: false,
    });

    expect(view.state).toEqual({ kind: 'empty', reason: 'no-results' });
    expect(view.resultLabel).toBe('没有结果');
  });

  it('空输出给 no-content（与「明确没搜到」区分开）', () => {
    const view = buildWebSearchView({
      input: { query: 'empty' },
      output: '',
      failed: false,
      running: false,
    });

    expect(view.state).toEqual({ kind: 'empty', reason: 'no-content' });
    expect(view.resultLabel).toBeUndefined();
  });

  it('认不出的文本不硬拆成结果（避免把日志片段当成搜索结果）', () => {
    const view = buildWebSearchView({
      input: { query: 'weird' },
      output: 'some diagnostic text without numbering',
      failed: false,
      running: false,
    });

    expect(view.state).toEqual({ kind: 'empty', reason: 'no-content' });
    // 原文必须完整保留，交给「原始输出」兜底。
    expect(view.rawText).toBe('some diagnostic text without numbering');
  });
});

describe('buildWebSearchView · JSON 信封（MCP 归一路径）', () => {
  const ENVELOPE = {
    query: 'openawork',
    totalResults: 42,
    results: [
      { title: 'OpenAWork 发布', url: 'https://example.com/a', snippet: '本地优先的工作台' },
      { title: '第二条', url: 'https://example.com/b' },
    ],
  };

  it('对象载荷：读 results 与 totalResults', () => {
    const view = buildWebSearchView({
      input: {},
      output: ENVELOPE,
      failed: false,
      running: false,
    });

    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items).toHaveLength(2);
    expect(view.state.totalCount).toBe(42);
    // 入参没有 query 时回落到信封里的
    expect(view.query).toBe('openawork');
    expect(view.resultLabel).toBe('共 42 条 · 显示 2 条');
  });

  it('字符串载荷：先尝试 JSON 解析', () => {
    const view = buildWebSearchView({
      input: { query: 'from-input' },
      output: JSON.stringify(ENVELOPE),
      failed: false,
      running: false,
    });

    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items[0]?.title).toBe('OpenAWork 发布');
    // 入参 query 优先于信封
    expect(view.query).toBe('from-input');
  });

  it('顶层数组也能识别', () => {
    const view = buildWebSearchView({
      input: { query: 'arr' },
      output: [{ title: 'A', url: 'https://a.example.com' }],
      failed: false,
      running: false,
    });

    if (view.state.kind !== 'results') throw new Error('期望 results');
    expect(view.state.items[0]?.host).toBe('a.example.com');
  });
});

describe('buildWebSearchView · 运行中与失败', () => {
  it('运行中不进结果解析', () => {
    const view = buildWebSearchView({
      input: { query: 'running' },
      output: PLAIN_TEXT_RESULTS,
      failed: false,
      running: true,
    });

    expect(view.state).toEqual({ kind: 'running' });
    expect(view.resultLabel).toBeUndefined();
  });

  it('失败取首个非空行作为结论，完整错误留在原文里', () => {
    const raw = [
      'All web search providers failed: [duckduckgo] network unreachable; [tavily] invalid key',
      'at searchSequential (web-search.ts:750)',
    ].join('\n');
    const view = buildWebSearchView({
      input: { query: 'boom' },
      output: raw,
      failed: true,
      running: false,
    });

    if (view.state.kind !== 'failed') throw new Error('期望 failed');
    expect(view.state.message).toBe(
      'All web search providers failed: [duckduckgo] network unreachable; [tavily] invalid key',
    );
    expect(view.resultLabel).toBe('搜索失败');
    expect(view.rawText).toBe(raw);
  });

  it('失败且没有正文时给兜底文案', () => {
    const view = buildWebSearchView({
      input: {},
      output: '',
      failed: true,
      running: false,
    });

    expect(view.state).toEqual({ kind: 'failed', message: '搜索失败' });
  });
});

describe('formatResultLabel', () => {
  it('没有总数时报本页条数', () => {
    expect(formatResultLabel(5, undefined)).toBe('5 条结果');
  });

  it('总数不大于本页时只报一次', () => {
    expect(formatResultLabel(5, 5)).toBe('5 条结果');
  });

  it('总数更大时同时给总数与展示量', () => {
    expect(formatResultLabel(5, 42)).toBe('共 42 条 · 显示 5 条');
  });
});

describe('resolveHost', () => {
  it('去掉 www. 前缀', () => {
    expect(resolveHost('https://www.example.com/a')).toBe('example.com');
  });

  it('保留子域名', () => {
    expect(resolveHost('https://docs.example.com/a')).toBe('docs.example.com');
  });

  it('无法解析时返回 undefined', () => {
    expect(resolveHost(undefined)).toBeUndefined();
    expect(resolveHost('not a url')).toBeUndefined();
  });
});
