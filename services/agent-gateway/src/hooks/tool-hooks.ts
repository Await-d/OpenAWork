/**
 * 工具事件的 hooks 封装（`PreToolUse` / `PostToolUse`）。
 *
 * 存在的意义是让 `tools/tool-sandbox.ts` 只加两处**几行**的调用，而不是在它已经 1400 行的
 * 主流程里再摊开一段发现 + 载荷 + 执行 + 结论解释的逻辑。所有判据都在这里，`tool-sandbox`
 * 只回答「什么时候调」。
 *
 * ## 两条不变量
 *
 * 1. **`PreToolUse` 只能在权限阶梯判 allow 之后调用**。本模块无法自己保证这一点（它不知道
 *    调用方在哪个分支），因此调用位置写在 `tool-sandbox.ts` 的注释里，并由
 *    `__tests__/hooks/tool-hook-wiring.test.ts` 的源码扫描守卫钉住。
 * 2. **hook 的失败不改变工具结果的成功与否**。`PostToolUse` 失败只是把原因追加到输出文本里
 *    让模型看见，`result.isError` 保持工具自身的语义——否则一次 lint 失败会让「文件已经写好」
 *    的工具看起来像「写文件失败」，模型会去重试写入。
 */

import type { ToolCallResult } from '@openAwork/agent-core';
import { getSessionWorkspaceRoot } from '../workspace/workspace-safety.js';
import { dispatchHookEvent } from './dispatcher.js';
import type { DispatchHookEventInput } from './dispatcher.js';

/** 追加到工具输出末尾的 hook 反馈上限：超过这个长度只保留头部。 */
const HOOK_FEEDBACK_MAX_CHARS = 4_000;

/** 会话工作区根：拿不到时传 `null`（`discoverHooks` 会因此只发现用户级 hooks）。 */
function resolveWorkspaceRoot(sessionId: string): string | null {
  try {
    return getSessionWorkspaceRoot(sessionId);
  } catch {
    // 会话不存在 / 元数据损坏：按「没有工作区」处理，用户级 hooks 仍然生效。
    return null;
  }
}

export interface RunPreToolUseHookInput {
  readonly sessionId: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly toolInput: unknown;
  readonly signal?: AbortSignal;
}

/**
 * 跑 `PreToolUse`。
 *
 * 返回 `null` = 放行（没有 hook、全部通过、或 hook 自身失败——超时与 spawn 失败一律 fail open）。
 * 返回 `ToolCallResult` = 拒绝，调用方直接把它当作本次工具的结果返回。
 */
export async function runPreToolUseHook(
  input: RunPreToolUseHookInput,
): Promise<ToolCallResult | null> {
  const dispatchInput: DispatchHookEventInput = {
    event: 'PreToolUse',
    sessionId: input.sessionId,
    workspaceRoot: resolveWorkspaceRoot(input.sessionId),
    toolName: input.toolName,
    toolInput: input.toolInput,
    signal: input.signal,
  };

  let outcome: Awaited<ReturnType<typeof dispatchHookEvent>>;
  try {
    outcome = await dispatchHookEvent(dispatchInput);
  } catch {
    // `dispatchHookEvent` 自己承诺不 reject；这里再兜一层是因为「hooks 拖垮工具调用」
    // 是绝对不能接受的失败形态，而多一个 try 的成本是零。
    return null;
  }

  if (outcome.allowed) {
    return null;
  }

  return {
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    output: `Blocked by hook "${outcome.denyHookName ?? 'unknown'}": ${outcome.denyReason ?? '未提供原因'}`,
    isError: true,
    durationMs: 0,
  };
}

export interface RunPostToolUseHookInput {
  readonly sessionId: string;
  readonly toolName: string;
  readonly toolCallId: string;
  readonly toolInput: unknown;
  /** 工具自身的结果（本函数会原地改写 `output`，不改 `isError`）。 */
  readonly result: ToolCallResult;
}

/**
 * 跑 `PostToolUse`，并把失败原因追加到工具输出里。
 *
 * **为什么必须让模型看见**：`PostToolUse` 是验证门（lint / typecheck / 测试）。如果它的输出
 * 只进日志，模型会以为「工具成功了、一切正常」，然后继续在坏状态上叠加改动——用户看到的
 * 是「agent 一路绿灯但代码根本编译不过」。因此非零退出时把 stderr 附到 `result.output`
 * 末尾，模型下一轮就能据此修正。
 *
 * **为什么不改 `result.isError`**：文件确实写成功了。把它标成错误会让模型去重试写入，
 * 而验证失败需要的是「修 lint」，不是「再写一遍」。
 */
export async function runPostToolUseHook(input: RunPostToolUseHookInput): Promise<void> {
  const dispatchInput: DispatchHookEventInput = {
    event: 'PostToolUse',
    sessionId: input.sessionId,
    workspaceRoot: resolveWorkspaceRoot(input.sessionId),
    toolName: input.toolName,
    toolInput: input.toolInput,
    toolResult: input.result.output,
    toolResultIsError: input.result.isError,
  };

  let outcome: Awaited<ReturnType<typeof dispatchHookEvent>>;
  try {
    outcome = await dispatchHookEvent(dispatchInput);
  } catch {
    return;
  }

  const failures = outcome.records.filter((record) => record.failure !== null);
  if (failures.length === 0) {
    return;
  }

  // 只列失败项：通过项的耗时对模型没有意义，反而会挤占上下文。
  const lines = failures.map((record) => `- ${record.name}: ${record.failure ?? '未通过'}`);
  const feedback = `\n\n[hooks] PostToolUse 未通过（工具本身已执行）：\n${lines.join('\n')}`;
  const clipped =
    feedback.length > HOOK_FEEDBACK_MAX_CHARS
      ? `${feedback.slice(0, HOOK_FEEDBACK_MAX_CHARS)}\n…[hook 反馈已截断]`
      : feedback;

  const current = typeof input.result.output === 'string' ? input.result.output : '';
  input.result.output = `${current}${clipped}`;
}
