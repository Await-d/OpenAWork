/**
 * 压缩失败提醒（actionable 铃铛）。
 *
 * 压缩失败原先只有一条转瞬即逝的运行态文案：「上游炸了」和「上下文太长」看起来
 * 一模一样，用户既不知道该等还是该换模型，也不知道压缩已经停了几轮。这里把失败
 * 落成一条**每会话一条**的 actionable 通知：
 *
 * - 按原因给不同指引（上游不可用 → 等 / 换模型；压缩请求过长 → 调挡位 / 新开会话；
 *   空摘要 → 换非推理模型）。三类文案**不可混用**：把「上游挂了」说成「上下文太长」
 *   会让用户去做一件完全无效的事。
 * - 自动压缩失败时带「约 N 秒后自动重试」；手动 `/compact` 失败时**不提**自动重试
 *   （它不会自己重试），改为「本次压缩已中止，可稍后重试」。
 *
 * 收口有两条：LLM 摘要重新成功（`publishCompleted` 的默认行为）与会话终止
 * （`expireActionableNotificationsForSession` 按 kind 收）。零 LLM 降级成功**不**
 * 收口——那说明压缩仍在故障中，只是被本地裁剪缓解了。
 *
 * 调用点都在回合内 / 命令 / 收尾路径上，因此本模块的所有失败都必须被吞掉并只记
 * warn：提醒本身不能反过来中断压缩或主对话。
 */

import { randomUUID } from 'node:crypto';
import {
  classifyCompactionFailureMessage,
  type CompactionFailureReason,
} from '../compaction/compaction-failure-reason.js';
import { COMPACTION_FAILED_NOTIFICATION_EVENT_TYPE } from './notification-store.js';
import {
  createNotification,
  expireCompactionFailedNotificationsForSession,
} from './notification-store.js';
import { logGatewayWarn } from '../infra/gateway-logger.js';

const MAX_ERROR_EXCERPT_CHARS = 300;

interface CompactionFailureCopy {
  /** 标题后缀；`unknown` 留空，标题只显示「自动 / 手动压缩失败」。 */
  readonly suffix: string;
  /** 这是什么问题（不含「已跳过 / 会重试」这类动作描述，动作按 trigger 拼）。 */
  readonly reasonHint: string;
  /** 建议用户做什么；没有明确建议时留空。 */
  readonly suggestion: string;
  /**
   * 手动 `/compact` 失败时的替代建议。
   *
   * 只有确实不适用于手动场景的原因才需要：`prompt_too_long` 的自动建议里写着
   * 「先手动压缩」，而这条文案一旦出现在**手动压缩失败**的提醒里就是循环——
   * 用户刚刚手动压过且失败了，再让他「先手动压缩」只会让人觉得提醒是坏的。
   */
  readonly manualSuggestion?: string;
}

const COMPACTION_FAILURE_COPY: Readonly<Record<CompactionFailureReason, CompactionFailureCopy>> = {
  upstream_unavailable: {
    suffix: '上游不可用',
    reasonHint: '压缩模型暂时不可用（429 / 5xx / 连接失败 / 超时）。',
    suggestion: '若反复出现，可在设置里换一个更稳定的压缩模型。',
  },
  prompt_too_long: {
    suffix: '压缩请求过长',
    reasonHint: '压缩请求本身超过上游真实窗口，分批后仍被拒绝。',
    suggestion: '建议调低该模型的上下文挡位，或先手动压缩 / 新开会话。',
    manualSuggestion: '建议调低该模型的上下文挡位，或直接新开会话。',
  },
  empty_summary: {
    suffix: '空摘要',
    reasonHint: '压缩模型返回了空摘要（常见于推理模型把输出预算耗在思考上）。',
    suggestion: '可把压缩模型换成非推理模型，或提高该模型的输出上限。',
  },
  unknown: {
    suffix: '',
    reasonHint: '本次压缩未能完成。',
    suggestion: '',
  },
};

