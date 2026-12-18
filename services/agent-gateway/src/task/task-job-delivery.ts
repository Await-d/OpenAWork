import type { SubagentNoticeState } from '@openAwork/shared';
import { sqliteGet } from '../infra/db.js';
import {
  type CompactionWriteBatch,
  deferCompactionWrite,
} from '../compaction/compaction-write-barrier.js';
import { describeError, logGatewayWarn } from '../infra/gateway-logger.js';
import { injectSyntheticSessionMessage } from '../message/synthetic-message-injection.js';
import { getAnyInFlightStreamRequestForSession } from '../routes/stream-cancellation.js';
import {
  clearChildCancelledByStop,
  isChildCancelledByStop,
  isSessionStoppedByUser,
} from '../session/session-stop-state.js';
import { toSubagentWireState } from './delegated-task-display.js';
import { completeBackground } from './task-job.js';
import { tryConsumeWakeBudget } from './task-wake-budget.js';
// 用户级 `SubagentStop`。fire-and-forget——它挂在这条投递路径上，父会话的唤醒不该被拖住。
import { dispatchSubagentStopHook } from '../hooks/lifecycle-hooks.js';

/**
 * 子代理完成结果的**单通道交付**。
 *
 * 对齐上游 opencode 的 `SubagentCompletion.deliver`：
 *   1. 先「准入」——幂等写入一条合成通知（`injectSyntheticSessionMessage`）；
 *   2. 再按 `resume` 与父会话繁忙度决定是否**唤醒**（`continueSessionFromHistory`）。
 *
 * 与旧路径（`appendParentTaskCompletionReminder` + `scheduleTaskParentAutoResume`）的关键差异：
 *   - 不再伪造用户请求；
 *   - 忙时**留库待消费**而非注册 800/1500ms 定时重试；
 *   - 通知已落库，因此「延后」永不丢——用户下一次自然发言时模型仍能看到它。
 *
 * 通知正文由 `formatSubagentNoticeText` 统一渲染为参考库的
 * `<subagent sessionID="..." state="..." description="...">…</subagent>` 标签形态：
 * `description` / `metadata` 是客户端字段、不下发模型（见 `message-to-model-messages.ts`），
 * 因此来源信息必须写在正文里。正文**原样送达、不做长度截断**——父代理必须拿到
 * 子代理的完整结论（理由见 `formatSubagentNoticeText` 上方注释）。
 */

export type TaskJobWakeDeferReason =
  | 'compacting'
  | 'budget-exhausted'
  | 'busy'
  | 'parent-paused'
  | 'parent-stopped-by-user'
  | 'recovery-sweep'
  | 'resume-false'
  | 'wake-failed';

export type TaskJobWakeDecision =
  { action: 'wake' } | { action: 'defer'; reason: TaskJobWakeDeferReason };

/**
 * 纯决策函数：只依据事实判断「能否立即唤醒」。
 *
 * 规则对齐上游（`session.ts` 的 `resume` 布尔 + `restart.ts` 的挂起父会话处理）：
 *   - 调用方显式 `resume: false` → 只入库
 *   - 父会话已被用户停止 → 只入库（否则用户刚停下就被拉起来继续跑）
 *   - 父会话已有在飞请求 → 忙（延后）
 *   - 父会话处于 running / paused → 延后
 *   - 其余 → 唤醒
 */
export function resolveTaskJobWakeDecision(facts: {
  hasInFlightStream: boolean;
  parentStateStatus: string | null;
  /** 用户主动停止过该父会话且尚未重新发言（见 `session-stop-state`）。 */
  parentStoppedByUser?: boolean;
  resume?: boolean;
}): TaskJobWakeDecision {
  if (facts.resume === false) {
    return { action: 'defer', reason: 'resume-false' };
  }
  if (facts.parentStoppedByUser === true) {
    return { action: 'defer', reason: 'parent-stopped-by-user' };
  }
  if (facts.hasInFlightStream) {
    return { action: 'defer', reason: 'busy' };
  }
  if (facts.parentStateStatus === 'running' || facts.parentStateStatus === 'paused') {
    return { action: 'defer', reason: 'parent-paused' };
  }
  return { action: 'wake' };
}

