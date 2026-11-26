import { describe, expect, it } from 'vitest';

import { parseSnapshotDiffRows, parseUnifiedDiffRows } from './parse-diff.js';
import { toUnifiedDisplayRows } from './unified-rows.js';

/**
 * 这些用例守的是「展示层如何重新表达 diff」，不是解析细节：
 * 用户看到的是「一处变更」而不是一串 `-` / `+` 行，所以块结构必须稳定。
 */

const BEFORE = [
  "import { describe, expect, it } from 'vitest';",
  "import { buildTroubleshootBundleMarkdown } from './devtools-troubleshoot-bundle.js';",
  "import type { TroubleshootBundleInput } from './devtools-troubleshoot-bundle.js';",
  'const tail = 1;',
].join('\n');

const AFTER = [
  "import { describe, expect, it } from 'vitest';",
  'import {',
  '  buildTroubleshootBundleMarkdown,',
  '  summarizeIssues,',
  "} from './devtools-troubleshoot-bundle.js';",
  "import type { TroubleshootBundleInput } from './devtools-troubleshoot-bundle.js';",
  'const tail = 1;',
].join('\n');

describe('toUnifiedDisplayRows — 变更块分组', () => {
  it('块内先列全部删除、再列全部新增，不再逐行交替', () => {
    const rows = toUnifiedDisplayRows(parseSnapshotDiffRows(BEFORE, AFTER));
    const kinds = rows.filter((row) => row.kind !== 'hunk').map((row) => row.kind);

    // 期望：1 行上下文 → 1 行删除 → 4 行新增 → 2 行尾部上下文。
    // 关键不变量是「removed 全部出现在 added 之前」，逐行交替会让两段无关代码看起来
    // 像一对「上一行被替换成下一行」。
    expect(kinds).toEqual([
      'context',
      'removed',
      'added',
      'added',
      'added',
      'added',
      'context',
      'context',
    ]);
  });

  it('未变化的 import 行被识别为上下文，而不是被错配成删除', () => {
    const rows = toUnifiedDisplayRows(parseSnapshotDiffRows(BEFORE, AFTER));
    const importTypeRow = rows.find((row) => row.text.includes('import type { TroubleshootBundle'));

    // 这行在新文件里只是位置后移，内容没变——贪心配对会把它当成删除，
    // 于是界面上出现「import type … 被替换成 summarizeIssues,」这个虚构的改动。
    expect(importTypeRow?.kind).toBe('context');
  });

  it('块头带删除 / 新增计数与新侧行号区间', () => {
    const rows = toUnifiedDisplayRows(parseSnapshotDiffRows(BEFORE, AFTER));
    const head = rows.find((row) => row.blockHead !== undefined)?.blockHead;

    expect(head).toEqual({
      id: expect.any(String),
      removedCount: 1,
      addedCount: 4,
      startLine: 2,
      endLine: 5,
    });
  });

  it('上下文行切断变更块：两处独立改动各自成块', () => {
    const before = ['a', 'b', 'same', 'c', 'd'].join('\n');
    const after = ['a', 'B', 'same', 'c', 'D'].join('\n');
    const rows = toUnifiedDisplayRows(parseSnapshotDiffRows(before, after));
    const blockIds = [
      ...new Set(rows.map((row) => row.blockId).filter((id): id is string => id !== undefined)),
    ];

    expect(blockIds).toHaveLength(2);
  });

  it('纯删除块不产生 added 行，反之亦然', () => {
    const removedOnly = toUnifiedDisplayRows(parseSnapshotDiffRows('a\nb\nc', 'a\nc'));
    expect(removedOnly.filter((row) => row.kind === 'removed')).toHaveLength(1);
    expect(removedOnly.filter((row) => row.kind === 'added')).toHaveLength(0);

    const addedOnly = toUnifiedDisplayRows(parseSnapshotDiffRows('a\nc', 'a\nb\nc'));
    expect(addedOnly.filter((row) => row.kind === 'added')).toHaveLength(1);
    expect(addedOnly.filter((row) => row.kind === 'removed')).toHaveLength(0);
  });

  it('patch 输入同样按块分组（`@@` 分隔条位置不变）', () => {
    const diff = ['@@ -1,3 +1,3 @@', ' a', '-b', '-b2', '+B', ' c'].join('\n');
    const rows = toUnifiedDisplayRows(parseUnifiedDiffRows(diff));

    expect(rows.map((row) => row.kind)).toEqual([
      'hunk',
      'context',
      'removed',
      'removed',
      'added',
      'context',
    ]);
  });
});
