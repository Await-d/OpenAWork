import { describe, expect, it } from 'vitest';
import type {
  PromptSnippet,
  PromptSnippetGroup,
  PromptSnippetVersion,
} from '@openAwork/web-client';
import {
  buildCreateGroupInput,
  buildCreateSnippetInput,
  buildDeleteGroupConfirmMessage,
  buildDeleteSnippetConfirmMessage,
  buildGroupNameMap,
  buildRestoreVersionConfirmMessage,
  buildUpdateGroupInput,
  buildUpdateSnippetInput,
  countSnippetsByGroup,
  countSnippetsInGroup,
  describeVersionSource,
  filterSnippets,
  formatContentPreview,
  formatLocalDateTime,
  formatSnippetUpdatedAt,
  formatVersionLabel,
  MAX_GROUP_NAME_LENGTH,
  MAX_SNIPPET_TITLE_LENGTH,
  normalizeGroupName,
  normalizeSnippetContent,
  normalizeSnippetTitle,
  resolveGroupName,
  sortGroups,
  sortSnippets,
  sortVersionsDescending,
  tokenizeSnippetQuery,
  UNKNOWN_GROUP_NAME,
  validateGroupName,
  validateSnippetDraft,
  VERSION_SOURCE_LABELS,
} from './prompt-snippets';

function makeGroup(overrides: Partial<PromptSnippetGroup> = {}): PromptSnippetGroup {
  return {
    id: 'group-1',
    userId: 'user-1',
    name: '常用',
    order: 0,
    createdAt: '2026-01-01 00:00:00',
    updatedAt: '2026-01-01 00:00:00',
    ...overrides,
  };
}

function makeSnippet(overrides: Partial<PromptSnippet> = {}): PromptSnippet {
  return {
    id: 'snippet-1',
    userId: 'user-1',
    groupId: 'group-1',
    title: '代码审查',
    content: '请仔细审查以下代码并指出潜在问题。',
    order: 0,
    createdAt: '2026-01-01 00:00:00',
    updatedAt: '2026-01-02 03:04:05',
    ...overrides,
  };
}

function makeVersion(overrides: Partial<PromptSnippetVersion> = {}): PromptSnippetVersion {
  return {
    id: 'version-1',
    snippetId: 'snippet-1',
    userId: 'user-1',
    version: 1,
    title: '代码审查',
    content: '请仔细审查以下代码。',
    source: 'created',
    createdAt: '2026-01-01 00:00:00',
    ...overrides,
  };
}

describe('normalization', () => {
  it('trims group names, titles and content', () => {
    expect(normalizeGroupName('  分组  ')).toBe('分组');
    expect(normalizeSnippetTitle('\n标题\t')).toBe('标题');
    expect(normalizeSnippetContent('  内容\n')).toBe('内容');
  });
});

describe('validateGroupName', () => {
  it('rejects blank names', () => {
    expect(validateGroupName('   ')).toEqual({ ok: false, error: '分组名称不能为空。' });
  });

  it('rejects names longer than the limit', () => {
    const result = validateGroupName('a'.repeat(MAX_GROUP_NAME_LENGTH + 1));
    expect(result).toEqual({
      ok: false,
      error: `分组名称不能超过 ${MAX_GROUP_NAME_LENGTH} 个字符。`,
    });
  });

  it('accepts and trims valid names', () => {
    expect(validateGroupName('  我的分组  ')).toEqual({ ok: true, name: '我的分组' });
  });
});

describe('validateSnippetDraft', () => {
  const groups = [makeGroup()];

  it('collects all field errors', () => {
    const result = validateSnippetDraft({ title: '  ', content: '\n', groupId: '' }, groups);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual({
      title: '标题不能为空。',
      content: '提示词内容不能为空。',
      groupId: '请选择分组。',
    });
  });

  it('rejects titles over the limit', () => {
    const result = validateSnippetDraft(
      { title: 'x'.repeat(MAX_SNIPPET_TITLE_LENGTH + 1), content: '内容', groupId: 'group-1' },
      groups,
    );
    expect(result.ok).toBe(false);
    expect(result.errors.title).toBe(`标题不能超过 ${MAX_SNIPPET_TITLE_LENGTH} 个字符。`);
  });

  it('rejects unknown groups', () => {
    const result = validateSnippetDraft(
      { title: '标题', content: '内容', groupId: 'missing' },
      groups,
    );
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual({ groupId: '所选分组不存在。' });
  });

  it('returns normalized values for valid drafts', () => {
    const result = validateSnippetDraft(
      { title: '  标题  ', content: '  内容  ', groupId: ' group-1 ' },
      groups,
    );
    expect(result).toEqual({
      ok: true,
      value: { title: '标题', content: '内容', groupId: 'group-1' },
      errors: {},
    });
  });
});

