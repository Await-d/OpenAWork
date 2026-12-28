import { describe, expect, it } from 'vitest';
import { extractMarkdownHeadings } from './markdown-outline.js';

describe('extractMarkdownHeadings', () => {
  it('提取 ATX 标题并保留层级、行号与纯文本', () => {
    const md = [
      '# 一级 **标题**',
      '',
      '正文',
      '',
      '## 二级 `code` [链接](https://example.com)',
      '',
      '### 三级',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'md-heading-0', depth: 1, text: '一级 标题', line: 1 },
      { id: 'md-heading-1', depth: 2, text: '二级 code 链接', line: 5 },
      { id: 'md-heading-2', depth: 3, text: '三级', line: 7 },
    ]);
  });

  it('忽略围栏代码块里的 # 行（含 ~~~ 围栏）', () => {
    const md = [
      '# 标题',
      '```bash',
      '# 不是标题',
      '```',
      '~~~',
      '## 也不是标题',
      '~~~',
      '## 真标题',
    ].join('\n');

    expect(extractMarkdownHeadings(md).map((heading) => heading.text)).toEqual(['标题', '真标题']);
  });

  it('跳过 YAML / TOML frontmatter，不把其中的分隔线当标题', () => {
    const yaml = ['---', 'title: Demo', '---', '# 正文标题'].join('\n');
    expect(extractMarkdownHeadings(yaml)).toEqual([
      { id: 'md-heading-0', depth: 1, text: '正文标题', line: 4 },
    ]);

    const toml = ['+++', 'title = "Demo"', '+++', '## 二级'].join('\n');
    expect(extractMarkdownHeadings(toml).map((heading) => heading.text)).toEqual(['二级']);
  });

  it('支持 Setext 标题', () => {
    const md = ['文档标题', '===', '', '小节标题', '---', '', '正文'].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'md-heading-0', depth: 1, text: '文档标题', line: 1 },
      { id: 'md-heading-1', depth: 2, text: '小节标题', line: 4 },
    ]);
  });

  it('重复标题仍生成唯一 id，且不把列表 / 引用 / 表格行当标题', () => {
    const md = [
      '# 重复',
      '# 重复',
      '- 列表项',
      '---',
      '> 引用',
      '---',
      '| a | b |',
      '| --- | --- |',
    ].join('\n');

    const headings = extractMarkdownHeadings(md);
    expect(headings.map((heading) => heading.id)).toEqual(['md-heading-0', 'md-heading-1']);
    expect(headings.map((heading) => heading.text)).toEqual(['重复', '重复']);
  });

  it('忽略 HTML 注释与 HTML 块内的 # 行，不产生不存在的大纲项', () => {
    const md = [
      '# 真实标题',
      '',
      '<!--',
      '# 注释里的假标题',
      '-->',
      '',
      '<div>',
      '# HTML 块里的假标题',
      '</div>',
      '',
      '<span>行内标签</span>',
      '## 行内标签后的标题',
    ].join('\n');

    expect(extractMarkdownHeadings(md)).toEqual([
      { id: 'md-heading-0', depth: 1, text: '真实标题', line: 1 },
      { id: 'md-heading-1', depth: 2, text: '行内标签后的标题', line: 12 },
    ]);
  });

  it('下划线强调只在边界处剥离，保留 snake_case', () => {
    const md = '# use_foo_bar and _em_ text';

    expect(extractMarkdownHeadings(md)[0]?.text).toBe('use_foo_bar and em text');
  });
});
