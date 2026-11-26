// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import {
  TEAM_COMPOSER_DRAFT_MAX_SESSIONS,
  clearTeamComposerDraft,
  readTeamComposerDraft,
  resetTeamComposerDraftsForTest,
  writeTeamComposerDraft,
} from './team-composer-drafts.js';

beforeEach(() => {
  resetTeamComposerDraftsForTest();
});

describe('team-composer-drafts — 按会话隔离', () => {
  it('写入后可按会话读回，原始文本（含换行 / 首尾空格）不被改写', () => {
    const text = '  第一行\n第二行  ';
    writeTeamComposerDraft('s-a', text);

    expect(readTeamComposerDraft('s-a')).toBe(text);
  });

  it('会话之间互不串台', () => {
    writeTeamComposerDraft('s-a', 'A 的草稿');
    writeTeamComposerDraft('s-b', 'B 的草稿');

    expect(readTeamComposerDraft('s-a')).toBe('A 的草稿');
    expect(readTeamComposerDraft('s-b')).toBe('B 的草稿');
    expect(readTeamComposerDraft('s-c')).toBe('');
  });

  it('会话 id 首尾空白被归一化，不会变成两个桶', () => {
    writeTeamComposerDraft('  s-a  ', '带空格 id 的草稿');

    expect(readTeamComposerDraft('s-a')).toBe('带空格 id 的草稿');
  });
});

describe('team-composer-drafts — 空值与回收', () => {
  it('没有会话身份时既不写入也不读取，且不会形成公共桶', () => {
    writeTeamComposerDraft(null, '不该被缓存');
    writeTeamComposerDraft(undefined, '也不该被缓存');
    writeTeamComposerDraft('   ', '还是不该被缓存');

    expect(readTeamComposerDraft(null)).toBe('');
    expect(readTeamComposerDraft(undefined)).toBe('');
    expect(readTeamComposerDraft('   ')).toBe('');
    expect(readTeamComposerDraft('任意其它会话')).toBe('');
  });

  it('写入空串或纯空白等价于丢弃草稿（提交后 setInput("") 自动回收）', () => {
    writeTeamComposerDraft('s-a', '将被清掉的草稿');

    writeTeamComposerDraft('s-a', '');
    expect(readTeamComposerDraft('s-a')).toBe('');

    writeTeamComposerDraft('s-a', '又一条草稿');
    writeTeamComposerDraft('s-a', '  \n\t ');
    expect(readTeamComposerDraft('s-a')).toBe('');
  });

  it('clearTeamComposerDraft 只清目标会话', () => {
    writeTeamComposerDraft('s-a', 'A');
    writeTeamComposerDraft('s-b', 'B');

    clearTeamComposerDraft('s-a');

    expect(readTeamComposerDraft('s-a')).toBe('');
    expect(readTeamComposerDraft('s-b')).toBe('B');
  });
});

describe('team-composer-drafts — 容量上限', () => {
  it('超出上限时淘汰最久未写入的会话，缓存不会无界增长', () => {
    for (let index = 0; index <= TEAM_COMPOSER_DRAFT_MAX_SESSIONS; index += 1) {
      writeTeamComposerDraft(`s-${String(index)}`, `草稿 ${String(index)}`);
    }

    // 最早写入的 s-0 被淘汰，其余仍在。
    expect(readTeamComposerDraft('s-0')).toBe('');
    expect(readTeamComposerDraft('s-1')).toBe('草稿 1');
    expect(readTeamComposerDraft(`s-${String(TEAM_COMPOSER_DRAFT_MAX_SESSIONS)}`)).toBe(
      `草稿 ${String(TEAM_COMPOSER_DRAFT_MAX_SESSIONS)}`,
    );
  });

  it('重新写过的会话被视为「最近使用」，不会被当作最旧淘汰', () => {
    for (let index = 0; index < TEAM_COMPOSER_DRAFT_MAX_SESSIONS; index += 1) {
      writeTeamComposerDraft(`s-${String(index)}`, `草稿 ${String(index)}`);
    }
    // 把最旧的 s-0 重新写一次 → 它应排到末尾，此时最旧的是 s-1。
    writeTeamComposerDraft('s-0', '刷新后的草稿');
    writeTeamComposerDraft('s-new', '新会话的草稿');

    expect(readTeamComposerDraft('s-0')).toBe('刷新后的草稿');
    expect(readTeamComposerDraft('s-1')).toBe('');
  });
});
