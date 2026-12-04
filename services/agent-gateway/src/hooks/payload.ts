/**
 * hook 载荷（stdin JSON）的唯一构造点。
 *
 * 三个不变量：
 *   1. **必须 JSON-safe**：`JSON.stringify` 不能抛（hook 进程按行读 JSON，抛错会让用户
 *      只看到「hook 没反应」）。
 *   2. **必须脱敏**：载荷里带 `toolInput` / `toolResult`，而 bash 输入里经常出现
 *      `echo '<密码>' | sudo -S`。复用 `infra/audit-redaction.ts` 的既有规则，避免第二份
 *      脱敏实现与审计日志漂移。
 *   3. **必须有体积上限**：一次 `read` 的结果可以是几百 KB，原样塞进 stdin 会让 hook
 *      进程读到一份巨大的载荷。这里按「深字符串 8 KiB / 数组 50 项 / 深度 6」裁剪——
 *      hook 需要完整结果时应自己去读文件，而不是指望 stdin 里有一份全文。
 */

import { redactAuditValue } from '../infra/audit-redaction.js';
import type { HookEvent } from './types.js';

/** 载荷里单个字符串的最大长度（超出截断并标注）。 */
export const MAX_PAYLOAD_STRING_CHARS = 8_000;
/** 载荷里数组的最大长度。 */
export const MAX_PAYLOAD_ARRAY_ITEMS = 50;
/** 载荷递归裁剪的最大深度。 */
export const MAX_PAYLOAD_DEPTH = 6;

/**
 * 送到 hook stdin 的载荷。
 *
 * 字段与参考实现对齐；`outcome` 是本仓库额外补的一个可选字段——`Stop` 事件需要知道这一轮
 * 是「跑完了 / 用户停了 / 出错了」，否则用户在 hook 里无法区分三种终态。
 */
export interface HookPayload {
  readonly event: HookEvent;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly toolName?: string;
  readonly toolInput?: unknown;
  readonly toolResult?: unknown;
  /** 工具结果是否为错误（`PostToolUse` 专用）。 */
  readonly toolResultIsError?: boolean;
  readonly prompt?: string;
  /** `Stop` 专用：本轮终态。 */
  readonly outcome?: 'completed' | 'cancelled' | 'error';
  readonly timestamp: number;
}

export interface BuildHookPayloadInput {
  readonly event: HookEvent;
  readonly sessionId?: string | null;
  readonly workspaceRoot?: string | null;
  readonly toolName?: string;
  readonly toolInput?: unknown;
  readonly toolResult?: unknown;
  readonly toolResultIsError?: boolean;
  readonly prompt?: string;
  readonly outcome?: 'completed' | 'cancelled' | 'error';
  readonly now?: number;
}

function clipDeep(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length <= MAX_PAYLOAD_STRING_CHARS) return value;
    return `${value.slice(0, MAX_PAYLOAD_STRING_CHARS)}…[truncated ${value.length - MAX_PAYLOAD_STRING_CHARS} chars]`;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return '[unserializable]';
  if (depth >= MAX_PAYLOAD_DEPTH) return '[max-depth]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_PAYLOAD_ARRAY_ITEMS).map((item) => clipDeep(item, depth + 1));
    if (value.length > MAX_PAYLOAD_ARRAY_ITEMS) {
      items.push(`[truncated ${value.length - MAX_PAYLOAD_ARRAY_ITEMS} items]`);
    }
    return items;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack ?? null };
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = clipDeep(item, depth + 1);
    }
    return out;
  }
  return '[unserializable]';
}

/**
 * 构造载荷：先脱敏、再裁剪。
 *
 * 顺序不可交换——先裁剪会把长字符串砍成半截，`password=...` 的键值对可能正好被切断，
 * 于是脱敏规则匹配不上，反而漏出半段明文。
 */
export function buildHookPayload(input: BuildHookPayloadInput): HookPayload {
  const payload: Record<string, unknown> = {
    event: input.event,
    timestamp: input.now ?? Date.now(),
  };
  if (input.sessionId) payload['sessionId'] = input.sessionId;
  if (input.workspaceRoot) payload['workspaceRoot'] = input.workspaceRoot;
  if (input.toolName) payload['toolName'] = input.toolName;
  if (input.toolInput !== undefined) payload['toolInput'] = input.toolInput;
  if (input.toolResult !== undefined) payload['toolResult'] = input.toolResult;
  if (input.toolResultIsError !== undefined) payload['toolResultIsError'] = input.toolResultIsError;
  if (input.prompt !== undefined) payload['prompt'] = input.prompt;
  if (input.outcome !== undefined) payload['outcome'] = input.outcome;

  const redacted = redactAuditValue(payload);
  const clipped = clipDeep(redacted, 0);
  // `clipDeep` 对普通对象恒返回对象，这里的断言是「结构由本函数决定」而非外部输入。
  return clipped as HookPayload;
}

/** 序列化载荷。序列化失败（理论上不会，`buildHookPayload` 已保证 JSON-safe）返回 `null`。 */
export function serializeHookPayload(payload: HookPayload): string | null {
  try {
    return JSON.stringify(payload);
  } catch {
    // 兜底：裁剪/脱敏后仍是纯 JSON 结构，走到这里说明结构被外部改过。
    return null;
  }
}
