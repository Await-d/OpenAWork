import { beforeEach, describe, expect, it } from 'vitest';

import {
  PINNED_QUESTION_EMPTY_PREVIEW,
  PINNED_QUESTION_PREVIEW_MAX_CHARS,
  buildPinnedQuestionPreview,
  clearPinnedQuestionPreviewCache,
  resolvePinnedQuestionPreview,
} from './pinned-question-preview.js';

beforeEach(() => {
  clearPinnedQuestionPreviewCache();
});

describe('buildPinnedQuestionPreview · 空内容', () => {
  it('空字符串返回空（由调用方决定占位文案）', () => {
    expect(buildPinnedQuestionPreview('')).toBe('');
  });

  it('纯空白返回空', () => {
    expect(buildPinnedQuestionPreview('  \n\t \n ')).toBe('');
  });

  it('纯图片消息返回空（附件消息不能变成一条空白的固定条）', () => {
    expect(buildPinnedQuestionPreview('![](https://example.test/a.png)')).toBe('');
  });
});

describe('buildPinnedQuestionPreview · 压平', () => {
  it('多行压成单行、连续空白压成一个空格', () => {
    expect(buildPinnedQuestionPreview('第一行\n\n第二行    第三行')).toBe('第一行 第二行 第三行');
  });

  it('去掉首尾空白', () => {
    expect(buildPinnedQuestionPreview('  前后都有空格  ')).toBe('前后都有空格');
  });

  it('普通提问原样保留', () => {
    const text = '现在输入框排队消息只存在浏览器内存里，刷新就没了。我想改成网关落库，你怎么看？';
    expect(buildPinnedQuestionPreview(text)).toBe(text);
  });
});

describe('buildPinnedQuestionPreview · Markdown 剥离', () => {
  it('围栏代码块去掉外壳，保留正文', () => {
    expect(buildPinnedQuestionPreview('看这段：\n```ts\nconst a = 1;\n```\n对吗？')).toBe(
      '看这段： const a = 1; 对吗？',
    );
  });

  it('未闭合的围栏不会留下反引号，也不会以语言标识开头', () => {
    expect(buildPinnedQuestionPreview('```ts\nconst a = 1;')).toBe('const a = 1;');
  });

  it('同行代码块（无换行）不被整行吞掉', () => {
    // 只有「``` 后到行尾仅剩语言标识」时才当作未闭合围栏处理；
    // 「```const a = 1」是同行代码，只能去掉反引号本身。
    expect(buildPinnedQuestionPreview('```const a = 1')).toBe('const a = 1');
  });

  it('行内代码保留内容', () => {
    expect(buildPinnedQuestionPreview('把 `session_composer_queue` 改成落库')).toBe(
      '把 session_composer_queue 改成落库',
    );
  });

  it('链接保留文字、丢掉地址', () => {
    expect(buildPinnedQuestionPreview('见 [官方文档](https://example.test/doc?a=1) 第二节')).toBe(
      '见 官方文档 第二节',
    );
  });

  it('图片整个去掉（alt 常常是文件名，没有阅读价值）', () => {
    expect(buildPinnedQuestionPreview('截图如下 ![shot](/tmp/a.png) 你看')).toBe('截图如下 你看');
  });

  it('标题 / 引用 / 列表前缀去掉', () => {
    expect(buildPinnedQuestionPreview('# 标题\n> 引用\n- 条目\n1. 有序')).toBe(
      '标题 引用 条目 有序',
    );
  });

  it('强调符去掉，但 snake_case 标识符保持原样', () => {
    expect(buildPinnedQuestionPreview('**重点** 与 *次要* 以及 user_id')).toBe(
      '重点 与 次要 以及 user_id',
    );
  });
});

describe('buildPinnedQuestionPreview · 超长截断', () => {
  it('超过上限时截断并补省略号', () => {
    const long = 'a'.repeat(PINNED_QUESTION_PREVIEW_MAX_CHARS + 60);
    const preview = buildPinnedQuestionPreview(long);
    expect(preview.length).toBe(PINNED_QUESTION_PREVIEW_MAX_CHARS + 1);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('正好等于上限时不截断、不加省略号', () => {
    const exact = 'b'.repeat(PINNED_QUESTION_PREVIEW_MAX_CHARS);
    expect(buildPinnedQuestionPreview(exact)).toBe(exact);
  });

  it('支持自定义上限', () => {
    expect(buildPinnedQuestionPreview('abcdefghij', 4)).toBe('abcd…');
  });

  it('五万字日志也只产出上限长度的摘要', () => {
    const huge = `错误日志开始\n${'stack line\n'.repeat(5000)}`;
    const preview = buildPinnedQuestionPreview(huge);
    expect(preview.length).toBeLessThanOrEqual(PINNED_QUESTION_PREVIEW_MAX_CHARS + 1);
    expect(preview.startsWith('错误日志开始 stack line')).toBe(true);
  });
});

describe('resolvePinnedQuestionPreview · 缓存', () => {
  it('同一 id 且 content 未变时返回同一结果', () => {
    const first = resolvePinnedQuestionPreview('q1', '**粗体**内容');
    const second = resolvePinnedQuestionPreview('q1', '**粗体**内容');
    expect(second).toBe(first);
    expect(first).toBe('粗体内容');
  });

  it('content 变化后重算（编辑同一条消息不能拿到旧摘要）', () => {
    resolvePinnedQuestionPreview('q1', '**旧**内容');
    expect(resolvePinnedQuestionPreview('q1', '**新**内容')).toBe('新内容');
  });

  it('不同 id 互不干扰', () => {
    expect(resolvePinnedQuestionPreview('q1', '第一条')).toBe('第一条');
    expect(resolvePinnedQuestionPreview('q2', '第二条')).toBe('第二条');
  });

  it('空内容的占位文案由调用方决定（这里只保证返回空）', () => {
    expect(resolvePinnedQuestionPreview('q3', '')).toBe('');
    expect(PINNED_QUESTION_EMPTY_PREVIEW.length).toBeGreaterThan(0);
  });
});
