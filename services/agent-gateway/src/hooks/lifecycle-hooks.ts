/**
 * 生命周期事件的 hooks 封装（`UserPromptSubmit` / `SessionStart` / `Stop` / `SubagentStop`）。
 *
 * 与 `tool-hooks.ts` 的分工：那边是**工具**事件（`PreToolUse` 能阻断、`PostToolUse` 把反馈写回
 * 结果），这边是**会话**事件——**四个全部只记录、不改变任何判定**。
 *
 * ## 为什么这四个一律 fire-and-forget
 *
 * 它们都挂在用户请求的关键路径上：
 *
 * | 事件 | 挂在哪 | 若 await 的后果 |
 * | --- | --- | --- |
 * | `UserPromptSubmit` | 起轮之前 | 一条卡住的脚本让用户按了 Enter 没反应 |
 * | `SessionStart` | `POST /sessions` 的返回前 | 新建会话的按钮转圈到超时 |
 * | `Stop` | 回合收尾的 `finally` | 上一轮的响应迟迟不返回，客户端停在「运行中」 |
 * | `SubagentStop` | 子代理结果投递 | 父会话的唤醒被一个验证脚本拖住 |
 *
 * 而它们的价值是**记录与观测**（审计、外部通知、指标），不是阻断——所以「跑了就好，
 * 结果只进日志」是正确取舍。这也意味着它们**不能**用来做「验证门」；需要阻断的验证请用
 * `PostToolUse`（它的失败会写回工具结果，模型看得见）。
 *
 * ## 失败处理
 *
 * `dispatchHookEvent` 自己承诺不 reject，但这里是 `void` 调用（不 await），任何漏出的
 * rejection 都会变成 unhandled rejection 并可能拖垮进程。因此每个函数内部 `.catch(...)`
 * 记一条 warn——**不是空 catch**：hook 失败必须留痕，否则「hook 没生效」无从排查。
 */

import { logGatewayWarn } from '../infra/gateway-logger.js';
import { getSessionWorkspaceRoot } from '../workspace/workspace-safety.js';
import { dispatchHookEvent, type DispatchHookEventInput } from './dispatcher.js';

/** 拿不到工作区时传 `null`（只跑用户级 hooks）。 */
function resolveWorkspaceRoot(sessionId: string): string | null {
  try {
    return getSessionWorkspaceRoot(sessionId);
  } catch {
    return null;
  }
}

/**
 * 统一的 fire-and-forget 派发。
 *
 * `label` 只用于日志——出问题时要能一眼看出是哪个事件漏了。
 */
function dispatchInBackground(label: string, input: DispatchHookEventInput): void {
  void dispatchHookEvent(input).catch((error: unknown) => {
    logGatewayWarn(`[hooks] ${label} 派发失败（已忽略，不影响主流程）`, {
      sessionId: input.sessionId,
      errorName: error instanceof Error ? error.name : 'unknown',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  });
}

export interface UserPromptSubmitHookInput {
  readonly sessionId: string;
  /** 用户这次提交的原文（已是纯文本，附件摘要行不影响语义）。 */
  readonly prompt: string;
}

/**
 * `UserPromptSubmit`：用户真的提交了一条 prompt。
 *
 * **唤醒（`continueFromHistory`）不算**——那不是用户输入，只是让模型接着跑。调用方负责
 * 区分，本函数不做判断（它看不到那个标志）。
 */
export function dispatchUserPromptSubmitHook(input: UserPromptSubmitHookInput): void {
  dispatchInBackground('UserPromptSubmit', {
    event: 'UserPromptSubmit',
    sessionId: input.sessionId,
    workspaceRoot: resolveWorkspaceRoot(input.sessionId),
    prompt: input.prompt,
  });
}

export interface SessionStartHookInput {
  readonly sessionId: string;
}

/** `SessionStart`：会话刚被创建。 */
export function dispatchSessionStartHook(input: SessionStartHookInput): void {
  dispatchInBackground('SessionStart', {
    event: 'SessionStart',
    sessionId: input.sessionId,
    workspaceRoot: resolveWorkspaceRoot(input.sessionId),
  });
}

export interface StopHookInput {
  readonly sessionId: string;
  /** 本轮终态。与 `sessions.last_turn_status` 同词表。 */
  readonly outcome: 'completed' | 'cancelled' | 'error';
}

/**
 * `Stop`：一个回合结束。
 *
 * **调用位置必须在 `clearReservation()` 之后**：hooks 里跑 `git status` 之类的脚本要读
 * 工作区，而 in-flight 注册表还在时会与待发队列的 drain 打架（drain 用同一张表判断
 * 「会话是否仍在跑」）。顺序错了的表现是「回合结束后队列不自动续跑」。
 */
export function dispatchStopHook(input: StopHookInput): void {
  dispatchInBackground('Stop', {
    event: 'Stop',
    sessionId: input.sessionId,
    workspaceRoot: resolveWorkspaceRoot(input.sessionId),
    outcome: input.outcome,
  });
}

export interface SubagentStopHookInput {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  /**
   * 子代理终态，**客户端契约词表**（`done` / `failed` / `cancelled`）。
   *
   * 刻意不要求调用方先转成 wire 词表（`completed` / `error` / `cancelled`）：网关里
   * `sessions.last_turn_status` 与 `SubagentNoticeState` 是两套词表，让每个接入点各自
   * 映射必然漏。转换收在本函数内，映射表只有一份。
   */
  readonly state: 'done' | 'failed' | 'cancelled';
  readonly description?: string;
}

/**
 * 客户端词表 → hook 载荷词表。
 *
 * `done` → `completed`、`failed` → `error`：hook 作者拿到的 `outcome` 与 `Stop` 事件
 * 同词表，一个脚本可以同时处理两种「结束」（例如统一上报到外部系统）。
 */
function toHookOutcome(
  state: 'done' | 'failed' | 'cancelled',
): 'completed' | 'cancelled' | 'error' {
  if (state === 'done') return 'completed';
  if (state === 'failed') return 'error';
  return 'cancelled';
}

/**
 * `SubagentStop`：一个子代理结算完成。
 *
 * 载荷里带上子会话 id 与终态——用户在 hook 里最常做的事是「把子代理结论同步到外部系统」，
 * 而只有父会话 id 的话它还得再查一次才知道是哪个子代理。
 */
export function dispatchSubagentStopHook(input: SubagentStopHookInput): void {
  const outcome = toHookOutcome(input.state);
  dispatchInBackground('SubagentStop', {
    event: 'SubagentStop',
    sessionId: input.parentSessionId,
    workspaceRoot: resolveWorkspaceRoot(input.parentSessionId),
    prompt: input.description,
    outcome,
    toolResult: { childSessionId: input.childSessionId, state: outcome },
  });
}
