import { describe, expect, it } from 'vitest';
import {
  extractSessionArtifacts,
  filterArtifactsAfterDelete,
  normalizeSessionArtifact,
  replaceSessionArtifact,
} from './session-artifacts';

describe('normalizeSessionArtifact', () => {
  it('归一化 title/name、size 与时间戳，并根据形状推断内容型产物', () => {
    expect(
      normalizeSessionArtifact({
        id: 'a-1',
        title: '架构图',
        type: 'image',
        mimeType: 'image/png',
        sizeBytes: 2048,
        createdAt: '2026-01-02T03:04:05Z',
      }),
    ).toEqual({
      id: 'a-1',
      name: '架构图',
      kind: 'content',
      type: 'image',
      mimeType: 'image/png',
      sizeBytes: 2048,
      createdAt: Date.parse('2026-01-02T03:04:05Z'),
    });
  });

  it('显式 kind 与 sessionId 优先于推断', () => {
    expect(
      normalizeSessionArtifact(
        { id: 'u-1', name: 'notes.txt', sessionId: 'from-record', sizeBytes: 12 },
        { kind: 'upload', sessionId: 'from-option' },
      ),
    ).toEqual({
      id: 'u-1',
      name: 'notes.txt',
      kind: 'upload',
      sessionId: 'from-option',
      sizeBytes: 12,
      type: 'file',
      createdAt: 0,
    });
  });

  it('保留产物版本号并忽略非法版本号', () => {
    expect(normalizeSessionArtifact({ id: 'a-1', title: 'x', version: 3 })).toMatchObject({
      kind: 'content',
      version: 3,
    });
    expect(normalizeSessionArtifact({ id: 'a-2', title: 'x', version: 0 })).not.toHaveProperty(
      'version',
    );
  });

  it('缺少 id 或非对象返回 null', () => {
    expect(normalizeSessionArtifact(null)).toBeNull();
    expect(normalizeSessionArtifact({ name: '无 id' })).toBeNull();
  });
});

describe('extractSessionArtifacts', () => {
  it('合并 artifacts（上传附件）与 contentArtifacts（内容产物）并按时间倒序', () => {
    const result = extractSessionArtifacts(
      {
        artifacts: [
          {
            id: 'upload-1',
            name: 'notes.txt',
            type: 'document',
            sizeBytes: 12,
            createdAt: '2026-01-01T00:00:00Z',
          },
        ],
        contentArtifacts: [
          {
            id: 'image-1',
            title: '生成的猫',
            type: 'image',
            mimeType: 'image/png',
            version: 2,
            createdAt: '2026-01-02T00:00:00Z',
          },
        ],
      },
      { sessionId: 's-1' },
    );
    expect(result.map((item) => [item.id, item.kind, item.sessionId])).toEqual([
      ['image-1', 'content', 's-1'],
      ['upload-1', 'upload', 's-1'],
    ]);
  });

  it('同 id 条目合并字段且内容型优先、保留 sessionId', () => {
    const result = extractSessionArtifacts({
      artifacts: [
        {
          id: 'same',
          name: 'report.pdf',
          type: 'document',
          sizeBytes: 100,
          sessionId: 's-upload',
        },
      ],
      contentArtifacts: [
        {
          id: 'same',
          title: '季度报告',
          type: 'file',
          mimeType: 'application/pdf',
          version: 4,
          createdAt: 5,
        },
      ],
    });
    expect(result).toEqual([
      {
        id: 'same',
        kind: 'content',
        name: 'report.pdf',
        type: 'document',
        mimeType: 'application/pdf',
        sessionId: 's-upload',
        sizeBytes: 100,
        version: 4,
        createdAt: 5,
      },
    ]);
  });

  it('忽略脏条目并容忍缺失字段', () => {
    expect(extractSessionArtifacts(null)).toEqual([]);
    expect(
      extractSessionArtifacts({
        artifacts: [null, { id: '' }, { id: 'ok', name: 'a.png', size: 3 }],
      }),
    ).toEqual([
      { id: 'ok', name: 'a.png', kind: 'upload', type: 'file', sizeBytes: 3, createdAt: 0 },
    ]);
  });
});

describe('filterArtifactsAfterDelete', () => {
  it('移除匹配 id 并返回新数组', () => {
    const input = [
      { id: 'a', name: 'a', kind: 'content' as const, type: 'code', sizeBytes: 1, createdAt: 2 },
      { id: 'b', name: 'b', kind: 'upload' as const, type: 'file', sizeBytes: 1, createdAt: 1 },
    ];
    const next = filterArtifactsAfterDelete(input, 'a');
    expect(next.map((item) => item.id)).toEqual(['b']);
    expect(input).toHaveLength(2);
  });
});

describe('replaceSessionArtifact', () => {
  it('用服务端返回的更新记录替换列表项并保留原有 kind/sessionId', () => {
    const input = [
      {
        id: 'u-1',
        name: 'old.txt',
        kind: 'upload' as const,
        sessionId: 's-1',
        type: 'document',
        sizeBytes: 99,
        createdAt: 10,
        mimeType: 'text/plain',
      },
    ];
    const next = replaceSessionArtifact(input, { id: 'u-1', title: '新标题', version: 2 });
    expect(next[0]).toEqual({
      id: 'u-1',
      name: '新标题',
      kind: 'upload',
      sessionId: 's-1',
      type: 'document',
      sizeBytes: 99,
      createdAt: 10,
      mimeType: 'text/plain',
      version: 2,
    });
    expect(next).not.toBe(input);
  });

  it('更新记录缺少 createdAt 时保留原时间而不是归零', () => {
    const input = [
      {
        id: 'a-1',
        name: '旧名',
        kind: 'content' as const,
        type: 'code',
        sizeBytes: 5,
        createdAt: 42,
      },
    ];
    const next = replaceSessionArtifact(input, { id: 'a-1', title: '新名', content: 'x' });
    expect(next[0]).toMatchObject({ id: 'a-1', name: '新名', kind: 'content', createdAt: 42 });
  });

  it('忽略无效更新记录并保持原数组引用', () => {
    const input = [
      {
        id: 'a-1',
        name: '旧名',
        kind: 'content' as const,
        type: 'code',
        sizeBytes: 5,
        createdAt: 42,
      },
    ];
    expect(replaceSessionArtifact(input, null)).toBe(input);
    expect(replaceSessionArtifact(input, { title: '无 id' })).toBe(input);
  });
});
