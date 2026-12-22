import type { SessionReviewCommentView } from '@openAwork/web-client';
import { describe, expect, it } from 'vitest';
import {
  buildReviewCommentCounts,
  computeReviewCommentAnchorHash,
  reanchorReviewComments,
  reanchorReviewCommentsAcrossFiles,
  selectCommentsForTarget,
} from './review-comment-anchor.js';

function makeComment(overrides: Partial<SessionReviewCommentView> = {}): SessionReviewCommentView {
  return {
    anchorHash: 'a'.repeat(16),
    anchorStatus: 'ok',
    anchorText: 'const a = 1;',
    authorUserId: 'u-1',
    body: '这里应该判空。',
    createdAt: '2026-12-14 10:00:00',
    filePath: 'src/a.ts',
    id: 'c-1',
    lineEnd: 3,
    lineStart: 3,
    requestId: 'req-1',
    resolvedAt: null,
    resolvedBy: null,
    sentAt: null,
    sessionId: 's-1',
    side: 'new',
    status: 'open',
    updatedAt: '2026-12-14 10:00:00',
    userId: 'u-1',
    ...overrides,
  };
}

describe('computeReviewCommentAnchorHash', () => {
  it('同样的 side / 文本得到同一个指纹', () => {
    const first = computeReviewCommentAnchorHash({
      side: 'new',
      text: 'const a = 1;',
    });
    const second = computeReviewCommentAnchorHash({
      side: 'new',
      text: 'const a = 1;',
    });
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{16}$/);
  });

  it('side 或文本变化都会改变指纹，行号变化不改变', () => {
    const base = computeReviewCommentAnchorHash({
      side: 'new',
      text: 'const a = 1;',
    });
    expect(computeReviewCommentAnchorHash({ side: 'old', text: 'const a = 1;' })).not.toBe(base);
    expect(computeReviewCommentAnchorHash({ side: 'new', text: 'const a = 2;' })).not.toBe(base);
  });
});

describe('reanchorReviewComments', () => {
  const BEFORE = 'const a = 0;\nconst b = 1;\nconst c = 2;';
  const AFTER = 'const a = 0;\nconst b = 1;\nconst c = 2;';

  it('原行仍匹配时保持不变', () => {
    const comment = makeComment({ anchorText: 'const b = 1;', lineStart: 2, lineEnd: 2 });
    const result = reanchorReviewComments({
      afterText: AFTER,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]).toBe(comment);
  });

  it('行内容下移时按内容重新锚定', () => {
    const after = `// 新增注释\n// 再新增一行\n${AFTER}`;
    const comment = makeComment({ anchorText: 'const b = 1;', lineStart: 2, lineEnd: 2 });
    const result = reanchorReviewComments({
      afterText: after,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]?.anchorStatus).toBe('ok');
    expect(result[0]?.lineStart).toBe(4);
    expect(result[0]?.lineEnd).toBe(4);
  });

  it('内容已不存在时标记 stale', () => {
    const after = 'const a = 0;\nconst changed = 1;\nconst c = 2;';
    const comment = makeComment({ anchorText: 'const b = 1;', lineStart: 2, lineEnd: 2 });
    const result = reanchorReviewComments({
      afterText: after,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]?.anchorStatus).toBe('stale');
  });

  it('其他文件的评论原样返回', () => {
    const comment = makeComment({ filePath: 'src/b.ts' });
    const result = reanchorReviewComments({
      afterText: AFTER,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]).toBe(comment);
  });

  it('原行号越界（文件变短）时不在夹紧后的行上直接判 ok，而是重新搜索真实行', () => {
    // 文件从 3 行缩到 2 行，评论原行号 5（越界）。末行文本与锚点文字相同：
    // 若把越界行号夹到末行直接比对，会误以为原位置仍命中。
    const after = 'const a = 0;\nconst b = 1;';
    const comment = makeComment({
      anchorText: 'const b = 1;',
      lineEnd: 5,
      lineStart: 5,
    });
    const result = reanchorReviewComments({
      afterText: after,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]?.anchorStatus).toBe('ok');
    // 真实位置是第 2 行，不是被越界夹紧的末行 2 行的拷贝误判——这里应能重锚到 2
    expect(result[0]?.lineStart).toBe(2);
    expect(result[0]?.lineEnd).toBe(2);
  });

  it('原行号越界且命中行不是末行时，重锚定到命中行而非按末行 delta 平移', () => {
    // 文件变为 2 行，评论原行号 10（越界），anchorText 在第 1 行。
    // 修复前 delta = found - targetIndex = 0 - 1 = -1，lineStart 10-1 夹到 2（错）；
    // 正确落点应是命中行第 1 行。
    const after = 'const b = 1;\nconst a = 0;';
    const comment = makeComment({
      anchorText: 'const b = 1;',
      lineEnd: 10,
      lineStart: 10,
    });
    const result = reanchorReviewComments({
      afterText: after,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]?.anchorStatus).toBe('ok');
    expect(result[0]?.lineStart).toBe(1);
    expect(result[0]?.lineEnd).toBe(1);
  });

  it('区间评论在越界时保留区间长度，并从命中行起算', () => {
    const after = 'const a = 0;\nconst b = 1;\nconst c = 2;';
    const comment = makeComment({
      anchorText: 'const b = 1;',
      lineEnd: 7,
      lineStart: 5,
    });
    const result = reanchorReviewComments({
      afterText: after,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]?.anchorStatus).toBe('ok');
    // 命中 index 1（行 2），区间长度 3（5..7）→ 2..4 夹到文件尾 3
    expect(result[0]?.lineStart).toBe(2);
    expect(result[0]?.lineEnd).toBe(3);
  });

  it('原行号越界且末行同文本时，不得把越界评论当成原地 ok', () => {
    const after = 'const a = 0;\nconst other = 9;';
    const comment = makeComment({
      anchorText: 'const other = 9;',
      lineEnd: 10,
      lineStart: 10,
    });
    const result = reanchorReviewComments({
      afterText: after,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]?.anchorStatus).toBe('ok');
    expect(result[0]?.lineStart).toBe(2);
  });

  it('区间评论靠近文件尾被截断时保持 lineStart <= lineEnd', () => {
    const after = 'const a = 0;\nconst b = 1;\nconst c = 2;';
    const comment = makeComment({
      anchorText: 'const a = 0;',
      lineEnd: 6,
      lineStart: 4,
    });
    const result = reanchorReviewComments({
      afterText: after,
      beforeText: BEFORE,
      comments: [comment],
      filePath: 'src/a.ts',
    });
    expect(result[0]?.anchorStatus).toBe('ok');
    expect(result[0]?.lineStart ?? 0).toBeLessThanOrEqual(result[0]?.lineEnd ?? 0);
  });
});