describe('payload builders', () => {
  it('builds group inputs with trimmed names', () => {
    expect(buildCreateGroupInput('  分组  ')).toEqual({ name: '分组' });
    expect(buildUpdateGroupInput('  新名字  ')).toEqual({ name: '新名字' });
  });

  it('builds snippet inputs with trimmed fields', () => {
    const draft = { title: ' 标题 ', content: ' 内容 ', groupId: ' group-1 ' };
    expect(buildCreateSnippetInput(draft)).toEqual({
      groupId: 'group-1',
      title: '标题',
      content: '内容',
    });
    expect(buildUpdateSnippetInput(draft)).toEqual({
      groupId: 'group-1',
      title: '标题',
      content: '内容',
    });
  });
});

describe('ordering', () => {
  it('sorts groups by order, createdAt then name without mutating input', () => {
    const groups = [
      makeGroup({ id: 'b', name: 'B', order: 1, createdAt: '2026-01-02 00:00:00' }),
      makeGroup({ id: 'a', name: 'A', order: 1, createdAt: '2026-01-01 00:00:00' }),
      makeGroup({ id: 'first', name: 'First', order: 0 }),
    ];
    const sorted = sortGroups(groups);
    expect(sorted.map((group) => group.id)).toEqual(['first', 'a', 'b']);
    expect(groups.map((group) => group.id)).toEqual(['b', 'a', 'first']);
  });

  it('sorts snippets by order, createdAt then title without mutating input', () => {
    const snippets = [
      makeSnippet({ id: 'c', title: 'C', order: 2 }),
      makeSnippet({ id: 'b', title: 'B', order: 1, createdAt: '2026-01-02 00:00:00' }),
      makeSnippet({ id: 'a', title: 'A', order: 1, createdAt: '2026-01-01 00:00:00' }),
    ];
    const sorted = sortSnippets(snippets);
    expect(sorted.map((snippet) => snippet.id)).toEqual(['a', 'b', 'c']);
    expect(snippets.map((snippet) => snippet.id)).toEqual(['c', 'b', 'a']);
  });

  it('sorts versions newest first without mutating input', () => {
    const versions = [
      makeVersion({ id: 'v1', version: 1 }),
      makeVersion({ id: 'v3', version: 3 }),
      makeVersion({ id: 'v2', version: 2 }),
    ];
    expect(sortVersionsDescending(versions).map((version) => version.version)).toEqual([3, 2, 1]);
    expect(versions.map((version) => version.version)).toEqual([1, 3, 2]);
  });
});

describe('group helpers', () => {
  it('builds a group name map and resolves names', () => {
    const groups = [makeGroup(), makeGroup({ id: 'group-2', name: '写作' })];
    expect(buildGroupNameMap(groups).get('group-2')).toBe('写作');
    expect(resolveGroupName(groups, 'group-2')).toBe('写作');
    expect(resolveGroupName(groups, 'missing')).toBe(UNKNOWN_GROUP_NAME);
  });

  it('counts snippets per group', () => {
    const snippets = [
      makeSnippet({ id: 's1', groupId: 'group-1' }),
      makeSnippet({ id: 's2', groupId: 'group-1' }),
      makeSnippet({ id: 's3', groupId: 'group-2' }),
    ];
    const counts = countSnippetsByGroup(snippets);
    expect(counts.get('group-1')).toBe(2);
    expect(counts.get('group-2')).toBe(1);
    expect(counts.get('missing')).toBeUndefined();
    expect(countSnippetsInGroup(snippets, 'group-1')).toBe(2);
    expect(countSnippetsInGroup(snippets, 'missing')).toBe(0);
  });
});

