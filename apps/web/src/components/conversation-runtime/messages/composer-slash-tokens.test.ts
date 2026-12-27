import { describe, expect, it } from 'vitest';
import type { SlashCommandItem } from './composer.js';
import {
  buildComposerSlashTokenEntries,
  expandComposerSlashTokens,
  resolveComposerSlashTokenDeletion,
  splitComposerSlashHighlightSegments,
  toComposerSlashToken,
} from './composer-slash-tokens.js';

function slashItem(overrides: Partial<SlashCommandItem>): SlashCommandItem {
  return {
    id: 'skill:git-master',
    kind: 'slash',
    source: 'skill',
    type: 'insert',
    label: 'git-master',
    description: '',
    onSelect: async () => undefined,
    ...overrides,
  };
}

describe('composer-slash-tokens', () => {
  it('把展示 label 归一成斜杠 token', () => {
    expect(toComposerSlashToken('git-master')).toBe('/git-master');
    expect(toComposerSlashToken('/compact')).toBe('/compact');
    expect(toComposerSlashToken('Agentdocs Orchestrator')).toBe('/Agentdocs-Orchestrator');
    expect(toComposerSlashToken('   ')).toBe('');
  });

  it('目录条目生成 token 表，无 promptText 的条目也保留用于高亮', () => {
    const entries = buildComposerSlashTokenEntries([
      slashItem({
        id: 'skill:git-master',
        token: '/git-master',
        insertText: '/git-master ',
        promptText: '使用技能「git-master」：',
      }),
      slashItem({
        id: 'cmd:compact',
        source: 'command',
        label: 'compact',
        token: '/compact',
        insertText: '/compact ',
      }),
    ]);

    expect(entries).toEqual([
      {
        token: '/git-master',
        promptText: '使用技能「git-master」：',
        source: 'skill',
      },
      { token: '/compact', source: 'command' },
    ]);
  });

  it('发送前把命中的 token 展开成模型指令，并吞掉紧跟的一个空格', () => {
    const entries = buildComposerSlashTokenEntries([
      slashItem({
        token: '/git-master',
        insertText: '/git-master ',
        promptText: '使用技能「git-master」：',
      }),
    ]);

    expect(expandComposerSlashTokens('/git-master 帮我提交', entries)).toBe(
      '使用技能「git-master」：帮我提交',
    );
    expect(expandComposerSlashTokens('请 /git-master 帮我提交', entries)).toBe(
      '请 使用技能「git-master」：帮我提交',
    );
    expect(expandComposerSlashTokens('/git-master', entries)).toBe('使用技能「git-master」：');
    expect(expandComposerSlashTokens('普通消息', entries)).toBe('普通消息');
    expect(expandComposerSlashTokens('/unknown 消息', entries)).toBe('/unknown 消息');
  });

  it('连续 token 都能展开，未命中 token 表时原样返回', () => {
    const entries = buildComposerSlashTokenEntries([
      slashItem({
        token: '/git-master',
        promptText: '使用技能「git-master」：',
      }),
      slashItem({
        id: 'skill:tdd',
        label: 'tdd',
        token: '/tdd',
        promptText: '使用技能「tdd」：',
      }),
      slashItem({
        id: 'cmd:compact',
        source: 'command',
        label: 'compact',
        token: '/compact',
      }),
    ]);

    expect(expandComposerSlashTokens('/git-master /tdd 写测试', entries)).toBe(
      '使用技能「git-master」：使用技能「tdd」：写测试',
    );
    // 服务端命令没有 promptText：不展开，保持 /compact 原样交给命令匹配。
    expect(expandComposerSlashTokens('/compact', entries)).toBe('/compact');
    expect(expandComposerSlashTokens('/git-master', [])).toBe('/git-master');
  });

  it('高亮识别完整 token 与当前菜单正在输入的 token 区间', () => {
    const segments = splitComposerSlashHighlightSegments(
      '请 /git-master 帮我提交',
      ['/git-master'],
      null,
    );

    expect(segments).toEqual([
      { text: '请 ', highlighted: false },
      { text: '/git-master', highlighted: true },
      { text: ' 帮我提交', highlighted: false },
    ]);

    const active = splitComposerSlashHighlightSegments('你好 /gi', ['/git-master'], {
      start: 3,
      end: 6,
    });
    expect(active).toEqual([
      { text: '你好 ', highlighted: false },
      { text: '/gi', highlighted: true },
    ]);
  });

  it('高亮大小写不敏感、不命中路径片段，且重叠区间会合并', () => {
    expect(splitComposerSlashHighlightSegments('/Git-Master 任务', ['/git-master'], null)).toEqual([
      { text: '/Git-Master', highlighted: true },
      { text: ' 任务', highlighted: false },
    ]);

    // 路径里的 /foo 不是独立 token，不高亮。
    expect(splitComposerSlashHighlightSegments('src/foo', ['/foo'], null)).toEqual([
      { text: 'src/foo', highlighted: false },
    ]);

    const merged = splitComposerSlashHighlightSegments('/git-master 任务', ['/git-master'], {
      start: 0,
      end: 11,
    });
    expect(merged).toEqual([
      { text: '/git-master', highlighted: true },
      { text: ' 任务', highlighted: false },
    ]);
  });

  it('Backspace 在 token 内 / 尾部 / 尾随空格后整体删除 token 与空格', () => {
    const text = '/git-master 帮我提交';
    const tokens = ['/git-master'];

    // 光标在尾随空格后（选中后的默认落点）
    expect(
      resolveComposerSlashTokenDeletion(text, tokens, {
        key: 'Backspace',
        selectionStart: 12,
        selectionEnd: 12,
      }),
    ).toEqual({ start: 0, end: 12 });

    // 光标在 token 尾部（空格前）或在 token 内部
    expect(
      resolveComposerSlashTokenDeletion(text, tokens, {
        key: 'Backspace',
        selectionStart: 11,
        selectionEnd: 11,
      }),
    ).toEqual({ start: 0, end: 12 });
    expect(
      resolveComposerSlashTokenDeletion(text, tokens, {
        key: 'Backspace',
        selectionStart: 5,
        selectionEnd: 5,
      }),
    ).toEqual({ start: 0, end: 12 });

    // 光标在 token 开头：属于删前一个字符，不整体删 token
    expect(
      resolveComposerSlashTokenDeletion(text, tokens, {
        key: 'Backspace',
        selectionStart: 0,
        selectionEnd: 0,
      }),
    ).toBeNull();
  });

  it('Delete 在 token 开头 / 内部整体删除，且有选区或菜单输入时不介入', () => {
    const text = '请 /git-master 帮我提交';
    const tokens = ['/git-master'];

    expect(
      resolveComposerSlashTokenDeletion(text, tokens, {
        key: 'Delete',
        selectionStart: 2,
        selectionEnd: 2,
      }),
    ).toEqual({ start: 2, end: 14 });
    expect(
      resolveComposerSlashTokenDeletion(text, tokens, {
        key: 'Delete',
        selectionStart: 6,
        selectionEnd: 6,
      }),
    ).toEqual({ start: 2, end: 14 });

    // 有选区时交回原生删除
    expect(
      resolveComposerSlashTokenDeletion(text, tokens, {
        key: 'Backspace',
        selectionStart: 0,
        selectionEnd: 3,
      }),
    ).toBeNull();

    // 未识别的 token 不整体删除
    expect(
      resolveComposerSlashTokenDeletion('/git 帮我', ['/git-master'], {
        key: 'Backspace',
        selectionStart: 4,
        selectionEnd: 4,
      }),
    ).toBeNull();
  });
});
