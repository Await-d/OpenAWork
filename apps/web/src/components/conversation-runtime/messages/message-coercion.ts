import type { Message } from '@openAwork/shared';

/**
 * 这条工具结果是否**正在等待用户审批**（决定卡片显示「等待权限」并挂出审批按钮）。
 *
 * ## 判据里为什么不能看 `isError`
 *
 * 网关把「等待交互」表达成一条 `isError: true` 的结果 + `pendingPermissionRequestId`
 * （`tools/tool-sandbox.ts` 的 pending 分支、`handlers/interactive.ts` 的提问、
 * `handlers/code.ts` / `handlers/batch.ts` 的子调用冒泡）——`isError` 在那里是
 * **控制流信号**（让本回合结算、会话转入 paused），不是执行失败。
 *
 * 旧实现要求 `isError !== true`，于是对网关产出的**所有**等待中结果恒返回 false：
 * `pendingPermissionRequestId` 被三条解析路径（`trace-codec` / `normalize-chat-messages`
 * / `assistant-trace`）剥掉，状态落成 `failed`，工具卡上的内联审批按钮因此永远挂不出来。
 *
 * 「已经不需要再问」的信号由另外两个字段表达，不能拿 `isError` 代替：
 * - `resumedAfterApproval`：审批已通过并续跑（`stream-runtime.ts` 的 `persistResult`
 *   会用新结果覆盖原 tool_result，且**不带** `pendingPermissionRequestId`）；
 * - 终态 `status`：本轮已有定论。
 *
 * `isError` 入参保留在签名里只是为了兼容既有调用点（它们直接把整个 tool_result
 * 传进来），不参与判定。
 */
export function hasActivePendingPermissionRequest(input: {
  isError?: boolean;
  pendingPermissionRequestId?: string;
  resumedAfterApproval?: boolean;
  status?: string;
}): boolean {
  return (
    typeof input.pendingPermissionRequestId === 'string' &&
    input.pendingPermissionRequestId.trim().length > 0 &&
    input.resumedAfterApproval !== true &&
    input.status !== 'completed' &&
    input.status !== 'failed' &&
    input.status !== 'error'
  );
}

export function estimateTokenCount(text: string): number {
  const normalized = text.trim();
  if (!normalized) return 0;
  return Math.max(1, Math.round(normalized.length / 4));
}

export function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeNonNegativeTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }

  return Math.max(0, Math.trunc(value));
}

export function normalizeProviderUsage(value: unknown): Message['providerUsage'] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const inputTokens = normalizeNonNegativeTokenCount(record['inputTokens']);
  const outputTokens = normalizeNonNegativeTokenCount(record['outputTokens']);
  const totalTokens = normalizeNonNegativeTokenCount(record['totalTokens']);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) {
    return undefined;
  }

  const reasoningTokens = normalizeNonNegativeTokenCount(record['reasoningTokens']);
  const cacheReadTokens = normalizeNonNegativeTokenCount(record['cacheReadTokens']);
  const cacheWriteTokens = normalizeNonNegativeTokenCount(record['cacheWriteTokens']);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  };
}

export function normalizeCreatedAt(value: number | string | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

export function joinReasoningBlocks(blocks: string[] | undefined): string {
  if (!blocks || blocks.length === 0) return '';
  return blocks.join('\n').trim();
}

export function getComparableCreatedAt(value: number | string | undefined): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }

  return null;
}
