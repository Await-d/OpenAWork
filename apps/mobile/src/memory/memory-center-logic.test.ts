import { describe, expect, it } from 'vitest';
import type { MemoryEntry, MemoryMaintenanceReport } from '@openAwork/web-client';
import {
  describeAutoAppliedLine,
  describeExpiryRisk,
  describeScope,
  formatConfidence,
  formatRelativeTime,
  formatRevisionSnapshot,
  formatTimestamp,
  getExpiryRisk,
  isValidChannelChatScopeId,
  maintenanceKindLabel,
  memoryConfirmationLabel,
  memoryLifecycleLabel,
  memoryLifecycleTone,
  memorySourceLabel,
  memoryTypeLabel,
  proposalActionLabel,
  proposalOriginLabel,
  proposalStatusLabel,
  proposalStatusTone,
  relationKindLabel,
  revisionOperationLabel,
  revisionOriginLabel,
  scopeTypeLabel,
} from './labels';
import {
  buildCreateMemoryPayload,
  buildProposalDecisionInput,
  buildRuleProposalPayload,
  buildUpdateMemoryPayload,
  decodeBase64Url,
  parseMemoryForm,
  tokenOwner,
  type MemoryFormValues,
} from './forms';
import {
  buildMemoryListQuery,
  formatCountLabel,
  hasMoreRevisions,
  mergeById,
  mergeRevisionPage,
  shouldLoadMore,
  shouldLoadMoreProposals,
  sortRevisionsDescending,
} from './pagination';
import { errorMessage, extractMemoryFromMutation } from './responses';

function memoryEntry(overrides: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: 'm1',
    type: 'fact',
    key: 'editor',
    value: 'vim',
    source: 'manual',
    confidence: 1,
    priority: 50,
    workspaceRoot: null,
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    revision: 1,
    lifecycle: 'active',
    ...overrides,
  };
}

const BASE_MEMORY_FORM: MemoryFormValues = {
  type: 'preference',
  key: '  editor  ',
  value: '  vim  ',
  priority: '',
  confidence: '',
  enabled: true,
};

