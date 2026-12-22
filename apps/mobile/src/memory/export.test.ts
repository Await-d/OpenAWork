import { describe, expect, it } from 'vitest';
import type { MemoryEntry } from '@openAwork/web-client';
import {
  buildMemoryExportPayload,
  buildMemoryExportShareContent,
  collectMemoriesForExport,
  MEMORY_EXPORT_MAX_MESSAGE_CHARS,
  type ExportMemoriesQuery,
} from './export';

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

function entries(...ids: string[]): MemoryEntry[] {
  return ids.map((id) => memoryEntry({ id, key: `key-${id}`, value: `value-${id}` }));
}

describe('collectMemoriesForExport', () => {
  it('accumulates multiple pages and propagates the trimmed search filter', async () => {
    const calls: ExportMemoriesQuery[] = [];
    const result = await collectMemoriesForExport(
      async (query) => {
        calls.push(query);
        if (query.offset === 0) return { memories: entries('1', '2'), total: 5 };
        if (query.offset === 2) return { memories: entries('3', '4'), total: 5 };
        return { memories: entries('5'), total: 5 };
      },
      { search: '  vim  ', pageSize: 2, maxEntries: 10 },
    );

    expect(result.memories.map((item) => item.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(result.total).toBe(5);
    expect(result.truncated).toBe(false);
    expect(result.pagesFetched).toBe(3);
    expect(result.stopReason).toBe('total-reached');
    expect(calls).toEqual([
      { search: 'vim', limit: 2, offset: 0 },
      { search: 'vim', limit: 2, offset: 2 },
      { search: 'vim', limit: 2, offset: 4 },
    ]);
  });

  it('omits the search parameter when no search term is applied', async () => {
    const calls: ExportMemoriesQuery[] = [];
    const result = await collectMemoriesForExport(
      async (query) => {
        calls.push(query);
        return { memories: entries('a'), total: 1 };
      },
      { search: '   ', pageSize: 50 },
    );

    expect(calls).toEqual([{ limit: 50, offset: 0 }]);
    const firstCall = calls[0];
    expect(firstCall).toBeDefined();
    if (firstCall) expect('search' in firstCall).toBe(false);
    expect(result.memories.map((item) => item.id)).toEqual(['a']);
  });

  it('returns an empty result for an empty memory list', async () => {
    let pagesFetched = 0;
    const result = await collectMemoriesForExport(async () => {
      pagesFetched += 1;
      return { memories: [], total: 0 };
    });

    expect(result).toEqual({
      memories: [],
      total: 0,
      truncated: false,
      pagesFetched: 1,
      stopReason: 'empty',
    });
    expect(pagesFetched).toBe(1);
  });

  it('terminates on a short page when the server does not report a positive total', async () => {
    const calls: ExportMemoriesQuery[] = [];
    const result = await collectMemoriesForExport(
      async (query) => {
        calls.push(query);
        return { memories: entries('a'), total: 0 };
      },
      { pageSize: 50 },
    );

    expect(result.memories.map((item) => item.id)).toEqual(['a']);
    expect(result.total).toBe(1);
    expect(result.truncated).toBe(false);
    expect(result.pagesFetched).toBe(1);
    expect(result.stopReason).toBe('short-page');
    expect(calls).toHaveLength(1);
  });

  it('keeps paging full pages when total is unavailable, then stops on the short page', async () => {
    const calls: ExportMemoriesQuery[] = [];
    const result = await collectMemoriesForExport(
      async (query) => {
        calls.push(query);
        if (query.offset === 0) return { memories: entries('1', '2'), total: 0 };
        if (query.offset === 2) return { memories: entries('3', '4'), total: 0 };
        return { memories: entries('5'), total: 0 };
      },
      { pageSize: 2 },
    );

    expect(calls.map((call) => call.offset)).toEqual([0, 2, 4]);
    expect(result.memories.map((item) => item.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(result.total).toBe(5);
    expect(result.stopReason).toBe('short-page');
  });

  it('caps the export at maxEntries and reports truncation', async () => {
    const calls: ExportMemoriesQuery[] = [];
    const result = await collectMemoriesForExport(
      async (query) => {
        calls.push(query);
        if (query.offset === 0) return { memories: entries('1', '2'), total: 10 };
        return { memories: entries('3', '4'), total: 10 };
      },
      { pageSize: 2, maxEntries: 3 },
    );

    expect(result.memories.map((item) => item.id)).toEqual(['1', '2', '3']);
    expect(result.truncated).toBe(true);
    expect(result.stopReason).toBe('cap');
    expect(result.total).toBe(10);
    expect(calls.map((call) => call.offset)).toEqual([0, 2]);
  });

  it('marks truncation when the cap lands exactly on a full page with more server total', async () => {
    const result = await collectMemoriesForExport(
      async () => ({ memories: entries('1', '2'), total: 5 }),
      { pageSize: 2, maxEntries: 2 },
    );

    expect(result.memories.map((item) => item.id)).toEqual(['1', '2']);
    expect(result.truncated).toBe(true);
    expect(result.stopReason).toBe('cap');
  });

  it('does not mark truncation when the cap exactly covers the whole result', async () => {
    const result = await collectMemoriesForExport(
      async () => ({ memories: entries('1', '2'), total: 2 }),
      { pageSize: 2, maxEntries: 2 },
    );

    expect(result.memories.map((item) => item.id)).toEqual(['1', '2']);
    expect(result.truncated).toBe(false);
    expect(result.stopReason).toBe('total-reached');
  });

  it('deduplicates entries across pages by id', async () => {
    const result = await collectMemoriesForExport(
      async (query) => {
        if (query.offset === 0) return { memories: entries('a', 'b'), total: 3 };
        return { memories: entries('b', 'c'), total: 3 };
      },
      { pageSize: 2 },
    );

    expect(result.memories.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(result.total).toBe(3);
    expect(result.stopReason).toBe('total-reached');
  });

  it('stops instead of looping forever when a page yields no new ids', async () => {
    const calls: ExportMemoriesQuery[] = [];
    const result = await collectMemoriesForExport(
      async (query) => {
        calls.push(query);
        return { memories: entries('a', 'b'), total: 100 };
      },
      { pageSize: 2 },
    );

    expect(calls.map((call) => call.offset)).toEqual([0, 2]);
    expect(result.memories.map((item) => item.id)).toEqual(['a', 'b']);
    expect(result.pagesFetched).toBe(2);
    expect(result.stopReason).toBe('no-new-ids');
    expect(result.truncated).toBe(false);
  });

  it('propagates fetch failures to the caller', async () => {
    await expect(
      collectMemoriesForExport(async () => {
        throw new Error('网络异常');
      }),
    ).rejects.toThrow('网络异常');
  });

  it('normalizes invalid page sizes and caps to defaults', async () => {
    const calls: ExportMemoriesQuery[] = [];
    await collectMemoriesForExport(
      async (query) => {
        calls.push(query);
        return { memories: [], total: 0 };
      },
      { pageSize: 0, maxEntries: -1 },
    );

    expect(calls).toEqual([{ limit: 50, offset: 0 }]);
  });
});

describe('memory export formatting', () => {
  it('builds a JSON payload with filter metadata and all memory fields', () => {
    const first = memoryEntry({
      id: 'm1',
      type: 'preference',
      key: 'editor',
      value: 'vim',
      source: 'manual',
      confidence: 0.9,
      priority: 80,
      workspaceRoot: '/repo',
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
      scope: { type: 'workspace', id: 'proj-1' },
      lifecycle: 'active',
      revision: 3,
      confirmationKind: 'manual',
      confirmedAt: '2026-01-02T00:00:00.000Z',
      changeSeq: 7,
      validUntil: '2027-01-01T00:00:00.000Z',
      supersededBy: null,
    });
    const second = memoryEntry({ id: 'm2', key: 'theme', value: 'dark' });

    const payload = buildMemoryExportPayload({
      exportedAt: '2026-12-19T12:00:00.000Z',
      search: '  editor  ',
      total: 5,
      truncated: true,
      memories: [first, second],
    });

    expect(payload).toMatchObject({
      exportedAt: '2026-12-19T12:00:00.000Z',
      search: 'editor',
      total: 5,
      exported: 2,
      truncated: true,
    });
    expect(payload.memories[0]).toEqual({
      id: 'm1',
      type: 'preference',
      key: 'editor',
      value: 'vim',
      source: 'manual',
      scope: { type: 'workspace', id: 'proj-1' },
      lifecycle: 'active',
      revision: 3,
      priority: 80,
      confidence: 0.9,
      enabled: true,
      workspaceRoot: '/repo',
      confirmationKind: 'manual',
      confirmedAt: '2026-01-02T00:00:00.000Z',
      changeSeq: 7,
      validUntil: '2027-01-01T00:00:00.000Z',
      supersededBy: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
    expect(payload.memories[1]).toMatchObject({
      id: 'm2',
      scope: null,
      lifecycle: 'active',
      revision: 1,
      confirmationKind: null,
      confirmedAt: null,
      changeSeq: null,
      validUntil: null,
      supersededBy: null,
    });
  });

  it('normalizes empty search to null and keeps total at least the exported count', () => {
    const payload = buildMemoryExportPayload({
      exportedAt: '2026-12-19T12:00:00.000Z',
      search: '   ',
      total: 0,
      memories: [memoryEntry({ id: 'm1' }), memoryEntry({ id: 'm2' })],
    });

    expect(payload.search).toBeNull();
    expect(payload.total).toBe(2);
    expect(payload.exported).toBe(2);
    expect(payload.truncated).toBe(false);
  });

  it('serializes share content as readable JSON with a summary title', () => {
    const payload = buildMemoryExportPayload({
      exportedAt: '2026-12-19T12:00:00.000Z',
      search: 'vim',
      total: 3,
      truncated: true,
      memories: [memoryEntry({ id: 'm1' })],
    });

    const content = buildMemoryExportShareContent(payload);
    expect(content.ok).toBe(true);
    if (content.ok) {
      expect(content.title).toContain('记忆导出');
      expect(content.title).toContain('搜索：vim');
      expect(content.title).toContain('1 条');
      expect(content.title).toContain('已截断');
      expect(JSON.parse(content.message)).toEqual(payload);
      expect(content.message).toContain('\n  "exportedAt"');
    }
  });

  it('omits search and truncation markers from the title when not applicable', () => {
    const payload = buildMemoryExportPayload({
      exportedAt: '2026-12-19T12:00:00.000Z',
      search: '',
      total: 1,
      memories: [memoryEntry({ id: 'm1' })],
    });

    const content = buildMemoryExportShareContent(payload);
    expect(content.ok).toBe(true);
    if (content.ok) {
      expect(content.title).toBe('记忆导出 · 1 条');
      expect(content.title).not.toContain('搜索');
      expect(content.title).not.toContain('已截断');
    }
  });

  it('reports a clear error when the share message exceeds the size limit', () => {
    const payload = buildMemoryExportPayload({
      exportedAt: '2026-12-19T12:00:00.000Z',
      total: 1,
      memories: [memoryEntry({ id: 'm1', value: 'x'.repeat(100) })],
    });

    const content = buildMemoryExportShareContent(payload, { maxChars: 20 });
    expect(content.ok).toBe(false);
    if (!content.ok) {
      expect(content.error).toContain('导出内容过大');
      expect(content.maxChars).toBe(20);
      expect(content.charCount).toBeGreaterThan(20);
    }
    expect(MEMORY_EXPORT_MAX_MESSAGE_CHARS).toBeGreaterThan(20);
  });
});
