import { describe, expect, it } from 'vitest';
import {
  PENDING_QUESTION_ALREADY_RESOLVED_NOTICE,
  resolvePendingQuestionReplyOutcome,
} from './pending-question-reply';

describe('resolvePendingQuestionReplyOutcome', () => {
  it('alreadyResolved 时给出显式提示、立即重拉状态并移除卡片', () => {
    const outcome = resolvePendingQuestionReplyOutcome({ alreadyResolved: true });

    expect(outcome.alreadyResolved).toBe(true);
    expect(outcome.removePendingCard).toBe(true);
    expect(outcome.refreshSessionStatus).toBe(true);
    expect(outcome.notice).toEqual(PENDING_QUESTION_ALREADY_RESOLVED_NOTICE);
    expect(outcome.notice?.message).toContain('其他客户端');
    // 不是本端提交成功：不携带 dialogueMode，也不当作普通成功。
    expect(outcome.dialogueMode).toBeUndefined();
  });

  it('alreadyResolved 即使响应里带了 dialogueMode 也不按提交成功处理', () => {
    const outcome = resolvePendingQuestionReplyOutcome({
      alreadyResolved: true,
      dialogueMode: 'coding',
    });

    expect(outcome.alreadyResolved).toBe(true);
    expect(outcome.dialogueMode).toBeUndefined();
    expect(outcome.notice).not.toBeNull();
    expect(outcome.refreshSessionStatus).toBe(true);
  });

  it('正常成功时保留 dialogueMode 且不触发冲突提示 / 额外刷新', () => {
    const outcome = resolvePendingQuestionReplyOutcome({ dialogueMode: 'coding' });

    expect(outcome.alreadyResolved).toBe(false);
    expect(outcome.dialogueMode).toBe('coding');
    expect(outcome.removePendingCard).toBe(true);
    expect(outcome.refreshSessionStatus).toBe(false);
    expect(outcome.notice).toBeNull();
  });

  it('旧网关未返回 alreadyResolved 时按普通成功处理（向后兼容）', () => {
    const outcome = resolvePendingQuestionReplyOutcome({});

    expect(outcome.alreadyResolved).toBe(false);
    expect(outcome.dialogueMode).toBeUndefined();
    expect(outcome.removePendingCard).toBe(true);
    expect(outcome.refreshSessionStatus).toBe(false);
    expect(outcome.notice).toBeNull();
  });
});