describe('memory labels and formatting', () => {
  it('renders known labels and safe fallbacks for unknown values', () => {
    expect(memoryTypeLabel('preference')).toBe('偏好');
    expect(memoryTypeLabel('legacy_type')).toBe('legacy_type');
    expect(memoryTypeLabel('   ')).toBe('未知类型');
    expect(memorySourceLabel('auto_extracted')).toBe('自动提取');
    expect(memorySourceLabel('custom')).toBe('custom');
    expect(scopeTypeLabel('user')).toBe('个人');
    expect(scopeTypeLabel('channel_chat')).toBe('渠道对话');
    expect(proposalActionLabel('merge')).toBe('合并');
    expect(proposalStatusLabel('deferred')).toBe('候选池');
    expect(proposalOriginLabel('maintenance')).toBe('周期整理');
    expect(relationKindLabel('conflict')).toBe('冲突');
    expect(revisionOperationLabel('rollback')).toBe('回滚');
    expect(revisionOriginLabel('periodic')).toBe('周期整理');
    expect(maintenanceKindLabel('daily_patrol')).toBe('每日巡检');
    expect(maintenanceKindLabel(null)).toBe('周期整理');
    expect(maintenanceKindLabel('unknown_kind')).toBe('周期整理');
  });

  it('maps lifecycle, confirmation, and proposal status tones', () => {
    expect(memoryLifecycleLabel('active')).toBe('生效中');
    expect(memoryLifecycleLabel(undefined)).toBeNull();
    expect(memoryLifecycleLabel('custom')).toBe('custom');
    expect(memoryLifecycleTone('active')).toBe('success');
    expect(memoryLifecycleTone('superseded')).toBe('warning');
    expect(memoryLifecycleTone('archived')).toBe('muted');
    expect(memoryConfirmationLabel('proposal')).toBe('提议确认');
    expect(memoryConfirmationLabel(null)).toBeNull();
    expect(proposalStatusTone('pending')).toBe('warning');
    expect(proposalStatusTone('applied')).toBe('success');
    expect(proposalStatusTone('conflicted')).toBe('danger');
    expect(proposalStatusTone('expired')).toBe('muted');
  });

  it('describes scope and formats timestamps', () => {
    expect(describeScope({ type: 'workspace', id: 'proj-1' })).toBe('项目 · proj-1');
    expect(describeScope({ type: 'user', id: '  ' })).toBe('个人');
    expect(describeScope(null)).toBe('未指定作用域');

    const local = new Date(2026, 0, 2, 3, 4, 5);
    expect(formatTimestamp(local.toISOString())).toBe('2026-01-02 03:04');
    expect(formatTimestamp(null)).toBe('—');
    expect(formatTimestamp('not-a-date')).toBe('not-a-date');

    const now = Date.parse('2026-06-01T12:00:00.000Z');
    expect(formatRelativeTime(new Date(now - 2 * 3_600_000).toISOString(), now)).toBe('2小时前');
    expect(formatRelativeTime(new Date(now + 2 * 86_400_000).toISOString(), now)).toBe('2天后');
    expect(formatRelativeTime(new Date(now - 10_000).toISOString(), now)).toBe('刚刚');
    expect(formatRelativeTime(null, now)).toBe('未设置');
    expect(formatRelativeTime('bad', now)).toBe('bad');
  });

  it('formats confidence, expiry, snapshots, and auto-applied lines', () => {
    expect(formatConfidence(0.634)).toBe('63%');
    expect(formatConfidence(1.7)).toBe('100%');
    expect(formatConfidence(Number.NaN)).toBe('—');

    const now = Date.parse('2026-06-01T12:00:00.000Z');
    const expired = new Date(now - 1_000).toISOString();
    const soon = new Date(now + 3_600_000).toISOString();
    const later = new Date(now + 3 * 86_400_000).toISOString();
    expect(getExpiryRisk(expired, now)).toBe('expired');
    expect(getExpiryRisk(soon, now)).toBe('soon');
    expect(getExpiryRisk(later, now)).toBe('ok');
    expect(getExpiryRisk(null, now)).toBe('none');
    expect(getExpiryRisk('bad', now)).toBe('none');
    expect(describeExpiryRisk('expired')).toContain('已过期');
    expect(describeExpiryRisk('none')).toContain('无有效期');

    expect(formatRevisionSnapshot(null)).toBe('不存在');
    expect(formatRevisionSnapshot(memoryEntry({ key: 'k', value: 'v', enabled: false }))).toBe(
      'k = v（已停用）',
    );

    expect(describeAutoAppliedLine(null)).toBeNull();
    const report: MemoryMaintenanceReport = {
      kind: 'daily_patrol',
      checked: 10,
      proposalsCreated: 5,
      expiredProposals: 1,
      autoApplied: 2,
      duplicates: 1,
      conflicts: 0,
      transient: 0,
      notes: [],
    };
    expect(describeAutoAppliedLine(report)).toContain('整理产出 5 条提议，其中 2 条');
    expect(describeAutoAppliedLine({ ...report, autoApplied: 0 })).toBeNull();
    expect(describeAutoAppliedLine({ ...report, proposalsCreated: 0, autoApplied: 2 })).toContain(
      '本次整理有 2 条',
    );
  });

  it('validates channel_chat scope id shape', () => {
    expect(isValidChannelChatScopeId('channel:telegram:chat:123')).toBe(true);
    expect(isValidChannelChatScopeId('channel:telegram:123')).toBe(false);
    expect(isValidChannelChatScopeId('team:chat:1')).toBe(false);
  });
});

