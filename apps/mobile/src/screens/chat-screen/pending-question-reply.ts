import type { DialogueMode } from '@openAwork/shared';
import type { QuestionReplyResult } from '@openAwork/web-client';

export interface PendingQuestionReplyOutcome {
  /** 网关幂等收口：本端提交时问题已被另一端回答 / 跳过。 */
  readonly alreadyResolved: boolean;
  /** 仅正常提交成功且服务端切换了对话模式时存在。 */
  readonly dialogueMode?: DialogueMode;
  /** 无论正常提交还是已被另一端处理，服务端都已进入终态，本地卡片都应移除。 */
  readonly removePendingCard: boolean;
  /** 已被另一端处理时必须立即重拉 `/status`，对齐会话真实状态。 */
  readonly refreshSessionStatus: boolean;
  /** 已被另一端处理时的显式提示，避免被当成本端提交成功而静默消失。 */
  readonly notice: { readonly title: string; readonly message: string } | null;
}

export const PENDING_QUESTION_ALREADY_RESOLVED_NOTICE = {
  title: '问题已处理',
  message: '该问题已在其他客户端处理（回答或跳过），已重新同步最新状态。',
} as const;

/**
 * 归一化移动端提问回复结果。
 *
 * `alreadyResolved` 表示输掉多端竞争：服务端已经收口，但本端不能按普通成功处理——
 * 必须给出明确提示并重拉 `/status`，否则用户会以为自己的回答被采纳。
 */
export function resolvePendingQuestionReplyOutcome(
  result: QuestionReplyResult,
): PendingQuestionReplyOutcome {
  if (result.alreadyResolved === true) {
    return {
      alreadyResolved: true,
      removePendingCard: true,
      refreshSessionStatus: true,
      notice: { ...PENDING_QUESTION_ALREADY_RESOLVED_NOTICE },
    };
  }

  const dialogueMode = result.dialogueMode;
  return {
    alreadyResolved: false,
    ...(dialogueMode ? { dialogueMode } : {}),
    removePendingCard: true,
    refreshSessionStatus: false,
    notice: null,
  };
}
