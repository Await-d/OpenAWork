import { describe, expect, it } from 'vitest';
import { extractSessionArtifacts, normalizeSessionArtifact } from './session-artifacts';

describe('normalizeSessionArtifact', () => {
  it('归一化 title/name、size 与时间戳', () => {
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
      type: 'image',
      mimeType: 'image/png',
      sizeBytes: 2048,
      createdAt: Date.parse('2026-01-02T03:04:05Z'),
    });
  });

  it('缺少 id 或非对象返回 null', () => {
    expect(normalizeSessionArtifact(null)).toBeNull();
    expect(normalizeSessionArtifact({ name: '无 id' })).toBeNull();
  });
});

describe('extractSessionArtifacts', () => {
  it('合并 artifacts 与 contentArtifacts 并按时间倒序', () => {
    const result = extractSessionArtifacts({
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
          createdAt: '2026-01-02T00:00:00Z',
        },
      ],
    });
    expect(result.map((item) => item.id)).toEqual(['image-1', 'upload-1']);
  });

  it('同 id 条目合并字段而不是重复展示', () => {
    const result = extractSessionArtifacts({
      artifacts: [{ id: 'same', name: 'report.pdf', type: 'document', sizeBytes: 100 }],
      contentArtifacts: [
        {
          id: 'same',
          title: '季度报告',
          type: 'file',
          mimeType: 'application/pdf',
          createdAt: 5,
        },
      ],
    });
    expect(result).toEqual([
      {
        id: 'same',
        name: 'report.pdf',
        type: 'document',
        mimeType: 'application/pdf',
        sizeBytes: 100,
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
    ).toEqual([{ id: 'ok', name: 'a.png', type: 'file', sizeBytes: 3, createdAt: 0 }]);
  });
});
