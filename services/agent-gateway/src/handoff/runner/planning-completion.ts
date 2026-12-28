import {
  requestWorkflowLlmCompletion,
  WorkflowOutputError,
  type WorkflowLlmRequestConfig,
} from '../../routes/workflow-llm.js';
import { WorkflowLlmTimeoutError } from '../../routes/workflow-llm-errors.js';
import { PlanningFailure } from '../capability/planning-failure.js';
import { logGatewayWarn } from '../../infra/gateway-logger.js';

/**
 * 规划层单次 LLM 调用的默认墙钟超时。
 *
 * 过去沿用 workflow 的 30 分钟默认值：PM1 / PM2 的单次 spec/plan/tasks 调用
 * 若上游挂住，界面要安静地等半小时才知道失败。规划层按「一轮调用应当 5–10 分钟
 * 内返回」设计；超时即给出可重试的明确失败，而不是继续占着 handoff。项目仍保留
 * 调用方显式传入 `timeoutMs` 覆盖（含 0 关闭内部超时）。
 */
export const DEFAULT_PLANNING_LLM_TIMEOUT_MS = 8 * 60 * 1000;

function parsePositiveInteger(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.max(1, Math.floor(parsed));
}

export function resolvePlanningLlmTimeoutMs(): number {
  const raw = globalThis.process?.env?.['OPENAWORK_TEAM_PLANNING_LLM_TIMEOUT_MS'];
  return parsePositiveInteger(raw) ?? DEFAULT_PLANNING_LLM_TIMEOUT_MS;
}

export function formatPlanningTimeoutDuration(timeoutMs: number): string {
  const totalSeconds = Math.max(1, Math.round(timeoutMs / 1000));
  if (totalSeconds >= 60 && totalSeconds % 60 === 0) {
    return `${totalSeconds / 60} 分钟`;
  }
  if (totalSeconds > 60) {
    const minutes = Math.floor(totalSeconds / 60);
    return `${minutes} 分 ${totalSeconds % 60} 秒`;
  }
  return `${totalSeconds} 秒`;
}

export function toPlanningTimeoutFailure(error: WorkflowLlmTimeoutError): PlanningFailure {
  return new PlanningFailure(
    `规划模型调用超时（${formatPlanningTimeoutDuration(error.timeoutMs)}未返回），已停止等待`,
    'recoverable',
  );
}

/** 支持 AbortSignal 的 sleep：取消时立即 reject，不把退避等待拖到结束。 */
export function sleepWithAbortSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAbortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'aborted');
  error.name = 'AbortError';
  return error;
}

export const PLANNING_OUTPUT_TOKEN_BUDGETS = [8192, 16384, 32768] as const;

export interface PlanningCompletionOptions {
  /**
   * 最低起始输出预算。调用方在一次规划任务内记住上一轮成功的预算，
   * 避免格式修正 / 自审 / 后续阶段每次都从 8192 重新截断重试。
   */
  minMaxOutputTokens?: number;
  /** 某档预算成功返回时回调，供调用方抬高后续调用的起始预算。 */
  onBudgetSuccess?: (maxOutputTokens: number) => void;
}

/** One budget adjustment, shared by initial generation and document repair. */
export async function requestPlanningCompletion(
  input: WorkflowLlmRequestConfig,
  options: PlanningCompletionOptions = {},
): Promise<string> {
  const budgets = PLANNING_OUTPUT_TOKEN_BUDGETS;
  const floor = options.minMaxOutputTokens ?? 0;
  const foundIndex = budgets.findIndex((budget) => budget >= floor);
  const effectiveStartIndex = foundIndex === -1 ? budgets.length - 1 : foundIndex;
  const timeoutMs = input.timeoutMs ?? resolvePlanningLlmTimeoutMs();
  for (let index = effectiveStartIndex; index < budgets.length; index += 1) {
    const maxOutputTokens = budgets[index]!;
    input.signal?.throwIfAborted();
    try {
      const text = await requestWorkflowLlmCompletion({
        ...input,
        timeoutMs,
        maxOutputTokens,
        requireCompleteOutput: true,
      });
      options.onBudgetSuccess?.(maxOutputTokens);
      return text;
    } catch (error) {
      if (error instanceof WorkflowLlmTimeoutError) {
        throw toPlanningTimeoutFailure(error);
      }
      if (!(error instanceof WorkflowOutputError)) throw error;
      if (index === budgets.length - 1) {
        throw new PlanningFailure(
          `模型输出被截断（finishReason=${error.finishReason}，outputTokens=${error.outputTokens}），达到最大输出预算 ${maxOutputTokens} 仍无法交付完整正文`,
          'recoverable',
        );
      }
      const nextBudget = budgets[index + 1]!;
      logGatewayWarn(`[planning] ${error.message}；将输出预算提高到 ${nextBudget} 后重试一次`);
    }
  }
  throw new PlanningFailure('规划输出预算耗尽', 'recoverable');
}