describe('memory form validation and payloads', () => {
  it('builds a create payload with trimmed fields and only provided optionals', () => {
    const result = buildCreateMemoryPayload(BASE_MEMORY_FORM);
    expect(result).toEqual({
      ok: true,
      payload: { type: 'preference', key: 'editor', value: 'vim', source: 'manual' },
    });

    const withOptionals = buildCreateMemoryPayload({
      ...BASE_MEMORY_FORM,
      priority: ' 80 ',
      confidence: '0.75',
    });
    expect(withOptionals).toEqual({
      ok: true,
      payload: {
        type: 'preference',
        key: 'editor',
        value: 'vim',
        source: 'manual',
        priority: 80,
        confidence: 0.75,
      },
    });
  });

  it('rejects invalid memory fields with field-specific messages', () => {
    const empty = parseMemoryForm({ ...BASE_MEMORY_FORM, key: '   ', value: '' });
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.errors.key).toBeDefined();
      expect(empty.errors.value).toBeDefined();
    }

    const tooLong = parseMemoryForm({
      ...BASE_MEMORY_FORM,
      key: 'k'.repeat(201),
      value: 'v'.repeat(4001),
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.errors.key).toContain('200');
      expect(tooLong.errors.value).toContain('4000');
    }

    const badPriority = parseMemoryForm({ ...BASE_MEMORY_FORM, priority: '101' });
    expect(badPriority.ok).toBe(false);
    if (!badPriority.ok) expect(badPriority.errors.priority).toContain('0–100');
    expect(parseMemoryForm({ ...BASE_MEMORY_FORM, priority: '1.5' }).ok).toBe(false);
    expect(parseMemoryForm({ ...BASE_MEMORY_FORM, priority: '-1' }).ok).toBe(false);
    expect(parseMemoryForm({ ...BASE_MEMORY_FORM, priority: '0' }).ok).toBe(true);
    expect(parseMemoryForm({ ...BASE_MEMORY_FORM, priority: '100' }).ok).toBe(true);

    const badConfidence = parseMemoryForm({ ...BASE_MEMORY_FORM, confidence: '1.2' });
    expect(badConfidence.ok).toBe(false);
    if (!badConfidence.ok) expect(badConfidence.errors.confidence).toContain('0–1');
    expect(parseMemoryForm({ ...BASE_MEMORY_FORM, confidence: 'abc' }).ok).toBe(false);
  });

  it('builds update payload with enabled and optimistic expectedRevision', () => {
    const result = buildUpdateMemoryPayload(
      { ...BASE_MEMORY_FORM, enabled: false, priority: '10' },
      4,
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        type: 'preference',
        key: 'editor',
        value: 'vim',
        enabled: false,
        priority: 10,
        expectedRevision: 4,
      },
    });
    const noRevision = buildUpdateMemoryPayload(BASE_MEMORY_FORM);
    expect(noRevision.ok).toBe(true);
    if (noRevision.ok) {
      expect('expectedRevision' in noRevision.payload).toBe(false);
    }
  });

  it('decodes base64url JWT payloads and extracts sub', () => {
    expect(decodeBase64Url('')).toBe('');
    expect(decodeBase64Url('a')).toBeNull();
    expect(decodeBase64Url('@@@@')).toBeNull();
    const payload = Buffer.from(JSON.stringify({ sub: 'user-123' }), 'utf8').toString('base64url');
    expect(decodeBase64Url(payload)).toBe('{"sub":"user-123"}');
    expect(tokenOwner(`header.${payload}.sig`)).toBe('user-123');

    const unicodePayload = Buffer.from(JSON.stringify({ sub: '用户-1' }), 'utf8').toString(
      'base64url',
    );
    expect(tokenOwner(`header.${unicodePayload}.sig`)).toBe('用户-1');

    expect(tokenOwner(null)).toBeNull();
    expect(tokenOwner('only-one-part')).toBeNull();
    expect(tokenOwner('header.@@@.sig')).toBeNull();
    expect(
      tokenOwner(`header.${Buffer.from('{"sub":"  "}', 'utf8').toString('base64url')}.sig`),
    ).toBeNull();
    expect(
      tokenOwner(`header.${Buffer.from('{"other":1}', 'utf8').toString('base64url')}.sig`),
    ).toBeNull();
    expect(
      tokenOwner(`header.${Buffer.from('not-json', 'utf8').toString('base64url')}.sig`),
    ).toBeNull();
  });

  it('validates rule proposals and aligns scope ownership rules', () => {
    const personal = buildRuleProposalPayload(
      { scopeType: 'user', scopeId: 'ignored', name: ' 提交规范 ', body: ' 使用中文 ' },
      'owner-1',
    );
    expect(personal).toEqual({
      ok: true,
      payload: {
        scope: { type: 'user', id: 'owner-1' },
        name: '提交规范',
        body: '使用中文',
        expectedRevision: 0,
      },
    });

    const edited = buildRuleProposalPayload(
      { scopeType: 'workspace', scopeId: ' proj-1 ', name: 'n', body: 'b' },
      null,
      3,
    );
    expect(edited).toEqual({
      ok: true,
      payload: {
        scope: { type: 'workspace', id: 'proj-1' },
        name: 'n',
        body: 'b',
        expectedRevision: 3,
      },
    });

    const noOwner = buildRuleProposalPayload(
      { scopeType: 'user', scopeId: '', name: 'n', body: 'b' },
      null,
    );
    expect(noOwner.ok).toBe(false);
    if (!noOwner.ok) expect(noOwner.errors.scopeId).toContain('当前账号');

    const missingScopeId = buildRuleProposalPayload(
      { scopeType: 'team', scopeId: '  ', name: 'n', body: 'b' },
      'owner',
    );
    expect(missingScopeId.ok).toBe(false);
    if (!missingScopeId.ok) expect(missingScopeId.errors.scopeId).toContain('作用域标识');

    const badChannel = buildRuleProposalPayload(
      { scopeType: 'channel_chat', scopeId: 'channel:telegram:123', name: 'n', body: 'b' },
      'owner',
    );
    expect(badChannel.ok).toBe(false);
    if (!badChannel.ok) expect(badChannel.errors.scopeId).toContain('channel:');
    expect(
      buildRuleProposalPayload(
        {
          scopeType: 'channel_chat',
          scopeId: 'channel:telegram:chat:123',
          name: 'n',
          body: 'b',
        },
        'owner',
      ).ok,
    ).toBe(true);

    const emptyText = buildRuleProposalPayload(
      { scopeType: 'user', scopeId: '', name: '  ', body: '' },
      'owner',
    );
    expect(emptyText.ok).toBe(false);
    if (!emptyText.ok) {
      expect(emptyText.errors.name).toBeDefined();
      expect(emptyText.errors.body).toBeDefined();
    }

    const tooLong = buildRuleProposalPayload(
      { scopeType: 'user', scopeId: '', name: 'n'.repeat(201), body: 'b'.repeat(8001) },
      'owner',
    );
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) {
      expect(tooLong.errors.name).toContain('200');
      expect(tooLong.errors.body).toContain('8000');
    }
  });

  it('builds proposal decision inputs with the target expectedRevision', () => {
    expect(buildProposalDecisionInput('approve', { expectedRevision: 4 })).toEqual({
      decision: 'approve',
      expectedRevision: 4,
    });
    expect(buildProposalDecisionInput('approve', { expectedRevision: null })).toEqual({
      decision: 'approve',
    });
    expect(
      buildProposalDecisionInput('reject', { expectedRevision: 2 }, { keepOriginal: true }),
    ).toEqual({ decision: 'reject', expectedRevision: 2, keepOriginal: true });
    expect(
      buildProposalDecisionInput('approve', { expectedRevision: 2 }, { keepOriginal: true }),
    ).toEqual({ decision: 'approve', expectedRevision: 2 });
    expect(
      buildProposalDecisionInput('reject', { expectedRevision: null }, { note: '  no  ' }),
    ).toEqual({ decision: 'reject', note: 'no' });
    expect(
      buildProposalDecisionInput('reject', { expectedRevision: null }, { note: '   ' }),
    ).toEqual({ decision: 'reject' });
    expect(
      buildProposalDecisionInput('approve', { expectedRevision: 1 }, { payload: { key: 'k' } }),
    ).toEqual({ decision: 'approve', expectedRevision: 1, payload: { key: 'k' } });
  });
});

