import type { ComposerQueueClient, SessionsClient } from '@openAwork/web-client';
import type { SubagentIntervention } from '../components/SubagentDetailModal';

/** 重定向时附加在前面的目标调整提示，确保子代理能明确识别这是执行目标变更。 */
export const SUBAGENT_REDIRECT_PREFIX = '请调整当前执行目标：';

export interface SubagentInterventionRequest extends SubagentIntervention {
  /** 父会话 id（任务所属的聊天会话）。 */
  parentSessionId: string;
  /** 任务 id；与 SubagentIntervention.subagentId 相同，显式传入便于阅读。 */
  taskId: string;
  /** 子代理自己的会话 id；缺失时会通过 getTasks 回查。 */
  childSessionId?: string;
}

export interface SubagentInterventionDeps {
  token: string;
  composerQueueClient: Pick<ComposerQueueClient, 'enqueue' | 'setDeliveryMode' | 'remove'>;
  sessionsClient: Pick<SessionsClient, 'cancelTask' | 'getTasks'>;
  itemIdFactory: () => string;
}

export interface SubagentInterventionResult {
  action: SubagentIntervention['action'];
  mode: 'cancelled' | 'steering';
  /** steering 模式下实际入队的干预文本。 */
  message?: string;
  /** steering 模式下使用的子会话 id 与队列条目 id。 */
  childSessionId?: string;
  itemId?: string;
  /** interrupt 模式下取消任务接口返回的标记。 */
  cancelled?: boolean;
  stopped?: boolean;
}

export function normalizeSubagentInterventionMessage(
  action: SubagentIntervention['action'],
  raw: string,
): string {
  const trimmed = raw.trim();
  if (action === 'interrupt') {
    return trimmed;
  }
  if (trimmed.length === 0) {
    throw new Error('干预内容不能为空。');
  }
  return action === 'redirect' ? `${SUBAGENT_REDIRECT_PREFIX}${trimmed}` : trimmed;
}

async function resolveChildSessionId(
  deps: SubagentInterventionDeps,
  input: SubagentInterventionRequest,
): Promise<string | null> {
  const direct = input.childSessionId?.trim();
  if (direct) {
    return direct;
  }
  const tasks = await deps.sessionsClient.getTasks(deps.token, input.parentSessionId);
  const task = tasks.find((entry) => entry.id === input.taskId);
  const sessionId = task?.sessionId?.trim();
  return sessionId && sessionId.length > 0 ? sessionId : null;
}

/**
 * 执行一次子代理干预：
 * - interrupt：取消父会话下的子代理任务（网关会同时终止子会话并清理其待处理交互）；
 * - inject / redirect：向子会话的待发队列写入一条消息并切换为 steering，由网关在
 *   子代理当前回合的下一个工具调用边界插入，不打断正在执行的工具调用。
 *
 * 队列写入失败或条目在切换 steering 前已失效时会清理刚入队的条目，避免留下
 * 一条不会被消费的普通排队消息。
 */
export async function runSubagentIntervention(
  deps: SubagentInterventionDeps,
  input: SubagentInterventionRequest,
): Promise<SubagentInterventionResult> {
  if (input.action === 'interrupt') {
    const result = await deps.sessionsClient.cancelTask(
      deps.token,
      input.parentSessionId,
      input.taskId,
    );
    if (!result.cancelled && !result.stopped) {
      throw new Error('子代理任务已结束或当前无法中断。');
    }
    return {
      action: input.action,
      mode: 'cancelled',
      cancelled: result.cancelled,
      stopped: result.stopped,
    };
  }

  const message = normalizeSubagentInterventionMessage(input.action, input.message);
  const childSessionId = await resolveChildSessionId(deps, input);
  if (!childSessionId) {
    throw new Error('缺少子代理会话信息，无法发送干预消息。');
  }

  const itemId = deps.itemIdFactory();
  await deps.composerQueueClient.enqueue(deps.token, childSessionId, {
    attachmentItems: [],
    itemId,
    requiresAttachmentRebind: false,
    text: message,
  });

  try {
    const steeringItem = await deps.composerQueueClient.setDeliveryMode(
      deps.token,
      childSessionId,
      itemId,
      'steering',
    );
    if (!steeringItem) {
      throw new Error('干预消息在入队后已失效，请重试。');
    }
  } catch (error) {
    await deps.composerQueueClient.remove(deps.token, childSessionId, itemId).catch(() => {
      // 清理是尽力而为：保留原始干预失败错误，避免把用户注意力引到清理结果上。
    });
    throw error;
  }

  return {
    action: input.action,
    mode: 'steering',
    message,
    childSessionId,
    itemId,
  };
}
