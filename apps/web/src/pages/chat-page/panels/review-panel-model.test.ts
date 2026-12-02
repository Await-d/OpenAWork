import { describe, expect, it } from 'vitest';
import { isReviewPanelManualRevert, selectReviewPanelReviewTarget } from './review-panel-model.js';
import { makeReviewPanelDiffEntry } from './review-panel-test-fixtures.js';

/**
 * 「回滚记录不是审查目标」的判据。
 *
 * 合并成文件级条目后，「该文件还有没有待审查记录」由
 * `review-panel-file-groups.ts` 的 `reviewableEntries` 回答（见其单测），
 * 这里只锁住单条记录级别的两条判据：识别回滚记录、以及它不得成为审查目标。
 */
describe('review-panel-model manual_revert 处理', () => {
  it('把 manual_revert 行识别为回滚记录', () => {
    const reverted = makeReviewPanelDiffEntry('src/rolled-back.ts', {
      sourceKind: 'manual_revert',
    });

    expect(isReviewPanelManualRevert(reverted)).toBe(true);
    expect(selectReviewPanelReviewTarget(reverted)).toBeNull();
  });

  it('即使携带 requestId 与无审查状态，manual_revert 也不会成为审查目标', () => {
    const reverted = makeReviewPanelDiffEntry('src/rolled-back.ts', {
      requestId: 'request:src/rolled-back.ts',
      reviewStatus: undefined,
      sourceKind: 'manual_revert',
    });

    expect(Boolean(reverted.requestId)).toBe(true);
    expect(reverted.reviewStatus).toBeUndefined();
    expect(selectReviewPanelReviewTarget(reverted)).toBeNull();
  });

  it('普通变更行给出审查目标；缺 requestId 时返回 null', () => {
    expect(selectReviewPanelReviewTarget(makeReviewPanelDiffEntry('src/app.ts'))).toEqual({
      filePath: 'src/app.ts',
      requestId: 'request:src/app.ts',
    });
    expect(
      selectReviewPanelReviewTarget(
        makeReviewPanelDiffEntry('src/no-request.ts', { requestId: undefined }),
      ),
    ).toBeNull();
  });
});