describe('pagination and merge helpers', () => {
  it('builds memory list queries with trimmed search and normalized offset', () => {
    expect(buildMemoryListQuery('  vim  ', 20)).toEqual({ search: 'vim', limit: 20, offset: 20 });
    expect(buildMemoryListQuery('   ', 0)).toEqual({ limit: 20, offset: 0 });
    expect(buildMemoryListQuery('x', -5, 10)).toEqual({ search: 'x', limit: 10, offset: 0 });
    expect(buildMemoryListQuery('x', 3.9)).toEqual({ search: 'x', limit: 20, offset: 3 });
  });

  it('merges pages by id without duplicating entries', () => {
    const first = [memoryEntry({ id: 'a' }), memoryEntry({ id: 'b' })];
    const second = [memoryEntry({ id: 'b' }), memoryEntry({ id: 'c' })];
    expect(mergeById(first, second).map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('decides load-more from totals safely', () => {
    expect(shouldLoadMore(20, 45)).toBe(true);
    expect(shouldLoadMore(45, 45)).toBe(false);
    expect(shouldLoadMore(0, 0)).toBe(false);
    expect(shouldLoadMore(Number.NaN, 10)).toBe(false);
    expect(shouldLoadMoreProposals(20, 30, 20)).toBe(true);
    expect(shouldLoadMoreProposals(30, 30, 10)).toBe(false);
    expect(shouldLoadMoreProposals(20, null, 20)).toBe(true);
    expect(shouldLoadMoreProposals(20, null, 19)).toBe(false);
  });

  it('sorts and merges revisions descending without mutating input', () => {
    const input = [
      { id: 'a', revision: 1 },
      { id: 'b', revision: 3 },
      { id: 'c', revision: 2 },
    ];
    expect(sortRevisionsDescending(input).map((item) => item.id)).toEqual(['b', 'c', 'a']);
    expect(input.map((item) => item.id)).toEqual(['a', 'b', 'c']);

    const merged = mergeRevisionPage(
      [
        { id: 'b', revision: 3 },
        { id: 'a', revision: 1 },
      ],
      [
        { id: 'b', revision: 3 },
        { id: 'c', revision: 2 },
        { id: 'd', revision: 4 },
      ],
    );
    expect(merged.map((item) => item.id)).toEqual(['d', 'b', 'c', 'a']);
  });

  it('infers revision page availability and formats counts', () => {
    expect(hasMoreRevisions(20)).toBe(true);
    expect(hasMoreRevisions(19)).toBe(false);
    expect(hasMoreRevisions(10, 10)).toBe(true);
    expect(formatCountLabel(12, 30)).toBe('已显示 12 / 共 30 条');
    expect(formatCountLabel(-1, -2)).toBe('已显示 0 / 共 0 条');
  });
});

describe('response helpers', () => {
  it('extracts memory entries from create/update responses', () => {
    const entry = memoryEntry();
    expect(extractMemoryFromMutation({ memory: entry })?.id).toBe('m1');
    expect(extractMemoryFromMutation({ memory: { id: 'm2', key: 'k', value: 'v' } })).toMatchObject(
      {
        id: 'm2',
      },
    );
    expect(extractMemoryFromMutation({ memory: null })).toBeNull();
    expect(extractMemoryFromMutation({ memory: { id: '', key: 'k', value: 'v' } })).toBeNull();
    expect(extractMemoryFromMutation({ memory: { id: 'm1', key: 1, value: 'v' } })).toBeNull();
    expect(extractMemoryFromMutation(null)).toBeNull();
    expect(extractMemoryFromMutation([])).toBeNull();
  });

  it('normalizes error messages with a fallback', () => {
    expect(errorMessage(new Error('  网络失败  '), 'fallback')).toBe('网络失败');
    expect(errorMessage(new Error('   '), 'fallback')).toBe('fallback');
    expect(errorMessage('oops', 'fallback')).toBe('fallback');
  });
});