export interface CompactionFailureNoticeInput {
  readonly userId: string;
  readonly sessionId: string;
  readonly message: string;
  /** `manual` = 用户手动 `/compact`；缺省按自动压缩处理。 */
  readonly trigger?: 'automatic' | 'manual';
  /** 会话 metadata 中的 `nextAutoCompactionAt`；仅自动压缩时有意义。 */
  readonly nextRetryAt?: number | undefined;
}

function excerpt(message: string): string {
  const trimmed = message.trim();
  return trimmed.length <= MAX_ERROR_EXCERPT_CHARS
    ? trimmed
    : `${trimmed.slice(0, MAX_ERROR_EXCERPT_CHARS)}…`;
}

function formatRetryHint(nextRetryAt: number | undefined): string | null {
  if (typeof nextRetryAt !== 'number' || !Number.isFinite(nextRetryAt)) return null;
  const remainingMs = nextRetryAt - Date.now();
  if (remainingMs <= 0) return '即将自动重试。';
  return `约 ${Math.ceil(remainingMs / 1000)} 秒后自动重试。`;
}

/**
 * 投递 / 刷新一条失败提醒。
 *
 * `dedupeKey` 按会话固定：每次失败只刷新同一条未读项，不会累积成 N 条历史
 * （用户看到的是「压缩现在坏了」，不是「压缩失败过 12 次」）。
 */
export function syncCompactionFailureNotification(input: CompactionFailureNoticeInput): void {
  try {
    const trigger = input.trigger ?? 'automatic';
    const reason = classifyCompactionFailureMessage(input.message);
    // `noUncheckedIndexedAccess` 下索引访问的类型是 `T | undefined`；这里显式兜底，
    // 避免将来新增 reason 却漏配文案时在运行时读到 undefined。
    const copy = COMPACTION_FAILURE_COPY[reason] ?? COMPACTION_FAILURE_COPY.unknown;
    const prefix = trigger === 'manual' ? '手动压缩失败' : '自动压缩失败';
    const title = copy.suffix ? `${prefix} · ${copy.suffix}` : prefix;

    const lines = [copy.reasonHint];
    const suggestion =
      trigger === 'manual' ? (copy.manualSuggestion ?? copy.suggestion) : copy.suggestion;
    if (suggestion) lines.push(suggestion);
    // 动作描述按 trigger 分叉：手动压缩不会自己重试，写「会自动重试」是假的。
    lines.push(
      trigger === 'manual' ? '本次压缩已中止，可稍后重试。' : '主对话继续；条件满足后会自动重试。',
    );
    const retryHint = trigger === 'manual' ? null : formatRetryHint(input.nextRetryAt);
    if (retryHint) lines.push(retryHint);
    lines.push(`原因：${excerpt(input.message)}`);

    createNotification({
      body: lines.join('\n'),
      dedupeKey: `${COMPACTION_FAILED_NOTIFICATION_EVENT_TYPE}:${input.sessionId}`,
      eventType: COMPACTION_FAILED_NOTIFICATION_EVENT_TYPE,
      id: randomUUID(),
      // 显式传 kind：`resolveNotificationKind` 只认 permission / question 两类。
      kind: 'actionable',
      sessionId: input.sessionId,
      title,
      userId: input.userId,
    });
  } catch (error) {
    // 调用点在压缩失败 / 命令 / 回合收尾路径上：提醒是告知，绝不能让它的失败掩盖原错误。
    logGatewayWarn('压缩失败：提醒投递失败，本次跳过', {
      sessionId: input.sessionId,
      ...(error instanceof Error ? { message: error.message } : { message: String(error) }),
    });
  }
}

/**
 * 收起失败提醒。
 *
 * 只在「LLM 摘要重新成功」时调用。零 LLM 降级成功也说明压缩还没恢复，
 * 提前收起会让用户误以为问题解决了。
 */
export function clearCompactionFailureNotification(input: {
  readonly sessionId: string;
  readonly userId: string;
}): void {
  try {
    expireCompactionFailedNotificationsForSession(input);
  } catch (error) {
    logGatewayWarn('压缩恢复：提醒收口失败，本次跳过', {
      sessionId: input.sessionId,
      ...(error instanceof Error ? { message: error.message } : { message: String(error) }),
    });
  }
}
