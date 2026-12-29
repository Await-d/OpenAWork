import { describe, expect, it } from 'vitest';
import { collectComposerMentionHighlightRanges } from './composer-mention-highlights.js';
import { splitComposerHighlightSegments } from './composer-highlight-segments.js';

describe('collectComposerMentionHighlightRanges', () => {
  it('高亮文件 / Bot / SSH 引用，并把 SSH 端点括号一并纳入高亮', () => {
    const text =
      '请看 @src/a.ts 和 @值班助手 以及 @ssh:生产服务器 (deploy@prod.example.com:22) 谢谢';
    const highlighted = collectComposerMentionHighlightRanges(text).map((range) =>
      text.slice(range.start, range.end),
    );

    expect(highlighted).toEqual([
      '@src/a.ts',
      '@值班助手',
      '@ssh:生产服务器 (deploy@prod.example.com:22)',
    ]);
  });

  it('不把邮箱等 @ 前不是空白边界的片段当成引用', () => {
    const text = '联系 ops@example.com 或 @all';
    const highlighted = collectComposerMentionHighlightRanges(text).map((range) =>
      text.slice(range.start, range.end),
    );

    expect(highlighted).toEqual(['@all']);
  });

  it('没有端点的 @ssh: 引用只高亮 token 本身', () => {
    const text = '@ssh:prod 部署';
    const ranges = collectComposerMentionHighlightRanges(text);

    expect(ranges).toEqual([{ start: 0, end: 9 }]);
  });

  it('@ 菜单正在输入中的半截 token 也高亮', () => {
    expect(collectComposerMentionHighlightRanges('@ss', { start: 0, end: 3 })).toEqual([
      { start: 0, end: 3 },
    ]);
  });
});

describe('splitComposerHighlightSegments', () => {
  it('同一段文本里同时切出 / 与 @ 两类高亮片段', () => {
    expect(
      splitComposerHighlightSegments({
        text: '/git-master @src/a.ts 你好',
        slashTokens: ['/git-master'],
      }),
    ).toEqual([
      { text: '/git-master', kind: 'slash' },
      { text: ' ', kind: null },
      { text: '@src/a.ts', kind: 'mention' },
      { text: ' 你好', kind: null },
    ]);
  });

  it('@ 菜单打开时当前输入片段按 mention 高亮', () => {
    expect(
      splitComposerHighlightSegments({
        text: '@ss',
        slashTokens: [],
        mentionActiveRange: { start: 0, end: 3 },
      }),
    ).toEqual([{ text: '@ss', kind: 'mention' }]);
  });

  it('无高亮时整段作为普通文本返回；空文本返回空数组', () => {
    expect(splitComposerHighlightSegments({ text: '普通文本', slashTokens: [] })).toEqual([
      { text: '普通文本', kind: null },
    ]);
    expect(splitComposerHighlightSegments({ text: '', slashTokens: [] })).toEqual([]);
  });
});