describe('filterSnippets', () => {
  const groups = [
    makeGroup({ id: 'group-1', name: '开发' }),
    makeGroup({ id: 'group-2', name: 'Writing' }),
  ];
  const snippets = [
    makeSnippet({
      id: 's1',
      groupId: 'group-1',
      title: '代码审查',
      content: '请检查 TypeScript 类型',
    }),
    makeSnippet({
      id: 's2',
      groupId: 'group-2',
      title: '润色',
      content: 'Rewrite the paragraph in English',
    }),
  ];

  it('filters by group id', () => {
    expect(filterSnippets(snippets, { groupId: 'group-2' }).map((s) => s.id)).toEqual(['s2']);
    expect(filterSnippets(snippets, { groupId: null }).map((s) => s.id)).toEqual(['s1', 's2']);
  });

  it('matches every query token across title, content and group name', () => {
    expect(filterSnippets(snippets, { query: 'typescript 审查', groups }).map((s) => s.id)).toEqual(
      ['s1'],
    );
    expect(filterSnippets(snippets, { query: 'writing english', groups }).map((s) => s.id)).toEqual(
      ['s2'],
    );
    expect(filterSnippets(snippets, { query: '开发', groups }).map((s) => s.id)).toEqual(['s1']);
  });

  it('returns all snippets for a blank query and nothing for an unmatched one', () => {
    expect(filterSnippets(snippets, { query: '   ' }).map((s) => s.id)).toEqual(['s1', 's2']);
    expect(filterSnippets(snippets, { query: '不存在', groups })).toEqual([]);
  });

  it('does not search group names when groups are omitted', () => {
    expect(filterSnippets(snippets, { query: '开发' })).toEqual([]);
  });

  it('preserves input order', () => {
    const reversed = [...snippets].reverse();
    expect(filterSnippets(reversed, { groups }).map((s) => s.id)).toEqual(['s2', 's1']);
  });
});

describe('tokenizeSnippetQuery', () => {
  it('splits on whitespace, lowercases and drops empty tokens', () => {
    expect(tokenizeSnippetQuery('  Hello   WORLD  ')).toEqual(['hello', 'world']);
    expect(tokenizeSnippetQuery('   ')).toEqual([]);
  });
});

describe('labels and previews', () => {
  it('describes version sources', () => {
    expect(describeVersionSource('created')).toBe(VERSION_SOURCE_LABELS.created);
    expect(describeVersionSource('updated')).toBe(VERSION_SOURCE_LABELS.updated);
    expect(describeVersionSource('restored')).toBe(VERSION_SOURCE_LABELS.restored);
    expect(describeVersionSource('custom')).toBe('custom');
    expect(describeVersionSource('   ')).toBe('未知来源');
  });

  it('formats version labels', () => {
    expect(formatVersionLabel(3)).toBe('v3');
  });

  it('collapses whitespace and truncates content previews', () => {
    expect(formatContentPreview('  a\n\n b\tc  ')).toBe('a b c');
    expect(formatContentPreview('')).toBe('');
    expect(formatContentPreview('abcdef', 4)).toBe('abc…');
    expect(formatContentPreview('abcd', 4)).toBe('abcd');
    expect(formatContentPreview('abc', 1)).toBe('…');
    expect(formatContentPreview('abc', 0)).toBe('');
  });
});

describe('date formatting', () => {
  it('formats ISO timestamps in local time', () => {
    const local = new Date(2026, 0, 2, 3, 4, 5);
    expect(formatLocalDateTime(local.toISOString())).toBe('2026-01-02 03:04');
    expect(formatSnippetUpdatedAt(local.toISOString())).toBe('更新于 2026-01-02 03:04');
  });

  it('treats SQLite space-separated timestamps as UTC', () => {
    const parsed = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    const pad = (n: number) => String(n).padStart(2, '0');
    const expected = `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(
      parsed.getDate(),
    )} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
    expect(formatLocalDateTime('2026-01-02 03:04:05')).toBe(expected);
  });

  it('handles invalid or empty timestamps', () => {
    expect(formatLocalDateTime('')).toBe('—');
    expect(formatLocalDateTime('not-a-date')).toBe('—');
    expect(formatSnippetUpdatedAt('not-a-date')).toBe('更新时间未知');
  });
});

describe('confirmation copy', () => {
  it('explains cascade deletion for groups', () => {
    expect(buildDeleteGroupConfirmMessage('开发', 2)).toBe(
      '确认删除分组「开发」？分组内的 2 个提示词及其版本历史将被一并删除，此操作不可撤销。',
    );
    expect(buildDeleteGroupConfirmMessage('开发', 0)).toBe(
      '确认删除分组「开发」？该分组下暂无提示词，此操作不可撤销。',
    );
    expect(buildDeleteGroupConfirmMessage('开发')).toBe(
      '确认删除分组「开发」？分组内的所有提示词及其版本历史将被一并删除，此操作不可撤销。',
    );
  });

  it('explains history deletion for snippets', () => {
    expect(buildDeleteSnippetConfirmMessage('日报')).toBe(
      '确认删除提示词「日报」？其版本历史也会被一并删除，此操作不可撤销。',
    );
  });

  it('explains restore behavior', () => {
    expect(buildRestoreVersionConfirmMessage('日报', 2)).toBe(
      '确认将「日报」恢复到 v2？当前标题和内容将被该版本覆盖，并作为新版本记录。',
    );
  });
});