describe('reanchorReviewCommentsAcrossFiles', () => {
  const FILES = new Map([
    [
      'src/a.ts',
      {
        afterText: '// 新增\nconst a = 0;\nconst b = 1;\nconst c = 2;',
        beforeText: 'const a = 0;\nconst b = 1;\nconst c = 2;',
      },
    ],
    [
      'src/b.ts',
      {
        afterText: 'const changed = true;',
        beforeText: 'const original = true;',
      },
    ],
  ]);

  it('按各自文件内容重锚定所有评论，找不到的标 stale', () => {
    const moved = makeComment({
      anchorText: 'const b = 1;',
      id: 'c-1',
      lineEnd: 2,
      lineStart: 2,
    });
    const changed = makeComment({
      anchorText: 'const original = true;',
      filePath: 'src/b.ts',
      id: 'c-2',
      lineEnd: 1,
      lineStart: 1,
    });
    const result = reanchorReviewCommentsAcrossFiles({
      comments: [moved, changed],
      files: FILES,
    });

    expect(result[0]?.anchorStatus).toBe('ok');
    expect(result[0]?.lineStart).toBe(3);
    expect(result[0]?.lineEnd).toBe(3);
    expect(result[1]?.anchorStatus).toBe('stale');
  });

  it('缺少当前 diff 内容的文件保守标 stale，避免发送未校验锚点', () => {
    const missing = makeComment({
      anchorText: 'const gone = 1;',
      filePath: 'src/missing.ts',
      id: 'c-3',
      lineEnd: 1,
      lineStart: 1,
    });
    const result = reanchorReviewCommentsAcrossFiles({
      comments: [missing],
      files: FILES,
    });

    expect(result[0]?.anchorStatus).toBe('stale');
  });
});

describe('buildReviewCommentCounts', () => {
  it('只统计当前文件、锚点有效的评论，按 side:line 聚合', () => {
    const counts = buildReviewCommentCounts(
      [
        makeComment({ id: 'c-1', lineStart: 3 }),
        makeComment({ id: 'c-2', lineStart: 3 }),
        makeComment({ id: 'c-3', lineStart: 5, side: 'old' }),
        makeComment({ id: 'c-4', filePath: 'src/b.ts', lineStart: 3 }),
        makeComment({ id: 'c-5', anchorStatus: 'stale', lineStart: 7 }),
      ],
      'src/a.ts',
    );

    expect(counts).toEqual({
      'new:3': 2,
      'old:5': 1,
    });
  });

  it('文件为空时返回空计数', () => {
    expect(buildReviewCommentCounts([makeComment()], null)).toEqual({});
  });
});

describe('selectCommentsForTarget', () => {
  it('按文件 / side / 行区间筛选，并按创建时间正序', () => {
    const target = { lineNumber: 4, side: 'new' as const, text: 'const b = 2;' };
    const selected = selectCommentsForTarget(
      [
        makeComment({ createdAt: '2026-12-14 10:02:00', id: 'c-2', lineEnd: 5, lineStart: 2 }),
        makeComment({ createdAt: '2026-12-14 10:01:00', id: 'c-1', lineStart: 4, lineEnd: 4 }),
        makeComment({ anchorStatus: 'stale', id: 'c-6', lineStart: 4, lineEnd: 4 }),
        makeComment({ id: 'c-3', side: 'old', lineStart: 4, lineEnd: 4 }),
        makeComment({ id: 'c-4', lineStart: 8, lineEnd: 8 }),
        makeComment({ filePath: 'src/b.ts', id: 'c-5', lineStart: 4, lineEnd: 4 }),
      ],
      'src/a.ts',
      target,
    );

    expect(selected.map((comment) => comment.id)).toEqual(['c-1', 'c-2']);
  });

  it('stale 评论不进入行弹窗，即使行号仍在目标区间内', () => {
    const target = { lineNumber: 4, side: 'new' as const, text: 'const b = 2;' };
    const selected = selectCommentsForTarget(
      [
        makeComment({ id: 'c-ok', lineStart: 4, lineEnd: 4 }),
        makeComment({ anchorStatus: 'stale', id: 'c-stale', lineStart: 4, lineEnd: 4 }),
      ],
      'src/a.ts',
      target,
    );

    expect(selected.map((comment) => comment.id)).toEqual(['c-ok']);
  });
});