/**
 * 通知身份对同一次派发稳定。旧任务没有派发键时保留更新时间键。
 */
export function buildTaskJobNotificationId(input: {
  childSessionId: string;
  childClientRequestId?: string;
  taskUpdatedAt: number;
}): string {
  return input.childClientRequestId
    ? `task-job:${input.childClientRequestId}`
    : `task-job:${input.childSessionId}:${input.taskUpdatedAt}`;
}

/** 通知正文：错误信息优先，其次任务结果，再次结算摘要；保证非空（读取侧会过滤空正文）。 */
export function buildTaskJobNoticeText(input: {
  errorMessage?: string;
  result?: string;
  summary: string;
}): string {
  const primary = input.errorMessage?.trim() || input.result?.trim() || input.summary.trim() || '';
  return primary.length > 0 ? primary : '子代理执行已结束。';
}

/**
 * 通知正文**不做长度截断**。
 *
 * 参考库（`SubagentCompletion.deliver`）对通知正文不设上限，本仓曾额外加 4k 字符
 * 上限，代价是父代理只看到结论的前半截：句子被砍断，而结论的后半段（通常是
 * 「注意事项 / 未完成项 / 下一步」）整段丢失。截断标记虽然指引去子会话读全文，
 * 但父代理往往直接把半截当成完整结论使用——**「收到一半」比「收到长文」更糟**。
 *
 * 语义约定（不可回退）：通知正文是父代理据以决策的唯一信息，必须**完整**送达。
 * 长度失控的代价由会话级自动压缩（`compaction/`）兜底，不在传输层切片。
 */

