import { describe, expect, it } from 'vitest';
import {
  formatCompactionShortLabel,
  formatContextCompactionHint,
  type CompactionItem,
} from './chat-overview-model.js';

const failed: CompactionItem = {
  id: 'c1',
  summary: 'upstream unavailable',
  trigger: 'automatic',
  phase: 'failed',
  occurredAt: 1,
};

describe('压缩失败原因展示', () => {
  it('失败时把原因拼进短标签', () => {
    expect(formatCompactionShortLabel({ ...failed, failureReason: 'upstream_unavailable' })).toBe(
      '自动 · 压缩失败 · 上游不可用',
    );
    expect(formatCompactionShortLabel({ ...failed, failureReason: 'prompt_too_long' })).toBe(
      '自动 · 压缩失败 · 压缩请求过长',
    );
  });

  it('没有原因时保留原「压缩失败」文案（旧事件 / 无分类）', () => {
    expect(formatCompactionShortLabel(failed)).toBe('自动 · 压缩失败');
  });

  it('概览提示同样带原因，且手动触发用「手动」前缀', () => {
    expect(
      formatContextCompactionHint(
        { ...failed, trigger: 'manual', failureReason: 'empty_summary' },
        false,
      ),
    ).toContain('空摘要');
    expect(
      formatCompactionShortLabel({ ...failed, trigger: 'manual', failureReason: 'empty_summary' }),
    ).toBe('手动 · 压缩失败 · 空摘要');
  });

  it('成功态文案不受影响', () => {
    expect(
      formatCompactionShortLabel({ ...failed, phase: 'completed', representedMessages: 6 }),
    ).toBe('自动 · 摘要覆盖 6 条');
    expect(formatContextCompactionHint({ ...failed, phase: 'completed' }, false)).not.toContain(
      '压缩失败',
    );
  });
});
