import { describe, expect, it } from 'vitest';
import {
  buildModifiedFilesSummaryContent,
  collectFileDiffsFromToolOutput,
  mergeFileDiffs,
  traceFileDiffs,
} from '../../tools/modified-files-summary.js';
import { SLIM_DIFF_TEXT_MAX_CHARS } from '@openAwork/shared';

const TRACE_INPUT = {
  clientRequestId: 'req-1',
  requestId: 'req-1:tool:call-1',
  toolCallId: 'call-1',
  toolName: 'write',
};

function diffOf(before: string, after: string) {
  return {
    file: '/repo/a.ts',
    before,
    after,
    additions: 1,
    deletions: 1,
  };
}

/**
 * `fileDiffs[].before` / `after` 是**整个文件的全文**，一次多文件改动能到 15 MB。
 *
 * 但 `/recovery` 出口（`slimMessagesForRecovery`）会把每个字符串叶子裁到
 * `SLIM_DIFF_TEXT_MAX_CHARS`，而 `part_v2` 是它唯一的数据源 —— 超出部分永远传不出去，
 * 却同时被 `rawContent`（对象）与 `content`（JSON 字符串）各背一份常驻内存。
 *
 * 因此入库前就按同一个预算裁剪。这组用例锁住三件事：
 * 1. 超长文本被裁到预算内并带统一截断标记（前端据此提示「按需加载全文」）；
 * 2. 行数统计（`additions` / `deletions`）与备份引用不受裁剪影响；
 * 3. 汇总卡片复用的就是这份已裁的 diff，不会另存一份全文。
 */
describe('traceFileDiffs 的文本预算', () => {
  it('把超长 before / after 裁到传输预算内并追加截断标记', () => {
    const before = 'a'.repeat(SLIM_DIFF_TEXT_MAX_CHARS * 3);
    const after = 'b'.repeat(SLIM_DIFF_TEXT_MAX_CHARS * 2);

    const [traced] = traceFileDiffs({ ...TRACE_INPUT, diffs: [diffOf(before, after)] });

    expect(traced).toBeDefined();
    // 前缀保留 + 标记，长度约为预算 + 标记本身
    expect(traced!.before.startsWith('a'.repeat(100))).toBe(true);
    expect(traced!.before.length).toBeLessThan(before.length);
    expect(traced!.before).toContain('…[truncated, ');
    expect(traced!.before).toContain(`${before.length - SLIM_DIFF_TEXT_MAX_CHARS} chars omitted]`);

    expect(traced!.after).toContain('…[truncated, ');
    expect(traced!.after).toContain(`${after.length - SLIM_DIFF_TEXT_MAX_CHARS} chars omitted]`);
  });

  it('未超出预算的文本原样保留（不加标记）', () => {
    const before = 'short before';
    const after = 'short after';

    const [traced] = traceFileDiffs({ ...TRACE_INPUT, diffs: [diffOf(before, after)] });

    expect(traced!.before).toBe(before);
    expect(traced!.after).toBe(after);
  });

  it('恰好等于预算时不裁剪', () => {
    const exact = 'x'.repeat(SLIM_DIFF_TEXT_MAX_CHARS);

    const [traced] = traceFileDiffs({ ...TRACE_INPUT, diffs: [diffOf(exact, exact)] });

    expect(traced!.before).toBe(exact);
    expect(traced!.after).toBe(exact);
    expect(traced!.before).not.toContain('truncated');
  });

  it('裁剪不影响行数统计与备份引用', () => {
    const before = 'line\n'.repeat(SLIM_DIFF_TEXT_MAX_CHARS);
    const after = 'changed\n'.repeat(SLIM_DIFF_TEXT_MAX_CHARS);
    const backupBeforeRef = {
      backupId: 'backup-before',
      kind: 'before_write' as const,
      storagePath: '/backups/x.ts',
    };

    const [traced] = traceFileDiffs({
      ...TRACE_INPUT,
      diffs: [{ ...diffOf(before, after), additions: 42, deletions: 7, backupBeforeRef }],
    });

    expect(traced!.additions).toBe(42);
    expect(traced!.deletions).toBe(7);
    expect(traced!.backupBeforeRef).toEqual(backupBeforeRef);
    expect(traced!.file).toBe('/repo/a.ts');
  });

  it('汇总卡片只保留元数据，不携带 before / after', () => {
    const huge = 'z'.repeat(SLIM_DIFF_TEXT_MAX_CHARS * 4);
    const diffs = new Map<string, ReturnType<typeof diffOf>>();
    const [traced] = traceFileDiffs({ ...TRACE_INPUT, diffs: [diffOf(huge, huge)] });
    mergeFileDiffs(diffs as never, [traced!]);

    const summary = buildModifiedFilesSummaryContent(diffs as never);

    expect(summary).not.toBeNull();
    expect(summary!.files).toHaveLength(1);
    // 清单不是 diff 数据源：卡片只渲染文件名 / 状态 / +N / -N（最多 6 条），
    // 模型侧只读 title + summary，全文走 /file-changes?includeText=true。
    expect(summary!.files[0]!.before).toBe('');
    expect(summary!.files[0]!.after).toBe('');
    expect(summary!.title).toBe('本轮修改了 1 个文件');
  });

  it('剥离 before / after 不能污染 tool_result 共享的同一批 diff 对象', () => {
    const huge = 'w'.repeat(SLIM_DIFF_TEXT_MAX_CHARS * 2);
    const diffs = new Map<string, ReturnType<typeof diffOf>>();
    const [traced] = traceFileDiffs({ ...TRACE_INPUT, diffs: [diffOf(huge, huge)] });
    // mergeFileDiffs 把同一批对象同时放进 turnFileDiffs 与 tool_result.fileDiffs
    mergeFileDiffs(diffs as never, [traced!]);

    buildModifiedFilesSummaryContent(diffs as never);

    // 工具卡的 diff 仍必须带着裁剪后的正文（否则 UI 画不出 diff）
    const shared = diffs.get('/repo/a.ts')!;
    expect(shared.before).not.toBe('');
    expect(shared.before).toContain('…[truncated, ');
    expect(shared.after).toContain('…[truncated, ');
  });
});

/**
 * 工具输出里的 diff 解析同样要落到同一个预算上：`collectFileDiffsFromToolOutput`
 * 只做「提取」，不负责裁剪（裁剪在 `traceFileDiffs`），但两者在 `stream.ts` 里
 * 是紧邻调用的，这里锁住「提取 → 裁剪」这条链不会把超长文本漏过去。
 */
describe('collectFileDiffsFromToolOutput + traceFileDiffs 链路', () => {
  it('工具输出里的整文件快照经裁剪后不超过预算', () => {
    const huge = 'q'.repeat(SLIM_DIFF_TEXT_MAX_CHARS * 5);
    const collected = collectFileDiffsFromToolOutput({
      filediff: { file: '/repo/b.ts', before: huge, after: huge },
    });

    expect(collected).toHaveLength(1);
    // 提取阶段保持原文（它是工具的真实输出，不能改写）
    expect(collected[0]!.before).toHaveLength(huge.length);

    const [traced] = traceFileDiffs({ ...TRACE_INPUT, diffs: collected });
    expect(traced!.before.length).toBeLessThan(huge.length);
    expect(traced!.before).toContain('…[truncated, ');
  });
});