/** `<subagent>` 标签属性净化：双引号 / 换行会破坏标签结构（参考库不净化，此处更严格）。 */
function sanitizeNoticeAttribute(value: string): string {
  return value.replace(/["\r\n]+/gu, ' ').trim();
}

/**
 * 把通知正文渲染为参考库的 `<subagent>` 标签形态：
 *
 *   `<subagent sessionID="..." state="..." description="...">\n{text}\n</subagent>`
 *
 * `state` 经 `toSubagentWireState` 映射为上游 wire 词表（`completed | error | cancelled`，
 * 参考库 `Job.Status`）；`metadata.state` 仍用本仓客户端契约词表（`done | failed | cancelled`）。
 * `description` 缺失时省略该属性（参考库工具必填，项目 `failed` 允许为空）。
 */
export function formatSubagentNoticeText(input: {
  childSessionId: string;
  description?: string;
  state: SubagentNoticeState;
  text: string;
}): string {
  const description = input.description ? sanitizeNoticeAttribute(input.description) : '';

  return [
    `<subagent sessionID="${sanitizeNoticeAttribute(input.childSessionId)}" state="${toSubagentWireState(input.state)}"${
      description.length > 0 ? ` description="${description}"` : ''
    }>`,
    input.text,
    '</subagent>',
  ].join('\n');
}

export interface TaskJobDeliveryInput {
  /** 子会话 id（通知来源）。 */
  childSessionId: string;
  /** 通知短标签；`failed` 状态允许为空。 */
  description?: string;
  /** 通知身份；同时作为合成消息 id 与唤醒请求的幂等键。 */
  notificationId: string;
  /** 父会话 id（通知投递目标）。 */
  parentSessionId: string;
  /** 是否允许唤醒；`false` 表示只入库（对齐上游 `resume: false`）。 */
  resume?: boolean;
  /**
   * 只入库、不唤醒，且**不清理**持久化记录：把唤醒交给调用方集中处理。
   *
   * 供重启恢复扫描使用（对齐 opencode `restart.ts` 的 `wakes` 集合 +
   * `Effect.addFinalizer`）：扫描期间逐条入库，扫描结束后对每个父会话只唤醒一次，
   * 避免「扫描到一半某个子会话结算又去唤醒父会话」把预算与次序绕开。
   */
  deferWake?: boolean;
  state: SubagentNoticeState;
  /** 父会话中的委派调用 ID，用于关联完成通知和已经回写的工具结果。 */
  sourceToolCallId?: string;
  /** 通知正文；必须非空，否则读取侧会过滤掉该消息。 */
  text: string;
  agent: string;
  userId: string;
}

export interface TaskJobDeliveryResult {
  created: boolean;
  deferReason?: TaskJobWakeDeferReason;
  messageId: string;
  wake: 'woken' | 'deferred' | 'skipped' | 'parent-missing';
}

export async function deliverTaskCompletion(
  input: TaskJobDeliveryInput,
): Promise<TaskJobDeliveryResult> {
  return deliverOrDefer(input);
}

async function deliverOrDefer(
  input: TaskJobDeliveryInput,
  batch?: CompactionWriteBatch,
): Promise<TaskJobDeliveryResult> {
  const scope = { sessionId: input.parentSessionId, userId: input.userId };
  // 不能等待压缩结束：结算方可能仍持有任务图锁。保留 task_jobs 供重启恢复。
  if (
    deferCompactionWrite(scope, `notice:${input.notificationId}`, (flushBatch) => {
      void deliverOrDefer(input, flushBatch).catch((error: unknown) => {
        logGatewayWarn('压缩结束后补投子代理通知失败', { ...scope, ...describeError(error) });
      });
    })
  ) {
    return {
      created: false,
      messageId: input.notificationId,
      wake: 'deferred',
      deferReason: 'compacting',
    };
  }
  const readParent = () =>
    sqliteGet<{ state_status: string }>(
      'SELECT state_status FROM sessions WHERE id = ? AND user_id = ? LIMIT 1',
      [input.parentSessionId, input.userId],
    );
  const parent = readParent();
  if (!parent) {
    // 父会话已不存在（被删除）：清掉持久化通知，避免重启后反复尝试投递。
    completeBackground(input.notificationId);
    return { created: false, messageId: input.notificationId, wake: 'parent-missing' };
  }

  // 停止级联超时后被父会话判为取消的子会话：即使它自己跑完了，也按 `cancelled` 结算。
  // 否则模型会把「父会话已停止期间跑完的结果」当成一份完整结论（对齐 opencode 的
  // `interrupted` → `status: "cancelled"`）。降级后同样不唤醒。
  const downgradedByStop = isChildCancelledByStop({
    childSessionId: input.childSessionId,
    userId: input.userId,
  });
  const effectiveState: SubagentNoticeState = downgradedByStop ? 'cancelled' : input.state;
  const effectiveResume = effectiveState === 'cancelled' ? false : input.resume;

  const injected = injectSyntheticSessionMessage({
    sessionId: input.parentSessionId,
    userId: input.userId,
    notificationId: input.notificationId,
    text: formatSubagentNoticeText({
      childSessionId: input.childSessionId,
      ...(input.description ? { description: input.description } : {}),
      state: effectiveState,
      text: input.text,
    }),
    ...(input.description ? { description: input.description } : {}),
    metadata: {
      source: 'subagent',
      childID: input.childSessionId,
      agent: input.agent,
      state: effectiveState,
      ...(input.sourceToolCallId ? { sourceToolCallId: input.sourceToolCallId } : {}),
    },
  });
  // 必须在首次 await 前标记：释放快照的调用方马上就要决定是否重建请求。
  if (batch && injected.created) batch.historyChanged = true;
  // 降级只作用于这一次投递，通知已入库后即可释放标记（避免集合无界增长）。
  if (downgradedByStop) {
    clearChildCancelledByStop({ childSessionId: input.childSessionId, userId: input.userId });
  }

  // 用户级 `SubagentStop`：**只在首次投递时派发**。
  //
  // 重复投递是恢复路径（进程重启后 `task-job-recovery` 会再投一次），不是新的结算——
  // 拿它去触发用户的外部同步脚本会让同一次子代理完成被上报两次。
  // fire-and-forget：它挂在这条投递路径上，父会话的唤醒不该被一个验证脚本拖住。
  if (injected.created) {
    dispatchSubagentStopHook({
      parentSessionId: input.parentSessionId,
      childSessionId: input.childSessionId,
      state: effectiveState,
      ...(input.description ? { description: input.description } : {}),
    });
  }

  const decideWake = (parentStateStatus: string) =>
    resolveTaskJobWakeDecision({
      hasInFlightStream: Boolean(getAnyInFlightStreamRequestForSession(scope)),
      parentStateStatus,
      parentStoppedByUser: isSessionStoppedByUser(scope),
      ...(effectiveResume !== undefined ? { resume: effectiveResume } : {}),
    });
  const decision = decideWake(parent.state_status);

  if (decision.action === 'defer') {
    // 只入库（resume:false）时通知已完整交付，可清持久化记录；
    // 忙导致的延后则保留记录，供重启恢复扫描补偿（T-19b-4）。
    if (decision.reason === 'resume-false') {
      completeBackground(input.notificationId);
    }
    return {
      created: injected.created,
      deferReason: decision.reason,
      messageId: injected.messageId,
      wake: decision.reason === 'resume-false' ? 'skipped' : 'deferred',
    };
  }

  // 恢复扫描的集中唤醒：通知已入库，但**不**在此处唤醒、也**不**清理持久化记录——
  // 唤醒由扫描方在全部记录处理完后统一发起（对齐 opencode `restart.ts` 的
  // `wakes` 集合 + `Effect.addFinalizer`），否则扫描到一半某个子会话结算
  // 会插进来唤醒父会话，把预算与次序绕开。
  // 压缩结束时恢复扫描可能早已结束，补投批次接管集中唤醒。
  if (batch) {
    batch.wakeIds.add(input.notificationId);
    if (batch.wakeIds.size > 1) {
      return {
        created: injected.created,
        messageId: injected.messageId,
        wake: 'deferred',
        deferReason: 'busy',
      };
    }
  } else if (input.deferWake === true) {
    return {
      created: injected.created,
      deferReason: 'recovery-sweep',
      messageId: injected.messageId,
      wake: 'deferred',
    };
  }

  const { continueSessionFromHistory } = await import('../routes/stream-runtime.js');
  // 加载模块期间可能已停止、重新压缩或被待发队列接管。先复核，再消费预算。
  const latest = readParent();
  if (!latest) {
    for (const id of batch?.wakeIds ?? [input.notificationId]) completeBackground(id);
    return { ...injected, wake: 'parent-missing' };
  }
  const latestDecision = decideWake(latest.state_status);
  if (latestDecision.action === 'defer') {
    return { ...injected, wake: 'deferred', deferReason: latestDecision.reason };
  }

  // 唤醒预算门禁：只统计**真的要唤醒**的次数，防止「唤醒 → 又委派 → 再唤醒」的无界自激。
  // 预算耗尽时**仍然投递通知**（已入库），只是不唤醒——用户下一次自然发言时模型仍能看到它。
  if (!tryConsumeWakeBudget({ sessionId: input.parentSessionId, userId: input.userId })) {
    return {
      created: injected.created,
      deferReason: 'budget-exhausted',
      messageId: injected.messageId,
      wake: 'skipped',
    };
  }

  const result = await continueSessionFromHistory({
    clientRequestId: input.notificationId,
    sessionId: input.parentSessionId,
    userId: input.userId,
  });

  if (result.statusCode !== 200) {
    return {
      created: injected.created,
      deferReason: 'wake-failed',
      messageId: injected.messageId,
      wake: 'deferred',
    };
  }

  for (const id of batch?.wakeIds ?? [input.notificationId]) completeBackground(id);
  return { created: injected.created, messageId: injected.messageId, wake: 'woken' };
}
