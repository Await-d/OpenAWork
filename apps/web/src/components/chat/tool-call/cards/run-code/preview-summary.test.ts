import { describe, expect, it } from 'vitest';

import { decodeEscapedText, summarizeCallPreview } from './preview-summary.js';

/**
 * 这组用例锁的是「子调用 preview 被原样铺出去」这一条：
 * 网关给的是**输出前 300 字符**，对 `edit` / `write` 就是一段砍断的 JSON，
 * 里面的 `\n` 是字面转义（两个字符）。不解码就会把整段代码压成一行，
 * 视觉宽度翻倍——也就是用户看到的「子调用被冲出本身宽度」。
 */
describe('decodeEscapedText', () => {
  it('把字面量 \\n 还原成真实换行', () => {
    expect(decodeEscapedText('a\\nb')).toBe('a\nb');
  });

  it('还原引号、制表符与反斜杠', () => {
    expect(decodeEscapedText('\\"x\\"\\ty\\\\z')).toBe('"x"\ty\\z');
  });

  it('还原 unicode 转义', () => {
    expect(decodeEscapedText('\\u4e2d\\u6587')).toBe('中文');
  });

  it('末尾孤立的反斜杠原样保留（截断点常落在这里）', () => {
    expect(decodeEscapedText('abc\\')).toBe('abc\\');
  });

  it('不认识的转义不吞字符', () => {
    expect(decodeEscapedText('a\\qb')).toBe('a\\qb');
  });

  it('没有反斜杠时原样返回，不改变内容', () => {
    const text = 'plain text with π and 😀';
    expect(decodeEscapedText(text)).toBe(text);
  });
});

describe('summarizeCallPreview', () => {
  it('空 preview 不产出任何文案', () => {
    const summary = summarizeCallPreview('   ');
    expect(summary.kind).toBe('empty');
    expect(summary.inline).toBe('');
    expect(summary.expandable).toBe(false);
  });

  it('edit 的截断 JSON 摘出键名，行内不再铺原文', () => {
    const raw = '{"before":"//@vitest-environment jsdom\\n\\nimport { a } from \'b\';\\nimport';
    const summary = summarizeCallPreview(raw);
    expect(summary.kind).toBe('json');
    expect(summary.inline).toBe('before');
    // 展开正文才是解码后的原文：会把 `\n` 摊成真实换行。
    expect(summary.expanded).toContain('\n');
    expect(summary.expanded).not.toContain('\\n');
    expect(summary.expandable).toBe(true);
  });

  it('有路径字段时优先显示路径', () => {
    const raw = '{"ok":true,"filePath":"apps/web/src/a.ts","before":"x","after":"y"}';
    const summary = summarizeCallPreview(raw);
    expect(summary.inline).toContain('apps/web/src/a.ts');
    expect(summary.inline).toContain('ok');
  });

  it('只有内容字段时退回列出它，而不是退化成「JSON 输出」', () => {
    // 截断片段常常只剩 before 一个键。内容字段默认不进字段名清单，但全滤掉
    // 会让摘要变成一句「JSON 输出」——那比列出 before 更没有信息量。
    expect(summarizeCallPreview('{"before":"//@vitest env\\nimport a"}').inline).toBe('before');
  });

  it('内容字段不列进字段名清单（它的存在不构成结论维度）', () => {
    const raw = '{"before":"x","after":"y","path":"a.ts","ok1":true}';
    const inline = summarizeCallPreview(raw).inline;
    expect(inline).toContain('a.ts');
    expect(inline).toContain('ok1');
    expect(inline).not.toContain('before');
    expect(inline).not.toContain('after');
  });

  it('路径字段不再重复出现在字段名列表里', () => {
    // 网关会把超长的 before / after 摘要化，`path` 因此**稳定**进入 preview 的前
    // 300 字符。旧数据里它常被截断掉，所以这个「路径 + path 字段名」的双写一直
    // 被掩盖着——直到摘要化把它暴露出来。
    const raw =
      '{"before":"[2800 字符，预览已略]","after":"[2800 字符，预览已略]","path":"apps/web/src/a.tsx","oldString":"x","newString":"y"}';
    const summary = summarizeCallPreview(raw);
    expect(summary.inline).toContain('apps/web/src/a.tsx');
    // 整行只该出现一次路径（作为值），不该再作为字段名出现第二遍。
    expect(summary.inline).not.toContain('path');
    // 其余键名照常列出。
    expect(summary.inline).toContain('oldString');
  });

  it('键名多于 4 个时给出总数', () => {
    const raw = '{"a":1,"b":2,"c":3,"d":4,"e":5}';
    const summary = summarizeCallPreview(raw);
    expect(summary.inline).toContain('等 5 个字段');
  });

  it('嵌套结构的键不算顶层键', () => {
    const raw = '{"outer":{"inner":1}}';
    const summary = summarizeCallPreview(raw);
    expect(summary.inline).toBe('outer');
  });

  it('纯文本取第一个非空行并压掉多余空白', () => {
    const summary = summarizeCallPreview('  ok\\n\\nsecond line  ');
    expect(summary.kind).toBe('text');
    expect(summary.inline).toBe('ok');
    expect(summary.expandable).toBe(true);
  });

  it('超长单行摘要被截断', () => {
    const summary = summarizeCallPreview('x'.repeat(400));
    expect(summary.inline.length).toBeLessThanOrEqual(160);
    expect(summary.inline.endsWith('…')).toBe(true);
  });

  it('内容与摘要等长时不可展开（避免出现点了没反应的箭头）', () => {
    const summary = summarizeCallPreview('✓ 3 files changed');
    expect(summary.inline).toBe('✓ 3 files changed');
    expect(summary.expandable).toBe(false);
  });
});
